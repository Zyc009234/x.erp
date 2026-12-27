import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { start } from './helpers/open-api.mjs';

const require = createRequire(import.meta.url);
const { buildZip } = require('../src/xlsx-cell-patch.js');
const { qrSvg } = require('../src/qr-svg.js');
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const html = fs.readFileSync(path.join(root, 'src/index.html'), 'utf8');

function makeMinimalJpeg() {
  const soi = Buffer.from([0xff, 0xd8]);
  const sof0 = Buffer.alloc(13);
  sof0[0] = 0xff; sof0[1] = 0xc0; sof0.writeUInt16BE(11, 2);
  sof0[4] = 8; sof0.writeUInt16BE(8, 5); sof0.writeUInt16BE(8, 7); sof0[9] = 1;
  const sos = Buffer.from([0xff, 0xda, 0x00, 0x08, 0x01, 0x01, 0x00, 0x00, 0x3f, 0x00, 0xaa, 0xbb, 0xff, 0xd9]);
  return Buffer.concat([soi, sof0, sos]);
}

function makeBsXlsx(promoPrice = '95.00', tag = '') {
  const sstStrings = ['Item ID', 'Variation ID', 'Campaign ID', 'Shop SKU', 'Original Price', 'Promo Price', '123456789012345678', '223456789012345678', 'CAMP-01', 'SKU-A'];
  const sstXml = `<?xml version="1.0" encoding="UTF-8"?><sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" count="${sstStrings.length}" uniqueCount="${sstStrings.length}">${sstStrings.map(s => `<si><t>${s}</t></si>`).join('')}</sst>`;
  const sheet1 = `<?xml version="1.0" encoding="UTF-8"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>
    <row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c><c r="C1" t="s"><v>2</v></c><c r="D1" t="s"><v>3</v></c><c r="E1" t="s"><v>4</v></c><c r="F1" t="s"><v>5</v></c></row>
    <row r="2"><c r="A2" t="s"><v>6</v></c><c r="B2" t="s"><v>7</v></c><c r="C2" t="s"><v>8</v></c><c r="D2" t="s"><v>9</v></c><c r="E2"><v>200</v></c><c r="F2"><v>${promoPrice}</v></c></row>
  </sheetData></worksheet>`;
  return buildZip({
    'xl/workbook.xml': `<?xml version="1.0" encoding="UTF-8"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Products" sheetId="1" r:id="rId1"/></sheets></workbook>`,
    'xl/_rels/workbook.xml.rels': `<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>`,
    'xl/styles.xml': `<?xml version="1.0" encoding="UTF-8"?><styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"/>`,
    'xl/sharedStrings.xml': sstXml,
    'xl/worksheets/sheet1.xml': sheet1,
    ...(tag ? { 'docProps/core.xml': `<?xml version="1.0" encoding="UTF-8"?><cp:coreProperties>${tag}</cp:coreProperties>` } : {}),
  });
}

test('Dot R6 #202: changing quotation customer, terms, or canceling revokes previous public share token', async t => {
  const srv = await start();
  t.after(srv.close);
  await srv.ok('PUT', '/api/settings', { modules: ['inventory', 'products', 'sales', 'parties', 'finance'] });
  const cA = await srv.ok('POST', '/api/customers', { name: '客户A' });
  const cB = await srv.ok('POST', '/api/customers', { name: '客户B' });
  const prod = await srv.ok('POST', '/api/products', { name: '报价测试品', sku: 'QT-R6', unit: '件', price: 100, cost: 40 });
  const d = '2026-12-27', exp = '2027-01-31';

  const q = await srv.ok('POST', '/api/quotations', {
    partyId: cA.id, date: d, validUntil: exp, items: [{ productId: prod.id, qty: 2, price: 100 }],
  });
  const s1 = await srv.ok('POST', `/api/quotations/${q.id}/share`, { action: 'enable', expiresAt: exp });
  const pub1 = await fetch(`${srv.base}/api/public/quote/${s1.shareToken}?format=json`);
  assert.equal(pub1.status, 200);
  assert.equal((await pub1.json()).customerName, '客户A');

  // Switch customer A -> B: old share link MUST immediately return 404
  const q2 = await srv.ok('PUT', `/api/quotations/${q.id}`, {
    partyId: cB.id, date: d, validUntil: exp, version: q.version + 1, items: [{ productId: prod.id, qty: 2, price: 100 }],
  });
  assert.equal(q2.shareRevoked, true);
  assert.equal(q2.shareRevokedReason, 'customer_changed');
  assert.equal((await fetch(`${srv.base}/api/public/quote/${s1.shareToken}?format=json`)).status, 404);

  // Re-share for Customer B -> shows Customer B only
  const s2 = await srv.ok('POST', `/api/quotations/${q.id}/share`, { action: 'enable', expiresAt: exp });
  const pub2 = await (await fetch(`${srv.base}/api/public/quote/${s2.shareToken}?format=json`)).json();
  assert.equal(pub2.customerName, '客户B');

  // Revise price -> old share link MUST return 404
  const q3 = await srv.ok('PUT', `/api/quotations/${q.id}`, {
    partyId: cB.id, date: d, validUntil: exp, version: q2.version + 1, items: [{ productId: prod.id, qty: 2, price: 150 }],
  });
  assert.equal(q3.shareRevokedReason, 'content_revised');
  assert.equal((await fetch(`${srv.base}/api/public/quote/${s2.shareToken}?format=json`)).status, 404);

  // Re-share then cancel -> returns 404
  const s3 = await srv.ok('POST', `/api/quotations/${q.id}/share`, { action: 'enable', expiresAt: exp });
  await srv.ok('POST', `/api/quotations/${q.id}/actions/cancel`, { version: q3.version + 1 });
  assert.equal((await fetch(`${srv.base}/api/public/quote/${s3.shareToken}?format=json`)).status, 404);
});

