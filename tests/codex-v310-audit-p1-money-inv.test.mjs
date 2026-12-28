import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');

async function startServer(extraEnv = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xerp-v310-p1-'));
  const port = 22100 + Math.floor(Math.random() * 600);
  const child = spawn(process.execPath, [path.join(rootDir, 'src/server.js'), '--data', dir, '--port', String(port), '--host', '127.0.0.1'], {
    env: { ...process.env, TZ: 'Asia/Shanghai', XERP_NO_DEMO: '1', XERP_ADMIN_PASSWORD: 'TestPassword123!', ...extraEnv },
    stdio: 'ignore',
  });
  try {
    const url = `http://127.0.0.1:${port}`;
    let ready = false;
    for (let i = 0; i < 80; i++) {
      try { if ((await fetch(`${url}/api/ping`)).ok) { ready = true; break; } } catch {}
      await new Promise(r => setTimeout(r, 100));
    }
    assert.ok(ready, 'server failed to start');
    const loginAs = async (username, password) => {
      const r = await fetch(`${url}/api/login`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username, password }),
      });
      const b = await r.json();
      assert.equal(r.status, 200, JSON.stringify(b));
      return b.token;
    };
    const token = await loginAs('admin', 'TestPassword123!');
    const api = async (method, p, body, tok = token) => {
      const r = await fetch(`${url}${p}`, {
        method,
        headers: { ...(tok ? { Authorization: `Bearer ${tok}` } : {}), 'Content-Type': 'application/json' },
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
      return { status: r.status, body: await r.json().catch(() => ({})) };
    };
    const getData = async (tok = token) => {
      const r = await api('GET', '/api/data', undefined, tok);
      assert.equal(r.status, 200, JSON.stringify(r.body));
      return r.body.data || r.body;
    };
    const initData = await getData();
    const curMods = Array.isArray(initData.settings?.modules) ? initData.settings.modules : [];
    const setRes = await api('PUT', '/api/settings', {
      ...(initData.settings || {}),
      modules: [...new Set([...curMods, 'sales', 'purchase', 'parties', 'inventory', 'products', 'finance', 'hr', 'agri', 'bom', 'production'])],
    });
    assert.equal(setRes.status, 200, JSON.stringify(setRes.body));
    const afterData = await getData();
    const wh = afterData.warehouses?.[0]?.id;
    let acct = afterData.accounts?.[0]?.id;
    assert.ok(wh, 'expected default warehouse');
    if (!acct) {
      const aRes = await api('POST', '/api/accounts', { name: '默认现金账户', kind: '现金', opening: 100000 });
      assert.equal(aRes.status, 200, JSON.stringify(aRes.body));
      acct = aRes.body.id;
    }
    const gRole = await api('POST', '/api/roles', { name: '粮食审核员', perms: ['grain.approve', 'grain.create', 'grain.pay', 'inv.in', 'inv.out', 'inv.view', 'finance'] });
    assert.equal(gRole.status, 200, JSON.stringify(gRole.body));
    const gUser = await api('POST', '/api/users', { username: 'grain_app', name: '粮食审核人', password: 'Password123!', roleId: gRole.body.id });
    assert.equal(gUser.status, 200, JSON.stringify(gUser.body));
    const gAppTok = await loginAs('grain_app', 'Password123!');
    const approveGrain = async doc => {
      const r = await api('POST', `/api/graindocs/${doc.id}/approval`, { version: doc.version, action: 'approve', idempotencyKey: `grain-app-${doc.id}` }, gAppTok);
      assert.equal(r.status, 200, JSON.stringify(r.body));
      return r.body;
    };
    return {
      api, getData, loginAs, wh, acct, gAppTok, approveGrain,
      async close() {
        child.kill('SIGTERM');
        await new Promise(r => setTimeout(r, 180));
        fs.rmSync(dir, { recursive: true, force: true });
      },
    };
  } catch (e) {
    child.kill('SIGTERM');
    await new Promise(r => setTimeout(r, 120));
    fs.rmSync(dir, { recursive: true, force: true });
    throw e;
  }
}

