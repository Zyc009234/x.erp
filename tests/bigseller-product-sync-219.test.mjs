import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { start } from './helpers/open-api.mjs';

const require = createRequire(import.meta.url);
const { buildZip, readZipEntries, inflateEntry, readWorkbook } = require('../src/xlsx-cell-patch.js');

const STYLES_XML = `<?xml version="1.0" encoding="UTF-8"?><styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><fonts count="1"><font><sz val="11"/></font></fonts><cellXfs count="4"><xf/><xf/><xf/><xf numFmtId="2" applyNumberFormat="1"/></cellXfs></styleSheet>`;
const HIDDEN_SHEET_XML = `<?xml version="1.0" encoding="UTF-8"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>HIDDEN-VALIDATION-LIST</t></is></c></row></sheetData></worksheet>`;
const WB_XML = `<?xml version="1.0" encoding="UTF-8"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Products" sheetId="1" r:id="rId1"/><sheet name="HiddenDict" sheetId="2" state="hidden" r:id="rId2"/></sheets></workbook>`;
const RELS_XML = `<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Target="worksheets/sheet2.xml"/></Relationships>`;

function makeProductXlsx({ promoRow2 = '99.00', promoRow3 = '150.00', includeOrderCols = false, reexportTag = '' } = {}) {
  const sstStrings = includeOrderCols
    ? ['Order ID', 'Buyer', 'Order Status']
    : ['Item ID', 'Variation ID', 'Campaign ID', 'Shop SKU', 'Original Price', 'Promo Price',
       '123456789012345678', '223456789012345678', 'CAMP-01', 'SKU-A',
       '999888777666555444', 'SKU-B', 'SKU-UNBOUND', '1.23457E+17'];
  const sstXml = `<?xml version="1.0" encoding="UTF-8"?><sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" count="${sstStrings.length}" uniqueCount="${sstStrings.length}">${sstStrings.map(s => `<si><t>${s}</t></si>`).join('')}</sst>`;
  const sheet1 = includeOrderCols
    ? `<?xml version="1.0" encoding="UTF-8"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c><c r="C1" t="s"><v>2</v></c></row></sheetData></worksheet>`
    : `<?xml version="1.0" encoding="UTF-8"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>
        <row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c><c r="C1" t="s"><v>2</v></c><c r="D1" t="s"><v>3</v></c><c r="E1" t="s"><v>4</v></c><c r="F1" t="s"><v>5</v></c></row>
        <row r="2"><c r="A2" t="s"><v>6</v></c><c r="B2" t="s"><v>7</v></c><c r="C2" t="s"><v>8</v></c><c r="D2" t="s"><v>9</v></c><c r="E2" s="3"><v>120</v></c><c r="F2" s="3"><v>${promoRow2}</v></c></row>
        <row r="3"><c r="A3" t="s"><v>10</v></c><c r="B3" t="s"><v>7</v></c><c r="C3" t="s"><v>8</v></c><c r="D3" t="s"><v>11</v></c><c r="E3" s="3"><v>200</v></c><c r="F3" s="3"><v>${promoRow3}</v></c></row>
        <row r="4"><c r="A4" t="s"><v>6</v></c><c r="B4" t="s"><v>7</v></c><c r="C4"/><c r="D4" t="s"><v>9</v></c><c r="E4" s="3"><v>120</v></c><c r="F4"/></row>
        <row r="5"><c r="A5" t="s"><v>13</v></c><c r="B5" t="s"><v>7</v></c><c r="C5" t="s"><v>8</v></c><c r="D5" t="s"><v>12</v></c><c r="E5" s="3"><v>100</v></c><c r="F5" s="3"><v>80</v></c></row>
      </sheetData><dataValidations count="1"><dataValidation type="decimal" sqref="F2:F5"><formula1>0</formula1></dataValidation></dataValidations></worksheet>`;
  return buildZip({
    'xl/workbook.xml': WB_XML,
    'xl/_rels/workbook.xml.rels': RELS_XML,
    'xl/styles.xml': STYLES_XML,
    'xl/sharedStrings.xml': sstXml,
    'xl/worksheets/sheet1.xml': sheet1,
    'xl/worksheets/sheet2.xml': HIDDEN_SHEET_XML,
    ...(reexportTag ? { 'docProps/core.xml': `<?xml version="1.0" encoding="UTF-8"?><cp:coreProperties>${reexportTag}</cp:coreProperties>` } : {}),
  });
}

