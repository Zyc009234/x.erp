# 电商订单文件导入（淘宝 / 京东 / 拼多多 / 抖音小店 / Shopee / Lazada / TikTok / BigSeller）

适用：已付款、未发货、无售后的完整订单。入口为「销售管理 → 销售订单 → 电商订单导入」，先选平台，再选该平台店铺。
本阶段只有文件导入，不含 API 授权/拉单、消息推送、发货回传、售后自动处理或结算对账。首版不支持批次/序列号商品，也不迁移历史已发货订单。

## 商家操作

1. 启用销售管理；在导入窗口绑定已有客户，有往来单位权限时也可同时新建客户和店铺，在商品档案建立每个可独立出库的规格。
2. 在导入窗口选择平台并建立店铺，填真实且固定的店铺 ID，选择客户与默认仓库。
3. 下载该平台统一模板。淘宝还可选择字段完整的淘宝订单**明细**导出文件；除淘宝外各平台须先将原始导出整理成统一模板，或在上传后逐项确认列映射与状态转换。支持 xlsx、xls、UTF-8/GBK CSV，读取首张工作表，每次最多 5000 行。
4. 上传文件，点「校验并预览」。查看可导入、已存在、待匹配、冲突及缺货预警。
5. 待匹配商品点「匹配」，选择 ERP 商品及销售单位，保存后重新预览。编码完全等于 ERP 商品编码且无歧义时可自动匹配；不按名称模糊匹配。
6. 所有订单校验通过后确认生成销售单；已存在订单跳过。任何一个订单待匹配或冲突都不生成整批销售单。
7. 在销售管理正常发货。导入时不扣库存；出库单生效时扣库存，开启出库审核则审核通过才扣。

导入只记录买家已付款的来源事实，不自动登记 ERP 现金/银行收款。平台结算到账仍须核对登记。

## BigSeller 与 Shopee 文件

Shopee 和 BigSeller 入口都可以识别下列两种表头，预填有数据的来源列。导入同一家店时固定使用同一平台入口和同一店铺 ID。切换店铺后重新选文件。系统不根据买家、文件名或订单号推测店铺。

### 两份已完成订单导出的核对结果

BigSeller 中文订单 SKU 表有 102 列，Shopee 英文 PHP 表有 60 列。各有 172 行、160 单，其中 9 单含多行。按订单号分组后，两表订单集合与逐单行数完全一致。两份文件都有已发货或完成记录，且收货信息有掩码，不能直接用于生成待发货销售单。

| ERP 字段或检查 | Shopee 原生英文 PHP | BigSeller 中文 |
| --- | --- | --- |
| 外部订单号 | Order ID | 订单号，样表中的平台订单号和主订单号为空 |
| 订单状态、付款时间 | Order Status、Order Paid Time | 订单状态、支付时间，另检查平台状态 |
| 售后 | Return / Refund Status、Returned quantity | 无可用售后列，需补充 |
| 商家 SKU、规格、数量 | SKU Reference No.、Variation Name、Quantity | 店铺SKU、变种名称、数量 |
| 单价、行优惠 | Original Price、Total Discount(PHP) | 单价已反映折扣，不重复扣减 |
| 商品小计校验 | Product Subtotal | 产品总价 |
| 买家运费 | Buyer Paid Shipping Fee | 运费 |
| 订单实付 | Grand Total，另核对 Products' Price Paid by Buyer (PHP) 加买家运费 | 订单金额 |
| 收货人、电话、地址 | Receiver Name、Phone Number、Delivery Address | 收货人名称、电话号码、收货地址 |
| 省、市、区 | Province、City、District | 省、城市、区 |
| 币种 | 已核对的两列金额表头明确标注 PHP | 币种 |

商品名和备注仅在相应列有值时预填。Shopee 的 Product Name 在这份表中全空。Username (Buyer) 不能代替收货人，Parent SKU Reference No. 不能代替具体变种 SKU。付款时间取各自来源，两个来源的时间不一定相同，不参与身份键。

