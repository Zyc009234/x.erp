# x.erp 48 项功能与使用体验修复交付清单

基线：`main 216afe9b058c72bf1feaefeea0e596817fc254f8`（v2.18.8）；任务分支：`feat/ux-v2188`。范围：F01–F08、F10–F20、U01–U29，共 48 项。F09 多门店按要求搁置。F18 按确认仅做登记台账，不接第三方开票服务。短信通知不做。

## 全仓验证

| 代码 | 总数 | 通过 | 失败 | 跳过 |
|---|---:|---:|---:|---:|
| 冻结 main 基线 | 507 | 505 | 2 | 0 |
| 本次最终候选 | 554 | 552 | 2 | 0 |

新增 47 个回归用例全部通过，失败集合逐条比较一致，无新增失败。这里的基线是本次从 main 归档冻结后实际重跑的结果，不引用先前版本的历史日期失败计数。

命令：

```sh
XERP_JAVA_HOME=/tmp/xerp-audit-v2187-jdk/Contents/Home node --test --test-concurrency=4 tests/*.test.mjs
```

环境：Node v24.22.3、本机 US/Pacific 时区、JDK 17；测试启临时账套，未改生产数据。基线与最终使用相同运行环境。被监听权限 EPERM 阻断的运行已弃用，不作为通过或失败证据。最终有效日志另随交付保存。

保留的两个基线失败：

1. `tests/audit-v216.test.mjs:195`：旧前端静态断言要求在 ERP HTML 中找到 portal 的“保留原角色”标记，失败断言位于 203 行。
2. `tests/portal.test.mjs:79`：匿名 `/api/portal/info` 的公司列表断言仍期待 `default, branch`，实际返回空数组；断言位于 89 行。

未删除、跳过或放宽以上两项测试。`tests/feedback-batch3.test.mjs` 仅给原“已开具”发票夹具补上发票号码，以符合 F18 新增的必填校验；原断言保留。

## 逐项改动及测试结果

测试编号对应后文测试索引；同一业务回归可同时覆盖相互依赖的清单项。API 回归使用真实临时 ERP 与数据库；界面回归执行仓库里的真实渲染／事件函数，浏览器抽查独立账套。未将单元测试描述为所有设备上的完整人工验收。