test('#219 BigSeller product sync PoC: guards, lossless ZIP/XML patch, verify, cost masking & backup round-trip', async t => {
  const srv = await start();
  t.after(srv.close);
  // 0) Pilot PoC is default OFF -> returns 403 until admin enables bigSellerPocEnabled
  const offRes = await srv.admin('GET', '/api/ecommerce/bigseller-sync/shops');
  assert.equal(offRes.status, 403);

  await srv.ok('PUT', '/api/settings', {
    modules: ['inventory', 'products', 'sales', 'parties', 'finance'],
    currency: { sales: 'PHP', rate: 8 },
    bigSellerPocEnabled: true,
  });
  const boot = (await srv.ok('GET', '/api/data')).data;
  const wh = boot.warehouses[0].id;
  const cust = await srv.ok('POST', '/api/customers', { name: 'Shopee 虚拟客户' });
  const shop = await srv.ok('POST', '/api/ecommerce/shops', {
    platform: 'bigseller', externalShopId: 'BS-SHOP-1', name: 'PH 主店', customerId: cust.id, warehouseId: wh,
  });
  const pA = await srv.ok('POST', '/api/products', { name: '耳机A', sku: 'SKU-A', unit: '个', price: 120, cost: 10 }); // cost 80 PHP
  const pB = await srv.ok('POST', '/api/products', { name: '音箱B', sku: 'SKU-B', unit: '个', price: 200, cost: 20 }); // cost 160 PHP

  // Bind A (promo 95 PHP >= 80 PHP floor) and B (promo 120 PHP < 160 PHP floor!)
  await srv.ok('POST', '/api/ecommerce/bigseller-sync/bindings', {
    shopId: shop.id, externalItemId: '123456789012345678', externalVariationId: '223456789012345678',
    campaignId: 'CAMP-01', shopSku: 'SKU-A', productId: pA.id, currency: 'PHP', priceDecimals: 2, promoTargetPrice: 95, minMarginPct: 0,
  });
  await srv.ok('POST', '/api/ecommerce/bigseller-sync/bindings', {
    shopId: shop.id, externalItemId: '999888777666555444', externalVariationId: '223456789012345678',
    campaignId: 'CAMP-01', shopSku: 'SKU-B', productId: pB.id, currency: 'PHP', priceDecimals: 2, promoTargetPrice: 120, minMarginPct: 0,
  });

  // 1) Order export sheet rejected 400
  const orderXlsx = makeProductXlsx({ includeOrderCols: true });
  const ordFail = await srv.admin('POST', '/api/ecommerce/bigseller-sync/preview', {
    shopId: shop.id, fileName: 'orders.xlsx', fileBase64: orderXlsx.toString('base64'),
  });
  assert.equal(ordFail.status, 400);
  assert.match(ordFail.data.error, /订单/);

  // 2) Create non-cost user with ec.product_sync + parties.all (unified ecShop auth) -> floor block must NOT leak cost
  const role = await srv.ok('POST', '/api/roles', { name: '电商调价员', perms: ['ec.product_sync', 'prod.view', 'parties.all'] });
  const op = await srv.ok('POST', '/api/users', { username: 'ecop', name: '电商员', password: 'pw-12345', roleId: role.id });
  assert.ok(op.id);
  const opLogin = await srv.ok('POST', '/api/login', { username: 'ecop', password: 'pw-12345' }, null);
  const srcXlsx = makeProductXlsx();
  const pvOp = await srv.ok('POST', '/api/ecommerce/bigseller-sync/preview', {
    shopId: shop.id, fileName: 'bs-promo.xlsx', fileBase64: srcXlsx.toString('base64'),
  }, opLogin.token);
  assert.equal(pvOp.eligibleCount, 1);
  assert.equal(pvOp.blockedCount, 2); // B below floor + row 5 scientific notation
  const rowB = pvOp.rows.find(r => r.rowNum === 3);
  assert.equal(rowB.status, 'blocked');
  assert.ok(!rowB.reason.includes('160'), 'non-cost user must not see exact floor/cost');
  assert.equal(pvOp.rows.find(r => r.rowNum === 4).status, 'skipped'); // non-promo blank
  assert.equal(pvOp.rows.find(r => r.rowNum === 5).status, 'blocked'); // scientific notation
  assert.equal(pvOp.rows.find(r => r.rowNum === 2).defaultChecked, false);

  // 3) Export ONLY selected row 2 -> status exported (never synced), byte-for-byte ZIP preservation!
  const expRes = await srv.ok('POST', '/api/ecommerce/bigseller-sync/export', {
    shopId: shop.id, batchId: pvOp.batchId, fileBase64: srcXlsx.toString('base64'), selectedRowNums: [2],
  }, opLogin.token);
  assert.equal(expRes.status, 'exported');
  const outBuf = Buffer.from(expRes.fileBase64, 'base64');

  const srcEntries = new Map(readZipEntries(srcXlsx).map(e => [e.name, e]));
  const outEntries = new Map(readZipEntries(outBuf).map(e => [e.name, e]));
  for (const unchanged of ['xl/styles.xml', 'xl/sharedStrings.xml', 'xl/worksheets/sheet2.xml', 'xl/workbook.xml', 'xl/_rels/workbook.xml.rels']) {
    assert.deepEqual(inflateEntry(outEntries.get(unchanged)), inflateEntry(srcEntries.get(unchanged)), `${unchanged} must be byte-for-byte identical`);
  }
  const outSheet1 = inflateEntry(outEntries.get('xl/worksheets/sheet1.xml')).toString('utf8');
  assert.match(outSheet1, /<dataValidations count="1">/);
  assert.match(outSheet1, /<c r="F2" s="3"><v>95\.00<\/v><\/c>/);
  assert.match(outSheet1, /<c r="F3" s="3"><v>150\.00<\/v><\/c>/); // untouched row

  // 4) Verbatim re-upload of local export rejected 409; distinct re-export mismatch -> verify_failed; distinct match -> honest statusLabel
  const sameHash = await srv.admin('POST', '/api/ecommerce/bigseller-sync/verify', {
    shopId: shop.id, batchId: pvOp.batchId, fileBase64: outBuf.toString('base64'),
  }, opLogin.token);
  assert.equal(sameHash.status, 409);

  const vf = await srv.ok('POST', '/api/ecommerce/bigseller-sync/verify', {
    shopId: shop.id, batchId: pvOp.batchId, fileBase64: makeProductXlsx({ promoRow2: '99.00', reexportTag: 'platform-v1' }).toString('base64'),
  }, opLogin.token);
  assert.equal(vf.status, 'verify_failed');
  assert.equal(vf.diffs.length, 1);

  const okV = await srv.ok('POST', '/api/ecommerce/bigseller-sync/verify', {
    shopId: shop.id, batchId: pvOp.batchId, fileBase64: makeProductXlsx({ promoRow2: '95.00', reexportTag: 'platform-v2' }).toString('base64'),
  }, opLogin.token);
  assert.equal(okV.status, 'verified');
  assert.equal(okV.matchedCount, 1);
  assert.equal(okV.platformEffectVerified, false);
  assert.equal(okV.statusLabel, '文件内容一致，平台实际生效未验证');
  assert.ok(!JSON.stringify(okV).includes('已同步'));

  // 5) Backup & restore preserves ec_product_bindings and ec_product_sync_batches
  const backup = await srv.ok('GET', '/api/backup');
  assert.equal(backup.data.ecommerce.ec_product_bindings.length, 2);
  assert.equal(backup.data.ecommerce.ec_product_sync_batches.length, 1);
  await srv.ok('POST', '/api/restore', backup);
  const afterBind = await srv.ok('GET', `/api/ecommerce/bigseller-sync/bindings?shopId=${shop.id}`);
  assert.equal(afterBind.bindings.length, 2);
  const afterWb = readWorkbook(outBuf);
  assert.equal(afterWb.rows[1].cells.find(c => c.ref === 'F2').value, '95.00');
});
