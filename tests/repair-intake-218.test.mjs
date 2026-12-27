import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { start } from './helpers/open-api.mjs';

const require = createRequire(import.meta.url);
const { sanitizePublicImage } = require('../src/public-image-sanitize.js');
const { qrSvg } = require('../src/qr-svg.js');

function makeMinimalJpeg({ width = 16, height = 12, exifText = 'GPS:SECRET-EXIF-DATA' } = {}) {
  const soi = Buffer.from([0xff, 0xd8]);
  // APP1 EXIF segment
  const exifPayload = Buffer.from('Exif\0\0' + exifText, 'ascii');
  const app1 = Buffer.alloc(4 + exifPayload.length);
  app1[0] = 0xff; app1[1] = 0xe1;
  app1.writeUInt16BE(exifPayload.length + 2, 2);
  exifPayload.copy(app1, 4);
  // COM comment segment
  const comPayload = Buffer.from('SECRET-COMMENT', 'ascii');
  const com = Buffer.alloc(4 + comPayload.length);
  com[0] = 0xff; com[1] = 0xfe;
  com.writeUInt16BE(comPayload.length + 2, 2);
  comPayload.copy(com, 4);
  // SOF0 segment
  const sof0 = Buffer.alloc(13);
  sof0[0] = 0xff; sof0[1] = 0xc0; sof0.writeUInt16BE(11, 2);
  sof0[4] = 8; sof0.writeUInt16BE(height, 5); sof0.writeUInt16BE(width, 7); sof0[9] = 1;
  // SOS + dummy scan + EOI
  const sos = Buffer.from([0xff, 0xda, 0x00, 0x08, 0x01, 0x01, 0x00, 0x00, 0x3f, 0x00, 0xaa, 0xbb, 0xff, 0xd9]);
  return Buffer.concat([soi, app1, com, sof0, sos]);
}

function makeMinimalPng({ width = 10, height = 10, text = 'SECRET-TEXT' } = {}) {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const chunk = (type, data) => {
    const b = Buffer.alloc(12 + data.length);
    b.writeUInt32BE(data.length, 0);
    b.write(type, 4, 'ascii');
    data.copy(b, 8);
    return b;
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0); ihdr.writeUInt32BE(height, 4); ihdr[8] = 8; ihdr[9] = 2;
  return Buffer.concat([sig, chunk('IHDR', ihdr), chunk('tEXt', Buffer.from('Author\0' + text)), chunk('eXIf', Buffer.from('EXIF' + text)), chunk('IDAT', Buffer.from([1, 2, 3, 4])), chunk('IEND', Buffer.alloc(0))]);
}

test('#218 public-image-sanitize strips EXIF/COM/tEXt and blocks bombs/SVG', () => {
  const jpg = makeMinimalJpeg();
  const cleanJ = sanitizePublicImage(jpg);
  assert.equal(cleanJ.mime, 'image/jpeg');
  assert.equal(cleanJ.width, 16);
  assert.equal(cleanJ.height, 12);
  assert.ok(!cleanJ.data.toString('latin1').includes('GPS:SECRET-EXIF-DATA'));
  assert.ok(!cleanJ.data.toString('latin1').includes('SECRET-COMMENT'));

  const png = makeMinimalPng();
  const cleanP = sanitizePublicImage(png);
  assert.equal(cleanP.mime, 'image/png');
  assert.ok(!cleanP.data.toString('latin1').includes('SECRET-TEXT'));

  assert.throws(() => sanitizePublicImage(Buffer.from('<svg onload=alert(1)>')), /有效的/);
  assert.throws(() => sanitizePublicImage(makeMinimalJpeg({ width: 5000, height: 100 })), /分辨率过高/);
  const svg = qrSvg('/r/default/abc123def456', { size: 160 });
  assert.match(svg, /^<svg /);
  assert.match(svg, /<path d=/);
});