| 编号 | 实际改动 | 主要位置 | 回归结果 |
|---|---|---|---|
| F01 | 销售／采购独立草稿、自动暂存、本机续填与服务器保存；按公司与用户隔离，正式保存后清理草稿。 | `src/server.js:11081` | **通过**（D01、UI11）：刷新读取、他人不可见、过期版本拒绝；草稿不改库存、正式单或资金。 |
| F02 | 销售批量发货、采购批量审核／入库、批量打印；逐单执行并返回成功和失败清单。 | `src/server.js:11140` | **通过**（M01、UI26）：部分失败不回滚已成功订单，重试不重复扣库存；选择窗口不被假成功覆盖。 |
| F03 | 从销售／采购旧单复制复购，带商品、单位、价格和行备注，重新生成日期与正式单号。 | `src/server.js:11093` | **通过**（D02）：辅助单位保持，付款／履约和旧身份被剥离，新单无重复出入库。 |
| F04 | 客户／供应商账期、订单到期日、客户信用额度；额度变更需财务权限，超额赊销需管理员记录理由。 | `src/server.js:11039` | **通过**（D03、D08、UI02）：额度拦截、退货冲抵不重复扣减信用余额、新付款释放额度、到期日与逾期筛选正确。 |
| F05 | 同一收付款窗口可登记多资金账户，现金实收与找零分别展示，净入账金额保持一致。 | `src/server.js:11156` | **通过**（M02）：现金加银行合计守恒、找零不入收入、非法非现金找零整笔回滚、重放不重复记账。 |
| F06 | 银行／支付渠道账单 Excel／CSV 导入、按账户及方向勾对、支持多笔内部流水匹配一笔渠道款；原流水变化标为待复核。 | `src/server.js:11182` | **通过**（M03、M05、UI19）：导入不生成资金流水，重复渠道号／重复匹配拒绝；已匹配收款改单后显示待复核。 |
| F07 | 新增发出→在途→部分实收→结清调拨，可登记退回与运输损耗；保留原即时移库流程。 | `src/server.js:11200` | **通过**（I01、I06）：公司库存守恒、部分收退、损耗、超量拒绝、重放；批次和序列号身份跨仓保持。 |
| F08 | 普通出入库 Excel 导入支持批号、生产／有效期和序列号列，并更新模板与提示。 | `src/server.js:2887` | **通过**（I02、UI12）：实际批次／序列号落库，重复序列号整批回滚，表头与跟踪字段正确映射。 |
| F10 | 独立报价、有效期与修订版本、发送／确认／拒绝／取消、报价打印及转销售订单。 | `src/server.js:11110` | **通过**（D04）：报价不占库存或应收；未确认不能转单，已确认报价只转出一张正式单。 |
| F11 | 换货工作台关联原销售、退货和换出销售单；两边履约后非现金抵扣，剩余补收／退款走原流程。 | `src/server.js:11264` | **通过**（X01）：未履约禁止抵扣、关联幂等、抵扣不造现金、只收差额，会计生成无异常。 |
| F12 | 采购单预计到货日、逾期未到／待到货筛选、交期列；采购申请转单带入需求日期。 | `src/server.js:11039` | **通过**（D03、D07、UI02）：无效交期拒绝，需求日继承，部分收货仍能列入逾期催货。 |
| F13 | 采购单运杂费按金额或基本数量分摊，计入应付与入库成本，分批到货累计分配到分。 | `src/server.js:11289` | **通过**（I04）：五分钱跨行／分批不丢分、不重复进项税，凭证生成借贷平衡。 |
| F14 | 销售／采购逐行业务备注，复制、草稿、保存、查单和打印沿用行备注。 | `src/index.html:6312` | **通过**（D02、UI01）：真实保存载荷包含行备注，复制保留、明细渲染可编辑。 |
| F15 | 商品及非默认仓库可停用／恢复；新业务选择器排除停用资料，历史单据保留。 | `src/server.js:11072` | **通过**（D05）：停用阻止新单，历史订单发货及出库作废仍可处理，停用仓不能新增库存单。 |
| F16 | 盘点单可下载实盘模板并导入 Excel／CSV，按编码／条码匹配，可填写辅助单位和零数量。 | `src/server.js:11246` | **通过**（I03、UI12）：范围外／重复行拒绝、单位换算正确，导入不改库存，审核后才调整。 |
| F17 | 盘点按 SKU 分工，支持盲盘及独立复盘；初盘改动使原复盘失效，版本变化需刷新。 | `src/server.js:11238` | **通过**（I03）：分配任务可访问、盲盘隐藏账面、自盘不能自复盘、修改后须重新复盘。 |
| F18 | 仅完善发票登记台账：快捷登记、待开具／待收票、号码／税率／状态校验、重复号保护及修改历史。 | `src/server.js:4365` | **通过**（D06）：真实开票状态必须有号码，方向与状态一致、重复号码拒绝、作废不能复活。 |
| F19 | 采购分析支持日期区间、按供应商／商品汇总、扣退货、上个等长期间比较和导出；商品显示基本单位均价。 | `src/index.html:13127` | **通过**（UI05、UI24）：优惠尾分守恒、退货扣减、辅助单位均价、非空报表实际显示行且不与分页状态冲突。 |
| F20 | 按仓补货可直接生成采购申请／采购单或选择来源仓生成调拨，保留已选商品与数量。 | `src/index.html:13112` | **通过**（I05）：复用真实调拨校验及权限，重放同一请求不重复移库。 |
| U01 | 手机销售／采购开单明细与订单列表采用卡片布局，字段标签跟随每次重绘。 | `src/index.html:12879` | **通过**（UI01）：行重绘保持标签，真实行备注载荷正确；另在 390px 视口检查开单明细为 336/336px。 |
| U02 | 分批发货／入库提供本次数量全部清零、填入剩余量和逐行勾选。 | `src/index.html:13006` | **通过**（UI16）：实际数量框清零／恢复正确，取消一行只清该行。 |
| U03 | 财务应收／应付页增加按往来单位合并收付款入口。 | `src/index.html:13006` | **通过**（UI19）：应收页按钮打开客户选择并进入该客户合并收款。 |
| U04 | 销售／采购保存并打印，正式写入成功且清理草稿后调用打印。 | `src/index.html:12932` | **通过**（UI11）：失败不打印，成功只调用一次打印并清理本地／服务器草稿。 |
| U05 | 订单搜索覆盖所有商品名称、规格、编码／条码和行备注。 | `src/index.html:6054` | **通过**（UI25）：第二件商品及规格、条码和行要求均可命中。 |
| U06 | 销售／采购列表增加开始／结束日期及业务员／采购员筛选。 | `src/index.html:12948` | **通过**（UI02）：区间边界与业务员匹配正确，与其他筛选并用。 |
| U07 | 订单列表直接显示未结金额，补充到期日与逾期标记。 | `src/index.html:13133` | **通过**（UI02）：已结清不进入未结逾期筛选，列表列实际加入并刷新。 |
| U08 | 采购列表提供导入采购单／入库单快捷入口。 | `src/index.html:6054` | **通过**（UI20）：真实工具栏生成可点击且已接入共用导入动作的按钮。 |
| U09 | 开单窗口可就地查看当前往来单位和商品的历史成交价，独立浮层保留在编辑单据。 | `src/server.js:11102` | **通过**（D02）：成交价按所选单位返回，非本人可见客户／单据不泄露。 |
| U10 | 财务流水关联单号变为销售／采购／退货或往来款的直达链接。 | `src/index.html:12971` | **通过**（UI13）：定位到准确单据类型与 ID。 |
| U11 | 发货／入库窗口可直接进入对应待审库存单；无可执行量时列出待审单据。 | `src/index.html:12977` | **通过**（UI13）：只生成该订单的待审单链接，不夹入其他订单。 |
| U12 | 采购申请商品支持编码／条码／名称／规格搜索，同名商品显示编码及规格，换商品带出默认单位。 | `src/index.html:13064` | **通过**（UI14）：按条码过滤，选择另一商品后单位刷新。 |
| U13 | 采购申请增加保存并提交审批；有默认流程直接提交，无默认流程就地配置。 | `src/index.html:13064` | **通过**（UI14）：提交意图只绑当前表单，保存按钮与直接提交按钮不串状态；另已实际走表单。 |
| U14 | 采购申请增加审批、执行、部门、需求起止日期筛选，列表展示需求日期。 | `src/index.html:13068` | **通过**（UI15）：五类筛选生成且按包含边界筛选，操作后写入该列表状态。 |
| U15 | 退货审核备注、仓库、批次／序列号合并在一次确认窗口。 | `src/index.html:7133` | **通过**（UI17）：仅打开一次库存确认，审核备注与仓库／跟踪数据同次提交。 |
| U16 | 新建盘点可勾选指定 SKU，仍可按全商品或分类创建。 | `src/index.html:13095` | **通过**（I03）：新单只包含选中 SKU，范围外导入拒绝。 |
| U17 | 合并收付款同屏填写每张订单的本次核销额和实际总额。 | `src/server.js:2058` | **通过**（M04、UI18）：A 单 25／B 单 50 严格按输入核销，总额不符整笔不写入。 |
| U18 | 通用批量列表增加选择全部筛选结果，可跨分页一次选择。 | `src/index.html:1110` | **通过**（UI03）：包含全部筛选行、不包含筛选外记录。 |
| U19 | 批量操作展示成功／失败／未执行清单，仅重试失败与未执行；不覆盖后续业务选择窗口。 | `src/index.html:12965` | **通过**（UI04、UI26、M01）：已成功不重复处理，未执行可重试；打开转换窗口或取消确认不报假成功。 |
| U20 | 经营概况支持自选日期区间，保留原近 3／6／12 月入口。 | `src/index.html:13123` | **通过**（UI06）：跨年和部分月份正确，反向日期拒绝并限制最大区间。 |
| U21 | 经营概况月度行及商品 TOP 可下钻对应构成单据。 | `src/index.html:13124` | **通过**（UI21）：显示准确单据数、金额和来源单据直达链接。 |
| U22 | 销售开单可保存客户常用收货地址并选择复用。 | `src/server.js:11015` | **通过**（D03）：地址簿按客户保存并随刷新返回，保留账期及额度。 |
| U23 | 数据管理新增本地自动备份列表、带鉴权下载与恢复入口，恢复需输入文件名。 | `src/server.js:11281` | **通过**（X02）：非管理员拒绝，确认错误拒绝；实际恢复数据并注销旧会话。 |
| U24 | 首次使用提示业务开通向导，设置也可再次进入；按经营模式补齐模块且保留已有模块。 | `src/index.html:13055` | **通过**（UI10）：选择进销存后开启销售／采购／财务／报表，已开启 HR 保留。 |
| U25 | 全局搜索增加供应商、退货、采购申请、合同、报价及继续显示；手机保留搜索按钮。 | `src/index.html:13117` | **通过**（UI07）：超过 20 条可继续显示，新增类型可命中，文本按 HTML 转义。 |
| U26 | 错误提示持续显示，可手动关闭，并可查看最近提示记录。 | `src/index.html:1008` | **通过**（UI08）：错误无自动消失定时器、关闭有效、进入历史；成功提示仍自动消失。 |
| U27 | 常规设置分组折叠、导航定位与未保存组数提示。 | `src/index.html:13047` | **通过**（UI22）：改值标未保存、恢复原值清标，导航展开并定位相应设置。 |
| U28 | 角色权限增加名称／模块搜索、整组勾选和最终权限预览。 | `src/index.html:13058` | **通过**（UI23）：搜索过滤正确、组勾选触发原依赖事件、预览反映勾选结果。 |
| U29 | 新增 Ctrl/Cmd+S 保存、Ctrl/Cmd+Shift+Enter 保存打印、Alt+N 新单、Ctrl/Cmd+K 搜索及说明。 | `src/index.html:13689` | **通过**（UI09）：按真实键盘事件分派；窗口状态及按钮禁用限制有效。 |