test('Dot R6 #203: repair refund blocks direct receipt reversal until refund reversed; multi-receipt & part-return guarded', async t => {
  const srv = await start();
  t.after(srv.close);
  await srv.ok('PUT', '/api/settings', { modules: ['inventory', 'products', 'sales', 'parties', 'finance', 'repairs'] });
  const boot = (await srv.ok('GET', '/api/data')).data;
  const acctId = boot.accounts[0].id;
  const wh = boot.warehouses[0].id;
  const part = await srv.ok('POST', '/api/products', { name: '主板', sku: 'MB-R6', unit: '块', price: 40, cost: 20 });
  await srv.ok('POST', `/api/stock/${part.id}`, { mode: 'in', qty: 5, wh, price: 20 });

  // Case 1: pay 100 -> refund 40 -> net 60 -> deleting 100 receipt MUST fail 409 (never clamp to 0!)
  const ro = await srv.ok('POST', '/api/repairs', {
    deviceName: '笔记本', customerName: '王五', wh,
    serviceItems: [{ name: '维修费', amount: 100 }],
  });
  await srv.ok('POST', `/api/repairs/${ro.id}/pay`, { amount: 100, account: acctId });
  await srv.ok('POST', `/api/repairs/${ro.id}/refund`, { amount: 40, account: acctId });
  const d1 = (await srv.ok('GET', '/api/data')).data;
  const inc1 = d1.finance.find(f => f.ref === ro.no && f.category === '维修收款');
  const ref1 = d1.finance.find(f => f.ref === ro.no && f.category === '维修退款');
  assert.equal(d1.repairOrders.find(r => r.id === ro.id).paid, 60);

  const badDel = await srv.admin('DELETE', `/api/repairs/${ro.id}/pays/${inc1.id}`, { reason: '误删测试' });
  assert.equal(badDel.status, 409);
  assert.match(badDel.data.error, /先冲销关联维修退款/);

  // Ledger unchanged after rejection
  const d2 = (await srv.ok('GET', '/api/data')).data;
  assert.equal(d2.repairOrders.find(r => r.id === ro.id).paid, 60);
  assert.ok(d2.finance.some(f => f.id === inc1.id));
  assert.ok(d2.finance.some(f => f.id === ref1.id));

  // Reverse refund 40 first -> paid restores to 100 -> now reverse receipt 100 -> paid=0, ledger=0
  await srv.ok('DELETE', `/api/repairs/${ro.id}/pays/${ref1.id}`, { reason: '误录退款' });
  const d3 = (await srv.ok('GET', '/api/data')).data;
  assert.equal(d3.repairOrders.find(r => r.id === ro.id).paid, 100);
  await srv.ok('DELETE', `/api/repairs/${ro.id}/pays/${inc1.id}`, { reason: '冲销收款' });
  const d4 = (await srv.ok('GET', '/api/data')).data;
  assert.equal(d4.repairOrders.find(r => r.id === ro.id).paid, 0);
  assert.equal(d4.finance.filter(f => f.ref === ro.no).length, 0);

  // Case 2: multi-receipt (60 + 40) + refund 30 -> reversing 40 OK (net 30), then reversing 60 BLOCKED 409
  const ro2 = await srv.ok('POST', '/api/repairs', { deviceName: '打印机', customerName: '赵六', wh, serviceItems: [{ name: '检测维修', amount: 100 }] });
  await srv.ok('POST', `/api/repairs/${ro2.id}/pay`, { amount: 60, account: acctId });
  await srv.ok('POST', `/api/repairs/${ro2.id}/pay`, { amount: 40, account: acctId });
  await srv.ok('POST', `/api/repairs/${ro2.id}/refund`, { amount: 30, account: acctId });
  const d5 = (await srv.ok('GET', '/api/data')).data;
  const pay60 = d5.finance.find(f => f.ref === ro2.no && f.category === '维修收款' && f.amount === 60);
  const pay40 = d5.finance.find(f => f.ref === ro2.no && f.category === '维修收款' && f.amount === 40);
  await srv.ok('DELETE', `/api/repairs/${ro2.id}/pays/${pay40.id}`, {});
  assert.equal((await srv.ok('GET', '/api/data')).data.repairOrders.find(r => r.id === ro2.id).paid, 30);
  assert.equal((await srv.admin('DELETE', `/api/repairs/${ro2.id}/pays/${pay60.id}`, {})).status, 409);

  // Case 3: refund with part return shrinks totalAmount from 100 -> 60 -> reversing refund 40 MUST fail 409
  const ro3 = await srv.ok('POST', '/api/repairs', {
    deviceName: '台式机', customerName: '钱七', wh,
    parts: [{ productId: part.id, qty: 1, price: 40 }],
    serviceItems: [{ name: '工时', amount: 60 }],
  });
  await srv.ok('POST', `/api/repairs/${ro3.id}/pay`, { amount: 100, account: acctId });
  await srv.ok('POST', `/api/repairs/${ro3.id}/refund`, { amount: 40, account: acctId, removePartIndex: 0 });
  const d6 = (await srv.ok('GET', '/api/data')).data;
  const ref3 = d6.finance.find(f => f.ref === ro3.no && f.category === '维修退款');
  const rev3 = await srv.admin('DELETE', `/api/repairs/${ro3.id}/pays/${ref3.id}`, {});
  assert.equal(rev3.status, 409);
  assert.match(rev3.data.error, /超过当前工单应收总额/);
});