const todayStr = () => new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Shanghai' });

test('A-01: grain/transport/drying/settlement manual final-settlement round-off rules, limits, reasons, and auto rounding', async () => {
  const s = await startServer();
  try {
    const { api, getData, wh, acct } = s;
    const p = await api('POST', '/api/products', { sku: 'GRAIN-A01', name: '玉米', unit: 'kg', cost: 1.5, price: 2.0, stock: 5000, wh });
    assert.equal(p.status, 200, JSON.stringify(p.body));
    // Outbound grain doc totaling 1501.28
    const outDoc = await api('POST', '/api/graindocs', {
      dir: 'out', date: todayStr(), farmerName: '测试粮站A01', productId: p.body.id, wh,
      grainType: 'dry', grossWeight: 1000, tareWeight: 0, moisture: 14, stdMoisture: 14, impurity: 0,
      unitPrice: 1.50128,
    });
    assert.equal(outDoc.status, 200, JSON.stringify(outDoc.body));
    await s.approveGrain(outDoc.body);
    const docId = outDoc.body.id;

    // Cannot wipe whole unpaid doc with roundMode=manual
    const wholeZero = await api('POST', `/api/graindocs/${docId}/pay`, {
      amount: 0, roundOff: 1501.28, roundMode: 'manual', roundOffReason: '试图全免', date: todayStr(), account: acct,
    });
    assert.equal(wholeZero.status, 400);

    // Partial pay 1500 leaves 1.28
    const partPay = await api('POST', `/api/graindocs/${docId}/pay`, {
      amount: 1500, date: todayStr(), account: acct,
    });
    assert.equal(partPay.status, 200, JSON.stringify(partPay.body));

    // Manual round-off >= 1 without reason rejected
    const noReason = await api('POST', `/api/graindocs/${docId}/pay`, {
      amount: 0, roundOff: 1.28, roundMode: 'manual', date: todayStr(), account: acct,
    });
    assert.equal(noReason.status, 400);

    // Manual round-off on partial payment (not settling remaining 1.28) rejected
    const partialManual = await api('POST', `/api/graindocs/${docId}/pay`, {
      amount: 0.1, roundOff: 0.5, roundMode: 'manual', roundOffReason: '部分抹零', date: todayStr(), account: acct,
    });
    assert.equal(partialManual.status, 400);

    // Manual round-off exceeding configured maxManualRoundOff rejected
    const curSet = (await getData()).settings;
    await api('PUT', '/api/settings', { ...curSet, maxManualRoundOff: 1 });
    const overLimit = await api('POST', `/api/graindocs/${docId}/pay`, {
      amount: 0, roundOff: 1.28, roundMode: 'manual', roundOffReason: '超过上限', date: todayStr(), account: acct,
    });
    assert.equal(overLimit.status, 400);

    // Restore limit to 50 and settle with manual roundMode + reason
    await api('PUT', '/api/settings', { ...curSet, maxManualRoundOff: 50 });
    const okManual = await api('POST', `/api/graindocs/${docId}/pay`, {
      amount: 0, roundOff: 1.28, roundMode: 'manual', roundOffReason: '尾款让利结清', date: todayStr(), account: acct,
    });
    assert.equal(okManual.status, 200, JSON.stringify(okManual.body));

    // Auto rule (yuan) still works on another doc: 1501.28 -> pay 1501.00 + 0.28
    const outDoc2 = await api('POST', '/api/graindocs', {
      dir: 'out', date: todayStr(), farmerName: '测试粮站A01-2', productId: p.body.id, wh,
      grainType: 'dry', grossWeight: 1000, tareWeight: 0, moisture: 14, stdMoisture: 14, impurity: 0,
      unitPrice: 1.50128,
    });
    assert.equal(outDoc2.status, 200);
    await s.approveGrain(outDoc2.body);
    const autoPay = await api('POST', `/api/graindocs/${outDoc2.body.id}/pay`, {
      amount: 1501, roundOff: 0.28, roundMode: 'yuan', date: todayStr(), account: acct,
    });
    assert.equal(autoPay.status, 200, JSON.stringify(autoPay.body));

    // Transport manual round-off with reason succeeds
    const tr = await api('POST', '/api/grain-transports', {
      date: todayStr(), docKind: 'out', docId: outDoc2.body.id, plateNo: '鲁A01001', driver: '王师傅',
      feeMode: '按车固定', unitFee: 100.28, weight: 1000,
    });
    assert.equal(tr.status, 200, JSON.stringify(tr.body));
    await api('POST', `/api/grain-transports/${tr.body.id}/approve`, {});
    assert.equal((await api('POST', `/api/grain-transports/${tr.body.id}/pay`, { amount: 99, date: todayStr(), account: acct })).status, 200);
    assert.equal((await api('POST', `/api/grain-transports/${tr.body.id}/pay`, { amount: 0, roundOff: 1.28, roundMode: 'manual', date: todayStr(), account: acct })).status, 400);
    assert.equal((await api('POST', `/api/grain-transports/${tr.body.id}/pay`, { amount: 0, roundOff: 1.28, roundMode: 'manual', roundOffReason: '司机同意抹零', date: todayStr(), account: acct })).status, 200);

    // Drying settlement manual round-off + idempotency
    const inWet = await api('POST', '/api/graindocs', {
      dir: 'in', date: todayStr(), farmerName: '农户烘干A01', productId: p.body.id, wh,
      grainType: 'wet', grossWeight: 1000, tareWeight: 0, moisture: 20, stdMoisture: 14, impurity: 0, unitPrice: 1.5,
    });
    assert.equal(inWet.status, 200, JSON.stringify(inWet.body));
    await s.approveGrain(inWet.body);
    const ds = await api('POST', '/api/drying-settlements', {
      date: todayStr(), docIds: [inWet.body.id], rate: 100, rateUnit: '元/吨', extraFee: 1.28,
    });
    assert.equal(ds.status, 200, JSON.stringify(ds.body));
    assert.equal((await api('POST', `/api/drying-settlements/${ds.body.id}/approve`, {})).status, 200);
    const dsPart = await api('POST', `/api/drying-settlements/${ds.body.id}/pay`, {
      amount: 100, date: todayStr(), account: acct, idempotencyKey: 'ds-part-1',
    });
    assert.equal(dsPart.status, 200, JSON.stringify(dsPart.body));
    // Replay idempotently
    assert.equal((await api('POST', `/api/drying-settlements/${ds.body.id}/pay`, {
      amount: 100, date: todayStr(), account: acct, idempotencyKey: 'ds-part-1',
    })).status, 200);
    assert.equal((await getData()).dryingSettlements.find(x => x.id === ds.body.id).paid, 100);
    // Manual round-off without reason rejected, with reason accepted
    assert.equal((await api('POST', `/api/drying-settlements/${ds.body.id}/pay`, {
      amount: 0, roundOff: 1.28, roundMode: 'manual', date: todayStr(), account: acct,
    })).status, 400);
    assert.equal((await api('POST', `/api/drying-settlements/${ds.body.id}/pay`, {
      amount: 0, roundOff: 1.28, roundMode: 'manual', roundOffReason: '烘干尾款减免', date: todayStr(), account: acct, idempotencyKey: 'ds-final-ro',
    })).status, 200);

    // Grain summary settlement manual round-off + idempotency
    const outDoc3 = await api('POST', '/api/graindocs', {
      dir: 'out', date: todayStr(), farmerName: '测试粮站A01-3', productId: p.body.id, wh,
      grainType: 'dry', grossWeight: 100, tareWeight: 0, moisture: 14, stdMoisture: 14, impurity: 0,
      unitPrice: 2.0128,
    });
    assert.equal(outDoc3.status, 200, JSON.stringify(outDoc3.body));
    await s.approveGrain(outDoc3.body);
    const gs = await api('POST', '/api/grain-settlements', {
      date: todayStr(), docIds: [outDoc3.body.id], stationWeight: 100, stationPrice: 2.0128, deductPct: 0,
    });
    assert.equal(gs.status, 200, JSON.stringify(gs.body));
    assert.equal((await api('POST', `/api/grain-settlements/${gs.body.id}/approve`, {})).status, 200);
    assert.equal((await api('POST', `/api/grain-settlements/${gs.body.id}/pay`, {
      amount: 200, date: todayStr(), account: acct, idempotencyKey: 'gs-part-1',
    })).status, 200);
    assert.equal((await api('POST', `/api/grain-settlements/${gs.body.id}/pay`, {
      amount: 200, date: todayStr(), account: acct, idempotencyKey: 'gs-part-1',
    })).status, 200);
    assert.equal((await getData()).grainSettlements.find(x => x.id === gs.body.id).paid, 200);
    assert.equal((await api('POST', `/api/grain-settlements/${gs.body.id}/pay`, {
      amount: 0, roundOff: 1.28, roundMode: 'manual', date: todayStr(), account: acct,
    })).status, 400);
    assert.equal((await api('POST', `/api/grain-settlements/${gs.body.id}/pay`, {
      amount: 0, roundOff: 1.28, roundMode: 'manual', roundOffReason: '汇总结算协商尾款', date: todayStr(), account: acct, idempotencyKey: 'gs-final-ro',
    })).status, 200);
  } finally { await s.close(); }
});