## 适用边界

- 批量业务接口每批最多 500 张，缺批次／序列号或库存不足的单据明确列失败，不猜填信息；批量重试保留成功记录的幂等身份。
- 在途调拨使用系统库存位置保留货权及成本，不把发出时刻当作目的仓实收。发出后的差异通过实收、退回或损耗结清，不能直接作废。
- 换货先选择关联原销售的退货单，新建换出销售；原销售须已结清，欠款原单先用已有收款／退货冲抵处理。双方出入库仍走原审核、仓库、批次及序列号规则，非现金抵扣不造资金流水。
- 本次采购运杂费按“供应商随货收取、费用不抵扣”处理，计入同一采购应付；可按金额或基本数量分摊。单独运费发票、第三方承运商付款仍使用已有财务流程，未冒充已接入这类自动资本化。
- 采购分析为非作废采购订单口径，扣期间采购退货，包含尚未全部入库的采购承诺；不是实际收货／付款报表。供应商汇总不混加不同商品单位，数量与均价按商品基本单位查看。
- 盲盘隐藏任务内账面及差异，不撤销用户原本有权查看的库存；仅有盘点权限的账号不下发商品库存数量。复盘要求不同人员，初盘数量改变后旧复盘自动失效。
- 本地恢复覆盖当前账套，恢复前自动保存现场数据库归档并注销会话；项目附件复用原归档恢复校验。今日自动备份为当日首次快照，检查按钮不会伪称每点一次都生成新的即时快照。
- 浏览器已实际走销售选客／带账期／商品行备注／保存／发货清零和恢复／确认发货，采购运杂费显示与保存，以及采购申请保存后就地进入审批设置。390px 模拟视口下开单明细可视／内容宽度均为 336px；未声称已做真机或全部纸张物理打印验收。

