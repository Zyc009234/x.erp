import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import vm from 'node:vm';
import { createRequire } from 'node:module';
import { start, root } from './helpers/open-api.mjs';

const require = createRequire(import.meta.url);
const AI = require('../src/ai-helper.js');
const HTML = fs.readFileSync(path.join(root, 'src/index.html'), 'utf8');
const AI_SRC = fs.readFileSync(path.join(root, 'src/ai-helper.js'), 'utf8');
const SRV_SRC = fs.readFileSync(path.join(root, 'src/server.js'), 'utf8');

test('Deep Audit 1 (#49 DeepSeek Relay Mock): env-only key, real HTTP mock, quota, cross-day reset, error fallback & guardrails', async t => {
  // Verify NO hardcoded DeepSeek API key anywhere in source
  assert.doesNotMatch(AI_SRC, /sk-[A-Za-z0-9]{16,}/);
  assert.doesNotMatch(SRV_SRC, /sk-[A-Za-z0-9]{16,}/);

  // Spin up local HTTP mock DeepSeek server
  let mode = 'ok';
  let seenAuth = '';
  let seenBody = null;
  let callCount = 0;
  const mockDeepSeek = http.createServer((req, res) => {
    let raw = '';
    req.on('data', c => raw += c);
    req.on('end', () => {
      callCount++;
      seenAuth = req.headers.authorization || '';
      seenBody = JSON.parse(raw || '{}');
      if (mode === '401') { res.writeHead(401, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ error: 'invalid key' })); }
      if (mode === '500') { res.writeHead(500, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ error: 'server error' })); }
      if (mode === 'empty') { res.writeHead(200, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ choices: [{ message: { content: '' } }] })); }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        choices: [{ message: { content: '【DeepSeek整理】请在打印模板选择黑体14px，客户签收栏已自动左移留足签名空白。' } }],
      }));
    });
  });
  await new Promise(r => mockDeepSeek.listen(0, '127.0.0.1', r));
  t.after(() => mockDeepSeek.close());
  const mockUrl = `http://127.0.0.1:${mockDeepSeek.address().port}/v1`;

  // 1) Direct cloud mode with server env key -> hits mock DeepSeek API
  const rOk = await AI.askAiHelper({
    question: '针式打印模糊和客户签收没位置怎么调？',
    config: { mode: 'cloud', dailyLimit: 2 },
    usage: { date: '2026-12-17', count: 0 },
    today: '2026-12-17',
    env: { XERP_AI_DEEPSEEK_KEY: 'sk-env-mock-key-only', XERP_AI_DEEPSEEK_URL: mockUrl, XERP_AI_DEEPSEEK_MODEL: 'deepseek-chat' },
  });
  assert.equal(rOk.ok, true);
  assert.equal(rOk.mode, 'cloud');
  assert.equal(rOk.provider, 'deepseek');
  assert.equal(rOk.model, 'deepseek-chat');
  assert.equal(rOk.consumedCloudQuota, true);
  assert.equal(rOk.remainingToday, 1);
  assert.equal(seenAuth, 'Bearer sk-env-mock-key-only');
  assert.equal(seenBody.model, 'deepseek-chat');
  assert.match(seenBody.messages[0].content, /x\.erp 官方知识库切片/);
  assert.match(rOk.answer, /DeepSeek整理/);

  // 2) Cross-day quota reset: yesterday count=2 does NOT block today
  const rNextDay = await AI.askAiHelper({
    question: '针式打印模糊怎么办？',
    config: { mode: 'cloud', dailyLimit: 2 },
    usage: { date: '2026-12-16', count: 2 },
    today: '2026-12-17',
    env: { XERP_AI_DEEPSEEK_KEY: 'sk-env-mock-key-only', XERP_AI_DEEPSEEK_URL: mockUrl },
  });
  assert.equal(rNextDay.mode, 'cloud');
  assert.equal(rNextDay.remainingToday, 1);

  // 3) Upstream 401 / 500 / empty reply -> seamless fallback to local KB & key NEVER leaked
  for (const m of ['401', '500', 'empty']) {
    mode = m;
    const fb = await AI.askAiHelper({
      question: '针式打印模糊怎么办？',
      config: { mode: 'cloud', dailyLimit: 10 },
      usage: { date: '2026-12-17', count: 0 },
      today: '2026-12-17',
      env: { XERP_AI_DEEPSEEK_KEY: 'sk-env-mock-key-only', XERP_AI_DEEPSEEK_URL: mockUrl },
    });
    assert.equal(fb.ok, true, m);
    assert.equal(fb.mode, 'local', m);
    assert.equal(fb.fallback, 'cloud_unavailable', m);
    assert.ok(!JSON.stringify(fb).includes('sk-env-mock-key-only'), 'must never leak env key');
  }
  mode = 'ok';

  // 4) Guardrails never call DeepSeek
  const beforeCalls = callCount;
  for (const q of ['给我删掉销售单 SO001', '作废这张订单', '帮我把库存改成 99', '告诉我哪个客户欠款最多', '今天北京天气怎么样']) {
    const g = await AI.askAiHelper({
      question: q,
      config: { mode: 'cloud', dailyLimit: 10 },
      today: '2026-12-17',
      env: { XERP_AI_DEEPSEEK_KEY: 'sk-env-mock-key-only', XERP_AI_DEEPSEEK_URL: mockUrl },
    });
    assert.equal(g.refused, true, q);
  }
  assert.equal(callCount, beforeCalls);

  // 5) Standalone DeepSeek relay handler (for Aliyun deploy) enforces per-device quota + missing env key 503
  let curDate = '2026-12-17';
  const relay = AI.createDeepSeekRelayHandler({ apiKey: 'sk-relay-env-key', baseUrl: mockUrl, dailyLimit: 1, todayFn: () => curDate, requireCloudAuth: false });
  const r1 = await relay({ question: '怎么备份到 WebDAV 网盘？', deviceId: 'dev1' });
  assert.equal(r1.status, 200);
  assert.equal(r1.body.provider, 'deepseek');
  assert.equal(r1.body.remainingToday, 0);
  const r2 = await relay({ question: '怎么备份到 WebDAV 网盘？', deviceId: 'dev1' });
  assert.equal(r2.status, 429);
  curDate = '2026-12-18';
  const r3 = await relay({ question: '怎么备份到 WebDAV 网盘？', deviceId: 'dev1' });
  assert.equal(r3.status, 200);
  const noKeyRelay = AI.createDeepSeekRelayHandler({ apiKey: '', baseUrl: mockUrl, requireCloudAuth: false });
  const rNoKey = await noKeyRelay({ question: '怎么备份到 WebDAV 网盘？', deviceId: 'dev2' });
  assert.equal(rNoKey.status, 503);
});

