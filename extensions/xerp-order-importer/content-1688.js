// x.erp 1688 商品页内容脚本：支持按需提取与浏览已监控商品页自动回推报价
(function () {
  function showToastBadge(text, kind = 'ok') {
    try {
      const id = '__xerp_1688_badge__';
      let el = document.getElementById(id);
      if (!el) {
        el = document.createElement('div');
        el.id = id;
        el.style.cssText = 'position:fixed;right:18px;bottom:18px;z-index:2147483647;padding:10px 14px;border-radius:10px;font:13px/1.4 -apple-system,BlinkMacSystemFont,"PingFang SC",sans-serif;color:#fff;box-shadow:0 8px 24px rgba(0,0,0,.22);transition:opacity .3s;max-width:340px';
        document.body.appendChild(el);
      }
      el.style.background = kind === 'warn' ? '#d97706' : kind === 'err' ? '#dc2626' : '#059669';
      el.style.opacity = '1';
      el.textContent = text;
      clearTimeout(el.__t);
      el.__t = setTimeout(() => { el.style.opacity = '0'; }, 5000);
    } catch {}
  }

  window.__XERP_EXTRACT_1688__ = function () {
    if (!window.__XERP_1688_PARSER__) return { ok: false, reason: '1688 解析模块未加载' };
    return window.__XERP_1688_PARSER__.extract1688Page(document, location);
  };

  // 浏览 1688 商品页时，若已配置服务器与 Token 且开启自动回推，自动更新已监控链接的报价（未监控链接静默忽略）
  function autoSyncOnVisit() {
    if (window.__XERP_1688_AUTOSYNC_DONE__) return;
    window.__XERP_1688_AUTOSYNC_DONE__ = true;
    if (typeof chrome === 'undefined' || !chrome.storage || !chrome.runtime) return;
    chrome.storage.local.get(['serverUrl', 'token', 'autoSync1688'], cfg => {
      if (!cfg.serverUrl || !cfg.token || cfg.autoSync1688 === false) return;
      const parsed = window.__XERP_EXTRACT_1688__();
      if (!parsed || !parsed.ok) return;
      chrome.runtime.sendMessage({
        type: 'SYNC_1688_PRICE',
        serverUrl: cfg.serverUrl,
        token: cfg.token,
        auto: true,
        payload: {
          url: parsed.url,
          price: parsed.price,
          moq: parsed.moq,
          itemTitle: parsed.itemTitle,
          supplierName: parsed.supplierName,
        }
      }, resp => {
        if (resp && resp.ok && resp.data && resp.data.action === 'updated') {
          const it = resp.data.item || {};
          const warn = it.alert === 'rise' ? '（涨价预警）' : it.alert === 'drop' ? '（降价预警）' : '';
          showToastBadge(`x.erp 已同步 1688 报价 ¥${parsed.price}${warn}`, it.alert && it.alert !== 'ok' ? 'warn' : 'ok');
        }
      });
    });
  }

  setTimeout(autoSyncOnVisit, 1800);
})();
