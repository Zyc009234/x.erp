// Real HTTP + SQLite integration. No mocks for stock/cost posting.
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
const root = path.resolve(import.meta.dirname, '..'),
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'xerp-project-'));
let server,
  base,
  admin,
  manager,
  worker,
  db,
  logs = '';
const key = () => crypto.randomUUID(),
  date = () => {
    const d = new Date();
    return (
      d.getFullYear() +
      '-' +
      String(d.getMonth() + 1).padStart(2, '0') +
      '-' +
      String(d.getDate()).padStart(2, '0')
    );
  };
const all = [
  'project.view',
  'project.create',
  'project.edit',
  'project.approve',
  'project.close',
  'project.all',
  'project.task',
  'project.work',
  'project.accept',
  'project.document',
  'project.download',
  'project.upload',
  'project.publish',
  'project.cost',
  'project.costedit',
  'project.costapprove',
  'project.export',
  'inv.cost',
  'inv.view',
  'inv.in',
  'inv.out',
  'inv.others',
  'production.view',
  'production.create',
  'production.issue',
  'production.complete',
  'production.others',
  'bom',
  'prod.view',
  'sales',
  'purchase',
  'parties',
  'parties.all',
  'finance',
  'expense',
];
async function req(method, url, body, token = admin) {
  const r = await fetch(base + url, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: r.status, body: await r.json() };
}
async function ok(method, url, body, token = admin) {
  const r = await req(method, url, body, token);
  assert.equal(r.status, 200, JSON.stringify(r));
  return r.body;
}
async function bad(status, method, url, body, token = admin) {
  const r = await req(method, url, body, token);
  assert.equal(r.status, status, JSON.stringify(r));
  return r.body;
}
const write = (url, body = {}, token = admin) => ok('POST', url, { idempotencyKey: key(), ...body }, token);
async function user(perms) {
  const name = 'pm' + key().slice(0, 7),
    role = await ok('POST', '/api/roles', { name, perms });
  const u = await ok('POST', '/api/users', {
    username: name,
    name,
    password: 'testing1234',
    roleId: role.id,
  });
  const l = await ok('POST', '/api/login', { username: name, password: 'testing1234' }, null);
  return { ...l, user: u };
}
async function project(extra = {}, token = admin) {
  return write('/api/projects', { name: '项目' + key(), ...extra }, token);
}
async function action(p, a, extra = {}, token = admin) {
  return write(`/api/projects/${p.id}/actions/${a}`, { version: p.version, ...extra }, token);
}
async function active(extra = {}) {
  let p = await project(extra);
  p = await action(p, 'submit');
  p = await action(p, 'approve', {}, manager.token);
  return p;
}
async function product(extra = {}) {
  return ok('POST', '/api/products', { name: '产品' + key(), unit: '个', ...extra });
}
async function production(p, extra = {}) {
  const m = await product({ stock: 100, cost: 1.23 }),
    f = await product();
  await ok('PUT', `/api/products/${f.id}/bom`, { lines: [{ productId: m.id, qty: 2 }] });
  const o = await write(`/api/projects/${p.id}/production-orders`, { productId: f.id, qty: 3, ...extra });
  return { m, f, o };
}
before(async () => {
  const probe = net.createServer();
  await new Promise((r) => probe.listen(0, '127.0.0.1', r));
  const port = probe.address().port;
  await new Promise((r) => probe.close(r));
  base = 'http://127.0.0.1:' + port;
  server = spawn(
    process.execPath,
    [path.join(root, 'src/server.js'), '--data', tmp, '--port', String(port), '--host', '127.0.0.1'],
    {
      env: { ...process.env, XERP_STATS_URL: '', XERP_FEEDBACK_URL: '', XERP_CLOUD_URL: '', XERP_DEMO: '0' },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
  server.stdout.on('data', (x) => (logs += x));
  server.stderr.on('data', (x) => (logs += x));
  for (let i = 0; i < 100; i++) {
    try {
      if ((await fetch(base + '/api/ping')).ok) break;
    } catch {}
    if (server.exitCode !== null) throw Error(logs);
    await new Promise((r) => setTimeout(r, 50));
  }
  admin = (await ok('POST', '/api/login', { username: 'admin', password: 'admin123' }, null)).token;
  await ok('PUT', '/api/settings', {
    modules: [
      'projects',
      'inventory',
      'products',
      'production',
      'bom',
      'sales',
      'purchase',
      'parties',
      'finance',
      'hr',
    ],
  });
  manager = await user(all);
  worker = await user(['project.view', 'project.work', 'project.document']);
  db = new DatabaseSync(path.join(tmp, 'erp.db'));
});
after(async () => {
  if (server?.exitCode === null) {
    server.kill();
    await once(server, 'exit');
  }
  db?.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('阶段1：立项编号、幂等、乐观锁、独立批准与计划基线', async () => {
  const b = { name: '幂等' + key(), idempotencyKey: key() };
  const p = await ok('POST', '/api/projects', b);
  assert.deepEqual(await ok('POST', '/api/projects', b), p);
  await bad(409, 'POST', '/api/projects', { ...b, name: '冲突' });
  await bad(409, 'PUT', `/api/projects/${p.id}`, { ...b, idempotencyKey: key(), version: 0 });
  let z = await action(p, 'submit');
  await bad(403, 'POST', `/api/projects/${p.id}/actions/approve`, {
    version: z.version,
    idempotencyKey: key(),
  });
  z = await action(z, 'approve', {}, manager.token);
  assert.equal(z.status, '执行中');
  const d = await ok('GET', `/api/projects/${p.id}`);
  assert.equal(d.baselines.length, 1);
  assert.ok(z.no);
});
test('阶段1：项目成员隔离覆盖列表、详情、旧 data 和写入口', async () => {
  const p = await project();
  await bad(403, 'GET', `/api/projects/${p.id}`, undefined, worker.token);
  assert.ok(!(await ok('GET', '/api/projects', undefined, worker.token)).some((x) => x.id === p.id));
  assert.ok(
    !(await ok('GET', '/api/data', undefined, worker.token)).data.projects.some((x) => x.id === p.id),
  );
  await write(`/api/projects/${p.id}/members`, { userId: worker.user.id }, admin);
  assert.equal((await ok('GET', `/api/projects/${p.id}`, undefined, worker.token)).project.id, p.id);
});
test('阶段1：任务依赖防循环、权重进度、独立验收', async () => {
  let p = await project();
  const t = await write(`/api/projects/${p.id}/tasks`, { name: '设计', weight: 3 }),
    u = await write(`/api/projects/${p.id}/tasks`, { name: '装配', weight: 1 });
  await write(`/api/projects/${p.id}/dependencies`, { beforeId: t.id, afterId: u.id });
  await bad(400, 'POST', `/api/projects/${p.id}/dependencies`, {
    beforeId: u.id,
    afterId: t.id,
    idempotencyKey: key(),
  });
  p = await action(p, 'submit');
  p = await action(p, 'approve', {}, manager.token);
  await bad(409, 'POST', `/api/projects/${p.id}/tasks/${u.id}/status`, {
    status: '进行中',
    version: u.version,
    idempotencyKey: key(),
  });
  let x = await write(`/api/projects/${p.id}/tasks/${t.id}/status`, {
    status: '待验收',
    progress: 99,
    version: t.version,
    note: '设计图纸已提交验收',
  });
  await bad(403, 'POST', `/api/projects/${p.id}/tasks/${t.id}/status`, {
    status: '已完成',
    version: x.version,
    idempotencyKey: key(),
  });
  await write(
    `/api/projects/${p.id}/tasks/${t.id}/status`,
    { status: '已完成', version: x.version, note: '核对图纸交付物通过' },
    manager.token,
  );
  assert.equal((await ok('GET', `/api/projects/${p.id}`)).progress.percent, 75);
});
test('阶段1：从任务创建生产复用 BOM 和唯一库存过账', async () => {
  let p = await project();
  const t = await write(`/api/projects/${p.id}/tasks`, { name: '制造', kind: '生产工序' });
  p = await action(p, 'submit');
  p = await action(p, 'approve', {}, manager.token);
  const { m, o } = await production(p, { taskId: t.id });
  const b = { idempotencyKey: key() };
  await ok('POST', `/api/production-orders/${o.id}/issue`, b);
  await ok('POST', `/api/production-orders/${o.id}/issue`, b);
  assert.equal(
    JSON.parse(db.prepare("SELECT data FROM docs WHERE col='products' AND id=?").get(m.id).data).stock,
    94,
  );
  await write(`/api/production-orders/${o.id}/complete`);
  const d = await ok('GET', `/api/production-orders/${o.id}`);
  assert.equal(d.projectId, p.id);
  assert.equal(d.taskId, t.id);
  assert.equal(d.costs.totalCents, 738);
});
test('阶段1：结项检查未结事项，项目取消不隐式冲库存', async () => {
  const p = await active();
  await production(p);
  await bad(409, 'POST', `/api/projects/${p.id}/actions/accept`, {
    version: p.version,
    idempotencyKey: key(),
  });
  await bad(409, 'POST', `/api/projects/${p.id}/actions/cancel`, {
    version: p.version,
    reason: '取消',
    idempotencyKey: key(),
  });
});

async function upload(p, name, buf, token = admin) {
  const u = await write(
    `/api/projects/${p.id}/uploads`,
    { name, size: buf.length, sha256: crypto.createHash('sha256').update(buf).digest('hex') },
    token,
  );
  await write(
    `/api/projects/${p.id}/uploads/${u.id}/chunks`,
    { seq: 0, data: buf.toString('base64') },
    token,
  );
  return write(`/api/projects/${p.id}/uploads/${u.id}/complete`, {}, token);
}
async function document(p, revision = 'A', documentId) {
  const f = await upload(p, 'drawing.pdf', Buffer.from('%PDF-1.7\nproject drawing\n'));
  let v = await write(`/api/projects/${p.id}/documents`, {
    title: '制造图',
    fileId: f.id,
    revision,
    documentId,
  });
  v = await write(`/api/projects/${p.id}/document-versions/${v.id}/actions/submit`);
  v = await write(
    `/api/projects/${p.id}/document-versions/${v.id}/actions/publish`,
    { reason: '既有订单保留旧版，新版用于后续订单' },
    manager.token,
  );
  return v;
}
test('阶段2：文件分片校验、路径限制和跨项目隔离', async () => {
  const p = await active(),
    q = await active();
  await bad(400, 'POST', `/api/projects/${p.id}/uploads`, {
    name: '../evil.pdf',
    size: 1,
    sha256: 'a'.repeat(64),
    idempotencyKey: key(),
  });
  const f = await upload(p, 'drawing.pdf', Buffer.from('%PDF-1.7\n'));
  await bad(400, 'POST', `/api/projects/${q.id}/documents`, {
    title: '跨项目',
    fileId: f.id,
    revision: 'A',
    idempotencyKey: key(),
  });
  const u = await write(`/api/projects/${p.id}/uploads`, {
    name: 'bad.pdf',
    size: 3,
    sha256: crypto.createHash('sha256').update('bad').digest('hex'),
  });
  await write(`/api/projects/${p.id}/uploads/${u.id}/chunks`, {
    seq: 0,
    data: Buffer.from('bad').toString('base64'),
  });
  await bad(400, 'POST', `/api/projects/${p.id}/uploads/${u.id}/complete`, { idempotencyKey: key() });
});
test('阶段2：独立发布、版本不可覆盖、生产图纸锁定与影响查询', async () => {
  const p = await active(),
    a = await document(p);
  const { o } = await production(p, { documentVersionIds: [a.id] });
  const b = await document(p, 'B', a.documentId);
  assert.notEqual(a.id, b.id);
  assert.deepEqual((await ok('GET', `/api/production-orders/${o.id}`)).documentVersionIds, [a.id]);
  assert.equal((await ok('GET', `/api/projects/${p.id}/document-versions/${a.id}/impact`)).length, 1);
  await bad(409, 'POST', `/api/projects/${p.id}/documents`, {
    fileId: a.fileId,
    revision: 'A',
    documentId: a.documentId,
    idempotencyKey: key(),
  });
  const r = await fetch(base + `/api/projects/${p.id}/document-versions/${a.id}/file`, {
    headers: { Authorization: 'Bearer ' + admin },
  });
  assert.equal(r.status, 200);
  assert.equal(r.headers.get('cache-control'), 'no-store');
  assert.ok((await r.text()).startsWith('%PDF-'));
});
test('阶段2：GLTF 禁止外链和路径引用，STL 原件可保存', async () => {
  const p = await active();
  const badModel = Buffer.from(
    JSON.stringify({ asset: { version: '2.0' }, buffers: [{ uri: '../../secret' }] }),
  );
  const u = await write(`/api/projects/${p.id}/uploads`, {
    name: 'model.gltf',
    size: badModel.length,
    sha256: crypto.createHash('sha256').update(badModel).digest('hex'),
  });
  await write(`/api/projects/${p.id}/uploads/${u.id}/chunks`, { seq: 0, data: badModel.toString('base64') });
  await bad(400, 'POST', `/api/projects/${p.id}/uploads/${u.id}/complete`, { idempotencyKey: key() });
  assert.equal((await upload(p, 'part.stl', Buffer.from('solid part\nendsolid part'))).ext, 'stl');
});
test('阶段2：图纸备份包含内容，损坏恢复整库回滚', async () => {
  const p = await active();
  await document(p);
  const b = await ok('GET', '/api/backup');
  assert.ok(b.data.projectManagement.files.length);
  const before = db.prepare('SELECT count(*) n FROM project_document_versions').get().n;
  b.data.projectManagement.files[0].data = Buffer.from('corrupt').toString('base64');
  await bad(400, 'POST', '/api/restore', b);
  assert.equal(db.prepare('SELECT count(*) n FROM project_document_versions').get().n, before);
});

async function taskProject() {
  let p = await project();
  const t = await write(`/api/projects/${p.id}/tasks`, { name: '工序', plannedMinutes: 60 });
  p = await action(p, 'submit');
  p = await action(p, 'approve', {}, manager.token);
  return { p, t };
}
test('阶段3：已批准工时按整数分计价，完工不允许重复手工加费', async () => {
  const { p, t } = await taskProject(),
    { o } = await production(p, { taskId: t.id });
  await write(`/api/production-orders/${o.id}/issue`);
  let w = await write(`/api/projects/${p.id}/worklogs`, {
    taskId: t.id,
    productionOrderId: o.id,
    date: date(),
    minutes: 61,
  });
  await bad(403, 'POST', `/api/projects/${p.id}/worklogs/${w.id}/approve`, {
    hourlyRateCents: 101,
    idempotencyKey: key(),
  });
  w = await write(`/api/projects/${p.id}/worklogs/${w.id}/approve`, { hourlyRateCents: 101 }, manager.token);
  assert.equal(w.amountCents, 103);
  let r = await ok('GET', `/api/projects/${p.id}/report`);
  assert.equal(r.wipCents, 841);
  await bad(409, 'POST', `/api/production-orders/${o.id}/complete`, {
    laborCents: 103,
    idempotencyKey: key(),
  });
  await write(`/api/production-orders/${o.id}/complete`);
  r = await ok('GET', `/api/projects/${p.id}/report`);
  assert.equal(r.wipCents, 0);
  assert.equal(r.manufacturedCents, 841);
  assert.equal(r.actualIncurredCents, 841);
  assert.ok(r.entries.every((e) => e.eventId && e.source.id));
  await bad(409, 'POST', `/api/projects/${p.id}/worklogs`, {
    taskId: t.id,
    productionOrderId: o.id,
    date: date(),
    minutes: 1,
    idempotencyKey: key(),
  });
});
test('阶段3：预算独立批准、成本权限及本人费率脱敏', async () => {
  const { p, t } = await taskProject();
  const b = await write(`/api/projects/${p.id}/budgets`, {
    material: 1000,
    labor: 200,
    revenueCents: 2000,
    remainingCents: 1200,
  });
  await bad(403, 'POST', `/api/projects/${p.id}/budgets/${b.id}/approve`, { idempotencyKey: key() });
  await write(`/api/projects/${p.id}/budgets/${b.id}/approve`, {}, manager.token);
  await write(`/api/projects/${p.id}/members`, { userId: worker.user.id });
  await write(`/api/projects/${p.id}/worklogs`, { taskId: t.id, date: date(), minutes: 1 }, worker.token);
  const r = await ok('GET', `/api/projects/${p.id}/report`, undefined, worker.token);
  assert.ok(!('profitCents' in r));
  assert.ok(!('entries' in r));
  const data = await ok('GET', `/api/projects/${p.id}/costs`, undefined, worker.token);
  assert.ok(!('rateCents' in data.worklogs[0]));
  assert.equal((await ok('GET', `/api/projects/${p.id}/report`)).forecastProfitCents, 800);
});
test('阶段3：报销来源跨项目分摊不得超额、重复付款不重复记成本', async () => {
  const p = await active(),
    q = await active();
  let ex = await ok('POST', '/api/expenses', {
    date: date(),
    applicant: '管理员',
    reason: '项目差旅',
    lines: [{ category: '差旅', amount: 10.01 }],
  });
  await ok('POST', `/api/expenses/${ex.id}/approve`, {});
  const a = await write(`/api/projects/${p.id}/allocations`, {
    sourceId: ex.id,
    sourceLine: 0,
    category: 'expense',
    amountCents: 600,
    basis: '费用归属',
  });
  await write(`/api/projects/${p.id}/allocations/${a.id}/approve`, {}, manager.token);
  await write(`/api/projects/${q.id}/allocations`, {
    sourceId: ex.id,
    sourceLine: 0,
    category: 'expense',
    amountCents: 401,
  });
  await bad(409, 'POST', `/api/projects/${q.id}/allocations`, {
    sourceId: ex.id,
    sourceLine: 0,
    category: 'expense',
    amountCents: 1,
    idempotencyKey: key(),
  });
  assert.equal((await ok('GET', `/api/projects/${p.id}/report`)).directExpenseCents, 600);
  await write(
    `/api/projects/${p.id}/cost-reversals`,
    { type: 'allocation', id: a.id, reason: '分摊撤销' },
    manager.token,
  );
  assert.equal((await ok('GET', `/api/projects/${p.id}/report`)).directExpenseCents, 0);
  assert.equal(db.prepare('SELECT count(*) n FROM project_cost_events WHERE project_id=?').get(p.id).n, 2);
});
test('阶段3：部分交付按实际出库结转，生产与交付不重复计项目投入', async () => {
  const p = await active(),
    { f, o } = await production(p);
  await write(`/api/production-orders/${o.id}/issue`);
  await write(`/api/production-orders/${o.id}/complete`);
  const c = await ok('POST', '/api/customers', { name: '客户' + key() });
  const sale = await ok('POST', '/api/orders/sales', {
    partyId: c.id,
    date: date(),
    projectId: p.id,
    items: [{ productId: f.id, qty: 3, price: 10 }],
  });
  await ok('POST', `/api/orders/sales/${sale.id}/ship`, {
    items: [{ line: 0, productId: f.id, qty: 2 }],
    shipKey: key(),
  });
  const r = await ok('GET', `/api/projects/${p.id}/report`);
  assert.equal(r.actualIncurredCents, 738);
  assert.equal(r.cogsCents, 492);
  assert.equal(r.revenueCents, 2000);
  assert.equal(r.profitCents, 1508);
  assert.equal(r.finishedBalanceCents, 246);
  const csv = await fetch(base + `/api/projects/${p.id}/report.csv`, {
    headers: { Authorization: 'Bearer ' + admin },
  });
  assert.equal(csv.status, 200);
  assert.ok((await csv.text()).includes('492'));
});

test('阶段4：物料预留统一约束所有出库，订单领料自动消耗且不重复扣库', async () => {
  const p = await active(),
    q = await active(),
    { m, f, o } = await production(p);
  const a = await write(`/api/projects/${p.id}/production-orders`, { productId: f.id, qty: 40 });
  const b = await write(`/api/projects/${q.id}/production-orders`, { productId: f.id, qty: 20 });
  const r = await write(`/api/projects/${p.id}/reservations`, { productionOrderId: a.id });
  assert.equal(r[0].remainingUnits, 800000);
  await bad(409, 'POST', `/api/production-orders/${b.id}/issue`, { idempotencyKey: key() });
  assert.equal(
    JSON.parse(db.prepare("SELECT data FROM docs WHERE col='products' AND id=?").get(m.id).data).stock,
    100,
  );
  await write(`/api/production-orders/${a.id}/issue`);
  assert.equal((await ok('GET', `/api/projects/${p.id}/reservations`))[0].status, '已领用');
  assert.equal(
    JSON.parse(db.prepare("SELECT data FROM docs WHERE col='products' AND id=?").get(m.id).data).stock,
    20,
  );
});
test('阶段4：计划变更独立审批，甘特与资源负荷有明确工时依据', async () => {
  const { p, t } = await taskProject();
  const resource = await write(`/api/projects/${p.id}/resources`, {
    kind: '设备',
    name: '加工中心',
    code: 'MC01',
    capacityMinutes: 480,
  });
  const c = await write(`/api/projects/${p.id}/plan-changes`, {
    reason: '安排机加工',
    tasks: [
      {
        id: t.id,
        resourceId: resource.id,
        startDate: '2026-11-30',
        endDate: '2026-11-30',
        plannedMinutes: 600,
      },
    ],
  });
  await bad(403, 'POST', `/api/projects/${p.id}/plan-changes/${c.id}/approve`, { idempotencyKey: key() });
  await write(`/api/projects/${p.id}/plan-changes/${c.id}/approve`, {}, manager.token);
  const schedule = await ok('GET', `/api/projects/${p.id}/schedule`);
  assert.equal(schedule.load[0].minutes, 600);
  assert.equal(schedule.load[0].overloaded, true);
  assert.equal(schedule.tasks[0].plannedMinutes, 600);
});
test('阶段4：STL真实转换为GLB，派生预览不覆盖原件和版本', async () => {
  const p = await active(),
    buf = Buffer.from(
      'solid part\nfacet normal 0 0 1\nouter loop\nvertex 0 0 0\nvertex 1 0 0\nvertex 0 1 0\nendloop\nendfacet\nendsolid part',
    ),
    f = await upload(p, 'part.stl', buf);
  const v = await write(`/api/projects/${p.id}/documents`, { title: '零件', fileId: f.id, revision: 'A' });
  const job = await write(`/api/projects/${p.id}/document-versions/${v.id}/conversions`);
  let done;
  for (let i = 0; i < 80; i++) {
    done = (await ok('GET', `/api/projects/${p.id}/conversions`)).find((j) => j.id === job.id);
    if (['已完成', '失败'].includes(done.status)) break;
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.equal(done.status, '已完成', JSON.stringify(done));
  const actual = JSON.parse(
    db.prepare('SELECT data FROM project_document_versions WHERE id=?').get(v.id).data,
  );
  assert.equal(actual.fileId, f.id);
  assert.ok(actual.previewFileId);
  const out = JSON.parse(
    db.prepare('SELECT data FROM project_file_objects WHERE id=?').get(actual.previewFileId).data,
  );
  assert.equal(fs.readFileSync(path.join(tmp, 'project-files', out.sha256)).toString('ascii', 0, 4), 'glTF');
});
test('阶段4：一张销售单可按明细分给多个项目，金额及成本守恒', async () => {
  const p = await active(),
    q = await active(),
    prod = await product({ stock: 3, cost: 1.23 }),
    customer = await ok('POST', '/api/customers', { name: '分配客户' + key() });
  const o = await ok('POST', '/api/orders/sales', {
    partyId: customer.id,
    date: date(),
    items: [{ productId: prod.id, qty: 3, price: 3 }],
  });
  await write(`/api/projects/${p.id}/business-allocations`, {
    sourceType: 'sales',
    sourceId: o.id,
    sourceLine: 0,
    qty: 2,
  });
  await write(`/api/projects/${q.id}/business-allocations`, {
    sourceType: 'sales',
    sourceId: o.id,
    sourceLine: 0,
    qty: 1,
  });
  await bad(409, 'POST', `/api/projects/${p.id}/business-allocations`, {
    sourceType: 'sales',
    sourceId: o.id,
    sourceLine: 0,
    qty: 1,
    idempotencyKey: key(),
  });
  await ok('POST', `/api/orders/sales/${o.id}/ship`, { shipKey: key() });
  const a = await ok('GET', `/api/projects/${p.id}/report`),
    b = await ok('GET', `/api/projects/${q.id}/report`);
  assert.equal(a.revenueCents + b.revenueCents, 900);
  assert.equal(a.cogsCents + b.cogsCents, 369);
});
test('阶段4：共享费用尾差分配守恒，跨项目权限检查整批回滚', async () => {
  const p = await active(),
    q = await active();
  const e = await ok('POST', '/api/expenses', {
    date: date(),
    applicant: '管理员',
    reason: '共享费用',
    lines: [{ category: '差旅', amount: 1 }],
  });
  await ok('POST', `/api/expenses/${e.id}/approve`, {});
  const rows = await write(`/api/projects/${p.id}/allocations/batch`, {
    sourceId: e.id,
    sourceLine: 0,
    amountCents: 100,
    targets: [
      { projectId: p.id, weight: 1 },
      { projectId: q.id, weight: 2 },
    ],
  });
  assert.equal(rows[0].amountCents, 33);
  assert.equal(rows[1].amountCents, 67);
  const before = db.prepare('SELECT count(*) n FROM project_allocations').get().n;
  await bad(404, 'POST', `/api/projects/${p.id}/allocations/batch`, {
    sourceId: e.id,
    sourceLine: 0,
    amountCents: 0,
    targets: [
      { projectId: p.id, weight: 1 },
      { projectId: 'missing', weight: 2 },
    ],
    idempotencyKey: key(),
  });
  assert.equal(db.prepare('SELECT count(*) n FROM project_allocations').get().n, before);
});

test('完整验收：新增任务和依赖须经计划审批，进度必须留依据', async () => {
  const { p, t } = await taskProject();
  await bad(409, 'POST', `/api/projects/${p.id}/tasks`, { name: '绕过变更', idempotencyKey: key() });
  await bad(400, 'POST', `/api/projects/${p.id}/tasks/${t.id}/status`, {
    status: '进行中',
    progress: 10,
    version: t.version,
    idempotencyKey: key(),
  });
  const c = await write(`/api/projects/${p.id}/plan-changes`, {
    reason: '新增验收工序',
    tasks: [{ name: '客户验收', kind: '里程碑', weight: 2 }],
  });
  await write(`/api/projects/${p.id}/plan-changes/${c.id}/approve`, {}, manager.token);
  assert.equal((await ok('GET', `/api/projects/${p.id}`)).tasks.length, 2);
  const budget = await write(`/api/projects/${p.id}/budgets`, { material: 100 });
  await write(
    `/api/projects/${p.id}/rejections`,
    { type: 'budget', id: budget.id, reason: '预算依据不足' },
    manager.token,
  );
  assert.equal((await ok('GET', `/api/projects/${p.id}/costs`)).budgets[0].status, '已驳回');
});
test('完整验收：生产专用撤销成对冲回，已消耗成品拒绝撤销', async () => {
  const p = await active(),
    { m, f, o } = await production(p);
  await write(`/api/production-orders/${o.id}/issue`);
  await write(`/api/production-orders/${o.id}/complete`);
  await write(`/api/projects/${p.id}/production-orders/${o.id}/cancel`, { reason: '客户取消' });
  const stored = (id) =>
    JSON.parse(db.prepare("SELECT data FROM docs WHERE col='products' AND id=?").get(id).data);
  assert.equal(stored(m.id).stock, 100);
  assert.equal(stored(f.id).stock, 0);
  assert.equal((await ok('GET', `/api/projects/${p.id}/report`)).actualIncurredCents, 0);
  const next = await write(`/api/projects/${p.id}/production-orders`, { productId: f.id, qty: 1 });
  await write(`/api/production-orders/${next.id}/issue`);
  await write(`/api/production-orders/${next.id}/complete`);
  await ok('POST', `/api/stock/${f.id}`, { mode: 'out', qty: 1, note: '已交付' });
  await bad(409, 'POST', `/api/projects/${p.id}/production-orders/${next.id}/cancel`, {
    reason: '不能撤销已使用产品',
    idempotencyKey: key(),
  });
});
test('完整验收：制造费用来自报销且只计一次，来源作废被成本冻结阻止', async () => {
  const p = await active(),
    { o } = await production(p);
  await write(`/api/production-orders/${o.id}/issue`);
  const ex = await ok('POST', '/api/expenses', {
    date: date(),
    applicant: '管理员',
    reason: '加工电费',
    lines: [{ category: '其他支出', amount: 0.01 }],
  });
  await ok('POST', `/api/expenses/${ex.id}/approve`, {});
  const a = await write(`/api/projects/${p.id}/allocations`, {
    sourceId: ex.id,
    sourceLine: 0,
    category: 'overhead',
    productionOrderId: o.id,
    amountCents: 1,
  });
  await write(`/api/projects/${p.id}/allocations/${a.id}/approve`, {}, manager.token);
  const done = await write(`/api/production-orders/${o.id}/complete`);
  assert.equal(done.costs.totalCents, 739);
  assert.equal((await ok('GET', `/api/projects/${p.id}/report`)).actualIncurredCents, 739);
  await bad(409, 'POST', `/api/expenses/${ex.id}/void`, { reason: '禁止使已完工成本失去来源' });
});
test('完整验收：跨项目销售退货冲减收入与原成本，不能重复冲回', async () => {
  const p = await active(),
    q = await active(),
    prod = await product({ stock: 3, cost: 1.23 }),
    customer = await ok('POST', '/api/customers', { name: '退货客户' + key() });
  const sale = await ok('POST', '/api/orders/sales', {
    partyId: customer.id,
    date: date(),
    items: [{ productId: prod.id, qty: 3, price: 3 }],
  });
  await write(`/api/projects/${p.id}/business-allocations`, {
    sourceType: 'sales',
    sourceId: sale.id,
    sourceLine: 0,
    qty: 2,
  });
  await write(`/api/projects/${q.id}/business-allocations`, {
    sourceType: 'sales',
    sourceId: sale.id,
    sourceLine: 0,
    qty: 1,
  });
  await ok('POST', `/api/orders/sales/${sale.id}/ship`, { shipKey: key() });
  const ret = await ok('POST', '/api/orders/salesReturn', {
    partyId: customer.id,
    srcId: sale.id,
    date: date(),
    items: [{ productId: prod.id, qty: 1, price: 3, srcLine: 0 }],
  });
  await ok('POST', `/api/orders/salesReturn/${ret.id}/post`, { note: '实际收到退回一件' });
  const a = await ok('GET', `/api/projects/${p.id}/report`),
    b = await ok('GET', `/api/projects/${q.id}/report`);
  assert.equal(a.revenueCents + b.revenueCents, 600);
  assert.equal(a.cogsCents + b.cogsCents, 246);
});
test('完整验收：来源业务权限与项目范围同时校验', async () => {
  const p = await active(),
    c = await ok('POST', '/api/customers', { name: '隔离客户' + key() }),
    prod = await product({ stock: 1, cost: 1 });
  const sale = await ok('POST', '/api/orders/sales', {
    partyId: c.id,
    date: date(),
    projectId: p.id,
    items: [{ productId: prod.id, qty: 1, price: 2 }],
  });
  const outsider = await user([
    'sales',
    'parties.all',
    'project.view',
    'production.view',
    'production.others',
    'inv.view',
    'inv.others',
  ]);
  await bad(403, 'POST', `/api/orders/sales/${sale.id}/ship`, {}, outsider.token);
  assert.ok(!(await ok('GET', '/api/orders/sales', undefined, outsider.token)).some((o) => o.id === sale.id));
  assert.ok(
    !(await ok('GET', '/api/data', undefined, outsider.token)).data.sales.some((o) => o.id === sale.id),
  );
});

test('完整验收：FIFO 与小额制造费计价仍保持分守恒', async () => {
  await ok('PUT', '/api/settings', { costMethod: 'fifo' });
  try {
    const p = await active(),
      { f, o } = await production(p);
    await write(`/api/production-orders/${o.id}/issue`);
    await write(`/api/production-orders/${o.id}/complete`, { overheadCents: 1 });
    const c = await ok('POST', '/api/customers', { name: 'FIFO客户' + key() });
    const sale = await ok('POST', '/api/orders/sales', {
      partyId: c.id,
      date: date(),
      projectId: p.id,
      items: [{ productId: f.id, qty: 3, price: 10 }],
    });
    await ok('POST', `/api/orders/sales/${sale.id}/ship`, { shipKey: key() });
    const r = await ok('GET', `/api/projects/${p.id}/report`);
    assert.equal(r.actualIncurredCents, 739);
    assert.equal(r.cogsCents, 739);
    assert.equal(r.finishedBalanceCents, 0);
  } finally {
    await ok('PUT', '/api/settings', { costMethod: 'avg' });
  }
});
test('完整验收：旧项目按稳定ID迁移并回填历史成本，不伪造财务结项', async () => {
  const p = await active(),
    { o } = await production(p);
  await write(`/api/production-orders/${o.id}/issue`);
  await write(`/api/production-orders/${o.id}/complete`);
  const legacy = { ...p, status: '已结束' };
  delete legacy.pmVersion;
  delete legacy.no;
  delete legacy.creatorId;
  delete legacy.managerId;
  db.prepare("UPDATE docs SET data=? WHERE col='projects' AND id=?").run(JSON.stringify(legacy), p.id);
  db.prepare('DELETE FROM project_cost_entries WHERE project_id=?').run(p.id);
  db.prepare('DELETE FROM project_cost_events WHERE project_id=?').run(p.id);
  db.prepare("UPDATE meta SET value='false' WHERE key='projectManagementMigration'").run();
  await ok('PUT', '/api/settings', {
    modules: [
      'projects',
      'inventory',
      'products',
      'production',
      'bom',
      'sales',
      'purchase',
      'parties',
      'finance',
      'hr',
    ],
  });
  const d = await ok('GET', `/api/projects/${p.id}`);
  assert.equal(d.project.id, p.id);
  assert.equal(d.project.status, '历史结束');
  assert.equal(d.project.legacyStatus, '已结束');
  assert.equal((await ok('GET', `/api/projects/${p.id}/report`)).actualIncurredCents, 738);
});
test('完整验收：直接领料退回复用原成本和库存链路，超退及重复冲回被阻止', async () => {
  const p = await active(),
    m = await product({ stock: 10, cost: 1.23 });
  const out = await ok('POST', '/api/stockdocs', {
    dir: 'out',
    type: '领料出库',
    projectId: p.id,
    date: date(),
    items: [{ productId: m.id, qty: 3 }],
  });
  assert.equal((await ok('GET', `/api/projects/${p.id}/report`)).directExpenseCents, 369);
  const returned = await write(`/api/projects/${p.id}/material-returns`, {
    sourceId: out.id,
    sourceLine: 0,
    qty: 1,
    reason: '余料退回',
  });
  assert.equal((await ok('GET', `/api/projects/${p.id}/report`)).directExpenseCents, 246);
  await bad(409, 'POST', `/api/projects/${p.id}/material-returns`, {
    sourceId: out.id,
    sourceLine: 0,
    qty: 3,
    idempotencyKey: key(),
  });
  await bad(409, 'POST', `/api/stockdocs/${out.id}/void`, { reason: '需先撤退料' });
  await ok('POST', `/api/stockdocs/${returned.id}/void`, { reason: '退料作废' });
  assert.equal((await ok('GET', `/api/projects/${p.id}/report`)).directExpenseCents, 369);
});
test('完整验收：制造成品与外购商品分开核对，实际关联和进度可追溯', async () => {
  const p = await active(),
    { f, o } = await production(p);
  await write(`/api/production-orders/${o.id}/issue`);
  await write(`/api/production-orders/${o.id}/complete`);
  const other = await product({ stock: 1, cost: 10 }),
    customer = await ok('POST', '/api/customers', { name: '混合项目客户' + key() });
  const sale = await ok('POST', '/api/orders/sales', {
    partyId: customer.id,
    date: date(),
    projectId: p.id,
    items: [{ productId: other.id, qty: 1, price: 20 }],
  });
  await ok('POST', `/api/orders/sales/${sale.id}/ship`, { shipKey: key() });
  const r = await ok('GET', `/api/projects/${p.id}/report`);
  assert.equal(r.cogsCents, 1000);
  assert.equal(r.finishedBalanceCents, 738);
  const d = await ok('GET', `/api/projects/${p.id}`);
  assert.ok(d.links.some((l) => l.sourceId === o.id));
  assert.equal(d.productionSummary[0].percent, 100);
});
test('完整验收：完整归档流式导出与恢复，图纸、事件和账号一致', async () => {
  const p = await active(),
    v = await document(p),
    file = JSON.parse(db.prepare('SELECT data FROM project_file_objects WHERE id=?').get(v.fileId).data);
  const r = await fetch(base + '/api/backup/archive', { headers: { Authorization: 'Bearer ' + admin } });
  assert.equal(r.status, 200);
  const archive = Buffer.from(await r.arrayBuffer());
  assert.equal(archive.toString('ascii', 0, 15), 'SQLite format 3');
  const archivedEvents = db.prepare('SELECT count(*) n FROM project_cost_events').get().n;
  fs.unlinkSync(path.join(tmp, 'project-files', file.sha256));
  const restored = await fetch(base + '/api/restore/archive', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + admin, 'Content-Type': 'application/octet-stream' },
    body: archive,
  });
  assert.equal(restored.status, 200, await restored.text());
  assert.ok(fs.existsSync(path.join(tmp, 'project-files', file.sha256)));
  assert.equal(db.prepare('SELECT count(*) n FROM project_cost_events').get().n, archivedEvents);
  admin = (await ok('POST', '/api/login', { username: 'admin', password: 'admin123' }, null)).token;
  assert.equal((await ok('GET', `/api/projects/${p.id}/documents`)).versions[0].fileId, file.id);
});