<details>
<summary>Shopee 英文 PHP导出表头，共 60 列（按原顺序，仅列字段名）</summary>

- 订单与物流（1–12） `Order ID`、`Order Status`、`Shipped by Advance Fulfilment`、`Hot Listing`、`Return / Refund Status`、`Tracking Number*`、`Shipping Option`、`Shipment Method`、`Estimated Ship Out Date`、`Ship Time`、`Order Creation Date`、`Order Paid Time`
- 商品与行优惠（13–27） `Parent SKU Reference No.`、`Product Name`、`SKU Reference No.`、`Variation Name`、`Original Price`、`Deal Price`、`Quantity`、`Returned quantity`、`Product Subtotal`、`Total Discount(PHP)`、`Price Discount(from Seller)(PHP)`、`Shopee Rebate(PHP)`、`SKU Total Weight`、`Number of Items in Order`、`Order Total Weight`
- 券与其他抵扣（28–35） `Seller Voucher(PHP)`、`Coin Cashback Voucher Amount Sponsored by Seller`、`Shopee Voucher(PHP)`、`Bundle Deals Indicator(Y/N)`、`Shopee Bundle Discount(PHP)`、`Seller Bundle Discount(PHP)`、`Shopee Coins Offset(PHP)`、`Credit Card Discount Total(PHP)`
- 买家支付与运费（36–42） `Products' Price Paid by Buyer (PHP)`、`Buyer Paid Shipping Fee`、`Shipping Rebate Estimate`、`Reverse Shipping Fee`、`Service Fee`、`Grand Total`、`Estimated Shipping Fee`
- 收货、备注与完成时间（43–55） `Username (Buyer)`、`Receiver Name`、`Phone Number`、`Delivery Address`、`Town`、`District`、`City`、`Province`、`Country`、`Zip Code`、`Remark from buyer`、`Order Complete Time`、`Note`
- 发票（56–60） `Invoice request type`、`Invoice type`、`Name`、`Business number`、`Address`

</details>

<details>
<summary>BigSeller 中文导出表头，共 102 列（按原顺序，仅列字段名）</summary>

- 订单与店铺（1–13） `订单号`、`包裹号`、`订单类型`、`订单标记`、`包裹类型`、`主订单号`、`主包裹号`、`发票号`、`订单状态`、`平台状态`、`平台`、`平台店铺`、`BigSeller店铺`
- 交易方与收货（14–26） `卖家姓名`、`买家名称`、`客户编码`、`客户名称`、`收货人名称`、`电话号码`、`邮编`、`国家`、`省`、`城市`、`区`、`镇`、`收货地址`
- 商品与价格（27–42） `店铺SKU`、`产品ID`、`产品名称`、`变种名称`、`一级类目`、`二级类目`、`三级类目`、`数量`、`单价`、`产品总价`、`产品原价`、`商品SKU`、`商品名称`、`基本单位`、`序列号`、`图片链接`
- 仓储与履约（43–61） `需锁/扣`、`商品成本`、`商品参考价`、`商品重量`、`长`、`宽`、`高`、`货架位`、`包裹称重(g)`、`验货员`、`销售员`、`是否出库`、`订单履约类型`、`是否回库`、`发货仓库`、`买家指定物流`、`物流设置`、`揽货方式`、`运单号`
- 运费、支付与优惠（62–74） `运费`、`卖家支付运费`、`卖家运费折扣`、`平台运费折扣`、`订单金额`、`支付方式`、`管理费`、`手续费`、`卖家折扣`、`平台折扣`、`平台优惠券`、`店铺优惠券`、`币种`
- 时间、取消与备注（75–90） `下单时间`、`支付时间`、`生效时间`、`过期时间`、`安排时间`、`打单时间`、`发货时间`、`交运时间`、`完成时间`、`取消时间`、`取消原因`、`取消前状态`、`买家留言`、`卖家备注`、`客服备注`、`拣货备注`
- 渠道、结算与其他（91–102） `支付渠道`、`消费税`、`服务费`、`取消发起人`、`平台订单号`、`账期结算状态`、`已结算金额`、`未结算金额`、`账期日`、`供应商名称`、`供应商编码`、`是否异常订单`

