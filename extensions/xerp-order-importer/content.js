// x.erp 订单页面抓取脚本（首批支持：淘宝卖家中心 & 拼多多商家后台）
(function () {
  function detectPlatform(host) {
    if (/taobao\.com|tmall\.com/i.test(host)) return 'taobao';
    if (/pinduoduo\.com|yangkeduo\.com/i.test(host)) return 'pdd';
    if (/(?:^|\.)bigseller\.com$/i.test(host)) return 'bigseller';
    return '';
  }

  function cleanText(el) {
    return el ? String(el.textContent || '').replace(/\s+/g, ' ').trim() : '';
  }

  function parseNumber(s, def = 0) {
    const m = String(s || '').replace(/,/g, '').match(/-?\d+(?:\.\d+)?/);
    return m ? Number(m[0]) : def;
  }

  function extractTaobao() {
    const orders = [];
    const seen = new Set();
    const cards = document.querySelectorAll('[class*="order-item"], [data-order-id], .trade-order-main, table[class*="order"], tbody');
    for (const card of cards) {
      const txt = cleanText(card);
      const idMatch = card.getAttribute('data-order-id') || (txt.match(/(?:订单号|订单编号)[：:\s]*(\d{15,24})/) || [])[1];
      if (!idMatch || seen.has(idMatch)) continue;
      seen.add(idMatch);
      const skuMatch = (txt.match(/(?:商家编码|SKU|货号)[：:\s]*([A-Za-z0-9._-]{2,40})/i) || [])[1] || '';
      const qtyMatch = (txt.match(/[×xX]\s*(\d+)/) || txt.match(/数量[：:\s]*(\d+)/) || [])[1] || '1';
      const priceMatch = (txt.match(/[¥￥]\s*(\d+(?:\.\d+)?)/) || [])[1] || '0';
      const titleEl = card.querySelector('a[href*="item.taobao"], a[href*="detail.tmall"], [class*="title"], [class*="item-name"]');
      const title = cleanText(titleEl) || '淘宝商品';
      const buyerMatch = (txt.match(/(?:买家|收货人)[：:\s]*([^\s，,]{2,20})/) || [])[1] || '';
      const phoneMatch = (txt.match(/(1[3-9]\d{9})/) || [])[1] || '';
      orders.push({
        externalOrderId: idMatch,
        date: new Date().toISOString().slice(0, 10),
        buyerName: buyerMatch,
        phone: phoneMatch,
        address: '',
        items: [{ sku: skuMatch, title: title.slice(0, 100), qty: parseNumber(qtyMatch, 1), price: parseNumber(priceMatch, 0) }]
      });
    }
    return orders;
  }

  function extractPdd() {
    const orders = [];
    const seen = new Set();
    const cards = document.querySelectorAll('[class*="order-card"], [class*="OrderItem"], [data-testid*="order"], tr, tbody');
    for (const card of cards) {
      const txt = cleanText(card);
      const idMatch = (txt.match(/(\d{6}-\d{12,18})/) || txt.match(/(?:订单编号|订单号)[：:\s]*([A-Za-z0-9-]{12,30})/) || [])[1];
      if (!idMatch || seen.has(idMatch)) continue;
      seen.add(idMatch);
      const skuMatch = (txt.match(/(?:商家编码|SKU编码|SKU)[：:\s]*([A-Za-z0-9._-]{2,40})/i) || [])[1] || '';
      const qtyMatch = (txt.match(/[×xX]\s*(\d+)/) || txt.match(/(\d+)\s*件/) || [])[1] || '1';
      const priceMatch = (txt.match(/[¥￥]\s*(\d+(?:\.\d+)?)/) || [])[1] || '0';
      const titleEl = card.querySelector('[class*="goods-name"], [class*="goodsName"], [class*="title"]');
      const title = cleanText(titleEl) || '拼多多商品';
      const phoneMatch = (txt.match(/(1[3-9]\d{9})/) || [])[1] || '';
      orders.push({
        externalOrderId: idMatch,
        date: new Date().toISOString().slice(0, 10),
        buyerName: '',
        phone: phoneMatch,
        address: '',
        items: [{ sku: skuMatch, title: title.slice(0, 100), qty: parseNumber(qtyMatch, 1), price: parseNumber(priceMatch, 0) }]
      });
    }
    return orders;
  }

  window.__XERP_EXTRACT_ORDERS__ = function () {
    const platform = detectPlatform(location.hostname);
    if (!platform) return { platform: '', orders: [], error: '当前页面不是淘宝卖家中心、拼多多商家后台或 BigSeller 后台' };
    if (platform === 'bigseller') {
      if (window.__XERP_BIGSELLER_PARSER__) return window.__XERP_BIGSELLER_PARSER__.extractBigSellerPage(document, location);
      return { platform: 'bigseller', orders: [], needsDomSample: true, error: 'BigSeller 解析模块未加载，请刷新重试或改用文件导入' };
    }
    const orders = platform === 'taobao' ? extractTaobao() : extractPdd();
    return { platform, orders };
  };
})();
