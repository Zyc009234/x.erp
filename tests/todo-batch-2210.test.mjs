import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import {setup, day, key} from './helpers/audit-v2182.mjs';
import {DatabaseSync} from 'node:sqlite';
const ROOT = path.resolve(import.meta.dirname, '..');
const HTML = fs.readFileSync(path.join(ROOT, 'src/index.html'), 'utf8');

function extract(startMarker, endMarker) {
  const s = HTML.indexOf(startMarker);
  assert.ok(s >= 0, 'missing start marker: ' + startMarker);
  const e = HTML.indexOf(endMarker, s);
  assert.ok(e > s, 'missing end marker: ' + endMarker);
  return HTML.slice(s, e);
}


async function fixture(t, approval=false) {
  const h=await setup(t,false);
  await h.ok('PUT','/api/settings',{modules:['inventory','products','sales','purchase','parties','finance','agri','hr','repairs'],
    agriApproval:{farm:approval,grain:approval},docApprove:{in:false,out:false}});
  h.post=(path,body={},token)=>h.ok('POST','/api/'+path,body,token);
  h.put=(path,body)=>h.ok('PUT','/api/'+path,body);
  h.grain=async (fields={})=>{
    h.corn??=await h.product({name:'玉米',sku:'CORN',unit:'kg',stock:10000});
    return h.post('graindocs',{date:day(),idempotencyKey:key(),dir:'in',productId:h.corn.id,farmerName:'甲厂',grossWeight:1000,tareWeight:100,unitPrice:2,...fields});
  };
  h.req=async(method,url,body)=>{const r=await h.admin(method,url,body);return {status:r.status,json:r.data,text:JSON.stringify(r.data)}};
  return h;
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
    labelStyle:()=>'', labelHtml:()=>'', computeLabelLayout:()=>({issues:[]}), sum:()=>0,
    $: () => ({closest:()=>({addEventListener(){}}), onchange: null, oninput: null, onclick: null, value: '1', checked: true, style: {}, innerHTML: '', textContent: '', querySelectorAll: () => [] }),
    $$: () => [],
    document: { querySelectorAll: () => [] },
    LS: { set: () => {} }
  };
  vm.createContext(ctx);
  // 执行完整弹窗初始化，预览使用轻量布局替身。
  const fnSrc = extract('function labelOpen() {', 'function printLabels(');
  vm.runInContext(fnSrc, ctx);

  // 1) 勾选 3 个商品
  ctx.labelOpen();
  assert.match(openedHtml, /商品（3 个，来自商品列表已勾选）/);
  assert.ok(openedHtml.includes('data-pid="p1"'));
  assert.ok(openedHtml.includes('data-pid="p3"'));
  assert.ok(openedHtml.includes('data-pid="p7"'));
  assert.ok(!openedHtml.includes('data-pid="p0"'));

  // 2) 清空勾选 → 回退到当前筛选全部 10 个
  uiState.products.sel.clear();
  openedHtml = '';
  ctx.labelOpen();
  assert.match(openedHtml, /商品（10 个，来自商品列表当前筛选）/);

  // 3) 勾选了已不存在的失效 ID → 安全回退到当前筛选
  uiState.products.sel = new Set(['deleted-id']);
  openedHtml = '';
  ctx.labelOpen();
  assert.match(openedHtml, /商品（10 个，来自商品列表当前筛选）/);
});

test('#19 旧快照、刷新失败、切换搜索、无匹配、重新选择及实际扣库',async t=>{
  const h=await fixture(t);
  const old=await h.product({sku:'OLD',name:'旧配件',stock:8});
  const o=await h.post('repairs',{date:day(),deviceName:'设备'});
  const stale=await h.data();
  const part=await h.product({sku:'NEW',name:'新配件',spec:'12mm',price:18,stock:3});
  await h.product({sku:'SN',name:'序列号配件',stock:0,serial:true});
  const add={}, ok={}, price={}, warranty={};
  let input, hint, modal, error, offline=true;
  const select={value:'',before(el){input=el},after(el){hint=el},
    addEventListener(k,fn){this[k]=fn}, dispatchEvent(e){this[e.type]()}};
  const ctx=vm.createContext({db:stale,o,Event,esc:String,whQty:(p,w)=>p.wh[w]||0,META:{defaultWh:'w1'},money:String,salesCurrency:()=>'CNY',
    $:s=>s==='#rpAddPart'?add:ok,
    document:{createElement:()=>({style:{},setAttribute(){}}),getElementById:()=>select,
      querySelector:s=>s.includes('price')?price:s.includes('warranty')?warranty:select},
    formModal:m=>{modal=m;select.options=m.fields[0].opts.map(([value,textContent])=>({value,textContent}))},
    byId:(a,id)=>a.find(x=>x.id===id),toast:m=>{error=m},
    reload:async()=>{if(offline)throw Error('offline');ctx.db=await h.data()},
    approvePayload:()=>({}),mutate:async(method,url,b)=>{await h.ok(method,url,b)}
  });
  vm.runInContext(extract('function searchableSelect(', 'function invModal(')+
    extract("if ($('#rpAddPart')) $('#rpAddPart').onclick =", "if ($('#rpPayBtn'))"),ctx);
  await add.onclick();assert.match(error,/刷新商品失败/);assert.equal(modal,undefined);assert.equal(add.disabled,false);
  offline=false;await add.onclick();
  assert.match(hint.textContent,/已隐藏 1 个序列号商品/);
  assert.equal(modal.data.productId,'');assert.equal(ok.disabled,true);
  assert.equal(select.options.length,3);
  select.value=old.id;select.change();
  input.value='NEW';input.oninput();assert.equal(select.value,'');assert.equal(price.value,'');
  assert.match(select.innerHTML,/NEW.*新配件.*12mm/);assert.doesNotMatch(select.innerHTML,/OLD/);
  assert.equal(ok.disabled,true);
  select.value=part.id;select.change();assert.equal(price.value,18);
  input.value='不存在';input.oninput();assert.equal(ok.disabled,true);assert.equal(select.value,'');
  assert.match(select.innerHTML,/没有匹配/);
  input.value='12mm';input.oninput();select.value=part.id;select.change();
  assert.equal(ok.disabled,false);
  await modal.onSubmit({productId:select.value,qty:1,price:price.value});
  const db=await h.data();
  assert.equal(db.products.find(p=>p.id===part.id).stock,2);
  assert.equal(db.products.find(p=>p.id===old.id).stock,8);
});

