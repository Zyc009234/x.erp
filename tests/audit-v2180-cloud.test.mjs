import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

const ROOT = path.resolve(import.meta.dirname, '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'xerp-cloud-audit218-'));
const admin = 'Basic ' + Buffer.from('admin:audit-testing-password').toString('base64');
const secret = crypto.randomBytes(24).toString('hex'), device = 'audit-relay';
const digest = text => crypto.createHash('sha256').update(text).digest('hex');
let live, mock, provider;
async function server(name, isMock = false, epay = false) {
  const dir = path.join(TMP, name), probe = net.createServer();
  await new Promise(r => probe.listen(0, '127.0.0.1', r)); const port = probe.address().port;
  await new Promise(r => probe.close(r)); const base = `http://127.0.0.1:${port}`;
  const s = { base, dir, sql: null, child: null, logs: '' };
  s.start = async () => {
    s.child = spawn(process.execPath, [path.join(ROOT, 'cloud/server.js')], { stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, CLOUD_DIR: dir, CLOUD_PORT: String(port), CLOUD_BASE: base, CLOUD_ADMIN_PASSWORD: 'audit-testing-password', EPAY_MOCK: isMock ? '1' : '', EPAY_URL: epay ? 'https://payments.invalid/' : '', EPAY_PID: epay ? 'audit-merchant' : '', EPAY_KEY: epay ? 'audit-provider-key' : '' } });
    s.child.stdout.on('data', d => { s.logs += d; }); s.child.stderr.on('data', d => { s.logs += d; });
    for (let i = 0; i < 100; i++) {
      try { if ((await fetch(base + '/api/ping')).ok) return; } catch {}
      if (s.child.exitCode !== null) throw Error(s.logs);
      await new Promise(r => setTimeout(r, 50));
    }
    throw Error(s.logs);
  };
  s.stop = async () => { if (s.child?.exitCode === null) { s.child.kill(); await once(s.child, 'exit'); } };
  s.api = async (url, body) => {
    const r = await fetch(base + url, { method: body === undefined ? 'GET' : 'POST', headers: { 'Content-Type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: r.status, body: await r.json() };
  };
  s.form = (url, body, authenticated = false) => fetch(base + url, { method: 'POST', redirect: 'manual', headers: { 'Content-Type': 'application/x-www-form-urlencoded', ...(authenticated ? { Authorization: admin } : {}) }, body: new URLSearchParams(body) });
  await s.start(); s.sql = new DatabaseSync(path.join(dir, 'cloud.db'));
  s.sql.prepare('INSERT INTO relays (id,name,secret,created,last_seen,enabled) VALUES (?,?,?,?,?,1)').run(device, 'audit', secret, Math.floor(Date.now() / 1000), Math.floor(Date.now() / 1000));
  return s;
}
const event = (amount, extra = {}) => {
  const b = { device, source: 'wechat', amount, at: Math.floor(Date.now() / 1000), nonce: crypto.randomBytes(8).toString('hex'), eventId: crypto.randomBytes(32).toString('hex'), text: `到账 ${amount / 100}元`, ...extra };
  const fields = [b.device, b.source, b.amount, b.at, b.nonce, b.eventId, digest(b.text)];
  b.sign = crypto.createHmac('sha256', secret).update(fields.join('\n')).digest('hex'); return b;
};
before(async () => { live = await server('live'); mock = await server('mock', true); provider = await server('provider', false, true); });
after(async () => { for (const s of [live, mock, provider]) if (s) { await s.stop(); s.sql?.close(); } fs.rmSync(TMP, { recursive: true, force: true }); });

test('#10 正式环境模拟支付关闭；测试环境不能支付真实订单', async () => {
  const order = (await live.api('/api/order/manual', { plan: 'basic' })).body;
  assert.equal((await live.form('/api/pay/mock', { order: order.order })).status, 404);
  assert.equal((await fetch(live.base + '/mock-pay?order=' + order.order)).status, 404);
  assert.equal((await live.api('/api/order/' + order.order)).body.status, 'pending');
  const manual = (await mock.api('/api/order/manual', { plan: 'basic' })).body;
  assert.equal((await mock.form('/api/pay/mock', { order: manual.order })).status, 409);
  const valid = (await mock.api('/api/pay/create', { plan: 'basic' })).body;
  assert.equal((await mock.form('/api/pay/mock', { order: valid.order })).status, 302);
  assert.equal((await mock.api('/api/order/' + valid.order)).body.status, 'paid');
  const expired = (await mock.api('/api/pay/create', { plan: 'basic' })).body;
  mock.sql.prepare('UPDATE orders SET created=? WHERE id=?').run(Math.floor(Date.now() / 1000) - 1000, expired.order);
  assert.equal((await mock.form('/api/pay/mock', { order: expired.order })).status, 409);
  assert.equal((await live.form('/api/pay/notify', { out_trade_no: order.order, trade_status: 'TRADE_SUCCESS' })).status, 503);
  const online = (await provider.api('/api/pay/create', { plan: 'basic', channel: 'wxpay' })).body;
  const notify = async extra => {
    const b = { pid: 'audit-merchant', out_trade_no: online.order, type: 'wxpay', money: '10.00', trade_status: 'TRADE_SUCCESS', ...extra };
    const sign = crypto.createHash('md5').update(Object.keys(b).sort().map(k => `${k}=${b[k]}`).join('&') + 'audit-provider-key').digest('hex');
    return provider.form('/api/pay/notify', { ...b, sign, sign_type: 'MD5' });
  };
  for (const bad of [{ pid: 'wrong' }, { type: 'alipay' }, { money: '0.01' }, { out_trade_no: (await provider.api('/api/order/manual', { plan: 'basic' })).body.order }]) assert.equal((await notify(bad)).status, 400);
  assert.equal((await provider.api('/api/order/' + online.order)).body.status, 'pending');
  assert.equal((await notify({})).status, 200); assert.equal((await notify({})).status, 200);
  assert.equal(provider.sql.prepare('SELECT COUNT(*) n FROM codes WHERE order_no=?').get(online.order).n, 1);
});

test('#11 签名通知仅记录线索，不自动发码；原文和金额均绑定签名', async () => {
  const order = (await live.api('/api/order/relay', { plan: 'basic' })).body;
  const b = event(order.amount);
  const r = await live.api('/api/relay/notify', b);
  assert.equal(r.status, 200); assert.equal(r.body.pendingVerification, true); assert.equal(r.body.matched, false);
  const state = (await live.api('/api/order/' + order.order)).body;
  assert.equal(state.status, 'pending'); assert.equal(state.code, null);
  assert.equal((await live.api('/api/relay/notify', { ...b, text: 'fake' })).status, 403);
  assert.equal((await live.api('/api/relay/notify', { ...b, amount: order.amount + 1 })).status, 403);
  assert.equal(live.sql.prepare('SELECT COUNT(*) n FROM codes').get().n, 0);
});

test('#12 重试和重放只记录一次；重启后幂等；金额不立即复用', async () => {
  const order = (await live.api('/api/order/relay', { plan: 'plus' })).body;
  const b = event(order.amount);
  const first = await live.api('/api/relay/notify', b);
  assert.equal(first.status, 200);
  const csrfPage = await (await fetch(live.base + '/admin', { headers: { Authorization: admin } })).text();
  const csrf = /name=csrf value="([a-f0-9]+)"/.exec(csrfPage)?.[1]; assert.ok(csrf);
  assert.equal((await live.form('/admin/order', { id: order.order }, true)).status, 403);
  assert.equal((await live.form('/admin/order', { id: order.order, csrf }, true)).status, 200);
  assert.equal((await live.api('/api/order/' + order.order)).body.status, 'paid');
  const next = (await live.api('/api/order/relay', { plan: 'plus' })).body;
  assert.notEqual(next.amount, order.amount);
  assert.deepEqual((await live.api('/api/relay/notify', b)).body, first.body);
  await live.stop(); await live.start();
  assert.deepEqual((await live.api('/api/relay/notify', event(order.amount, { eventId: b.eventId, text: b.text }))).body, first.body);
  assert.equal((await live.api('/api/relay/notify', event(order.amount + 1, { eventId: b.eventId }))).status, 409);
  assert.equal((await live.api('/api/relay/notify', event(order.amount, { nonce: b.nonce }))).status, 409);
  assert.equal(live.sql.prepare('SELECT COUNT(*) n FROM relay_events WHERE event_id=?').get(b.eventId).n, 1);
  assert.equal(live.sql.prepare('SELECT COUNT(*) n FROM codes WHERE order_no=?').get(order.order).n, 1);
  assert.equal((await live.api('/api/order/' + next.order)).body.status, 'pending');
});

test('#24 测试模式支付页面的订单参数在正文及属性中均转义', async () => {
  const payload = '\"><img src=x onerror=alert(1)><script>alert(2)</script>';
  const r = await fetch(mock.base + '/mock-pay?order=' + encodeURIComponent(payload));
  assert.equal(r.status, 200);
  const html = await r.text();
  assert.ok(!html.includes('<img')); assert.ok(!html.includes('<script>'));
  assert.ok(html.includes('&quot;&gt;&lt;img'));
  assert.equal((await fetch(live.base + '/mock-pay?order=' + encodeURIComponent(payload))).status, 404);
});
