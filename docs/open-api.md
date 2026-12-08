# 开放 API：P0–P2 协议与实施记录

基线：main `02fcce98559168234731e2a2bf2778c34c152fd1`（2.18.1）。开放 API 与项目管理在 main 共用库存预留口径。

## P0 冻结约定

- 暂按 CRMEB 标准版 v4 `order.orderPaySuccess` 服务端事件接入。ERP 接收的是适配后的完整订单快照，并非微信/支付宝原始通知。
- 商城应在付款事务中写 outbox，事务提交后异步签名推送；ERP 失败不能影响支付渠道应答。商城适配器部署、真实版本联调及库存写回属于 P3，本次不执行。
- 销售币种跟随系统设置：未启用双币种时为 CNY，启用「采购人民币 / 销售菲币」后为 PHP，金额字段仍为原币整数分，接口不自动换算。不匹配返回 `UNSUPPORTED_CURRENCY`。仅接收普通实物、全额已付款、未发货订单。批次/序列号商品、预售尾款、拼团、虚拟商品和复杂拆单拒绝自动处理并保留异常事件。
- 平台、店铺、外部订单号确定订单身份，外部明细 ID 稳定唯一，所有外部 ID 必须是字符串。一个店铺绑定 ERP 客户、默认仓库。
- 金额使用安全整数分；数量最多四位小数。`paidAmountCents = Σ(qty × unitPriceCents - lineDiscountCents) - discountCents + shippingFeeCents`；行金额按分四舍五入。
- 支付事实独立于 ERP 收款；不自动记现金/银行收入。接单预占，关联出库生效扣现存量并核销预占。
- `available = max(0, onHand - reserved - safety)`。预占统一按商品、仓库、基本单位核算，销售未履约和项目待领料的有效预留共同计入 reserved。
- API 密钥不能调用现有内部 API；人工会话不能调用开放 API。

## faaink 待确认（P3 开始前）

1. CRMEB 具体版本、商业版/开源版、二次开发差异及真实支付事务边界。
2. 微信、支付宝、余额、积分、线下付款的事件覆盖；零元订单和组合支付处理。
3. 店铺/商户 ID、稳定 SKU 规格 ID、订单/子订单/明细 ID，拆单及退款标识。
4. 优惠券、积分抵扣、平台补贴、运费和实付金额的实际字段及样例。
5. 商品基本单位及换算、仓库、安全库存、客户归属及渠道结算账户口径。
6. 关闭、退款事件顺序与订单查询接口；补单权限、重试策略、部署网络和 HTTPS 入口。
7. CRMEB 库存扣减时机、绝对库存写入接口及防旧值覆盖能力。

## 认证协议 v1

请求头：`X-XERP-Key-Id`、`X-XERP-Timestamp`（Unix 秒）、`X-XERP-Nonce`（16–128 个字母数字或 `_ -`）、`X-XERP-Signature`（64 位小写 hex）。所有 POST 另需 `Idempotency-Key`（1–128 个字母数字或 `._:-`）。

签名为 HMAC-SHA256，secret 是签发返回的原始字符串。待签名文本以下列七行连接，末尾无换行：

1. 大写 HTTP method
2. 规范化 path 与 query
3. 原始 body 字节的 SHA256 小写 hex（GET 使用空字节）
4. timestamp 原始字符串
5. nonce
6. Idempotency-Key（无则空字符串）
7. key_id

path 每段 percent-decode 后按 RFC3986 重新编码，保留 `/` 分隔；禁止编码后的 `/`、反斜杠和点路径。query 按解码后的键、值排序后分别 RFC3986 编码，保留重复项，空格编码 `%20`。网关原样转发 URL/body，不改 Authorization 为人工会话。

时间偏差最多 ±300 秒；nonce 按密钥在数据库原子去重。重试保留幂等键和 eventId，更新时间戳、nonce、签名。key_id 内含账套定位符，但只有目标账套验签、范围检查成功才授权。HTTPS 由部署反向代理提供；密钥仅存商城服务端。

## 返回与隔离