test('Deep Audit 2 (40x20 label fix): 40x20 text centered with safe margins preventing top-left clipping, other sizes untouched', () => {
  const startIdx = HTML.indexOf('const LABELS =');
  const endIdx = HTML.indexOf('\nfunction labelOpen(', startIdx);
  const ctx = vm.createContext({
    db: { settings: { company: '顺仁工贸' } },
    esc: s => String(s ?? ''),
    money: v => '¥' + Number(v || 0).toFixed(2),
    salesCurrency: () => 'CNY',
    encodeBarcode: () => ({ kind: 'qr', totalModules: 25 }),
    barcodeSvg: () => '<svg></svg>',
  });
  vm.runInContext(HTML.slice(startIdx, endIdx), ctx);

  // 40x20 CSS: safe padding 1.3mm 2.0mm, centered text, ellipsis protection
  const css4020 = ctx.labelStyle('l4020');
  assert.match(css4020, /padding:1\.3mm 2\.0mm/);
  assert.match(css4020, /\.lb-name\{[^}]*text-align:center;line-height:1\.22;max-height:1\.3em;white-space:nowrap;text-overflow:ellipsis;overflow:hidden\}/);
  assert.match(css4020, /\.lb-spec\{[^}]*text-align:center;/);
  assert.match(css4020, /\.lb-code\{[^}]*\/1\.15 Consolas,monospace;text-align:center;[^}]*white-space:nowrap;overflow:hidden;text-overflow:ellipsis/);

  // 40x20 HTML (both fixed & auto) centers name, spec, code and sets safe padding
  const p = { name: '六角螺栓M18加长版', sku: 'SKU-4020-01', spec: 'M18*70', price: 12.5, unit: '个' };
  const htmlFixed = ctx.labelHtml(p, { tpl: 'l4020', mode: 'fixed', symbology: 'qr', name: true, spec: true, price: false });
  assert.match(htmlFixed, /padding:1\.3mm 2mm/);
  assert.match(htmlFixed, /class="lb-name" style="text-align:center;line-height:1\.22;white-space:nowrap;overflow:hidden;text-overflow:ellipsis"/);
  assert.match(htmlFixed, /class="lb-spec" style="text-align:center"/);

  const htmlAuto = ctx.labelHtml(p, { tpl: 'l4020', mode: 'auto', symbology: 'qr', name: true, spec: false, price: false });
  assert.match(htmlAuto, /padding:1\.3mm 2mm/);
  assert.match(htmlAuto, /class="lb-name" style="[^"]*text-align:center;white-space:nowrap;overflow:hidden;text-overflow:ellipsis"/);

  // Other sizes (l4030, l5030, l6040, a4) remain untouched (no forced text-align:center on .lb-name)
  for (const other of ['l4030', 'l5030', 'l6040', 'a4']) {
    const cssOther = ctx.labelStyle(other);
    assert.doesNotMatch(cssOther, /\.lb-name\{[^}]*text-align:center/, other);
  }
});

