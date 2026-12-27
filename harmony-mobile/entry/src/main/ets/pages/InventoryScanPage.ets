import { abilityAccessCtrl, common } from '@kit.AbilityKit';
import { promptAction, router } from '@kit.ArkUI';
import { BusinessError } from '@kit.BasicServicesKit';
import { customScan, scanBarcode, scanCore } from '@kit.ScanKit';
import { vibrator } from '@kit.SensorServiceKit';
import { HarmonyRuntimeHolder } from './Index';

@Entry
@Component
struct InventoryScanPage {
  private readonly xComponentCtrl: XComponentController = new XComponentController();
  private surfaceId: string = '';
  private session: string = '';
  private warehouse: string = '仓库';
  private gen: number = 0;
  private scanning: boolean = false;
  private unsubscribeCancel: (() => void) | null = null;
  private pageActive: boolean = false;

  @State continuous: boolean = true;
  @State torchOn: boolean = false;
  @State scanStatus: string = '等待扫描商品';
  @State productName: string = '最近扫描商品';
  @State bookText: string = '账面库存 —';
  @State countedText: string = '—';
  @State statusColor: string = '#475569';

  aboutToAppear(): void {
    const params = router.getParams() as Record<string, Object> | undefined;
    if (params) {
      this.session = String(params.session || '');
      this.warehouse = String(params.warehouse || '仓库');
      this.gen = Number(params.gen || 0);
    }
    this.pageActive = true;
    const bridge = HarmonyRuntimeHolder.activeBridge;
    if (!bridge) {
      router.back();
      return;
    }
    this.unsubscribeCancel = bridge.coordinator.subscribeInventoryCancel(this.session, this.gen, (reason: string) => {
      if (reason === 'permission_denied') {
        promptAction.showToast({ message: '需要相机权限才能连续扫码盘点' });
      }
      this.teardownAndExit(true);
    });
    this.requestCameraPermission();
  }

  aboutToDisappear(): void {
    this.pageActive = false;
    if (this.unsubscribeCancel) {
      this.unsubscribeCancel();
      this.unsubscribeCancel = null;
    }
    this.teardownAndExit(false);
  }

  private async requestCameraPermission(): Promise<void> {
    const ctx = getContext(this) as common.UIAbilityContext;
    const atMgr = abilityAccessCtrl.createAtManager();
    try {
      const res = await atMgr.requestPermissionsFromUser(ctx, ['ohos.permission.CAMERA']);
      const bridge = HarmonyRuntimeHolder.activeBridge;
      if (!bridge || !this.pageActive) return;
      const granted = res.authResults[0] === 0;
      const next = bridge.coordinator.markInventoryPermission(this.session, this.gen, granted);
      if (next.startNow) {
        this.startCustomScan(next.surfaceId);
      }
    } catch {
      const bridge = HarmonyRuntimeHolder.activeBridge;
      if (bridge) bridge.coordinator.markInventoryPermission(this.session, this.gen, false);
      else this.teardownAndExit(true);
    }
  }

  private startCustomScan(surfaceId: string): void {
    if (!surfaceId || this.scanning || !this.pageActive) return;
    this.scanning = true;
    try {
      const options: scanBarcode.ScanOptions = {
        scanTypes: [scanCore.ScanType.ALL],
        enableMultiMode: false,
        enableAlbum: false
      };
      customScan.init(options);
      customScan.start(
        { surfaceId, width: 1080, height: 1440 },
        (err: BusinessError, results: Array<scanBarcode.ScanResult>) => {
          this.handleScanFrame(err, results);
        }
      );
    } catch {
      this.scanning = false;
      this.scanStatus = '无法启动连续扫码相机，请返回重试';
      this.statusColor = '#B91C1C';
    }
  }

  private async handleScanFrame(err: BusinessError | null, results: Array<scanBarcode.ScanResult>): Promise<void> {
    const bridge = HarmonyRuntimeHolder.activeBridge;
    if (!bridge) return;
    const now = Date.now();
    if (err || !results || results.length === 0) {
      bridge.coordinator.onInventoryFrameEmpty(now);
      if (this.scanning) {
        try { customScan.rescan(); } catch { /* ignore */ }
      }
      return;
    }
    const code = String(results[0]?.originalValue || '').trim();
    const decision = bridge.coordinator.onInventoryBarcodeDetected(this.session, this.gen, code, now);
    if (decision.action !== 'dispatch') {
      if (this.scanning) {
        try { customScan.rescan(); } catch { /* ignore */ }
      }
      return;
    }

    this.scanStatus = '正在确认条码…';
    this.statusColor = '#475569';
    const rawAck = await bridge.sendInventoryBarcodeToWeb(decision.session, decision.gen, decision.code);
    const ack = bridge.coordinator.onInventoryWebAck(decision.session, decision.gen, rawAck);
    if (!ack) return;
    if (!ack.ok) {
      this.scanStatus = ack.error;
      this.statusColor = '#B91C1C';
    } else {
      this.productName = ack.name;
      this.bookText = ack.bookText;
      this.countedText = ack.countedText;
      this.scanStatus = ack.addText;
      this.statusColor = '#047857';
      try {
        vibrator.startVibration({ type: 'time', duration: 60 }, { usage: 'notification' });
      } catch {
        // ignore vibration failure
      }
      if (!this.continuous) {
        router.back();
        return;
      }
    }
    if (this.scanning) {
      try { customScan.rescan(); } catch { /* ignore */ }
    }
  }

