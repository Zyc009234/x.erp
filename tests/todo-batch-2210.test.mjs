import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { spawn } from 'node:child_process';

const ROOT = path.resolve(import.meta.dirname, '..');
const HTML = fs.readFileSync(path.join(ROOT, 'src/index.html'), 'utf8');

function extract(startMarker, endMarker) {
  const s = HTML.indexOf(startMarker);
  assert.ok(s >= 0, 'missing start marker: ' + startMarker);
  const e = HTML.indexOf(endMarker, s);
  assert.ok(e > s, 'missing end marker: ' + endMarker);
  return HTML.slice(s, e);
}

async function startServer() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xerp-2210-'));
  const port = 24000 + Math.floor(Math.random() * 10000);
  const child = spawn(process.execPath, [path.join(ROOT, 'src/server.js'), '--port', String(port), '--data', dir, '--host', '127.0.0.1'], {
    env: { ...process.env, TZ: 'Asia/Shanghai', XERP_NO_DEMO: '1' },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  let err = '';
  child.stderr.on('data', d => { err += d; });
  for (let i = 0; i < 60; i++) {
    try {
      const r = await fetch(`http://127.0.0.1:${port}/api/me`);
      if (r.status) return { port, dir, child, close: () => { child.kill(); fs.rmSync(dir, { recursive: true, force: true }); } };
    } catch {}
    await new Promise(r => setTimeout(r, 100));
  }
  child.kill();
  throw new Error('server failed to start: ' + err);
}

async function req(port, method, p, body, tok) {
  const headers = { 'Content-Type': 'application/json' };
  if (tok) headers.Authorization = 'Bearer ' + tok;
  const r = await fetch(`http://127.0.0.1:${port}${p}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text();
  let json = null;
  try { json = JSON.parse(text); } catch {}
  return { status: r.status, json, text };
}

test('#28 标签打印勾选读取 getState("products").sel，边界回退安全', () => {
  const prods = Array.from({ length: 10 }, (_, i) => ({
    id: 'p' + i, name: '商品' + i, sku: 'SKU' + i, barcode: 'BC' + i, spec: 'S' + i, stock: 5, price: 10, units: []
  }));
  let openedHtml = '';
  const uiState = { products: { sel: new Set(['p1', 'p3', 'p7']) } };
  const ctx = {
    db: { products: prods, settings: { company: '测试公司' } },
    lists: { products: { last: prods } }, // 注意：lists.products 上没有 sel！
    prefs: {},
    ME: { name: '管理员' },
    getState: k => uiState[k] || {},
    LABELS: { l4030: ['40×30mm', 40, 30] },
    seesPrice: () => true,
    today: () => '2026-12-12',
    esc: s => String(s ?? ''),
    modalHead: t => `<h3>${t}</h3>`,
    encodeBarcode: () => '101',
    toast: () => {},
    ic: () => '',
    openModal: html => { openedHtml = html; },
    $: () => ({ onchange: null, oninput: null, onclick: null, value: '1', checked: true, style: {}, innerHTML: '', textContent: '', querySelectorAll: () => [] }),
    $$: () => [],
    document: { querySelectorAll: () => [] },
    LS: { set: () => {} }
  };
  vm.createContext(ctx);
  // 只执行 labelOpen 到 openModal 之前并截断后续 DOM 绑定
  const fnSrc = extract('function labelOpen() {', 'function printLabels(');
  vm.runInContext(fnSrc, ctx);

  // 1) 勾选 3 个商品
  try { ctx.labelOpen(); } catch {}
  assert.match(openedHtml, /商品（3 个，来自商品列表已勾选）/);
  assert.ok(openedHtml.includes('data-pid="p1"'));
  assert.ok(openedHtml.includes('data-pid="p3"'));
  assert.ok(openedHtml.includes('data-pid="p7"'));
  assert.ok(!openedHtml.includes('data-pid="p0"'));

  // 2) 清空勾选 → 回退到当前筛选全部 10 个
  uiState.products.sel.clear();
  openedHtml = '';
  try { ctx.labelOpen(); } catch {}
  assert.match(openedHtml, /商品（10 个，来自商品列表当前筛选）/);

  // 3) 勾选了已不存在的失效 ID → 安全回退到当前筛选
  uiState.products.sel = new Set(['deleted-id']);
  openedHtml = '';
  try { ctx.labelOpen(); } catch {}
  assert.match(openedHtml, /商品（10 个，来自商品列表当前筛选）/);
});

test('#19 维修领料弹窗刷新商品、显示编码规格、接 searchableSelect、提示序列号隐藏', () => {
  const snippet = extract("if ($('#rpAddPart')) $('#rpAddPart').onclick =", "if ($('#rpPayBtn'))");
  assert.match(snippet, /async\s*\(\)\s*=>/);
  assert.match(snippet, /await reload\(\)/);
  assert.match(snippet, /p\.sku\s*\?/);
  assert.match(snippet, /p\.spec\s*\?/);
  assert.match(snippet, /searchableSelect\('rpPartSel'/);
  assert.match(snippet, /已隐藏 \$\{serialCnt\} 个序列号商品/);
});

test('#21 & #22 & #23 粮食未确认销售不计入收入、对账去车牌按公司汇总、客户对账整合确认单与汇总结算', () => {
  const ctx = {
    db: {
      products: [{ id: 'gp1', name: '玉米', sku: 'YM01', spec: '一级', unit: 'kg', price: 2 }],
      customers: [{ id: 'c1', name: '丰收粮贸', openingBalance: 0 }],
      suppliers: [{ id: 's1', name: '丰收粮贸', openingBalance: 0 }],
      sales: [], purchases: [], salesReturns: [], purchaseReturns: [],
      finance: [], partyPayments: [],
      stockDocs: [
        { id: 'sd1', no: 'RK001', dir: 'in', type: '农产品收购', date: '2026-12-10', party: '丰收粮贸', srcOrderKind: 'grain', status: '正常', items: [{ productId: 'gp1', qty: 1000, price: 2, unit: 'kg' }] },
        { id: 'sd2', no: 'RK002', dir: 'in', type: '农产品收购', date: '2026-12-11', party: '丰收粮贸 (鲁A11111)', srcOrderKind: 'grain', status: '正常', items: [{ productId: 'gp1', qty: 500, price: 2, unit: 'kg' }] },
        { id: 'sd3', no: 'CK001', dir: 'out', type: '销售出库', date: '2026-12-12', party: '丰收粮贸 · 鲁B22222', srcOrderKind: 'grain', status: '正常', items: [{ productId: 'gp1', qty: 800, price: 2, sale: 2.5, unit: 'kg' }] }
      ],
      grainDocs: [
        { id: 'gIn1', no: 'SL001', dir: 'in', status: '正常', date: '2026-12-10', partyType: 'supplier', partyId: 's1', farmerName: '丰收粮贸', productName: '玉米', netWeight: 1000, unit: 'kg', totalAmount: 2000, paid: 500 },
        { id: 'gOut1', no: 'SC001', dir: 'out', status: '正常', date: '2026-12-11', partyType: 'customer', partyId: 'c1', farmerName: '丰收粮贸', productName: '玉米', netWeight: 800, unit: 'kg', totalAmount: 2000, paid: 0 },
        { id: 'gOut2', no: 'SC002', dir: 'out', status: '正常', date: '2026-12-12', partyType: 'customer', partyId: 'c1', farmerName: '丰收粮贸', productName: '玉米', netWeight: 500, unit: 'kg', totalAmount: 1500, paid: 0 },
        { id: 'gOutPend', no: 'SC003', dir: 'out', status: '待确认', date: '2026-12-12', partyType: 'customer', partyId: 'c1', farmerName: '丰收粮贸', productName: '玉米', netWeight: 300, unit: 'kg', totalAmount: 900, paid: 0 },
        { id: 'gOutVoid', no: 'SC004', dir: 'out', status: '已作废', date: '2026-12-12', partyType: 'customer', partyId: 'c1', farmerName: '丰收粮贸', productName: '玉米', netWeight: 200, unit: 'kg', totalAmount: 600, paid: 0 }
      ],
      grainConfirmations: [
        { id: 'gc1', no: 'QR001', outDocId: 'gOut1', outDocNo: 'SC001', status: '已审核', date: '2026-12-12', customerId: 'c1', customerName: '丰收粮贸', productName: '玉米', stationWeight: 780, unit: 'kg', totalAmount: 1950 }
      ],
      grainSettlements: [
        { id: 'gs1', no: 'JS001', status: '已审核', date: '2026-12-12', partyName: '丰收粮贸', title: '丰收粮贸 12月汇总结算', payableAmount: 1950, paid: 1000 }
      ]
    },
    ui: { stBy: 'sale', stDateBy: 'order' },
    ORD: {
      sales: { db: 'sales', party: 'customers', partyKey: 'customerId', doc: '销售单', payWord: '收款' },
      purchase: { db: 'purchases', party: 'suppliers', partyKey: 'supplierId', doc: '采购单', payWord: '付款' },
      salesReturn: { db: 'salesReturns', partyKey: 'customerId', doc: '销售退货' },
      purchaseReturn: { db: 'purchaseReturns', partyKey: 'supplierId', doc: '采购退货' }
    },
    sum: (arr, fn) => arr.reduce((a, x) => a + (+fn(x) || 0), 0),
    uniq: arr => [...new Set(arr)],
    byId: (arr, id) => arr.find(x => x.id === id),
    prodOf: id => ({ id, name: '玉米', spec: '一级', unit: 'kg', price: 2 }),
    linePrice: i => i.price,
    saleItem: i => ({ ...i, price: i.sale }),
    lineQty: i => i.qty,
    lineUnit: (i, p) => i.unit || p.unit,
    salesCurrency: () => 'CNY',
    currencyFor: () => 'CNY',
    convertCurrency: n => +n || 0,
    can: () => true,
    orderTotal: () => 0,
    acctName: () => '现金',
    ppAllocs: () => [],
    ppRemaining: () => 0,
    snText: () => '',
    esc: s => String(s ?? ''),
    money: n => '¥' + (+n || 0).toFixed(2),
    num: n => String(+n || 0),
    unpaidOf: () => 0,
    retUnpaid: () => 0
  };
  vm.createContext(ctx);
  vm.runInContext(extract('const unappliedParty =', 'const isSalesKind ='), ctx);
  vm.runInContext(extract('function normPartyName(o)', 'function pageStatement()'), ctx);
  vm.runInContext(extract('function statementHtml(', 'function stPrint()'), ctx);
  vm.runInContext(extract('function grainConfirmedSales(', 'function pageAgri()'), ctx);

  // #21: 只有 gOut1 有已审核确认单 QR001（1950元）；gOut2 无确认单、gOutPend 待确认，均不计入已确认收入；gOutVoid 已作废不计
  const cs = ctx.grainConfirmedSales(ctx.db.grainDocs.filter(o => o.dir === 'out'), ctx.db.grainConfirmations);
  assert.equal(cs.confirmedAmt, 1950);
  assert.equal(cs.confirmedCount, 1);
  assert.equal(cs.pendingCount, 2);

  // #22: grainPartyEntries 对已确认的 gOut1 采用确认单金额 1950 且带 confirmNo='QR001'
  const cEntries = ctx.grainPartyEntries('customers', 'c1');
  const e1 = cEntries.find(x => x.id === 'gOut1');
  const e2 = cEntries.find(x => x.id === 'gOut2');
  assert.equal(e1.amount, 1950);
  assert.equal(e1.confirmed, true);
  assert.equal(e1.confirmNo, 'QR001');
  assert.equal(e2.confirmed, false);

  // #23: normPartyName 把历史带车牌的库存单和标准库存单全部合并到 '丰收粮贸'
  assert.equal(ctx.normPartyName(ctx.db.stockDocs[0]), '丰收粮贸');
  assert.equal(ctx.normPartyName(ctx.db.stockDocs[1]), '丰收粮贸');
  assert.equal(ctx.normPartyName(ctx.db.stockDocs[2]), '丰收粮贸');
  const st = ctx.statementData('丰收粮贸', '2026-12-01', '2026-12-31', 'sale', 'order');
  assert.equal(st.lines.length, 3);

  // #22: statementHtml 包含粮食业务对账与汇总结算（收购入库单 + 销售确认单 + 汇总结算单）
  const html = ctx.statementHtml('丰收粮贸', '2026-12-01', '2026-12-31', true, false);
  assert.match(html, /粮食业务对账与汇总结算/);
  assert.match(html, /SL001/);
  assert.match(html, /QR001/);
  assert.match(html, /JS001/);
});

test('端到端集成测试：#20 批量考勤+工资表身份证、#23 粮食单纯公司名、#24 附件重命名、#25 幂等防连点、#26 作废粮食单删除、#27 过期批次销售开关、#29 财务多币种记账', async () => {
  const srv = await startServer();
  try {
    const login = await req(srv.port, 'POST', '/api/login', { username: 'admin', password: 'admin123' });
    assert.equal(login.status, 200);
    const tok = login.json.token;

    // 启用全部模块（含 hr、agri、finance、products、parties）
    const modRes = await req(srv.port, 'PUT', '/api/settings', {
      modules: ['products', 'parties', 'sales', 'purchase', 'inventory', 'finance', 'hr', 'agri', 'repair'],
      agriApproval: { farm: false, grain: false }
    }, tok);
    assert.equal(modRes.status, 200);
    await req(srv.port, 'PUT', '/api/agri-approval', { farm: false, grain: false }, tok);

    // ===== #20 人事批量考勤打卡 + 工资表显示身份证号 =====
    const emp1 = (await req(srv.port, 'POST', '/api/employees', { name: '张三', phone: '13800001111', dept: '生产部', position: '操作工', salary: 5000, idCard: '110101199001011234', status: '在职', joinDate: '2026-01-01' }, tok)).json;
    const emp2 = (await req(srv.port, 'POST', '/api/employees', { name: '李四', phone: '13800002222', dept: '生产部', position: '技工', salary: 6000, idCard: '110101199202025678', status: '在职', joinDate: '2026-01-01' }, tok)).json;

    // 边界：空列表报错
    assert.equal((await req(srv.port, 'POST', '/api/attendance/batch', { date: '2026-12-10', items: [] }, tok)).status, 400);
    // 边界：含无效员工 ID 整批回滚不写脏数据
    assert.equal((await req(srv.port, 'POST', '/api/attendance/batch', { date: '2026-12-10', items: [{ empId: emp1.id, days: 1 }, { empId: 'no-such-emp', days: 1 }] }, tok)).status, 400);

    // 正常批量打卡 + 单独调整李四加班费
    const batchRes = await req(srv.port, 'POST', '/api/attendance/batch', {
      date: '2026-12-10',
      items: [
        { empId: emp1.id, days: 1, overtime: 0, note: '正常出勤' },
        { empId: emp2.id, days: 1, overtime: 150, note: '加班2小时' }
      ]
    }, tok);
    assert.equal(batchRes.status, 200);
    assert.equal(batchRes.json.count, 2);

    // 生成工资表并验证 idCard 字段
    const payRes = await req(srv.port, 'POST', '/api/payrolls/generate', { month: '2026-12' }, tok);
    assert.equal(payRes.status, 200);
    const p1 = payRes.json.items.find(x => x.empId === emp1.id);
    const p2 = payRes.json.items.find(x => x.empId === emp2.id);
    assert.equal(p1.idCard, '110101199001011234');
    assert.equal(p2.idCard, '110101199202025678');
    assert.equal(p2.overtime, 150);

    // ===== #27 过期批次允许销售（开关默认关闭，开启后允许销售且 FEFO 优先未过期） =====
    const bProd = (await req(srv.port, 'POST', '/api/products', { name: '墨盒HP803', sku: 'INK803', unit: '个', price: 99, cost: 50, batch: true }, tok)).json;
    const in1 = await req(srv.port, 'POST', '/api/stockdocs', {
      idempotencyKey: 'sd-in-batch-0001',
      dir: 'in', type: '采购入库', date: '2026-12-10', party: '耗材供应商',
      items: [
        { productId: bProd.id, qty: 5, price: 50, batchNo: 'EXP-OLD', expDate: '2025-01-01' },
        { productId: bProd.id, qty: 3, price: 50, batchNo: 'VALID-NEW', expDate: '2027-12-31' }
      ]
    }, tok);
    assert.equal(in1.status, 200, in1.text);
    const data1 = (await req(srv.port, 'GET', '/api/data', undefined, tok)).json.data;
    const expBatch = data1.batches.find(b => b.no === 'EXP-OLD');
    assert.ok(expBatch);

    // 默认关：指定过期批次销售出库被拒 409
    const rej1 = await req(srv.port, 'POST', '/api/stockdocs', {
      idempotencyKey: 'sd-out-rej-0001',
      dir: 'out', type: '销售出库', date: '2026-12-12', party: '零售客户',
      items: [{ productId: bProd.id, qty: 2, sale: 40, preferBatch: { id: expBatch.id } }]
    }, tok);
    assert.equal(rej1.status, 409);

    // 默认关：需求 4 个超过未过期库存 3 个被拒 409
    const rej2 = await req(srv.port, 'POST', '/api/stockdocs', {
      idempotencyKey: 'sd-out-rej-0002',
      dir: 'out', type: '销售出库', date: '2026-12-12', party: '零售客户',
      items: [{ productId: bProd.id, qty: 4, sale: 80 }]
    }, tok);
    assert.equal(rej2.status, 409);

    // 开启允许销售过期批次
    const setExpOn = await req(srv.port, 'PUT', '/api/settings', { allowExpiredBatchSale: true }, tok);
    assert.equal(setExpOn.status, 200);

    // 开启后：指定过期批次以折价 40 元销售成功，且带 expired: true 标记
    const okExp = await req(srv.port, 'POST', '/api/stockdocs', {
      idempotencyKey: 'sd-out-ok-0001',
      dir: 'out', type: '销售出库', date: '2026-12-12', party: '零售客户',
      items: [{ productId: bProd.id, qty: 2, sale: 40, preferBatch: { id: expBatch.id } }]
    }, tok);
    assert.equal(okExp.status, 200);
    assert.equal(okExp.json.items[0].batches[0].no, 'EXP-OLD');
    assert.equal(okExp.json.items[0].batches[0].expired, true);

    // 开启后：自动 FEFO 需求 4 个，应优先扣未过期 VALID-NEW(3)，不足部分再扣过期 EXP-OLD(1)
    const okFefo = await req(srv.port, 'POST', '/api/stockdocs', {
      idempotencyKey: 'sd-out-ok-0002',
      dir: 'out', type: '销售出库', date: '2026-12-12', party: '零售客户',
      items: [{ productId: bProd.id, qty: 4, sale: 70 }]
    }, tok);
    assert.equal(okFefo.status, 200);
    const allocs = okFefo.json.items[0].batches;
    assert.equal(allocs[0].no, 'VALID-NEW');
    assert.equal(allocs[0].qty, 3);
    assert.equal(allocs[1].no, 'EXP-OLD');
    assert.equal(allocs[1].qty, 1);
    assert.equal(allocs[1].expired, true);

    // 关闭开关后再次拦截剩余过期批次
    await req(srv.port, 'PUT', '/api/settings', { allowExpiredBatchSale: false }, tok);
    const rej3 = await req(srv.port, 'POST', '/api/stockdocs', {
      idempotencyKey: 'sd-out-rej-0003',
      dir: 'out', type: '销售出库', date: '2026-12-12', party: '零售客户',
      items: [{ productId: bProd.id, qty: 1, sale: 30 }]
    }, tok);
    assert.equal(rej3.status, 409);

    // ===== #29 财务记一笔支持菲律宾比索（PHP）与人民币（CNY） =====
    // 未配汇率前记 PHP 应提示先配汇率
    const phpNoRate = await req(srv.port, 'POST', '/api/finance', {
      type: 'expense', category: '房租', currency: 'PHP', amount: 800, date: '2026-12-12', note: '马尼拉店租'
    }, tok);
    assert.equal(phpNoRate.status, 400);
    // 非法币种被拒
    const badCur = await req(srv.port, 'POST', '/api/finance', {
      type: 'expense', category: '房租', currency: 'XYZ', amount: 100, date: '2026-12-12'
    }, tok);
    assert.equal(badCur.status, 400);
    // 配好 CNY->PHP 汇率后，收入/支出均支持 PHP，且可编辑切换币种
    await req(srv.port, 'PUT', '/api/settings', { currency: { purchase: 'CNY', sales: 'PHP', cnyToPhp: 8 } }, tok);
    const phpExp = await req(srv.port, 'POST', '/api/finance', {
      type: 'expense', category: '房租', currency: 'PHP', amount: 800, date: '2026-12-12', note: '马尼拉店租'
    }, tok);
    assert.equal(phpExp.status, 200);
    assert.equal(phpExp.json.currency, 'PHP');
    const phpInc = await req(srv.port, 'POST', '/api/finance', {
      type: 'income', category: '其他收入', currency: 'PHP', amount: 1600, date: '2026-12-12', note: '当地杂项收入'
    }, tok);
    assert.equal(phpInc.status, 200);
    assert.equal(phpInc.json.currency, 'PHP');
    const phpEdit = await req(srv.port, 'PUT', `/api/finance/${phpInc.json.id}`, {
      type: 'income', category: '其他收入', currency: 'CNY', amount: 200, date: '2026-12-12', note: '改为人民币'
    }, tok);
    assert.equal(phpEdit.status, 200);
    assert.equal(phpEdit.json.currency, 'CNY');

    // ===== #23 粮食入库单 stockDoc.party 不拼车牌 + #25 幂等防连点 + #26 已作废粮食单支持删除 + #24 附件重命名 =====
    const gProd = (await req(srv.port, 'POST', '/api/products', { name: '黄玉米', sku: 'CORN01', unit: 'kg', price: 2.6, cost: 2.0 }, tok)).json;
    const gPayload = {
      idempotencyKey: 'grain-idem-key-00001',
      dir: 'in', date: '2026-12-12', productId: gProd.id,
      farmerName: '宏发粮站', plateNo: '鲁A88888',
      grossWeight: 10000, tareWeight: 2000, moisture: 14, stdMoisture: 14, impurity: 0,
      unitPrice: 2.0
    };
    const g1 = await req(srv.port, 'POST', '/api/graindocs', gPayload, tok);
    assert.equal(g1.status, 200);
    // #25 连点重发相同 idempotencyKey 返回同一单据，不重复建单
    const g1Dup = await req(srv.port, 'POST', '/api/graindocs', gPayload, tok);
    assert.equal(g1Dup.status, 200);
    assert.equal(g1Dup.json.id, g1.json.id);
    assert.equal(g1Dup.json.no, g1.json.no);
    // 相同 key 不同内容报 409 冲突
    const g1Conflict = await req(srv.port, 'POST', '/api/graindocs', { ...gPayload, grossWeight: 12000 }, tok);
    assert.equal(g1Conflict.status, 409);

    // #23 验证生成的 stockDoc.party 是纯公司名 '宏发粮站'，不含车牌
    const dataG = (await req(srv.port, 'GET', '/api/data', undefined, tok)).json.data;
    const linkedSd = dataG.stockDocs.find(d => d.id === g1.json.stockDocId);
    assert.equal(linkedSd.party, '宏发粮站');
    assert.equal(linkedSd.plateNo, '鲁A88888');
    assert.match(linkedSd.remark, /鲁A88888/);

    // #25 车辆运输单幂等防连点
    const trPayload = { idempotencyKey: 'trans-idem-key-00001', date: '2026-12-12', docKind: 'in', plateNo: '鲁A88888', feeMode: '按趟', unitFee: 500 };
    const t1 = await req(srv.port, 'POST', '/api/grain-transports', trPayload, tok);
    assert.equal(t1.status, 200);
    const t1Dup = await req(srv.port, 'POST', '/api/grain-transports', trPayload, tok);
    assert.equal(t1Dup.status, 200);
    assert.equal(t1Dup.json.id, t1.json.id);

    // #24 单据附件重命名
    const png1x1 = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
    const upRes = await req(srv.port, 'POST', `/api/document-files/grainDocs/${g1.json.id}`, {
      idempotencyKey: 'upload-idem-key-0001',
      files: [{ name: 'IMG_001.png', data: png1x1 }]
    }, tok);
    assert.equal(upRes.status, 200);
    const fileId = upRes.json[0].id;
    // 重命名不带后缀 → 自动保留原 .png 后缀
    const ren1 = await req(srv.port, 'PUT', `/api/document-files/grainDocs/${g1.json.id}/${fileId}`, { name: '地磅单正面' }, tok);
    assert.equal(ren1.status, 200);
    assert.equal(ren1.json.name, '地磅单正面.png');
    // 重命名带后缀 → 保留用户输入的后缀
    const ren2 = await req(srv.port, 'PUT', `/api/document-files/grainDocs/${g1.json.id}/${fileId}`, { name: '签收凭证.jpg' }, tok);
    assert.equal(ren2.status, 200);
    assert.equal(ren2.json.name, '签收凭证.jpg');
    // 边界：空名称被拒 400
    assert.equal((await req(srv.port, 'PUT', `/api/document-files/grainDocs/${g1.json.id}/${fileId}`, { name: '   ' }, tok)).status, 400);

    // #26 粮食板块已作废单据支持删除
    // 正常单据直接删除被拒 409
    assert.equal((await req(srv.port, 'DELETE', `/api/graindocs/${g1.json.id}`, undefined, tok)).status, 409);
    // 先作废
    assert.equal((await req(srv.port, 'POST', `/api/graindocs/${g1.json.id}/void`, { reason: '测试作废' }, tok)).status, 200);
    // 作废后可删除
    const delG = await req(srv.port, 'DELETE', `/api/graindocs/${g1.json.id}`, undefined, tok);
    assert.equal(delG.status, 200);
    // 再次删除返回 404
    assert.equal((await req(srv.port, 'DELETE', `/api/graindocs/${g1.json.id}`, undefined, tok)).status, 404);
  } finally {
    srv.close();
  }
});