开放前缀 `/api/open/v1`；返回 `{request_id, code, message, data}`。成功 200/201；持久接收 202；参数错误 422；验签/过期/吊销 401；范围/权限 403；冲突 409；限流 429；内部错误不返回堆栈或数据库信息。

scope 默认拒绝；实际权限为密钥 scope ∩ 应用 scope ∩ 服务角色权限 ∩ 启用模块 ∩ 店铺/仓库/商品/客户范围。成本字段不属于首版公开字段白名单。

## 阶段验收

- P0：现有电商、库存、数量和网关回归；记录版本未知项和基线结果。
- P1：真实 HTTP 测试签名/篡改/重放/过期/吊销/轮换、管理员权限、scope 与数据隔离、日志脱敏和多账套固定路由。
- P2：100 次并发同单、内容冲突、跨店同号、持久事件重启恢复、缺货/未映射修复重放、关闭/退款乱序、事务回滚、预占与部分出库/审核/作废/其他出库保护、备份恢复。
- 性能：本机测量持续 10 单/秒，记录接收及建单 P95；这不是生产容量承诺。
- P3：真实 CRMEB 联调及连续 7 天对账；P4：多渠道及售后自动化；均不在本次实现范围。

## P1/P2 使用入口

管理员进入「系统设置 → 开放 API」：建立 CRMEB 店铺、匹配外部规格 ID、创建应用并选择服务角色、scope、店铺、仓库和商品，最后签发密钥。销售、商品、库存、客户模块需要启用；默认机器角色为 `r_open_api`，没有人工登录密码。

签发返回的 secret 只展示一次。系统使用 AES-256-GCM 保存，主密钥为当前账套数据目录的 `open-api-master.key`（0600），不写入数据库、JSON 备份或调用日志。应单独安全备份此文件。密钥轮换通过同一应用再签发、商城切换、吊销旧密钥完成。

每应用默认 600 请求/分钟、每来源 IP 1200 请求/分钟；限流返回 `Retry-After: 60`。请求体最多 1 MiB、每单最多 100 行。调用日志保留 90 天，关键操作进入现有 audit。网关不能识别账套的失败调用进入 registry.db 的独立日志，仅全局管理员可查 `/api/portal/open-api/logs`。

公网明文 HTTP 被拒绝；127.0.0.1/::1 保留本机测试和同机反向代理入口。HTTPS 终止在其他代理主机或容器时，需显式设置 `XERP_OPEN_TRUSTED_PROXY_IPS` 为代理的准确 IP，并由该代理覆盖设置 `X-Forwarded-Proto: https`。不要将任意客户端或整个公网作为可信代理。网关会覆盖转发的客户端 IP，客户端自带 IP 头不作为日志和限流依据。

### 开放接口

| 方法与 `/api/open/v1` 下的路径 | scope | 请求/返回要点 |
| --- | --- | --- |
| GET `/products` | products.read | `limit=1..100`、`cursor`、`sku`；返回 items、next、watermark |
| GET `/products?after=序号` | products.read | 返回变化序号、商品 ID、deleted 和商品白名单；包含删除标记 |
| GET `/products/{id}` | products.read | 商品编码、条码、名称、规格和单位；不返回成本或价格 |
| GET `/inventory` | inventory.read | 必传 warehouseId；可重复传 productId，最多 100 个；省略时最多首批 100 个 |
| POST `/inventory/query` | inventory.read | `{warehouseId,productIds:[...]}`；只读查询也须 POST 幂等头 |
| GET `/customers` | customers.read | externalId、limit、cursor；仅本应用创建的客户及授权店铺默认客户 |
| POST `/customers` | customers.write | `{externalId,name,contact?,phone?,address?}`；外部身份存在则返回原客户，不覆盖资料 |
| POST `/sales-orders` | sales_orders.write | 标准订单快照；返回来源 ID、saleId、saleNo、付款、履约、金额及预占 |
| GET `/sales-orders` | sales_orders.read | shopId、externalOrderId、status、limit、cursor；只查询本应用来源单 |
| GET `/sales-orders/{id}` | sales_orders.read | 来源 ID 或 saleId 均可查询 |
| GET `/sales-orders/{id}/status` | order_status.read | processingStatus、paymentStatus、erpReceivedCents、fulfillmentStatus、逐行履约和预占 |
| POST `/integrations/crmeb/events` | events.order_paid.write | 持久接收已付款/关闭/退款事件，返回 202 和事件 ID |
| GET `/events/{id}` | order_status.read | queued / processing / retry / paused / blocked / succeeded、错误码和成功关联 |