test('Dot R6 #205: applyPrintHeaderToTpl replaces ALL identity fields atomically without cross-company leakage', () => {
  const startFn = html.indexOf('function printHeaderChoices()');
  const endFn = html.indexOf('function printHeaderPickHtml(');
  assert.ok(startFn > 0 && endFn > startFn);
  const ctx = vm.createContext({
    db: {
      settings: {
        company: '主体A总公司',
        printHeaders: [
          { id: 'phB', name: '主体B', companyName: '主体B分公司', header: '', shopAddress: '', shopPhone: '', logo: '' },
          { id: 'phC', name: '主体C', companyName: '主体C有限公司', header: 'C税号999', shopAddress: 'C地址88号', shopPhone: '400-888-0000', logo: 'data:image/png;base64,CCC=' },
        ],
      },
    },
    prefs: { printHeaderId: '' },
  });
  vm.runInContext(html.slice(startFn, endFn), ctx);

  const baseTpl = {
    companyName: '主体A总公司',
    header: 'A税号111',
    shopAddress: 'A地址1号',
    shopPhone: '010-12345678',
    logo: 'data:image/png;base64,AAA=',
    tableW: 180,
    normalPageRows: 9,
    font: 'simhei',
  };

  // Switching to B (only companyName set) MUST clear A's header/address/phone/logo while keeping layout options
  const bTpl = ctx.applyPrintHeaderToTpl(baseTpl, 'phB');
  assert.equal(bTpl.companyName, '主体B分公司');
  assert.equal(bTpl._companyName, '主体B分公司');
  assert.equal(bTpl.header, '');
  assert.equal(bTpl.shopAddress, '');
  assert.equal(bTpl.shopPhone, '');
  assert.equal(bTpl.logo, '');
  assert.equal(bTpl.tableW, 180);
  assert.equal(bTpl.normalPageRows, 9);
  assert.equal(bTpl.font, 'simhei');

  // Switching B -> C -> B -> default leaves zero cross-company residue
  const cTpl = ctx.applyPrintHeaderToTpl(bTpl, 'phC');
  assert.equal(cTpl.companyName, '主体C有限公司');
  assert.equal(cTpl.shopPhone, '400-888-0000');
  const bAgain = ctx.applyPrintHeaderToTpl(cTpl, 'phB');
  assert.equal(bAgain.header, '');
  assert.equal(bAgain.shopAddress, '');
  assert.equal(bAgain.shopPhone, '');
  assert.equal(bAgain.logo, '');
  const defTpl = ctx.applyPrintHeaderToTpl(baseTpl, '');
  assert.equal(defTpl.companyName, '主体A总公司');
  assert.equal(defTpl.logo, 'data:image/png;base64,AAA=');
});

