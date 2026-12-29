import { common, Want } from '@kit.AbilityKit';
import { picker } from '@kit.CoreFileKit';
import { webview } from '@kit.ArkWeb';
import { HarmonyConfigStore } from '../common/HarmonyConfigStore';
import {
  HARMONY_VERSION,
  buildHarmonyUserAgent,
  isTrustedErpUrl,
  normalizeServerUrl
} from '../common/HarmonyCoreProtocol';
import { PrintJobPayload, XerpHarmonyBridge } from '../bridge/XerpHarmonyBridge';

const BRIDGE_METHODS: Array<string> = [
  'version',
  'edition',
  'platform',
  'server',
  'scanBridgeVersion',
  'scanWithReq',
  'scanDocumentWithReq',
  'scan',
  'scanDocument',
  'scanInventory',
  'cancelScan',
  'print',
  'saveFile',
  'openFile',
  'changeServer',
  'retry',
  'checkAppUpdate',
  'toast'
];

export class HarmonyRuntimeHolder {
  static activeBridge: XerpHarmonyBridge | null = null;
}

@Entry
@Component
struct Index {
  private readonly webController: webview.WebviewController = new webview.WebviewController();
  private readonly printWebController: webview.WebviewController = new webview.WebviewController();
  private bridge: XerpHarmonyBridge | null = null;

  @State serverUrl: string = '';
  @State inputUrl: string = '';
  @State statusMsg: string = '请输入 x.erp 服务器地址（局域网 IP / 域名 / HTTPS 反向代理）';
  @State connecting: boolean = false;
  @State showWeb: boolean = false;
  @State currentUrl: string = '';
  @State printJob: PrintJobPayload | null = null;
  @State lastBackMs: number = 0;

  aboutToAppear(): void {
    const ctx = getContext(this) as common.UIAbilityContext;
    this.bridge = new XerpHarmonyBridge(ctx, {
      getCurrentUrl: () => this.currentUrl,
      getServerUrl: () => this.serverUrl,
      evalJs: (script: string) => {
        try {
          this.webController.runJavaScript(script);
        } catch {
          // ignore if WebView is switching
        }
      },
      evalJsAsync: async (script: string): Promise<string> => {
        try {
          return await this.webController.runJavaScript(script);
        } catch {
          return '{"error":"盘点页无法接收扫码结果"}';
        }
      },
      onChangeServer: () => {
        this.disconnectToSetup();
      },
      onRetry: () => {
        if (this.serverUrl) this.connectTo(this.serverUrl);
        else this.showWeb = false;
      },
      onStartPrintJob: (job: PrintJobPayload) => {
        this.printJob = job;
      }
    });
    HarmonyRuntimeHolder.activeBridge = this.bridge;

    const saved = HarmonyConfigStore.getServerUrl();
    if (saved) {
      this.serverUrl = saved;
      this.inputUrl = saved;
      this.connectTo(saved);
    }
  }

  aboutToDisappear(): void {
    this.bridge?.coordinator.invalidateOnSessionChange();
    if (HarmonyRuntimeHolder.activeBridge === this.bridge) {
      HarmonyRuntimeHolder.activeBridge = null;
    }
  }

  onBackPress(): boolean {
    if (!this.showWeb) return false;
    this.webController.runJavaScript('(window.__xerpBackAction?window.__xerpBackAction():((window.__xerpBack&&window.__xerpBack())?1:0))')
      .then((raw: string) => {
        if (raw === '1' || raw === '"1"') return;
        if (raw !== '2' && raw !== '"2"' && this.webController.accessBackward()) {
          this.webController.backward();
          return;
        }
        const now = Date.now();
        if (now - this.lastBackMs < 2000) {
          (getContext(this) as common.UIAbilityContext).terminateSelf();
        } else {
          this.lastBackMs = now;
          this.bridge?.toast('再按一次退出 x.erp 鸿蒙版');
        }
      })
      .catch(() => {
        if (this.webController.accessBackward()) this.webController.backward();
      });
    return true;
  }

  private async connectTo(raw: string): Promise<void> {
    const parsed = normalizeServerUrl(raw);
    if (!parsed.ok) {
      this.statusMsg = parsed.error;
      this.showWeb = false;
      return;
    }
    this.connecting = true;
    this.statusMsg = `正在探测 ${parsed.url} /api/ping…`;
    const ping = await HarmonyConfigStore.pingServer(parsed.url);
    this.connecting = false;
    if (!ping.ok) {
      this.statusMsg = ping.message;
      this.showWeb = false;
      return;
    }
    HarmonyConfigStore.saveServerUrl(parsed.url);
    this.serverUrl = parsed.url;
    this.currentUrl = parsed.url;
    this.bridge?.resetLegacyWarning();
    this.bridge?.coordinator.bindServerOrigin(parsed.url);
    this.statusMsg = ping.message;
    this.showWeb = true;
    if (ping.isLegacyServer) {
      this.bridge?.toast(ping.message);
    }
  }

