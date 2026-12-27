# x.erp 安全加固与部署建议（C-01）

本文档说明 x.erp 服务端已内置的可配置安全基线及生产部署建议。默认配置兼顾内网与现有客户端兼容，公网部署请按下列清单收紧。

## 1. 服务端内置环境变量

| 变量名 | 默认值 | 允许范围 | 说明 |
| --- | --- | --- | --- |
| `XERP_CORS_ORIGINS` | `*`（兼容旧客户端/跨源调试） | `*` 或逗号分隔的源白名单，如 `https://erp.example.com,https://app.example.com` | 设置白名单后仅回显匹配 `Origin` 并附加 `Vary: Origin`；非白名单请求不下发 `Access-Control-Allow-Origin` |
| `XERP_MIN_PWD_LEN` | `6` | `6`–`64` | 最小密码长度（影响创建用户、重置密码、修改密码） |
| `XERP_SESSION_DAYS` | `7` | `1`–`30` | 登录会话有效期（天） |

## 2. 已内置的 HTTP 与账号安全控制

- **安全响应头**：所有响应自动附带 `X-Content-Type-Options: nosniff` 与 `Referrer-Policy: same-origin`。
- **会话吊销**：在 `PUT /api/users/:id` 中，禁用账号（`disabled: true`）或修改角色时自动吊销该用户的其他/全部有效会话，重置密码时自动吊销其他设备会话。
- **最后管理员保护**：禁止通过降权或禁用操作导致系统无可用管理员账号。
- **备份加密与恢复安全**：请勿在公网暴露未鉴权备份目录；定期异地保存加密备份。

## 3. 生产公网部署建议

1. **前置反向代理 + TLS（HTTPS）**：使用 Caddy / Nginx / Cloudflare Tunnel 终止 TLS，禁止在公网直接明文暴露 HTTP `8686` 端口。
2. **收紧 `XERP_CORS_ORIGINS`**：设为实际前端域名白名单，避免通配符 `*`。
3. **强制强密码**：建议将 `XERP_MIN_PWD_LEN` 设为 `10` 或以上，并在首次登录后立即修改默认密码。
4. **缩短会话有效期**：高敏环境可将 `XERP_SESSION_DAYS` 设为 `1`–`3`。
5. **移动端签名密钥安全**：`com.xerp.client` 与 `com.xerp.mobile` 的 `.jks`、`keystore.properties` 及鸿蒙 Release 证书私钥均严禁入库或明文分享。
