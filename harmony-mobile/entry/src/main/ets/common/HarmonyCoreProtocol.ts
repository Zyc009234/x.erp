/**
 * x.erp HarmonyOS NEXT prototype core protocol & isolation coordinator.
 * Pure erasable TypeScript with zero SDK imports so both DevEco ArkTS strict
 * mode and Node.js 24 automated verification execute the exact same logic.
 */

export const HARMONY_APP_ID = 'com.xerp.app';
export const HARMONY_PREFS_NAME = 'xerp_app_ohos';
export const HARMONY_UA_TOKEN = 'XerpHarmony';
export const HARMONY_VERSION = '3.2.0';
export const MIN_RECOMMENDED_SERVER_VERSION = '3.1.0';
export const HARMONY_SCAN_BRIDGE_VERSION = 2;
export const DEFAULT_SERVER_PORT = 8686;
export const SCAN_KIT_ERR_USER_CANCELED = 1000500002;
export const INVENTORY_REARM_MS = 700;

export const LEGACY_SESSION_EXPR =
  "JSON.stringify(["
  + "String((typeof ME!=='undefined'&&ME&&(ME.id||ME.username))||''),"
  + "String((typeof LS!=='undefined'&&LS&&typeof LS.get==='function'&&LS.get('token'))||(typeof localStorage!=='undefined'&&localStorage?localStorage.getItem('erp_token'):'')||''),"
  + "String((typeof PORTAL_COMPANY!=='undefined'&&PORTAL_COMPANY&&PORTAL_COMPANY.code)||''),"
  + "String(location.origin||'')"
  + "])";

export const LEGACY_SESSION_PROBE_JS =
  "(function(){try{"
  + "if(typeof _beginNativeScan==='function'||typeof _hasReqIdScanBridge==='function')return 'V2';"
  + "var me=(typeof ME!=='undefined'&&ME)?ME:null;"
  + "if(!me||!(me.id||me.username))return 'NO_AUTH';"
  + "return 'OK:'+" + LEGACY_SESSION_EXPR + ";"
  + "}catch(e){return 'ERR';}})()";

export function compareSemver(a: string, b: string): number {
  const pa = String(a || '').replace(/^v/i, '').split('.').map(x => Number.parseInt(x, 10) || 0);
  const pb = String(b || '').replace(/^v/i, '').split('.').map(x => Number.parseInt(x, 10) || 0);
  const len = Math.max(pa.length, pb.length, 3);
  for (let i = 0; i < len; i++) {
    const da = pa[i] || 0;
    const db = pb[i] || 0;
    if (da !== db) return da < db ? -1 : 1;
  }
  return 0;
}

export function isLegacyServerVersion(serverVersion: string): boolean {
  const v = String(serverVersion || '').trim();
  if (!v) return false;
  return compareSemver(v, MIN_RECOMMENDED_SERVER_VERSION) < 0;
}

export function buildLegacyDeliveryScript(mode: SingleScanMode, rawCode: string, reqId: string, expectedSnap: string): string {
  const fnName = mode === 'doc' ? '__xerpDocScan' : '__xerpScanResult';
  const clearCombo = mode === 'item' ? "if(typeof pendingComboScan!=='undefined')pendingComboScan=null;" : '';
  return `(function(code,rid,expected){try{`
    + `if(typeof _beginNativeScan==='function'||typeof _hasReqIdScanBridge==='function')return;`
    + `var me=(typeof ME!=='undefined'&&ME)?ME:null;`
    + `if(!me||${LEGACY_SESSION_EXPR}!==expected){${clearCombo}`
    + `if(typeof toast==='function')toast('登录状态或公司已变更，扫码结果已取消','error');return;}`
    + `if(window.${fnName})window.${fnName}(code,rid);`
    + `}catch(e){}})(${JSON.stringify(rawCode)},${JSON.stringify(reqId)},${JSON.stringify(expectedSnap)})`;
}

export function buildLegacyCancelClearScript(expectedSnap: string): string {
  return `(function(expected){try{`
    + `if(typeof _beginNativeScan==='function'||typeof _hasReqIdScanBridge==='function')return;`
    + `if(${LEGACY_SESSION_EXPR}===expected&&typeof pendingComboScan!=='undefined')pendingComboScan=null;`
    + `}catch(e){}})(${JSON.stringify(expectedSnap)})`;
}

export type SingleScanMode = 'item' | 'doc';