  private teardownAndExit(popRoute: boolean): void {
    if (this.scanning) {
      this.scanning = false;
      try { customScan.stop(); } catch { /* ignore */ }
      try { customScan.release(); } catch { /* ignore */ }
    }
    const bridge = HarmonyRuntimeHolder.activeBridge;
    const claimed = bridge ? bridge.coordinator.claimInventoryTeardown(this.session, this.gen) : false;
    if (bridge && claimed) {
      bridge.notifyInventoryScanEnd(this.session);
    }
    if (popRoute && this.pageActive) {
      this.pageActive = false;
      try { router.back(); } catch { /* ignore */ }
    }
  }

  private toggleTorch(): void {
    try {
      this.torchOn = !this.torchOn;
      if (this.torchOn) customScan.openFlashLight();
      else customScan.closeFlashLight();
    } catch {
      this.torchOn = false;
      promptAction.showToast({ message: '当前设备不支持手电筒' });
    }
  }

  build() {
    Column() {
      Stack() {
        XComponent({
          id: 'xerp_inv_cam',
          type: XComponentType.SURFACE,
          controller: this.xComponentCtrl
        })
          .width('100%')
          .height('100%')
          .onLoad(() => {
            this.surfaceId = this.xComponentCtrl.getXComponentSurfaceId();
            const bridge = HarmonyRuntimeHolder.activeBridge;
            if (!bridge || !this.pageActive) return;
            const next = bridge.coordinator.markInventorySurface(this.session, this.gen, this.surfaceId);
            if (next.startNow) {
              this.startCustomScan(next.surfaceId);
            }
          })
        Row() {
          Button('返回')
            .backgroundColor('#66000000')
            .fontColor('#FFFFFF')
            .onClick(() => router.back())
          Text('扫码盘点')
            .layoutWeight(1)
            .textAlign(TextAlign.Center)
            .fontSize(18)
            .fontWeight(FontWeight.Bold)
            .fontColor('#FFFFFF')
          Button(this.torchOn ? '关灯' : '手电筒')
            .backgroundColor('#66000000')
            .fontColor('#FFFFFF')
            .onClick(() => this.toggleTorch())
        }
        .width('100%')
        .padding(12)
        .alignItems(VerticalAlign.Center)
        .position({ x: 0, y: 0 })
      }
      .layoutWeight(1)
      .backgroundColor('#000000')

      Column({ space: 10 }) {
        Row() {
          Text(this.warehouse)
            .layoutWeight(1)
            .fontSize(16)
            .fontWeight(FontWeight.Bold)
          Text('连续扫码')
            .fontSize(14)
          Toggle({ type: ToggleType.Switch, isOn: this.continuous })
            .onChange((val: boolean) => {
              this.continuous = val;
            })
        }
        .width('100%')

        Text(this.scanStatus)
          .width('100%')
          .fontSize(14)
          .fontColor(this.statusColor)

        Row() {
          Column({ space: 4 }) {
            Text(this.productName).fontSize(17).fontWeight(FontWeight.Bold)
            Text(this.bookText).fontSize(13).fontColor('#64748B')
          }
          .layoutWeight(1)
          .alignItems(HorizontalAlign.Start)

          Column({ space: 2 }) {
            Text(this.countedText).fontSize(28).fontWeight(FontWeight.Bold).fontColor('#0F766E')
            Text('实盘数量').fontSize(12).fontColor('#64748B')
          }
          .alignItems(HorizontalAlign.End)
        }
        .width('100%')
        .padding(12)
        .borderRadius(12)
        .backgroundColor('#F0FDFA')

        Button('完成扫码')
          .width('100%')
          .height(48)
          .backgroundColor('#0F766E')
          .onClick(() => router.back())
      }
      .width('100%')
      .padding(16)
      .backgroundColor('#FFFFFF')
    }
    .width('100%')
    .height('100%')
  }
}
