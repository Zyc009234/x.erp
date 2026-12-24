import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { start } from './helpers/open-api.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const HTML = fs.readFileSync(path.join(ROOT, 'src/index.html'), 'utf8');

function loadPrintHelpers() {
  const s1 = HTML.indexOf('function preprintPageMetrics(');
  const s2 = HTML.indexOf('function printFrame(', s1);
  assert.ok(s1 > 0 && s2 > s1, 'preprintPageMetrics & printStyle must exist');
  const ctx = {
    PAPERS: {
      a4: ['A4 纵向', 'A4 portrait', 8],
      a4l: ['A4 横向', 'A4 landscape', 6],
      full: ['一等分', '241mm 280mm', 12],
      half: ['二等分', '241mm 140mm', 6],
      third: ['三等分', '241mm 93.1mm', 4],
      a5: ['A5', 'A5 landscape', 5],
      pos58: ['58mm', '58mm auto', 0],
      pos80: ['80mm', '80mm auto', 0],
    },
    isReceiptPaper: k => k === 'pos58' || k === 'pos80',
  };
  vm.createContext(ctx);
  vm.runInContext(HTML.slice(s1, s2), ctx);
  return ctx;
}

test('Preprint pv_v01 unified metrics: 241x140 full vs 215x140 inner crop, right-edge amount unclipped, preview===print origin & vertical parity', () => {
  const { preprintPageMetrics, printStyle } = loadPrintHelpers();

  const pvTplFull = {
    paper: 'half', paperW: 241, pinCropLeft: 0,
    marginTop: 6, marginRight: null, marginBottom: null, marginLeft: null,
    preprint: true, rowH: 7, tableW: 176, pos: { table: [34.5, 49.5] },
    preprintBg: 'data:image/jpeg;base64,AAAA',
  };
  const mFull = preprintPageMetrics('half', pvTplFull);
  assert.equal(mFull.fullW, 241);
  assert.equal(mFull.pageW, 241);
  assert.equal(mFull.pageH, 140);
  assert.equal(mFull.cropL, 0);
  assert.equal(mFull.pad, '6mm 4mm 6mm 4mm');

  const cssFull = printStyle('half', pvTplFull).css;
  assert.ok(cssFull.includes('@page{size:241mm 140mm;margin:0}'), 'half preprint must emit explicit 241x140 @page size with 0 margin');
  assert.ok(cssFull.includes('.page{position:relative;width:241mm;height:140mm;padding:6mm 4mm 6mm 4mm;margin:0;overflow:hidden;box-sizing:border-box;'), 'preprint .page must match preview box model 1:1');
  assert.ok(!cssFull.includes('margin:0 auto!important'), 'preprint print must NOT center body with margin:0 auto');
  assert.ok(!cssFull.includes('overflow-x:hidden'), 'preprint print must NOT clip body horizontally');
  assert.ok(cssFull.includes('.slip-preprint .s-meta:empty{display:none!important;margin:0!important}'), 'empty s-meta must not shift table vertically');
  assert.ok(cssFull.includes('.slip-preprint.has-rh tbody td{white-space:nowrap;overflow:hidden;padding:0 1.2mm!important;line-height:1.25!important;vertical-align:middle!important}'), 'fixed rowH td must be vertically centered without 3px top/bottom squeeze');
  assert.ok(!cssFull.includes('data:image/jpeg;base64,AAAA'), 'formal print must NEVER include preprintBg');

  // Mode 2: 215x140 inner sheet (pinCropLeft=12mm) -> right edge of amount column = 4 + 34.5 + 176 - 12 = 202.5mm (< 203.2mm 80-col & < 215mm)
  const pvTplInner = { ...pvTplFull, pinCropLeft: 12 };
  const mInner = preprintPageMetrics('half', pvTplInner);
  assert.equal(mInner.fullW, 241);
  assert.equal(mInner.pageW, 215);
  assert.equal(mInner.pageH, 140);
  assert.equal(mInner.cropL, 12);
  const amountRightEdge = mInner.mL + 34.5 + 176 - mInner.cropL;
  assert.ok(amountRightEdge <= 203.2, `amount right edge ${amountRightEdge}mm must fit inside 80-column 203.2mm & 215mm inner width`);

  const cssInner = printStyle('half', pvTplInner).css;
  assert.ok(cssInner.includes('@page{size:215mm 140mm;margin:0}'), 'inner215 mode must emit 215x140 @page');
  assert.ok(cssInner.includes('translate(calc(var(--ox,0mm) - 12mm),var(--oy,0mm))'), 'inner215 mode must shift .slip-preprint by -12mm');

  // Test print with optional background enabled
  const cssTestBg = printStyle('half', { ...pvTplInner, _testPrintBg: true }).css;
  assert.ok(cssTestBg.includes('background-image:url("data:image/jpeg;base64,AAAA")'), 'test print with bg toggle must render preprintBg');
  assert.ok(cssTestBg.includes('background-position:-12mm 0;background-size:241mm 140mm'), 'test print bg must align 1:1 with -12mm crop');

  // Non-preprint ordinary printing (half / third / a4) remains untouched
  const cssNormalHalf = printStyle('half', { paper: 'half', paperW: 198, preprint: false }).css;
  assert.ok(cssNormalHalf.includes('@page{margin:6mm 4mm}'), 'non-preprint half keeps original @page margin');
  assert.ok(cssNormalHalf.includes('margin:0 auto!important'), 'non-preprint half keeps original centered body');
  const cssNormalA4 = printStyle('a4', { paper: 'a4', preprint: false }).css;
  assert.ok(cssNormalA4.includes('@page{size:A4 portrait;margin:8mm 10mm}'), 'non-preprint A4 keeps original rule');
});

