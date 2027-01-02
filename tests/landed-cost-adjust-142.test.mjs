import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';

const ROOT = new URL('..', import.meta.url).pathname;
const SERVER = path.join(ROOT, 'src/server.js');

async function startServer(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xerp-142-'));
  const port = 20600 + Math.floor(Math.random() * 400);
  const child = spawn(process.execPath, [SERVER, '--data', dir, '--port', String(port), '--host', '127.0.0.1'], {
    env: { ...process.env, XERP_NO_OPEN: '1' },
    stdio: 'ignore',
  });
  t.after(() => {
    try { child.kill('SIGTERM'); } catch {}
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  });
  const base = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 80; i++) {
    try { const r = await fetch(base + '/api/ping'); if (r.ok) break; } catch {}
    await new Promise(r => setTimeout(r, 100));
  }
  const req = async (method, p, body, token = '') => {
    const headers = {};
    if (token) headers.Authorization = 'Bearer ' + token;
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const r = await fetch(base + p, { method, headers, body: body !== undefined ? JSON.stringify(body) : undefined });
    const txt = await r.text();
    let data = null;
    try { data = JSON.parse(txt); } catch { data = txt; }
    return { status: r.status, data };
  };
  const token = (await req('POST', '/api/login', { username: 'admin', password: 'admin123' })).data.token;
  await req('PUT', '/api/settings', {
    modules: ['inventory', 'products', 'sales', 'purchase', 'parties', 'finance', 'reports'],
    orderApprove: { sales: false, purchase: false },
  }, token);
  return { req, token };
}

test('#142 T11: post-receipt freight adjustment 650 -> 945 (+295) splits accurately between unsold inventory (40%) and sold COGS (60%)', async t => {
  const { req, token } = await startServer(t);
  const sup = (await req('POST', '/api/suppliers', { name: '海运供货商' }, token)).data;
  const cust = (await req('POST', '/api/customers', { name: '买家客户' }, token)).data;
  const p = (await req('POST', '/api/products', { name: '标准箱货', sku: 'BOX-142', unit: '个', supplierPrice: 10, price: 30 }, token)).data;

  // Purchase 100 pcs @ 10 with estimated freight 650 (initial landed cost = 16.5/pc)
  const po = (await req('POST', '/api/orders/purchase', {
    partyId: sup.id, date: '2026-12-23', landedCost: 650, landedMethod: 'qty',
    items: [{ productId: p.id, unit: '个', qty: 100, price: 10 }],
  }, token)).data;

  // Before inbound, landed-cost-adjustment must be rejected (use direct freight edit instead)
  const earlyAdj = await req('POST', '/api/landed-cost-adjustments', { purchaseId: po.id, estimatedFreight: 650, actualFreight: 945 }, token);
  assert.equal(earlyAdj.status, 409);

  // Receive all 100 pcs into stock -> cost = 16.50
  assert.equal((await req('POST', `/api/orders/purchase/${po.id}/inbound`, {}, token)).status, 200);

  // Sell & ship 60 pcs -> 40 pcs remain in stock, 60 pcs already sold
  const so = (await req('POST', '/api/orders/sales', {
    partyId: cust.id, date: '2026-12-23', items: [{ productId: p.id, unit: '个', qty: 60, price: 30 }],
  }, token)).data;
  assert.equal((await req('POST', `/api/orders/sales/${so.id}/ship`, {}, token)).status, 200);

  // Post-receipt actual sea freight bill arrives: 945 instead of 650 -> delta = +295
  // 40% unsold -> inventoryDelta = +118.00 (cost per remaining pc increases by 118/40 = +2.95 -> 16.50 + 2.95 = 19.45)
  // 60% sold -> cogsDelta = +177.00
  const adj = await req('POST', '/api/landed-cost-adjustments', {
    purchaseId: po.id, estimatedFreight: 650, actualFreight: 945, note: '海运涨价 650->945',
  }, token);
  assert.equal(adj.status, 200, JSON.stringify(adj.data));
  assert.equal(adj.data.delta, 295);
  assert.equal(adj.data.inventoryDelta, 118);
  assert.equal(adj.data.cogsDelta, 177);
  assert.equal(adj.data.lines[0].unsoldQty, 40);
  assert.equal(adj.data.lines[0].soldQty, 60);
  assert.equal(adj.data.lines[0].newCost, 19.45);

  // Verify adjustment list API returns the record (excluding seeded demo_ samples)
  const listRes = await req('GET', '/api/landed-cost-adjustments', undefined, token);
  assert.equal(listRes.status, 200);
  const mine = listRes.data.filter(x => !String(x?.id || '').startsWith('demo_'));
  assert.equal(mine.length, 1);
  assert.equal(mine[0].no, adj.data.no);
  const carrier=(await req('POST','/api/suppliers',{name:'物流示例'},token)).data;
  const leg = await req("POST", "/api/receipt-freight", {carrierId:carrier.id,settlement:'due',taxPolicy:'noDeduction',reference:"last-mile",currency:"CNY",amount:"10.00",method:"amount",receiptIds:adj.data.receiptDocIds},token);
  assert.equal(leg.status,200,JSON.stringify(leg.data));
  assert.equal(leg.data[0].inventoryDelta,4);
  assert.equal(leg.data[0].cogsDelta,6);
});

