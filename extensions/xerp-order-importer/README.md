# x.erp 浏览器订单一键导入插件（Chrome / Edge MV3）

首批支持 **淘宝卖家中心** 与 **拼多多商家后台**，所有网络请求经由 MV3 Service Worker 转发，避免 HTTPS 电商页面访问本地/局域网/NAS HTTP 地址触发 Mixed Content 拦截。

## 安装步骤（离线 ZIP）
1. 解压 `xerp-order-importer-mv3.zip` 到任意固定目录；
2. 打开 Chrome 或 Edge 扩展管理页（`chrome://extensions` 或 `edge://extensions`），开启右上角「开发者模式」；
3. 点击「加载已解压的扩展程序」，选择解压后的 `xerp-order-importer` 目录。

## 使用方法
1. 登录 x.erp →「系统设置 → 数据 → 浏览器插件令牌」生成一个专用 Token；
2. 点击浏览器右上角插件图标，填入 x.erp 地址（如 `http://192.168.1.10:8686`）和令牌，点「保存并测试连接」；
3. 打开淘宝/拼多多订单列表页，点「抓取当前页订单」预览核对，点「一键推送到 x.erp」即可自动去重入库。