</details>

### 图片链接导入

统一模板末列「图片链接」选填，旧模板仍可用。BigSeller 第 42 列为「图片链接」，本批 172 行只有 1 行有值。Shopee 原生样表没有图片字段。其他版本出现 Image URL、Product Image URL 或 Image Link 时仅作候选，请确认实际含义。也可以手动指定列，或补充「图片链接」。请使用可直接访问的图片地址。

1. 预览只匹配 SKU。确认生成销售单后，系统按最终商品 ID 去重，同一批次每件商品取文件中首个非空链接。默认跳过已有图片，勾选「更新已有商品图片」才会尝试替换。须有商品编辑权限，演示模式跳过。
2. 下载使用公网 HTTP 或 HTTPS 域名、默认端口和 IPv4，不发送登录信息。每张限时 7 秒，最多两次跳转，单批最多同时下载 4 张。按原文件检查 JPG、PNG 或 WebP 文件头和 800 KiB 大小限制，不自动压缩。失败不回滚订单，不删除原图。
3. 结果按商品列出失败和跳过的行号、SKU、原因与来源链接。下载失败或超限可在「商品管理 → 商品图片」查看上次未保存的链接。无效地址不主动访问。可换有效链接重新预览同一订单，或在商品图片窗口手动上传。重复确认同一批次不会重试。不要在文件中填写登录凭据。

### 金额与优惠

- 172 行均满足「原价 × 数量 − 行优惠 ＝ 商品小计」，商品小计与 BigSeller 产品总价一致。用 Deal Price 乘数量有一行少 1 PHP。Price Discount(from Seller)(PHP) 与总行优惠在本样表相等，只扣一次。
- 160 单的买家运费与 BigSeller 运费一致，其中 8 单非零。排除预估运费、运费补贴和卖家支付运费。商品实付加买家运费与 BigSeller 订单金额逐单相等。152 单无退货，Grand Total 也一致。另 8 单有退货且 Grand Total 归零，拦截整批，不按零价出售。
- Shopee Voucher(PHP) 与平台优惠券逐单一致，30 单非零。Seller Voucher(PHP) 与店铺优惠券均为零，非零时的对应关系待核对。仅扣平台券后有 106 单对平。把平台券、店铺券、双方组合优惠、金币与信用卡优惠全部从商品小计合计扣除，仍只有 109 单与商品实付相等。不能直接求和或把差额倒填优惠。
- 请核对平台订单费用明细后补充「整单优惠」。同单的整单优惠、运费、订单实付只计一次。金额无法对平时停止导入，平台佣金、手续费和结算净额不填到实付列。

### 去重与准入

- 订单按平台、固定店铺 ID、外部订单号去重。同键同内容跳过，内容有差异时提示冲突，跨平台入口不会自动合并。即使订单总额一致，两种来源的单价和优惠表达、时间等也可能不同。
- 两表均无独立明细号。订单号与 SKU 的组合只有 171 个，同单有两行 SKU、数量和成交价相同但规格不同。再加规格仅在本批得到 172 个唯一组合。4 行缺 SKU，不能把这个组合当永久键。文件内同一 SKU 对应不同规格或产品 ID 时先拆分商品编码。
- 补充来源系统稳定的「明细标识」，每单内唯一。相同标识且内容一致的重复行只计一次，内容不同报冲突。包裹号、商品号、表格行号不能充当明细号。
- 样表内 103 单的 BigSeller 支付方式为货到付款。Shopee 表没有支付方式列。仅凭时间不能确认预付，须核实支付情况。售后空白不代表无售后。已完成、已收货、已发货、退款、掩码或缺少必要证据的订单不可直接开单。
- 待核对的资料包括同店同单跨时间重复导出、含来源系统稳定明细 ID 的明细、已付款未发货且明确无售后的样本、非零店铺券及多种优惠叠加的费用拆分、不同站点和币种的原表。请只提供脱敏样本。
- 商家编码已绑定又出现新外部 SKU 时，确认商品和销售单位后保存新键。两键指向的商品、单位或倍率冲突时先修正映射。
- 核对预览中的店铺、客户、仓库和币种。销售审核开启时先生成待审核单据。

