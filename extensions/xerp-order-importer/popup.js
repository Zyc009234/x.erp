const $ = s => document.querySelector(s);
let scrapedPlatform = '';
let scrapedOrders = [];
let pending1688 = null;

function cfgNow() {
  return {
    serverUrl: $('#serverUrl').value.trim().replace(/\/+$/, ''),
    token: $('#token').value.trim(),
  };
}

function setStatus(id, text, cls = '') {
  const el = $(id);
  el.textContent = text;
  el.className = 'status ' + cls;
}

function refreshMonitorCount() {
  const { serverUrl, token } = cfgNow();
  if (!serverUrl || !token) return;
  chrome.runtime.sendMessage({ type: 'GET_1688_MONITORS', serverUrl, token }, resp => {
    if (resp && resp.ok) {
      const items = resp.data?.items || [];
      const withUrl = items.filter(m => m.url && /1688\.com\/offer\/\d+\.html/i.test(m.url)).length;
      $('#pmCount').textContent = `已监控 ${items.length} 条（可刷新 ${withUrl} 条）`;
    }
  });
}

chrome.storage.local.get(['serverUrl', 'token', 'autoSync1688'], res => {
  if (res.serverUrl) $('#serverUrl').value = res.serverUrl;
  if (res.token) $('#token').value = res.token;
  $('#autoSync1688').checked = res.autoSync1688 !== false;
  refreshMonitorCount();
});

$('#autoSync1688').onchange = e => {
  chrome.storage.local.set({ autoSync1688: !!e.target.checked });
};

$('#saveBtn').onclick = () => {
  const { serverUrl, token } = cfgNow();
  chrome.storage.local.set({ serverUrl, token, autoSync1688: $('#autoSync1688').checked });
  setStatus('#connStatus', '正在测试连接…');
  chrome.runtime.sendMessage({ type: 'TEST_CONNECTION', serverUrl, token }, resp => {
    if (resp && resp.ok) {
      setStatus('#connStatus', `连接成功：${resp.data.company}（${resp.data.user}，v${resp.data.version}）`, 'ok');
      refreshMonitorCount();
    } else {
      setStatus('#connStatus', resp?.error || '连接失败', 'err');
    }
  });
};

function clearScrapedPreview() {
  scrapedPlatform = '';
  scrapedOrders = [];
  const tb = $('#previewTbl tbody');
  if (tb) tb.innerHTML = '';
  if ($('#previewCard')) $('#previewCard').style.display = 'none';
  if ($('#pushBtn')) $('#pushBtn').disabled = true;
}

function renderScrapedPreview(titlePrefix) {
  $('#previewCard').style.display = '';
  $('#previewTitle').textContent = `${titlePrefix}（${scrapedOrders.length} 单）`;
  const tb = $('#previewTbl tbody');
  tb.innerHTML = scrapedOrders.map((o, i) => {
    const canAuto = !o.cancelled && !(o.errors && o.errors.length) && !o.priceNeedsReview;
    const summary = o.items.map(it => `${it.sku ? `[${it.sku}] ` : ''}${it.title || ''} ×${it.qty}`).join('；');
    const totalQty = o.items.reduce((s, it) => s + (+it.qty || 0), 0);
    const totalAmt = o.items.reduce((s, it) => s + (+it.qty || 0) * (+it.price || 0), 0).toFixed(2);
    const tag = o.cancelled ? ' [已取消/不可导]' : (o.errors?.length ? ` [异常:${o.errors.join(',')}]` : (o.priceNeedsReview ? ' [待核对单价]' : ''));
    return `<tr><td><input type="checkbox" class="ordChk" data-i="${i}" ${canAuto ? 'checked' : 'disabled'}></td><td>${o.externalOrderId}${o.status ? ` (${o.status})` : ''}${o.currency ? ` ${o.currency}` : ''}${tag}</td><td>${summary}</td><td>${totalQty}</td><td>${totalAmt}</td></tr>`;
  }).join('');
  $('#pushBtn').disabled = !document.querySelector('.ordChk:checked');
  $('#chkAll').checked = !![...document.querySelectorAll('.ordChk:not(:disabled)')].length;
  $('#chkAll').onchange = e => {
    document.querySelectorAll('.ordChk:not(:disabled)').forEach(c => { c.checked = e.target.checked; });
    $('#pushBtn').disabled = !document.querySelector('.ordChk:checked');
  };
  document.querySelectorAll('.ordChk').forEach(c => {
    c.onchange = () => { $('#pushBtn').disabled = !document.querySelector('.ordChk:checked'); };
  });
}

