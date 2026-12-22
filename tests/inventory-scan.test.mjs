import {readFileSync} from 'node:fs';
import vm from 'node:vm';
import assert from 'node:assert/strict';

const html = readFileSync(new URL('../src/index.html', import.meta.url), 'utf8');
for (const [, attrs, body] of html.matchAll(/<script([^>]*)>([\s\S]*?)<\/script>/g)) {
  if (!/\bsrc=/.test(attrs)) new vm.Script(body);
}
const p = {id:'p1', name:'商品', unit:'个', barcode:'single', units:[{name:'箱', rate:12, barcode:'box'}]};
const counts = {p1:''};
const input = {dataset:{pid:'p1'}, value:'', closest:() => ({})};
const tb = {isConnected:true, querySelectorAll:() => [input]};
let visible = true, opened, paints = 0;
const button = {};
const context = vm.createContext({
  window:{}, counts, tb, scanSession:'session',
  o:{wh:'wh1', lines:[{productId:'p1', book:30}]}, META:{},
  $:s => s === '#ckScan' ? button : {classList:{contains:() => visible}},
  whs:() => [{id:'wh1', name:'主仓'}],
  NATIVE:{scanInventory:(...args) => {opened = args;}},
  findProduct:code => ['single', 'box'].includes(code) ? p : null,
  cnt:() => counts.p1 === '' ? null : Number(counts.p1),
  curBook:line => line.book,
  paint:() => {paints++;}, summary:() => {}, filter:() => {},
});
const units = html.slice(html.indexOf('const unitsOf ='), html.indexOf('// 300 个'));
const callback = html.slice(html.indexOf('  const addScan ='), html.indexOf("  $('#ckQ').addEventListener('keydown'"));
const validCount=html.slice(html.indexOf('function validCount('),html.indexOf('function canVoidCheck('));
vm.runInContext(units + validCount + callback, context);
button.onclick();
assert.deepEqual(opened, ['session', '主仓']);
const scan = code => context.window.__xerpInventoryScan('session', code);
assert.equal(scan('single').counted, 1);
assert.equal(scan('box').add, 12);
assert.equal(counts.p1, '13');
assert.equal(input.value, '13');
assert.equal(scan(' single ').counted, 14);
assert.equal(scan('unknown').error, '本盘点单中没有该商品');
counts.p1 = 'invalid';
assert.ok(scan('single').error);
assert.equal(counts.p1, 'invalid');
counts.p1 = '14';
assert.ok(context.window.__xerpInventoryScan('old-session', 'single').error);
visible = false;
assert.ok(scan('single').error);
visible = true;
tb.isConnected = false;
assert.ok(scan('single').error);
assert.equal(counts.p1, '14');
assert.equal(paints, 3);
console.log('PASS: inline JavaScript syntax; single/box quantities; draft input; invalid quantity; unknown barcode; stale/closed document');

// Decimal counters can continue scanning from a fractional physical count.
tb.isConnected=true;visible=true;p.dec=true;counts.p1='1.25';assert.equal(scan('single').counted,2.25);counts.p1='1.25123';assert.ok(scan('single').error);

