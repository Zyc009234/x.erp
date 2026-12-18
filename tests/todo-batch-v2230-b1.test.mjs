import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { start, root } from './helpers/open-api.mjs';

const HTML = fs.readFileSync(path.join(root, 'src/index.html'), 'utf8');

test('#65: PR submit with any-mode flow containing applicant + B succeeds and B approves while A cannot self-approve', async t => {
  const h = await start();
  t.after(() => h.close());
  await h.ok('PUT', '/api/settings', { modules: ['inventory', 'products', 'sales', 'purchase', 'parties', 'finance', 'hr'] });

  const prRole = await h.ok('POST', '/api/roles', { name: '采购审批角色', perms: ['sales', 'purchase', 'purchase.request', 'purchase.request.approve', 'inv.view', 'inv.in', 'inv.out', 'parties', 'prod.view'] });
  await h.ok('POST', '/api/users', { username: 'userA', name: '员工A', password: 'Password1!', roleId: prRole.id });
  await h.ok('POST', '/api/users', { username: 'userB', name: '员工B', password: 'Password1!', roleId: prRole.id });

  // Configure default flow with mode:'any' containing both userA and userB
  await h.ok('PUT', '/api/purchase-request-flow', { steps: [{ name: '审批', mode: 'any', approvers: ['userA', 'userB'] }] });

  const prod = await h.ok('POST', '/api/products', { name: '缺货测试品', unit: '个', price: 100, cost: 60 });
  const cust = await h.ok('POST', '/api/customers', { name: '测试客户A' });
  const so = await h.ok('POST', '/api/orders/sales', { partyId: cust.id, date: '2026-12-17', items: [{ productId: prod.id, qty: 5, price: 100 }] });

  const tokA = (await h.ok('POST', '/api/login', { username: 'userA', password: 'Password1!' })).token;
  const tokB = (await h.ok('POST', '/api/login', { username: 'userB', password: 'Password1!' })).token;
  const reqAs = async (tok, m, u, b) => {
    const res = await fetch(h.base + u, { method: m, headers: { 'content-type': 'application/json', authorization: 'Bearer ' + tok }, body: b ? JSON.stringify(b) : undefined });
    return { status: res.status, data: await res.json().catch(() => ({})) };
  };

  const whId = (await h.ok('GET', '/api/data')).data.warehouses[0].id;
  // User A creates PR from sales order shortage
  const prRes = await reqAs(tokA, 'POST', `/api/orders/sales/${so.id}/purchase-requests`, {
    purpose: '销售单缺货申请', date: '2026-12-17', wh: whId,
    salesSource: { orderId: so.id, orderNo: so.no, wh: whId },
    items: [{ productId: prod.id, qty: 5, sourceLineId: so.items[0].lineId }],
    idempotencyKey: 'pr-65-create-1',
  });
  assert.equal(prRes.status, 200, JSON.stringify(prRes.data));
  const pr = prRes.data;

  // User A submits PR -> should succeed by stripping self from 'any' step, leaving userB
  const subRes = await reqAs(tokA, 'POST', `/api/purchase-requests/${pr.id}/actions/submit`, { version: pr.version, idempotencyKey: 'pr-65-sub-1' });
  assert.equal(subRes.status, 200, JSON.stringify(subRes.data));
  assert.equal(subRes.data.status, '待审');
  assert.deepEqual(subRes.data.steps[0].approvers, ['userB']);

  // User A still cannot self-approve
  const selfApp = await reqAs(tokA, 'POST', `/api/purchase-requests/${pr.id}/actions/approve`, { version: subRes.data.version, idempotencyKey: 'pr-65-self-1' });
  assert.equal(selfApp.status, 403);

  // User B approves cleanly
  const appB = await reqAs(tokB, 'POST', `/api/purchase-requests/${pr.id}/actions/approve`, { version: subRes.data.version, idempotencyKey: 'pr-65-appB-1' });
  assert.equal(appB.status, 200, JSON.stringify(appB.data));
  assert.equal(appB.data.status, '批准');

  // If flow has mode:'all' with userA, submit MUST still reject self-approval
  await h.ok('PUT', '/api/purchase-request-flow', { steps: [{ name: '会签', mode: 'all', approvers: ['userA', 'userB'] }] });
  const pr2Res = await reqAs(tokA, 'POST', '/api/purchase-requests', { purpose: '会签测试', date: '2026-12-17', items: [{ productId: prod.id, qty: 1, unit: '个' }], idempotencyKey: 'pr-65-create-2' });
  assert.equal(pr2Res.status, 200, JSON.stringify(pr2Res.data));
  const pr2 = pr2Res.data;
  const sub2 = await reqAs(tokA, 'POST', `/api/purchase-requests/${pr2.id}/actions/submit`, { version: pr2.version, idempotencyKey: 'pr-65-sub-2' });
  assert.equal(sub2.status, 400);
  assert.match(sub2.data.error || '', /申请人不能审批本人申请/);
});

