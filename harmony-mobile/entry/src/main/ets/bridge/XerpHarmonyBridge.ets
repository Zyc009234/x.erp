import { common, Want } from '@kit.AbilityKit';
import { promptAction, router } from '@kit.ArkUI';
import { BusinessError, print } from '@kit.BasicServicesKit';
import { fileIo as fs, fileUri, picker } from '@kit.CoreFileKit';
import { scanBarcode, scanCore } from '@kit.ScanKit';
import { util } from '@kit.ArkTS';
import { webview } from '@kit.ArkWeb';
import {
  ActiveSingleScan,
  ExportTransactionGuard,
  HARMONY_SCAN_BRIDGE_VERSION,
  HARMONY_VERSION,
  LEGACY_SESSION_PROBE_JS,
  MIN_RECOMMENDED_SERVER_VERSION,
  ScanSessionCoordinator,
  SingleScanMode,
  SingleScanOutcome,
  buildLegacyCancelClearScript,
  buildLegacyDeliveryScript,
  isTrustedErpUrl,
  parsePrintPageSpec,
  resolveHarmonyUpdateNotice
} from '../common/HarmonyCoreProtocol';

export interface PrintJobPayload {
  title: string;
  html: string;
  widthMm: number;
  heightMm: number;
  recommendPdfFallback: boolean;
}

export interface HarmonyBridgeCallbacks {
  getCurrentUrl: () => string;
  getServerUrl: () => string;
  evalJs: (script: string) => void;
  evalJsAsync: (script: string) => Promise<string>;
  onChangeServer: () => void;
  onRetry: () => void;
  onStartPrintJob: (job: PrintJobPayload) => void;
}

/**
 * HarmonyOS NEXT window.XerpApp bridge (v2 scan protocol, origin-restricted).
 * Registers synchronously before ArkWeb page load so src/index.html detects:
 * - edition() === 'mobile'
 * - platform() === 'harmony'
 * - scanBridgeVersion() === 2
 */
export class XerpHarmonyBridge {
  private readonly context: common.UIAbilityContext;
  private readonly cb: HarmonyBridgeCallbacks;
  public readonly coordinator: ScanSessionCoordinator = new ScanSessionCoordinator();
  private readonly exportGuard: ExportTransactionGuard = new ExportTransactionGuard();
  private readonly base64Helper: util.Base64Helper = new util.Base64Helper();
  private printBusy: boolean = false;
  private legacyScanWarned: boolean = false;

  constructor(context: common.UIAbilityContext, cb: HarmonyBridgeCallbacks) {
    this.context = context;
    this.cb = cb;
  }

  private assertTrusted(): boolean {
    const cur = this.cb.getCurrentUrl();
    const srv = this.cb.getServerUrl();
    if (!cur || !srv) return false;
    return isTrustedErpUrl(cur, srv);
  }

  // ---------- Synchronous Identity & Capability Queries ----------
  version(): string {
    return HARMONY_VERSION;
  }

  edition(): string {
    return 'mobile';
  }

  platform(): string {
    return 'harmony';
  }

  server(): string {
    return this.cb.getServerUrl();
  }

  scanBridgeVersion(): number {
    return HARMONY_SCAN_BRIDGE_VERSION;
  }

  // ---------- Navigation / Diagnostics / Update ----------
  changeServer(): void {
    this.coordinator.invalidateOnSessionChange();
    this.cb.onChangeServer();
  }

  retry(): void {
    this.coordinator.invalidateOnSessionChange();
    this.cb.onRetry();
  }

  checkAppUpdate(): void {
    if (!this.assertTrusted()) return;
    this.toast(resolveHarmonyUpdateNotice(HARMONY_VERSION));
  }

  toast(msg: string): void {
    try {
      promptAction.showToast({ message: String(msg || ''), duration: 2800 });
    } catch {
      // ignore toast errors when backgrounded
    }
  }

  // ---------- ① Single Scan (Scan Kit default UI + reqId + 1000500002 cancel + H1 guarded legacy compat) ----------
  scanWithReq(reqId: string): void {
    this.startSingleScan('item', reqId);
  }

  scanDocumentWithReq(reqId: string): void {
    this.startSingleScan('doc', reqId);
  }