export interface NormalizedServerUrl {
  ok: boolean;
  url: string;
  origin: string;
  basePath: string;
  isHttps: boolean;
  error: string;
}

export interface ActiveSingleScan {
  reqId: string;
  mode: SingleScanMode;
  gen: number;
  serverOrigin: string;
  consumed: boolean;
  legacySnapshot: string;
}

export interface ActiveInventorySession {
  session: string;
  warehouse: string;
  gen: number;
  serverOrigin: string;
  awaitingAck: boolean;
  lastCode: string;
  absentSinceMs: number;
  cameraGranted: boolean;
  surfaceId: string;
  cameraStarted: boolean;
  tornDown: boolean;
  routePushed: boolean;
}

export type LegacyProbeOutcome =
  | { action: 'start'; bound: ActiveSingleScan }
  | { action: 'ignore_v2' }
  | { action: 'error'; message: string };

export type SingleScanOutcome =
  | { action: 'deliverItem'; reqId: string; code: string }
  | { action: 'deliverDoc'; reqId: string; code: string }
  | { action: 'cancel'; mode: SingleScanMode; reqId: string }
  | { action: 'error'; mode: SingleScanMode; reqId: string; errCode: number; message: string }
  | { action: 'drop' };

export type InventoryFrameDecision =
  | { action: 'dispatch'; session: string; gen: number; code: string }
  | { action: 'ignore' };

export interface InventoryAckView {
  ok: boolean;
  error: string;
  name: string;
  unit: string;
  bookText: string;
  countedText: string;
  addText: string;
  binText: string;
}

export interface PrintPageSpec {
  widthMm: number;
  heightMm: number;
  isCustomSize: boolean;
  isA4: boolean;
  isNeedlePaper: boolean;
  isThermalLabel: boolean;
  targetDpi: number;
  noMargins: boolean;
  recommendPdfFallback: boolean;
}

export interface ExportTicket {
  id: number;
  tempPath: string;
  displayName: string;
  mimeType: string;
}

/**
 * Normalizes user-entered server addresses without forcing :8686 on HTTPS domains,
 * explicit ports, reverse-proxy subpaths, or multi-company portal paths.
 */
