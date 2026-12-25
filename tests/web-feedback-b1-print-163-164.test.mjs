import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { start, root } from './helpers/open-api.mjs';

const HTML = fs.readFileSync(path.join(root, 'src/index.html'), 'utf8');

test('#164: server PRINT_META persists expectedDate for purchase print templates and preprint free fields', async t => {
  const h = await start();
  t.after(() => h.close());
  const saved = await h.ok('PUT', '/api/settings/print', {
    kind: 'purchase',
    tpl: {
      title: '采购定制单',
      meta: { no: true, date: true, expectedDate: true, party: true },
      cols: [{ k: 'idx', on: true }, { k: 'name', on: true }, { k: 'qty', on: true }],
      fontSize: 12,
    },
  });
  assert.equal(saved.purchase?.meta?.expectedDate, true, 'expectedDate meta switch must persist through cleanTpl');

  const d = await h.ok('GET', '/api/data');
  const s = d.settings || d.data?.settings || d.meta?.settings;
  assert.equal(s?.printTpl?.purchase?.meta?.expectedDate, true);

  assert.match(HTML, /expectedDate:\s*'预计到货日期'/);
  assert.match(HTML, /purchase:\{name:'采购单',\s*meta:\[[^\]]*'expectedDate'/);
  assert.match(HTML, /\['order\.expectedDate',\s*'预计到货日期'\]/);
  assert.match(HTML, /expectedDate:\s*metaVal\('expectedDate'\)\s*\|\|\s*o\.expectedDate\s*\|\|\s*''/);
});

test('#163: printRepairSlip honors custom active and selected template for delivered repair orders', () => {
  const sIdx = HTML.indexOf('function printRepairSlip(');
  const eIdx = HTML.indexOf('\nfunction repairView(', sIdx);
  assert.ok(sIdx > 0 && eIdx > sIdx);

  const calls = [];
  const ctx = vm.createContext({
    db: {
      settings: {
        company: '测试公司',
        printTpl: { repair: { title: '默认定制维修单', paper: 'a4' } },
        printTplActive: { repair: 't1' },
        printTplList: {
          repair: [
            { id: 't1', name: '门店维修单A', tpl: { title: '门店维修单A', paper: 'a4' } },
            { id: 't2', name: '门店维修单B', tpl: { title: '门店维修单B', paper: 'a5' } },
          ],
        },
      },
    },
    prefs: { paper: 'a4' },
    PAPERS: { a4: ['A4', '210mm 297mm', 0], a5: ['A5', '148mm 210mm', 0] },
    slipTpl: (kind, id) => {
      const list = ctx.db.settings.printTplList[kind] || [];
      const found = list.find(x => x.id === (id || ctx.db.settings.printTplActive[kind]));
      return found ? found.tpl : ctx.db.settings.printTpl[kind];
    },
    slipPagesHtml: (kind, o, opts) => {
      calls.push({ kind, status: o.status, title: opts.tpl.title, paper: opts.paper, foot: opts.foot });
      return `<div>${opts.tpl.title}</div>`;
    },
    printFoot: (kind, n, tpl) => `FOOT:${tpl.title}`,
    printFrame: (title, html, paper) => calls.push({ printed: true, title, paper }),
  });
  vm.runInContext(HTML.slice(sIdx, eIdx), ctx);

  // Delivered repair order uses active custom template
  ctx.printRepairSlip({ no: 'WX001', status: '已交付' });
  assert.equal(calls[0].title, '门店维修单A');
  assert.equal(calls[0].status, '已交付');
  assert.equal(calls[0].foot, 'FOOT:门店维修单A');

  // Explicit template selection switches cleanly
  ctx.printRepairSlip({ no: 'WX001', status: '已交付' }, 't2');
  assert.equal(calls[2].title, '门店维修单B');
  assert.equal(calls[2].paper, 'a5');
  assert.match(HTML, /tplPickHtml\('repair',\s*'rpTplPick'\)/);
});

test('fid335 (#161 A2): A4 3x8 multi-page labels chunk into 24-label sheet-page containers with zero top margin', () => {
  assert.match(HTML, /for \(let i = 0; i < items\.length; i \+= 24\) pages\.push\(`<div class="sheet-page">/);
  assert.match(HTML, /@page\{size:\$\{sheet \? 'A4 portrait' : w \+ 'mm ' \+ h \+ 'mm'\};margin:0\}/);
});
