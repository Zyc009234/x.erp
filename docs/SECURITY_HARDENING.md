# x.erp 安全加固与部署建议（C-01）

本文档说明 x.erp 独立服务端（`src/server.js`）与多账套网关（`src/portal.js`）共同使用的安全配置基线（`src/security-config.js`）。默认配置兼顾内网与现有客户端兼容，公网部署请按下列清单收紧。

## 1. 共享环境变量与优先级

| 变量名 | 默认值 | 允许范围 | 优先级与说明 |
| --- | --- | --- | --- |
| `XERP_CORS_ORIGINS` | `*`（未设置或包含 `*` 时均允许通配） | `*` 或逗号分隔的源白名单，如 `https://erp.example.com,https://app.example.com` | 设为 `*` 或留空时输出 `Access-Control-Allow-Origin: *`；设为具体白名单时仅回显匹配的 `Origin` 并附加 `Vary: Origin`，非白名单不下发 `Access-Control-Allow-Origin` |
| `XERP_MIN_PWD_LEN` | `6` | `6`–`64` | 统一作用于独立服务端建号、管理员改密、`POST /api/password` 用户自助改密、Portal 网关创建/批量分配账号以及首次安装与保留数据重装的管理员密码文件 / `XERP_ADMIN_PASSWORD`；低于策略时安全阻断并保留密码文件，环境变量立即生效 |
| `XERP_SESSION_DAYS` | `7` | `1`–`30` | **优先级：`XERP_SESSION_DAYS` 环境变量 > 已有 `config.json` 的 `sessionDays` > 默认 `7`**；同时作用于独立服务端与 Portal 网关登录会话 |

## 2. 已内置的 HTTP 与账号安全控制

- **安全响应头**：独立服务端与 Portal 网关统一附带 `X-Content-Type-Options: nosniff` 与 `Referrer-Policy: same-origin`。
- **会话吊销**：在 `PUT /api/users/:id` 中，禁用账号（`disabled: true`）或修改角色时自动吊销该用户的有效会话，重置密码时自动吊销其他设备会话。
- **最后管理员保护**：禁止通过降权或禁用操作导致系统无可用管理员账号。
- **备份加密与恢复安全**：请勿在公网暴露未鉴权备份目录；定期异地保存加密备份。

## 3. 生产公网部署建议

1. **前置反向代理 + TLS（HTTPS）**：使用 Caddy / Nginx / Cloudflare Tunnel 终止 TLS，禁止在公网直接明文暴露 HTTP `8686` 端口。
2. **收紧 `XERP_CORS_ORIGINS`**：设为实际前端域名白名单，避免通配符 `*`。
3. **强制强密码**：建议将 `XERP_MIN_PWD_LEN` 设为 `10` 或以上，并在首次登录后立即修改默认密码。
4. **缩短会话有效期**：高敏环境可将 `XERP_SESSION_DAYS` 设为 `1`–`3`。
5. **移动端签名密钥安全**：`com.xerp.client` 与 `com.xerp.mobile` 的 `.jks`、`keystore.properties` 及鸿蒙 Release 证书私钥均严禁入库或明文分享。
