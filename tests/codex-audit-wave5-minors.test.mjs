import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { start } from './helpers/open-api.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const html = fs.readFileSync(path.join(ROOT, 'src/index.html'), 'utf8');
const agri = fs.readFileSync(path.join(ROOT, 'src/agri-grain.js'), 'utf8');

function extractFn(name) {
  const idx = html.indexOf(`function ${name}(`);
  assert.ok(idx >= 0, `missing function ${name}`);
  let depth = 0, pdepth = 0, paramsDone = false, start = -1, inStr = null, esc = false;
  for (let i = idx; i < html.length; i++) {
    const ch = html[i];
    if (inStr) {
      if (esc) { esc = false; continue; }
      if (ch === '\\') { esc = true; continue; }
      if (ch === inStr) inStr = null;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') { inStr = ch; continue; }
    if (!paramsDone) { if (ch === '(') pdepth++; else if (ch === ')') { pdepth--; if (pdepth === 0) paramsDone = true; } continue; }
    if (ch === '{') { if (start < 0) start = i; depth++; }
    else if (ch === '}') { depth--; if (depth === 0) return html.slice(idx, i + 1); }
  }
  throw new Error(`unclosed function ${name}`);
}

test('Wave 5 — 1/4 G01: live document-files upload preserves filename and stores uploaderName separately', async () => {
  assert.ok(agri.includes('uploaderName:st.name,at:st.at,name,mime,size:buf.length'), 'agri-grain must store uploaderName separately from name');
  const h = await start();
  try {
    const pRes = await h.ok('POST', '/api/products', { name: 'FileTestProd', sku: 'FT-1', unit: '个', cost: 10, price: 20, stock: 5 });
    const pngBase64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
    const up = await h.ok('POST', `/api/document-files/products/${pRes.id}`, {
      idempotencyKey: 'w5-upload-key-0001',
      files: [{ name: 'original-invoice-scan.png', data: `data:image/png;base64,${pngBase64}` }],
    });
    assert.equal(up.length, 1);
    assert.equal(up[0].name, 'original-invoice-scan.png', 'uploaded filename must NOT be overwritten by uploader name');
    assert.ok(up[0].uploaderName, 'uploaderName must be preserved');
    const got = await h.ok('GET', `/api/document-files/products/${pRes.id}`);
    assert.equal(got.files[0].name, 'original-invoice-scan.png');
  } finally {
    await h.close();
  }
});

test('Wave 5 — 3/4 G01–G03: masked purchase copy/amount, copy/draft oSaveShip, today() docNo preview', () => {
  const ops = extractFn('orderOps');
  assert.ok(ops.includes("if (kind === 'purchase' && (typeof canCost !== 'function' || canCost())) m.push(tbtn('复制复购', 'uxCopyOrder', id));"), 'must hide purchase copy without cost perm');
  assert.ok(html.includes("if(kind==='purchase'&&typeof canCost==='function'&&!canCost())return toast('无成本权限，暂不可复制采购单','error');"), 'uxCopyOrder must guard cost perm');
  assert.ok(html.includes("'<span class=\"sub-t\">无权限</span>' : `<b>${money(orderTotal(o))}</b>`"), 'masked list amount must show 无权限');
  assert.ok(html.includes("(o&&o.id?(o.status==='待发货'||(!orderApproveOn('sales')&&o.status==='待审核')):!orderApproveOn('sales'))"), 'oSaveShip must check o&&o.id');
  assert.ok(html.includes('previewDocNo(sugKind, today())'), 'oSugNo must use today() matching server generation date');
  assert.ok(html.includes('序号以保存为准'), 'oSugNo must clarify sequence is assigned on save');
});

test('Wave 5 — 3/4 G04–G07 & 1/4 G05: semantic data-col-key mobile cards, touch targets, landscape, fold expand & KPI scope', () => {
  const semFn = extractFn('listColSemanticKey');
  const mapped = vm.runInNewContext(`${semFn}; [listColSemanticKey({t:'单号'}), listColSemanticKey({t:'商品'}), listColSemanticKey({t:'付款进度'}), listColSemanticKey({key:'custom', t:'自定义'})]`);
  assert.deepEqual(Array.from(mapped), ['docNo', 'items', 'payProg', 'custom']);
  assert.ok(html.includes('.ux-mobile-list td[data-col-key="items"],.ux-mobile-list td[data-col-key="dueDate"]'), 'mobile card hide CSS must use stable data-col-key');
  assert.ok(!html.includes('.ux-mobile-list td[data-label="商品"],.ux-mobile-list td[data-label="到期日"]'), 'old Chinese data-label hide rule must be replaced');
  assert.ok(html.includes('@media screen and (max-height:460px) and (orientation:landscape)'), 'landscape compact CSS must exist');
  assert.ok(html.includes('.toolbar .tb-left .btn,.toolbar .tb-right .btn{min-width:44px;min-height:44px;') || html.includes('.toolbar .tb-right .btn{min-height:44px;'), 'mobile touch targets must be enlarged');
  assert.ok(html.includes("${(kind === 'sales' || kind === 'purchase') ? `<details class=\"order-fold\" id=\"oFoldLogistics\""), 'return orders must omit empty oFoldLogistics');
  assert.ok(html.includes("if (pfFold) { pfFold.open = true;"), 'missing approver validation must open parent fold');
  assert.ok(html.includes('统计口径：本月 / 全期汇总，不随下方列表筛选变化'), 'order KPI scope label must exist');
});

test('Wave 5 — 4/4 G01–G03: manual navExtOpen only, collapsed icon/hit-target, no duplicate todo grid', () => {
  assert.ok(html.includes('efSum.addEventListener(\'click\', () => { setTimeout(() => { prefs.navExtOpen = !!ef.open; LS.set(\'prefs\', prefs); }, 0); });'), '4/4 G01: navExtOpen persists only on manual click');
  assert.ok(html.includes('.app.collapsed .nav-ext-fold>summary .nav-ext-txt{display:none}'), '4/4 G02: hide only text span when collapsed');
  assert.ok(html.includes('.app.collapsed .nav-ext-fold>summary{justify-content:center;min-height:36px;padding:8px 0}'), '4/4 G02: keep >=36px hit target when collapsed');
  assert.ok(html.includes('aria-label="行业与扩展"'), '4/4 G02: aria-label present on summary');
  assert.ok(html.includes('截至今日待处理'), '4/4 G03: accurate pending-as-of-today heading');
  assert.ok(html.includes("${(todoItems.length && !quickItems.length) ? '' :"), '4/4 G03: suppress redundant duplicate 待办事项 grid when bar shown');
});
