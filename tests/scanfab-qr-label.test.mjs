import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';

const ROOT = path.resolve(import.meta.dirname, '..');
const indexHtml = fs.readFileSync(path.join(ROOT, 'src/index.html'), 'utf8');
const barcodeGenJava = fs.readFileSync(path.join(ROOT, 'android-scanner/src/com/xerp/scanner/BarcodeGenHelper.java'), 'utf8');
const labelTabJava = fs.readFileSync(path.join(ROOT, 'android-scanner/src/com/xerp/scanner/LabelTab.java'), 'utf8');

function makeLabelVm() {
  const start = indexHtml.indexOf('const C128 =');
  const end = indexHtml.indexOf('function labelOpen()');
  assert.ok(start > 0 && end > start, 'label code block found');
  const code = indexHtml.slice(start, end);
  const ctx = {
    db: { settings: { company: '测试商贸' } },
    esc: s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])),
    money: v => '¥' + Number(v || 0).toFixed(2),
    salesCurrency: () => 'CNY',
    TextEncoder,
    Uint8Array,
    Math,
    Number,
    String,
    Array,
  };
  vm.createContext(ctx);
  vm.runInContext(code, ctx);
  return ctx;
}

function makeScanFabVm(state) {
  const start = indexHtml.indexOf('function syncScanFab()');
  const end = indexHtml.indexOf('function openModal(');
  assert.ok(start > 0 && end > start, 'syncScanFab block found');
  const code = indexHtml.slice(start, end);
  const makeClassList = (initial = []) => {
    const set = new Set(initial);
    return {
      contains: k => set.has(k),
      add: k => set.add(k),
      remove: k => set.delete(k),
      toggle: (k, force) => { if (force === undefined) { if (set.has(k)) set.delete(k); else set.add(k); } else if (force) set.add(k); else set.delete(k); },
      _set: set,
    };
  };
  const fab = { style: { display: '' }, classList: makeClassList() };
  const loginEl = { classList: makeClassList(state.loginOpen ? ['show'] : []) };
  const maskEl = { classList: makeClassList(state.maskOpen ? ['show'] : []) };
  const modalEl = {
    querySelector: sel => {
      if (sel === '.confirm-ic') return state.hasConfirmIc ? {} : null;
      if (sel === 'input,select,textarea') return state.hasInputs ? {} : null;
      return null;
    },
  };
  const docEl = { classList: makeClassList(state.printing ? ['printing'] : []) };
  const ctx = {
    ME: state.loggedIn ? { id: 'u1', name: 'Admin' } : null,
    $: sel => sel === '#login' ? loginEl : sel === '#mask' ? maskEl : sel === '#modal' ? modalEl : null,
    document: {
      documentElement: docEl,
      getElementById: id => id === 'scanFab' ? fab : (id === 'pickMask' && state.pickOpen ? {} : null),
    },
    window: {
      visualViewport: state.vvHeight != null ? { height: state.vvHeight } : null,
    },
  };
  vm.createContext(ctx);
  vm.runInContext(code, ctx);
  ctx.syncScanFab();
  return fab;
}