  private disconnectToSetup(): void {
    this.bridge?.coordinator.invalidateOnSessionChange();
    this.showWeb = false;
    this.currentUrl = '';
    this.inputUrl = this.serverUrl;
    this.statusMsg = '已断开连接；可切换服务器或清除本机配置（不影响安卓客户端数据）';
    try {
      this.webController.clearHistory();
      this.webController.removeCache(true);
    } catch {
      // ignore if WebView not yet created
    }
  }

  private openExternalUrl(url: string): void {
    const ctx = getContext(this) as common.UIAbilityContext;
    const want: Want = { action: 'ohos.want.action.viewData', uri: url };
    ctx.startAbility(want).catch(() => {
      this.bridge?.toast('无法打开外部链接');
    });
  }

  build() {
    Stack() {
      if (this.showWeb && this.bridge) {
        Web({ src: this.serverUrl, controller: this.webController })
          .width('100%')
          .height('100%')
          .javaScriptAccess(true)
          .domStorageAccess(true)
          .fileAccess(false)
          .mixedMode(MixedMode.None)
          .onControllerAttached(() => {
            const defaultUa = this.webController.getUserAgent();
            this.webController.setCustomUserAgent(buildHarmonyUserAgent(defaultUa, HARMONY_VERSION));
            // Register XerpApp BEFORE page JS reads window.XerpApp at startup.
            this.webController.registerJavaScriptProxy(
              this.bridge as Object,
              'XerpApp',
              BRIDGE_METHODS,
              [],
              `{"javascriptProxyPermission":{"urlPermissionList":[{"scheme":"http","host":"","port":"","path":""},{"scheme":"https","host":"","port":"","path":""}]}}`
            );
            this.webController.refresh();
          })
          .onPageBegin((event) => {
            const nextUrl = event?.url || '';
            if (nextUrl && nextUrl !== this.currentUrl) {
              this.bridge?.coordinator.invalidateOnSessionChange();
            }
            this.currentUrl = nextUrl;
          })
          .onLoadIntercept((event) => {
            const url = event?.data?.getRequestUrl() || '';
            if (!url || url === 'about:blank') return false;
            if (isTrustedErpUrl(url, this.serverUrl)) return false;
            this.openExternalUrl(url);
            return true;
          })
          .onShowFileSelector((event) => {
            const ctx = getContext(this) as common.UIAbilityContext;
            const docPicker = new picker.DocumentViewPicker(ctx);
            const opt = new picker.DocumentSelectOptions();
            docPicker.select(opt).then((uris) => {
              event?.result?.handleFileList(uris || []);
            }).catch(() => {
              event?.result?.handleFileList([]);
            });
            return true;
          })
          .onErrorReceive((event) => {
            const desc = event?.error?.getErrorInfo() || '网络错误';
            this.statusMsg = `连接中断：${desc}（请核实单据是否已保存，勿重复提交）`;
          })
      } else {
        Column({ space: 16 }) {
          Text('x.erp移动版')
            .fontSize(26)
            .fontWeight(FontWeight.Bold)
            .fontColor('#0F766E')
          Text('技术样机 · 独立配置隔离（xerp_app_ohos）')
            .fontSize(13)
            .fontColor('#64748B')
          TextInput({ text: this.inputUrl, placeholder: '如 192.168.1.10 或 https://erp.example.com' })
            .width('100%')
            .height(48)
            .borderRadius(10)
            .backgroundColor('#F8FAFC')
            .onChange((v: string) => {
              this.inputUrl = v;
            })
          Button(this.connecting ? '正在连接…' : '连接服务器')
            .width('100%')
            .height(48)
            .backgroundColor('#0F766E')
            .enabled(!this.connecting)
            .onClick(() => {
              this.connectTo(this.inputUrl);
            })
          Button('清除本机鸿蒙配置')
            .width('100%')
            .height(44)
            .backgroundColor('#F0FDFA')
            .fontColor('#0F766E')
            .onClick(() => {
              HarmonyConfigStore.clearAll();
              this.serverUrl = '';
              this.inputUrl = '';
              this.statusMsg = '已清除本机鸿蒙端配置，安卓端数据不受影响';
            })
          Text(this.statusMsg)
            .fontSize(13)
            .fontColor('#475569')
            .textAlign(TextAlign.Center)
        }
        .width('100%')
        .height('100%')
        .padding(24)
        .justifyContent(FlexAlign.Center)
        .backgroundColor('#FFFFFF')
      }

      // Isolated, bridge-free offscreen ArkWeb dedicated solely to rendering print HTML.
      if (this.printJob) {
        Web({ src: 'about:blank', controller: this.printWebController })
          .width(1)
          .height(1)
          .opacity(0)
          .javaScriptAccess(false)
          .fileAccess(false)
          .domStorageAccess(false)
          .onControllerAttached(() => {
            if (!this.printJob) return;
            this.printWebController.loadData(this.printJob.html, 'text/html', 'UTF-8', this.serverUrl || 'about:blank');
          })
          .onPageEnd(() => {
            if (!this.printJob || !this.bridge) return;
            const job = this.printJob;
            this.bridge.runPrintOnIsolatedWeb(this.printWebController, job, () => {
              this.printJob = null;
            });
          })
      }
    }
    .width('100%')
    .height('100%')
  }
}