## 模板与金额

一行一条商品明细。同一外部订单号的多行合并为一张销售单，必须有稳定且互不重复的明细标识。

| 字段 | 规则 |
| --- | --- |
| 外部订单号、明细标识 | 必填；Excel 使用文本单元格，不能用行号临时代替明细标识 |
| 商家 SKU / 外部 SKU | 至少一项；外部 SKU 映射优先，否则按商家 SKU 映射或精确匹配 ERP 编码 |
| 数量、单位 | 数量为正整数；单位为空时用映射单位或商品基本单位，辅助单位按档案换算 |
| 单价、行优惠 | 单价必填（赠品明确填 0），金额最多两位小数；行优惠不能超过行金额 |
| 整单优惠、运费 | 可空，按 0 处理；订单级字段重复出现必须一致，只计一次 |
| 订单实付金额 | 必填，与全单计算金额一致；用于发现导出缺行或优惠口径错误 |
| 订单状态、付款时间 | 必填；状态如「待发货」「买家已付款，等待卖家发货」或 `WAIT_SELLER_SEND_GOODS`；日期 `YYYY-MM-DD HH:mm:ss` |
| 收货人、手机号、详细地址 | 必填；省市区可分列，也可包含在完整收货地址中 |
| 买家备注、商家备注、售后状态 | 备注分别保存在来源快照；售后状态必填，须明确无售后 |

金额内部按整数分计算：`应收 = Σ(数量 × 单价 - 行优惠) - 整单优惠 + 运费`。
示例：A 商品 2 件 × 50，B 商品 1 件 × 20，整单优惠 5，运费 8，实付 123 元。
如果导出单价已扣优惠，就不能再填写同一笔优惠。平台补贴、佣金不自动折算；不能对平的订单会阻止导入。

淘宝列名转换包括：主订单编号/订单编号→外部订单号；子订单编号→明细标识；商家编码→商家 SKU；
宝贝标题→商品名称；商品属性→规格；购买数量→数量；宝贝单价→单价；明细优惠金额→行优惠；
订单优惠金额→整单优惠；买家应付邮费→运费；买家实际支付金额→订单实付金额；
收货人姓名、联系手机、收货地址和买家留言等。只有汇总、无明细标识的淘宝导出需整理成统一模板。
不会把表头「金额」猜作单价，也不会把所有平台优惠列简单相加。

## 接口约定

所有接口要求 `sales` 权限并检查客户访问范围，数据位于当前账套 erp.db。

| 接口 | 请求 / 返回 |
| --- | --- |
| GET `/api/ecommerce/shops` | 可访问店铺列表 |
| POST `/api/ecommerce/shops` | `{platform,externalShopId,name,customerId,warehouseId}`；platform 为 `taobao/jd/pdd/douyin/shopee/lazada/tiktok/bigseller`，省略时兼容原淘宝请求；新客户可用 `newCustomer:{name}` 代替 customerId，修改传 `id` 和 `version`，外部身份不可修改 |
| GET `/api/ecommerce/sku-mappings?shopId=...` | 店铺商品映射 |
| PUT `/api/ecommerce/sku-mappings` | `{shopId,externalSkuId?,merchantSku?,productId,unit?,rate?,version?}`；更新已有文件映射须提交原版本，成功后版本递增 |
| POST `/api/ecommerce/imports/preview` | `{shopId,platform?,fileName,rows}`；平台以店铺为准，显式传 platform 时必须一致。rows 接受统一中文或 camelCase；淘宝额外保留原别名。返回批次 ID、平台、模板版本、四态、错误及映射结果 |
| GET `/api/ecommerce/imports/:id` | 批次预览与确认结果；仅创建者或管理员可访问 |
| POST `/api/ecommerce/imports/:id/commit` | 无须再次传订单。若预览中 `confirmCurrency` 为真，核对后须提交 `confirmedCurrency` 等于预览中的 `currency`；事务内重新校验服务端保存的原始行，重复确认返回已保存结果 |
| GET `/api/ecommerce/orders?shopId=...&page=1` | 已导入订单与销售关联，每页 100 条 |

