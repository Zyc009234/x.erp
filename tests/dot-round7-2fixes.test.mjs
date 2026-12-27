import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { start } from './helpers/open-api.mjs';

const require = createRequire(import.meta.url);
const { qrSvg } = require('../src/qr-svg.js');
const FX = require('../src/currency.js');
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const html = fs.readFileSync(path.join(root, 'src/index.html'), 'utf8');
const protoPath = path.join(root, 'harmony-mobile/entry/src/main/ets/common/HarmonyCoreProtocol.ts');
const bridgePath = path.join(root, 'harmony-mobile/entry/src/main/ets/bridge/XerpHarmonyBridge.ets');
const invPagePath = path.join(root, 'harmony-mobile/entry/src/main/ets/pages/InventoryScanPage.ets');

const JDK_BIN = '/Users/wenhuzhao/.cache/xerp-android-tools/jdk17/Contents/Home/bin';
const JAVAC = path.join(JDK_BIN, 'javac');
const JAVA = path.join(JDK_BIN, 'java');
const ZXING_JAR = path.join(root, 'android/libs/zxing-core-3.5.3.jar');

function extractSvgModules(svg) {
  assert.match(svg, /^<svg\b[^>]*xmlns="http:\/\/www\.w3\.org\/2000\/svg"/);
  const vbMatch = svg.match(/viewBox="0 0 (\d+) (\d+)"/);
  assert.ok(vbMatch, 'SVG must have integer viewBox');
  const w = Number(vbMatch[1]);
  const h = Number(vbMatch[2]);
  assert.equal(w, h, 'QR SVG viewBox must be square');
  const dMatch = svg.match(/<path\s+d="([^"]*)"/);
  assert.ok(dMatch, 'SVG must contain <path d="...">');
  const grid = Array.from({ length: h }, () => new Uint8Array(w));
  const re = /M(\d+),(\d+)h1v1h-1z/g;
  let m;
  let darkCount = 0;
  while ((m = re.exec(dMatch[1])) !== null) {
    const x = Number(m[1]);
    const y = Number(m[2]);
    assert.ok(x >= 0 && x < w && y >= 0 && y < h, `module out of bounds (${x},${y})`);
    grid[y][x] = 1;
    darkCount++;
  }
  assert.ok(darkCount > 0, 'QR SVG must have dark modules');
  // Verify ISO/IEC 18004 minimum 4-module quiet zone on all 4 sides
  for (let i = 0; i < 4; i++) {
    for (let j = 0; j < w; j++) {
      assert.equal(grid[i][j], 0, `top quiet zone violation at (${j},${i})`);
      assert.equal(grid[h - 1 - i][j], 0, `bottom quiet zone violation at (${j},${h - 1 - i})`);
      assert.equal(grid[j][i], 0, `left quiet zone violation at (${i},${j})`);
      assert.equal(grid[j][w - 1 - i], 0, `right quiet zone violation at (${w - 1 - i},${j})`);
    }
  }
  return { size: w, grid };
}

function buildZxingRunner(tmpDir) {
  const javaSrc = path.join(tmpDir, 'QrDecodeCheck.java');
  fs.writeFileSync(javaSrc, `
import com.google.zxing.*;
import com.google.zxing.common.HybridBinarizer;
import com.google.zxing.qrcode.QRCodeReader;
import java.io.*;
import java.util.*;

public class QrDecodeCheck {
  public static void main(String[] args) throws Exception {
    FileInputStream fis = new FileInputStream(args[0]);
    DataInputStream dis = new DataInputStream(fis);
    int size = dis.readInt();
    int[] pixels = new int[size * size];
    for (int i = 0; i < pixels.length; i++) {
      int v = dis.readUnsignedByte();
      pixels[i] = (0xFF << 24) | (v << 16) | (v << 8) | v;
    }
    dis.close();
    RGBLuminanceSource src = new RGBLuminanceSource(size, size, pixels);
    BinaryBitmap bmp = new BinaryBitmap(new HybridBinarizer(src));
    QRCodeReader reader = new QRCodeReader();
    // Pass 1: standard real-world camera-style decode (NO PURE_BARCODE hint)
    Map<DecodeHintType, Object> hints = new EnumMap<>(DecodeHintType.class);
    hints.put(DecodeHintType.CHARACTER_SET, "UTF-8");
    Result r1 = reader.decode(bmp, hints);
    // Pass 2: PURE_BARCODE decode
    Map<DecodeHintType, Object> pureHints = new EnumMap<>(DecodeHintType.class);
    pureHints.put(DecodeHintType.CHARACTER_SET, "UTF-8");
    pureHints.put(DecodeHintType.PURE_BARCODE, Boolean.TRUE);
    Result r2 = reader.decode(bmp, pureHints);
    if (!r1.getText().equals(r2.getText())) {
      throw new IllegalStateException("Standard vs Pure mismatch");
    }
    System.out.print(r1.getText());
  }
}
`, 'utf8');
  execFileSync(JAVAC, ['-cp', ZXING_JAR, javaSrc], { stdio: 'pipe' });
}