test('Dot R6 #218: absolute QR URL ignores spoofed Host; repair.intake-only role accepts into store B with photo access', async t => {
  const srv = await start();
  t.after(srv.close);
  await srv.ok('PUT', '/api/settings', {
    company: '多店维修集团',
    modules: ['inventory', 'products', 'sales', 'parties', 'finance', 'repairs'],
  });
  const w2 = await srv.ok('POST', '/api/warehouses', { name: '门店B仓' });

  // Configure trusted publicBaseUrl and verify spoofed Host header is strictly ignored
  await srv.ok('PUT', '/api/repair-intake/public-base', { publicBaseUrl: 'https://erp.company.example/' });
  const entry = await srv.ok('POST', '/api/repair-intake/entries', { name: '门店B前台', wh: w2.id });
  assert.equal(entry.qrUrlSource, 'configured');
  assert.equal(entry.publicUrl, `https://erp.company.example/r/default/${entry.entryToken}`);
  assert.equal(entry.qrSvg, qrSvg(entry.publicUrl, { size: 168 }), 'QR SVG must encode full absolute publicUrl');

  const spoofRes = await fetch(`${srv.base}/api/repair-intake/entries`, {
    headers: { Authorization: 'Bearer ' + srv.token, Host: 'evil.attacker.example' },
  });
  const spoofList = await spoofRes.json();
  assert.equal(spoofList[0].publicUrl, `https://erp.company.example/r/default/${entry.entryToken}`);

  // Customer submits repair with photo to store B entry
  const formCfg = await (await fetch(`${srv.base}/r/default/${entry.entryToken}?format=json`)).json();
  const jpgDataUrl = 'data:image/jpeg;base64,' + makeMinimalJpeg().toString('base64');
  const sub = await (await fetch(`${srv.base}/api/public/c/default/repair-intake/${entry.entryToken}/submit`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      submitTicket: formCfg.submitTicket, idempotencyKey: 'r6-store-b-001',
      contactName: '门店B客户', phone: '13900002222', deviceName: '收银机', faultDesc: '黑屏',
      photos: [{ name: 'screen.jpg', data: jpgDataUrl }],
    }),
  })).json();
  assert.match(sub.intakeNo, /^BX/);

  // Create dedicated repair.intake-only user restricted to Store B (w2)
  const role = await srv.ok('POST', '/api/roles', { name: '报修调度员', perms: ['repair.intake'] });
  await srv.ok('POST', '/api/users', { username: 'dispatch_b', name: '调度B', password: 'pw-12345', roleId: role.id, storeIds: [w2.id], whIds: [w2.id] });
  const op = await srv.ok('POST', '/api/login', { username: 'dispatch_b', password: 'pw-12345' }, null);

  // Queue + photo read succeed 200
  const q = await srv.ok('GET', '/api/repair-intakes', undefined, op.token);
  assert.equal(q.pendingCount, 1);
  const ik = q.items[0];
  assert.equal(ik.storeId, w2.id);
  const phRes = await fetch(`${srv.base}/api/repair-intakes/${ik.id}/photos/${ik.photos[0].id}`, { headers: { Authorization: 'Bearer ' + op.token } });
  assert.equal(phRes.status, 200);

  // Accept WITHOUT explicit wh -> MUST inherit Store B (w2), NOT default w1!
  const ro = await srv.ok('POST', '/api/repairs', {
    intakeId: ik.id, deviceName: ik.deviceName, customerName: ik.contactName, phone: ik.phone, faultDesc: ik.faultDesc,
  }, op.token);
  assert.equal(ro.wh, w2.id);
  assert.equal(ro.storeId, w2.id);
  assert.equal(ro.intakeSnapshot.originalWh, w2.id);

  // repair.intake-only user can read transferred photo, but CANNOT charge fees, pay, refund, or open regular repairs
  const df = await srv.ok('GET', `/api/document-files/repairOrders/${ro.id}`, undefined, op.token);
  assert.equal(df.files.length, 1);
  assert.equal((await srv.admin('POST', '/api/repairs', { deviceName: '非法普通工单' }, op.token)).status, 403);
  assert.equal((await srv.admin('POST', `/api/repairs/${ro.id}/pay`, { amount: 50 }, op.token)).status, 403);
});