规范字段：`orderId,lineId,externalSkuId,merchantSku,title,spec,qty,unit,price,lineDiscount,discount,shippingFee,paidAmount,status,paidAt,afterSale,receiverName,receiverPhone,province,city,district,address,buyerRemark,sellerRemark,sourceUpdatedAt,paymentStatus,currency,externalShopId`。
规范平台值为 `taobao/jd/pdd/douyin/shopee/lazada/tiktok/bigseller`，模板版本为 `<平台>-v2`。升级前未确认的 v1 预览须重新校验，已提交批次仍可重取结果。
新平台统一状态仅接受「待发货」，售后必填「无售后」；卖家中心原始状态值待样表核验，不猜数字码或平台英文枚举。淘宝已有状态及售后别名保持不变。

响应状态为 `ready/existing/unmatched/conflict`。缺货是预警，不阻止接单；真实出库继续执行原有库存检查。

## 平台适配与原始导出缺口

除淘宝外各平台只使用统一字段数据适配配置，共用原有分组、分金额校验、四态、SKU 映射、整批事务、saveOrder()、checkoutId 和出库流程。没有复制销售/库存管线，也没有引入 API SDK。

| 平台 | 可用文件 | 卖家中心原始列名与状态转换 |
| --- | --- | --- |
| 淘宝 | 原统一模板及已有明细别名 | 保留原转换，见上文 |
| 京东 | 京东订单导入模板.xlsx / CSV | 未提供真实样表，未新增原始导出别名 |
| 拼多多 | 拼多多订单导入模板.xlsx / CSV | 未提供真实样表，未新增原始导出别名 |
| 抖音小店 | 抖音小店订单导入模板.xlsx / CSV | 未提供真实样表，未新增原始导出别名 |
| Shopee | Shopee订单导入模板.xlsx / CSV | 支持上文两种明细预填，待发货状态仍需核实 |
| BigSeller | BigSeller订单导入模板.xlsx / CSV | 支持统一模板、列映射和上文两种明细预填 |
| Lazada | Lazada订单导入模板.xlsx / CSV | 未提供真实样表；使用统一模板或用户显式列映射 |
| TikTok | TikTok订单导入模板.xlsx / CSV | 未提供真实样表；使用统一模板或用户显式列映射 |