test('#66: Employee created before/separately from user account shows linked username instead of 未开账号', async t => {
  const h = await start();
  t.after(() => h.close());
  await h.ok('PUT', '/api/settings', { modules: ['inventory', 'products', 'sales', 'purchase', 'parties', 'finance', 'hr'] });

  // 1) Create employee first, then user account with same name via /api/users
  const emp = await h.ok('POST', '/api/employees', { name: '潍坊员工甲', position: '库管', salary: 5000, status: '在职' });
  const roles = await h.ok('GET', '/api/roles');
  await h.ok('POST', '/api/users', { username: 'wf_emp1', name: '潍坊员工甲', password: 'Password1!', roleId: roles[0].id });

  const d1 = await h.ok('GET', '/api/data');
  const found = d1.data.employees.find(e => e.id === emp.id);
  assert.equal(found.username, 'wf_emp1');
  assert.ok(found.userId);

  // 2) Create user first, then employee with same name -> visibleData matches uniquely
  await h.ok('POST', '/api/users', { username: 'wf_emp2', name: '潍坊员工乙', password: 'Password1!', roleId: roles[0].id });
  const emp2 = await h.ok('POST', '/api/employees', { name: '潍坊员工乙', position: '销售', salary: 6000, status: '在职' });
  const d2 = await h.ok('GET', '/api/data');
  const found2 = d2.data.employees.find(e => e.id === emp2.id);
  assert.equal(found2.username, 'wf_emp2');

  // 3) Duplicate employee names must NOT falsely bind to a single user
  await h.ok('POST', '/api/employees', { name: '同名员工', position: '文员', salary: 4000, status: '在职' });
  await h.ok('POST', '/api/employees', { name: '同名员工', position: '文员', salary: 4000, status: '在职' });
  await h.ok('POST', '/api/users', { username: 'dup_user', name: '同名员工', password: 'Password1!', roleId: roles[0].id });
  const d3 = await h.ok('GET', '/api/data');
  const dups = d3.data.employees.filter(e => e.name === '同名员工');
  assert.equal(dups.filter(e => e.username === 'dup_user').length, 0);
});

test('#67: Todos support multi-line detail note (>500 chars) and secondary editing via PUT', async t => {
  const h = await start();
  t.after(() => h.close());
  await h.ok('PUT', '/api/settings', { modules: ['inventory', 'products', 'sales', 'purchase', 'parties', 'finance', 'hr'] });

  const longNote = '第一行：核对客户报价\n第二行：确认运费\n' + '明细备注'.repeat(160);
  const created = await h.ok('POST', '/api/todos', { title: '跟进智汇科技订单', note: longNote, dueDate: '2026-12-20', priority: 'high', scope: 'team' });
  assert.equal(created.title, '跟进智汇科技订单');
  assert.ok(created.note.length > 600);

  const updated = await h.ok('PUT', `/api/todos/${created.id}`, { title: '跟进智汇科技订单（已二次编辑）', note: '已电话确认\n下周一发货', priority: 'normal', dueDate: '2026-12-22' });
  assert.equal(updated.title, '跟进智汇科技订单（已二次编辑）');
  assert.equal(updated.note, '已电话确认\n下周一发货');
  assert.equal(updated.priority, 'normal');

  assert.match(HTML, /id="wbTdNote"/);
  assert.match(HTML, /data-wb-td-edit=/);
  assert.match(HTML, /id="wbTdEditTitle"/);
  assert.match(HTML, /id="wbTdEditNote"/);
  assert.match(HTML, /id="wbTdEditSave"/);
});