test('Dot R6 #219: stale preview invalidated on binding/cost/FX change & unified shop auth enforced', async t => {
  const srv = await start();
  t.after(srv.close);
  await srv.ok('PUT', '/api/settings', {
    modules: ['inventory', 'products', 'sales', 'parties', 'finance'],
    currency: { sales: 'PHP', rate: 8 },
    bigSellerPocEnabled: true,
  });
  const boot = (await srv.ok('GET', '/api/data')).data;
  const wh = boot.warehouses[0].id;
  const cust = await srv.ok('POST', '/api/customers', { name: 'BS 虚拟客户' });
  const shop = await srv.ok('POST', '/api/ecommerce/shops', {
    platform: 'bigseller', externalShopId: 'BS-R6', name: 'PH 试点店', customerId: cust.id, warehouseId: wh,
  });
  const prod = await srv.ok('POST', '/api/products', { name: '耳机', sku: 'SKU-A', unit: '个', price: 200, cost: 10 }); // 80 PHP cost

  await srv.ok('POST', '/api/ecommerce/bigseller-sync/bindings', {
    shopId: shop.id, externalItemId: '123456789012345678', externalVariationId: '223456789012345678',
    campaignId: 'CAMP-01', shopSku: 'SKU-A', productId: prod.id, currency: 'PHP', priceDecimals: 2, promoTargetPrice: 95, minMarginPct: 0,
  });

  const xlsxBuf = makeBsXlsx('95.00');
  const pv = await srv.ok('POST', '/api/ecommerce/bigseller-sync/preview', {
    shopId: shop.id, fileName: 'bs.xlsx', fileBase64: xlsxBuf.toString('base64'),
  });
  assert.equal(pv.eligibleCount, 1);

  // Exact Dot repro: change binding to target 120 / margin 40% (floor 133.33 PHP) -> exporting old batch MUST fail 409!
  await srv.ok('POST', '/api/ecommerce/bigseller-sync/bindings', {
    shopId: shop.id, externalItemId: '123456789012345678', externalVariationId: '223456789012345678',
    campaignId: 'CAMP-01', shopSku: 'SKU-A', productId: prod.id, currency: 'PHP', priceDecimals: 2, promoTargetPrice: 120, minMarginPct: 40,
  });
  const staleBind = await srv.admin('POST', '/api/ecommerce/bigseller-sync/export', {
    shopId: shop.id, batchId: pv.batchId, fileBase64: xlsxBuf.toString('base64'), selectedRowNums: [2],
  });
  assert.equal(staleBind.status, 409);
  assert.match(staleBind.data.error, /旧预览已失效/);

  // Re-preview at margin 0, then raise product cost -> old preview MUST fail 409!
  await srv.ok('POST', '/api/ecommerce/bigseller-sync/bindings', {
    shopId: shop.id, externalItemId: '123456789012345678', externalVariationId: '223456789012345678',
    campaignId: 'CAMP-01', shopSku: 'SKU-A', productId: prod.id, currency: 'PHP', priceDecimals: 2, promoTargetPrice: 95, minMarginPct: 0,
  });
  const pv2 = await srv.ok('POST', '/api/ecommerce/bigseller-sync/preview', {
    shopId: shop.id, fileName: 'bs.xlsx', fileBase64: xlsxBuf.toString('base64'),
  });
  await srv.ok('PUT', `/api/products/${prod.id}`, { ...prod, cost: 20 }); // floor now 160 PHP > 95 PHP
  const staleCost = await srv.admin('POST', '/api/ecommerce/bigseller-sync/export', {
    shopId: shop.id, batchId: pv2.batchId, fileBase64: xlsxBuf.toString('base64'), selectedRowNums: [2],
  });
  assert.equal(staleCost.status, 409);
  assert.match(staleCost.data.error, /毛利红线底价/);

  // Unauthorized user without access to shop's customer -> ecShop blocks 403
  const roleNoParty = await srv.ok('POST', '/api/roles', { name: '无客户权调价员', perms: ['ec.product_sync', 'prod.view'] });
  await srv.ok('POST', '/api/users', { username: 'bs_noparty', name: '无客户员', password: 'pw-12345', roleId: roleNoParty.id });
  const opNo = await srv.ok('POST', '/api/login', { username: 'bs_noparty', password: 'pw-12345' }, null);
  assert.equal((await srv.ok('GET', '/api/ecommerce/bigseller-sync/shops', undefined, opNo.token)).shops.length, 0);
  assert.equal((await srv.admin('GET', `/api/ecommerce/bigseller-sync/bindings?shopId=${shop.id}`, undefined, opNo.token)).status, 403);
});