test('A-02: expense advance offset split capped per line with zero overflow (5×¥0.01, offset ¥0.03)', async () => {
  const s = await startServer();
  try {
    const { api, getData, acct } = s;
    const adv = await api('POST', '/api/advances', { applicant: '管理员', date: todayStr(), amount: 1.0, purpose: '备用金测试' });
    assert.equal(adv.status, 200, JSON.stringify(adv.body));
    assert.equal((await api('POST', `/api/advances/${adv.body.id}/approve`, {})).status, 200);
    assert.equal((await api('POST', `/api/advances/${adv.body.id}/pay`, { date: todayStr(), account: acct })).status, 200);

    const lines = [1, 2, 3, 4, 5].map(i => ({ category: `类别${i}`, amount: 0.01, note: `第${i}行` }));
    const exp = await api('POST', '/api/expenses', {
      applicant: '管理员', date: todayStr(), reason: 'A-02五分钱分摊测试', lines,
      advanceId: adv.body.id, advanceOffset: 0.03,
    });
    assert.equal(exp.status, 200, JSON.stringify(exp.body));
    assert.equal((await api('POST', `/api/expenses/${exp.body.id}/approve`, {})).status, 200);
    const paid = await api('POST', `/api/expenses/${exp.body.id}/pay`, { date: todayStr(), account: acct });
    assert.equal(paid.status, 200, JSON.stringify(paid.body));

    const data = await getData();
    const cashRows = data.finance.filter(f => f.ref === exp.body.no && !f.nonCash);
    const nonCashRows = data.finance.filter(f => f.ref === exp.body.no && f.nonCash);
    assert.equal(+(cashRows.reduce((a, b) => a + b.amount, 0)).toFixed(2), 0.02);
    assert.equal(+(nonCashRows.reduce((a, b) => a + b.amount, 0)).toFixed(2), 0.03);
    assert.ok(cashRows.every(r => r.amount >= 0 && r.amount <= 0.01 + 1e-9), JSON.stringify(cashRows));
    assert.ok(nonCashRows.every(r => r.amount >= 0 && r.amount <= 0.01 + 1e-9), JSON.stringify(nonCashRows));

    // Unpay and repay produces clean identical totals
    assert.equal((await api('POST', `/api/expenses/${exp.body.id}/unpay`, {})).status, 200);
    assert.equal((await api('POST', `/api/expenses/${exp.body.id}/pay`, { date: todayStr(), account: acct, idempotencyKey: 'a02-repay-1' })).status, 200);
    const data2 = await getData();
    assert.equal(+(data2.finance.filter(f => f.ref === exp.body.no && !f.nonCash).reduce((a, b) => a + b.amount, 0)).toFixed(2), 0.02);
    assert.equal(+(data2.finance.filter(f => f.ref === exp.body.no && f.nonCash).reduce((a, b) => a + b.amount, 0)).toFixed(2), 0.03);
  } finally { await s.close(); }
});

