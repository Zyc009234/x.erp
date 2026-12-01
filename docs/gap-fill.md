# 七项补缺口功能

基于 main `d09f22b753f2463b678fd6cfad3d92eec5d42786`，仅在 `feat/gap-fill` 开发。应用版本保持 2.18.1；不包含短信通知、发布或合并。

## 商品自定义字段

商品管理 → 字段设置（管理员）。支持文本、数字、日期、单选、多选、布尔，字段有固定编码、单位、默认值、范围、必填、排序和读写权限。已有字段编码及类型不能修改，选项只可停用。商品表单、列表、搜索、导入导出使用字段定义。CSV/Excel 扩展列可按字段名称或编码匹配；空白保留原值，接口显式传 `null` 清空。旧客户端不提交扩展值时保留原值。

- `GET/POST /api/product-fields`、`PUT /api/product-fields/:id`。
- 商品请求 `customValues: { [fieldId]: value }`；多选值是选项编码数组。
- 打印模板自定义列可使用 `{{product.字段编码}}`。订单生成的合同快照同时保存字段标签和值，读取时仍检查字段权限。

## 退货原因

销售/采购退货表单支持默认原因、行覆盖及说明。原因设置支持销售/采购适用范围、停用、必须填写说明；生效单据通过“更正原因”留痕更正，不重走库存。原因统计按方向、原因及日期查询，作废记录不纳入。

- `GET/POST /api/return-reasons`、`PUT /api/return-reasons/:id`。
- 新页面提交 `reasonVersion: 1`，每行审核过账前须有原因。旧未声明版本的调用继续兼容，旧记录显示历史未记录。
- `POST /api/returns/:kind/:id/reason`：版本、原因、说明及 `correctionNote`。
- `GET /api/return-reason-report?from=YYYY-MM-DD&to=YYYY-MM-DD`。

## 行含税价

订单明细支持含税/未税录入、行税率、免税/零税率/未知分类，以及采购进项抵扣。明细税价存整数分，单价用十进制整数比计算；整单优惠按金额分摊，分批履约和退货累计分摊，最后一笔吸收尾差。运费独立保存税价并随交付分摊。

- 订单请求 `taxMode: inclusive | exclusive | legacy`，明细 `taxRate`、`taxCategory`、`deductible`；运费 `shippingTaxRate`。
- 现有 `price` 保留结算含税价兼容语义；税价快照 `tax`、合计 `taxSummary` 为新单权威金额。
- 未知税率留空，不能未税录入。零税率和免税有独立分类。
- 采购入库成本 = 价税合计 - 可抵扣税额；项目收入按已知未税金额归集。
- 有来源税价的退货必须对应原行；同商品多来源行不能猜测。`srcLine`、`sourceLine` 兼容保留，新增稳定 `lineId`。
- 历史单据保留原金额和成本，不追溯重算。已履约税价禁止直接修改；税价订单提前完结允许保留金额，不支持通过同步数量偷偷改税价。
- 外部平台来源身份和金额保持不可变，未知税额不能默认当作零。

## 采购申请

采购申请支持草稿、独立多级会签/或签、驳回、撤回、取消、关闭余量。批准后按行部分或合并转采购；转出的采购单仍需自己的采购审批。申请不占库存、不形成应付或实际项目成本。

- 新权限 `purchase.request`，采购权限可管理全部可访问申请；普通申请人及指定审批人只看相关申请。
- `/api/purchase-requests`：GET/POST；`/:id`：GET/PUT；`/:id/actions/:action`：POST。
- 提交动作接收 `steps: [{ name, approvers: [username], mode: all | any }]`；申请人不得审批本人申请。
- `PUT /api/purchase-request-flow`：独立申请默认流程，备份保存在 settings 中。
- `POST /api/purchase-requests/convert`：供应商与 `sources: [{ requestId, lineId, version, qty }]`。数量使用基本单位。
- 采购单创建即占申请量，作废释放；采购退货不恢复额度。有申请来源的采购单禁止直接改数量。
- 补货建议可生成申请；项目计划提供缺料转申请入口，提示/阻止重复未完成申请。

## 保存并发货

销售表单“保存并发货”补充仓库、本次数量和序列号。开启出库审核时显示“保存并提交出库审核”。保存、创建关联出库单、库存过账、销售/项目预占处理及成本事件在同一 SQLite 事务内执行，失败整体回滚。

