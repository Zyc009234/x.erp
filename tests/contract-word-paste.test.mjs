import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import { start } from './helpers/open-api.mjs';

const require = createRequire(import.meta.url);
const cr = require('../src/contract-richtext.js');

// Valid 1x1 PNG
const TINY_PNG_DATA_URL = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
// Valid 1x1 JPEG
const TINY_JPEG_DATA_URL = 'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxA=';

const key = () => crypto.randomUUID();
const day = () => new Date().toLocaleDateString('en-CA');

let h, prod, cust, saleOrder, legacyTpl, legacyContract, outsiderToken;

before(async () => {
  h = await start();
  await h.ok('PUT', '/api/settings', {
    company: '星河贸易有限公司',
    modules: ['inventory', 'products', 'sales', 'purchase', 'parties', 'finance']
  });
  prod = await h.ok('POST', '/api/products', { name: '工业传感器 <Pro>', spec: 'A-100', unit: '台', stock: 50, cost: 80 });
  cust = await h.ok('POST', '/api/customers', {
    name: '华东科技 <img src=x onerror=alert(1)>',
    contact: '林先生',
    phone: '13800138000',
    address: '上海市浦东新区张江路 88 号'
  });
  saleOrder = await h.ok('POST', '/api/orders/sales', {
    partyId: cust.id,
    date: day(),
    taxMode: 'inclusive',
    items: [{ productId: prod.id, qty: 2, price: 113, taxRate: 13 }],
    shippingFee: 15,
    shippingTaxRate: 0,
    deposit: 50,
    remark: '加急发货 & 验货单 <script>window.__r=1</script>'
  });
  legacyTpl = await h.ok('POST', '/api/contract-tpls', {
    name: '旧版纯文本模板',
    kind: '销售合同',
    body: '甲方：{{company}}\n乙方：{{party}}\n单号：{{orderNo}}\n金额：{{amount}}'
  });
  legacyContract = await h.ok('POST', '/api/contracts', {
    title: '旧版纯文本合同',
    kind: '销售合同',
    partyType: 'customer',
    partyId: cust.id,
    partyName: cust.name,
    amount: 500,
    date: day(),
    status: '执行中',
    content: '这是一份旧版纯文本合同，正文保持不变。'
  });
  const role = await h.ok('POST', '/api/roles', { name: '受限销售', perms: ['sales', 'prod.view'] });
  await h.ok('POST', '/api/users', { username: 'ct_outsider', name: '受限销售', password: 'testing123', roleId: role.id });
  outsiderToken = (await h.ok('POST', '/api/login', { username: 'ct_outsider', password: 'testing123' }, null)).token;
});

after(async () => {
  await h?.close();
});

test('1. Word/WPS HTML cleaning preserves headings, styles, alignment, lists, merged table, local PNG/JPEG, and CJK/EN text', () => {
  const wordHtml = `
    <!--[if gte mso 9]><xml><w:WordDocument><w:View>Print</w:View></w:WordDocument></xml><![endif]-->
    <?xml version="1.0" encoding="UTF-8"?>
    <h1 align="center" style="font-size:18pt;color:#112233">銷售合約 / Sales Contract Agreement</h1>
    <p class="MsoNormal" style="text-align:right;font-size:12pt"><b>甲方</b>：<u>{{company}}</u><o:p></o:p></p>
    <p style="text-align:justify;margin-bottom:8pt"><font size="4" color="#333333">乙方：{{party}}（简体中文说明）</font></p>
    <ul><li>条款一：<i>按期交付</i></li><li>条款二：验收合格</li></ul>
    <ol><li>首付款</li><li>尾款</li></ol>
    <table border="1" style="width:100%;border-collapse:collapse">
      <thead><tr><th colspan="2" style="background-color:#f3f4f6">汇总表頭</th></tr></thead>
      <tbody>
        <tr><td rowspan="2" valign="middle">合并行</td><td>单元格 A</td></tr>
        <tr><td>单元格 B</td></tr>
      </tbody>
    </table>
    <p><img src="${TINY_PNG_DATA_URL}" alt="公章PNG" width="80" height="80"><img src="${TINY_JPEG_DATA_URL}" alt="签名JPG" width="100"></p>
  `;
  const res = cr.sanitizeContractHtml(wordHtml, { strict: true });
  assert.match(res.html, /<h1 align="center" style="font-size:18pt;color:#112233">銷售合約 \/ Sales Contract Agreement<\/h1>/);
  assert.match(res.html, /<b>甲方<\/b>/);
  assert.match(res.html, /<u>\{\{company\}\}<\/u>/);
  assert.match(res.html, /<span style="font-size:14pt;color:#333333">乙方：\{\{party\}\}（简体中文说明）<\/span>/);
  assert.match(res.html, /<ul><li>条款一：<i>按期交付<\/i><\/li>/);
  assert.match(res.html, /<ol><li>首付款<\/li><li>尾款<\/li><\/ol>/);
  assert.match(res.html, /colspan="2"/);
  assert.match(res.html, /rowspan="2"/);
  assert.doesNotMatch(res.html, /<xml|WordDocument|MsoNormal|<o:p/i);
  assert.equal(res.stats.images, 2);
  assert.equal(res.stats.tables, 1);
  assert.ok(res.warnings.some(w => /复杂 Word\/WPS 格式/.test(w)), 'should honestly report simplified Word metadata');
  assert.match(res.text, /銷售合約 \/ Sales Contract Agreement/);
  assert.match(res.text, /合并行 \| 单元格 A/);
});