test('A-03: idempotency on transport partial pay, expense create/pay, conflict 409, and revoked permission', async () => {
  const s = await startServer();
  try {
    const { api, getData, loginAs, wh, acct } = s;
    const p = await api('POST', '/api/products', { sku: 'GRAIN-A03', name: '大豆', unit: 'kg', cost: 2, price: 3, stock: 5000, wh });
    const out = await api('POST', '/api/graindocs', {
      dir: 'out', date: todayStr(), farmerName: '测试粮站A03', productId: p.body.id, wh,
      grainType: 'dry', grossWeight: 1000, tareWeight: 0, moisture: 14, stdMoisture: 14, impurity: 0, unitPrice: 3,
    });
    assert.equal(out.status, 200, JSON.stringify(out.body));
    await s.approveGrain(out.body);
    const tr = await api('POST', '/api/grain-transports', {
      date: todayStr(), docKind: 'out', docId: out.body.id, plateNo: '鲁A03003', driver: '李师傅',
      feeMode: '按车固定', unitFee: 1000, weight: 1000,
    });
    await api('POST', `/api/grain-transports/${tr.body.id}/approve`, {});

    // Replay transport partial pay 500 twice with same idempotencyKey
    const r1 = await api('POST', `/api/grain-transports/${tr.body.id}/pay`, {
      amount: 500, date: todayStr(), account: acct, idempotencyKey: 'idem-tr-500-a',
    });
    const r2 = await api('POST', `/api/grain-transports/${tr.body.id}/pay`, {
      amount: 500, date: todayStr(), account: acct, idempotencyKey: 'idem-tr-500-a',
    });
    assert.equal(r1.status, 200);
    assert.equal(r2.status, 200);

    // Same key with conflicting payload -> 409
    assert.equal((await api('POST', `/api/grain-transports/${tr.body.id}/pay`, {
      amount: 300, date: todayStr(), account: acct, idempotencyKey: 'idem-tr-500-a',
    })).status, 409);

    let trNow = (await getData()).grainTransports.find(x => x.id === tr.body.id);
    assert.equal(trNow.paid, 500);

    // New key pays remaining 500
    assert.equal((await api('POST', `/api/grain-transports/${tr.body.id}/pay`, {
      amount: 500, date: todayStr(), account: acct, idempotencyKey: 'idem-tr-500-b',
    })).status, 200);
    trNow = (await getData()).grainTransports.find(x => x.id === tr.body.id);
    assert.equal(trNow.paid, 1000);

    // Expense create replay -> single order
    const expPayload = {
      applicant: '管理员', date: todayStr(), reason: 'A-03幂等报销',
      lines: [{ category: '差旅', amount: 88, note: '高铁' }], idempotencyKey: 'idem-exp-create-1',
    };
    const e1 = await api('POST', '/api/expenses', expPayload);
    const e2 = await api('POST', '/api/expenses', expPayload);
    assert.equal(e1.status, 200);
    assert.equal(e2.status, 200);
    assert.equal(e1.body.id, e2.body.id);

    // Revoke permission before replay -> 403
    const role = await api('POST', '/api/roles', { name: '临时报销员', perms: ['expense'] });
    await api('POST', '/api/users', { username: 'tmp_a03', name: '临时员', password: 'Password123!', roleId: role.body.id });
    const tok = await loginAs('tmp_a03', 'Password123!');
    const uPayload = { applicant: '临时员', date: todayStr(), reason: '权限撤回测试', lines: [{ category: '办公', amount: 12 }], idempotencyKey: 'idem-exp-u-1' };
    assert.equal((await api('POST', '/api/expenses', uPayload, tok)).status, 200);
    assert.equal((await api('PUT', `/api/roles/${role.body.id}`, { name: '临时报销员', perms: ['dashboard'] })).status, 200);
    assert.equal((await api('POST', '/api/expenses', uPayload, tok)).status, 403);
  } finally { await s.close(); }
});

