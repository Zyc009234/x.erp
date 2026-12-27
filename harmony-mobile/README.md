# x.erp HarmonyOS NEXT 移动版技术样机（`#220`）

依据 [codex-鸿蒙版评估-20261227.md](/Users/wenhuzhao/Desktop/codex-鸿蒙版评估-20261227.md) 阶段 0（技术样机）实施。

## 1. 三端独立身份与配置隔离

| 维度 | 安卓经典版 (`android/`) | 安卓移动版 (`android-mobile/`) | 鸿蒙移动版 (`harmony-mobile/`) |
|---|---|---|---|
| 应用标识 | `com.xerp.client` | `com.xerp.mobile` | `com.xerp.harmony.mobile` |
| 原生配置名 | `xerp` | `xerp_mobile` | `xerp_harmony_mobile` |
| User-Agent | `XerpAndroid/<ver>` | `XerpMobile/<ver> XerpAndroid/<ver>` | `XerpHarmony/<ver>`（不伪装 Android） |
| 桥能力标识 | 无 `edition()` | `edition()="mobile"` | `edition()="mobile"`, `platform()="harmony"`, `scanBridgeVersion()=2` |
| 默认首页 | 经典工作台 | 宫格首页（可切经典） | 宫格首页（可切经典） |
| 更新渠道 | `packages.android` | `packages.androidMobile` | 华为应用市场 / AppTest（绝不拉取 `.apk`） |

## 2. 样机覆盖的四项可行性验证

1. **扫码（`scanWithReq` / `scanDocumentWithReq` / `cancelScan`）**
   - 接入 `@kit.ScanKit` `scanBarcode.startScanForResult` 默认扫码页。
   - 绑定不可变 `reqId` 与页面代次 `gen`，单次消费；识别用户取消码 `1000500002` 并回调 `__xerpScanCancel` / `__xerpDocScanCancel`（不弹失败报错）。
   - 取消 A 后立刻扫 B 时，A 的迟到结果/取消会被丢弃，不得写入或取消 B。
2. **连续盘点（`scanInventory`）**
   - 独立 `pages/InventoryScanPage.ets`，基于 `customScan` + `XComponent`，按需申请相机权限。
   - `HarmonyCoreProtocol.ts` 实现锁步等待网页回执（`awaitingAck`）与 `700ms` 移开重扫防连跳；盲盘（`book: null`）、箱规倍率、多货位裁决全由 ERP 网页端完成。
   - 关闭盘点弹窗时网页端 `closeModal()` 主动调用 `cancelScan(session)`，原生退页触发 `window.__xerpInventoryScanEnd(session)` 并释放相机。
3. **打印（`print(title, html)`）**
   - 在独立、无业务桥、禁本地文件的 `ArkWeb` 实例中渲染打印 HTML，通过 `createWebPrintDocumentAdapter` + `print.print` 调起系统打印服务。
   - `parsePrintPageSpec` 提取 `@page` 毫米纸型（A4 / `241×140` 针式 / `40×20` 203dpi 热敏），对自定义纸型提示「若不支持直连可导出 PDF 按实际大小打印」。
4. **导出与预览（`saveFile` / `openFile`）**
   - Base64 按 64 KiB 分块解码写入 `cacheDir/exports/`，经 `DocumentViewPicker.save` 拷贝、`fsync`、`close` 完成后才提示成功。
   - 单飞互斥锁（`ExportTransactionGuard`），取消或写盘失败必定清理临时文件。

## 3. DevEco Studio NEXT 导入与真机签名提示

1. 本仓库未提交签名密钥与 Profile，`build-profile.json5` 的 `signingConfigs` 留空。
2. 在 DevEco Studio NEXT 中打开 `harmony-mobile/` 目录，同步 `oh-package.json5`。
3. 需在 AppGallery Connect 创建 `com.xerp.harmony.mobile` 应用（先核查包名唯一性），配置调试/发布证书与 Profile 后真机安装 HAP 验证。
4. 协议核心逻辑位于 `entry/src/main/ets/common/HarmonyCoreProtocol.ts`，零 SDK 依赖，可直接在 Node.js 24 下执行自动化测试：
   `node --test tests/harmony-prototype-220.test.mjs`。

## 4. 本阶段未实机验证项

- 本机 macOS 未安装 DevEco Studio / HarmonyOS NEXT SDK / `hvigorw`，因此尚未执行 HAP 编译、真机签名安装与 Scan Kit 实机摄像头取帧。
- 物理打印机直连（A4 / `241×140` 针式 / `40×20` 热敏）及 API 14 `createPdf` 真机排版保真度待真机验收。
- 华为应用市场提审、隐私政策、APP 备案与 AppTest 邀请测试不在样机阶段范围内。
