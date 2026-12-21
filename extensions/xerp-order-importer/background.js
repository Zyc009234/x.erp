// x.erp MV3 Service Worker — 订单推送 & 1688 价格监控采价同步（均通过 X-Plugin-Token 与本地/NAS x.erp 通信）
const sleep = ms => new Promise(r => setTimeout(r, ms));

async function erpFetch(serverUrl, token, path, { method = 'GET', body } = {}) {
  const headers = { 'X-Plugin-Token': token };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const res = await fetch(`${serverUrl}${path}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data.error || `请求失败（HTTP ${res.status}）`);
    err.status = res.status;
    err.data = data;
    throw err;
  }
  return data;
}

function waitTabComplete(tabId, timeoutMs = 18000) {
  return new Promise(resolve => {
    let done = false;
    const finish = ok => {
      if (done) return;
      done = true;
      try { chrome.tabs.onUpdated.removeListener(onUpd); } catch {}
      clearTimeout(timer);
      resolve(ok);
    };
    const onUpd = (id, info) => { if (id === tabId && info.status === 'complete') finish(true); };
    chrome.tabs.onUpdated.addListener(onUpd);
    const timer = setTimeout(() => finish(false), timeoutMs);
  });
}

async function batchRefresh1688(serverUrl, token) {
  const listRes = await erpFetch(serverUrl, token, '/api/plugin/price-monitors');
  const monitors = (listRes.items || []).filter(m => m.url && /1688\.com\/offer\/\d+\.html/i.test(m.url));
  if (!monitors.length) {
    return { total: 0, updated: 0, failed: 0, paused: false, reason: '暂无带 1688 商品链接的监控项' };
  }
  let updated = 0, failed = 0;
  const details = [];
  for (let idx = 0; idx < monitors.length; idx++) {
    const m = monitors[idx];
    let tab = null;
    try {
      tab = await chrome.tabs.create({ url: m.url, active: false });
      await waitTabComplete(tab.id, 18000);
      await sleep(1600);
      await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ['1688-parser.js', 'content-1688.js'] });
      const [{ result }] = await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        func: () => (window.__XERP_EXTRACT_1688__ ? window.__XERP_EXTRACT_1688__() : { ok: false, reason: '解析脚本未就绪' }),
      });
      if (result && (result.blocked === 'LOGIN_REQUIRED' || result.blocked === 'CAPTCHA_REQUIRED')) {
        // 遇到登录或安全验证时立即切到该标签页并暂停批量刷新，由用户本人手动处理，绝不绕过验证
        try { await chrome.tabs.update(tab.id, { active: true }); } catch {}
        return {
          total: monitors.length, updated, failed, paused: true,
          blocked: result.blocked,
          reason: result.reason || '1688 需要登录或安全验证，已暂停刷新',
          remaining: monitors.length - idx,
          details,
        };
      }
      if (!result || !result.ok) {
        failed++;
        details.push({ id: m.id, productName: m.productName, ok: false, error: result?.reason || '未识别到价格' });
      } else {
        await erpFetch(serverUrl, token, '/api/plugin/price-monitors/sync', {
          method: 'POST',
          body: { id: m.id, url: result.url, price: result.price, moq: result.moq, itemTitle: result.itemTitle, supplierName: result.supplierName },
        });
        updated++;
        details.push({ id: m.id, productName: m.productName, ok: true, price: result.price });
      }
      try { await chrome.tabs.remove(tab.id); } catch {}
    } catch (e) {
      failed++;
      details.push({ id: m.id, productName: m.productName, ok: false, error: e.message || String(e) });
      if (tab && tab.id) { try { await chrome.tabs.remove(tab.id); } catch {} }
    }
    if (idx < monitors.length - 1) await sleep(2200);
  }
  return { total: monitors.length, updated, failed, paused: false, details };
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (!msg || !msg.type) return;
  const run = async () => {
    const serverUrl = String(msg.serverUrl || '').trim().replace(/\/+$/, '');
    const token = String(msg.token || '').trim();
    if (!serverUrl || !/^https?:\/\//i.test(serverUrl)) throw new Error('请填写有效的 x.erp 服务器地址（以 http:// 或 https:// 开头）');
    if (!token) throw new Error('请填写在 x.erp 系统设置中生成的浏览器插件令牌');

    if (msg.type === 'TEST_CONNECTION') {
      return erpFetch(serverUrl, token, '/api/ecommerce/plugin-ping');
    }
    if (msg.type === 'PUSH_ORDERS') {
      return erpFetch(serverUrl, token, '/api/ecommerce/plugin-import', {
        method: 'POST',
        body: { platform: msg.platform, orders: msg.orders },
      });
    }
    if (msg.type === 'GET_1688_MONITORS') {
      return erpFetch(serverUrl, token, '/api/plugin/price-monitors');
    }
    if (msg.type === 'SEARCH_PRODUCTS') {
      return erpFetch(serverUrl, token, '/api/plugin/products?q=' + encodeURIComponent(String(msg.q || '')));
    }
    if (msg.type === 'SYNC_1688_PRICE') {
      try {
        return await erpFetch(serverUrl, token, '/api/plugin/price-monitors/sync', {
          method: 'POST',
          body: msg.payload || {},
        });
      } catch (e) {
        if (msg.auto && e.status === 404 && e.data?.code === 'MONITOR_NOT_FOUND') {
          return { ok: true, action: 'ignored', reason: 'not_monitored' };
        }
        throw e;
      }
    }
    if (msg.type === 'BATCH_REFRESH_1688') {
      return batchRefresh1688(serverUrl, token);
    }
    throw new Error('未知操作类型');
  };

  run()
    .then(data => sendResponse({ ok: true, data }))
    .catch(err => sendResponse({ ok: false, error: err.message || String(err), status: err.status || 0, data: err.data || null }));
  return true;
});