全量商品分页从第一批 watermark 建立增量起点，之后用 `after` 补齐分页期间变动；`next` 为下一次请求的 cursor 或 after。授权范围改变后重新全量同步。库存通过分页商品 ID 分组批量查询；version 为本 ERP 单调递增的商品/预占变化序号，不是 CRMEB 库存版本。首版不向商城执行任何库存网络写入。

### 标准订单示例

`POST /api/open/v1/sales-orders`：

```json
{
  "shopId": "ERP 店铺 ID",
  "externalOrderId": "CRMEB-20261130-001",
  "currency": "CNY",
  "paidAt": "2026-11-30T10:00:00+08:00",
  "items": [
    {"lineId":"detail-001","externalSkuId":"spec-123","qty":2,"unitPriceCents":5000,"lineDiscountCents":0}
  ],
  "discountCents": 500,
  "shippingFeeCents": 800,
  "paidAmountCents": 10300,
  "receiver": {"name":"收货人","phone":"13800000000","province":"浙江省","city":"杭州市","district":"西湖区","address":"示例路 1 号"}
}
```

数量沿用现有 ERP 单位校验：普通商品录入正整数，小数商品录入最多两位小数，辅助单位换算后的基本数量最多四位小数。金额先按整数分校验，单位换算后的 ERP 总额必须再次对平，否则整单回滚。

优先按店铺外部规格 ID 映射；没有映射时仅在商家 SKU 与 ERP 编码精确唯一匹配时自动匹配。保存映射版本和基本数量快照。重复同身份同内容返回原单；内容变化 409；作废、删除或退款冻结后不重新建单。已由旧文件导入的身份返回 `ORDER_ALREADY_IMPORTED`，保留原单并要求人工关联，防止双重建单。

### CRMEB v4 事件适配约定

在 `order.orderPaySuccess` 对应付款事务成功提交后，将完整订单转换为上述 order。请求结构：

```json
{
  "eventId": "稳定的商城事件 ID",
  "type": "order.paid",
  "shopId": "ERP 店铺 ID",
  "sourceVersion": 1,
  "order": {"externalOrderId":"CRMEB-20261130-001","currency":"CNY","paidAt":"2026-11-30T10:00:00+08:00","items":[{"lineId":"detail-001","externalSkuId":"spec-123","qty":2,"unitPriceCents":5000}],"discountCents":500,"shippingFeeCents":800,"paidAmountCents":10300,"receiver":{"name":"收货人","phone":"13800000000","address":"示例路 1 号"}}
}
```

`sourceVersion` 必须为正整数。`order.closed` 和 `order.refund` 可只传 order.externalOrderId；保守冻结身份、阻止新出库并释放剩余预占，结果标记 manualReview，不自动退款、退货或冲回已出库库存。关闭/退款先到会保留终态身份，后到付款不会恢复发货。

202 只代表事件已落盘；JSON 格式、基本身份和店铺授权在接收时检查，金额、SKU、库存等业务校验由后台完成。queued 事件及过期处理租约在重启后恢复；内部临时错误最多尝试 8 次，权限失效进入 paused，业务异常进入 blocked。管理员修复原因后点击「修复后重放」，可选择该应用的有效新密钥重新授权。状态查询和幂等结果返回时仍重新检查当前数据范围。

商城端 outbox、PHP 监听器的实际安装及具体 CRMEB 字段转换未在本阶段部署，留到 P3 版本确认后联调。首版接收器可用标准化模拟请求独立验收。