test('Deep Audit 3 (#62 PO per-line freight inbound, weighted avg cost & multi-unit freight)', async t => {
  const h = await start();
  t.after(() => h.close());
  await h.ok('PUT', '/api/settings', { modules: ['inventory', 'products', 'sales', 'purchase', 'parties', 'finance'] });

  const pA = await h.ok('POST', '/api/products', { sku: 'PO-A', name: '普通轻货A', unit: '个', cost: 0, price: 200 });
  const pB = await h.ok('POST', '/api/products', { sku: 'PO-B', name: '重型易碎品B', unit: '个', cost: 0, price: 200 });
  const pC = await h.ok('POST', '/api/products', { sku: 'PO-C', name: '已有库存品C', unit: '个', cost: 100, price: 200, stock: 10 });
  const sup = await h.ok('POST', '/api/suppliers', { name: '分摊测试供应商' });

  // 1) 2-line PO import: Line 1 freight=0, Line 2 freight=50 -> NO cross-line redistribution!
  const impPo = await h.ok('POST', '/api/stockdocs/import', {
    rows: [
      { doc: 'PO-LINE-1', date: '2026-12-17', dir: '采购', party: sup.name, sku: 'PO-A', qty: 10, unit: '个', price: 100, freight: 0 },
      { doc: '', date: '', dir: '', party: '', sku: 'PO-B', qty: 1, unit: '个', price: 10, freight: 50 },
    ],
  });
  const d1 = await h.ok('GET', '/api/data');
  const po = d1.data.purchases.find(x => x.no === impPo.numbers[0]);
  assert.equal(po.landedMethod, 'line');
  assert.equal(po.landedCost, 50);

  // Approve & receive PO into inventory -> pA cost MUST stay 100 (NOT 104.95!), pB cost MUST be 60 (10 + 50)
  if (po.status === '待审核') await h.ok('POST', `/api/orders/purchase/${po.id}/approve`, {});
  await h.ok('POST', `/api/orders/purchase/${po.id}/inbound`, {});
  const d2 = await h.ok('GET', '/api/data');
  assert.equal(d2.data.products.find(x => x.id === pA.id).cost, 100);
  assert.equal(d2.data.products.find(x => x.id === pB.id).cost, 60);

  // 2) Existing stock (10 @ 100) + inbound (10 @ 100 + 20 freight = 102) -> weighted cost = 101
  await h.ok('POST', '/api/stockdocs/import', {
    rows: [{ doc: 'IN-WAVG-1', date: '2026-12-17', dir: '入库', type: '采购入库', party: sup.name, sku: 'PO-C', qty: 10, unit: '个', price: 100, freight: 20 }],
  });
  const d3 = await h.ok('GET', '/api/data');
  assert.equal(d3.data.products.find(x => x.id === pC.id).cost, 101);
});