test('#63, #64, #70: Sales ops order, stockDoc redo permissions/restrictions, and vehicle search preserves focus', () => {
  // #63: orderOps puts 发货 -> 编辑 -> 收款 before 查看/复制复购/生成销售合同/生成采购申请
  const opsStart = HTML.indexOf('function orderOps(kind, o) {');
  const opsEnd = HTML.indexOf('\n// 可搜索的客户', opsStart);
  const ctx = vm.createContext({
    ORD: {
      sales: { db: 'sales', payWord: '收款', paidKey: 'received', statuses: ['待发货', '已发货', '已完成', '已作废'] },
      salesReturn: { db: 'salesReturns', srcOk: ['已发货', '已完成'], statuses: ['待入库', '已入库', '已作废'] },
    },
    db: { stockDocs: [] },
    tbtn: (label) => `[${label}]`,
    unpaidOf: () => 100,
    can: () => true,
    isAdmin: () => true,
    orderApproveOn: () => false,
    orderHasDocs: () => false,
    byId: () => null,
  });
  vm.runInContext(HTML.slice(opsStart, opsEnd), ctx);

  const opsPending = ctx.orderOps('sales', { id: 's1', status: '待发货', items: [] });
  assert.ok(opsPending.indexOf('[发货]') < opsPending.indexOf('[编辑]'));
  assert.ok(opsPending.indexOf('[编辑]') < opsPending.indexOf('[收款]'));
  assert.ok(opsPending.indexOf('[收款]') < opsPending.indexOf('[查看]'));
  assert.ok(opsPending.indexOf('[查看]') < opsPending.indexOf('[复制复购]'));

  const opsShipped = ctx.orderOps('sales', { id: 's2', status: '已发货', items: [] });
  assert.ok(opsShipped.indexOf('[完成]') < opsShipped.indexOf('[编辑]'));
  assert.ok(opsShipped.indexOf('[编辑]') < opsShipped.indexOf('[收款]'));
  assert.ok(opsShipped.indexOf('[收款]') < opsShipped.indexOf('[退货]'));
  assert.ok(opsShipped.indexOf('[退货]') < opsShipped.indexOf('[查看]'));

  // #64: canDocRedo checks statuses, perms, store scope, and special linked docs
  const redoStart = HTML.indexOf('const isSpecialLinkedDoc =');
  const redoEnd = HTML.indexOf('\nconst canDocEdit =', redoStart);
  const ctx2 = vm.createContext({
    ME: { id: 'u1', allowedStores: ['wh_a'] },
    META: { defaultWh: 'wh_main' },
    can: p => p === 'inv.in' || p === 'inv.out',
  });
  const { canDocRedo } = vm.runInContext(HTML.slice(redoStart, redoEnd) + '; ({ canDocRedo })', ctx2);
  assert.equal(canDocRedo({ dir: 'in', status: '已作废', creatorId: 'u1', wh: 'wh_a' }), true);
  assert.equal(canDocRedo({ dir: 'out', status: '正常', creatorId: 'u1', wh: 'wh_a' }), true);
  assert.equal(canDocRedo({ dir: 'in', status: '已驳回', creatorId: 'u1', wh: 'wh_a' }), true);
  assert.equal(canDocRedo({ dir: 'in', status: '待审核', creatorId: 'u1', wh: 'wh_a' }), false);
  assert.equal(canDocRedo({ dir: 'in', status: '已作废', creatorId: 'u2', wh: 'wh_a' }), false); // other user without inv.others
  assert.equal(canDocRedo({ dir: 'in', status: '已作废', creatorId: 'u1', wh: 'wh_b' }), false); // cross-store blocked
  assert.equal(canDocRedo({ dir: 'in', status: '已作废', creatorId: 'u1', wh: 'wh_a', srcOrderKind: 'grain' }), false);
  assert.equal(canDocRedo({ dir: 'in', status: '已作废', creatorId: 'u1', wh: 'wh_a', projectReturnOf: 'p1' }), false);
  assert.equal(canDocRedo({ dir: 'out', status: '已作废', creatorId: 'u1', wh: 'wh_a', productionOrderId: 'mo1' }), false);

  // #70: #gvSearch oninput updates #gvListBox locally via renderTable(), never calls renderGrainVehicles(body)
  const gvStart = HTML.indexOf('function renderGrainVehicles(body)');
  const gvEnd = HTML.indexOf('\nfunction renderGrainTransports', gvStart);
  const gvCode = HTML.slice(gvStart, gvEnd);
  assert.match(gvCode, /id="gvListBox"/);
  assert.match(gvCode, /\$?\('#gvSearch'\)\.oninput\s*=\s*\(\)\s*=>\s*\{\s*vf\.q\s*=.*renderTable\(\)/);
  assert.doesNotMatch(gvCode, /#gvSearch'\)\.oninput[\s\S]{0,120}renderGrainVehicles/);
});