  // H1: Guarded legacy 0-arg scan() / scanDocument() strictly for pre-v3.1.0 servers.
  // Never delivers results without session snapshot verification; refuses v2 pages.
  scan(): void {
    this.startLegacyCompatibleScan('item');
  }

  scanDocument(): void {
    this.startLegacyCompatibleScan('doc');
  }

  cancelScan(reqId: string): void {
    if (!this.assertTrusted()) return;
    const res = this.coordinator.cancelScan(reqId);
    if (res.canceledInventorySession) {
      this.notifyInventoryScanEnd(res.canceledInventorySession, res.canceledInventoryGen);
    }
  }

  resetLegacyWarning(): void {
    this.legacyScanWarned = false;
  }

  private decodeJsString(raw: string): string {
    const s = String(raw || '').trim();
    if (!s || s === 'null') return '';
    try {
      const parsed = JSON.parse(s) as Object;
      return typeof parsed === 'string' ? parsed : '';
    } catch {
      return '';
    }
  }

  private startLegacyCompatibleScan(mode: SingleScanMode): void {
    if (!this.assertTrusted()) return;
    const probeGen = this.coordinator.getGeneration();
    this.cb.evalJsAsync(LEGACY_SESSION_PROBE_JS).then((raw: string) => {
      if (this.coordinator.getGeneration() !== probeGen) return;
      const probe = this.decodeJsString(raw);
      const outcome = this.coordinator.beginLegacyCompatibleScan(mode, this.cb.getServerUrl(), probe);
      if (outcome.action === 'ignore_v2') return;
      if (outcome.action === 'error') {
        this.toast(outcome.message);
        return;
      }
      if (!this.legacyScanWarned) {
        this.legacyScanWarned = true;
        this.toast(`服务端低于 v${MIN_RECOMMENDED_SERVER_VERSION}，已启用会话隔离兼容扫码；建议升级服务端`);
      }
      this.runScanKitDefault(outcome.bound);
    }).catch(() => {
      this.toast(`当前服务端版本较旧（建议升级至 v${MIN_RECOMMENDED_SERVER_VERSION}+），请手动输入条码/单号或使用扫码枪`);
    });
  }

  private startSingleScan(mode: SingleScanMode, reqId: string): void {
    if (!this.assertTrusted()) return;
    const bound = this.coordinator.beginSingleScan(mode, reqId, this.cb.getServerUrl());
    if (!bound) return;
    this.runScanKitDefault(bound);
  }

  private runScanKitDefault(bound: ActiveSingleScan): void {
    const options: scanBarcode.ScanOptions = {
      scanTypes: [scanCore.ScanType.ALL],
      enableMultiMode: false,
      enableAlbum: true
    };
    scanBarcode.startScanForResult(this.context, options).then((result: scanBarcode.ScanResult) => {
      const outcome = this.coordinator.resolveSingleScan(
        bound.mode,
        bound.reqId,
        bound.gen,
        result?.originalValue || ''
      );
      this.dispatchSingleScanOutcome(outcome, bound.legacySnapshot);
    }).catch((err: BusinessError) => {
      const outcome = this.coordinator.handleScanErrorOrCancel(
        bound.mode,
        bound.reqId,
        bound.gen,
        Number(err?.code || 0),
        String(err?.message || '')
      );
      this.dispatchSingleScanOutcome(outcome, bound.legacySnapshot);
    });
  }

