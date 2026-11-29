# 淘宝订单导入宣传视频 v1 素材

本目录用于视频制作交接，包含 18 张原始真实界面截图和一版宣传视频。

- [v1 视频（MP4，37.1 秒，1280×720）](video-v1.mp4)
- [原始界面截图](screenshots/)
- 界面来源：本地运行 `feat/taobao-file-import-mvp`，代码提交 `8fb0d735c01b4fbeac08f284c89adf0432a3b944`。
- 所有画面均来自实际操作的界面截图；填表画面为 Numbers 打开的实际 Excel 演示文件，未使用模拟界面。
- 演示使用独立账套与虚构订单数据；未使用真实商家订单。
- 试配声音：Microsoft Edge TTS `zh-CN-XiaoxiaoNeural`（晓晓），语速 `+8%`，不是 IndexTTS2 桃桃音。
- 本分支新增素材，不改应用代码。素材保留原始文件名与原始字节。

## 截图顺序

| 文件 | 内容 |
| --- | --- |
| 01-stock-before.jpg | 导入前库存总量 240 |
| 02-sales-entry.jpg | 销售管理及淘宝订单导入入口 |
| 03-manual-entry.jpg | 手工新增销售单表单 |
| 04-import-wizard.jpg | 导入窗口、下载统一模板入口 |
| 05-file-uploaded.jpg | 选择真实 Excel 演示文件后 |
| 06-preview-three-orders.jpg | 4 行明细预览为 3 张可导入订单 |
| 07-import-success.jpg | 确认生成销售单后的成功状态 |
| 08-duplicates.jpg | 同一文件重复预览：3 单已存在 |
| 09-pending-sales.jpg | 生成的 3 张待发货销售单 |
| 10-stock-after-import.jpg | 导入后库存总量仍为 240 |
| 11-confirm-shipment.jpg | 现有发货确认界面 |
| 12-shipped-sales.jpg | 实际发货后的销售单列表 |
| 13-stock-after-shipment.jpg | 发货扣减后库存总量 237 |
| 14-unmatched-sku.jpg | 商品未匹配时的预览状态 |
| 15-mapping-selected.jpg | 选择 ERP 商品与销售单位 |
| 16-mapping-ready.jpg | 保存映射后订单变为可导入 |
| 17-saved-mapping.jpg | 已保存的 SKU 映射维护表 |
| 18-filled-template.png | 实际 Excel 演示文件的 Numbers 界面 |

## 解说词

淘宝订单一堆，手工录单又慢又容易错。x.erp 现在支持淘宝订单导入：下载模板，把订单填好，上传，预览确认，一下就生成待发货销售单。重复的订单自动跳过，不会重开单；导入不扣库存，发货才扣；商品对不上就建个映射，下次直接用。淘宝订单，一键进 x.erp。
