// x.erp 1688 商品页解析器（同时兼容浏览器内容脚本与 Node 单元测试）
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.__XERP_1688_PARSER__ = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  function extract1688OfferId(url) {
    const m = String(url || '').match(/(?:detail|m)\.1688\.com\/offer\/(\d+)\.html/i);
    return m ? m[1] : '';
  }

  function canonical1688Url(url) {
    const id = extract1688OfferId(url);
    return id ? `https://detail.1688.com/offer/${id}.html` : String(url || '').trim();
  }

  function detect1688Blocked({ url = '', title = '', text = '' } = {}) {
    const u = String(url || '');
    const t = String(title || '');
    const body = String(text || '').slice(0, 3000);
    if (/login\.(1688|taobao)\.com|passport\.1688\.com/i.test(u) || /登录.*1688|请登录|密码登录/i.test(t)) {
      return { blocked: 'LOGIN_REQUIRED', reason: '请先在浏览器中登录 1688 账号后再刷新报价' };
    }
    if (/sec\.1688\.com|punish|_____tmd_____|baxia/i.test(u) || /安全验证|滑块验证|请按住滑块|拖动滑块|人机验证|访问受限/i.test(t + ' ' + body)) {
      return { blocked: 'CAPTCHA_REQUIRED', reason: '1688 触发安全验证，请在浏览器页面手动完成验证后重试（插件不会自动绕过验证）' };
    }
    return null;
  }

  function parsePricesFromText(raw) {
    const prices = [];
    const s = String(raw || '').replace(/,/g, '');
    const re = /[¥￥]\s*(\d+(?:\.\d{1,4})?)/g;
    let m;
    while ((m = re.exec(s)) !== null) {
      const n = Number(m[1]);
      if (Number.isFinite(n) && n > 0 && n < 1e7) prices.push(n);
    }
    return prices;
  }

  function parseMoqFromText(raw) {
    const s = String(raw || '');
    const m = s.match(/(\d+)\s*(?:件|个|套|盒|箱|米|千克|kg|只|条|支|把|张|卷|双|副|台|批)?\s*起批/i)
      || s.match(/起订量[：:\s]*(\d+)/i);
    return m ? Math.max(1, parseInt(m[1], 10) || 1) : 1;
  }

  function parse1688FromSnapshot({ url = '', title = '', text = '', priceTexts = [], supplierText = '', titleText = '', moqText = '' } = {}) {
    const block = detect1688Blocked({ url, title, text });
    if (block) return { ok: false, ...block, url: canonical1688Url(url) };

    const offerId = extract1688OfferId(url);
    if (!offerId) {
      return { ok: false, blocked: 'NOT_1688_OFFER', reason: '当前页面不是 1688 商品详情页（detail.1688.com/offer/...）' };
    }

    if (/请登录后查看价格|登录后查看批发价|登录查看价格/.test(String(text || ''))) {
      return { ok: false, blocked: 'LOGIN_REQUIRED', reason: '页面提示需登录 1688 后才能查看真实批发价，请先登录后重试', offerId, url: canonical1688Url(url) };
    }
    const candidates = [];
    for (const pt of (priceTexts || [])) {
      const s = String(pt || '').trim();
      if (!s || /运费|快递|物流|包邮|推荐|猜你喜欢|同款/.test(s)) continue;
      const parsed = parsePricesFromText(s);
      if (parsed.length) candidates.push(...parsed);
      else {
        const plain = s.replace(/,/g, '').match(/^\s*(\d+(?:\.\d{1,4})?)\s*$/);
        if (plain) {
          const n = Number(plain[1]);
          if (Number.isFinite(n) && n > 0 && n < 1e7) candidates.push(n);
        }
      }
    }
    // H09: 不再扫描整页正文避免误采运费/推荐商品价；多阶梯价优先取首档起批价而非全局最低价
    const price = candidates.length ? candidates[0] : 0;

    const cleanTitle = String(titleText || title || '')
      .replace(/\s*[-–_|]\s*阿里巴巴.*$/i, '')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 160);

    const supplierName = String(supplierText || '')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 80);

    const moq = parseMoqFromText((moqText || '') + ' ' + String(text || '').slice(0, 2000));

    if (!(price > 0)) {
      return { ok: false, blocked: 'PRICE_NOT_FOUND', reason: '未在当前 1688 页面识别到有效单价，请确认页面已加载完成', offerId, url: canonical1688Url(url), itemTitle: cleanTitle, supplierName, moq };
    }
    return {
      ok: true,
      offerId,
      url: canonical1688Url(url),
      itemTitle: cleanTitle || '1688 商品',
      supplierName: supplierName || '1688供应商',
      price,
      moq,
    };
  }

  function extract1688Page(doc, loc) {
    const d = doc || (typeof document !== 'undefined' ? document : null);
    const l = loc || (typeof location !== 'undefined' ? location : { href: '' });
    if (!d) return { ok: false, reason: '无页面 DOM 上下文' };
    const clean = el => (el ? String(el.textContent || '').replace(/\s+/g, ' ').trim() : '');
    const priceSelectors = [
      '.price-text', '.price-now', '.price-original-sku', '[class*="price-info"] [class*="value"]',
      '[class*="priceText"]', '[class*="price-num"]', '.step-price-item', '.mod-detail-price',
      '[data-spm-anchor-id*="price"]'
    ];
    const priceTexts = [];
    for (const sel of priceSelectors) {
      try { d.querySelectorAll(sel).forEach(el => { const t = clean(el); if (t && t.length <= 80) priceTexts.push(t); }); } catch {}
    }
    const titleEl = d.querySelector('h1, .title-text, [class*="title-first-column"], [class*="offer-title"]');
    const supEl = d.querySelector('.company-name, .shop-name, [class*="companyName"], [class*="shop-title"], [class*="seller-name"], a[href*=".1688.com/page/creditdetail"]');
    const moqEl = d.querySelector('[class*="begin-amount"], [class*="moq"], [class*="amount-item"], .mod-detail-price');
    return parse1688FromSnapshot({
      url: l.href || '',
      title: d.title || '',
      text: clean(d.body),
      priceTexts,
      titleText: clean(titleEl),
      supplierText: clean(supEl),
      moqText: clean(moqEl),
    });
  }

  return { extract1688OfferId, canonical1688Url, detect1688Blocked, parsePricesFromText, parseMoqFromText, parse1688FromSnapshot, extract1688Page };
});
