const $ = s => document.querySelector(s);
let scrapedPlatform = '';
let scrapedOrders = [];

chrome.storage.local.get(['serverUrl', 'token'], res => {
  if (res.serverUrl) $('#serverUrl').value = res.serverUrl;
  if (res.token) $('#token').value = res.token;
});

function setStatus(id, text, cls = '') {
  const el = $(id);
  el.textContent = text;
  el.className = 'status ' + cls;
}

$('#saveBtn').onclick = () => {
  const serverUrl = $('#serverUrl').value.trim().replace(/\/+$/, '');
  const token = $('#token').value.trim();
  chrome.storage.local.set({ serverUrl, token });
  setStatus('#connStatus', '正在测试连接…');
  chrome.runtime.sendMessage({ type: 'TEST_CONNECTION', serverUrl, token }, resp => {
    if (resp && resp.ok) setStatus('#connStatus', `连接成功：${resp.data.company}（${resp.data.user}，v${resp.data.version}）`, 'ok');
    else setStatus('#connStatus', resp?.error || '连接失败', 'err');
  });
};

$('#scrapeBtn').onclick = async () => {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab || !tab.id) return setStatus('#connStatus', '无法获取当前标签页', 'err');
  try {
    await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ['content.js'] });
    const [{ result }] = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: () => (window.__XERP_EXTRACT_ORDERS__ ? window.__XERP_EXTRACT_ORDERS__() : { error: '抓取脚本未就绪' })
    });
    if (!result || result.error) return setStatus('#connStatus', result?.error || '抓取失败', 'err');
    scrapedPlatform = result.platform;
    scrapedOrders = result.orders || [];
    if (!scrapedOrders.length) return setStatus('#connStatus', '当前页未识别到订单，请打开淘宝/拼多多「已卖出/订单列表」页面后重试', 'err');
    $('#previewCard').style.display = '';
    $('#previewTitle').textContent = `${scrapedPlatform === 'taobao' ? '淘宝' : '拼多多'}订单预览（${scrapedOrders.length} 单）`;
    const tb = $('#previewTbl tbody');
    tb.innerHTML = scrapedOrders.map((o, i) => {
      const it = o.items[0] || {};
      return `<tr><td><input type="checkbox" class="ordChk" data-i="${i}" checked></td><td>${o.externalOrderId}</td><td>${it.sku ? `[${it.sku}] ` : ''}${it.title || ''}</td><td>${it.qty || 1}</td><td>${it.price || 0}</td></tr>`;
    }).join('');
    $('#chkAll').checked = true;
    $('#chkAll').onchange = e => document.querySelectorAll('.ordChk').forEach(c => { c.checked = e.target.checked; });
    setStatus('#connStatus', `已识别 ${scrapedOrders.length} 笔订单，核对后点击「一键推送到 x.erp」`, 'ok');
  } catch (e) {
    setStatus('#connStatus', '抓取失败：' + e.message, 'err');
  }
};

$('#pushBtn').onclick = () => {
  const serverUrl = $('#serverUrl').value.trim().replace(/\/+$/, '');
  const token = $('#token').value.trim();
  const chosen = [...document.querySelectorAll('.ordChk:checked')].map(c => scrapedOrders[+c.dataset.i]).filter(Boolean);
  if (!chosen.length) return setStatus('#pushStatus', '请至少勾选一笔订单', 'err');
  $('#pushBtn').disabled = true;
  setStatus('#pushStatus', `正在推送 ${chosen.length} 笔订单…`);
  chrome.runtime.sendMessage({ type: 'PUSH_ORDERS', serverUrl, token, platform: scrapedPlatform, orders: chosen }, resp => {
    $('#pushBtn').disabled = false;
    if (resp && resp.ok) {
      const d = resp.data;
      setStatus('#pushStatus', `推送完成：新增 ${d.createdCount} 单，跳过重复 ${d.skippedCount} 单，失败 ${d.failedCount} 单`, d.failedCount ? 'err' : 'ok');
    } else {
      setStatus('#pushStatus', resp?.error || '推送失败', 'err');
    }
  });
};