### 管理接口

所有以下接口使用现有管理员会话，不接受 API 密钥：

- GET/POST `/api/integrations/apps`；PUT `/api/integrations/apps/{id}`：配置 name、roleId、scopes、shopIds、warehouseIds、productIds、enabled。productIds 为 `['*']` 明确表示全部商品；空数组表示无商品权限。
- GET/POST `/api/integrations/apps/{id}/keys`：查看元数据或签发密钥；可传 days（1–365，默认 90）和更小的 scopes。
- DELETE `/api/integrations/apps/{id}/keys/{keyId}`：吊销；不可反吊销。
- GET `/api/integrations/logs?appId=...&limit=...`：调用日志，不含正文、查询参数、secret 或签名。
- GET `/api/integrations/events`；POST `/api/integrations/events/{id}/replay`：事件列表和修复重放，可传 keyId。
- 现有 `/api/ecommerce/shops` 支持 platform=crmeb；规格映射沿用 `/api/ecommerce/sku-mappings`。文件导入支持淘宝、京东、拼多多和抖音店铺，CRMEB 通过开放 API 接单。

## 销售和项目的统一预留与备份

统一入口为 `openApi.reserved(productId, warehouseId, owner)`，出库在 `moveStock` 统一检查；关联销售出库携带 `{type:'sale',id:saleId}` 排除自己的预占，并在同一事务内核销。待审核出库仍预占；部分出库按实际数量核销；出库作废恢复仍需履约的数量；来源订单的商品、数量和金额禁止直接改写。

项目模块通过 `registerReservationProvider` 接入。销售和项目按商品、仓库汇总需求，在各自事务中按同一可用量校验并写入预留。项目缺料分析可使用本项目的预留，实际生产领料仅可核销本生产订单的预留。项目预留、释放和领用都会更新开放 API 的库存变化序号。

JSON 与整库备份覆盖来源身份、事件、幂等结果、预占和配置。恢复会验证关系并默认停用应用、吊销旧密钥；管理员对账后重新启用应用、签发新密钥，按需重放队列。恢复本身不执行库存业务动作。恢复旧版备份会清理缺失的开放 API 状态；保留销售单和电商来源的旧身份仍阻止重建。SQLite 主密钥文件需要独立保管。

## 运行验证

```sh
node --check src/server.js
node --check src/portal.js
node --check src/open-api.js
node --test --test-concurrency=1 tests/open-api-foundation.test.mjs tests/open-api-orders.test.mjs tests/open-api-portal.test.mjs tests/open-api-recovery.test.mjs tests/open-api-load.test.mjs
```

测试只启动 127.0.0.1 上的临时实例和临时数据库，不连接真实商城。负载测试为本机 100 单、持续 10 单/秒，不能替代 P3 的实际部署容量和七天对账验证。所有分发脚本已包含 open-api.js；本次不构建或发布安装包。

### 本次执行结果（Node.js 24.22.3 / macOS）

- P0：电商、库存、小数、多账套等基线 35/35 通过。
- P1：基础认证、范围权限、网关和相关业务回归 47/47 通过。
- P2：新增验收共 37 项通过（完整验收运行包含其中 36 项，随后补充的上游不可用测试与网关回归 13/13 通过）。
- 扩展业务回归 169 项，166 通过、3 项失败；在未修改 main 上另运行相关基线 101 项，98 通过，同样 3 项失败，未修改其断言或业务逻辑。
- 既有失败：采购入库后修改整单优惠的预期与实现不同；报销固定付款日期在当前测试环境被判为未来日期；更新测试固定预期 win32，而测试宿主为 darwin。
- 100 次并发标准订单和 100 次并发相同回调事件均仅生成一个来源身份、一个销售单和对应预占。
- 100 单持续 10 单/秒：接收 P95 7.39 ms，建单及预占完成 P95 983.11 ms，现存量未被接单扣减。
- 语法检查、前端内联脚本解析和 git diff --check 通过；浏览器检查了管理入口、应用范围、Secret 隐藏和最终表格布局。
