import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import net from 'node:net';

async function freePort() {
  return new Promise(res => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); });
  });
}

async function startServer(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xerp-dot4-'));
  const port = await freePort();
  const child = spawn(process.execPath, [path.resolve('src/server.js'), '--data', dir, '--port', String(port), '--host', '127.0.0.1'], {
    env: { ...process.env, TZ: 'Asia/Shanghai', XERP_NO_DEMO: '1', XERP_ADMIN_PASSWORD: 'AdminTest123!', XERP_STATS_URL: '', XERP_FEEDBACK_URL: '', XERP_CLOUD_URL: '' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let ready = false;
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('server start timeout')), 15000);
    const onData = chunk => { if (String(chunk).includes('已启动')) { ready = true; clearTimeout(timer); resolve(); } };
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    child.on('exit', code => { if (!ready) { clearTimeout(timer); reject(new Error(`server exited ${code}`)); } });
  });
  t.after(() => new Promise(resolve => {
    child.once('exit', () => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} resolve(); });
    child.kill('SIGTERM');
    setTimeout(() => { try { child.kill('SIGKILL'); } catch {} resolve(); }, 3000).unref();
  }));
  const base = `http://127.0.0.1:${port}`;
  const req = async (method, urlPath, body, token) => {
    const r = await fetch(base + urlPath, {
      method,
      headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await r.text();
    let data = {};
    try { data = JSON.parse(text); } catch { data = { raw: text }; }
    return { status: r.status, data };
  };
  const login = await req('POST', '/api/login', { username: 'admin', password: 'AdminTest123!' });
  assert.equal(login.status, 200);
  return { req, token: login.data.token };
}

test('#160 batch delete permission matches prod.delete, archive matches prod.edit, unknown action 400', async t => {
  const { req, token } = await startServer(t);
  await req('PUT', '/api/settings', { modules: ['inventory', 'products', 'sales', 'parties'] }, token);

  const roleEdit = (await req('POST', '/api/roles', { name: '仅编辑商品', perms: ['prod.view', 'prod.edit'] }, token)).data;
  const roleDel = (await req('POST', '/api/roles', { name: '仅删除商品', perms: ['prod.view', 'prod.delete'] }, token)).data;
  assert.equal((await req('POST', '/api/users', { username: 'u_edit', name: '编辑员', roleId: roleEdit.id, password: 'Password123!' }, token)).status, 200);
  assert.equal((await req('POST', '/api/users', { username: 'u_del', name: '删除员', roleId: roleDel.id, password: 'Password123!' }, token)).status, 200);
  const tokEdit = (await req('POST', '/api/login', { username: 'u_edit', password: 'Password123!' })).data.token;
  const tokDel = (await req('POST', '/api/login', { username: 'u_del', password: 'Password123!' })).data.token;

  const pEmpty = (await req('POST', '/api/products', { sku: 'EMP-1', name: '空商品1', unit: '个', stock: 0 }, token)).data;
  const pEmpty2 = (await req('POST', '/api/products', { sku: 'EMP-2', name: '空商品2', unit: '个', stock: 0 }, token)).data;
  const pRef = (await req('POST', '/api/products', { sku: 'REF-1', name: '引用商品', unit: '个', cost: 5, price: 10, stock: 5 }, token)).data;
  const c = (await req('POST', '/api/customers', { name: '客1', contact: 'A', phone: '13800000001' }, token)).data;
  assert.equal((await req('POST', '/api/orders/sales', { partyId: c.id, date: '2026-12-29', items: [{ productId: pRef.id, qty: 1, unit: '个', price: 10 }] }, token)).status, 200);

  // Single DELETE vs batch delete must both reject u_edit (no prod.delete)
  assert.equal((await req('DELETE', `/api/products/${pEmpty.id}`, undefined, tokEdit)).status, 403);
  assert.equal((await req('POST', '/api/products/batch-retire', { ids: [pEmpty.id], action: 'delete' }, tokEdit)).status, 403, 'u_edit must not bypass prod.delete via batch-retire delete');
  // Unknown action -> 400
  assert.equal((await req('POST', '/api/products/batch-retire', { ids: [pEmpty.id], action: 'purge' }, token)).status, 400);
  // u_edit can still check & archive
  assert.equal((await req('POST', '/api/products/batch-retire-check', { ids: [pEmpty.id, pRef.id] }, tokEdit)).status, 200);
  const arcEdit = await req('POST', '/api/products/batch-retire', { ids: [pRef.id], action: 'archive' }, tokEdit);
  assert.equal(arcEdit.status, 200);
  assert.equal(arcEdit.data.done, 1);

  // u_del can check & batch-delete empty product (skips referenced), but cannot archive
  assert.equal((await req('POST', '/api/products/batch-retire-check', { ids: [pEmpty2.id, pRef.id] }, tokDel)).status, 200);
  const delRes = await req('POST', '/api/products/batch-retire', { ids: [pEmpty2.id, pRef.id], action: 'delete' }, tokDel);
  assert.equal(delRes.status, 200);
  assert.equal(delRes.data.done, 1);
  assert.equal(delRes.data.skipped.length, 1);
  assert.equal((await req('POST', '/api/products/batch-retire', { ids: [pEmpty.id], action: 'archive' }, tokDel)).status, 403);
});

test('#237 date_random doc numbers stay unique under exhaustion, never reuse deleted numbers, preview does not consume, backup restores', async t => {
  const { req, token } = await startServer(t);
  await req('PUT', '/api/settings', {
    modules: ['inventory', 'products', 'sales', 'parties'],
    salesApproval: false,
    orderApprove: { purchase: false, sales: false },
    docNoRules: { sales: { mode: 'date_random', randDigits: 3 } },
  }, token);
  const todayStr = new Date().toLocaleDateString('sv-SE', { timeZone: 'Asia/Shanghai' });
  const dStr = todayStr.replace(/-/g, '');
  const c = (await req('POST', '/api/customers', { name: '客237', contact: 'A', phone: '13800000002' }, token)).data;
  const p = (await req('POST', '/api/products', { sku: 'SKU-237R', name: '货237', unit: '个', cost: 5, price: 10, stock: 500 }, token)).data;

  // Preview must not consume or record into usedDocNos
  const prev1 = await req('GET', '/api/doc-no/preview?kind=sales', undefined, token);
  assert.equal(prev1.status, 200);
  const bkp0 = (await req('GET', '/api/backup', undefined, token)).data;
  assert.ok(!bkp0.usedDocNos || Object.keys(bkp0.usedDocNos).length === 0, 'preview must not pollute usedDocNos');

  // Seed 895 sales orders SO<YYYYMMDD>100..994 leaving only 995..999 free (5 slots)
  const seeded = [];
  for (let n = 100; n <= 994; n++) {
    seeded.push({
      id: 'seed_so_' + n, no: `SO${dStr}${n}`, customerId: c.id, date: todayStr,
      items: [{ productId: p.id, qty: 1, unit: '个', price: 10, amount: 10 }],
      total: 10, paid: 0, status: '待发货', createdAt: new Date().toISOString(),
    });
  }
  bkp0.data.sales = [...bkp0.data.sales, ...seeded];
  assert.equal((await req('POST', '/api/restore', bkp0, token)).status, 200);

  // Create 10 consecutive sales orders: ALL 10 MUST be strictly unique (5 fill 995..999, 5 overflow cleanly to 4+ digits)
  const created = [];
  for (let i = 0; i < 10; i++) {
    const res = await req('POST', '/api/orders/sales', { partyId: c.id, date: todayStr, items: [{ productId: p.id, qty: 1, unit: '个', price: 10 }] }, token);
    assert.equal(res.status, 200, `order ${i}: ${JSON.stringify(res.data)}`);
    created.push(res.data);
  }
  const nos = created.map(x => x.no);
  assert.equal(new Set(nos).size, 10, `expected 10 unique numbers, got ${nos.join(', ')}`);
  const existingSet = new Set(seeded.map(x => x.no));
  for (const no of nos) assert.ok(!existingSet.has(no), `collided with seeded doc ${no}`);

  // Deleted random doc number MUST NOT be reused even when it is the only free 3-digit slot
  const bkp1 = (await req('GET', '/api/backup', undefined, token)).data;
  const victim = created.find(x => new RegExp(`^SO${dStr}\\d{3}$`).test(x.no));
  assert.ok(victim, 'at least one 3-digit order should have been generated');
  const victimNo = victim.no;
  // Backup & restore preserves docNoRules & usedDocNos
  assert.ok(bkp1.settings?.docNoRules?.sales?.mode === 'date_random');
  assert.ok(Array.isArray(bkp1.usedDocNos?.[`sales|SO${dStr}`]));
  assert.ok(bkp1.usedDocNos[`sales|SO${dStr}`].includes(victimNo.slice(`SO${dStr}`.length)));

  // Restore backup, remove victim from live sales, and generate 3 more orders -> victimNo must NOT reappear
  bkp1.data.sales = bkp1.data.sales.filter(s => s.id !== victim.id);
  assert.equal((await req('POST', '/api/restore', bkp1, token)).status, 200);
  for (let i = 0; i < 3; i++) {
    const res = await req('POST', '/api/orders/sales', { partyId: c.id, date: todayStr, items: [{ productId: p.id, qty: 1, unit: '个', price: 10 }] }, token);
    assert.equal(res.status, 200);
    assert.notEqual(res.data.no, victimNo, `retired doc number ${victimNo} must never be reused`);
  }
});

test('#244 outsourced repair settlement, gross margin recomputation, reversal, and full cost masking', async t => {
  const { req, token } = await startServer(t);
  await req('PUT', '/api/settings', {
    modules: ['repairs', 'sales', 'finance', 'parties', 'inventory', 'products'],
    docApprove: { in: false, out: false },
  }, token);

  const roleNoCost = (await req('POST', '/api/roles', { name: '无成本销售', perms: ['sales', 'parties', 'parties.all', 'inv.view', 'inv.out'] }, token)).data;
  const roleFinNoCost = (await req('POST', '/api/roles', { name: '无成本财务', perms: ['finance', 'sales', 'parties', 'parties.all'] }, token)).data;
  const roleFinCost = (await req('POST', '/api/roles', { name: '成本财务', perms: ['finance', 'inv.cost', 'sales', 'parties', 'parties.all'] }, token)).data;
  assert.equal((await req('POST', '/api/users', { username: 'u_nocost', name: '无成本员', roleId: roleNoCost.id, password: 'Password123!' }, token)).status, 200);
  assert.equal((await req('POST', '/api/users', { username: 'u_finnocost', name: '无成本财', roleId: roleFinNoCost.id, password: 'Password123!' }, token)).status, 200);
  assert.equal((await req('POST', '/api/users', { username: 'u_fincost', name: '成本财', roleId: roleFinCost.id, password: 'Password123!' }, token)).status, 200);
  const tokNoCost = (await req('POST', '/api/login', { username: 'u_nocost', password: 'Password123!' })).data.token;
  const tokFinNoCost = (await req('POST', '/api/login', { username: 'u_finnocost', password: 'Password123!' })).data.token;
  const tokFinCost = (await req('POST', '/api/login', { username: 'u_fincost', password: 'Password123!' })).data.token;

  const part = (await req('POST', '/api/products', { sku: 'PT-244', name: '屏幕总成', unit: '个', cost: 15, price: 30, stock: 10 }, token)).data;
  const part2 = (await req('POST', '/api/products', { sku: 'PT-244B', name: '排线', unit: '根', cost: 5, price: 15, stock: 10 }, token)).data;

  // Create repair with spoofed outsourcePaid: true -> server MUST force false
  const roRes = await req('POST', '/api/repairs', {
    deviceName: '笔记本Pro', customerName: '张三', laborFee: 100,
    parts: [{ productId: part.id, qty: 2, unit: '个', price: 30 }],
    outsourceVendor: '第三方快修', outsourceCost: 20, outsourcePaid: true, date: '2026-12-29',
  }, token);
  assert.equal(roRes.status, 200, JSON.stringify(roRes.data));
  let ro = roRes.data;
  assert.equal(ro.totalAmount, 160); // 60 parts + 100 labor
  assert.equal(ro.grossMargin, 110); // 160 - 30 partsCost - 20 outsourceCost
  assert.equal(ro.outsourcePaid, false);

  // PUT updates laborFee, serviceItems (with cost 10), and part price (30->40) -> grossMargin recomputed immediately
  const u1 = await req('PUT', `/api/repairs/${ro.id}`, {
    version: ro.version,
    laborFee: 140,
    serviceItems: [{ name: '检测费', amount: 50, cost: 10 }],
    updatePartPrice: { index: 0, price: 40 },
  }, token);
  assert.equal(u1.status, 200, JSON.stringify(u1.data));
  ro = u1.data;
  assert.equal(ro.totalAmount, 270); // 80 + 50 + 140
  assert.equal(ro.grossMargin, 210); // 270 - 30 - 10 - 20

  // addParts & removePartIndex recompute grossMargin
  const uAdd = await req('PUT', `/api/repairs/${ro.id}`, {
    version: ro.version, partsVersion: ro.partsVersion || 0,
    addParts: [{ productId: part2.id, qty: 1, unit: '根', price: 15 }],
  }, token);
  assert.equal(uAdd.status, 200, JSON.stringify(uAdd.data));
  ro = uAdd.data;
  assert.equal(ro.totalAmount, 285);
  assert.equal(ro.grossMargin, 220); // 285 - (30+5) - 10 - 20

  // Pay 285 then refund + removePartIndex(1) -> grossMargin recomputes back to 210
  const payCust = await req('POST', `/api/repairs/${ro.id}/pay`, { amount: 285, date: '2026-12-29' }, token);
  assert.equal(payCust.status, 200);
  ro = payCust.data;
  const refPart = await req('POST', `/api/repairs/${ro.id}/refund`, {
    version: ro.version, partsVersion: ro.partsVersion || 0, removePartIndex: 1, amount: 15, date: '2026-12-29',
  }, token);
  assert.equal(refPart.status, 200, JSON.stringify(refPart.data));
  ro = refPart.data;
  assert.equal(ro.totalAmount, 270);
  assert.equal(ro.grossMargin, 210);

  // Direct outsourcePaid flip -> 409
  assert.equal((await req('PUT', `/api/repairs/${ro.id}`, { version: ro.version, outsourcePaid: true }, token)).status, 409);

  // outsource-pay perm guards: sales-only 403, finance without inv.cost 403
  assert.equal((await req('POST', `/api/repairs/${ro.id}/outsource-pay`, { amount: 25, date: '2026-12-29' }, tokNoCost)).status, 403);
  assert.equal((await req('POST', `/api/repairs/${ro.id}/outsource-pay`, { amount: 25, date: '2026-12-29' }, tokFinNoCost)).status, 403);

  // finance + inv.cost settles with actual amount 25 -> grossMargin updates to 205, version increments
  const prevVer = ro.version;
  const sp1 = await req('POST', `/api/repairs/${ro.id}/outsource-pay`, { version: prevVer, amount: 25, date: '2026-12-29' }, tokFinCost);
  assert.equal(sp1.status, 200, JSON.stringify(sp1.data));
  ro = sp1.data;
  assert.equal(ro.outsourcePaid, true);
  assert.equal(ro.outsourceCost, 25);
  assert.equal(ro.grossMargin, 205);
  assert.ok(ro.version > prevVer);
  assert.ok(ro.outsourceFinId);

  // Duplicate settlement -> 409
  assert.equal((await req('POST', `/api/repairs/${ro.id}/outsource-pay`, { amount: 25, date: '2026-12-29' }, token)).status, 409);
  // Changing outsourceCost after settlement -> 409
  assert.equal((await req('PUT', `/api/repairs/${ro.id}`, { version: ro.version, outsourceCost: 30 }, token)).status, 409);
  // Refund customer paid to 0 so void/delete only test outsourcePaid lock
  const refAll = await req('POST', `/api/repairs/${ro.id}/refund`, { version: ro.version, amount: 270, date: '2026-12-29' }, token);
  assert.equal(refAll.status, 200);
  ro = refAll.data;
  assert.equal((await req('POST', `/api/repairs/${ro.id}/void`, {}, token)).status, 409);
  assert.equal((await req('DELETE', `/api/repairs/${ro.id}`, undefined, token)).status, 409);

  // Cost masking verification for u_nocost on GET /api/data & public share page
  const assertMasked = obj => {
    assert.equal(obj.outsourceCost, undefined, 'outsourceCost leaked');
    assert.equal(obj.grossMargin, undefined, 'grossMargin leaked');
    assert.equal(obj.outsourcePaid, undefined, 'outsourcePaid leaked');
    assert.equal(obj.outsourcePaidDate, undefined, 'outsourcePaidDate leaked');
    assert.equal(obj.outsourceFinId, undefined, 'outsourceFinId leaked');
    for (const p of (obj.parts || [])) assert.equal(p.cost, undefined, 'part cost leaked');
    for (const s of (obj.serviceItems || [])) assert.equal(s.cost, undefined, 'serviceItem cost leaked');
    for (const r of (obj.repairItems || [])) assert.equal(r.cost, undefined, 'repairItem cost leaked');
    for (const l of (obj.logs || [])) {
      if (['外协费用结算', '撤销外协结算'].includes(l.action)) {
        assert.ok(!String(l.note || '').includes('25') && !String(l.note || '').includes('¥'), `log leaked settlement cost: ${l.note}`);
      }
    }
  };
  const dNoCost = (await req('GET', '/api/data', undefined, tokNoCost)).data.data;
  const rNoCost = dNoCost.repairOrders.find(x => x.id === ro.id);
  assert.ok(rNoCost);
  assertMasked(rNoCost);

  // u_nocost PUT diagnosis succeeds using stable lineId (I4 #244), preserves hidden costs & returns masked object
  const uNoCost = await req('PUT', `/api/repairs/${ro.id}`, {
    version: ro.version, diagnosis: '新诊断结论',
    serviceItems: [{ lineId: rNoCost.serviceItems[0].lineId, name: '检测费', amount: 50 }],
  }, tokNoCost);
  assert.equal(uNoCost.status, 200, JSON.stringify(uNoCost.data));
  assertMasked(uNoCost.data);
  const admCheck = (await req('GET', '/api/data', undefined, token)).data.data.repairOrders.find(x => x.id === ro.id);
  assert.equal(admCheck.diagnosis, '新诊断结论');
  assert.equal(admCheck.outsourceCost, 25);
  assert.equal(admCheck.serviceItems[0].cost, 10);
  assert.equal(admCheck.grossMargin, 205);

  // u_nocost passing cost fields on POST or PUT -> 403
  assert.equal((await req('POST', '/api/repairs', { deviceName: 'X', outsourceCost: 99 }, tokNoCost)).status, 403);
  assert.equal((await req('PUT', `/api/repairs/${ro.id}`, { version: admCheck.version, outsourceCost: 99 }, tokNoCost)).status, 403);
  assert.equal((await req('PUT', `/api/repairs/${ro.id}`, { version: admCheck.version, serviceItems: [{ name: '检测费', amount: 50, cost: 15 }] }, tokNoCost)).status, 403);

  // u_nocost pay/refund masked too
  const pNoCost = await req('POST', `/api/repairs/${ro.id}/pay`, { amount: 100, date: '2026-12-29' }, tokNoCost);
  assert.equal(pNoCost.status, 200);
  assertMasked(pNoCost.data);
  const rfNoCost = await req('POST', `/api/repairs/${ro.id}/refund`, { amount: 100, date: '2026-12-29' }, tokNoCost);
  assert.equal(rfNoCost.status, 200);
  assertMasked(rfNoCost.data);

  // Unauthenticated public repair page must not leak outsourceCost, grossMargin, or settlement logs
  const pub = await req('GET', `/api/public/repair/${ro.shareToken}`);
  assert.equal(pub.status, 200);
  assert.ok(!pub.data.raw.includes('外协费用结算'), 'public page leaked settlement log');
  assert.ok(!pub.data.raw.includes('outsourceCost'), 'public page leaked outsourceCost');
  assert.ok(!pub.data.raw.includes('grossMargin'), 'public page leaked grossMargin');

  // Undo settlement -> removes finance expense, unlocks cost edit / void / delete
  const undo = await req('DELETE', `/api/repairs/${ro.id}/outsource-pay`, { version: rfNoCost.data.version }, tokFinCost);
  assert.equal(undo.status, 200, JSON.stringify(undo.data));
  assert.equal(undo.data.outsourcePaid, false);
  assert.equal(undo.data.outsourceFinId, undefined);
  assert.equal(undo.data.outsourcePaidDate, undefined);
  const finAfter = (await req('GET', '/api/data', undefined, token)).data.data.finance;
  assert.ok(!finAfter.some(f => f.ref === ro.no && f.category === '外协维修费'), 'linked finance expense must be deleted on undo');

  // Now void succeeds and returns masked object to u_nocost
  const voidRes = await req('POST', `/api/repairs/${ro.id}/void`, {}, tokNoCost);
  assert.equal(voidRes.status, 200, JSON.stringify(voidRes.data));
  assertMasked(voidRes.data);
  // Settlement on voided order -> 409
  assert.equal((await req('POST', `/api/repairs/${ro.id}/outsource-pay`, { amount: 25, date: '2026-12-29' }, token)).status, 409);
});