  private dispatchSingleScanOutcome(
    outcome: SingleScanOutcome,
    legacySnapshot: string
  ): void {
    if (outcome.action === 'drop') return;
    if (legacySnapshot) {
      if (outcome.action === 'deliverItem') {
        this.cb.evalJs(buildLegacyDeliveryScript('item', outcome.code, outcome.reqId, legacySnapshot));
      } else if (outcome.action === 'deliverDoc') {
        this.cb.evalJs(buildLegacyDeliveryScript('doc', outcome.code, outcome.reqId, legacySnapshot));
      } else {
        this.cb.evalJs(buildLegacyCancelClearScript(legacySnapshot));
        if (outcome.action === 'error') this.toast(outcome.message);
      }
      return;
    }
    if (outcome.action === 'deliverItem') {
      this.cb.evalJs(`window.__xerpScanResult&&window.__xerpScanResult(${JSON.stringify(outcome.code)},${JSON.stringify(outcome.reqId)})`);
    } else if (outcome.action === 'deliverDoc') {
      this.cb.evalJs(`window.__xerpDocScan&&window.__xerpDocScan(${JSON.stringify(outcome.code)},${JSON.stringify(outcome.reqId)})`);
    } else if (outcome.action === 'cancel') {
      const fn = outcome.mode === 'doc' ? '__xerpDocScanCancel' : '__xerpScanCancel';
      this.cb.evalJs(`window.${fn}&&window.${fn}(${JSON.stringify(outcome.reqId)})`);
    } else if (outcome.action === 'error') {
      const fn = outcome.mode === 'doc' ? '__xerpDocScanCancel' : '__xerpScanCancel';
      this.cb.evalJs(`window.${fn}&&window.${fn}(${JSON.stringify(outcome.reqId)})`);
      this.toast(outcome.message);
    }
  }

  // ---------- ② Continuous Stocktake Scan (CustomScan page) ----------
  scanInventory(session: string, warehouse: string): void {
    if (!this.assertTrusted()) return;
    const active = this.coordinator.beginInventoryScan(session, warehouse, this.cb.getServerUrl());
    if (!active) return;
    if (!this.coordinator.claimInventoryRoutePush(active.session, active.gen)) {
      return;
    }
    router.pushUrl({
      url: 'pages/InventoryScanPage',
      params: {
        session: active.session,
        warehouse: active.warehouse,
        gen: active.gen
      }
    }).catch(() => {
      this.coordinator.endInventoryScan(active.session);
      this.notifyInventoryScanEnd(active.session, active.gen);
      this.toast('无法打开连续扫码盘点页，请重试');
    });
  }

  async sendInventoryBarcodeToWeb(session: string, gen: number, code: string): Promise<string> {
    return await this.cb.evalJsAsync(
      `window.__xerpInventoryScan&&window.__xerpInventoryScan(${JSON.stringify(session)},${JSON.stringify(code)})`
    );
  }

  notifyInventoryScanEnd(session: string, gen: number = 0): void {
    if (gen > 0 && !this.coordinator.claimInventoryEndNotify(session, gen)) {
      return;
    }
    this.cb.evalJs(`window.__xerpInventoryScanEnd&&window.__xerpInventoryScanEnd(${JSON.stringify(session)})`);
  }

  // ---------- ③ Print (isolated bridge-free ArkWeb + Web Print Adapter / API 14 createPdf fallback) ----------
  print(title: string, html: string): void {
    if (!this.assertTrusted()) return;
    if (this.printBusy) {
      this.toast('正在准备打印任务，请完成当前任务后重试');
      return;
    }
    this.printBusy = true;
    const spec = parsePrintPageSpec(html);
    if (spec.recommendPdfFallback) {
      this.toast(`当前为自定义纸型 ${spec.widthMm}×${spec.heightMm}mm；若打印机不支持直连，可在系统打印页导出 PDF 后按实际大小打印`);
    }
    this.cb.onStartPrintJob({
      title: String(title || 'x.erp 鸿蒙版'),
      html: String(html || ''),
      widthMm: spec.widthMm,
      heightMm: spec.heightMm,
      recommendPdfFallback: spec.recommendPdfFallback
    });
  }

  runPrintOnIsolatedWeb(controller: webview.WebviewController, job: PrintJobPayload, onDone: () => void): void {
    const cleanDone = (): void => {
      this.printBusy = false;
      onDone();
    };
    try {
      const jobName = job.title || 'x.erp 鸿蒙版';
      const adapter = controller.createWebPrintDocumentAdapter(jobName);
      const printAttrs: print.PrintAttributes = { copyNumber: 1 };
      print.print(jobName, adapter, printAttrs, this.context).then(() => {
        cleanDone();
      }).catch(() => {
        this.toast('已取消打印或系统打印服务暂不可用，可重试或导出 PDF');
        cleanDone();
      });
    } catch {
      this.toast('当前设备暂不支持系统打印服务，请导出 PDF 后打印');
      cleanDone();
    }
  }