$('#scrapeBtn').onclick = async () => {
  clearScrapedPreview();
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab || !tab.id) return setStatus('#connStatus', '无法获取当前标签页', 'err');
  try {
    await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ['bigseller-parser.js', 'content.js'] });
    const [{ result }] = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: () => (window.__XERP_EXTRACT_ORDERS__ ? window.__XERP_EXTRACT_ORDERS__() : { error: '抓取脚本未就绪' })
    });
    if (!result || result.error) return setStatus('#connStatus', result?.fallbackHint || result?.error || '抓取失败', result?.needsDomSample ? 'warn' : 'err');
    scrapedPlatform = result.platform;
    scrapedOrders = result.orders || [];
    if (!scrapedOrders.length) return setStatus('#connStatus', '当前页未识别到订单，请打开淘宝/拼多多/BigSeller 订单列表页后重试', 'err');
    const pLabel = scrapedPlatform === 'taobao' ? '淘宝' : scrapedPlatform === 'bigseller' ? 'BigSeller' : '拼多多';
    renderScrapedPreview(`${pLabel}订单预览`);
    setStatus('#connStatus', `已识别 ${scrapedOrders.length} 笔订单，核对后点击「一键推送到 x.erp」`, 'ok');
  } catch (e) {
    setStatus('#connStatus', '抓取失败：' + e.message, 'err');
  }
};

if ($('#bsParseBtn')) $('#bsParseBtn').onclick = () => {
  clearScrapedPreview();
  const txt = ($('#bsPaste')?.value || '').trim();
  if (!txt) return setStatus('#connStatus', '请先粘贴 BigSeller 导出表内容（含表头）', 'err');
  const parser = window.__XERP_BIGSELLER_PARSER__;
  if (!parser) return setStatus('#connStatus', 'BigSeller 解析模块未加载', 'err');
  const res = parser.parseBigSellerCsv(txt);
  if (!res.orders.length) return setStatus('#connStatus', res.errors?.length ? `解析失败：${res.errors[0]}` : '未解析到有效订单行，请确认第一行为表头（如：订单号,SKU,商品名称,数量,单价）', 'err');
  scrapedPlatform = 'bigseller';
  scrapedOrders = res.orders;
  renderScrapedPreview('BigSeller 粘贴预览');
  setStatus('#connStatus', `已从粘贴数据解析 ${scrapedOrders.length} 笔 BigSeller 订单${res.errors?.length ? `（含 ${res.errors.length} 条异常已禁用自动勾选）` : ''}，核对后点击「一键推送到 x.erp」`, res.errors?.length ? 'warn' : 'ok');
};