test('B-01 & B-02: wet grain moisture conversion (full + partial retest) + controlled zero-cost scale surplus', async () => {
  const s = await startServer();
  try {
    const { api, getData, wh } = s;
    const p = await api('POST', '/api/products', { sku: 'WET-CORN', name: '潮玉米', unit: 'kg', cost: 2.0, price: 2.5, stock: 3000, wh });
    assert.equal(p.status, 200);

    // B-02: 3000 init, wet 1000kg at 20% moisture (std 14%) => dry = 930.233 => stock 2069.767
    const wetOut = await api('POST', '/api/graindocs', {
      dir: 'out', date: todayStr(), farmerName: '测试烘干站', productId: p.body.id, wh,
      grainType: 'wet', grossWeight: 1000, tareWeight: 0, moisture: 20, stdMoisture: 14, impurity: 0, unitPrice: 2.2,
    });
    assert.equal(wetOut.status, 200, JSON.stringify(wetOut.body));
    await s.approveGrain(wetOut.body);
    let prodNow = (await getData()).products.find(x => x.id === p.body.id);
    assert.ok(Math.abs(prodNow.stock - 2069.767) < 0.01, `expected ~2069.767 got ${prodNow.stock}`);

    // Full wet return restores dry weight back to 3000
    const gretWet = await api('POST', '/api/grain-returns', {
      outDocId: wetOut.body.id, date: todayStr(), wh, grossWeight: 1000, tareWeight: 0, returnWeight: 1000,
      reason: '拒收原车退回', idempotencyKey: 'gret-wet-create-1',
    });
    assert.equal(gretWet.status, 200, JSON.stringify(gretWet.body));
    const appWet = await api('POST', `/api/grain-returns/${gretWet.body.id}/approve`, { idempotencyKey: 'gret-wet-app-1' });
    assert.equal(appWet.status, 200, JSON.stringify(appWet.body));
    assert.equal((await api('POST', `/api/grain-returns/${gretWet.body.id}/approve`, { idempotencyKey: 'gret-wet-app-1' })).status, 200);
    prodNow = (await getData()).products.find(x => x.id === p.body.id);
    assert.ok(Math.abs(prodNow.stock - 3000) < 0.01, `expected ~3000 got ${prodNow.stock}`);

    // B-02 partial wet return with retest moisture difference (22% vs 20%)
    const wetOut2 = await api('POST', '/api/graindocs', {
      dir: 'out', date: todayStr(), farmerName: '测试烘干站2', productId: p.body.id, wh,
      grainType: 'wet', grossWeight: 1000, tareWeight: 0, moisture: 20, stdMoisture: 14, impurity: 0, unitPrice: 2.2,
    });
    assert.equal(wetOut2.status, 200);
    await s.approveGrain(wetOut2.body);
    const partialRet = await api('POST', '/api/grain-returns', {
      outDocId: wetOut2.body.id, date: todayStr(), wh, grossWeight: 500, tareWeight: 0, returnWeight: 500,
      moisture: 22, reason: '部分退回复检高水分',
    });
    assert.equal(partialRet.status, 200, JSON.stringify(partialRet.body));
    const expectedDry = +(500 * (100 - 22) / (100 - 14)).toFixed(3); // 453.488
    assert.ok(Math.abs(partialRet.body.returnStockWeight - expectedDry) < 0.01, JSON.stringify(partialRet.body));
    assert.ok(partialRet.body.moistureDiffWeight < 0, `expected negative moistureDiffWeight got ${partialRet.body.moistureDiffWeight}`);
    assert.equal((await api('POST', `/api/grain-returns/${partialRet.body.id}/approve`, {})).status, 200);

    // B-01: Duplicate return after full return blocked 409
    assert.equal((await api('POST', '/api/grain-returns', {
      outDocId: wetOut.body.id, date: todayStr(), wh, grossWeight: 10, tareWeight: 0, returnWeight: 10, reason: '重复退货',
    })).status, 409);

    // B-01: Scale surplus scenario (51500 out, 51550 return)
    const p2 = await api('POST', '/api/products', { sku: 'DRY-B01', name: '干稻谷', unit: 'kg', cost: 2.0, price: 2.6, stock: 60000, wh });
    const outB01 = await api('POST', '/api/graindocs', {
      dir: 'out', date: todayStr(), farmerName: '测试粮库B01', productId: p2.body.id, wh,
      grainType: 'dry', grossWeight: 51500, tareWeight: 0, moisture: 14, stdMoisture: 14, impurity: 0, unitPrice: 2.6,
    });
    assert.equal(outB01.status, 200);
    await s.approveGrain(outB01.body);
    assert.equal((await api('POST', '/api/grain-returns', {
      outDocId: outB01.body.id, date: todayStr(), wh, grossWeight: 51550, tareWeight: 0, returnWeight: 51550, reason: '返仓多称50kg',
    })).status, 409);
    assert.equal((await api('POST', '/api/grain-returns', {
      outDocId: outB01.body.id, date: todayStr(), wh, grossWeight: 53000, tareWeight: 0, returnWeight: 53000,
      allowScaleDiff: true, scaleDiffReason: '超容差磅差', reason: '超容差',
    })).status, 409);
    const okSurplus = await api('POST', '/api/grain-returns', {
      outDocId: outB01.body.id, date: todayStr(), wh, grossWeight: 51550, tareWeight: 0, returnWeight: 51550,
      allowScaleDiff: true, scaleDiffReason: '地磅称重正偏差', reason: '返仓退货',
    });
    assert.equal(okSurplus.status, 200, JSON.stringify(okSurplus.body));
    const appB01 = await api('POST', `/api/grain-returns/${okSurplus.body.id}/approve`, {});
    assert.equal(appB01.status, 200, JSON.stringify(appB01.body));
    const dataAfter = await getData();
    assert.equal(dataAfter.products.find(x => x.id === p2.body.id).stock, 60050);
    const surplusLine = dataAfter.stockDocs.find(d => d.id === appB01.body.stockDocId)?.items?.find(i => i.price === 0);
    assert.ok(surplusLine, 'expected a separate 0-cost surplus stock line');
    assert.equal(surplusLine.qty, 50);
  } finally { await s.close(); }
});