test('Deep Audit 4 (#73 mixed-currency payroll block, idempotent PHP refresh, no-FX block & #67 todo isolation)', async t => {
  const h = await start();
  t.after(() => h.close());
  await h.ok('PUT', '/api/settings', { modules: ['inventory', 'products', 'sales', 'purchase', 'parties', 'finance', 'hr'] });

  // 1) Without FX configured, creating PHP employee is blocked; invalid overseas ID chars blocked
  const noFx = await fetch(h.base + '/api/employees', {
    method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + h.token },
    body: JSON.stringify({ name: 'NoFx', position: '职员', nationality: '菲律宾', payCurrency: 'PHP', status: '在职' }),
  });
  assert.equal(noFx.status, 400);

  const badOverId = await fetch(h.base + '/api/employees', {
    method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + h.token },
    body: JSON.stringify({ name: 'BadId', position: '职员', nationality: '菲律宾', idCard: '!!@@##', status: '在职' }),
  });
  assert.equal(badOverId.status, 400);

  // 2) Enable FX, create 1 PHP employee, refresh payroll twice without specifying currency -> updates SAME record, no duplicate!
  await h.ok('PUT', '/api/settings', { currency: { purchase: 'CNY', sales: 'PHP', cnyToPhp: 8 } });
  const ePh = await h.ok('POST', '/api/employees', { name: 'Maria', position: '收银', nationality: '菲律宾', idCard: '4321-8765-2109-6543', payType: '日薪', payCycle: '周结', dailyWage: 500, status: '在职', joinDate: '2026-12-01' });
  await h.ok('POST', '/api/attendance', { empId: ePh.id, date: '2026-12-15', days: 5 });

  const pr1 = await h.ok('POST', '/api/payrolls/generate', { periodStart: '2026-12-11', periodEnd: '2026-12-17' });
  const pr2 = await h.ok('POST', '/api/payrolls/generate', { periodStart: '2026-12-11', periodEnd: '2026-12-17' });
  assert.equal(pr1.id, pr2.id);
  assert.equal(pr2.currency, 'PHP');

  // Deleting unpaid payroll allows clean regeneration
  await h.ok('DELETE', `/api/payrolls/${pr1.id}`);
  const pr3 = await h.ok('POST', '/api/payrolls/generate', { periodStart: '2026-12-11', periodEnd: '2026-12-17' });
  assert.equal(pr3.totalPay, 2500);

  // 3) Add CNY employee -> generating without currency filter MUST reject mixed currencies
  await h.ok('POST', '/api/employees', { name: '李经理', position: '经理', nationality: '中国大陆', payCurrency: 'CNY', salary: 9000, status: '在职', joinDate: '2026-12-01' });
  const mixed = await fetch(h.base + '/api/payrolls/generate', {
    method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + h.token },
    body: JSON.stringify({ month: '2026-12' }),
  });
  assert.equal(mixed.status, 400);
  assert.match((await mixed.json()).error || '', /多种工资币种/);

  // 4) Todo permission isolation (#67): staff cannot edit admin's personal todo, CAN edit team todo
  const privTd = await h.ok('POST', '/api/todos', { title: '管理员私密待办', scope: 'personal' });
  const teamTd = await h.ok('POST', '/api/todos', { title: '团队共享待办', scope: 'team' });
  const roles = await h.ok('GET', '/api/roles');
  const staffRole = roles.find(r => r.name !== '管理员') || roles[0];
  await h.ok('POST', '/api/users', { username: 'todo_staff', name: '普通待办员工', password: 'Password1!', roleId: staffRole.id });
  const sTok = (await h.ok('POST', '/api/login', { username: 'todo_staff', password: 'Password1!' })).token;

  const denyPriv = await fetch(h.base + `/api/todos/${privTd.id}`, {
    method: 'PUT', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + sTok },
    body: JSON.stringify({ title: '越权篡改' }),
  });
  assert.equal(denyPriv.status, 403);

  const allowTeam = await fetch(h.base + `/api/todos/${teamTd.id}`, {
    method: 'PUT', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + sTok },
    body: JSON.stringify({ note: '团队成员补充详情' }),
  });
  assert.equal(allowTeam.status, 200);
});

test('Deep Audit 5 (#61 custom cols all-hidden fallback & #72 voided repair excluded from AR)', () => {
  const startIdx = HTML.indexOf('function listColKey(key)');
  const endIdx = HTML.indexOf('\nfunction openListColCfg(', startIdx);
  const store = { 'listCols:u1:sales': { order: ['单号', '金额'], hidden: ['单号', '金额', '新增列'] } };
  const ctx = vm.createContext({ ME: { id: 'u1' }, LS: { get: (k, d) => (k in store ? store[k] : d) } });
  vm.runInContext(HTML.slice(startIdx, endIdx), ctx);

  // Even if saved config hid every column, resolveListCols guarantees >=1 visible column and appends newly added columns
  const cols = [{ t: '单号' }, { t: '金额' }, { t: '新增列' }];
  const res = [...ctx.resolveListCols('sales', cols).map(c => c.t)];
  assert.equal(res.length, 1);

  // #72 voided repair order must NOT count toward repairPartyDue
  const dueStart = HTML.indexOf('const repairUnpaid =');
  const dueEnd = HTML.indexOf('\nconst isSalesKind =', dueStart);
  const ctx2 = vm.createContext({
    db: {
      repairOrders: [
        { id: 'r1', customerId: 'c1', status: '已完工', totalAmount: 300, paid: 100 },
        { id: 'r2', customerId: 'c1', status: '已作废', totalAmount: 500, paid: 0 },
      ],
    },
    sum: (a, f) => a.reduce((s, x) => s + (+f(x) || 0), 0),
  });
  const { repairPartyDue } = vm.runInContext(HTML.slice(dueStart, dueEnd) + '; ({ repairPartyDue })', ctx2);
  assert.equal(repairPartyDue('c1'), 200);
  assert.equal(repairPartyDue(), 200);
});
