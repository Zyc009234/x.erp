# 淘宝订单文件导入 MVP

适用：已付款、未发货、无售后的完整订单。入口为「销售管理 → 销售订单 → 淘宝订单导入」。
不含 API 拉单、消息推送、售后自动处理或其他平台。首版不支持批次/序列号商品，也不迁移历史已发货订单。

## 商家操作

1. 启用销售管理；在客户档案建立电商客户，在商品档案建立每个可独立出库的规格。
2. 在导入窗口建立淘宝店铺，填真实且固定的店铺 ID，选择客户与默认仓库。
3. 下载统一模板；或选择字段完整的淘宝订单**明细**导出文件。支持 xlsx、xls、UTF-8/GBK CSV，读取首张工作表，每次最多 5000 行。
4. 上传文件，点「校验并预览」。查看可导入、已存在、待匹配、冲突及缺货预警。
5. 待匹配商品点「匹配」，选择 ERP 商品及销售单位，保存后重新预览。编码完全等于 ERP 商品编码且无歧义时可自动匹配；不按名称模糊匹配。
6. 所有订单校验通过后确认生成销售单；已存在订单跳过。任何一个订单待匹配或冲突都不生成整批销售单。
7. 在销售管理正常发货。导入时不扣库存；出库单生效时扣库存，开启出库审核则审核通过才扣。

导入只记录买家已付款的来源事实，不自动登记 ERP 现金/银行收款。平台结算到账仍须核对登记。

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
| 买家备注、商家备注、售后状态 | 备注分别保存在来源快照；售后为空或明确无售后才可导入 |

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
| POST `/api/ecommerce/shops` | `{platform:'taobao',externalShopId,name,customerId,warehouseId}`；传 `id` 可更新配置，外部身份不可修改 |
| GET `/api/ecommerce/sku-mappings?shopId=...` | 店铺商品映射 |
| PUT `/api/ecommerce/sku-mappings` | `{shopId,externalSkuId?,merchantSku?,productId,unit?}`；同店铺外部映射键更新并增加版本 |
| POST `/api/ecommerce/imports/preview` | `{shopId,fileName,rows}`；rows 可使用统一中文、淘宝别名或 camelCase 字段，返回批次 ID、订单状态、错误及映射结果 |
| GET `/api/ecommerce/imports/:id` | 批次预览与确认结果；仅创建者或管理员可访问 |
| POST `/api/ecommerce/imports/:id/commit` | 无须再次传订单；事务内重新校验服务端保存的原始行，重复确认返回已保存结果 |
| GET `/api/ecommerce/orders?shopId=...&page=1` | 已导入订单与销售关联，每页 100 条 |

规范字段：`orderId,lineId,externalSkuId,merchantSku,title,spec,qty,unit,price,lineDiscount,discount,shippingFee,paidAmount,status,paidAt,afterSale,receiverName,receiverPhone,province,city,district,address,buyerRemark,sellerRemark,sourceUpdatedAt`。
响应状态为 `ready/existing/unmatched/conflict`。缺货是预警，不阻止接单；真实出库继续执行原有库存检查。

## 数据、幂等及备份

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
node --test tests/api.test.mjs tests/stockflow.test.mjs tests/decimal.test.mjs tests/printtpl.test.mjs tests/fulfill-warehouse.test.mjs tests/portal.test.mjs
```

新测试使用临时数据库和真实 HTTP，覆盖唯一约束、权限、预览不出库、多明细金额、映射换算、重复确认、跨店同号、差异冲突、整批回滚、出库审核、运费收款及五表备份恢复。
浏览器自测使用模板：建立两件商品 A1001/A1002，导入两条示例明细，应只生成一张 123 元待发货销售单；重复上传显示已存在；库存保持不变。

本次在 Node.js 24.22.3 / macOS 验证：新增电商测试 14 项通过，相关库存、单位、打印与多账套回归 25 项通过。
加上完整 api.test.mjs 共 119 项，117 项通过。以下 2 项在未修改的 b7a04a3 基线同样失败，本次未改动其业务逻辑或断言：

- 「采购入库统一生成入库单」测试期望入库后能改整单优惠，但现有服务端拒绝此修改。
- 「在线更新」测试固定断言平台为 win32，macOS 实际返回 darwin。

本地浏览器经 portal 网关验证了真实 xlsx 上传、123 元预览/开单、CSV 重复订单识别，以及 SKU 映射保存后重新预览。验证数据均在独立临时账套中。