test('B-03: fixed bundle sales return restores ALL historical batches on full return and rejects ambiguous partial return', async () => {
  const s = await startServer();
  try {
    const { api, getData, wh, acct } = s;
    const cust = await api('POST', '/api/customers', { name: '套餐客户B03', phone: '13800000003' });
    const comp = await api('POST', '/api/products', { sku: 'COMP-B03', name: '批次配件A', unit: '个', cost: 10, price: 20, stock: 0, wh, batch: 1 });
    assert.equal(comp.status, 200, JSON.stringify(comp.body));

    const inDoc = await api('POST', '/api/stockdocs', {
      dir: 'in', type: '采购入库', date: todayStr(), wh,
      items: [
        { productId: comp.body.id, qty: 1, price: 10, batchNo: 'A1', expDate: '2028-01-01' },
        { productId: comp.body.id, qty: 1, price: 10, batchNo: 'A2', expDate: '2028-02-01' },
      ],
    });
    assert.equal(inDoc.status, 200, JSON.stringify(inDoc.body));

    const bundle = await api('POST', '/api/products', {
      sku: 'BUNDLE-B03', name: '测试套餐', unit: '套', cost: 20, price: 50, stock: 0, wh,
      isBundle: true,
    });
    assert.equal(bundle.status, 200, JSON.stringify(bundle.body));
    assert.equal((await api('PUT', `/api/products/${bundle.body.id}/bom`, { lines: [{ productId: comp.body.id, qty: 2 }] })).status, 200);

    const so = await api('POST', '/api/orders/sales', {
      partyId: cust.body.id, wh, date: todayStr(),
      items: [{ productId: bundle.body.id, qty: 1, price: 50 }],
    });
    assert.equal(so.status, 200, JSON.stringify(so.body));
    const ship1 = await api('POST', `/api/orders/sales/${so.body.id}/ship`, {});
    assert.equal(ship1.status, 200, JSON.stringify(ship1.body));

    const srFull = await api('POST', '/api/orders/salesReturn', {
      partyId: cust.body.id, srcId: so.body.id, date: todayStr(), wh,
      items: [{ productId: bundle.body.id, qty: 1, price: 50 }],
    });
    assert.equal(srFull.status, 200, JSON.stringify(srFull.body));
    const srFullPost = await api('POST', `/api/orders/salesReturn/${srFull.body.id}/post`, { note: '全退验收合格' });
    assert.equal(srFullPost.status, 200, JSON.stringify(srFullPost.body));
    const retDoc = (await getData()).stockDocs.find(d => d.dir === 'in' && d.type === '销售退货' && d.srcOrderId === srFull.body.id);
    assert.ok(retDoc, 'expected full return stock doc');
    assert.deepEqual((retDoc.items || []).flatMap(i => (i.batches || []).map(bt => `${bt.no}:${bt.qty}`)).sort(), ['A1:1', 'A2:1']);

    const bundle1 = await api('POST', '/api/products', {
      sku: 'BUNDLE-B03-ONE', name: '单件套餐', unit: '套', cost: 10, price: 30, stock: 0, wh,
      isBundle: true,
    });
    assert.equal(bundle1.status, 200, JSON.stringify(bundle1.body));
    assert.equal((await api('PUT', `/api/products/${bundle1.body.id}/bom`, { lines: [{ productId: comp.body.id, qty: 1 }] })).status, 200);
    const so3 = await api('POST', '/api/orders/sales', {
      partyId: cust.body.id, wh, date: todayStr(),
      items: [{ productId: bundle1.body.id, qty: 2, price: 30 }],
    });
    assert.equal(so3.status, 200, JSON.stringify(so3.body));
    const ship3 = await api('POST', `/api/orders/sales/${so3.body.id}/ship`, {});
    assert.equal(ship3.status, 200, JSON.stringify(ship3.body));

    const srPart = await api('POST', '/api/orders/salesReturn', {
      partyId: cust.body.id, srcId: so3.body.id, date: todayStr(), wh,
      items: [{ productId: bundle1.body.id, qty: 1, price: 30 }],
    });
    assert.equal(srPart.status, 200, JSON.stringify(srPart.body));
    const ambig = await api('POST', `/api/orders/salesReturn/${srPart.body.id}/post`, { note: '部分退货未指定批次' });
    assert.equal(ambig.status, 409, JSON.stringify(ambig.body));
    assert.ok(ambig.body.batchOptions || ambig.body.extra?.batchOptions, 'expected batchOptions on 409: ' + JSON.stringify(ambig.body));

    const okPartial = await api('POST', `/api/orders/salesReturn/${srPart.body.id}/post`, {
      note: '指定A2批次退回',
      bundleBatchAlloc: { 0: { [comp.body.id]: [{ no: 'A2', qty: 1 }] } },
    });
    assert.equal(okPartial.status, 200, JSON.stringify(okPartial.body));
    const retDoc2 = (await getData()).stockDocs.find(d => d.dir === 'in' && d.type === '销售退货' && d.srcOrderId === srPart.body.id);
    assert.ok(retDoc2, 'expected partial return stock doc');
    assert.deepEqual((retDoc2.items || []).flatMap(i => (i.batches || []).map(bt => `${bt.no}:${bt.qty}`)), ['A2:1']);
  } finally { await s.close(); }
});