// B01 multi-bin scan: both visible & unselected must return error; hidden bin A + visible bin B must increment bin B, never hidden bin A.
const trA = { style: { display: '' } };
const trB = { style: { display: '' } };
const inA = { dataset: { pid: 'p1', lk: 'L-A' }, value: '', closest: () => trA };
const inB = { dataset: { pid: 'p1', lk: 'L-B' }, value: '', closest: () => trB };
const countsBin = { 'L-A': '', 'L-B': '' };
const ctxBin = vm.createContext({
  window: {}, counts: countsBin,
  tb: { isConnected: true, querySelectorAll: () => [inA, inB] },
  scanSession: 'sess-bin',
  o: { wh: 'wh1', byBin: true, lines: [{ lineId: 'L-A', productId: 'p1', binId: 'bA', bin: 'A-01', book: 5 }, { lineId: 'L-B', productId: 'p1', binId: 'bB', bin: 'B-01', book: 15 }] },
  META: {},
  $: s => s === '#ckScan' ? {} : { classList: { contains: () => true } },
  whs: () => [{ id: 'wh1', name: '主仓' }],
  NATIVE: { scanInventory: () => {} },
  findProduct: code => code === 'single' ? { id: 'p1', name: '商品', unit: '个', barcode: 'single', units: [] } : null,
  cnt: line => { const k = line.lineId; return countsBin[k] === '' ? null : Number(countsBin[k]); },
  curBook: line => line.book,
  paint: () => {}, summary: () => {}, filter: () => {},
});
vm.runInContext(units + validCount + callback, ctxBin);
const rAmbig = ctxBin.window.__xerpInventoryScan('sess-bin', 'single');
assert.match(rAmbig.error || '', /多个货位/);
trA.style.display = 'none';
const rB = ctxBin.window.__xerpInventoryScan('sess-bin', 'single');
assert.equal(rB.counted, 1);
assert.equal(rB.bin, 'B-01');
assert.equal(countsBin['L-A'], '', '隐藏的 A 货位不得被误加');
assert.equal(countsBin['L-B'], '1', '当前可见的 B 货位应正确 +1');

// F01: 筛选「未录入」时点击 B 货位连续扫码两次：第一次扫完 B 被筛选隐藏，第二次仍必须落在 B，绝不能自动跳到 A！
const trA2 = { style: { display: '' } };
const trB2 = { style: { display: '' } };
const inA2 = { dataset: { pid: 'p1', lk: 'L-A' }, value: '', closest: () => trA2 };
const inB2 = { dataset: { pid: 'p1', lk: 'L-B' }, value: '', closest: () => trB2 };
const countsBin2 = { 'L-A': '', 'L-B': '' };
let clickHandler = null;
const ctxCont = vm.createContext({
  window: {}, counts: countsBin2,
  tb: { isConnected: true, querySelectorAll: () => [inA2, inB2], addEventListener: (ev, fn) => { if (ev === 'click') clickHandler = fn; } },
  scanSession: 'sess-cont',
  o: { wh: 'wh1', byBin: true, lines: [{ lineId: 'L-A', productId: 'p1', binId: 'bA', bin: 'A-01', book: 5 }, { lineId: 'L-B', productId: 'p1', binId: 'bB', bin: 'B-01', book: 15 }] },
  META: {},
  $: s => s === '#ckScan' ? {} : { classList: { contains: () => true } },
  whs: () => [{ id: 'wh1', name: '主仓' }],
  NATIVE: { scanInventory: () => {} },
  findProduct: code => code === 'single' ? { id: 'p1', name: '商品', unit: '个', barcode: 'single', units: [] } : null,
  cnt: line => { const k = line.lineId; return countsBin2[k] === '' ? null : Number(countsBin2[k]); },
  curBook: line => line.book,
  paint: () => {}, summary: () => {},
  // 模拟「未录入」筛选：已录入的行立即隐藏
  filter: () => { trA2.style.display = countsBin2['L-A'] === '' ? '' : 'none'; trB2.style.display = countsBin2['L-B'] === '' ? '' : 'none'; },
});
const fullScanBlock = html.slice(html.indexOf('  let activeScanLk ='), html.indexOf("  $('#ckQ').addEventListener('keydown'"));
vm.runInContext(units + validCount + fullScanBlock, ctxCont);
clickHandler({ target: inB2 });
const s1 = ctxCont.window.__xerpInventoryScan('sess-cont', 'single');
assert.equal(s1.bin, 'B-01');
assert.equal(s1.counted, 1);
assert.equal(trB2.style.display, 'none', '第一次扫码后 B 行已被未录入筛选隐藏');
const s2 = ctxCont.window.__xerpInventoryScan('sess-cont', 'single');
assert.equal(s2.bin, 'B-01', 'F01: 连续第二次扫码必须继续落在 B 货位，不得自动跳到 A');
assert.equal(s2.counted, 2);
assert.equal(countsBin2['L-A'], '', 'A 货位必须保持未录入');