test('Partial receipts, pending, shared bill, duplicate, zero and reversal', async t=>{
  const {req,token}=await startServer(t);
  await req('POST','/api/demo/clear',{confirm:'CLEAR_DEMO'},token);
  await req('PUT','/api/settings',{modules:['inventory','products','sales','purchase','parties','finance','reports'],orderApprove:{sales:false,purchase:false}},token);
  const settings=await req('PUT','/api/settings',{currency:{purchase:'CNY',sales:'PHP',rate:10}},token);
  assert.equal(settings.status,200,JSON.stringify(settings.data));
  async function post(url,body,status=200){
    const r=await req('POST','/api/'+url,body,token);
    assert.equal(r.status,status,JSON.stringify(r.data));
    return r.data;
  }
  const sup=await post('suppliers',{name:'示例供货'});
  const p=await post('products',{name:'示例箱',sku:'FF01',unit:'个',supplierPrice:10,price:30});
  const order=()=>post('orders/purchase',{date:'2026-01-01',partyId:sup.id,items:[{productId:p.id,unit:'个',qty:10,price:10}]});
  const receive=(po,qty,receiptFreight,status)=>post('orders/purchase/'+po.id+'/receive',{items:[{lineIndex:0,qty}],receiptFreight},status);
  const carrier=await post('suppliers',{name:'物流示例'});
  const bill={carrierId:carrier.id,settlement:'due',taxPolicy:'noDeduction',currency:'CNY',reference:'BL-1',amount:'1.01',method:'qty'};
  const a=await order(), b=await order();
  const first=await receive(a,2,{pending:true});
  assert.equal(first.doc.freightPending,true);
  const second=await receive(b,1,{...bill,reference:'zero',amount:'0'});
  const shared={...bill,receiptIds:[first.doc.id,second.doc.id]};
  const result=await post('receipt-freight',shared);
  assert.deepEqual(result.map(r=>r.delta),[0.67,0.34]);
  await post('receipt-freight',shared,409);
  await receive(a,1,bill,409);
  await post('landed-cost-adjustments/'+result[0].id+'/void',{});
  await post('landed-cost-adjustments/'+result[1].id+'/void',{},409);
  const fx={...shared,reference:'FX',currency:'PHP',amount:'10.10'};
  await post('receipt-freight',fx,409);
  const converted=await post('receipt-freight',{...fx,rate:10});
  assert.equal(converted[0].receiptFreight.totalCents,101);
  await receive(a,8,{...bill,method:'amount',reference:'BL-2'});
});