test('Server persists pinCropLeft in print template settings without stripping', async () => {
  const h = await start();
  try {
    const putRes = await h.ok('PUT', '/api/settings/print', {
      kind: 'out',
      tpl: {
        paper: 'half', paperW: 241, pinCropLeft: 12,
        marginTop: 6, font: 'song', fontSize: 8,
        rowH: 3.0, tableW: 28.5,
        cols: [{ k: 'sku', label: '款号', on: true, w: 3.5, al: 'left' }],
        preprint: false,
      },
    });
    const saved = putRes.printTpl?.out || (await h.ok('GET', '/api/data')).settings?.printTpl?.out;
    assert.equal(saved.pinCropLeft, 12, 'pinCropLeft=12 must persist');
    assert.equal(saved.paperW, 241, 'paperW=241 must persist');
    assert.equal(saved.fontSize, 8, 'fontSize down to 7/8 must persist');
    assert.equal(saved.rowH, 3, 'rowH down to 2.5/3.0 must persist');
    assert.equal(saved.tableW, 28.5, 'tableW down to 20/28.5 must persist');
    assert.equal(saved.cols[0].w, 3.5, 'col width down to 2/3.5 must persist');
  } finally {
    await h.close();
  }
});

test('Preprint #tpApplyPinPreset only switches font to simhei without altering paperW or fontSize', () => {
  const tipStart = HTML.indexOf("if ($('#tpPinTip')) {");
  assert.ok(tipStart > 0, '#tpPinTip block must exist');
  const tipBlock = HTML.slice(tipStart, tipStart + 900);
  assert.ok(tipBlock.includes('if (tpl.preprint)'), 'tpPinTip must branch on tpl.preprint');
  assert.ok(tipBlock.includes('切换黑体（不改纸宽）'), 'preprint tip button must clarify paperW is unchanged');
  assert.ok(!tipBlock.slice(0, tipBlock.indexOf('} else {')).includes('tpl.paperW > 205'), 'preprint mode must not warn on paperW > 205');

  const btnStart = HTML.indexOf("if (e.target.closest('#tpApplyPinPreset')) {");
  assert.ok(btnStart > 0, '#tpApplyPinPreset handler must exist');
  const btnBlock = HTML.slice(btnStart, btnStart + 320);
  assert.ok(btnBlock.includes("if (!($('#tpPreprint')?.checked)) {"), '#tpApplyPinPreset must guard tpFs and tpPaperW changes behind non-preprint check');
  assert.ok(btnBlock.includes("if ($('#tpFont')) $('#tpFont').value = 'simhei';"), '#tpApplyPinPreset must switch font to simhei');
});