function decodeSvgWithZxing(tmpDir, svg, scale) {
  const { size, grid } = extractSvgModules(svg);
  const pxSize = size * scale;
  const buf = Buffer.alloc(4 + pxSize * pxSize);
  buf.writeInt32BE(pxSize, 0);
  let off = 4;
  for (let y = 0; y < pxSize; y++) {
    const gy = Math.floor(y / scale);
    for (let x = 0; x < pxSize; x++) {
      const gx = Math.floor(x / scale);
      buf[off++] = grid[gy][gx] ? 0 : 255;
    }
  }
  const binPath = path.join(tmpDir, `qr_${size}_${scale}.bin`);
  fs.writeFileSync(binPath, buf);
  return execFileSync(JAVA, ['-cp', `${ZXING_JAR}:${tmpDir}`, 'QrDecodeCheck', binPath], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function extractFunctionSource(source, name) {
  const startIdx = source.indexOf(`async function ${name}(`);
  assert.ok(startIdx >= 0, `Could not find ${name}`);
  let brace = source.indexOf('{', startIdx);
  let depth = 0;
  for (let i = brace; i < source.length; i++) {
    if (source[i] === '{') depth++;
    else if (source[i] === '}') {
      depth--;
      if (depth === 0) return source.slice(startIdx, i + 1);
    }
  }
  throw new Error(`Unclosed function ${name}`);
}

test('Dot R7 #203: CNY repair order stays CNY across pay/refund/reversal when sales currency is PHP @ 8', async t => {
  const srv = await start();
  t.after(srv.close);
  await srv.ok('PUT', '/api/settings', {
    modules: ['inventory', 'products', 'sales', 'parties', 'finance', 'repairs'],
    currency: { purchase: 'CNY', sales: 'PHP', rate: 8 },
  });
  const boot0 = (await srv.ok('GET', '/api/data')).data;
  const acct = boot0.accounts[0];
  const opening = +(acct.opening || 0);

  // Create CNY repair order (o.currency unset) with total 100
  const ro = await srv.ok('POST', '/api/repairs', {
    deviceName: '示波器', faultDesc: '电源异常',
  });
  assert.equal(ro.currency, undefined);
  await srv.ok('PUT', `/api/repairs/${ro.id}`, {
    version: ro.version,
    serviceItems: [{ name: '检测维修费', amount: 100 }],
  });

  // Pay 100, then refund 40 -> net 60 CNY
  const afterPay = await srv.ok('POST', `/api/repairs/${ro.id}/pay`, { amount: 100, account: acct.id });
  const afterRef = await srv.ok('POST', `/api/repairs/${ro.id}/refund`, { amount: 40, account: acct.id });
  assert.equal(afterPay.paid, 100);
  assert.equal(afterRef.paid, 60);

  const boot1 = (await srv.ok('GET', '/api/data')).data;
  const finRows = boot1.finance.filter(f => f.ref === ro.no);
  assert.equal(finRows.length, 2);
  const inc = finRows.find(f => f.category === '维修收款');
  const ref = finRows.find(f => f.category === '维修退款');
  assert.ok(inc && ref);
  assert.equal(inc.currency, 'CNY', '维修收款 must stay CNY, NOT inherit sales currency PHP');
  assert.equal(ref.currency, 'CNY', '维修退款 must stay CNY, NOT inherit sales currency PHP');

  // Verify net CNY cash converted via FX is EXACTLY 60.00 CNY (NOT 60/8 = 7.50 CNY!)
  const settings = boot1.settings;
  const netCny = finRows.reduce((s, f) => {
    const cnyAmt = FX.convert(f.amount, FX.finance(settings, f), 'CNY', settings, f.exchangeRate || 0);
    return s + (f.type === 'income' ? cnyAmt : -cnyAmt);
  }, 0);
  assert.equal(+netCny.toFixed(2), 60.00);

  // Check server-reported account balance delta in CNY (also 60.00 CNY)
  const balances = await srv.ok('GET', '/api/accounts/balances');
  assert.equal(+(balances[acct.id] - opening).toFixed(2), 60.00);

  // Original Dot #203 guard: deleting 100 receipt while 40 refund exists MUST still fail 409
  const delIncBlocked = await srv.admin('DELETE', `/api/repairs/${ro.id}/pays/${inc.id}`, { reason: '误删测试' });
  assert.equal(delIncBlocked.status, 409);

  // Reversing refund restores paid=100, then reversing receipt restores paid=0 and net=0 CNY
  const afterRevRef = await srv.ok('DELETE', `/api/repairs/${ro.id}/pays/${ref.id}`, { reason: '冲销退款' });
  assert.equal(afterRevRef.paid, 100);
  const afterRevInc = await srv.ok('DELETE', `/api/repairs/${ro.id}/pays/${inc.id}`, { reason: '撤销收款' });
  assert.equal(afterRevInc.paid, 0);
  const balancesFinal = await srv.ok('GET', '/api/accounts/balances');
  assert.equal(+(balancesFinal[acct.id] - opening).toFixed(2), 0.00);

  // Explicit foreign-currency repair order (if ever stored) stays consistent in its own currency
  const fxRo = await srv.ok('POST', '/api/repairs', { deviceName: '外币维修机' });
  await srv.ok('PUT', `/api/repairs/${fxRo.id}`, {
    version: fxRo.version,
    serviceItems: [{ name: '海外工时', amount: 80 }],
  });
  // Direct pay via PHP order currency check (cannot mutate currency via PUT /api/repairs; verify FX.kind honors o.currency)
  assert.equal(FX.kind(settings, 'repair', { currency: 'PHP' }), 'PHP');
  assert.equal(FX.kind(settings, 'repair', {}), 'CNY');
  assert.equal(FX.finance(settings, { category: '维修收款' }), 'CNY');
  assert.equal(FX.finance(settings, { category: '维修退款' }), 'CNY');
});

test('Dot R7 #218: rendered QR SVG decodes cleanly via independent ZXing 3.5.3 at 4/6/10/16 px/module', async t => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'xerp-zxing-r7-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  buildZxingRunner(tmpDir);

  const srv = await start();
  t.after(srv.close);
  await srv.ok('PUT', '/api/settings', {
    modules: ['inventory', 'products', 'sales', 'parties', 'finance', 'repairs'],
  });
  await srv.ok('PUT', '/api/repair-intake/public-base', { publicBaseUrl: 'https://erp.company.example/' });
  const entry = await srv.ok('POST', '/api/repair-intake/entries', { name: '前台二维码' });
  assert.match(entry.publicUrl, /^https:\/\/erp\.company\.example\/r\//);

  // 1) Decode exact live API entry.qrSvg across 4, 6, 10, 16 px/module
  for (const scale of [4, 6, 10, 16]) {
    const decoded = decodeSvgWithZxing(tmpDir, entry.qrSvg, scale);
    assert.equal(decoded, entry.publicUrl, `Live entry QR failed exact match at scale ${scale}`);
  }

  // 2) Decode diverse URL lengths spanning multiple QR versions (v1..v10+) and ECC levels
  const cases = [
    { url: 'https://a.co/r/1', ecl: 'M' },
    { url: 'https://erp.company.example:8443/subpath/r/shop_b/0123456789abcdef0123456789abcdef?src=poster&v=2', ecl: 'M' },
    { url: 'https://erp.example.com/r/default/' + 'a1b2c3d4'.repeat(16) + '?branch=' + encodeURIComponent('华东旗舰店'), ecl: 'M' },
    { url: entry.publicUrl, ecl: 'L' },
    { url: entry.publicUrl, ecl: 'Q' },
    { url: entry.publicUrl, ecl: 'H' },
  ];
  for (const tc of cases) {
    const svg = qrSvg(tc.url, { size: 168, ecl: tc.ecl });
    for (const scale of [4, 6, 10, 16]) {
      const decoded = decodeSvgWithZxing(tmpDir, svg, scale);
      assert.equal(decoded, tc.url, `QR failed for ecl=${tc.ecl} len=${tc.url.length} at scale=${scale}`);
    }
  }
});

test('Dot R7 #218 P2: photo preview aborts on mid-fetch session switch and revokes blob URLs on closeModal', async () => {
  const fnSrc = extractFunctionSource(html, 'previewRepairIntakePhotos');
  const openIdx = html.indexOf('function openModal(');
  const closeIdx = html.indexOf('function closeModal()');
  assert.ok(openIdx > 0 && closeIdx > openIdx);
  assert.match(html.slice(openIdx, closeIdx + 400), /_onClose/);

  const created = [];
  const revoked = [];
  let modalOpened = 0;
  const modalEl = { _onClose: null, innerHTML: '', style: {}, className: '' };
  const btnEl = { onclick: null };

  let sessionSeq = 1;
  let token = 'tok-company-A';
  let company = 'coA';
  let fetchStep = 0;

  const sandbox = {
    _sessionSeq: sessionSeq,
    LS: { get: k => (k === 'token' ? token : '') },
    _curSessionCo: () => company,
    _isStaleSession: (seq, tok, co) => seq !== sandbox._sessionSeq || tok !== token || co !== company,
    esc: s => String(s ?? ''),
    toast: () => {},
    modalHead: t => `<h3>${t}</h3>`,
    $: sel => (sel === '#modal' ? modalEl : sel === '#riPhClose' ? btnEl : null),
    URL: {
      createObjectURL: () => { const u = `blob:test/${created.length + 1}`; created.push(u); return u; },
      revokeObjectURL: u => revoked.push(u),
    },
    openModal: () => {
      if (typeof modalEl._onClose === 'function') {
        const fn = modalEl._onClose;
        modalEl._onClose = null;
        fn();
      }
      modalOpened++;
    },
    closeModal: () => {
      if (typeof modalEl._onClose === 'function') {
        const fn = modalEl._onClose;
        modalEl._onClose = null;
        fn();
      }
    },
    fetch: async () => {
      fetchStep++;
      if (fetchStep === 2) {
        // Simulate mid-fetch account/company switch!
        sandbox._sessionSeq++;
        token = 'tok-company-B';
        company = 'coB';
      }
      return { ok: true, blob: async () => ({ size: 12 }) };
    },
  };
  vm.createContext(sandbox);
  vm.runInContext(fnSrc, sandbox);

  // Case 1: session switches during second photo fetch -> must NOT open modal, must revoke photo 1 blob
  await sandbox.previewRepairIntakePhotos({
    id: 'ik1', no: 'RI-001', photos: [{ id: 'p1', name: '1.jpg' }, { id: 'p2', name: '2.jpg' }],
  });
  assert.equal(modalOpened, 0, 'Modal must not open after stale session switch');
  assert.deepEqual(revoked, created, 'All created blob URLs must be revoked on stale abort');

  // Case 2: normal preview opened, then dismissed via closeModal() (X / mask / Escape) -> revokes all blobs
  created.length = 0; revoked.length = 0; fetchStep = 100;
  sandbox.fetch = async () => ({ ok: true, blob: async () => ({ size: 20 }) });
  await sandbox.previewRepairIntakePhotos({
    id: 'ik2', no: 'RI-002', photos: [{ id: 'p3', name: '3.jpg' }, { id: 'p4', name: '4.jpg' }],
  });
  assert.equal(modalOpened, 1);
  assert.equal(created.length, 2);
  assert.equal(revoked.length, 0);
  sandbox.closeModal();
  assert.deepEqual([...revoked].sort(), [...created].sort(), 'closeModal must revoke all photo blob URLs');
});

test('Dot R7 #220 H2 P2: duplicate scanInventory does not stack pages & permission denial notifies web end once', async () => {
  const { ScanSessionCoordinator } = await import(protoPath);
  const bridgeSrc = fs.readFileSync(bridgePath, 'utf8');
  const invSrc = fs.readFileSync(invPagePath, 'utf8');

  assert.match(bridgeSrc, /claimInventoryRoutePush\(/);
  assert.match(bridgeSrc, /claimInventoryEndNotify\(/);
  assert.match(invSrc, /bridge\.notifyInventoryScanEnd\(this\.session,\s*this\.gen\)/);

  const coord = new ScanSessionCoordinator();

  // Duplicate scanInventory call for same active session must NOT push a second route
  const s1 = coord.beginInventoryScan('ck-dup', '主仓', 'http://127.0.0.1:8686');
  assert.equal(coord.claimInventoryRoutePush(s1.session, s1.gen), true);
  const s1Again = coord.beginInventoryScan('ck-dup', '主仓', 'http://127.0.0.1:8686');
  assert.equal(s1Again.gen, s1.gen);
  assert.equal(coord.claimInventoryRoutePush(s1Again.session, s1Again.gen), false, 'duplicate push must be blocked');

  // Camera permission denial fires cancel listener AND still permits exactly one end notification
  const reasons = [];
  coord.subscribeInventoryCancel(s1.session, s1.gen, r => reasons.push(r));
  const perm = coord.markInventoryPermission(s1.session, s1.gen, false);
  assert.equal(perm.startNow, false);
  assert.deepEqual(reasons, ['permission_denied']);
  assert.equal(coord.claimInventoryEndNotify(s1.session, s1.gen), true, 'permission denial must allow end notification');
  assert.equal(coord.claimInventoryEndNotify(s1.session, s1.gen), false, 'end notification must fire at most once');

  // New session after denial can push and notify cleanly
  const s2 = coord.beginInventoryScan('ck-dup-2', '主仓', 'http://127.0.0.1:8686');
  assert.equal(coord.claimInventoryRoutePush(s2.session, s2.gen), true);
  const cancelRes = coord.cancelScan('ck-dup-2');
  assert.equal(cancelRes.canceledInventorySession, 'ck-dup-2');
  assert.equal(cancelRes.canceledInventoryGen, s2.gen);
  assert.equal(coord.claimInventoryEndNotify(cancelRes.canceledInventorySession, cancelRes.canceledInventoryGen), true);
  assert.equal(coord.claimInventoryEndNotify(s2.session, s2.gen), false);
});
