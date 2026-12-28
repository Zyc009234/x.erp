# x.erp 发版核对与可追溯清单（F-02）

为避免 Git 标签与发布清单不同步（如 tag 指向旧版 `updates.json` / `fnpack.json`），每次正式发版按以下顺序执行：

1. **先同步版本号与变更日志再打标签**：
   - 更新 `src/server.js` 中的 `VERSION`、`fnos/pkg/manifest`、`updates.json`、`fnpack.json`（若产物散列需在构建后写入，则使用独立预发布构建提交或 `vX.Y.Z` 对应 release commit）。
2. **双端签名密钥与指纹校验**：
   - 安卓经典版（`com.xerp.client`）：确认使用正式 keystore 并校验指纹。
   - 安卓移动版（`com.xerp.mobile`）：确认 `XERP_MOBILE_EXPECTED_SHA256` 校验通过，禁止静默新建密钥。
   - 鸿蒙版（`com.xerp.app`）：未取得正式 Release 签名与真机 AppTest 验收证据前，不得宣称正式上架或用 APK 代替。
3. **运行清单一致性检查**：
   ```bash
   node tools/verify-release-manifest.mjs --check-current
   ```
4. **验证并留存追溯记录**：
   - 记录 Git tag、构建 commit SHA、每个安装包的字节数 / SHA-256 / 签名指纹、GitHub Release URL 及官网下载实测 HTTP 200 结果。
   - 已公开标签禁止覆写，已发版本有问题一律顺延小版本号发布新包。