test('#218 end-to-end customer repair intake, isolation, anti-spam, photo transfer, dept isolation, void & close cleanup', async t => {
  const srv = await start();
  t.after(srv.close);
  await srv.ok('PUT', '/api/settings', {
    company: '星辰维修中心',
    modules: ['inventory', 'products', 'sales', 'parties', 'finance', 'repairs'],
  });

  // Create QR entry
  const entry = await srv.ok('POST', '/api/repair-intake/entries', { name: '总店前台', welcomeText: '欢迎扫码报修' });
  assert.ok(entry.entryToken && entry.qrSvg.startsWith('<svg'));
  assert.equal(entry.pathUrl, `/r/default/${entry.entryToken}`);

  // Wrong company prefix rejected with 404 (no default fallback)
  const badCo = await fetch(`${srv.base}/r/wrongco/${entry.entryToken}?format=json`);
  assert.equal(badCo.status, 404);

  // Public form JSON & HTML
  const formRes = await fetch(`${srv.base}/r/default/${entry.entryToken}?format=json`);
  assert.equal(formRes.status, 200);
  const formCfg = await formRes.json();
  assert.ok(formCfg.submitTicket);

  const htmlRes = await fetch(`${srv.base}/r/default/${entry.entryToken}`);
  assert.equal(htmlRes.status, 200);
  assert.match(await htmlRes.text(), /星辰维修中心/);

  const jpgDataUrl = 'data:image/jpeg;base64,' + makeMinimalJpeg().toString('base64');

  // Honeypot blocked
  const hpFail = await fetch(`${srv.base}/api/public/c/default/repair-intake/${entry.entryToken}/submit`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ submitTicket: formCfg.submitTicket, idempotencyKey: 'hp-test-001', website: 'http://spam.example', contactName: '张三', phone: '13800138000', deviceName: '空调', faultDesc: '不制冷' }),
  });
  assert.equal(hpFail.status, 400);

  // Tampered ticket blocked
  const tkFail = await fetch(`${srv.base}/api/public/c/default/repair-intake/${entry.entryToken}/submit`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ submitTicket: formCfg.submitTicket.slice(0, -1) + (formCfg.submitTicket.endsWith('0') ? '1' : '0'), idempotencyKey: 'tk-test-001', contactName: '张三', phone: '13800138000', deviceName: '空调', faultDesc: '不制冷' }),
  });
  assert.equal(tkFail.status, 403);

  // Valid submit with photo + customerDept
  const subPayload = {
    submitTicket: formCfg.submitTicket, idempotencyKey: 'valid-sub-001',
    contactName: '李客户', phone: '13912345678', customerDept: '客户财务部',
    deviceName: '中央空调', deviceModel: 'KFR-50', serialNo: 'SN-218-01',
    faultDesc: '开机报 E4 故障', urgency: '紧急', photos: [{ name: 'fault.jpg', data: jpgDataUrl }],
  };
  const subRes = await fetch(`${srv.base}/api/public/c/default/repair-intake/${entry.entryToken}/submit`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(subPayload),
  });
  assert.equal(subRes.status, 200);
  const sub = await subRes.json();
  assert.match(sub.intakeNo, /^BX/);

  // Idempotent replay returns same intakeNo
  const dupRes = await fetch(`${srv.base}/api/public/c/default/repair-intake/${entry.entryToken}/submit`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(subPayload),
  });
  const dup = await dupRes.json();
  assert.equal(dup.intakeNo, sub.intakeNo);
  assert.equal(dup.idempotent, true);

  // Dispatcher queue + photo read with strict CSP & EXIF stripped
  const q1 = await srv.ok('GET', '/api/repair-intakes');
  assert.equal(q1.pendingCount, 1);
  assert.ok(q1.photoPoolBytes > 0);
  const ik = q1.items[0];
  const phRes = await fetch(`${srv.base}/api/repair-intakes/${ik.id}/photos/${ik.photos[0].id}`, { headers: { Authorization: 'Bearer ' + srv.token } });
  assert.equal(phRes.status, 200);
  assert.match(phRes.headers.get('content-security-policy') || '', /sandbox/);
  const phBuf = Buffer.from(await phRes.arrayBuffer());
  assert.ok(!phBuf.toString('latin1').includes('GPS:SECRET-EXIF-DATA'));

  // Atomic conversion into formal repair order: customerDept must NOT overwrite rec.dept
  const ro = await srv.ok('POST', '/api/repairs', {
    intakeId: ik.id, deviceName: ik.deviceName, deviceModel: ik.deviceModel,
    customerName: ik.contactName, phone: ik.phone, serialNo: ik.serialNo, faultDesc: ik.faultDesc,
  });
  assert.notEqual(ro.dept, '客户财务部');
  assert.equal(ro.intakeSnapshot.customerContactDept, '客户财务部');

  // Pending pool freed & photo transferred to documentFiles
  const q2 = await srv.ok('GET', '/api/repair-intakes');
  assert.equal(q2.pendingCount, 0);
  assert.equal(q2.photoPoolBytes, 0);
  const df = await srv.ok('GET', `/api/document-files/repairOrders/${ro.id}`);
  assert.equal(df.files.length, 1);

  // Double conversion rejected 409
  const dbl = await srv.admin('POST', '/api/repairs', { intakeId: ik.id, deviceName: 'X' });
  assert.equal(dbl.status, 409);

  // Receipt shows formal order link before void
  const rc1 = await (await fetch(`${srv.base}/api/public/c/default/repair-intake-receipt/${sub.receiptToken}?format=json`)).json();
  assert.equal(rc1.repairOrderNo, ro.no);

  // Void repair order flags linkedOrderVoided without auto-reopening intake
  await srv.ok('POST', `/api/repairs/${ro.id}/void`, { reason: '误报作废' });
  const q3 = await srv.ok('GET', '/api/repair-intakes');
  assert.equal(q3.items[0].status, '已转工单');
  assert.equal(q3.items[0].linkedOrderVoided, true);

  // Second intake -> close physically purges rpi_* photo
  const sub2 = await (await fetch(`${srv.base}/api/public/c/default/repair-intake/${entry.entryToken}/submit`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...subPayload, idempotencyKey: 'valid-sub-002', phone: '13988887777' }),
  })).json();
  const q4 = await srv.ok('GET', '/api/repair-intakes');
  const ik2 = q4.items.find(x => x.no === sub2.intakeNo);
  assert.ok(q4.photoPoolBytes > 0);
  await srv.ok('POST', `/api/repair-intakes/${ik2.id}/close`, { reason: '重复提交' });
  const q5 = await srv.ok('GET', '/api/repair-intakes');
  assert.equal(q5.photoPoolBytes, 0);

  // Rotate QR invalidates old token
  const rotated = await srv.ok('POST', `/api/repair-intake/entries/${entry.id}/rotate`, {});
  assert.notEqual(rotated.entryToken, entry.entryToken);
  assert.equal((await fetch(`${srv.base}/r/default/${entry.entryToken}?format=json`)).status, 404);
  assert.equal((await fetch(`${srv.base}/r/default/${rotated.entryToken}?format=json`)).status, 200);
});
