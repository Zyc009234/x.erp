// x.erp BigSeller 订单解析器（通用启发式框架，同时兼容浏览器内容脚本与 Node 单元测试）
// 说明：尚未收到真实 BigSeller 订单页 HTML/DOM 样例，以下选择器为通用表格/卡片启发式解析，
// 若实时页面未命中，会明确返回 needsDomSample: true 并引导改用 x.erp 内置 BigSeller Excel/CSV/TSV 导入。
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.__XERP_BIGSELLER_PARSER__ = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  const BIGSELLER_HOST_RE = /(?:^|\.)bigseller\.com$/i;
  const CANCELLED_RE = /(?:cancel|取消|关闭|closed|unpaid|待付款|refund|退款|void|作废)/i;

  function isBigSellerHost(host) {
    return BIGSELLER_HOST_RE.test(String(host || '').trim());
  }

  function parseStrictNumber(s) {
    if (s === null || s === undefined) return NaN;
    const raw = String(s).replace(/,/g, '').replace(/[₱$¥￥€£฿₫]/g, '').replace(/\b(PHP|USD|CNY|RMB|MYR|THB|VND|IDR|SGD|RM|Rp)\b/gi, '').trim();
    if (!raw) return NaN;
    const m = raw.match(/^-?\d+(?:\.\d+)?$/);
    if (m) return Number(m[0]);
    const embedded = raw.match(/-?\d+(?:\.\d+)?/);
    return embedded ? Number(embedded[0]) : NaN;
  }

  function normalizeDate(raw) {
    const s = String(raw || '').trim();
    if (!s) return '';
    const m = s.match(/(20\d{2})[-/.](\d{1,2})[-/.](\d{1,2})/);
    if (!m) return '';
    const y = +m[1], mo = +m[2], d = +m[3];
    const dt = new Date(Date.UTC(y, mo - 1, d));
    if (dt.getUTCFullYear() !== y || dt.getUTCMonth() + 1 !== mo || dt.getUTCDate() !== d) return '';
    return `${m[1]}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
  }

  function isCancelledStatus(status) {
    return CANCELLED_RE.test(String(status || ''));
  }

  function normalizeBigSellerRow(row = {}) {
    const externalOrderId = String(
      row.externalOrderId || row.orderSn || row.orderNo || row.platformOrderNo || row['订单号'] || row['平台订单号'] || row['包裹号'] || ''
    ).trim();
    if (!externalOrderId) return { order: null, error: '缺少订单号' };
    const sku = String(row.sku || row.merchantSku || row.itemSku || row['SKU'] || row['商家SKU'] || row['商品SKU'] || '').trim();
    const title = String(row.title || row.productName || row.itemName || row['商品名称'] || row['标题'] || '').trim().slice(0, 120);
    const errors = [];
    if (!sku && !title) errors.push('缺少商品 SKU 或名称');

    const rawQty = row.qty ?? row.quantity ?? row['数量'];
    const qty = parseStrictNumber(rawQty);
    if (!Number.isFinite(qty) || qty <= 0) errors.push(`数量无效（${String(rawQty ?? '空')}）`);

    const rawUnitPrice = row.unitPrice ?? row['单价'] ?? row['商品单价'] ?? row['售价'] ?? row.price;
    const rawLineAmount = row.lineAmount ?? row['行金额'] ?? row['小计'];
    const rawOrderTotal = row.orderTotal ?? row['订单金额'] ?? row['订单总额'] ?? row['实付金额'] ?? row.amount;
    let price = NaN;
    let priceNeedsReview = false;
    if (rawUnitPrice !== undefined && String(rawUnitPrice).trim() !== '') {
      price = parseStrictNumber(rawUnitPrice);
    } else if (rawLineAmount !== undefined && String(rawLineAmount).trim() !== '' && Number.isFinite(qty) && qty > 0) {
      const la = parseStrictNumber(rawLineAmount);
      if (Number.isFinite(la) && la >= 0) price = Math.round((la / qty) * 10000) / 10000;
    } else if (rawOrderTotal !== undefined && String(rawOrderTotal).trim() !== '') {
      const ot = parseStrictNumber(rawOrderTotal);
      if (Number.isFinite(ot) && ot >= 0) {
        if (Number.isFinite(qty) && qty === 1) price = ot;
        else { price = Math.round((ot / (qty > 0 ? qty : 1)) * 10000) / 10000; priceNeedsReview = true; }
      }
    }
    if (!Number.isFinite(price) || price < 0) errors.push(`单价无效（${String(rawUnitPrice ?? rawOrderTotal ?? '空')}）`);

    const rawDate = row.date || row.orderTime || row['下单时间'] || row['日期'];
    const date = rawDate ? normalizeDate(rawDate) : '';
    if (rawDate && !date) errors.push(`日期无效（${String(rawDate)}）`);

    const buyerName = String(row.buyerName || row.buyer || row.recipient || row['买家'] || row['收件人'] || '').trim().slice(0, 60);
    const phone = String(row.phone || row.mobile || row['电话'] || row['手机号'] || '').trim().slice(0, 40);
    const address = String(row.address || row['收货地址'] || row['地址'] || '').trim().slice(0, 200);
    const currency = String(row.currency || row['币种'] || '').trim().toUpperCase();
    const status = String(row.status || row['状态'] || '').trim().slice(0, 30);
    const cancelled = isCancelledStatus(status);
    const item = { sku, title: title || sku || '未知商品', qty: Number.isFinite(qty) ? qty : 0, price: Number.isFinite(price) ? price : 0, ...(priceNeedsReview ? { priceNeedsReview: true } : {}) };
    return {
      order: {
        externalOrderId,
        date: date || new Date().toISOString().slice(0, 10),
        buyerName,
        phone,
        address,
        currency,
        status,
        cancelled,
        items: [item],
        ...(errors.length ? { errors } : {}),
        ...(priceNeedsReview ? { priceNeedsReview: true } : {}),
      },
      error: errors.length ? errors.join('；') : '',
    };
  }

  function detectDelimiter(headerLine) {
    const tabs = (headerLine.match(/\t/g) || []).length;
    const commas = (headerLine.match(/,/g) || []).length;
    return tabs > 0 && tabs >= commas ? '\t' : (tabs > 0 ? '\t' : ',');
  }

  function splitDelimitedLine(line, delim) {
    const out = [];
    let cur = '', inQ = false;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (ch === '"' && line[i + 1] === '"') { cur += '"'; i++; }
      else if (ch === '"') inQ = !inQ;
      else if (ch === delim && !inQ) { out.push(cur.trim()); cur = ''; }
      else cur += ch;
    }
    out.push(cur.trim());
    return out;
  }

  function parseBigSellerCsv(csvText) {
    const rawLines = String(csvText || '').split(/\r?\n/).filter(l => l.trim().length > 0);
    if (rawLines.length < 2) return { orders: [], errors: [], headers: [] };
    const delim = detectDelimiter(rawLines[0]);
    const headers = splitDelimitedLine(rawLines[0], delim);
    const byOrder = new Map();
    const errors = [];
    for (let i = 1; i < rawLines.length; i++) {
      const cols = splitDelimitedLine(rawLines[i], delim);
      if (cols.length !== headers.length && Math.abs(cols.length - headers.length) > 0) {
        errors.push(`第 ${i + 1} 行列数（${cols.length}）与表头（${headers.length}）不一致`);
        continue;
      }
      const obj = {};
      headers.forEach((h, idx) => { obj[h] = cols[idx] ?? ''; });
      const { order, error } = normalizeBigSellerRow(obj);
      if (!order) { errors.push(`第 ${i + 1} 行：${error || '无法解析'}`); continue; }
      if (error) errors.push(`第 ${i + 1} 行（${order.externalOrderId}）：${error}`);
      if (!byOrder.has(order.externalOrderId)) {
        byOrder.set(order.externalOrderId, order);
      } else {
        const existing = byOrder.get(order.externalOrderId);
        existing.items.push(...order.items);
        if (order.errors?.length) existing.errors = [...(existing.errors || []), ...order.errors];
        if (order.priceNeedsReview) existing.priceNeedsReview = true;
        if (!existing.buyerName && order.buyerName) existing.buyerName = order.buyerName;
        if (!existing.phone && order.phone) existing.phone = order.phone;
        if (!existing.address && order.address) existing.address = order.address;
        if (!existing.currency && order.currency) existing.currency = order.currency;
        if (!existing.status && order.status) existing.status = order.status;
        if (order.cancelled) existing.cancelled = true;
      }
    }
    return { orders: [...byOrder.values()], errors, headers, delimiter: delim === '\t' ? 'tsv' : 'csv' };
  }

  function extractQtyFromText(txt) {
    const labeled = txt.match(/(?:Qty|Quantity|数量)[：:\s]*(\d+)/i);
    if (labeled) return labeled[1];
    // Strict multiplier boundary: avoid matching letters inside SKUs like AX123
    const multMatches = [...txt.matchAll(/(?:^|[\s（(，,;；])[×x]\s*(\d+)(?=$|[\s）)，,;；件个])/g)];
    if (multMatches.length === 1) return multMatches[0][1];
    if (multMatches.length > 1) return ''; // ambiguous
    const afterStar = [...txt.matchAll(/\s[×xX]\s*(\d+)\b/g)];
    if (afterStar.length === 1) return afterStar[0][1];
    return '';
  }

  function parseBigSellerFromSnapshot({ host = '', blocks = [] } = {}) {
    if (host && !isBigSellerHost(host)) {
      return { platform: '', orders: [], needsDomSample: false, error: '当前页面不是 BigSeller 后台（*.bigseller.com）' };
    }
    const byOrder = new Map();
    const errors = [];
    for (const blk of (blocks || [])) {
      const txt = String(blk.text || '').replace(/\s+/g, ' ').trim();
      if (!txt) continue;
      const idMatch = blk.orderId
        || (txt.match(/(?:Order\s*(?:ID|No\.?|SN)|订单编号|订单号|包裹号|平台单号)[：:\s#]*([A-Za-z0-9_-]{8,36})/i) || [])[1]
        || (txt.match(/\b(\d{6}[A-Z0-9]{8,20})\b/) || [])[1];
      if (!idMatch) continue;
      const skuMatch = blk.sku || (txt.match(/(?:Merchant\s*SKU|商家\s*SKU|SKU|货号)[：:\s]*([A-Za-z0-9._-]{2,40})/i) || [])[1] || '';
      const qtyMatch = blk.qty !== undefined ? String(blk.qty) : extractQtyFromText(txt);
      const priceMatch = blk.price !== undefined ? String(blk.price) : ((txt.match(/(?:₱|PHP|USD|\$|¥|￥|RM|MYR|THB|฿|₫|VND|Rp|IDR)\s*(\d+(?:,\d{3})*(?:\.\d{1,4})?)/i) || [])[1] || '');
      const curMatch = blk.currency || (txt.match(/\b(PHP|USD|CNY|MYR|THB|VND|IDR|SGD)\b/i) || [])[1] || (/₱/.test(txt) ? 'PHP' : /[¥￥]/.test(txt) ? 'CNY' : '');
      const dateMatch = blk.date || (txt.match(/(20\d{2}[-/.]\d{1,2}[-/.]\d{1,2})/) || [])[1] || '';
      const statusMatch = blk.status || (txt.match(/(已取消|Cancelled|Canceled|待付款|Unpaid|已退款|Refunded|待发货|To Ship|已完成|Completed)/i) || [])[1] || '';
      // If block has only order ID with no SKU/title/qty/price, mark insufficient DOM sample
      if (!skuMatch && !blk.title && !qtyMatch && !priceMatch) continue;
      const { order, error } = normalizeBigSellerRow({
        externalOrderId: idMatch,
        date: dateMatch,
        sku: skuMatch,
        title: blk.title || '',
        qty: qtyMatch,
        unitPrice: blk.unitPrice !== undefined ? blk.unitPrice : undefined,
        orderTotal: blk.unitPrice === undefined ? priceMatch : undefined,
        currency: curMatch,
        status: statusMatch,
        buyerName: blk.buyerName || '',
        phone: blk.phone || '',
        address: blk.address || ''
      });
      if (!order) continue;
      if (error) errors.push(`${order.externalOrderId}：${error}`);
      if (!byOrder.has(order.externalOrderId)) byOrder.set(order.externalOrderId, order);
      else byOrder.get(order.externalOrderId).items.push(...order.items);
    }
    const orders = [...byOrder.values()];
    if (!orders.length) {
      return {
        platform: 'bigseller',
        orders: [],
        errors,
        needsDomSample: true,
        fallbackHint: '当前页面未命中 BigSeller 通用选择器或字段不足（待提供真实页面 HTML 样例校准）。可先用 x.erp 内置「电商订单导入 → BigSeller Excel/CSV」或粘贴表格数据导入。',
        error: '未识别到有效 BigSeller 订单，已提供文件导入兜底方案'
      };
    }
    return { platform: 'bigseller', orders, errors, needsDomSample: false, heuristic: true };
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
