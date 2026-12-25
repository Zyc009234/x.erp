// x.erp BigSeller 订单解析器（通用启发式框架，同时兼容浏览器内容脚本与 Node 单元测试）
// 说明：尚未收到真实 BigSeller 订单页 HTML/DOM 样例，以下选择器为通用表格/卡片启发式解析，
// 若实时页面未命中，会明确返回 needsDomSample: true 并引导改用 x.erp 内置 BigSeller Excel/CSV 导入。
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.__XERP_BIGSELLER_PARSER__ = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  const BIGSELLER_HOST_RE = /(?:^|\.)bigseller\.com$/i;

  function isBigSellerHost(host) {
    return BIGSELLER_HOST_RE.test(String(host || '').trim());
  }

  function parseNumber(s, def = 0) {
    const cleaned = String(s ?? '').replace(/,/g, '').match(/-?\d+(?:\.\d+)?/);
    return cleaned ? Number(cleaned[0]) : def;
  }

  function normalizeDate(raw) {
    const s = String(raw || '').trim();
    const m = s.match(/(20\d{2})[-/.](\d{1,2})[-/.](\d{1,2})/);
    if (m) return `${m[1]}-${String(m[2]).padStart(2, '0')}-${String(m[3]).padStart(2, '0')}`;
    return new Date().toISOString().slice(0, 10);
  }

  function normalizeBigSellerRow(row = {}) {
    const externalOrderId = String(
      row.externalOrderId || row.orderSn || row.orderNo || row.platformOrderNo || row['订单号'] || row['平台订单号'] || row['包裹号'] || ''
    ).trim();
    if (!externalOrderId) return null;
    const sku = String(row.sku || row.merchantSku || row.itemSku || row['SKU'] || row['商家SKU'] || row['商品SKU'] || '').trim();
    const title = String(row.title || row.productName || row.itemName || row['商品名称'] || row['标题'] || 'BigSeller商品').trim().slice(0, 120);
    const qty = Math.max(1, parseNumber(row.qty ?? row.quantity ?? row['数量'], 1));
    const price = Math.max(0, parseNumber(row.price ?? row.unitPrice ?? row['单价'] ?? row['售价'] ?? row['订单金额'] ?? row.amount, 0));
    const buyerName = String(row.buyerName || row.buyer || row.recipient || row['买家'] || row['收件人'] || '').trim().slice(0, 60);
    const phone = String(row.phone || row.mobile || row['电话'] || row['手机号'] || '').trim().slice(0, 40);
    const address = String(row.address || row['收货地址'] || row['地址'] || '').trim().slice(0, 200);
    const currency = String(row.currency || row['币种'] || '').trim().toUpperCase();
    const status = String(row.status || row['状态'] || '').trim().slice(0, 30);
    const date = normalizeDate(row.date || row.orderTime || row['下单时间'] || row['日期']);
    return {
      externalOrderId,
      date,
      buyerName,
      phone,
      address,
      currency,
      status,
      items: [{ sku, title, qty, price }]
    };
  }

  function parseBigSellerCsv(csvText) {
    const lines = String(csvText || '').split(/\r?\n/).map(l => l.trim()).filter(Boolean);
    if (lines.length < 2) return { orders: [], headers: [] };
    const splitLine = line => {
      const out = [];
      let cur = '', inQ = false;
      for (let i = 0; i < line.length; i++) {
        const ch = line[i];
        if (ch === '"' && line[i + 1] === '"') { cur += '"'; i++; }
        else if (ch === '"') inQ = !inQ;
        else if ((ch === ',' || ch === '\t') && !inQ) { out.push(cur.trim()); cur = ''; }
        else cur += ch;
      }
      out.push(cur.trim());
      return out;
    };
    const headers = splitLine(lines[0]);
    const orders = [];
    const seen = new Set();
    for (let i = 1; i < lines.length; i++) {
      const cols = splitLine(lines[i]);
      const obj = {};
      headers.forEach((h, idx) => { obj[h] = cols[idx] ?? ''; });
      const ord = normalizeBigSellerRow(obj);
      if (ord && !seen.has(ord.externalOrderId)) {
        seen.add(ord.externalOrderId);
        orders.push(ord);
      }
    }
    return { orders, headers };
  }

  function parseBigSellerFromSnapshot({ host = '', blocks = [] } = {}) {
    if (host && !isBigSellerHost(host)) {
      return { platform: '', orders: [], needsDomSample: false, error: '当前页面不是 BigSeller 后台（*.bigseller.com）' };
    }
    const orders = [];
    const seen = new Set();
    for (const blk of (blocks || [])) {
      const txt = String(blk.text || '').replace(/\s+/g, ' ').trim();
      if (!txt) continue;
      const idMatch = blk.orderId
        || (txt.match(/(?:Order\s*(?:ID|No\.?|SN)|订单编号|订单号|包裹号|平台单号)[：:\s#]*([A-Za-z0-9_-]{8,36})/i) || [])[1]
        || (txt.match(/\b(\d{6}[A-Z0-9]{8,20})\b/) || [])[1];
      if (!idMatch || seen.has(idMatch)) continue;
      seen.add(idMatch);
      const skuMatch = blk.sku || (txt.match(/(?:Merchant\s*SKU|商家\s*SKU|SKU|货号)[：:\s]*([A-Za-z0-9._-]{2,40})/i) || [])[1] || '';
      const qtyMatch = blk.qty || (txt.match(/[×xX]\s*(\d+)/) || txt.match(/(?:Qty|Quantity|数量)[：:\s]*(\d+)/i) || [])[1] || '1';
      const priceMatch = blk.price || (txt.match(/(?:₱|PHP|USD|\$|¥|￥|RM|MYR|THB|฿|₫|VND|Rp|IDR)\s*(\d+(?:,\d{3})*(?:\.\d{1,4})?)/i) || [])[1] || '0';
      const curMatch = (txt.match(/\b(PHP|USD|CNY|MYR|THB|VND|IDR|SGD)\b/i) || [])[1] || (/₱/.test(txt) ? 'PHP' : /[¥￥]/.test(txt) ? 'CNY' : '');
      const dateMatch = (txt.match(/(20\d{2}[-/.]\d{1,2}[-/.]\d{1,2})/) || [])[1] || '';
      const ord = normalizeBigSellerRow({
        externalOrderId: idMatch,
        date: dateMatch,
        sku: skuMatch,
        title: blk.title || 'BigSeller 商品',
        qty: qtyMatch,
        price: priceMatch,
        currency: curMatch,
        buyerName: blk.buyerName || '',
        phone: blk.phone || '',
        address: blk.address || ''
      });
      if (ord) orders.push(ord);
    }
    if (!orders.length) {
      return {
        platform: 'bigseller',
        orders: [],
        needsDomSample: true,
        fallbackHint: '当前页面未命中 BigSeller 通用选择器（待提供真实页面 HTML 样例校准）。可先用 x.erp 内置「电商订单导入 → BigSeller Excel/CSV」或粘贴表格数据导入。',
        error: '未识别到 BigSeller 订单，已提供文件导入兜底方案'
      };
    }
    return { platform: 'bigseller', orders, needsDomSample: false, heuristic: true };
  }

  function extractBigSellerPage(doc, loc) {
    const d = doc || (typeof document !== 'undefined' ? document : null);
    const l = loc || (typeof location !== 'undefined' ? location : { hostname: '' });
    if (!d) return { platform: 'bigseller', orders: [], needsDomSample: true, error: '无页面 DOM 上下文' };
    const clean = el => (el ? String(el.textContent || '').replace(/\s+/g, ' ').trim() : '');
    const nodes = d.querySelectorAll('[data-order-id], [data-order-sn], .order-item, .order-card, [class*="order-row"], [class*="OrderItem"], tbody tr');
    const blocks = [];
    for (const el of nodes) {
      const text = clean(el);
      if (text.length < 8 || text.length > 4000) continue;
      const titleEl = el.querySelector('[class*="product-name"], [class*="goods-name"], [class*="item-title"], [class*="sku-name"], a[href*="product"]');
      blocks.push({
        orderId: el.getAttribute('data-order-id') || el.getAttribute('data-order-sn') || '',
        title: clean(titleEl).slice(0, 120),
        text
      });
    }
    return parseBigSellerFromSnapshot({ host: l.hostname || '', blocks });
  }

  return { isBigSellerHost, normalizeBigSellerRow, parseBigSellerCsv, parseBigSellerFromSnapshot, extractBigSellerPage };
});