test('Preprint self-check: scaled td widths match tableW, multi-page html/body height:auto, sub-5mm input & resize snapshot', () => {
  // 1) printStyle reuses preprintPageMetrics and uses height:auto!important on html,body for multi-page preprints
  const { printStyle } = loadPrintHelpers();
  const pvTpl = { paper: 'half', paperW: 241, pinCropLeft: 12, marginTop: 6, preprint: true, rowH: 7, tableW: 176, pageRows: 9 };
  const css = printStyle('half', pvTpl).css;
  assert.ok(css.includes('html,body{width:215mm!important;height:auto!important;'), 'multi-page preprint must NOT lock html,body to single-page height');
  assert.ok(css.includes('.page{position:relative;width:215mm;height:140mm;'), 'each .page keeps fixed 215x140mm box');

  // 2) slipRender scales BOTH <col> and <td>/<th> widths proportionally when tableW=140 shrinks cols summing to 200
  const s1 = HTML.indexOf('function slipRender(');
  const s2 = HTML.indexOf('const slipHtml =', s1);
  assert.ok(s1 > 0 && s2 > s1);
  const slipCtx = {
    SLIP_KINDS: { sales: { name: '销售单', meta: ['no', 'date'], signs: '制单', cols: [['sku', '款号'], ['name', '品名'], ['qty', '数量'], ['amount', '金额']] } },
    SLIP_META: { no: '单号', date: '日期' },
    PRINT_FONTS: { song: 'serif', simhei: 'sans-serif' },
    db: { settings: { company: '测试' }, products: [] },
    hasFeat: () => true,
    isReceiptPaper: () => false,
    isCustomPrintCol: () => false,
    colLabel: (K, c) => c.label || (K.cols.find(x => x[0] === c.k) || [])[1] || c.k,
    esc: s => String(s ?? ''),
    sum: (a, f) => a.reduce((s, x) => s + f(x), 0),
    fmtPrice: v => Number(v || 0).toFixed(2),
    currencyFor: () => 'CNY',
    currencyUpper: () => '壹佰',
    salesCurrency: () => 'CNY',
    slipData: () => ({
      items: [{ p: { name: 'A', sku: 'S1' }, unit: '件', qty: 1, price: 10, amount: 10, note: '' }],
      meta: { no: 'X1', date: '2026-12-24' },
      creator: '管理员', handler: '', voided: '', stamp: '', payInfo: '', remark: '', discount: 0, shippingFee: 0,
    }),
  };
  vm.createContext(slipCtx);
  vm.runInContext(HTML.slice(s1, s2), slipCtx);
  const tplScaled = {
    preprint: true, paper: 'half', paperW: 241, tableW: 140, rowH: 7, font: 'simhei', fontSize: 12,
    meta: { no: true, date: true }, signs: '', upper: false,
    cols: [
      { k: 'sku', label: '款号', on: true, w: 50, al: 'left' },
      { k: 'name', label: '品名', on: true, w: 70, al: 'left' },
      { k: 'qty', label: '数量', on: true, w: 30, al: 'right' },
      { k: 'amount', label: '金额', on: true, w: 50, al: 'right' },
    ],
  };
  const out = slipCtx.slipRender('sales', { no: 'X1', items: [{ qty: 1 }] }, { showMoney: true, minRows: 9, tpl: tplScaled, paper: 'half' });
  assert.ok(out.includes('<col data-col="sku" style="width:35mm">'), 'col sku must scale 50 -> 35mm');
  assert.ok(out.includes('<col data-col="name" style="width:49mm">'), 'col name must scale 70 -> 49mm');
  assert.ok(out.includes('<td data-col="sku" style="width:35mm;text-align:left">'), 'td sku must also scale 50 -> 35mm');
  assert.ok(out.includes('<td data-col="amount" style="width:35mm;text-align:right">'), 'td amount must also scale 50 -> 35mm');

  // 3) [data-w] input & pointerdown allow sub-5mm (>= 2mm) with 0.1mm precision and snapScale
  assert.ok(HTML.includes('<input data-w="${i}" type="number" min="2" max="200" step="0.1"'), '[data-w] input must allow min="2" step="0.1"');
  const pdStart = HTML.indexOf('const rawVisCols = firstTds.map');
  assert.ok(pdStart > 0, 'pointerdown resize snapshot must use rawVisCols');
  const pdBlock = HTML.slice(pdStart, pdStart + 900);
  assert.ok(pdBlock.includes('+cols[ci].w >= 2') && pdBlock.includes('snapScale'), 'pointerdown must preserve >=2mm 0.1mm precision and apply snapScale');
});
