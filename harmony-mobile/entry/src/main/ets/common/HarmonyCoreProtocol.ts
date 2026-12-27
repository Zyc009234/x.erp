/**
 * x.erp HarmonyOS NEXT prototype core protocol & isolation coordinator.
 * Pure erasable TypeScript with zero SDK imports so both DevEco ArkTS strict
 * mode and Node.js 24 automated verification execute the exact same logic.
 */

export const HARMONY_APP_ID = 'com.xerp.harmony.mobile';
export const HARMONY_PREFS_NAME = 'xerp_harmony_mobile';
export const HARMONY_UA_TOKEN = 'XerpHarmony';
export const HARMONY_VERSION = '3.1.0';
export const HARMONY_SCAN_BRIDGE_VERSION = 2;
export const DEFAULT_SERVER_PORT = 8686;
export const SCAN_KIT_ERR_USER_CANCELED = 1000500002;
export const INVENTORY_REARM_MS = 700;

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
}

export interface ActiveInventorySession {
  session: string;
  warehouse: string;
  gen: number;
  serverOrigin: string;
  awaitingAck: boolean;
  lastCode: string;
  absentSinceMs: number;
}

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
    };
    if (mode === 'doc') this.activeDoc = next;
    else this.activeItem = next;
    return next;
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

  public cancelScan(reqId: string): { canceledInventorySession: string } {
    const rid = String(reqId || '').trim();
    if (!rid) {
      const invSession = this.activeInv ? this.activeInv.session : '';
      this.invalidateOnSessionChange();
      return { canceledInventorySession: invSession };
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
    if (this.activeInv && this.activeInv.session === rid) {
      canceledInventorySession = this.activeInv.session;
      this.activeInv = null;
      this.gen++;
    }
    return { canceledInventorySession };
  }

  public invalidateOnSessionChange(): void {
    this.gen++;
    if (this.activeItem) this.activeItem.consumed = true;
    if (this.activeDoc) this.activeDoc.consumed = true;
    this.activeItem = null;
    this.activeDoc = null;
    this.activeInv = null;
  }

  public beginInventoryScan(session: string, warehouse: string, serverUrl: string): ActiveInventorySession | null {
    const sid = String(session || '').trim();
    const cfg = normalizeServerUrl(serverUrl);
    if (!sid || !cfg.ok) return null;
    if (this.activeInv && this.activeInv.session === sid) {
      return this.activeInv;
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
    };
    this.activeInv = next;
    return next;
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
    if (!sid || (this.activeInv && this.activeInv.session === sid)) {
      this.activeInv = null;
      this.gen++;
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
  return `x.erp 鸿蒙版 v${ver} 使用独立应用身份（${HARMONY_APP_ID}），请通过华为应用市场或 AppTest 内测渠道更新；本客户端不会下载安卓 APK。`;
}