test('#19、26 英文实际拼接提示说明序列号限制和不可逆删除',async()=>{
  const {default:create}=await import('../src/vendor/i18n.js');
  const i18n=create({catalog:JSON.parse(fs.readFileSync(path.join(ROOT,'src/vendor/i18n-en.json'),'utf8'))});
  await i18n.setLanguage('en');
  const hidden=i18n.text('已隐藏 3 个序列号商品（维修领料暂不支持序列号商品）');
  assert.match(hidden,/Serialized products cannot be issued for repairs/);
  const warning=i18n.text('确定永久删除已作废的粮食单据「G01」？关联的作废库存单和附件也将删除。此操作不可恢复。');
  assert.match(warning,/attachments will also be deleted/);assert.match(warning,/cannot be undone/);
  assert.doesNotMatch(warning,/Dellete|collars|[\u4e00-\u9fff]/);
  assert.match(i18n.text('该单据存在结算记录，不能删除'),/Cannot delete/);
});

function grainUI(data) {
  const ctx = {
    db: {
      products: [{ id: 'gp1', name: '玉米', sku: 'YM01', spec: '一级', unit: 'kg', price: 2 }],
      customers: [{ id: 'c1', name: '丰收粮贸', openingBalance: 0 }],
      suppliers: [{ id: 's1', name: '丰收粮贸', openingBalance: 0 }],
      sales: [], purchases: [], salesReturns: [], purchaseReturns: [],
      finance: [], partyPayments: [],
      stockDocs: [
        { id: 'sd1', no: 'RK001', dir: 'in', type: '农产品收购', date: '2026-12-10', party: '丰收粮贸', srcOrderKind: 'grain', status: '正常', items: [{ productId: 'gp1', qty: 1000, price: 2, unit: 'kg' }] },
        { id: 'sd2', no: 'RK002', dir: 'in', type: '农产品收购', date: '2026-12-11', party: '丰收粮贸 (鲁A11111)', plateNo:'鲁A11111', srcOrderKind: 'grain', status: '正常', items: [{ productId: 'gp1', qty: 500, price: 2, unit: 'kg' }] },
        { id: 'sd3', no: 'CK001', dir: 'out', type: '销售出库', date: '2026-12-12', party: '丰收粮贸 · 鲁B22222', plateNo:'鲁B22222', srcOrderKind: 'grain', status: '正常', items: [{ productId: 'gp1', qty: 800, price: 2, sale: 2.5, unit: 'kg' }] }
      ],
      grainDocs: [
        { id: 'gIn1', no: 'SL001', dir: 'in', status: '正常', date: '2026-12-10', partyType: 'supplier', partyId: 's1', farmerName: '丰收粮贸', productName: '玉米', netWeight: 1000, unit: 'kg', totalAmount: 2000, paid: 500 },
        { id: 'gOut1', no: 'SC001', dir: 'out', status: '正常', date: '2026-12-11', partyType: 'customer', partyId: 'c1', farmerName: '丰收粮贸', productName: '玉米', netWeight: 800, unit: 'kg', totalAmount: 2000, paid: 0 },
        { id: 'gOut2', no: 'SC002', dir: 'out', status: '正常', date: '2026-12-12', partyType: 'customer', partyId: 'c1', farmerName: '丰收粮贸', productName: '玉米', netWeight: 500, unit: 'kg', totalAmount: 1500, paid: 0 },
        { id: 'gOutPend', no: 'SC003', dir: 'out', status: '待确认', date: '2026-12-12', partyType: 'customer', partyId: 'c1', farmerName: '丰收粮贸', productName: '玉米', netWeight: 300, unit: 'kg', totalAmount: 900, paid: 0 },
        { id: 'gOutVoid', no: 'SC004', dir: 'out', status: '已作废', date: '2026-12-12', partyType: 'customer', partyId: 'c1', farmerName: '丰收粮贸', productName: '玉米', netWeight: 200, unit: 'kg', totalAmount: 600, paid: 0 }
      ],
      grainConfirmations: [
        { id: 'gc1', no: 'QR001', outDocId: 'gOut1', outDocNo: 'SC001', status: '已审核', date: '2026-12-12', confirmType:'station', customerName: '丰收粮贸', productName: '玉米', stationWeight: 780, unit: 'kg', totalAmount: 1950 }
      ],
      grainSettlements: [
        { id: 'gs1', no: 'JS001', status: '已审核', date: '2026-12-12', dir:'out',docIds:['gOut1'],confirmationIds:['gc1'], title:'粮站销售汇总结算单（1笔）',totalAmount:1950, paid:0 }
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
  if (data) ctx.db=data;
  vm.runInContext(extract('function stExport()', '/* ---------- 序列号查询'),ctx);
  return ctx;
}
test('#21 确认收入与未确认车数',()=>{
  const ctx=grainUI();

  // #21: 只有 gOut1 有已审核确认单 QR001（1950元）；gOut2 无确认单、gOutPend 待确认，均不计入已确认收入；gOutVoid 已作废不计
  const cs = ctx.grainLedger().kpi;
  assert.equal(cs.confirmedAmt, 1950);
  assert.equal(ctx.grainLedger().station.size,1);
  assert.equal(cs.pendingCount, 2);

});
test('#22 确认销售往来金额',()=>{
  const ctx=grainUI();
  // #22: grainPartyEntries 对已确认的 gOut1 采用确认单金额 1950 且带 confirmNo='QR001'
  const cEntries = ctx.grainPartyEntries('customers', 'c1');
  const e1 = cEntries.find(x => x.id === 'gOut1');
  const e2 = cEntries.find(x => x.id === 'gOut2');
  assert.equal(e1.amount, 1950);
  assert.equal(e1.confirmed, true);
  assert.equal(e1.confirmNo, 'QR001');
  assert.equal(e2.confirmed, false);

});
test('#23 真实车牌后缀和普通公司名称',()=>{
  const ctx=grainUI();
  // #23: normPartyName 把历史带车牌的库存单和标准库存单全部合并到 '丰收粮贸'
  assert.equal(ctx.normPartyName(ctx.db.stockDocs[0]), '丰收粮贸');
  assert.equal(ctx.normPartyName(ctx.db.stockDocs[1]), '丰收粮贸');
  assert.equal(ctx.normPartyName(ctx.db.stockDocs[2]), '丰收粮贸');
  const st = ctx.statementData('丰收粮贸', '2026-12-01', '2026-12-31', 'sale', 'order');
  assert.equal(st.lines.length, 3);

});
test('#22 对账页面合并原单、确认和结算',()=>{
  const ctx=grainUI();
  // #22: statementHtml 包含粮食业务对账与汇总结算（收购入库单 + 销售确认单 + 汇总结算单）
  const html = ctx.statementHtml('丰收粮贸', '2026-12-01', '2026-12-31', true, false);
  assert.match(html, /粮食业务对账与汇总结算/);
  assert.match(html, /SL001/);
  assert.match(html, /QR001/);
  assert.match(html, /JS001/);
});


test('#20 批量考勤及工资表', async t=>{
  const {req}=await fixture(t);
  // ===== #20 人事批量考勤打卡 + 工资表显示身份证号 =====
  const emp1 = (await req('POST', '/api/employees', { name: '张三', phone: '13800001111', dept: '生产部', position: '操作工', salary: 5000, idCard: '110101199001011234', status: '在职', joinDate: day() })).json;
  const emp2 = (await req('POST', '/api/employees', { name: '李四', phone: '13800002222', dept: '生产部', position: '技工', salary: 6000, idCard: '110101199202025678', status: '在职', joinDate: day() })).json;

  // 边界：空列表报错
  assert.equal((await req('POST', '/api/attendance/batch', { date: day(), items: [] })).status, 400);
  // 边界：含无效员工 ID 整批回滚不写脏数据
  assert.equal((await req('POST', '/api/attendance/batch', { date: day(), items: [{ empId: emp1.id, days: 1 }, { empId: 'no-such-emp', days: 1 }] })).status, 400);

  // 正常批量打卡 + 单独调整李四加班费
  const batchRes = await req('POST', '/api/attendance/batch', {
    date: day(),
    items: [
      { empId: emp1.id, days: 1, overtime: 0, note: '正常出勤' },
      { empId: emp2.id, days: 1, overtime: 150, note: '加班2小时' }
    ]
  });
  assert.equal(batchRes.status, 200);
  assert.equal(batchRes.json.count, 2);

  // 生成工资表并验证 idCard 字段
  const payRes = await req('POST', '/api/payrolls/generate', { month: day().slice(0,7) });
  assert.equal(payRes.status, 200);
  const p1 = payRes.json.items.find(x => x.empId === emp1.id);
  const p2 = payRes.json.items.find(x => x.empId === emp2.id);
  assert.equal(p1.idCard, '110101199001011234');
  assert.equal(p2.idCard, '110101199202025678');
  assert.equal(p2.overtime, 150);
});

test('#27 过期批次销售授权及 FEFO', async t=>{
  const {req}=await fixture(t);
  // ===== #27 过期批次允许销售（开关默认关闭，开启后允许销售且 FEFO 优先未过期） =====
  const bProd = (await req('POST', '/api/products', { name: '墨盒HP803', sku: 'INK803', unit: '个', price: 99, cost: 50, batch: true })).json;
  const in1 = await req('POST', '/api/stockdocs', {
    idempotencyKey: 'sd-in-batch-0001',
    dir: 'in', type: '采购入库', date: day(), party: '耗材供应商',
    items: [
      { productId: bProd.id, qty: 5, price: 50, batchNo: 'EXP-OLD', expDate: (Number(day().slice(0,4))-1)+'-01-01' },
      { productId: bProd.id, qty: 3, price: 50, batchNo: 'VALID-NEW', expDate: (Number(day().slice(0,4))+1)+'-12-31' }
    ]
  });
  assert.equal(in1.status, 200, in1.text);
  const data1 = (await req('GET', '/api/data', undefined)).json.data;
  const expBatch = data1.batches.find(b => b.no === 'EXP-OLD');
  assert.ok(expBatch);

  // 默认关：指定过期批次销售出库被拒 409
  const rej1 = await req('POST', '/api/stockdocs', {
    idempotencyKey: 'sd-out-rej-0001',
    dir: 'out', type: '销售出库', date: day(), party: '零售客户',
    items: [{ productId: bProd.id, qty: 2, sale: 40, preferBatch: { id: expBatch.id } }]
  });
  assert.equal(rej1.status, 409);

  // 默认关：需求 4 个超过未过期库存 3 个被拒 409
  const rej2 = await req('POST', '/api/stockdocs', {
    idempotencyKey: 'sd-out-rej-0002',
    dir: 'out', type: '销售出库', date: day(), party: '零售客户',
    items: [{ productId: bProd.id, qty: 4, sale: 80 }]
  });
  assert.equal(rej2.status, 409);

  // 开启允许销售过期批次
  const setExpOn = await req('PUT', '/api/settings', { allowExpiredBatchSale: true });
  assert.equal(setExpOn.status, 200);

  // 开启后：指定过期批次以折价 40 元销售成功，且带 expired: true 标记
  const okExp = await req('POST', '/api/stockdocs', {
    idempotencyKey: 'sd-out-ok-0001',
    dir: 'out', type: '销售出库', date: day(), party: '零售客户',
    items: [{ productId: bProd.id, qty: 2, sale: 40, preferBatch: { id: expBatch.id } }]
  });
  assert.equal(okExp.status, 200);
  assert.equal(okExp.json.items[0].batches[0].no, 'EXP-OLD');
  assert.equal(okExp.json.items[0].batches[0].expired, true);

  // 开启后：自动 FEFO 需求 4 个，应优先扣未过期 VALID-NEW(3)，不足部分再扣过期 EXP-OLD(1)
  const okFefo = await req('POST', '/api/stockdocs', {
    idempotencyKey: 'sd-out-ok-0002',
    dir: 'out', type: '销售出库', date: day(), party: '零售客户',
    items: [{ productId: bProd.id, qty: 4, sale: 70 }]
  });
  assert.equal(okFefo.status, 200);
  const allocs = okFefo.json.items[0].batches;
  assert.equal(allocs[0].no, 'VALID-NEW');
  assert.equal(allocs[0].qty, 3);
  assert.equal(allocs[1].no, 'EXP-OLD');
  assert.equal(allocs[1].qty, 1);
  assert.equal(allocs[1].expired, true);

  // 关闭开关后再次拦截剩余过期批次
  await req('PUT', '/api/settings', { allowExpiredBatchSale: false });
  const rej3 = await req('POST', '/api/stockdocs', {
    idempotencyKey: 'sd-out-rej-0003',
    dir: 'out', type: '销售出库', date: day(), party: '零售客户',
    items: [{ productId: bProd.id, qty: 1, sale: 30 }]
  });
  assert.equal(rej3.status, 409);
});

test('#29 手动收支币种和汇率校验', async t=>{
  const {req}=await fixture(t);
  // ===== #29 财务记一笔支持菲律宾比索（PHP）与人民币（CNY） =====
  // 未配汇率前记 PHP 应提示先配汇率
  const phpNoRate = await req('POST', '/api/finance', {
    type: 'expense', category: '房租', currency: 'PHP', amount: 800, date: day(), note: '马尼拉店租'
  });
  assert.equal(phpNoRate.status, 400);
  // 非法币种被拒
  const badCur = await req('POST', '/api/finance', {
    type: 'expense', category: '房租', currency: 'XYZ', amount: 100, date: day()
  });
  assert.equal(badCur.status, 400);
  // 配好 CNY->PHP 汇率后，收入/支出均支持 PHP，且可编辑切换币种
  await req('PUT', '/api/settings', { currency: { purchase: 'CNY', sales: 'PHP', cnyToPhp: 8 } });
  const phpExp = await req('POST', '/api/finance', {
    type: 'expense', category: '房租', currency: 'PHP', amount: 800, date: day(), note: '马尼拉店租'
  });
  assert.equal(phpExp.status, 200);
  assert.equal(phpExp.json.currency, 'PHP');
  const phpInc = await req('POST', '/api/finance', {
    type: 'income', category: '其他收入', currency: 'PHP', amount: 1600, date: day(), note: '当地杂项收入'
  });
  assert.equal(phpInc.status, 200);
  assert.equal(phpInc.json.currency, 'PHP');
  const phpEdit = await req('PUT', `/api/finance/${phpInc.json.id}`, {
    type: 'income', category: '其他收入', currency: 'CNY', amount: 200, date: day(), note: '改为人民币'
  });
  assert.equal(phpEdit.status, 200);
  assert.equal(phpEdit.json.currency, 'CNY');
});

test('#25 过磅幂等与车牌分离', async t=>{
  const {req}=await fixture(t);
  const gProd = (await req('POST', '/api/products', { name: '黄玉米', sku: 'CORN01', unit: 'kg', price: 2.6, cost: 2.0 })).json;
  const gPayload = {
    idempotencyKey: 'grain-idem-key-00001',
    dir: 'in', date: day(), productId: gProd.id,
    farmerName: '宏发粮站', plateNo: '鲁A88888',
    grossWeight: 10000, tareWeight: 2000, moisture: 14, stdMoisture: 14, impurity: 0,
    unitPrice: 2.0
  };
  const g1 = await req('POST', '/api/graindocs', gPayload);
  assert.equal(g1.status, 200);
  // #25 连点重发相同 idempotencyKey 返回同一单据，不重复建单
  const g1Dup = await req('POST', '/api/graindocs', gPayload);
  assert.equal(g1Dup.status, 200);
  assert.equal(g1Dup.json.id, g1.json.id);
  assert.equal(g1Dup.json.no, g1.json.no);
  // 相同 key 不同内容报 409 冲突
  const g1Conflict = await req('POST', '/api/graindocs', { ...gPayload, grossWeight: 12000 });
  assert.equal(g1Conflict.status, 409);

  // #23 验证生成的 stockDoc.party 是纯公司名 '宏发粮站'，不含车牌
  const dataG = (await req('GET', '/api/data', undefined)).json.data;
  const linkedSd = dataG.stockDocs.find(d => d.id === g1.json.stockDocId);
  assert.equal(linkedSd.party, '宏发粮站');
  assert.equal(linkedSd.plateNo, '鲁A88888');
  assert.match(linkedSd.remark, /鲁A88888/);
});

test('#25 运输幂等', async t=>{
  const {req}=await fixture(t);
  // #25 车辆运输单幂等防连点
  const trPayload = { idempotencyKey: 'trans-idem-key-00001', date: day(), docKind: 'in', plateNo: '鲁A88888', feeMode: '按趟', unitFee: 500 };
  const t1 = await req('POST', '/api/grain-transports', trPayload);
  assert.equal(t1.status, 200);
  const t1Dup = await req('POST', '/api/grain-transports', trPayload);
  assert.equal(t1Dup.status, 200);
  assert.equal(t1Dup.json.id, t1.json.id);
});

test('#24 附件重命名', async t=>{
  const {req}=await fixture(t);
  const gProd = (await req('POST', '/api/products', { name: '黄玉米', sku: 'CORN01', unit: 'kg', price: 2.6, cost: 2.0 })).json;
  const gPayload = {
    idempotencyKey: 'grain-idem-key-00001',
    dir: 'in', date: day(), productId: gProd.id,
    farmerName: '宏发粮站', plateNo: '鲁A88888',
    grossWeight: 10000, tareWeight: 2000, moisture: 14, stdMoisture: 14, impurity: 0,
    unitPrice: 2.0
  };
  const g1 = await req('POST', '/api/graindocs', gPayload);
  assert.equal(g1.status, 200);
  // #24 单据附件重命名
  const png1x1 = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
  const upRes = await req('POST', `/api/document-files/grainDocs/${g1.json.id}`, {
    idempotencyKey: 'upload-idem-key-0001',
    files: [{ name: 'IMG_001.png', data: png1x1 }]
  });
  assert.equal(upRes.status, 200);
  const fileId = upRes.json[0].id;
  // 重命名不带后缀 → 自动保留原 .png 后缀
  const ren1 = await req('PUT', `/api/document-files/grainDocs/${g1.json.id}/${fileId}`, { name: '地磅单正面' });
  assert.equal(ren1.status, 200);
  assert.equal(ren1.json.name, '地磅单正面.png');
  // 不能通过改名伪装成另一种格式
  const ren2 = await req('PUT', `/api/document-files/grainDocs/${g1.json.id}/${fileId}`, { name: '签收凭证.jpg' });
  assert.equal(ren2.status,400);
  assert.match(ren2.json.error,/扩展名/);
  const same=await req('PUT', `/api/document-files/grainDocs/${g1.json.id}/${fileId}`, {name:'签收凭证.png'});
  assert.equal(same.json.name,'签收凭证.png');
  // 边界：空名称被拒 400
  assert.equal((await req('PUT', `/api/document-files/grainDocs/${g1.json.id}/${fileId}`, { name: '   ' })).status, 400);
});

test('#26 作废后删除', async t=>{
  const {req}=await fixture(t);
  const gProd = (await req('POST', '/api/products', { name: '黄玉米', sku: 'CORN01', unit: 'kg', price: 2.6, cost: 2.0 })).json;
  const gPayload = {
    idempotencyKey: 'grain-idem-key-00001',
    dir: 'in', date: day(), productId: gProd.id,
    farmerName: '宏发粮站', plateNo: '鲁A88888',
    grossWeight: 10000, tareWeight: 2000, moisture: 14, stdMoisture: 14, impurity: 0,
    unitPrice: 2.0
  };
  const g1 = await req('POST', '/api/graindocs', gPayload);
  assert.equal(g1.status, 200);
  // #26 粮食板块已作废单据支持删除
  // 正常单据直接删除被拒 409
  assert.equal((await req('DELETE', `/api/graindocs/${g1.json.id}`, undefined)).status, 409);
  // 先作废
  assert.equal((await req('POST', `/api/graindocs/${g1.json.id}/void`, { reason: '测试作废' })).status, 200);
  // 作废后可删除
  const delG = await req('DELETE', `/api/graindocs/${g1.json.id}`, undefined);
  assert.equal(delG.status, 200);
  // 再次删除返回 404
  assert.equal((await req('DELETE', `/api/graindocs/${g1.json.id}`, undefined)).status, 404);
});

test('#20 同批重复、并发重试、无效日期与越界数值均不能多计工资',async t=>{
  const h=await fixture(t), emp=await h.post('employees',{name:'临工',status:'临工',dailyWage:100,joinDate:day()});
  const row={empId:emp.id,days:1}, date=day(), body={date,items:[row],idempotencyKey:key()};
  const send=b=>h.admin('POST','/api/attendance/batch',{...body,...b});
  for(const bad of [{date:''},{date:'2026-02-30'},...['',-2,38].map(days=>({items:[{...row,days}]})),{items:[{...row,overtime:-1}]}])
    assert.equal((await send(bad)).status,400);
  assert.equal((await send({items:[row,row]})).status,409);
  assert.equal((await h.data()).attendance.length,0);
  const [a,b]=await Promise.all([send({}),send({})]);
  assert.equal(a.status,200);assert.equal(b.status,200);assert.equal(a.data.items[0].id,b.data.items[0].id);
  assert.equal((await send({idempotencyKey:key()})).status,409);
  assert.equal((await send({idempotencyKey:undefined})).status,409);
  const pay=await h.post('payrolls/generate',{month:date.slice(0,7)});
  assert.equal(pay.items[0].days,1);assert.equal(pay.items[0].netPay,100);
});

test('#20 财务可发薪但不能取完整身份证，HR 获取生成时快照',async t=>{
  const h=await fixture(t), idCard='110101199001011234';
  const emp=await h.post('employees',{name:'员工',status:'在职',salary:100,idCard,joinDate:day()});
  const p=await h.post('payrolls/generate',{month:day().slice(0,7)});
  await h.put('employees/'+emp.id,{...emp,idCard:'110101199202025678'});
  const hr=await h.user(['hr']), fin=await h.user(['finance']);
  const payroll=async u=>(await h.ok('GET','/api/data',undefined,u.token)).data.payrolls[0];
  assert.equal((await payroll(hr)).items[0].idCard,idCard);
  assert.equal((await payroll(fin)).items[0].idCard,undefined);
  assert.equal((await h.post('payrolls/'+p.id+'/pay',{},fin.token)).items[0].idCard,undefined);
  assert.equal((await payroll(hr)).items[0].idCard,idCard);
  assert.doesNotMatch(extract('function pageEmployees()', 'function pageSettings()'),/i\.idCard \|\| \(byId/);
});

test('#27 恢复关闭、开启和旧备份，拒绝非布尔参数',async t=>{
  const h=await fixture(t);
  for(const value of ['false',1,null])assert.equal((await h.admin('PUT','/api/settings',{allowExpiredBatchSale:value})).status,400);
  for(const value of [false,true,undefined]){
    const backup=await h.ok('GET','/api/backup');
    if(value===undefined)delete backup.settings.allowExpiredBatchSale;else backup.settings.allowExpiredBatchSale=value;
    await h.put('settings',{allowExpiredBatchSale:!value});
    await h.post('restore',backup);
    assert.equal((await h.ok('GET','/api/data')).settings.allowExpiredBatchSale,value===true);
  }
});
test('#29 修改备注日期和账户，省略币种仍为 PHP',async t=>{
  const h=await fixture(t);
  await h.put('settings',{currency:{purchase:'CNY',sales:'PHP',cnyToPhp:8}});
  const b={amount:800,type:'expense',category:'房租',date:day()};
  const f=await h.post('finance',{...b,currency:'PHP'});
  const r=await h.put('finance/'+f.id,{...b,account:f.account,note:'补备注'});
  assert.equal(r.currency,'PHP');assert.equal(r.amount,800);
  const ui=vm.createContext({db:{settings:{currency:{purchase:'CNY',sales:'PHP',cnyToPhp:8}}},r});
  vm.runInContext(extract('const CURRENCIES =','const financeSales ='),ui);
  assert.equal(vm.runInContext('financeBase(r)',ui),100);
  assert.equal((await h.post('finance',b)).currency,'CNY');
});

async function saleWithTransport(h,fields={}) {
  const o=await h.grain({dir:'out',plateNo:'鲁A12345',freightPayer:'公司支付',autoTransport:true,...fields});
  await h.post('grain-transports/'+o.transportId+'/approve');
  return o;
}
async function confirmGrain(h,o,confirmType,stationPrice,extra={}) {
  const c=await h.post('grain-confirmations',{confirmType,stationPrice,outDocId:o.id,date:day(),...extra});
  return h.post('grain-confirmations/'+c.id+'/approve');
}
async function settle(h,fields,amount){
  const s=await h.post('grain-settlements',{date:day(),...fields});
  await h.post('grain-settlements/'+s.id+'/approve');
  return h.post('grain-settlements/'+s.id+'/pay',{amount});
}
test('#21 双向审核只认粮站销售，反向收购不增加应收；直收与预收分开',async t=>{
  const h=await fixture(t), c=await h.party();
  const o=await saleWithTransport(h,{partyType:'customer',partyId:c.id,farmerName:c.name,payNow:300});
  const buy=await confirmGrain(h,o,'customer',1.5);
  const before=grainUI(await h.data()).grainLedger().kpi;
  assert.equal(before.confirmedAmt,0);assert.equal(before.advance,300);assert.equal(before.payable,1350);
  const sale=await confirmGrain(h,o,'station',2);
  assert.equal(buy.totalAmount,1350);assert.equal(sale.totalAmount,1800);
  const ui=grainUI(await h.data()), k=ui.grainLedger().kpi;
  assert.equal(k.confirmedAmt,1800);assert.equal(k.receivable,1500);
  assert.equal(ui.grainPartyEntries('customers',c.id)[0].unpaid,1500);
  const report=ui.grainStatement(c.name,day(),day());
  assert.equal(report.sale,1800);assert.equal(report.buy,1350);assert.equal(report.paid,300);
  await settle(h,{confirmationIds:[buy.id]},350);
  ui.db=await h.data();
  assert.equal(ui.grainLedger().kpi.payable,1000);assert.equal(ui.grainLedger().kpi.receivable,1500);
  assert.equal(ui.grainStatement(c.name,day(),day()).paid,650);
});
test('#21 未确认的600元预收不冲减1000元收购尾款',async t=>{
  const h=await fixture(t);
  await h.grain({grossWeight:600}); await h.grain({dir:'out',payNow:600});
  const k=grainUI(await h.data()).grainLedger().kpi;
  assert.equal(k.payable,1000);assert.equal(k.receivable,0);assert.equal(k.advance,600);assert.equal(k.paid,0);
});
test('#22 真实汇总付款只算一次，默认标题可查，不串户不跨期，打印导出一致',async t=>{
  const h=await fixture(t);
  const a=await h.grain(), b=await h.grain({farmerName:'乙厂'});
  const s1=await settle(h,{docIds:[a.id],title:'甲厂明细'},500);
  const s2=await settle(h,{docIds:[b.id]},500);
  assert.equal(s2.partyName,undefined);assert.equal(s2.payableAmount,undefined);
  const ui=grainUI(await h.data());
  for(const [name,s] of [['甲厂',s1],['乙厂',s2]]){
    const report=ui.grainStatement(name,day(),day());
    assert.equal(report.paid,500);assert.equal(report.rows.length,2);
    for(const print of [true,false]){
      const html=ui.statementHtml(name,day(),day(),true,print);
      assert.ok(html.includes(s.no));assert.match(html,/已结 ¥500.00/);
    }
    Object.assign(ui.ui,{stName:name,stFrom:day(),stTo:day()});
    let exported;
    ui.canMoney=()=>true;ui.exportCSV=(_,headers,rows)=>exported=rows;ui.stExport();
    assert.ok(exported.some(r=>r[1]===s.no&&r[5]==='500.00'));assert.equal(exported.at(-1).at(-1),500);
    ui.canMoney=()=>false;ui.stExport();assert.ok(!JSON.stringify(exported).includes(s.no));
  }
  assert.equal(ui.grainStatement('甲',day(),day()).rows.length,0);
  assert.equal(ui.grainStatement('甲厂','2001-01-01','2001-12-31').rows.length,0);
});
test('#22 多来源汇总结算只按真实核销归户，含预付和部分结算',async t=>{
  const h=await fixture(t),a=await h.grain({payNow:100}),b=await h.grain({farmerName:'乙厂'});
  await settle(h,{docIds:[a.id,b.id]},2000);
  const ui=grainUI(await h.data());
  const A=ui.grainStatement('甲厂',day(),day()), B=ui.grainStatement('乙厂',day(),day());
  assert.equal(A.paid,1800);assert.equal(B.paid,300);assert.equal(A.summary,1800);assert.equal(B.summary,1800);
});
test('#22 混售确认按新分摊核算，分项尾差守恒，减免不再扣两次',async t=>{
  const h=await fixture(t),a=await h.party(),b=await h.party();
  const o=await saleWithTransport(h,{saleMode:'mixed',payNow:100,splits:[a,b].map(c=>({customerId:c.id,customerName:c.name,selfWeight:450}))});
  const c=await confirmGrain(h,o,'station',1.5,{allocations:[a,b].map((x,i)=>({partyId:x.id,customerName:x.name,allocWeight:i?600:300,unitPrice:1.5}))});
  const ui=grainUI(await h.data());
  const pair=()=>[a,b].map(x=>ui.grainPartyEntries('customers',x.id)[0]);
  assert.deepEqual(pair().map(x=>x.amount),[450,900]);assert.deepEqual(pair().map(x=>x.paid),[33.33,66.67]);
  await settle(h,{confirmationIds:[c.id]},1250);
  ui.db=await h.data();
  assert.deepEqual(pair().map(x=>x.unpaid),[0,0]);assert.deepEqual(pair().map(x=>x.paid),[450,900]);
  assert.equal(ui.grainLedger().kpi.receivable,0);
});
test('#23 保留真实括号和中间点，改车牌同步库存单',async t=>{
  const h=await fixture(t),o=await h.grain({farmerName:'甲厂（西店）',plateNo:'鲁A12345'});
  await h.put('graindocs/'+o.id,{plateNo:'鲁B99999',version:o.version});
  const ui=grainUI(await h.data()),sd=ui.db.stockDocs.find(x=>x.id===o.stockDocId);
  assert.equal(sd.plateNo,'鲁B99999');assert.match(sd.remark,/鲁B99999/);assert.doesNotMatch(sd.remark,/鲁A12345/);
  assert.equal(ui.normPartyName(sd),'甲厂（西店）');
  for(const party of ['甲厂（集团）','甲厂 · 东店','甲厂 (北店)'])
    assert.equal(ui.normPartyName({party,srcOrderKind:'grain'}),party);
});
test('#21、22 批量查询复用索引，换快照后重建',()=>{
  let reads=0;
  const docs=Array.from({length:2000},(_,id)=>({id,dir:'out',status:'正常',partyId:'p'+id,totalAmount:1}));
  const confs=docs.map(d=>({get outDocId(){reads++;return d.id},confirmType:'station',status:'已审核',totalAmount:2}));
  const ui=grainUI({grainDocs:docs,grainConfirmations:confs});
  for(const o of docs)assert.equal(ui.grainPartyEntries('customers',o.partyId)[0].amount,2);
  assert.equal(reads,docs.length);
  ui.db={grainDocs:docs,grainConfirmations:[]};
  assert.equal(ui.grainPartyEntries('customers','p0')[0].amount,1);
});

test('#25 独立审批前后重试返回当前状态，作废和删除后拒绝旧键',async t=>{
  const h=await fixture(t,true), approver=await h.user(['grain.approve']);
  const payload={idempotencyKey:key()};
  const g=await h.grain(payload);
  assert.equal(g.status,'待确认');
  assert.equal((await h.grain(payload)).id,g.id);
  const path='graindocs/'+g.id;
  await h.post(path+'/approval',{action:'approve',version:g.version,idempotencyKey:key()},approver.token);
  assert.equal((await h.grain(payload)).status,'正常');
  await h.post(path+'/void');
  const retry=()=>h.admin('POST','/api/graindocs',{date:day(),...payload,dir:'in',productId:h.corn.id,farmerName:'甲厂',grossWeight:1000,tareWeight:100,unitPrice:2});
  const stale=await retry();assert.equal(stale.status,409);assert.match(stale.data.error,/原单/);
  await h.ok('DELETE','/api/'+path);
  const removed=await retry();assert.equal(removed.status,409);assert.match(removed.data.error,/原单/);
  const data=await h.data();assert.equal(data.grainDocs.length,0);assert.equal(data.products[0].stock,10000);
});
test('#25 运输单删除后原键不能再创建或返回成功',async t=>{
  const h=await fixture(t), body={idempotencyKey:key(),date:day(),plateNo:'鲁A12345',docKind:'in',feeMode:'按趟',unitFee:500};
  const tr=await h.post('grain-transports',body);
  await h.ok('DELETE','/api/grain-transports/'+tr.id);
  const replay=await h.admin('POST','/api/grain-transports',body);
  assert.equal(replay.status,409);assert.equal((await h.data()).grainTransports.length,0);
});
test('#26 作废权限不含永久删除，删除同时清理原单、库存单和两份附件',async t=>{
  const h=await fixture(t),o=await h.grain();
  const voider=await h.user(['grain.void']), remover=await h.user(['grain.delete']);
  const data='data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
  const ids=[];
  for(const [col,id] of [['grainDocs',o.id],['stockDocs',o.stockDocId]]){
    const [f]=await h.post('document-files/'+col+'/'+id,{idempotencyKey:key(),files:[{data,name:'a.png'}]});
    ids.push(f.id);
  }
  const sql=new DatabaseSync(h.dir+'/erp.db',{readOnly:true}); t.after(()=>sql.close());
  function check(count){
    for(const id of ids){
      assert.equal(sql.prepare("SELECT COUNT(*) n FROM docs WHERE col='documentFiles' AND id=?").get(id).n,count);
      assert.equal(sql.prepare("SELECT COUNT(*) n FROM images WHERE id=?").get('doc_'+id).n,count);
    }
  }
  await h.post('graindocs/'+o.id+'/void',{reason:'录错'},voider.token);
  const path='/api/graindocs/'+o.id;
  assert.equal((await h.admin('DELETE',path,undefined,voider.token)).status,403);check(1);
  await h.ok('DELETE',path,undefined,remover.token);check(0);
  assert.equal((await h.data()).stockDocs.some(s=>s.id===o.stockDocId),false);
});
test('#26 其他出库单引用来源时不能永久删除',async t=>{
  const h=await fixture(t),o=await h.grain();
  await h.post('graindocs/'+o.id+'/void');
  await h.grain({dir:'out',linkedInDocIds:[o.id]});
  assert.equal((await h.admin('DELETE','/api/graindocs/'+o.id)).status,409);
});