  releasePrintBusy(): void {
    this.printBusy = false;
  }

  // ---------- ④ Export & Preview (chunked Base64 -> cacheDir -> DocumentViewPicker / viewData) ----------
  saveFile(name: string, mime: string, base64: string): void {
    if (!this.assertTrusted()) return;
    const ticket = this.exportGuard.beginExport(name, mime, `${this.context.cacheDir}/exports`);
    if (!ticket) {
      this.toast('已有文件正在导出，请稍候');
      return;
    }
    this.runSaveFile(ticket.id, ticket.tempPath, ticket.displayName, base64);
  }

  private async runSaveFile(ticketId: number, tempPath: string, displayName: string, base64: string): Promise<void> {
    const cleanup = (p: string): void => {
      try {
        if (fs.accessSync(p)) fs.unlinkSync(p);
      } catch {
        // ignore cleanup error
      }
    };
    try {
      this.ensureDir(`${this.context.cacheDir}/exports`);
      this.writeBase64InChunks(tempPath, base64);
      const docPicker = new picker.DocumentViewPicker(this.context);
      const saveOpts = new picker.DocumentSaveOptions();
      saveOpts.newFileNames = [displayName];
      const uris = await docPicker.save(saveOpts);
      if (!uris || uris.length === 0) {
        this.exportGuard.abortExport(ticketId, 'canceled', cleanup);
        this.toast('已取消导出');
        return;
      }
      const srcFile = fs.openSync(tempPath, fs.OpenMode.READ_ONLY);
      const dstFile = fs.openSync(uris[0], fs.OpenMode.WRITE_ONLY | fs.OpenMode.TRUNC);
      try {
        fs.copyFileSync(srcFile.fd, dstFile.fd);
        fs.fsyncSync(dstFile.fd);
      } finally {
        fs.closeSync(srcFile);
        fs.closeSync(dstFile);
      }
      const committed = this.exportGuard.commitExport(ticketId, cleanup);
      if (committed.ok) {
        this.toast(`已保存：${committed.displayName}`);
      }
    } catch {
      this.exportGuard.abortExport(ticketId, 'write_failed', cleanup);
      this.toast('导出失败，请检查剩余空间或目标位置权限后重试');
    }
  }

  openFile(name: string, mime: string, base64: string): void {
    if (!this.assertTrusted()) return;
    if (!base64) {
      this.toast('附件内容为空');
      return;
    }
    try {
      const dir = `${this.context.cacheDir}/document-preview`;
      this.ensureDir(dir);
      const safeName = String(name || 'attachment.pdf').replace(/[\\/]/g, '_');
      const targetPath = `${dir}/preview-${Date.now()}-${safeName}`;
      this.writeBase64InChunks(targetPath, base64);
      const want: Want = {
        action: 'ohos.want.action.viewData',
        uri: fileUri.getUriFromPath(targetPath),
        type: mime || 'application/pdf',
        flags: 0x00000001 // FLAG_AUTH_READ_URI_PERMISSION
      };
      this.context.startAbility(want).catch(() => {
        this.toast('未找到可打开该文件的应用，请点击「保存到手机」后查看');
      });
    } catch {
      this.toast('无法准备附件预览，请检查剩余空间后重试');
    }
  }

  private ensureDir(dir: string): void {
    if (!fs.accessSync(dir)) {
      fs.mkdirSync(dir, true);
    }
  }

  private writeBase64InChunks(destPath: string, base64: string): void {
    const file = fs.openSync(destPath, fs.OpenMode.CREATE | fs.OpenMode.WRITE_ONLY | fs.OpenMode.TRUNC);
    try {
      const chunkLen = 65536; // multiple of 4 for safe chunked Base64 decoding
      for (let i = 0; i < base64.length; i += chunkLen) {
        const chunk = base64.substring(i, Math.min(base64.length, i + chunkLen));
        const bytes = this.base64Helper.decodeSync(chunk);
        fs.writeSync(file.fd, bytes.buffer);
      }
      fs.fsyncSync(file.fd);
    } finally {
      fs.closeSync(file);
    }
  }
}