- `POST /api/orders/sales/save-and-ship`：订单字段、可选 `id`、`version`、`fulfillment: { wh, items }`。
- 需要销售及出库权限。返回 `lastStockDocId` 和 `lastStockDocStatus`。
- 审核前不扣库；原待审数量占履约额度。幂等重试返回原结果。
- 原独立保存、发货和物流/面单补登记流程继续可用。

## 订单生成销售合同

订单列表/详情操作生成合同，服务端读取订单、客户及模板，带入完整商品明细、优惠、运费、税额和金额，保存为草稿。已有合同默认返回已有记录，可明确另建修订版。客户、商品、模板或订单变化不会覆盖历史合同；草稿可显式刷新来源。

- `POST /api/orders/sales/:id/contract-preview`：只读预览，可传 `tplId`。
- `POST /api/orders/sales/:id/contracts`：订单版本、模板、正文、可选 `newRevision`。
- `POST /api/contracts/:id/refresh-from-order`：草稿版本校验后刷新。
- 模板新增 `{{items}}`、`{{netAmount}}`、`{{taxAmount}}`、`{{shippingFee}}`，保留原变量。
- 保存来源与模板版本、内容摘要、前版引用、字段名称/值快照；作废订单禁止生成，执行中合同内容不能直接覆盖。

## 多分录、多账套核算

原多公司网关和独立数据库保持不变。同一公司可增加多个独立核算账簿，共享业务事实，各有科目、期间、凭证、规则及余额。财务权限继续可操作；新增 `gl.view/edit/audit/post/close` 用于分离职责。

操作顺序：多分录核算 → 建立账簿 → 维护期间/科目/规则 → 录入期初 → 录入或生成业务凭证 → 审核 → 记账 → 查询总账/明细/试算 → 结账。

- `/api/accounting/books`：GET/POST；`/:id`：PUT。
- `/:id/subjects`、`/:id/periods`、`/:id/vouchers`：GET/POST。
- `/:id/generate`：生成业务凭证或重试异常；`/:id/exceptions`、`/:id/report`：GET。
- `/api/accounting/vouchers/:id`：PUT，只能修改手工草稿；`/actions/approve|post|cancel|reverse`：POST；`/source`：GET。
- `/api/accounting/periods/:id/close`：POST。
- 凭证行 `subjectCode`、`debitCents`、`creditCents`、`summary`、`aux`；只能借贷一侧为正，整张借贷严格平衡。辅助项支持客户、供应商、项目、部门、仓库、资金账户。
- 业务写入与不可变核算事件同事务持久化；生成失败留在异常队列。生成过程不执行库存或资金操作。交付确认收入/成本，收款清应收，采购入库确认存货/应付，收付款、退货、报销批准及支付、预付款核销、账户转账分别映射，避免重复确认收入或费用。
- 核算规则明确设置各业务科目及资金账户映射；未知税价默认进入异常。历史金额只有经明确选择“按原金额作为未税金额”后才能按该策略生成，不自动猜税。
- 已记账不能修改/删除。来源变化生成差额调整；原凭证和来源快照保留，已关闭期间只能在当前开放期间调整。
- 存在未记账凭证、未处理事件或异常时不能结账。
- `GET /api/portal/accounting/report?companies=default,other&bookCode=primary&from=...&to=...`：按成员权限逐公司读取同编码账簿，显示账套错误、待记账和异常，不切换用户当前公司。

集团合并抵销、汇率折算、外部平台发票校准不在本轮扩展范围。跨公司汇总是核对视图，不自动完成集团抵销。

## 幂等、并发、备份与验证

新增业务组合、申请、合同生成、核算写入接收 `idempotencyKey`（8～100 位），同键不同内容返回 409。修改/动作传 `version`。重放仍校验当前权限；旧客户端未提供新字段时保留原值。原 API 路由保持兼容。

所有新增集合随 JSON 备份与完整 SQLite 归档保存；恢复不重走库存、不重放核算事件，并校验凭证科目、期间和借贷平衡。独立临时目录测试，不使用生产账套。

全仓命令：`node --test --test-concurrency=1 tests/*.test.mjs`。

专项测试：`node --test tests/gap-*.test.mjs`。覆盖字段权限/备份、原因快照、整数税额和尾差、申请审批与占用释放、保存并发货回滚/幂等、合同快照、复式凭证及跨公司隔离。浏览器另核对商品字段、销售税价/保存并发货、合同预览、申请和核算入口。