test('2. Security sanitizer blocks scripts, events, SVG, javascript:, unsafe CSS, remote/file/cid images, and spoofed magic bytes', () => {
  const hostile = `
    <p onclick="alert(1)" style="position:fixed;background:url(https://evil.test/x.png);color:expression(alert(1))">安全正文</p>
    <script>window.__xss=1</script>
    <iframe src="https://evil.test"></iframe>
    <object data="x.swf"></object>
    <embed src="x.swf">
    <svg onload="alert(2)"><circle/></svg>
    <form action="https://evil.test"><input name="pw"></form>
    <a href="javascript:alert(3)">点击</a>
    <img src="http://evil.test/a.png">
    <img src="https://evil.test/b.jpg">
    <img src="file:///C:/Users/demo/word.png">
    <img src="cid:image001.png@01D">
    <img src="data:image/svg+xml;base64,PHN2ZyBvbmxvYWQ9YWxlcnQoMSk+PC9zdmc+">
    <img src="data:image/png;base64,Tm90QVBOZw==">
    <img src="javascript:alert(4)">
    <v:shape><v:textbox>VML图形</v:textbox></v:shape>
    <p style="font-size:12pt;color:#000000">保留段落</p>
  `;
  const res = cr.sanitizeContractHtml(hostile, { strict: false });
  assert.match(res.html, /安全正文/);
  assert.match(res.html, /点击/); // unwrapped safe text without href
  assert.match(res.html, /保留段落/);
  assert.doesNotMatch(res.html, /<script|<iframe|<object|<embed|<svg|<form|<input|<img|onclick|onload|javascript:|expression\(|url\(|position:fixed|file:\/\/|cid:|v:shape/i);
  assert.equal(res.stats.images, 0);
  assert.ok(res.warnings.some(w => /不安全脚本/.test(w)));
  assert.ok(res.warnings.some(w => /不安全样式/.test(w)));
  assert.ok(res.warnings.some(w => /外部或本地路径图片/.test(w)));
  assert.ok(res.warnings.some(w => /复杂 Word\/WPS 格式/.test(w)));
});

test('3. Resource limits are enforced (max images, max image bytes, max table cells, max nesting depth, max raw bytes)', () => {
  // >10 images
  const elevenImgs = Array.from({ length: 11 }, () => `<img src="${TINY_PNG_DATA_URL}">`).join('');
  assert.throws(() => cr.sanitizeContractHtml(elevenImgs, { strict: true }), /超过 10 张上限/);
  const softImgs = cr.sanitizeContractHtml(elevenImgs, { strict: false });
  assert.equal(softImgs.stats.images, 10);
  assert.ok(softImgs.warnings.some(w => /超限图片/.test(w)));

  // >300KB single image
  const bigPngBytes = Buffer.alloc(310 * 1024);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(bigPngBytes);
  const bigImgHtml = `<img src="data:image/png;base64,${bigPngBytes.toString('base64')}">`;
  assert.throws(() => cr.sanitizeContractHtml(bigImgHtml, { strict: true }), /超过 300KB 上限/);

  // >2000 cells
  const bigRow = '<tr>' + '<td>x</td>'.repeat(25) + '</tr>';
  const bigTbl = '<table>' + bigRow.repeat(85) + '</table>'; // 2125 cells
  assert.throws(() => cr.sanitizeContractHtml(bigTbl, { strict: true }), /超过 2000 个上限/);

  // >24 nesting depth
  const deep = '<div>'.repeat(35) + '深度文字' + '</div>'.repeat(35);
  const deepRes = cr.sanitizeContractHtml(deep, { strict: false });
  assert.match(deepRes.html, /深度文字/);
  assert.ok(deepRes.warnings.some(w => /嵌套标签/.test(w)));

  // >4MB raw input
  const hugeRaw = 'a'.repeat(cr.MAX_RAW_HTML_BYTES + 100);
  assert.throws(() => cr.sanitizeContractHtml(hugeRaw, { strict: true }), /超过 4MB/);
});

test('4. Variable substitution parity, HTML escaping of hostile values, and standalone {{itemsTable}} unwrap', () => {
  const tpl = `<h2>合同 {{no}}</h2><p>甲方：{{company}} / 乙方：{{party}}</p><p>联系：{{partyContact}} {{partyPhone}} {{partyAddress}}</p><p>{{itemsTable}}</p><p>列表：{{items}}</p><p>运费：{{shippingFee}} 定金：{{deposit}} 优惠：{{discount}} 未税：{{netAmount}} 税额：{{taxAmount}} 总额：{{amount}}</p><p>备注：{{remark}}</p>`;
  const itemsTableHtml = cr.renderContractItemsTableHtml([
    { name: '传感器 <Pro>', spec: 'A-100', qty: 2, unit: '台', price: 113, lineDiscount: 0 }
  ], { label: '元' });
  const sub = cr.substituteContractHtml(tpl, {
    no: 'HT-001',
    company: '星河贸易',
    party: '恶意客户 <img src=x onerror=alert(1)>',
    partyContact: '林先生',
    partyPhone: '13800138000',
    partyAddress: '张江路 88 号',
    items: '传感器 <Pro> | 2 台\n配件 | 1 个',
    shippingFee: '15.00',
    deposit: '50.00',
    discount: '0.00',
    netAmount: '200.00',
    taxAmount: '26.00',
    amount: '241.00',
    remark: '<script>evil()</script>加急'
  }, { itemsTableHtml });
  assert.doesNotMatch(sub.html, /<script|<img\b[^>]*onerror=/i);
  assert.match(sub.html, /&lt;img src=x onerror=alert\(1\)&gt;/);
  assert.match(sub.html, /&lt;script&gt;evil\(\)&lt;\/script&gt;加急/);
  assert.match(sub.html, /<table\b[^>]*data-ct-table="items"[^>]*style="/);
  assert.doesNotMatch(sub.html, /<p><table/i, 'standalone {{itemsTable}} should unwrap outer <p>');
  assert.match(sub.html, /传感器 &lt;Pro&gt;/);
  assert.match(sub.html, /2 台<br>配件 \| 1 个/);
  assert.match(sub.html, /运费：15\.00 定金：50\.00 优惠：0\.00 未税：200\.00 税额：26\.00 总额：241\.00/);
});

test('5. Live HTTP/SQLite: rich-text template CRUD, order preview/create/refresh, from-documents, permissions, immutability, and legacy safety', async () => {
  // Save rich-text template via /api/contract-layouts
  const richTpl = await h.ok('POST', '/api/contract-layouts', {
    name: 'Word 销售合同模板',
    kind: '销售合同',
    bodyFormat: 'richtext',
    bodyHtml: `<h1>销售合同</h1><p>甲方：<b>{{company}}</b>；乙方：<b>{{party}}</b>（{{partyContact}} {{partyPhone}}）</p><p>地址：{{partyAddress}}；编号：{{no}}；日期：{{date}}；单号：{{orderNo}}</p><p>{{itemsTable}}</p><p>运费 {{shippingFee}} / 定金 {{deposit}} / 未税 {{netAmount}} / 税额 {{taxAmount}} / 总额 {{amount}}</p><p>备注：{{remark}}</p><img src="${TINY_PNG_DATA_URL}" alt="印章"><script>window.__bad=1</script>`,
    layout: { fontSize: 14, columns: 1, headerTitle: '正式销售合同' },
    idempotencyKey: key()
  });
  assert.equal(richTpl.bodyFormat, 'richtext');
  assert.doesNotMatch(richTpl.bodyHtml, /<script/i);
  assert.match(richTpl.bodyHtml, /<img src="data:image\/png;base64,/);
  assert.ok(richTpl.richWarnings.some(w => /不安全脚本/.test(w)));

  // Reject empty rich-text template
  const emptyRes = await h.admin('POST', '/api/contract-tpls', {
    name: '空模板', kind: '销售合同', bodyFormat: 'richtext', bodyHtml: '<script>x</script>'
  });
  assert.equal(emptyRes.status, 400);

  // Save another rich-text template via /api/contract-tpls
  const directTpl = await h.ok('POST', '/api/contract-tpls', {
    name: '直存 Word 模板',
    kind: '通用合同',
    bodyFormat: 'richtext',
    bodyHtml: '<p><strong>合同 {{no}}</strong> · {{party}} · 总额 {{amount}}</p>'
  });
  assert.equal(directTpl.bodyFormat, 'richtext');

  // Sales order contract preview with rich-text template
  const pv = await h.ok('POST', `/api/orders/sales/${saleOrder.id}/contract-preview`, { tplId: richTpl.id });
  assert.equal(pv.contentFormat, 'richtext');
  assert.match(pv.contentHtml, /星河贸易有限公司/);
  assert.match(pv.contentHtml, /华东科技 &lt;img src=x onerror=alert\(1\)&gt;/);
  assert.match(pv.contentHtml, /241\.00/);
  assert.match(pv.contentHtml, /税额 26\.00/);
  assert.match(pv.contentHtml, /运费 15\.00/);
  assert.match(pv.contentHtml, /定金 50\.00/);
  assert.doesNotMatch(pv.contentHtml, /<script|<img\b[^>]*onerror=/i);

  // Create draft contract from sales order with rich-text template
  const ct = await h.ok('POST', `/api/orders/sales/${saleOrder.id}/contracts`, {
    idempotencyKey: key(),
    version: saleOrder.version,
    tplId: richTpl.id,
    contentFormat: pv.contentFormat,
    contentHtml: pv.contentHtml,
    content: pv.content
  });
  assert.equal(ct.status, '草稿');
  assert.equal(ct.contentFormat, 'richtext');
  assert.ok(ct.contentHtml.includes(ct.no), 'auto-replaces {{合同编号}} in contentHtml');
  assert.ok(ct.content.includes(ct.no), 'auto-replaces {{合同编号}} in plain text');

  // Refresh from order preserves rich-text & updates no
  const refreshed = await h.ok('POST', `/api/contracts/${ct.id}/refresh-from-order`, {
    idempotencyKey: key(),
    version: ct.version
  });
  assert.equal(refreshed.contentFormat, 'richtext');
  assert.ok(refreshed.contentHtml.includes(ct.no));

  // Activate contract -> attempting to overwrite contentHtml or contentFormat returns 409
  const active = await h.ok('PUT', `/api/contracts/${ct.id}`, {
    ...refreshed,
    status: '执行中',
    version: refreshed.version
  });
  assert.equal(active.status, '执行中');
  const tamperHtml = await h.admin('PUT', `/api/contracts/${ct.id}`, {
    ...active,
    contentHtml: '<p>被篡改的正文</p>',
    version: active.version
  });
  assert.equal(tamperHtml.status, 409);
  const tamperFmt = await h.admin('PUT', `/api/contracts/${ct.id}`, {
    ...active,
    contentFormat: 'text',
    version: active.version
  });
  assert.equal(tamperFmt.status, 409);

  // from-documents with rich-text template
  const fromDoc = await h.ok('POST', '/api/contracts/from-documents', {
    idempotencyKey: key(),
    links: [{ kind: 'sales', id: saleOrder.id }],
    kind: '销售合同',
    tplId: richTpl.id
  });
  assert.equal(fromDoc.contentFormat, 'richtext');
  assert.match(fromDoc.contentHtml, /来源单号/);
  assert.match(fromDoc.contentHtml, /241\.00/);
  assert.doesNotMatch(fromDoc.contentHtml, /<script|<img\b[^>]*onerror=/i);

  // Permission isolation: outsider cannot modify admin's contract or preview outsider's sales order
  assert.equal((await h.admin('POST', `/api/orders/sales/${saleOrder.id}/contract-preview`, { tplId: richTpl.id }, outsiderToken)).status, 403);
  assert.equal((await h.admin('PUT', `/api/contracts/${ct.id}`, { ...active, title: '越权' }, outsiderToken)).status, 403);

  // Verify legacy template and legacy contract remained 100% intact
  const data = (await h.ok('GET', '/api/data')).data;
  const lt = data.contractTpls.find(x => x.id === legacyTpl.id);
  const lc = data.contracts.find(x => x.id === legacyContract.id);
  assert.equal(lt.body, legacyTpl.body);
  assert.notEqual(lt.bodyFormat, 'richtext');
  assert.equal(lc.content, legacyContract.content);
  assert.notEqual(lc.contentFormat, 'richtext');
});

test('6. Backup & restore round-trip preserves rich-text templates/contracts and neutralizes tampered XSS in backups', async () => {
  const bkp = await h.ok('GET', '/api/backup');
  const richTpls = bkp.data.contractTpls.filter(t => t.bodyFormat === 'richtext');
  const richCts = bkp.data.contracts.filter(c => c.contentFormat === 'richtext');
  assert.ok(richTpls.length >= 2);
  assert.ok(richCts.length >= 2);

  // Inject malicious XSS into backup copy to ensure restore sanitizes it
  const targetTpl = richTpls.find(t => t.name === 'Word 销售合同模板');
  assert.ok(targetTpl);
  const tampered = structuredClone(bkp);
  tampered.data.contractTpls.find(t => t.id === targetTpl.id).bodyHtml += '<script>window.__bkpXss=1</script>';
  tampered.data.contracts.find(c => c.contentFormat === 'richtext').contentHtml += '<img src="https://evil.test/track.png" onerror="alert(1)">';

  await h.ok('POST', '/api/restore', tampered);
  const after = (await h.ok('GET', '/api/data')).data;
  const restoredTpl = after.contractTpls.find(t => t.id === targetTpl.id);
  const restoredCt = after.contracts.find(c => c.id === richCts[0].id);
  assert.equal(restoredTpl.bodyFormat, 'richtext');
  assert.equal(restoredCt.contentFormat, 'richtext');
  assert.doesNotMatch(restoredTpl.bodyHtml, /<script/i);
  assert.doesNotMatch(restoredCt.contentHtml, /<script|evil\.test|<img\b[^>]*onerror=/i);
  assert.match(restoredTpl.bodyHtml, /data:image\/png;base64,/);
});

test('7. Frontend wiring preserves legacy contracts hooks and exposes clear Word-paste entries', () => {
  const html = fs.readFileSync(new URL('../src/index.html', import.meta.url), 'utf8');
  assert.match(html, /function renderContractContentHtml\(text, layout = \{\}, sections = null\) \{/);
  assert.match(html, /function renderContractDocHtml\(docOrText, layout = \{\}, sections = null\)/);
  assert.match(html, /function mountContractRichEditor\(/);
  assert.match(html, /function sanitizeContractHtmlClient\(/);
  assert.match(html, /id="ctTplWordPaste"/);
  assert.match(html, /从 Word 粘贴合同/);
  assert.match(html, /另存为可复用合同模板/);
  assert.match(html, /转为纯文本/);
  assert.match(html, /add\('从 Word 粘贴合同',\(\)=>agVisualTemplate\(null,\{mode:'richtext'\}\)\)/);
});

test('8. Dot 10:37 P1: 199/200/201-row sales orders preserve ALL rows via chunked tables; multi-table cell-limit overflow blocks 400 with zero silent truncation; multi-source 201 rows intact', async () => {
  const countBodyRows = html => {
    let n = 0;
    const re = /<tbody\b[^>]*>([\s\S]*?)<\/tbody>/gi;
    let m;
    while ((m = re.exec(String(html || '')))) {
      const trs = m[1].match(/<tr\b/gi);
      n += trs ? trs.length : 0;
    }
    return n;
  };

  // Rich template for sales contracts
  const tpl201 = await h.ok('POST', '/api/contract-tpls', {
    name: '201行分表测试模板',
    kind: '销售合同',
    bodyFormat: 'richtext',
    bodyHtml: '<h1>销售合同</h1><p>甲方：{{company}}，乙方：{{party}}</p><p>编号：{{no}}</p><p>明细：</p><p>{{itemsTable}}</p><p>总额：{{amount}}</p>',
  });

  // Create 199, 200, and 201-row orders (qty=1, price=1..N; 201 total = 20301)
  for (const N of [199, 200, 201]) {
    const items = Array.from({ length: N }, (_, i) => ({ productId: prod.id, qty: 1, unit: '台', price: i + 1 }));
    const so = await h.ok('POST', '/api/orders/sales', {
      partyId: cust.id, date: day(), items,
    });
    const expectedTotal = (N * (N + 1)) / 2;
    const pv = await h.ok('POST', `/api/orders/sales/${so.id}/contract-preview`, { tplId: tpl201.id });
    assert.equal(pv.snapshot.items.length, N);
    assert.equal(pv.snapshot.amount, expectedTotal);
    assert.equal(countBodyRows(pv.contentHtml), N, `${N}-row preview MUST render ALL ${N} tbody item rows`);
    assert.equal(pv.richWarnings.length, 0, `${N}-row preview warnings must be empty`);
    if (N > 100) assert.match(pv.contentHtml, /<caption[^>]*>商品明细（第 1–100 项，共 /);
    if (N === 201) {
      assert.match(pv.contentHtml, />201<\/td>.*>201\.00<\/td>/, 'row 201 with 201.00 subtotal must exist');
      assert.equal(pv.snapshot.amount, 20301);
    }

    const ct = await h.ok('POST', `/api/orders/sales/${so.id}/contracts`, {
      tplId: tpl201.id, version: so.version || 0, newRevision: true, idempotencyKey: `ct-gen-${N}-${Date.now()}`,
    });
    assert.equal(countBodyRows(ct.contentHtml), N, `${N}-row saved contract MUST keep ALL ${N} rows`);
    assert.equal(ct.amount, expectedTotal);

    const ref = await h.ok('POST', `/api/contracts/${ct.id}/refresh-from-order`, {
      version: ct.version || 0, idempotencyKey: `ct-ref-${N}-${Date.now()}`,
    });
    assert.equal(countBodyRows(ref.contentHtml), N, `${N}-row refreshed contract MUST keep ALL ${N} rows`);
    assert.deepEqual(ref.richWarnings, []);
  }

  // Multi-table cell-limit overflow: static table with 700 cells + 201-row order (~1428 cells) = >2000 cells -> MUST reject 400!
  const staticRows = '<tr>' + '<td>核对</td>'.repeat(10) + '</tr>';
  const bigTpl = await h.ok('POST', '/api/contract-tpls', {
    name: '超限多表阻断模板',
    kind: '销售合同',
    bodyFormat: 'richtext',
    bodyHtml: '<h1>合同</h1><table>' + staticRows.repeat(70) + '</table><p>{{itemsTable}}</p>',
  });
  const so201 = await h.ok('POST', '/api/orders/sales', {
    partyId: cust.id, date: day(),
    items: Array.from({ length: 201 }, (_, i) => ({ productId: prod.id, qty: 1, unit: '台', price: i + 1 })),
  });
  const beforeCtCount = (await h.ok('GET', '/api/data')).data.contracts.length;
  const pvOver = await h.admin('POST', `/api/orders/sales/${so201.id}/contract-preview`, { tplId: bigTpl.id });
  assert.equal(pvOver.status, 400, 'cell-limit overflow preview MUST return 400');
  assert.match(pvOver.data.error, /超出单份合同承载上限|拆分订单/);

  const cmOver = await h.admin('POST', `/api/orders/sales/${so201.id}/contracts`, {
    tplId: bigTpl.id, version: so201.version || 0, newRevision: true, idempotencyKey: `ct-over-${Date.now()}`,
  });
  assert.equal(cmOver.status, 400, 'cell-limit overflow save MUST return 400');
  assert.equal((await h.ok('GET', '/api/data')).data.contracts.length, beforeCtCount, 'no truncated contract may be saved');

  // Multi-source from-documents: 2 sales orders totaling 201 rows -> ALL 201 rows preserved with docNo!
  const soA = await h.ok('POST', '/api/orders/sales', {
    partyId: cust.id, date: day(),
    items: Array.from({ length: 100 }, (_, i) => ({ productId: prod.id, qty: 1, unit: '台', price: i + 1 })),
  });
  const soB = await h.ok('POST', '/api/orders/sales', {
    partyId: cust.id, date: day(),
    items: Array.from({ length: 101 }, (_, i) => ({ productId: prod.id, qty: 1, unit: '台', price: i + 101 })),
  });
  const multiCt = await h.ok('POST', '/api/contracts/from-documents', {
    kind: '销售合同',
    tplId: tpl201.id,
    idempotencyKey: `ct-multi-${Date.now()}`,
    links: [{ kind: 'sales', id: soA.id }, { kind: 'sales', id: soB.id }],
  });
  assert.equal(countBodyRows(multiCt.contentHtml), 201, 'multi-source from-documents must preserve all 201 rows');
  assert.equal(multiCt.amount, 20301);
  assert.ok(multiCt.contentHtml.includes(soA.no) && multiCt.contentHtml.includes(soB.no), 'source doc numbers preserved');
  assert.deepEqual(multiCt.richWarnings, []);
});

test('9. Dot 10:37 P2: Word cross-inline-run split variables fill accurately & inline/prefixed {{itemsTable}} never nests <table> inside <p> or <strong>', () => {
  const tpl = [
    '<p>甲方：<strong>{{comp</strong><span>any}}</span></p>',
    '<p>乙方：<span>{{</span><b>party</b><span>}}</span></p>',
    '<p>明细：{{itemsTable}}</p>',
    '<p><strong>{{itemsTable}}</strong></p>',
    '<strong>{{itemsTable}}</strong>',
  ].join('');
  const itemsHtml = cr.renderContractItemsTableHtml([{ name: '测试钢板', spec: 'Q235', qty: 2, unit: '吨', price: 3000 }]);
  const sub = cr.substituteContractHtml(tpl, { company: '星辰科技', party: '示例客户有限公司' }, { itemsTableHtml: itemsHtml, expectedItemCount: 1 });
  assert.ok(sub.html.includes('星辰科技'), 'split {{company}} must be filled');
  assert.ok(sub.html.includes('示例客户有限公司'), 'split {{party}} must be filled');
  assert.doesNotMatch(sub.html, /\{\{company\}\}|\{\{party\}\}|\{\{itemsTable\}\}/, 'no unfilled placeholder remains');
  assert.doesNotMatch(sub.html, /<p(?:\s[^>]*)?>(?:(?!<\/p>).)*<table/i, '<table> must NEVER be nested inside <p>');
  assert.doesNotMatch(sub.html, /<(?:strong|b|span)(?:\s[^>]*)?>(?:(?!<\/(?:strong|b|span)>).)*<table/i, '<table> must NEVER be nested inside inline tag');
  assert.match(sub.html, /明细：/, 'inline prefix text before table preserved');
  assert.equal(sub.warnings.length, 0);

  // Unknown placeholder produces explicit warning
  const unk = cr.substituteContractHtml('<p>自定义：{{unknownField}}</p>', { company: 'X' });
  assert.ok(unk.warnings.some(w => w.includes('{{unknownField}}')), 'unfilled placeholder warns explicitly');
});