$('#pushBtn').onclick = () => {
  const { serverUrl, token } = cfgNow();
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

function loadProductsFor1688(q = '') {
  const { serverUrl, token } = cfgNow();
  chrome.runtime.sendMessage({ type: 'SEARCH_PRODUCTS', serverUrl, token, q }, resp => {
    const sel = $('#prodSelect1688');
    if (!resp || !resp.ok) {
      sel.innerHTML = '<option value="">加载商品失败，请检查令牌权限</option>';
      return;
    }
    const items = resp.data?.items || [];
    sel.innerHTML = '<option value="">请选择要关联的本库商品…</option>' + items.map(p =>
      `<option value="${p.id}">${p.sku ? p.sku + ' · ' : ''}${p.name}${p.spec ? ' (' + p.spec + ')' : ''}</option>`
    ).join('');
  });
}

$('#prodSearchBtn').onclick = () => loadProductsFor1688($('#prodSearch1688').value.trim());
$('#prodSearch1688').onkeydown = e => { if (e.key === 'Enter') loadProductsFor1688($('#prodSearch1688').value.trim()); };

$('#grab1688Btn').onclick = async () => {
  const { serverUrl, token } = cfgNow();
  if (!serverUrl || !token) return setStatus('#status1688', '请先填写并保存 x.erp 服务器地址与插件令牌', 'err');
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab || !tab.id) return setStatus('#status1688', '无法获取当前标签页', 'err');
  setStatus('#status1688', '正在读取当前 1688 商品页报价…');
  $('#bind1688Box').style.display = 'none';
  try {
    await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ['1688-parser.js', 'content-1688.js'] });
    const [{ result }] = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: () => (window.__XERP_EXTRACT_1688__ ? window.__XERP_EXTRACT_1688__() : { ok: false, reason: '解析脚本未就绪' })
    });
    if (!result || !result.ok) {
      return setStatus('#status1688', result?.reason || '未识别到 1688 报价', result?.blocked === 'CAPTCHA_REQUIRED' || result?.blocked === 'LOGIN_REQUIRED' ? 'warn' : 'err');
    }
    chrome.runtime.sendMessage({
      type: 'SYNC_1688_PRICE',
      serverUrl, token,
      payload: { url: result.url, price: result.price, moq: result.moq, itemTitle: result.itemTitle, supplierName: result.supplierName }
    }, resp => {
      if (resp && resp.ok) {
        const it = resp.data?.item || {};
        setStatus('#status1688', `已同步更新「${it.productName || result.itemTitle}」最新价 ¥${result.price}（起订 ${result.moq}，${it.advice || '行情平稳'}）`, 'ok');
        refreshMonitorCount();
      } else if (resp?.status === 404 && resp?.data?.code === 'MONITOR_NOT_FOUND') {
        pending1688 = result;
        $('#bind1688Box').style.display = '';
        $('#bind1688Info').textContent = `已读到报价 ¥${result.price}（起订 ${result.moq} · ${result.supplierName}），该链接尚未监控，请选择要关联的本库商品：`;
        loadProductsFor1688('');
        setStatus('#status1688', '请选择本库商品后点击「关联商品并加入 1688 监控」', 'warn');
      } else {
        setStatus('#status1688', resp?.error || '同步失败', 'err');
      }
    });
  } catch (e) {
    setStatus('#status1688', '读取失败：' + e.message, 'err');
  }
};

$('#bind1688SaveBtn').onclick = () => {
  if (!pending1688) return;
  const productId = $('#prodSelect1688').value;
  if (!productId) return setStatus('#status1688', '请先选择要关联的本库商品', 'err');
  const { serverUrl, token } = cfgNow();
  $('#bind1688SaveBtn').disabled = true;
  chrome.runtime.sendMessage({
    type: 'SYNC_1688_PRICE',
    serverUrl, token,
    payload: { ...pending1688, productId }
  }, resp => {
    $('#bind1688SaveBtn').disabled = false;
    if (resp && resp.ok) {
      pending1688 = null;
      $('#bind1688Box').style.display = 'none';
      const it = resp.data?.item || {};
      setStatus('#status1688', `已加入监控：「${it.productName || ''}」← ¥${it.price}（${it.supplierName || ''}）`, 'ok');
      refreshMonitorCount();
    } else {
      setStatus('#status1688', resp?.error || '加入监控失败', 'err');
    }
  });
};

$('#batch1688Btn').onclick = () => {
  const { serverUrl, token } = cfgNow();
  if (!serverUrl || !token) return setStatus('#status1688', '请先填写并保存 x.erp 服务器地址与插件令牌', 'err');
  $('#batch1688Btn').disabled = true;
  setStatus('#status1688', '正在按当前浏览器登录态依次刷新 1688 监控报价（低频限速，遇登录/验证自动暂停）…');
  chrome.runtime.sendMessage({ type: 'BATCH_REFRESH_1688', serverUrl, token }, resp => {
    $('#batch1688Btn').disabled = false;
    if (resp && resp.ok) {
      const d = resp.data || {};
      if (d.paused) {
        setStatus('#status1688', `已暂停（已更新 ${d.updated}/${d.total}，剩余 ${d.remaining}）：${d.reason}`, 'warn');
      } else {
        setStatus('#status1688', `批量刷新完成：共 ${d.total} 条，成功更新 ${d.updated} 条，失败 ${d.failed} 条`, d.failed ? 'warn' : 'ok');
      }
      refreshMonitorCount();
    } else {
      setStatus('#status1688', resp?.error || '批量刷新失败', 'err');
    }
  });
};