**抖店就是现有抖音小店入口，不新增 `doudian` 平台值。** [抖店官方入口](https://fxg.jinritemai.com/)同时使用“抖店”和“抖音小店”名称。继续使用 `douyin` 店铺、统一模板和已有映射，原始导出格式尚无样表，不能据名称相同推断任何版本的列名都相同。TikTok 使用独立的 `tiktok` 平台身份，与 `douyin` 隔离。

本次新增 Shopee、Lazada、TikTok **文件导入**，不接授权或自动拉单，不声明已适配各站点原始导出。仅采用显式币种或已核对的 PHP 金额表头，不推算汇率、税费或跨境运费；金额仍按当前账套既有规则录入，须先核对来源金额。

逐字段缺口与商家转换规则见[多平台商家教程](multi-platform-order-import-guide.md)。新平台不套用淘宝别名；缺失必填字段或未知状态进入冲突，不能确认。切换平台清空当前文件和预览，店铺、映射和历史按所选平台隔离；旧平台的慢请求不会覆盖当前页面。

拼多多本次不接 API。此前官方详情页无法读取，准入、是否涉及方舟数据链路及可用接口以商家控制台为准，本功能不承诺直接拉单。

## 数据、幂等及备份

- 启动时用事务重建旧淘宝、四平台文件导入、开放 API 双平台及 v2.19.0 五平台库的两处平台 CHECK；保留五表、唯一约束、订单索引、来源摘要和未确认批次，不重放销售或库存。淘宝模板版本、来源哈希和 checkoutId 保持兼容。
- 五张真实 SQLite 表：ec_shops、ec_sku_mappings、ec_import_batches、ec_orders、ec_sales_links。
- 店铺身份唯一：平台＋外部店铺 ID；订单身份唯一：平台＋外部店铺 ID＋外部订单号。
- 映射唯一：店铺＋外部 SKU 键（`sku:...` 或 `code:...`）；销售关联按订单＋拆分键唯一，MVP 固定 `main`，销售单 ID 也唯一。
- 内部销售单继续由 saveOrder() 生成 SO 编号，checkoutId 为外部身份的稳定摘要，长度小于 64。
- 相同订单重复导入跳过；同身份但内容变化进入冲突，不覆盖原销售单。已作废/删除的销售单仍保留外部身份。
- 预览后店铺配置或映射版本变化，必须重新预览；确认时使用 BEGIN IMMEDIATE 事务，失败时连销售单、计数器和关联一起回滚。
- JSON 备份的 `data.ecommerce` 包含五表；恢复不重放库存。整库自动备份天然包含五表。清空/重置同时清空五表。
- 恢复没有电商字段的旧备份会清空五表；已保存电商 checkoutId 和来源摘要的销售单仍能阻止同身份重复开单。

## 验证

需要 Node.js 22.13+（建议项目当前使用的 Node 版本）。

```sh
node --check src/server.js
node --test tests/ecommerce.test.mjs
node --test tests/ecommerce.test.mjs tests/ecommerce-platforms.test.mjs
node --test --test-concurrency=1 tests/*.test.mjs
node --test tests/api.test.mjs tests/stockflow.test.mjs tests/decimal.test.mjs tests/printtpl.test.mjs tests/fulfill-warehouse.test.mjs tests/portal.test.mjs
```

新测试使用临时数据库和真实 HTTP，覆盖唯一约束、权限、预览不出库、多明细金额、映射换算、重复确认、跨店同号、差异冲突、整批回滚、出库审核、运费收款及五表备份恢复。
浏览器自测使用模板：建立两件商品 A1001/A1002，导入两条示例明细，应只生成一张 123 元待发货销售单；重复上传显示已存在；库存保持不变。

本阶段验证结果与全仓基线失败的逐项对比见[验证报告](multi-platform-import-validation.md)。

### Shopee / Lazada / TikTok 历史验证记录（引入原表预设前）

独立分支 `feature/ecom-shopee-lazada-tiktok`，基于 `origin/main` 的 `e6ead9f`（v2.19.0）。未包含多币种、英文界面、三级分类分支，未改版本号。

```sh
node --test --test-reporter=tap tests/ecommerce-platforms.test.mjs tests/ecommerce.test.mjs tests/open-api-recovery.test.mjs
node --test --test-reporter=tap tests/*.test.mjs
```

- 相关 60 项全部通过。新增 20 项用例，覆盖三个新增平台的合单金额、导入不扣库存与实际发货扣库存、幂等、SKU 映射、非法字段/状态拒绝、实际 XLSX/CSV 模板读取、用户显式列映射及状态转换、表头变化保护，以及 v2.19.0 五平台库迁移。原跨平台隔离、备份恢复和慢请求测试扩展到七个平台。
- 全仓 684 项：667 通过、15 失败、2 跳过。与原始基线 664 项（647 通过、15 失败、2 跳过）的失败名称逐项一致，无新增失败。
- 页面实际检查：七个平台下拉、抖音小店（抖店）显示、Shopee 店铺过滤及无真实样表的提示正常。浏览器文件上传工具超时，手动上传未完成；实际文件解析、预览/确认与出库由真实 HTTP/SQLite 自动化测试覆盖，不将其记为手动上传通过。
