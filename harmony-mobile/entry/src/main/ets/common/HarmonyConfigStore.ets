import { common } from '@kit.AbilityKit';
import { preferences } from '@kit.ArkData';
import { http } from '@kit.NetworkKit';
import {
  HARMONY_PREFS_NAME,
  normalizeServerUrl,
  scopedStorageKey
} from './HarmonyCoreProtocol';

export interface PingResult {
  ok: boolean;
  serverVersion: string;
  httpCode: number;
  message: string;
}

/**
 * Isolated HarmonyOS preferences store ("xerp_harmony_mobile").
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

  static saveServerUrl(raw: string): string {
    const parsed = normalizeServerUrl(raw);
    if (!parsed.ok) throw new Error(parsed.error);
    if (HarmonyConfigStore.store) {
      HarmonyConfigStore.store.putSync('server', parsed.url);
      HarmonyConfigStore.store.flush();
    }
    return parsed.url;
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
      return { ok: false, serverVersion: '', httpCode: 0, message: parsed.error };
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
          'User-Agent': 'x.erp-harmony/3.1.0'
        }
        // TLS verification stays enabled by default; never globally bypass invalid certificates.
      });
      const code = Number(resp.responseCode || 0);
      if (code < 200 || code >= 300) {
        return {
          ok: false,
          serverVersion: '',
          httpCode: code,
          message: `服务器响应异常（HTTP ${code}），请核对地址或反向代理路径`
        };
      }
      const text = typeof resp.result === 'string' ? resp.result : '';
      let ver = '';
      try {
        const body = JSON.parse(text) as Record<string, Object>;
        if (body && body.version) ver = String(body.version);
      } catch {
        // non-JSON 200 may be a proxy splash page
      }
      return {
        ok: true,
        serverVersion: ver,
        httpCode: code,
        message: ver ? `连接成功（服务端 v${ver}）` : '连接成功'
      };
    } catch (err) {
      const detail = err ? String((err as Error).message || err) : '网络不可达';
      const hint = parsed.isHttps
        ? '请确认公网 HTTPS 证书有效、域名与端口可访问'
        : '请确认手机与 x.erp 服务器在同一局域网，且服务已启动';
      return { ok: false, serverVersion: '', httpCode: 0, message: `${detail}；${hint}` };
    } finally {
      req.destroy();
    }
  }
}
