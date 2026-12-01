import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import net from 'node:net';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import assert from 'node:assert/strict';
const require = createRequire(import.meta.url);
export const { sign, canonicalTarget, signingText, transportAllowed } = require('../../src/open-api.js');
export const root = path.resolve(import.meta.dirname, '../..');
export async function freePort() {
  const s = net.createServer(); await new Promise((r, j) => { s.once('error', j); s.listen(0, '127.0.0.1', r); });
  const p = s.address().port; await new Promise(r => s.close(r)); return p;
}
export async function start(kind = 'server', options = {}) {
  const dir = options.dir || fs.mkdtempSync(path.join(os.tmpdir(), 'xerp-open-')), port = await freePort();
  const args = [path.join(root, 'src', kind + '.js'), '--data', dir, '--port', String(port), '--host', '127.0.0.1'];
  if (kind === 'portal') args.push('--base-port', String(await freePort()));
  const child = spawn(process.execPath, args, { env: { ...process.env, XERP_NO_DEMO: '1', XERP_DEMO: '', XERP_ADMIN_PASSWORD: 'open-test-123', XERP_STATS_URL: '', XERP_FEEDBACK_URL: '', ...options.env }, stdio: ['ignore', 'pipe', 'pipe'] });
  let logs = ''; child.stdout.on('data', b => { logs += b; }); child.stderr.on('data', b => { logs += b; });
  const base = 'http://127.0.0.1:' + port;
  for (let i = 0; i < 160; i++) {
    try { if ((await fetch(base + '/api/ping')).ok) break; } catch {}
    if (child.exitCode !== null || i === 159) throw new Error('Server did not start: ' + logs);
    await new Promise(r => setTimeout(r, 50));
  }
  const h = { child, dir, base, logs: () => logs, kind };
  h.admin = async (method, url, body, token = h.token) => {
    const response = await fetch(base + url, { method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: response.status, data: await response.json() };
  };
  h.ok = async (method, url, body, token = h.token) => {
    const r = await h.admin(method, url, body, token); assert.equal(r.status, 200, JSON.stringify(r)); return r.data;
  };
  const login = kind === 'portal' ? '/api/portal/login' : '/api/login';
  h.token = (await h.ok('POST', login, { username: 'admin', password: 'open-test-123', company: 'default' }, null)).token;
  h.close = async (remove = true, signal = 'SIGTERM') => {
    if (child.exitCode === null) { const done = new Promise(r => child.once('exit', r)); child.kill(signal); await done; }
    if (kind === 'portal') await new Promise(r => setTimeout(r, 300));
    if (remove) fs.rmSync(dir, { recursive: true, force: true });
  };
  return h;
}
export async function fixture(h, policy = {}, platform = 'taobao') {
  await h.ok('PUT', '/api/settings', { modules: ['inventory', 'products', 'sales', 'purchase', 'parties', 'finance'], docApprove: { in: false, out: false } });
  const customer = await h.ok('POST', '/api/customers', { name: '商城客户' });
  const product = await h.ok('POST', '/api/products', { sku: crypto.randomUUID(), name: '普通商品', unit: '个', stock: 500, cost: 2, price: 10, safety: 2, units: [{ name: '箱', rate: 3 }] });
  const warehouse = (await h.ok('GET', '/api/data')).data.warehouses[0];
  const shop = await h.ok('POST', '/api/ecommerce/shops', { name: '测试店', platform, externalShopId: crypto.randomUUID(), customerId: customer.id, warehouseId: warehouse.id });
  const scopes = ['products.read', 'inventory.read', 'customers.read', 'customers.write', 'sales_orders.read', 'sales_orders.write', 'order_status.read', 'events.order_paid.write'];
  const app = await h.ok('POST', '/api/integrations/apps', { name: '测试应用', scopes, shopIds: [shop.id], warehouseIds: [warehouse.id], productIds: [product.id], ...policy });
  const key = await h.ok('POST', `/api/integrations/apps/${app.id}/keys`, {});
  return { customer, product, warehouse, shop, app, key };
}
export function headers(key, method, url, raw = '', options = {}) {
  const timestamp = options.timestamp || String(Math.floor(Date.now() / 1000)), nonce = options.nonce || crypto.randomBytes(16).toString('hex');
  const idem = options.idem ?? (method === 'POST' ? crypto.randomUUID() : '');
  return { 'Content-Type': 'application/json', 'X-XERP-Key-Id': key.keyId, 'X-XERP-Timestamp': timestamp, 'X-XERP-Nonce': nonce,
    'X-XERP-Signature': sign(key.secret, method, url, Buffer.from(raw), timestamp, nonce, idem, key.keyId), ...(idem ? { 'Idempotency-Key': idem } : {}), ...options.headers };
}
export async function open(h, key, method, url, body, options = {}) {
  const raw = options.raw ?? (body === undefined ? '' : JSON.stringify(body));
  const response = await fetch(h.base + url, { method, headers: headers(key, method, url, raw, options), ...(method === 'GET' ? {} : { body: raw }) });
  return { status: response.status, data: await response.json() };
}