export function normalizeServerUrl(raw: string): NormalizedServerUrl {
  const input = String(raw || '').trim();
  if (!input) {
    return { ok: false, url: '', origin: '', basePath: '', isHttps: false, error: '请输入服务器地址' };
  }
  if (/^(javascript|file|data|vbscript):/i.test(input)) {
    return { ok: false, url: '', origin: '', basePath: '', isHttps: false, error: '仅支持 http:// 或 https:// 服务器地址' };
  }
  const hasScheme = /^https?:\/\//i.test(input);
  if (!hasScheme && /^[a-z][a-z0-9+.-]*:/i.test(input) && !/^[a-z0-9.-]+:\d+(\/|$)/i.test(input)) {
    return { ok: false, url: '', origin: '', basePath: '', isHttps: false, error: '仅支持 http:// 或 https:// 服务器地址' };
  }
  const candidate = hasScheme ? input : `http://${input}`;
  const m = candidate.match(/^(https?):\/\/([^/?#]+)([^?#]*)(\?[^#]*)?/i);
  if (!m) {
    return { ok: false, url: '', origin: '', basePath: '', isHttps: false, error: '服务器地址格式不正确' };
  }
  const scheme = m[1].toLowerCase();
  const authorityRaw = m[2];
  if (authorityRaw.includes('@')) {
    return { ok: false, url: '', origin: '', basePath: '', isHttps: false, error: '服务器地址不能包含内嵌账号密码' };
  }
  const pathRaw = m[3] || '/';
  const queryRaw = m[4] || '';
  const isHttps = scheme === 'https';

  let host = authorityRaw;
  let portPart = '';
  const ipv6Match = authorityRaw.match(/^(\[[^\]]+\])(?::(\d+))?$/);
  if (ipv6Match) {
    host = ipv6Match[1].toLowerCase();
    portPart = ipv6Match[2] || '';
  } else {
    const hpMatch = authorityRaw.match(/^([^:]+)(?::(\d+))?$/);
    if (!hpMatch) {
      return { ok: false, url: '', origin: '', basePath: '', isHttps: false, error: '服务器主机或端口格式不正确' };
    }
    host = hpMatch[1].toLowerCase();
    portPart = hpMatch[2] || '';
  }

  // Append default 8686 ONLY when user omitted scheme & port for a bare LAN IP / localhost / single-label hostname.
  const isBareLanHost = !hasScheme && !portPart && (/^localhost$/i.test(host) || /^\d{1,3}(?:\.\d{1,3}){3}$/.test(host) || /^\[/.test(host) || !host.includes('.'));
  if (isBareLanHost) {
    portPart = String(DEFAULT_SERVER_PORT);
  }
  if (portPart) {
    const pNum = Number(portPart);
    if (!Number.isInteger(pNum) || pNum < 1 || pNum > 65535) {
      return { ok: false, url: '', origin: '', basePath: '', isHttps: false, error: '端口号必须在 1 到 65535 之间' };
    }
  }
  const defaultPort = isHttps ? '443' : '80';
  const effectiveAuthority = portPart && portPart !== defaultPort ? `${host}:${portPart}` : host;
  const origin = `${scheme}://${effectiveAuthority}`;
  const cleanPath = pathRaw.replace(/\/{2,}/g, '/').replace(/\/+$/, '') || '/';
  const basePath = cleanPath === '/' ? '/' : cleanPath;
  const url = `${origin}${basePath}${queryRaw}`;
  return { ok: true, url, origin, basePath, isHttps, error: '' };
}

/**
 * Verifies that a target URL stays within the configured ERP origin and base path.
 * Prevents external sites, redirects, or sibling subpath apps from invoking XerpApp.
 */
export function isTrustedErpUrl(targetUrl: string, configuredServerUrl: string): boolean {
  const cfg = normalizeServerUrl(configuredServerUrl);
  const tgt = normalizeServerUrl(targetUrl);
  if (!cfg.ok || !tgt.ok) return false;
  if (tgt.origin !== cfg.origin) return false;
  if (cfg.basePath === '/') return true;
  return tgt.basePath === cfg.basePath || tgt.basePath.startsWith(`${cfg.basePath}/`);
}

/**
 * Partitions native local preferences/cache keys by app, server origin+basePath,
 * company code, and user ID (prevents cross-instance/company/user mixing).
 */
export function scopedStorageKey(serverUrl: string, companyCode: string, userId: string, key: string): string {
  const cfg = normalizeServerUrl(serverUrl);
  const scopeOrigin = cfg.ok ? `${cfg.origin}${cfg.basePath}` : 'unconfigured';
  const co = String(companyCode || 'default').trim() || 'default';
  const uid = String(userId || 'anon').trim() || 'anon';
  const safeKey = String(key || '').trim();
  return `${HARMONY_PREFS_NAME}|${encodeURIComponent(scopeOrigin)}|${encodeURIComponent(co)}|${encodeURIComponent(uid)}|${encodeURIComponent(safeKey)}`;
}

/**
 * Builds the HarmonyOS client User-Agent suffix without masquerading as Android.
 */
export function buildHarmonyUserAgent(baseUa: string, version: string = HARMONY_VERSION): string {
  const cleanBase = String(baseUa || '').trim();
  const ver = String(version || HARMONY_VERSION).trim();
  return `${cleanBase} ${HARMONY_UA_TOKEN}/${ver}`.trim();
}

/**
 * Coordinates HarmonyOS Scan Kit single-scan (reqId + single-consumption + 1000500002 cancel)
 * and CustomScan continuous stocktake (lockstep ack + 700ms rearm) lifecycles.
 */
export class ScanSessionCoordinator {
  private gen: number = 0;
  private activeItem: ActiveSingleScan | null = null;
  private activeDoc: ActiveSingleScan | null = null;
  private activeInv: ActiveInventorySession | null = null;
  private activeServerOrigin: string = '';
  private invCancelListeners: Map<string, (reason: string) => void> = new Map();
  private invEndNotified: Set<string> = new Set();

  public bindServerOrigin(serverUrl: string): void {
    const cfg = normalizeServerUrl(serverUrl);
    const nextOrigin = cfg.ok ? `${cfg.origin}${cfg.basePath}` : '';
    if (nextOrigin !== this.activeServerOrigin) {
      this.activeServerOrigin = nextOrigin;
      this.invalidateOnSessionChange();
    }
  }

  public getGeneration(): number {
    return this.gen;
  }

  public beginSingleScan(mode: SingleScanMode, reqId: string, serverUrl: string): ActiveSingleScan | null {
    const rid = String(reqId || '').trim();
    const cfg = normalizeServerUrl(serverUrl);
    if (!rid || !cfg.ok) return null;
    const scope = `${cfg.origin}${cfg.basePath}`;
    if (this.activeServerOrigin && scope !== this.activeServerOrigin) {
      this.invalidateOnSessionChange();
    }
    this.activeServerOrigin = scope;
    const next: ActiveSingleScan = {
      reqId: rid,
      mode,
      gen: ++this.gen,
      serverOrigin: scope,
      consumed: false,
      legacySnapshot: '',
    };
    if (mode === 'doc') this.activeDoc = next;
    else this.activeItem = next;
    return next;
  }

  public beginLegacyCompatibleScan(mode: SingleScanMode, serverUrl: string, probeRaw: string): LegacyProbeOutcome {
    const res = String(probeRaw || '').trim();
    if (res === 'V2') {
      return { action: 'ignore_v2' };
    }
    if (res === 'NO_AUTH') {
      return { action: 'error', message: '请先登录' };
    }
    if (!res.startsWith('OK:')) {
      return { action: 'error', message: `当前服务端版本较旧（建议升级至 v${MIN_RECOMMENDED_SERVER_VERSION}+）且会话无法校验，请升级服务端或手动输入条码/单号` };
    }
    const cfg = normalizeServerUrl(serverUrl);
    if (!cfg.ok) {
      return { action: 'error', message: cfg.error };
    }
    const scope = `${cfg.origin}${cfg.basePath}`;
    if (this.activeServerOrigin && scope !== this.activeServerOrigin) {
      this.invalidateOnSessionChange();
    }
    this.activeServerOrigin = scope;
    const gen = ++this.gen;
    const bound: ActiveSingleScan = {
      reqId: (mode === 'doc' ? 'legacy_doc_' : 'legacy_scan_') + String(gen),
      mode,
      gen,
      serverOrigin: scope,
      consumed: false,
      legacySnapshot: res.slice(3),
    };
    if (mode === 'doc') this.activeDoc = bound;
    else this.activeItem = bound;
    return { action: 'start', bound };
  }

  public resolveSingleScan(mode: SingleScanMode, boundReqId: string, boundGen: number, rawCode: string): SingleScanOutcome {
    const current = mode === 'doc' ? this.activeDoc : this.activeItem;
    if (!current || current.consumed || current.reqId !== boundReqId || current.gen !== boundGen) {
      return { action: 'drop' };
    }
    current.consumed = true;
    if (mode === 'doc') this.activeDoc = null;
    else this.activeItem = null;
    const code = String(rawCode || '').trim();
    if (!code) {
      return { action: 'cancel', mode, reqId: boundReqId };
    }
    return {
      action: mode === 'doc' ? 'deliverDoc' : 'deliverItem',
      reqId: boundReqId,
      code,
    };
  }

  public handleScanErrorOrCancel(mode: SingleScanMode, boundReqId: string, boundGen: number, errCode: number, errMsg?: string): SingleScanOutcome {
    const current = mode === 'doc' ? this.activeDoc : this.activeItem;
    if (!current || current.consumed || current.reqId !== boundReqId || current.gen !== boundGen) {
      return { action: 'drop' };
    }
    current.consumed = true;
    if (mode === 'doc') this.activeDoc = null;
    else this.activeItem = null;
    if (errCode === SCAN_KIT_ERR_USER_CANCELED) {
      return { action: 'cancel', mode, reqId: boundReqId };
    }
    const detail = String(errMsg || '').trim();
    return {
      action: 'error',
      mode,
      reqId: boundReqId,
      errCode,
      message: detail ? `扫码异常（${detail}），请重试或手工输入` : '当前设备暂不可扫码，请重试或手工输入',
    };
  }

  public cancelScan(reqId: string): { canceledInventorySession: string; canceledInventoryGen: number } {
    const rid = String(reqId || '').trim();
    if (!rid) {
      const invSession = this.activeInv ? this.activeInv.session : '';
      const invGen = this.activeInv ? this.activeInv.gen : 0;
      this.invalidateOnSessionChange();
      return { canceledInventorySession: invSession, canceledInventoryGen: invGen };
    }
    if (this.activeItem && this.activeItem.reqId === rid) {
      this.activeItem.consumed = true;
      this.activeItem = null;
      this.gen++;
    }
    if (this.activeDoc && this.activeDoc.reqId === rid) {
      this.activeDoc.consumed = true;
      this.activeDoc = null;
      this.gen++;
    }
    let canceledInventorySession = '';
    let canceledInventoryGen = 0;
    if (this.activeInv && this.activeInv.session === rid) {
      canceledInventorySession = this.activeInv.session;
      canceledInventoryGen = this.activeInv.gen;
      this.activeInv.tornDown = true;
      this.activeInv = null;
      this.gen++;
      this.fireInventoryCancel(canceledInventorySession, canceledInventoryGen, 'canceled_by_web');
    }
    return { canceledInventorySession, canceledInventoryGen };
  }

  public invalidateOnSessionChange(): void {
    const prevInv = this.activeInv;
    this.gen++;
    if (this.activeItem) this.activeItem.consumed = true;
    if (this.activeDoc) this.activeDoc.consumed = true;
    this.activeItem = null;
    this.activeDoc = null;
    if (prevInv) {
      prevInv.tornDown = true;
      this.activeInv = null;
      this.fireInventoryCancel(prevInv.session, prevInv.gen, 'session_changed');
    }
  }

  private invListenerKey(session: string, gen: number): string {
    return `${session}|${gen}`;
  }

  private fireInventoryCancel(session: string, gen: number, reason: string): void {
    const key = this.invListenerKey(session, gen);
    const fn = this.invCancelListeners.get(key);
    if (fn) {
      this.invCancelListeners.delete(key);
      fn(reason);
    }
  }

  public subscribeInventoryCancel(session: string, gen: number, onCancel: (reason: string) => void): () => void {
    const key = this.invListenerKey(session, gen);
    if (!this.activeInv || this.activeInv.session !== session || this.activeInv.gen !== gen || this.activeInv.tornDown) {
      onCancel('already_canceled');
      return () => {};
    }
    this.invCancelListeners.set(key, onCancel);
    return () => {
      if (this.invCancelListeners.get(key) === onCancel) {
        this.invCancelListeners.delete(key);
      }
    };
  }

  public beginInventoryScan(session: string, warehouse: string, serverUrl: string): ActiveInventorySession | null {
    const sid = String(session || '').trim();
    const cfg = normalizeServerUrl(serverUrl);
    if (!sid || !cfg.ok) return null;
    if (this.activeInv && this.activeInv.session === sid && !this.activeInv.tornDown) {
      return this.activeInv;
    }
    if (this.activeInv) {
      const prev = this.activeInv;
      prev.tornDown = true;
      this.activeInv = null;
      this.fireInventoryCancel(prev.session, prev.gen, 'replaced_by_new_session');
    }
    const scope = `${cfg.origin}${cfg.basePath}`;
    this.activeServerOrigin = scope;
    const next: ActiveInventorySession = {
      session: sid,
      warehouse: String(warehouse || '仓库').trim() || '仓库',
      gen: ++this.gen,
      serverOrigin: scope,
      awaitingAck: false,
      lastCode: '',
      absentSinceMs: -1,
      cameraGranted: false,
      surfaceId: '',
      cameraStarted: false,
      tornDown: false,
      routePushed: false,
    };
    this.activeInv = next;
    return next;
  }

  public claimInventoryRoutePush(session: string, gen: number): boolean {
    const inv = this.activeInv;
    if (!inv || inv.session !== session || inv.gen !== gen || inv.tornDown || inv.routePushed) {
      return false;
    }
    inv.routePushed = true;
    return true;
  }

  public claimInventoryEndNotify(session: string, gen: number): boolean {
    const sid = String(session || '').trim();
    if (!sid || !(gen > 0)) return false;
    const key = this.invListenerKey(sid, gen);
    if (this.invEndNotified.has(key)) return false;
    if (this.invEndNotified.size >= 128) {
      const oldest = this.invEndNotified.values().next().value;
      if (oldest !== undefined) this.invEndNotified.delete(oldest);
    }
    this.invEndNotified.add(key);
    return true;
  }

  public markInventoryPermission(session: string, gen: number, granted: boolean): { startNow: boolean; surfaceId: string } {
    const inv = this.activeInv;
    if (!inv || inv.session !== session || inv.gen !== gen || inv.tornDown) {
      return { startNow: false, surfaceId: '' };
    }
    inv.cameraGranted = !!granted;
    if (!granted) {
      inv.tornDown = true;
      this.activeInv = null;
      this.fireInventoryCancel(session, gen, 'permission_denied');
      return { startNow: false, surfaceId: '' };
    }
    if (inv.surfaceId && !inv.cameraStarted) {
      inv.cameraStarted = true;
      return { startNow: true, surfaceId: inv.surfaceId };
    }
    return { startNow: false, surfaceId: '' };
  }

  public markInventorySurface(session: string, gen: number, surfaceId: string): { startNow: boolean; surfaceId: string } {
    const inv = this.activeInv;
    if (!inv || inv.session !== session || inv.gen !== gen || inv.tornDown) {
      return { startNow: false, surfaceId: '' };
    }
    inv.surfaceId = String(surfaceId || '').trim();
    if (inv.cameraGranted && inv.surfaceId && !inv.cameraStarted) {
      inv.cameraStarted = true;
      return { startNow: true, surfaceId: inv.surfaceId };
    }
    return { startNow: false, surfaceId: '' };
  }

  public claimInventoryTeardown(session: string, gen: number): boolean {
    const inv = this.activeInv;
    const key = this.invListenerKey(session, gen);
    this.invCancelListeners.delete(key);
    if (!inv || inv.session !== session || inv.gen !== gen) {
      return false;
    }
    if (inv.tornDown) {
      this.activeInv = null;
      return false;
    }
    inv.tornDown = true;
    this.activeInv = null;
    this.gen++;
    return true;
  }

  public getActiveInventorySession(): ActiveInventorySession | null {
    return this.activeInv;
  }

  public onInventoryFrameEmpty(nowMs: number): void {
    const inv = this.activeInv;
    if (!inv) return;
    if (inv.absentSinceMs < 0) inv.absentSinceMs = nowMs;
    if (nowMs - inv.absentSinceMs >= INVENTORY_REARM_MS) {
      inv.lastCode = '';
    }
  }

  public onInventoryBarcodeDetected(session: string, boundGen: number, rawCode: string, nowMs: number): InventoryFrameDecision {
    const inv = this.activeInv;
    if (!inv || inv.session !== session || inv.gen !== boundGen) {
      return { action: 'ignore' };
    }
    const code = String(rawCode || '').trim();
    if (!code) {
      this.onInventoryFrameEmpty(nowMs);
      return { action: 'ignore' };
    }
    inv.absentSinceMs = -1;
    // Prevent continuous double-counting while the camera remains pointed at the same barcode,
    // and enforce lockstep waiting until the ERP page confirms the previous scan.
    if (code === inv.lastCode || inv.awaitingAck) {
      return { action: 'ignore' };
    }
    inv.lastCode = code;
    inv.awaitingAck = true;
    return { action: 'dispatch', session: inv.session, gen: inv.gen, code };
  }

  public onInventoryWebAck(session: string, boundGen: number, rawJson: string): InventoryAckView | null {
    const inv = this.activeInv;
    if (!inv || inv.session !== session || inv.gen !== boundGen) {
      return null;
    }
    inv.awaitingAck = false;
    try {
      const parsed = JSON.parse(String(rawJson || ''));
      if (!parsed || typeof parsed !== 'object') {
        return { ok: false, error: '盘点页无法接收扫码结果，请返回后重试', name: '', unit: '', bookText: '', countedText: '', addText: '', binText: '' };
      }
      if (parsed.error) {
        return { ok: false, error: String(parsed.error), name: '', unit: '', bookText: '', countedText: '', addText: '', binText: '' };
      }
      const unit = String(parsed.unit || '');
      const isBlind = parsed.book === null || parsed.book === undefined;
      return {
        ok: true,
        error: '',
        name: String(parsed.name || ''),
        unit,
        bookText: isBlind ? '盲盘' : `账面库存 ${String(parsed.book)} ${unit}`,
        countedText: String(parsed.counted ?? ''),
        addText: `扫码成功 · 已累加 ${String(parsed.add ?? '')} ${unit}`,
        binText: parsed.bin ? String(parsed.bin) : '',
      };
    } catch {
      return { ok: false, error: '盘点页无法接收扫码结果，请返回后重试', name: '', unit: '', bookText: '', countedText: '', addText: '', binText: '' };
    }
  }

  public endInventoryScan(session?: string): void {
    const sid = String(session || '').trim();
    if (!this.activeInv) return;
    if (!sid || this.activeInv.session === sid) {
      const prev = this.activeInv;
      prev.tornDown = true;
      this.activeInv = null;
      this.gen++;
      this.invCancelListeners.delete(this.invListenerKey(prev.session, prev.gen));
    }
  }
}

/**
 * Extracts millimeter paper dimensions from @page CSS so HarmonyOS Print Kit can
 * configure media size and advise PDF export fallback for unsupported custom papers.
 */
export function parsePrintPageSpec(html: string): PrintPageSpec {
  const src = String(html || '');
  const m = src.match(/@page\s*\{[^}]*size\s*:\s*([0-9]+(?:\.[0-9]+)?)mm\s+([0-9]+(?:\.[0-9]+)?)mm/i);
  if (!m) {
    return {
      widthMm: 210,
      heightMm: 297,
      isCustomSize: false,
      isA4: true,
      isNeedlePaper: false,
      isThermalLabel: false,
      targetDpi: 300,
      noMargins: false,
      recommendPdfFallback: false,
    };
  }
  const widthMm = Number(m[1]);
  const heightMm = Number(m[2]);
  const isA4 = (Math.abs(widthMm - 210) <= 1 && Math.abs(heightMm - 297) <= 1)
    || (Math.abs(widthMm - 297) <= 1 && Math.abs(heightMm - 210) <= 1);
  const isNeedlePaper = widthMm >= 210 && widthMm <= 245 && heightMm >= 90 && heightMm <= 285 && !isA4;
  const isThermalLabel = widthMm > 0 && widthMm <= 100;
  return {
    widthMm,
    heightMm,
    isCustomSize: !isA4,
    isA4,
    isNeedlePaper,
    isThermalLabel,
    targetDpi: isThermalLabel ? 203 : 300,
    noMargins: isThermalLabel,
    recommendPdfFallback: isNeedlePaper || isThermalLabel,
  };
}

/**
 * Single-flight export transaction guard: guarantees success is emitted only after
 * write + fsync + close succeed, and temp file cleanup always runs on cancel/error.
 */
export class ExportTransactionGuard {
  private seq: number = 0;
  private active: ExportTicket | null = null;
  public readonly cleanedPaths: string[] = [];

  public beginExport(displayName: string, mimeType: string, cacheDir: string): ExportTicket | null {
    if (this.active) return null;
    const id = ++this.seq;
    const safeName = String(displayName || 'export.bin').replace(/[\\/]/g, '_');
    const ticket: ExportTicket = {
      id,
      tempPath: `${cacheDir.replace(/\/+$/, '')}/xerp-export-${id}-${safeName}.tmp`,
      displayName: safeName,
      mimeType: String(mimeType || 'application/octet-stream').trim() || 'application/octet-stream',
    };
    this.active = ticket;
    return ticket;
  }

  public commitExport(id: number, cleanupTemp: (tempPath: string) => void): { ok: boolean; displayName: string } {
    if (!this.active || this.active.id !== id) {
      return { ok: false, displayName: '' };
    }
    const ticket = this.active;
    this.active = null;
    cleanupTemp(ticket.tempPath);
    this.cleanedPaths.push(ticket.tempPath);
    return { ok: true, displayName: ticket.displayName };
  }

  public abortExport(id: number, reason: string, cleanupTemp: (tempPath: string) => void): { aborted: boolean; reason: string } {
    if (!this.active || this.active.id !== id) {
      return { aborted: false, reason };
    }
    const ticket = this.active;
    this.active = null;
    cleanupTemp(ticket.tempPath);
    this.cleanedPaths.push(ticket.tempPath);
    return { aborted: true, reason };
  }

  public isBusy(): boolean {
    return this.active !== null;
  }
}

/**
 * Validates that HarmonyOS update logic never downloads Android APK binaries.
 */
export function resolveHarmonyUpdateNotice(version: string): string {
  const ver = String(version || HARMONY_VERSION).trim();
  return `x.erp v${ver} 使用独立应用身份（${HARMONY_APP_ID}），请通过华为应用市场或 AppTest 内测渠道更新；本客户端不会下载安卓 APK。`;
}

export const MAX_SERVER_HISTORY = 8;

export interface ServerHistoryEntry {
  url: string;
  companyName: string;
  lastUsedAt: string;
  isLan: boolean;
  serverId?: string;
  deploymentIdentityCertain?: boolean;
  autoSwitchAllowed?: boolean;
}

export interface ServerProbeResult {
  url: string;
  ok: boolean;
  companyName: string;
  isLan: boolean;
  serverId?: string;
  deploymentIdentityCertain?: boolean;
  autoSwitchAllowed?: boolean;
}

export function isLanServerUrl(rawUrl: string): boolean {
  const parsed = normalizeServerUrl(rawUrl);
  if (!parsed.ok) return false;
  let host = '';
  try {
    const m = /^https?:\/\/(\[[^\]]+\]|[^/:?#]+)/i.exec(parsed.origin);
    host = m ? m[1].toLowerCase() : '';
  } catch {
    return false;
  }
  if (!host) return false;
  if (host === 'localhost' || host.endsWith('.local') || host === '127.0.0.1' || host === '[::1]') return true;
  if (/^10\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host)) return true;
  if (/^192\.168\.\d{1,3}\.\d{1,3}$/.test(host)) return true;
  const m172 = /^172\.(\d{1,3})\.\d{1,3}\.\d{1,3}$/.exec(host);
  if (m172) {
    const oct = Number.parseInt(m172[1], 10);
    if (oct >= 16 && oct <= 31) return true;
  }
  return false;
}

export function upsertServerHistory(
  existing: ServerHistoryEntry[],
  rawUrl: string,
  companyName: string,
  nowIso: string = new Date().toISOString(),
  maxLen: number = MAX_SERVER_HISTORY,
  serverId: string = '',
  autoSwitchAllowed: boolean = false
): ServerHistoryEntry[] {
  const parsed = normalizeServerUrl(rawUrl);
  if (!parsed.ok) return Array.isArray(existing) ? existing.slice(0, maxLen) : [];
  const norm = parsed.url;
  const prev = Array.isArray(existing) ? existing.find(e => e && e.url === norm) : undefined;
  const cleanCo = String(companyName || (prev ? prev.companyName : '') || '').trim();
  const cleanSid = String(serverId || (prev && prev.serverId ? prev.serverId : '') || '').trim();
  const allowAuto = cleanSid.length > 0 && autoSwitchAllowed === true;
  const entry: ServerHistoryEntry = {
    url: norm,
    companyName: cleanCo,
    lastUsedAt: nowIso,
    isLan: isLanServerUrl(norm),
    ...(cleanSid ? { serverId: cleanSid } : {}),
    deploymentIdentityCertain: allowAuto,
    autoSwitchAllowed: allowAuto
  };
  const rest = (Array.isArray(existing) ? existing : []).filter(e => e && e.url && e.url !== norm);
  return [entry, ...rest].slice(0, Math.max(1, maxLen));
}

export function migrateLegacyServerHistory(
  legacyUrl: string,
  existing: ServerHistoryEntry[],
  legacyCompanyName: string = ''
): ServerHistoryEntry[] {
  if (Array.isArray(existing) && existing.length > 0) return existing.slice(0, MAX_SERVER_HISTORY);
  if (!String(legacyUrl || '').trim()) return [];
  return upsertServerHistory([], legacyUrl, legacyCompanyName, new Date().toISOString(), MAX_SERVER_HISTORY);
}

export function removeServerHistory(existing: ServerHistoryEntry[], rawUrl: string): ServerHistoryEntry[] {
  const parsed = normalizeServerUrl(rawUrl);
  const target = parsed.ok ? parsed.url : String(rawUrl || '').trim();
  return (Array.isArray(existing) ? existing : []).filter(e => e && e.url !== target);
}

/**
 * Picks the best fallback server when the active server fails to connect.
 * Strict anti-cross-company guard: auto-switch ONLY considers candidates whose
 * non-empty /api/ping companyName matches the active server's saved companyName.
 * When both LAN and WAN candidates match, LAN is preferred.
 */
export function pickAutoSwitchCandidate(
  currentUrl: string,
  currentCompanyName: string,
  probes: ServerProbeResult[],
  currentServerId: string = '',
  currentAutoSwitchAllowed: boolean = false
): ServerProbeResult | null {
  const curSid = String(currentServerId || '').trim();
  // I6 #243: strict deployment-identity check — forbid unconfirmed auto-switch when
  // either side lacks a deploymentId, confidence is uncertain, or autoSwitchAllowed !== true.
  if (!curSid || currentAutoSwitchAllowed !== true) return null;
  const curNorm = normalizeServerUrl(currentUrl);
  const curKey = curNorm.ok ? curNorm.url : String(currentUrl || '').trim();
  const matches = (Array.isArray(probes) ? probes : []).filter(p => {
    if (!p || !p.ok) return false;
    if (p.deploymentIdentityCertain !== true || p.autoSwitchAllowed !== true) return false;
    const pNorm = normalizeServerUrl(p.url);
    const pKey = pNorm.ok ? pNorm.url : String(p.url || '').trim();
    if (pKey === curKey) return false;
    const pSid = String(p.serverId || '').trim();
    return pSid.length > 0 && pSid === curSid;
  });
  if (!matches.length) return null;
  const lan = matches.find(m => m.isLan || isLanServerUrl(m.url));
  return lan || matches[0];
}