test('Android #scanFab: CSS has safe-area, kb-open, printing hide and mobile tabs scroll', () => {
  assert.match(indexHtml, /\.native #scanFab\{[^}]*env\(safe-area-inset-bottom/);
  assert.match(indexHtml, /\.native #scanFab\.in-modal\{[^}]*env\(safe-area-inset-bottom/);
  assert.match(indexHtml, /\.native #scanFab\.kb-open\{bottom:16px\}/);
  assert.match(indexHtml, /html\.printing #scanFab\{display:none!important\}/);
  assert.match(indexHtml, /html\.mobile \.tabs\{[^}]*-webkit-overflow-scrolling:touch/);
  assert.match(indexHtml, /window\.visualViewport\.addEventListener\('resize',\s*syncScanFab\)/);
});

test('Android #scanFab: syncScanFab stays visible across modals without .field and picker, hides on login/confirm/printing', () => {
  // Hidden before login or when login screen is open
  assert.equal(makeScanFabVm({ loggedIn: false }).style.display, 'none');
  assert.equal(makeScanFabVm({ loggedIn: true, loginOpen: true }).style.display, 'none');
  assert.equal(makeScanFabVm({ loggedIn: true, printing: true }).style.display, 'none');

  // Visible on main page
  const mainFab = makeScanFabVm({ loggedIn: true });
  assert.equal(mainFab.style.display, '');
  assert.equal(mainFab.classList.contains('in-modal'), false);

  // Visible on detail/custom modal even WITHOUT .field or .tbl.items (fixes disappearing camera FAB!)
  const detailModalFab = makeScanFabVm({ loggedIn: true, maskOpen: true, hasConfirmIc: false, hasInputs: false });
  assert.equal(detailModalFab.style.display, '');
  assert.equal(detailModalFab.classList.contains('in-modal'), true);

  // Hidden on pure confirmBox
  const confirmFab = makeScanFabVm({ loggedIn: true, maskOpen: true, hasConfirmIc: true, hasInputs: false });
  assert.equal(confirmFab.style.display, 'none');

  // Visible on #pickMask
  const pickFab = makeScanFabVm({ loggedIn: true, pickOpen: true });
  assert.equal(pickFab.style.display, '');
  assert.equal(pickFab.classList.contains('in-modal'), true);

  // Soft keyboard open -> kb-open class applied
  const kbFab = makeScanFabVm({ loggedIn: true, maskOpen: true, vvHeight: 360 });
  assert.equal(kbFab.style.display, '');
  assert.equal(kbFab.classList.contains('kb-open'), true);
});

test('Web thermal labels: pure-JS qrMatrix produces ISO-valid QR matrices for ASCII, EAN-13, Chinese UTF-8, and long SKUs', () => {
  const ctx = makeLabelVm();
  for (const [text, minSize] of [
    ['SKU-001', 21],
    ['6901234567892', 21],
    ['中文商品-测试01', 25],
    ['XERP-LONG-BARCODE-2026-ABCDEFGH-0123456789', 29],
  ]) {
    const m = ctx.qrMatrix(text);
    assert.ok(m && m.length >= minSize && (m.length - 17) % 4 === 0, `valid QR size for ${text}`);
    const n = m.length;
    // Check 3 finder patterns (outer 7x7 border dark, inner 3x3 center dark)
    for (const [r0, c0] of [[0, 0], [0, n - 7], [n - 7, 0]]) {
      for (let i = 0; i < 7; i++) {
        assert.equal(m[r0][c0 + i], 1);
        assert.equal(m[r0 + 6][c0 + i], 1);
        assert.equal(m[r0 + i][c0], 1);
        assert.equal(m[r0 + i][c0 + 6], 1);
      }
      assert.equal(m[r0 + 3][c0 + 3], 1);
      assert.equal(m[r0 + 1][c0 + 1], 0);
    }
    // Check timing patterns and dark module
    for (let i = 8; i < n - 8; i++) {
      assert.equal(m[6][i], i % 2 === 0 ? 1 : 0);
      assert.equal(m[i][6], i % 2 === 0 ? 1 : 0);
    }
    assert.equal(m[n - 8][8], 1);
    // Check format info copies match and pass BCH(15,5)
    const c1 = [[8,0],[8,1],[8,2],[8,3],[8,4],[8,5],[8,7],[8,8],[7,8],[5,8],[4,8],[3,8],[2,8],[1,8],[0,8]];
    let f1 = 0, f2 = 0;
    for (let i = 0; i < 15; i++) {
      f1 = (f1 << 1) | m[c1[i][0]][c1[i][1]];
      const b2 = i < 7 ? m[n - 1 - i][8] : m[8][n - 15 + i];
      f2 = (f2 << 1) | b2;
    }
    assert.equal(f1, f2, 'both format info copies match');
    let unmasked = f1 ^ 0x5412;
    let rem = unmasked;
    for (let i = 4; i >= 0; i--) if ((rem >> (i + 10)) & 1) rem ^= 0x537 << i;
    assert.equal(rem, 0, 'format info BCH(15,5) syndrome is 0');
  }
});

test('Web thermal labels: QR option renders crisp square SVG and passes computeLabelLayout on 40x30 and 40x20', () => {
  const ctx = makeLabelVm();
  assert.match(indexHtml, /<option value="qr"/, 'UI select #lbSym includes qr option');

  const p = { name: '蓝牙耳机', sku: '中文SKU-001', barcode: '中文SKU-001', spec: '黑色', price: 99, unit: '件' };
  const ly30 = ctx.computeLabelLayout(p, { tpl: 'l4030', mode: 'auto', dpi: 203, symbology: 'qr', spec: true, price: true }, null);
  assert.equal(ly30.enc.format, 'QR');
  assert.equal(ly30.enc.kind, 'qr');
  assert.ok(ly30.dotsPerModule >= 2, `40x30 QR dpm=${ly30.dotsPerModule} should be >= 2`);
  assert.equal(ly30.fits, true, `40x30 QR should fit: ${ly30.issues.join('; ')}`);

  const pShort = { name: '螺丝', sku: 'S001', barcode: 'S001', spec: '', price: 5, unit: '个' };
  const ly20 = ctx.computeLabelLayout(pShort, { tpl: 'l4020', mode: 'auto', dpi: 203, symbology: 'qr', spec: false, price: false }, null);
  assert.equal(ly20.enc.format, 'QR');
  assert.ok(ly20.dotsPerModule >= 2, `40x20 QR dpm=${ly20.dotsPerModule} should be >= 2`);
  assert.equal(ly20.fits, true, `40x20 QR should fit: ${ly20.issues.join('; ')}`);

  const html = ctx.labelHtml(p, { tpl: 'l4030', mode: 'auto', dpi: 203, symbology: 'qr', spec: true, price: true }, null);
  assert.match(html, /shape-rendering="crispEdges"/);
  assert.match(html, /viewBox="0 0 \d+ \d+"/);
  assert.match(html, /width:[0-9.]+mm;height:[0-9.]+mm/);
  assert.doesNotMatch(html, /条码含不支持的字符/);
});

test('Android scanner: BarcodeGenHelper & LabelTab support QR symbology selection for preview and print', () => {
  assert.match(barcodeGenJava, /selectFormat\(String text,\s*String symbology\)/);
  assert.match(barcodeGenJava, /if \("qr"\.equals\(symbology\)\) return BarcodeFormat\.QR_CODE;/);
  assert.match(barcodeGenJava, /computeLayout\([^)]*String symbology\)/);
  assert.match(barcodeGenJava, /printLabels\([^)]*String symbology\)/);
  assert.match(labelTabJava, /private String symbology = "auto";/);
  assert.match(labelTabJava, /private void pickSymbology\(\)/);
  assert.match(labelTabJava, /二维码（QR Code/);
  assert.match(labelTabJava, /BarcodeGenHelper\.computeLayout\([\s\S]*symbology\)/);
  assert.match(labelTabJava, /BarcodeGenHelper\.printLabels\([\s\S]*symbology\)/);
});
