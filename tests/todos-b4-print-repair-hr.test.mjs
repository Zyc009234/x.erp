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
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xerp-todos-b4-'));
  const port = await freePort();
  const child = spawn(process.execPath, [path.resolve('src/server.js'), '--data', dir, '--port', String(port), '--host', '127.0.0.1'], {
    env: { ...process.env, XERP_NO_DEMO: '1', XERP_ADMIN_PASSWORD: 'AdminTest123!', XERP_STATS_URL: '', XERP_FEEDBACK_URL: '', XERP_CLOUD_URL: '' },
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

test('#244 repairOrders outsource vendor cost, gross margin & settlement expense posting (idempotent)', async t => {
  const { req, token } = await startServer(t);
  await req('PUT', '/api/settings', { modules: ['repairs', 'sales', 'finance', 'parties', 'inventory', 'products'] }, token);
  const ro = await req('POST', '/api/repairs', {
    deviceName: '笔记本', customerName: '张三', laborFee: 100,
    outsourceVendor: '第三方快修', outsourceCost: 20, date: '2026-12-28',
  }, token);
  assert.equal(ro.status, 200, JSON.stringify(ro.data));
  assert.equal(ro.data.outsourceVendor, '第三方快修');
  assert.equal(ro.data.outsourceCost, 20);
  assert.equal(ro.data.grossMargin, 80);

  const pay1 = await req('POST', `/api/repairs/${ro.data.id}/outsource-pay`, { amount: 20, date: '2026-12-28' }, token);
  assert.equal(pay1.status, 200);
  assert.equal(pay1.data.outsourcePaid, true);
  // Duplicate settlement blocked 409
  assert.equal((await req('POST', `/api/repairs/${ro.data.id}/outsource-pay`, { amount: 20, date: '2026-12-28' }, token)).status, 409);

  const data = (await req('GET', '/api/data', undefined, token)).data.data;
  const fin = data.finance.find(f => f.ref === ro.data.no && f.category === '外协维修费');
  assert.ok(fin);
  assert.equal(fin.amount, 20);
});

test('#230 employee HR social security/housing fund config, payroll auto deductions & manual override', async t => {
  const { req, token } = await startServer(t);
  await req('PUT', '/api/settings', { modules: ['hr', 'finance'] }, token);
  const e1 = (await req('POST', '/api/employees', {
    name: '参保员工', position: '技师', payType: '月薪', salary: 10000,
    insured: true, ssBase: 5000, ssEmpPct: 10.5, ssCoPct: 20,
    hfBase: 4000, hfEmpPct: 7, hfCoPct: 7,
  }, token)).data;
  const e2 = (await req('POST', '/api/employees', {
    name: '未参保员工', position: '文员', payType: '月薪', salary: 5000, insured: false,
  }, token)).data;

  const pr = await req('POST', '/api/payrolls/generate', { month: '2026-12' }, token);
  assert.equal(pr.status, 200, JSON.stringify(pr.data));
  const i1 = pr.data.items.find(x => x.empId === e1.id);
  const i2 = pr.data.items.find(x => x.empId === e2.id);
  assert.equal(i1.grossPay, 10000);
  assert.equal(i1.ssEmp, 525);
  assert.equal(i1.hfEmp, 280);
  assert.equal(i1.netPay, 9195);
  assert.equal(i2.ssEmp, 0);
  assert.equal(i2.netPay, 5000);

  // Manual incomeTax & ssEmp override recalculates netPay & totalPay
  const upd = await req('PUT', `/api/payrolls/${pr.data.id}`, {
    deductions: { [e1.id]: { incomeTax: 195 } },
  }, token);
  assert.equal(upd.status, 200);
  assert.equal(upd.data.items.find(x => x.empId === e1.id).netPay, 9000);
  assert.equal(upd.data.totalPay, 14000);
});

test('#161/#159/#225/#233/#222 frontend invariants: A4 3x8 overflow fix, today() printDate, export strips bg, custom labels', () => {
  const html = fs.readFileSync('src/index.html', 'utf8');
  // #161 A4 3x8 compliant height (8 * 35 + 4 = 284 <= 297)
  assert.match(html, /a4:\['A4 不干胶 3×8（70×35 毫米，防越界）', 70, 35\]/);
  assert.match(html, /grid-template-rows:repeat\(8,35mm\);width:210mm;height:288mm;padding-top:4mm/);
  // #161 fresh today() printDate & stripped preprintBg on export
  assert.match(html, /prefs\.label \|\| \{\}, \{ printDate: today\(\), operatorName: ME\.name \}/);
  assert.match(html, /offsetX: 0, offsetY: 0, preprintBg: ''/);
  // #161 directional arrows on offsets
  assert.match(html, /水平位置 ← 左 \/ 右 →（mm）/);
  assert.match(html, /垂直位置 ↑ 上 \/ 下 ↓（mm）/);
  // #233 expense print attachments toggle & #222 statement full items toggle
  assert.match(html, /连带附件一起打印/);
  assert.match(html, /显示完整商品明细/);
});
