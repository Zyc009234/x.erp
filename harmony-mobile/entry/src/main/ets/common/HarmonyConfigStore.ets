import { common } from '@kit.AbilityKit';
import { preferences } from '@kit.ArkData';
import { http } from '@kit.NetworkKit';
import {
  HARMONY_PREFS_NAME,
  MIN_RECOMMENDED_SERVER_VERSION,
  ServerHistoryEntry,
  ServerProbeResult,
  isLanServerUrl,
  isLegacyServerVersion,
  migrateLegacyServerHistory,
  normalizeServerUrl,
  pickAutoSwitchCandidate,
  removeServerHistory,
  scopedStorageKey,
  upsertServerHistory
} from './HarmonyCoreProtocol';

export interface PingResult {
  ok: boolean;
  serverVersion: string;
  companyName: string;
  serverId?: string;
  deploymentIdentityCertain?: boolean;
  autoSwitchAllowed?: boolean;
  deploymentIdentityWarning?: string;
  httpCode: number;
  isLegacyServer: boolean;
  message: string;
}

/**
 * Isolated HarmonyOS preferences store ("xerp_app_ohos").
 * Strictly separated from Android Classic ("xerp") and Android Mobile ("xerp_mobile").
 */
export class HarmonyConfigStore {
  private static store: preferences.Preferences | null = null;
  private static appCtx: common.UIAbilityContext | null = null;

  static init(context: common.UIAbilityContext): void {
    HarmonyConfigStore.appCtx = context;
    HarmonyConfigStore.store = preferences.getPreferencesSync(context, {
      name: HARMONY_PREFS_NAME
    });
  }

  static getServerUrl(): string {
    if (!HarmonyConfigStore.store) return '';
    return String(HarmonyConfigStore.store.getSync('server', '') || '');
  }

  static getServerHistory(): ServerHistoryEntry[] {
    if (!HarmonyConfigStore.store) return [];
    let list: ServerHistoryEntry[] = [];
    try {
      const raw = String(HarmonyConfigStore.store.getSync('server_history', '[]') || '[]');
      const parsed = JSON.parse(raw) as ServerHistoryEntry[];
      if (Array.isArray(parsed)) list = parsed;
    } catch {
      list = [];
    }
    const legacy = HarmonyConfigStore.getServerUrl();
    const migrated = migrateLegacyServerHistory(legacy, list);
    if (migrated.length !== list.length && migrated.length > 0) {
      HarmonyConfigStore.store.putSync('server_history', JSON.stringify(migrated));
      HarmonyConfigStore.store.flush();
    }
    return migrated;
  }

  static saveServerUrl(raw: string, companyName: string = '', serverId: string = '', autoSwitchAllowed: boolean = false): string {
    const parsed = normalizeServerUrl(raw);
    if (!parsed.ok) throw new Error(parsed.error);
    if (HarmonyConfigStore.store) {
      HarmonyConfigStore.store.putSync('server', parsed.url);
      const next = upsertServerHistory(HarmonyConfigStore.getServerHistory(), parsed.url, companyName, new Date().toISOString(), 8, serverId, autoSwitchAllowed);
      HarmonyConfigStore.store.putSync('server_history', JSON.stringify(next));
      HarmonyConfigStore.store.flush();
    }
    return parsed.url;
  }

  static deleteServerHistory(rawUrl: string): ServerHistoryEntry[] {
    const next = removeServerHistory(HarmonyConfigStore.getServerHistory(), rawUrl);
    if (HarmonyConfigStore.store) {
      HarmonyConfigStore.store.putSync('server_history', JSON.stringify(next));
      HarmonyConfigStore.store.flush();
    }
    return next;
  }

  static async probeFallbackServer(currentUrl: string): Promise<ServerHistoryEntry | null> {
    const history = HarmonyConfigStore.getServerHistory();
    const curParsed = normalizeServerUrl(currentUrl);
    const curKey = curParsed.ok ? curParsed.url : currentUrl;
    const curEntry = history.find(e => e.url === curKey);
    const curCompany = curEntry ? curEntry.companyName : '';
    const curServerId = curEntry && curEntry.serverId ? curEntry.serverId : '';
    const curAutoAllowed = !!(curEntry && curEntry.autoSwitchAllowed === true && curEntry.deploymentIdentityCertain !== false);
    if (!curServerId || !curAutoAllowed) return null;
    const others = history.filter(e => e.url !== curKey);
    if (!others.length) return null;
    const probes: ServerProbeResult[] = await Promise.all(others.map(async (e): Promise<ServerProbeResult> => {
      const r = await HarmonyConfigStore.pingServer(e.url);
      return {
        url: e.url,
        ok: r.ok,
        companyName: r.companyName,
        isLan: isLanServerUrl(e.url),
        serverId: r.serverId || '',
        deploymentIdentityCertain: r.deploymentIdentityCertain === true,
        autoSwitchAllowed: r.autoSwitchAllowed === true
      };
    }));
    const hit = pickAutoSwitchCandidate(curKey, curCompany, probes, curServerId, curAutoAllowed);
    if (!hit) return null;
    HarmonyConfigStore.saveServerUrl(hit.url, hit.companyName, hit.serverId || '', hit.autoSwitchAllowed === true);
    const entry: ServerHistoryEntry = {
      url: hit.url,
      companyName: hit.companyName,
      lastUsedAt: new Date().toISOString(),
      isLan: hit.isLan,
      deploymentIdentityCertain: hit.deploymentIdentityCertain === true,
      autoSwitchAllowed: hit.autoSwitchAllowed === true
    };
    if (hit.serverId) {
      entry.serverId = hit.serverId;
    }
    return entry;
  }

