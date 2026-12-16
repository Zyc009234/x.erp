// x.erp MV3 Service Worker — 所有与本地/局域网/NAS x.erp 的通信均在此转发，避免 HTTPS 电商页面触发 Mixed Content 拦截
chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (!msg || !msg.type) return;
  const run = async () => {
    const serverUrl = String(msg.serverUrl || '').trim().replace(/\/+$/, '');
    const token = String(msg.token || '').trim();
    if (!serverUrl || !/^https?:\/\//i.test(serverUrl)) throw new Error('请填写有效的 x.erp 服务器地址（以 http:// 或 https:// 开头）');
    if (!token) throw new Error('请填写在 x.erp 系统设置中生成的浏览器插件令牌');

    if (msg.type === 'TEST_CONNECTION') {
      const res = await fetch(`${serverUrl}/api/ecommerce/plugin-ping`, {
        method: 'GET',
        headers: { 'X-Plugin-Token': token }
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || `连接失败（HTTP ${res.status}）`);
      return data;
    }

    if (msg.type === 'PUSH_ORDERS') {
      const res = await fetch(`${serverUrl}/api/ecommerce/plugin-import`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Plugin-Token': token },
        body: JSON.stringify({ platform: msg.platform, orders: msg.orders })
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || `推送失败（HTTP ${res.status}）`);
      return data;
    }
    throw new Error('未知操作类型');
  };

  run().then(data => sendResponse({ ok: true, data })).catch(err => sendResponse({ ok: false, error: err.message || String(err) }));
  return true;
});