## 文件清单与测试索引

运行时只改 `src/server.js`、`src/index.html`、`src/gap-features.js`。新增 5 个回归测试文件，另更新 1 个既有发票测试夹具。加入原始审查文档作为范围依据，以及本交付清单。没有新增运行时依赖或打包资源，版本号、main、tag、release 不变。

| 测试编号 | 用例位置 | 执行的回归 |
|---|---|---|
| D01 | `tests/ux-v2188-documents.test.mjs:5` | 通过：F01 drafts survive reload, stay private, reject stale writes and never affect orders, stock, finance or accounting |
| D02 | `tests/ux-v2188-documents.test.mjs:17` | 通过：F03/F14/U09 order reuse strips fulfilment, money and identifiers while preserving auxiliary units, notes and price history access |
| D03 | `tests/ux-v2188-documents.test.mjs:26` | 通过：F04/F12/U22 payment terms, credit limits, arrival dates and customer address book persist and enforce transaction boundaries |
| D04 | `tests/ux-v2188-documents.test.mjs:35` | 通过：F10 quotation revision and confirmation are inventory neutral; conversion creates one ordinary order and requires unexpired confirmation |
| D05 | `tests/ux-v2188-documents.test.mjs:44` | 通过：F15 archive blocks new orders without removing history or preventing existing shipment reversals |
| D06 | `tests/ux-v2188-documents.test.mjs:52` | 通过：F18 invoice register has truthful pending defaults, required issued numbers, direction checks, duplicate protection and edit history |
| D07 | `tests/ux-v2188-documents.test.mjs:61` | 通过：F12 approved requisition conversion carries its needed date into the purchase delivery schedule |
| D08 | `tests/ux-v2188-documents.test.mjs:66` | 通过：F04 credit exposure counts return offsets once because refunded already includes the noncash offset |
| I01 | `tests/ux-v2188-inventory.test.mjs:4` | 通过：F07 staged dispatch conserves company inventory; partial receipt, returns, loss, stale and replay operations are exact |
| I02 | `tests/ux-v2188-inventory.test.mjs:12` | 通过：F08 batch and serial spreadsheet stock import uses actual tracking records and fails atomically on duplicate serials |
| I03 | `tests/ux-v2188-inventory.test.mjs:17` | 通过：F16/F17/U16 task subset, assignment, blind mask, spreadsheet units, independent recount and changed-count invalidation |
| I04 | `tests/ux-v2188-inventory.test.mjs:27` | 通过：F13 landed freight splits cents over partial receipts, capitalizes without double tax and balances vouchers |
| I05 | `tests/ux-v2188-inventory.test.mjs:33` | 通过：F20 replenishment transfer reuses validation, permissions and idempotency rather than over-moving stock |
| I06 | `tests/ux-v2188-inventory.test.mjs:37` | 通过：F07 in-transit batch and serial identity survives partial receiving and returning without changing company quantity or cost |
| M01 | `tests/ux-v2188-money.test.mjs:5` | 通过：F02 business batch reports per-order failures, preserves approval and inventory rules and safely replays successful items |
| M02 | `tests/ux-v2188-money.test.mjs:12` | 通过：F05 mixed receipt posts each account once, records cash change without booking it as revenue, and rolls back invalid parts |
| M03 | `tests/ux-v2188-money.test.mjs:19` | 通过：F06 statement import is ledger-neutral, deduplicates channel IDs and matches exact account/type/value without consuming a flow twice |
| M04 | `tests/ux-v2188-money.test.mjs:28` | 通过：U17 user-selected per-order allocations conserve cents and reject mismatched totals without partial settlement |
| M05 | `tests/ux-v2188-money.test.mjs:34` | 通过：F06 reconciliation detects later edits to matched business receipts and requires rechecking instead of showing a stale success |
| X01 | `tests/ux-v2188-exchange-backup.test.mjs:2` | 通过：F11 exchange links actual return and new sale, waits for stock, offsets without cash and collects only the difference |
| X02 | `tests/ux-v2188-exchange-backup.test.mjs:10` | 通过：U23 local backups are admin-only, safe filename scoped and restoration clears sessions while restoring actual data |
| UI01 | `tests/ux-v2188-ui.test.mjs:6` | 通过：U01 mobile order rows retain correctly paired business labels after every render; F14 actual save payload preserves line notes |
| UI02 | `tests/ux-v2188-ui.test.mjs:11` | 通过：F12/U06/U07 actual order filters distinguish unreceived overdue purchases, due balances, dates and handlers |
| UI03 | `tests/ux-v2188-ui.test.mjs:16` | 通过：U18 selecting all uses filtered rows across pages and never adds records outside the filter |
| UI04 | `tests/ux-v2188-ui.test.mjs:19` | 通过：U19 batch failure result distinguishes committed, failed and unattempted items and retry excludes committed records |
| UI05 | `tests/ux-v2188-ui.test.mjs:23` | 通过：F19 purchase analysis conserves discount pennies, deducts returns, compares periods and averages only base quantities |
| UI06 | `tests/ux-v2188-ui.test.mjs:27` | 通过：U20 custom operating-report month range handles partial month edges, cross years and bounded intervals |
| UI07 | `tests/ux-v2188-ui.test.mjs:30` | 通过：U25 global search includes return, supplier, request and contract results with pagination and HTML escaping |
| UI08 | `tests/ux-v2188-ui.test.mjs:33` | 通过：U26 errors remain dismissible and enter notice history; ordinary success still auto-dismisses |
| UI09 | `tests/ux-v2188-ui.test.mjs:36` | 通过：U29 actual global key handler dispatches save, save-and-print, search and new only in the correct modal context |
| UI10 | `tests/ux-v2188-ui.test.mjs:39` | 通过：U24 setup wizard preserves enabled business modules and adds selected trading workflow |
| UI11 | `tests/ux-v2188-ui.test.mjs:42` | 通过：U04 actual saved-order completion prints once after clearing both server draft and local draft, failed saves print nothing |
| UI12 | `tests/ux-v2188-ui.test.mjs:45` | 通过：F08/F16 spreadsheet readers preserve batch/serial text and map count-zero with aliases while rejecting missing/ambiguous headers |
| UI13 | `tests/ux-v2188-ui.test.mjs:49` | 通过：U10/U11 finance references and pending fulfilment actions point directly to the exact authorized source |
| UI14 | `tests/ux-v2188-ui.test.mjs:52` | 通过：U12/U13 purchase request search uses SKU and barcode; changing product refreshes unit; save-and-submit is tied to this form |
| UI15 | `tests/ux-v2188-ui.test.mjs:55` | 通过：U14 request list filters combine approval, department, execution and inclusive needed-date range |
| UI16 | `tests/ux-v2188-ui.test.mjs:58` | 通过：U02 fulfilment clear/fill and per-line selection update actual shipping inputs without replacing the order |
| UI17 | `tests/ux-v2188-ui.test.mjs:61` | 通过：U15 return posting opens a single warehouse/tracking dialog and forwards the reviewer note with the same confirmation |
| UI18 | `tests/ux-v2188-ui.test.mjs:64` | 通过：U17 merged payment UI sends exact user-selected per-order amounts instead of silently applying FIFO |
| UI19 | `tests/ux-v2188-ui.test.mjs:67` | 通过：U03/F06 actual finance enhancement exposes bank reconciliation and merged-party payment from receivables |
| UI20 | `tests/ux-v2188-ui.test.mjs:70` | 通过：U08 purchase order toolbar renders an actual shared stock-document import shortcut |
| UI21 | `tests/ux-v2188-ui.test.mjs:73` | 通过：U21 operating drill-down produces direct source links and exact document total, including returned sales |
| UI22 | `tests/ux-v2188-ui.test.mjs:76` | 通过：U27 settings section navigation opens the target and dirty indicator detects input then clearing the change |
| UI23 | `tests/ux-v2188-ui.test.mjs:79` | 通过：U28 permission search filters module labels, group toggle dispatches dependencies, preview lists final checked capabilities |
| UI24 | `tests/ux-v2188-ui.test.mjs:82` | 通过：F19 actual procurement page keeps date settings separate from generic list pagination, so nonempty reports show rows |
| UI25 | `tests/ux-v2188-ui.test.mjs:85` | 通过：U05 order-list search includes non-first product name, specification, barcode and line instructions |
| UI26 | `tests/ux-v2188-ui.test.mjs:88` | 通过：U19 batch actions that open a conversion chooser or cancel confirmation keep their modal instead of being replaced by false success |

最终状态：48 项均已有实现与对应回归；F09 明确不在本次范围。分支提交及远程 SHA 以完成推送后的交付回复为准。