  static getScopedValue(companyCode: string, userId: string, key: string, fallback: string = ''): string {
    if (!HarmonyConfigStore.store) return fallback;
    const sk = scopedStorageKey(HarmonyConfigStore.getServerUrl(), companyCode, userId, key);
    return String(HarmonyConfigStore.store.getSync(sk, fallback) || fallback);
  }

  static setScopedValue(companyCode: string, userId: string, key: string, value: string): void {
    if (!HarmonyConfigStore.store) return;
    const sk = scopedStorageKey(HarmonyConfigStore.getServerUrl(), companyCode, userId, key);
    HarmonyConfigStore.store.putSync(sk, value);
    HarmonyConfigStore.store.flush();
  }

  static clearAll(): void {
    if (!HarmonyConfigStore.store) return;
    HarmonyConfigStore.store.clearSync();
    HarmonyConfigStore.store.flush();
  }

  static async pingServer(rawUrl: string): Promise<PingResult> {
    const parsed = normalizeServerUrl(rawUrl);
    if (!parsed.ok) {
      return { ok: false, serverVersion: '', companyName: '', httpCode: 0, isLegacyServer: false, message: parsed.error };
    }
    const pingBase = parsed.basePath === '/' ? parsed.origin : `${parsed.origin}${parsed.basePath}`;
    const pingUrl = `${pingBase}/api/ping`;
    const req = http.createHttp();
    try {
      const resp = await req.request(pingUrl, {
        method: http.RequestMethod.GET,
        connectTimeout: 5000,
        readTimeout: 5000,
        header: {
          'Accept': 'application/json',
          'User-Agent': 'x.erp-harmony/3.2.0'
        }
        // TLS verification stays enabled by default; never globally bypass invalid certificates.
      });
      const code = Number(resp.responseCode || 0);
      if (code < 200 || code >= 300) {
        return {
          ok: false,
          serverVersion: '',
          companyName: '',
          httpCode: code,
          isLegacyServer: false,
          message: `服务器响应异常（HTTP ${code}），请核对地址或反向代理路径`
        };
      }
      const text = typeof resp.result === 'string' ? resp.result : '';
      let ver = '';
      let companyName = '';
      let serverId = '';
      let deploymentIdentityCertain = false;
      let autoSwitchAllowed = false;
      let deploymentIdentityWarning = '';
      try {
        const body = JSON.parse(text) as Record<string, Object>;
        if (body && body.version) ver = String(body.version);
        if (body && body.company) companyName = String(body.company);
        else if (body && body.companyName) companyName = String(body.companyName);
        if (body && body.deploymentId) serverId = String(body.deploymentId);
        else if (body && body.serverId) serverId = String(body.serverId);
        else if (body && body.instanceId) serverId = String(body.instanceId);
        deploymentIdentityCertain = !!(body && body.deploymentIdentityCertain === true);
        autoSwitchAllowed = deploymentIdentityCertain && !!(body && body.autoSwitchAllowed === true) && serverId.length > 0;
        if (body && body.deploymentIdentityWarning) deploymentIdentityWarning = String(body.deploymentIdentityWarning);
      } catch {
        // non-JSON 200 may be a proxy splash page
      }
      const legacy = isLegacyServerVersion(ver);
      const result: PingResult = {
        ok: true,
        serverVersion: ver,
        companyName,
        serverId,
        deploymentIdentityCertain,
        autoSwitchAllowed,
        httpCode: code,
        isLegacyServer: legacy,
        message: legacy
          ? `连接成功（服务端 v${ver} 低于推荐 v${MIN_RECOMMENDED_SERVER_VERSION}）：单扫启用会话隔离兼容，连续扫码盘点等新能力请升级服务端或改用手工/扫码枪`
          : (deploymentIdentityWarning ? `连接成功（部署身份待确认：${deploymentIdentityWarning}）` : (ver ? `连接成功（服务端 v${ver}）` : '连接成功'))
      };
      if (deploymentIdentityWarning) {
        result.deploymentIdentityWarning = deploymentIdentityWarning;
      }
      return result;
    } catch (err) {
      const detail = err ? String((err as Error).message || err) : '网络不可达';
      const hint = parsed.isHttps
        ? '请确认公网 HTTPS 证书有效、域名与端口可访问'
        : '请确认手机与 x.erp 服务器在同一局域网，且服务已启动';
      return { ok: false, serverVersion: '', companyName: '', httpCode: 0, isLegacyServer: false, message: `${detail}；${hint}` };
    } finally {
      req.destroy();
    }
  }
}
