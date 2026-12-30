import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { spawn } from 'node:child_process';

const ROOT = path.resolve(import.meta.dirname, '..');
const SERVER_PATH = path.join(ROOT, 'src', 'server.js');
const HTML_PATH = path.join(ROOT, 'src', 'index.html');
const SERVER_SRC = fs.readFileSync(SERVER_PATH, 'utf8');
const HTML_SRC = fs.readFileSync(HTML_PATH, 'utf8');

function loadServerNatSortVm() {
  const start = SERVER_SRC.indexOf('function parseChineseCatNum(');
  const end = SERVER_SRC.indexOf('function resolvePrefixMajorCat(');
  assert.ok(start > 0 && end > start, 'server natural sort helper block found');
  const ctx = {};
  vm.createContext(ctx);
  vm.runInContext(
    SERVER_SRC.slice(start, end) +
      '\nthis.parseChineseCatNum=parseChineseCatNum;this.zhCatOrderNum=zhCatOrderNum;this.extractLeadingCatOrder=extractLeadingCatOrder;this.extractExplicitCatPrefixGroup=extractExplicitCatPrefixGroup;this.compareCatSegNatural=compareCatSegNatural;this.compareCatPathNatural=compareCatPathNatural;',
    ctx
  );
  return ctx;
}

function loadFrontendNatSortVm() {
  const start = HTML_SRC.indexOf('const catBase =');
  const end = HTML_SRC.indexOf('const units =');
  assert.ok(start > 0 && end > start, 'frontend cat block found');
  const ctx = {
    db: { settings: { categories: [] }, products: [] },
    CATS: [],
  };
  vm.createContext(ctx);
  vm.runInContext(
    HTML_SRC.slice(start, end) +
      '\nthis.parseChineseCatNum=parseChineseCatNum;this.catZhOrderNum=catZhOrderNum;this.extractLeadingCatOrder=extractLeadingCatOrder;this.extractExplicitCatPrefixGroup=extractExplicitCatPrefixGroup;this.compareCatSegNatural=compareCatSegNatural;this.compareCatPathNatural=compareCatPathNatural;this.sortCatPaths=sortCatPaths;this.catPaths=catPaths;this.cats=cats;this.catFilterOpts=catFilterOpts;this.catParentChoices=catParentChoices;',
    ctx
  );
  return ctx;
}

async function startServer(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xerp-catmatch-batch-'));
  const port = 43900 + Math.floor(Math.random() * 900);
  const base = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, [SERVER_PATH, '--data', dir, '--port', String(port), '--host', '127.0.0.1'], {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, XERP_NO_DEMO: '1', XERP_STATS_URL: '', XERP_FEEDBACK_URL: '', XERP_CLOUD_URL: '' },
  });
  t.after(() => {
    try { child.kill('SIGTERM'); } catch {}
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  });
  let ready = false;
  for (let i = 0; i < 80; i++) {
    try {
      const r = await fetch(base + '/api/ping');
      if (r.ok) { ready = true; break; }
    } catch {}
    await new Promise(r => setTimeout(r, 100));
  }
  assert.ok(ready, 'test server started');
  const req = async (method, p, body, token) => {
    const h = { 'Content-Type': 'application/json' };
    if (token) h.Authorization = 'Bearer ' + token;
    const res = await fetch(base + p, { method, headers: h, body: body !== undefined ? JSON.stringify(body) : undefined });
    const text = await res.text();
    let data = null;
    try { data = JSON.parse(text); } catch {}
    return { status: res.status, data, text };
  };
  const login = async (username, password) => {
    const r = await req('POST', '/api/login', { username, password });
    assert.equal(r.status, 200, `login failed: ${r.text}`);
    return r.data.token;
  };
  const adminToken = await login('admin', 'admin123');
  return { base, dir, req, login, adminToken };
}

const ZH_1_33 = [
  '一', '二', '三', '四', '五', '六', '七', '八', '九', '十',
  '十一', '十二', '十三', '十四', '十五', '十六', '十七', '十八', '十九', '二十',
  '二十一', '二十二', '二十三', '二十四', '二十五', '二十六', '二十七', '二十八', '二十九', '三十',
  '三十一', '三十二', '三十三',
];

test('Unified natural Chinese & Arabic numeral sorting: 1..33, mixed, duplicates, unnumbered, multi-level, lookalikes, FE/BE parity', () => {
  const srv = loadServerNatSortVm();
  const fe = loadFrontendNatSortVm();

  // All 33 Chinese numerals parse accurately
  for (let i = 0; i < 33; i++) {
    assert.equal(srv.parseChineseCatNum(ZH_1_33[i]), i + 1, `BE parse ${ZH_1_33[i]}`);
    assert.equal(fe.parseChineseCatNum(ZH_1_33[i]), i + 1, `FE parse ${ZH_1_33[i]}`);
    assert.equal(srv.zhCatOrderNum(`${ZH_1_33[i]}、测试类`), i + 1);
    assert.equal(fe.catZhOrderNum(`${ZH_1_33[i]}、测试类`), i + 1);
  }
  assert.equal(srv.parseChineseCatNum('一百零五'), 105);
  assert.equal(fe.parseChineseCatNum('一百零五'), 105);

  // Shuffled Chinese 1..33 -> exact natural numeric order
  const zhCats = ZH_1_33.map((z, i) => `${z}、分类${i + 1}`);
  const zhShuffled = [...zhCats].reverse().sort((a, b) => a.localeCompare(b, 'zh-CN'));
  assert.notDeepEqual(zhShuffled, zhCats, 'localeCompare alone does NOT sort Chinese numerals numerically');
  const zhBe = [...zhShuffled].sort((a, b) => srv.compareCatPathNatural(a, b));
  const zhFe = [...zhShuffled].sort((a, b) => fe.compareCatPathNatural(a, b));
  assert.deepEqual(zhBe, zhCats);
  assert.deepEqual(zhFe, zhCats);

  // Shuffled Arabic 1..33 -> exact numeric order (not 1, 10, 11, 2)
  const arCats = Array.from({ length: 33 }, (_, i) => `${i + 1}、类别`);
  const arShuffled = [...arCats].sort();
  const arBe = [...arShuffled].sort((a, b) => srv.compareCatPathNatural(a, b));
  const arFe = [...arShuffled].sort((a, b) => fe.compareCatPathNatural(a, b));
  assert.deepEqual(arBe, arCats);
  assert.deepEqual(arFe, arCats);

  // Mixed Chinese + Arabic + duplicates + multi-level + lookalikes + 未分类
  const mixedInput = [
    '未分类',
    '一次性手套',
    '三角阀',
    '十字螺丝刀',
    '二、五金/10、螺丝',
    '二、五金/2、螺母',
    '二、五金',
    '十三、光缆',
    '13、电线',
    '13、电缆',
    '1、黑色金属',
    '二、有色金属',
    '33、其他',
    '三十三、杂项',
    '10、轴承',
    '十、密封件',
    '（九）紧固件',
    '9、螺栓类',
  ];
  const mixedBe = [...mixedInput].sort((a, b) => srv.compareCatPathNatural(a, b));
  const mixedFe = [...mixedInput].sort((a, b) => fe.compareCatPathNatural(a, b));
  assert.deepEqual(mixedBe, mixedFe, 'FE and BE natural sort must be identical');
  assert.equal(mixedBe[0], '1、黑色金属');
  assert.equal(mixedBe[mixedBe.length - 1], '未分类', '未分类 always sorts last');
  assert.ok(mixedBe.indexOf('二、五金') < mixedBe.indexOf('二、五金/2、螺母'));
  assert.ok(mixedBe.indexOf('二、五金/2、螺母') < mixedBe.indexOf('二、五金/10、螺丝'));
  assert.ok(mixedBe.indexOf('10、轴承') < mixedBe.indexOf('13、电线'));
  assert.ok(mixedBe.indexOf('13、电缆') < mixedBe.indexOf('33、其他'));
  assert.ok(mixedBe.indexOf('9、螺栓类') < mixedBe.indexOf('10、轴承'));
  assert.ok(mixedBe.indexOf('三十三、杂项') < mixedBe.indexOf('一次性手套'), 'numbered before unnumbered lookalikes');

  // Non-numeral lookalikes must NOT extract prefix group
  assert.equal(srv.extractExplicitCatPrefixGroup('一次性手套'), null);
  assert.equal(srv.extractExplicitCatPrefixGroup('三角阀'), null);
  assert.equal(srv.extractExplicitCatPrefixGroup('十字螺丝刀'), null);
  assert.equal(srv.extractExplicitCatPrefixGroup('100W灯泡'), null);
  assert.equal(srv.extractExplicitCatPrefixGroup('2026新品'), null);
  assert.equal(srv.extractExplicitCatPrefixGroup('13-电线')?.key, '13');
  assert.equal(srv.extractExplicitCatPrefixGroup('132902-弯头')?.key, '13');
  assert.equal(srv.extractExplicitCatPrefixGroup('十三、桥架')?.key, '13');
  assert.equal(srv.extractExplicitCatPrefixGroup('（20）包装')?.key, '20');
  assert.equal(srv.extractExplicitCatPrefixGroup('二十、托盘')?.key, '20');

  // Ensure sortCatPaths preserves order stability for unnumbered categories and never mutates original array
  const orig = ['二、B', '十、C', '一、A', '三、D'];
  const origSnap = [...orig];
  const sorted = fe.sortCatPaths(orig);
  assert.deepEqual(orig, origSnap);
  assert.deepEqual(Array.from(sorted), ['一、A', '二、B', '三、D', '十、C']);
});

test('Generic design guard: no customer hardcoding inside new import catmatch & natural sort code', () => {
  const srvSlice = SERVER_SRC.slice(SERVER_SRC.indexOf('function parseChineseCatNum('), SERVER_SRC.indexOf('function resolvePrefixMajorCat('));
  assert.doesNotMatch(srvSlice, /瑞星|mod_inventory_lite|13大类/);
  const feSlice = HTML_SRC.slice(HTML_SRC.indexOf('function parseChineseCatNum('), HTML_SRC.indexOf('function sortCatPaths('));
  assert.doesNotMatch(feSlice, /瑞星|mod_inventory_lite|13大类/);
  const impSlice = HTML_SRC.slice(HTML_SRC.indexOf('async function importPreview('), HTML_SRC.indexOf('/* ---------- 批量导入入库单'));
  assert.doesNotMatch(impSlice, /瑞星|mod_inventory_lite|13大类/);
});

test('Synthetic 45-row / 26-group import: duplicate prefixes, mixed 1-33, same-name leaves, multi-warehouse, batch map/create, undo, rollback & legacy mode', async t => {
  const { req, adminToken } = await startServer(t);

  // Create second warehouse
  const wh1Res = (await req('GET', '/api/data', undefined, adminToken)).data;
  const wh1List = wh1Res.data?.warehouses || wh1Res.warehouses || [];
  const wh1 = wh1List.find(w => !w.archived && !w.systemTransit);
  const wh2 = (await req('POST', '/api/warehouses', { name: '二号仓', code: 'WH02' }, adminToken)).data;
  assert.ok(wh1 && wh2 && wh2.id);

  // Seed mixed Chinese/Arabic 1-33 categories + same-name leaf under 2 parents
  const existingTree = [
    '十、轴承及密封件',
    '二、有色金属',
    '二、有色金属/铜材',
    '一、黑色金属',
    '一、黑色金属/标准件/螺栓',
    '八、五金交电',
    '八、五金交电/紧固/螺栓',
    '13、电线电缆',
    '十三、电线电缆',
    '二十、包装材料',
    '25、泵风机压缩机',
    '三十三、其他物资',
    '3、建筑材料',
    '11、阀门管件',
    '2、测试类别',
    '10、仪表控制',
  ];
  assert.equal((await req('PUT', '/api/categories', { list: existingTree }, adminToken)).status, 200);

  // Seed 1 existing product with barcode & category
  const oldProd = (await req('POST', '/api/products', {
    sku: 'EX-OLD-1',
    name: '现有铜棒',
    unit: '根',
    category: '二、有色金属/铜材',
    barcode: 'BC-EXIST-1',
    cost: 12,
    stock: 5,
  }, adminToken)).data;
  assert.ok(oldProd && oldProd.id);

  // Build 26 distinct raw category groups totaling 43 non-empty rows + 2 empty rows = 45 rows!
  const groupDefs = [
    // Prefix 13 (4 groups, 8 rows)
    ['13-电线', 2],
    ['13-电缆', 2],
    ['132902-弯头', 2],
    ['十三、桥架', 2],
    // Prefix 20 (3 groups, 6 rows)
    ['20-纸箱', 2],
    ['20-胶带', 2],
    ['二十、托盘', 2],
    // Prefix 25 (3 groups, 5 rows)
    ['25-离心泵', 2],
    ['25-风机', 2],
    ['二十五、空压机', 1],
    // Same-name leaf ambiguity (1 group, 2 rows)
    ['螺栓', 2],
    // Mixed 1-33 unmatched (15 groups, 22 rows)
    ['一、钢板', 2],
    ['3、型材', 2],
    ['四、木材', 2],
    ['5、化工', 2],
    ['六、燃料', 2],
    ['7、橡胶', 2],
    ['九、垫片', 2],
    ['十、轴承座', 1],
    ['11、球阀', 1],
    ['十二、接触器', 1],
    ['十四、压力表', 1],
    ['21、齿轮箱', 1],
    ['二十六、焊条', 1],
    ['30、滤芯', 1],
    ['三十三、杂项', 1],
  ];
  assert.equal(groupDefs.length, 26, 'exact 26 distinct raw category groups');

  const rows = [];
  let rowNo = 2;
  let seq = 1;
  for (const [rawCat, cnt] of groupDefs) {
    for (let k = 0; k < cnt; k++) {
      rows.push({
        _row: rowNo++,
        sku: `IMP-${String(seq).padStart(3, '0')}`,
        name: `合成商品-${seq}`,
        unit: '个',
        category: rawCat,
        stock: 2,
        cost: 10,
        wh: seq % 2 === 0 ? '二号仓' : '',
      });
      seq++;
    }
  }
  // Add 2 empty-category rows: 1 new product (unclassified) + 1 existing update (preserve original)
  rows.push({ _row: rowNo++, sku: 'IMP-EMPTY-NEW', name: '空分类新品', unit: '个', category: '', stock: 1, cost: 5 });
  rows.push({ _row: rowNo++, sku: 'EX-OLD-1', name: '现有铜棒(更新)', unit: '根', category: '' });
  assert.equal(rows.length, 45, 'exact 45 import rows');

  // 1) Initial preview: all 26 groups blocking, zero auto-guessing across numeric prefixes, natural sort order
  const pv0 = await req('POST', '/api/products/import/preview', {
    rows, update: true, wh: wh1.id, strictCategoryMatch: true,
  }, adminToken);
  assert.equal(pv0.status, 200);
  assert.equal(pv0.data.canConfirm, false);
  assert.equal(pv0.data.categoryGroups.length, 26);
  assert.equal(pv0.data.blockingGroups.length, 26);
  assert.equal(pv0.data.summary.catNeedAction, 26);

  // Check existingCategories natural sort order
  const ec = pv0.data.existingCategories;
  assert.ok(ec.indexOf('一、黑色金属') < ec.indexOf('二、有色金属'));
  assert.ok(ec.indexOf('二、有色金属') < ec.indexOf('3、建筑材料'));
  assert.ok(ec.indexOf('3、建筑材料') < ec.indexOf('十、轴承及密封件'));
  assert.ok(ec.indexOf('十、轴承及密封件') < ec.indexOf('11、阀门管件'));
  assert.ok(ec.indexOf('11、阀门管件') < ec.indexOf('13、电线电缆'));
  assert.ok(ec.indexOf('13、电线电缆') < ec.indexOf('二十、包装材料'));
  assert.ok(ec.indexOf('二十、包装材料') < ec.indexOf('25、泵风机压缩机'));
  assert.ok(ec.indexOf('25、泵风机压缩机') < ec.indexOf('三十三、其他物资'));

  // Check explicit prefixGroups metadata
  const pfx13 = pv0.data.prefixGroups.find(p => p.key === '13');
  const pfx20 = pv0.data.prefixGroups.find(p => p.key === '20');
  const pfx25 = pv0.data.prefixGroups.find(p => p.key === '25');
  assert.ok(pfx13 && pfx13.groupCount === 4 && pfx13.rowCount === 8);
  assert.ok(pfx20 && pfx20.groupCount === 3 && pfx20.rowCount === 6);
  assert.ok(pfx25 && pfx25.groupCount === 3 && pfx25.rowCount === 5);

  // Check 132902-弯头 never guesses 13、电线电缆
  const grp132902 = pv0.data.categoryGroups.find(g => g.rawCategory === '132902-弯头');
  assert.equal(grp132902.blocking, true);
  assert.equal(grp132902.matchedCategory, '');
  assert.deepEqual(grp132902.rowNos.length, 2);

  // Check same-name leaf group 螺栓 lists both parents
  const grpBolt = pv0.data.categoryGroups.find(g => g.rawCategory === '螺栓');
  assert.equal(grpBolt.status, 'ambiguous');
  assert.deepEqual(grpBolt.candidates, ['一、黑色金属/标准件/螺栓', '八、五金交电/紧固/螺栓']);

  // 2) Direct commit while blocking -> 400 with group summary & row numbers, DB completely untouched
  const blockedCommit = await req('POST', '/api/products/import', {
    rows, update: true, wh: wh1.id, strictCategoryMatch: true,
  }, adminToken);
  assert.equal(blockedCommit.status, 400);
  assert.match(blockedCommit.data.error, /待处理分类组（26 组）/);
  assert.match(blockedCommit.data.error, /132902-弯头/);
  const dataAfterBlockRaw = (await req('GET', '/api/data', undefined, adminToken)).data;
  const dataAfterBlock = dataAfterBlockRaw.data || dataAfterBlockRaw;
  assert.equal(dataAfterBlock.products.length, 1);

  // 3) Invalid/incomplete paths rejected cleanly
  const badPathPv = await req('POST', '/api/products/import/preview', {
    rows: [
      { _row: 2, sku: 'BAD-4', name: '四级', unit: '个', category: 'A/B/C/D' },
      { _row: 3, sku: 'BAD-EMPTY', name: '空段', unit: '个', category: 'A//B' },
    ],
    strictCategoryMatch: true,
    categoryResolutions: {
      'A/B/C/D': { action: 'create', target: 'A/B/C/D', strictNew: true },
      'A//B': { action: 'create', target: 'A//B', strictNew: true },
    },
  }, adminToken);
  assert.equal(badPathPv.data.canConfirm, false);
  assert.match(badPathPv.data.rows[0].errors.join(''), /三级/);
  assert.match(badPathPv.data.rows[1].errors.join(''), /不能为空/);

  // 4) Validation checks on strictNew batch create:
  //    (a) existing duplicate blocked
  //    (b) intra-batch duplicate target blocked
  //    (c) >3 level depth limit blocked
  //    (d) same-name leaf under different parent blocked until confirmSameLeaf: true
  const edgeCreatePv = await req('POST', '/api/products/import/preview', {
    rows: [
      { _row: 2, sku: 'EC-1', name: '重复已有', unit: '个', category: '2、测试类别' },
      { _row: 3, sku: 'EC-2', name: '批内A', unit: '个', category: '甲组' },
      { _row: 4, sku: 'EC-3', name: '批内B', unit: '个', category: '乙组' },
      { _row: 5, sku: 'EC-4', name: '超深', unit: '个', category: '深叶' },
      { _row: 6, sku: 'EC-5', name: '同名叶', unit: '个', category: '螺栓' },
    ],
    strictCategoryMatch: true,
    categoryResolutions: {
      '2、测试类别': { action: 'create', target: '2、测试类别', strictNew: true },
      '甲组': { action: 'create', target: '二十、包装材料/同路径', parent: '二十、包装材料', strictNew: true },
      '乙组': { action: 'create', target: '二十、包装材料/同路径', parent: '二十、包装材料', strictNew: true },
      '深叶': { action: 'create', target: '一、黑色金属/标准件/螺栓/深叶', parent: '一、黑色金属/标准件/螺栓', strictNew: true },
      '螺栓': { action: 'create', target: '十三、电线电缆/螺栓', parent: '十三、电线电缆', strictNew: true },
    },
  }, adminToken);
  assert.equal(edgeCreatePv.data.canConfirm, false);
  const byEdgeSku = new Map(edgeCreatePv.data.rows.map(r => [r.sku, r]));
  assert.match(byEdgeSku.get('EC-1').catReason, /已存在/);
  assert.match(byEdgeSku.get('EC-2').catReason, /指向同一新建路径/);
  assert.match(byEdgeSku.get('EC-3').catReason, /指向同一新建路径/);
  assert.match(byEdgeSku.get('EC-4').catReason, /三级/);
  assert.match(byEdgeSku.get('EC-5').catReason, /同名末级/);
  assert.equal(byEdgeSku.get('EC-5').catStatus, 'ambiguous');

  // Re-try EC-5 with explicit confirmSameLeaf: true -> passes!
  const leafOkPv = await req('POST', '/api/products/import/preview', {
    rows: [{ _row: 6, sku: 'EC-5', name: '同名叶', unit: '个', category: '螺栓' }],
    strictCategoryMatch: true,
    categoryResolutions: {
      '螺栓': { action: 'create', target: '十三、电线电缆/螺栓', parent: '十三、电线电缆', strictNew: true, confirmSameLeaf: true },
    },
  }, adminToken);
  assert.equal(leafOkPv.data.canConfirm, true);
  assert.equal(leafOkPv.data.rows[0].matchedCategory, '十三、电线电缆/螺栓');

  // 5) Build full resolutions for all 26 groups:
  //    - prefix 13 (4 groups) -> batch map to '13、电线电缆'
  //    - prefix 20 (3 groups) -> batch create under '二十、包装材料' (strictNew: true)
  //    - prefix 25 (3 groups) -> batch create under '25、泵风机压缩机' (strictNew: true)
  //    - '螺栓' -> create under '十三、电线电缆' with confirmSameLeaf: true
  //    - remaining 15 unmatched groups -> batch create at root (strictNew: true)
  const resolutions = {};
  for (const r of pfx13.rawCategories) resolutions[r] = { action: 'map', target: '13、电线电缆' };
  for (const r of pfx20.rawCategories) resolutions[r] = { action: 'create', target: `二十、包装材料/${r}`, parent: '二十、包装材料', strictNew: true };
  for (const r of pfx25.rawCategories) resolutions[r] = { action: 'create', target: `25、泵风机压缩机/${r}`, parent: '25、泵风机压缩机', strictNew: true };
  resolutions['螺栓'] = { action: 'create', target: '十三、电线电缆/螺栓', parent: '十三、电线电缆', strictNew: true, confirmSameLeaf: true };
  const assigned = new Set(Object.keys(resolutions));
  for (const [rawCat] of groupDefs) {
    if (!assigned.has(rawCat)) {
      resolutions[rawCat] = { action: 'create', target: rawCat, strictNew: true };
    }
  }

  // Test undo / modify before commit: remove 1 resolution -> canConfirm flips back to false
  const undoCopy = { ...resolutions };
  delete undoCopy['13-电线'];
  const pvUndo = await req('POST', '/api/products/import/preview', {
    rows, update: true, wh: wh1.id, strictCategoryMatch: true, categoryResolutions: undoCopy,
  }, adminToken);
  assert.equal(pvUndo.data.canConfirm, false);
  assert.equal(pvUndo.data.blockingGroups.length, 1);
  assert.equal(pvUndo.data.blockingGroups[0].rawCategory, '13-电线');

  // Re-apply all 26 resolutions -> single preview passes 100%
  const pvReady = await req('POST', '/api/products/import/preview', {
    rows, update: true, wh: wh1.id, strictCategoryMatch: true, categoryResolutions: resolutions,
  }, adminToken);
  assert.equal(pvReady.data.canConfirm, true, JSON.stringify(pvReady.data.blockingGroups));
  assert.equal(pvReady.data.summary.catNeedAction, 0);
  assert.equal(pvReady.data.summary.created, 44);
  assert.equal(pvReady.data.summary.updated, 1);

  // 6) Final explicit commit -> 200, exact persistence across both warehouses
  const committed = await req('POST', '/api/products/import', {
    rows, update: true, wh: wh1.id, strictCategoryMatch: true, categoryResolutions: resolutions,
  }, adminToken);
  assert.equal(committed.status, 200, committed.text);
  assert.equal(committed.data.created, 44);
  assert.equal(committed.data.updated, 1);
  assert.equal(committed.data.createdCategories, 22, '3+3+1+15 = 22 new categories created');

  const afterRaw = (await req('GET', '/api/data', undefined, adminToken)).data;
  const after = afterRaw.data || afterRaw;
  const pBySku = new Map(after.products.map(p => [p.sku, p]));
  assert.equal(after.products.length, 45);
  assert.equal(pBySku.get('IMP-001').category, '13、电线电缆');
  assert.equal(pBySku.get('IMP-001').wh[wh1.id], 2);
  assert.equal(pBySku.get('IMP-002').wh[wh2.id], 2);
  assert.equal(pBySku.get('IMP-009').category, '二十、包装材料/20-纸箱');
  assert.equal(pBySku.get('IMP-015').category, '25、泵风机压缩机/25-离心泵');
  assert.equal(pBySku.get('IMP-020').category, '十三、电线电缆/螺栓');
  assert.equal(pBySku.get('IMP-EMPTY-NEW').category, '');
  assert.equal(pBySku.get('EX-OLD-1').category, '二、有色金属/铜材', 'empty category on update preserves original');
  assert.equal(pBySku.get('EX-OLD-1').name, '现有铜棒(更新)');

  // 7) Duplicate barcode guard + atomic rollback remains intact
  const dupBc = await req('POST', '/api/products/import', {
    rows: [
      { _row: 2, sku: 'NEW-OK-99', name: '合法新货', unit: '个', category: '13、电线电缆' },
      { _row: 3, sku: 'NEW-DUP-BC', name: '重复条码', unit: '个', barcode: 'BC-EXIST-1', category: '13、电线电缆' },
    ],
    strictCategoryMatch: true,
  }, adminToken);
  assert.equal(dupBc.status, 400);
  const afterDupRaw = (await req('GET', '/api/data', undefined, adminToken)).data;
  const afterDup = afterDupRaw.data || afterDupRaw;
  assert.equal(afterDup.products.length, 45, 'duplicate barcode must roll back entire batch');

  // 8) Legacy plain template (strictCategoryMatch omitted/false) backward compatibility
  const legacyPv = await req('POST', '/api/products/import/preview', {
    rows: [{ _row: 2, sku: 'LEG-001', name: '旧模板商品', unit: '个', category: '旧自由分类' }],
  }, adminToken);
  assert.equal(legacyPv.status, 200);
  assert.equal(legacyPv.data.canConfirm, true);
  assert.equal(legacyPv.data.rows[0].matchedCategory, '旧自由分类');
});

test('10:22 template: blank fillable Sheet 1 (商品) + separate Sheet 2 (填写说明与示例) with blank buyUnit/saleUnit', async () => {
  const { default: XLSX } = await import(path.join(ROOT, 'src', 'vendor', 'xlsx.full.min.js')).catch(() => ({ default: null }));
  const xlsxMod = XLSX || (await import('node:module')).createRequire(import.meta.url)(path.join(ROOT, 'node_modules', 'xlsx'));
  const snippet = HTML_SRC.slice(HTML_SRC.indexOf('const IMPORT_COLS ='), HTML_SRC.indexOf('function importOpen()'));
  const ctx = {
    XLSX: xlsxMod, window: { XLSX: xlsxMod }, customDefs: () => [],
    loadXLSX: async () => xlsxMod, NATIVE: false, saveFile: () => {}, exportCSV: () => {}, toast: () => {},
  };
  vm.createContext(ctx);
  vm.runInContext(snippet + '\nthis.IMPORT_COLS = IMPORT_COLS;', ctx);

  const wb = ctx.buildProductTemplateWorkbook(xlsxMod);
  assert.deepEqual(wb.SheetNames, ['商品', '填写说明与示例']);

  // Sheet 1 is truly blank fillable (header row only, zero pre-filled sample rows)
  const s1Rows = xlsxMod.utils.sheet_to_json(wb.Sheets['商品'], { header: 1, defval: '' });
  assert.equal(s1Rows.length, 1, 'Sheet 1 must contain only the header row');
  assert.ok(s1Rows[0].includes('商品编码') && s1Rows[0].includes('默认采购单位') && s1Rows[0].includes('默认销售单位'));

  // Sheet 2 contains instructions & 2 reference examples with blank buyUnit/saleUnit
  const s2Rows = xlsxMod.utils.sheet_to_json(wb.Sheets['填写说明与示例'], { header: 1, defval: '' });
  const guideText = s2Rows.flat().join('\n');
  assert.match(guideText, /真正空白可填表/);
  assert.match(guideText, /默认采购单位.*留空/);
  assert.match(guideText, /更新已有商品留空/);
  const { head, demo } = ctx.buildProductTemplateData();
  const buyIdx = head.indexOf('默认采购单位');
  const saleIdx = head.indexOf('默认销售单位');
  assert.ok(buyIdx >= 0 && saleIdx >= 0);
  assert.equal(demo.length, 2);
  assert.equal(demo[0][buyIdx], '');
  assert.equal(demo[0][saleIdx], '');
  assert.equal(demo[1][buyIdx], '');
  assert.equal(demo[1][saleIdx], '');
});

test('10:22 synthetic 10-row unit & warehouse error accuracy: no false warehouse error, multi-unit, existing preserve, usage guard, preview/commit parity', async t => {
  const { req, adminToken } = await startServer(t);
  const initDataRaw = (await req('GET', '/api/data', undefined, adminToken)).data;
  const wh1 = (initDataRaw.data?.warehouses || initDataRaw.warehouses).find(w => !w.archived && !w.systemTransit);
  const wh2 = (await req('POST', '/api/warehouses', { name: '二号仓', code: 'WH02' }, adminToken)).data;
  assert.ok(wh1 && wh2?.id);

  // Existing product with valid auxiliary unit + default units
  const oldUnitProd = (await req('POST', '/api/products', {
    sku: 'OLD-UNIT-1', name: '旧商品保留默认单位', unit: '个',
    units: [{ name: '箱', rate: 12 }], buyUnit: '箱', saleUnit: '个', cost: 5, stock: 10,
  }, adminToken)).data;
  assert.ok(oldUnitProd?.id);

  // Existing product with real usage history (stock doc) so base unit cannot be changed
  const usedProd = (await req('POST', '/api/products', {
    sku: 'USED-UNIT-1', name: '已使用商品', unit: '个',
    units: [{ name: '盒', rate: 6 }], buyUnit: '个', saleUnit: '个', cost: 8, stock: 0,
  }, adminToken)).data;
  const inDoc = await req('POST', '/api/stockdocs', {
    dir: 'in', type: '其他入库', date: '2026-12-29', wh: wh1.id,
    items: [{ productId: usedProd.id, qty: 5, unit: '个', price: 8 }],
  }, adminToken);
  assert.equal(inDoc.status, 200, inDoc.text);

  // 10 synthetic rows matching the exact 10:22 report scenarios
  const rows10 = [
    // Rows 1-2: new products with valid warehouse + leftover sample default units ('瓶', '个')
    { _row: 2, sku: 'U-NEW-1', name: '新钢材件', unit: '件', buyUnit: '瓶', saleUnit: '瓶', wh: wh1.name, stock: 5, cost: 10 },
    { _row: 3, sku: 'U-NEW-2', name: '新钢材吨', unit: '吨', buyUnit: '个', saleUnit: '个', wh: '二号仓', stock: 2, cost: 5000 },
    // Rows 3-4: blank default units (OK -> base unit) & valid multi-unit auxiliary rate (OK)
    { _row: 4, sku: 'U-OK-3', name: '留空默认单位新货', unit: '台', buyUnit: '', saleUnit: '', wh: wh1.name, stock: 1, cost: 100 },
    { _row: 5, sku: 'U-OK-4', name: '合法多单位新货', unit: '个', units: '箱=24/BC-BOX-1', buyUnit: '箱', saleUnit: '个', wh: '二号仓', stock: 24, cost: 2 },
    // Row 5: real warehouse error
    { _row: 6, sku: 'U-WHERR-5', name: '真实仓库错误行', unit: '个', wh: '不存在的仓库', stock: 1, cost: 5 },
    // Row 6: existing product updated with blank buyUnit/saleUnit -> preserves existing '箱'/'个'
    { _row: 7, sku: 'OLD-UNIT-1', name: '旧商品保留默认单位(改名)', unit: '个', buyUnit: '', saleUnit: '' },
    // Row 7: existing product with usage history attempting to change base unit -> rejected with whStatus='pending'
    { _row: 8, sku: 'USED-UNIT-1', name: '已使用商品', unit: '箱', buyUnit: '个', saleUnit: '个', wh: wh1.name },
    // Rows 8-10: legacy plain rows (no buyUnit/saleUnit/wh)
    { _row: 9, sku: 'U-LEG-8', name: '旧模板行8', unit: '件', stock: 3, cost: 15 },
    { _row: 10, sku: 'U-LEG-9', name: '旧模板行9', unit: '套', stock: 4, cost: 20 },
    { _row: 11, sku: 'U-LEG-10', name: '旧模板行10', unit: '米', stock: 10, cost: 6 },
  ];

  // Initial preview
  const pv = await req('POST', '/api/products/import/preview', { rows: rows10, update: true, wh: wh1.id }, adminToken);
  assert.equal(pv.status, 200);
  assert.equal(pv.data.canConfirm, false);
  const bySku = new Map(pv.data.rows.map(r => [r.sku, r]));

  // Rows 1-2: BOTH buyUnit & saleUnit errors reported clearly; warehouse MUST be 'pending', NEVER falsely 'error'
  for (const [sku, baseU, badU] of [['U-NEW-1', '件', '瓶'], ['U-NEW-2', '吨', '个']]) {
    const r = bySku.get(sku);
    assert.equal(r.status, '错误');
    assert.equal(r.whStatus, 'pending', `${sku} valid warehouse must be pending, NOT error`);
    assert.equal(r.whError, '');
    assert.equal(r.whName, '');
    assert.equal(r.baseUnit, baseU);
    assert.deepEqual(r.allowedUnits, [baseU]);
    assert.equal(r.unitErrors.length, 2, `${sku} must report both buyUnit and saleUnit errors`);
    assert.match(r.errors.join('；'), new RegExp(`默认采购单位「${badU}」不在该商品的单位设置中`));
    assert.match(r.errors.join('；'), new RegExp(`默认销售单位「${badU}」不在该商品的单位设置中`));
    assert.match(r.errors.join('；'), /请改为基本单位/);
  }

  // Row 5: REAL warehouse error must be whStatus='error'
  const rWhErr = bySku.get('U-WHERR-5');
  assert.equal(rWhErr.status, '错误');
  assert.equal(rWhErr.whStatus, 'error');
  assert.match(rWhErr.whError, /不存在的仓库/);

  // Row 7: used base unit change rejected with whStatus='pending'
  const rUsedErr = bySku.get('USED-UNIT-1');
  assert.equal(rUsedErr.status, '错误');
  assert.equal(rUsedErr.whStatus, 'pending');
  assert.match(rUsedErr.errors.join(''), /基本单位已经使用过/);

  // Valid rows show whStatus='ok' and real warehouse names
  assert.equal(bySku.get('U-OK-3').whStatus, 'ok');
  assert.equal(bySku.get('U-OK-4').whStatus, 'ok');
  assert.equal(bySku.get('U-OK-4').whName, '二号仓');

  // Direct commit must return 400 with zero DB changes
  const blocked = await req('POST', '/api/products/import', { rows: rows10, update: true, wh: wh1.id }, adminToken);
  assert.equal(blocked.status, 400);
  const midRaw = (await req('GET', '/api/data', undefined, adminToken)).data;
  assert.equal((midRaw.data?.products || midRaw.products).length, 2);

  // User fixes rows 1-2 default units to base units, row 5 warehouse to wh1, row 7 base unit back to '个' with valid buyUnit='盒'
  const fixedRows = rows10.map(r => {
    if (r.sku === 'U-NEW-1') return { ...r, buyUnit: '件', saleUnit: '件' };
    if (r.sku === 'U-NEW-2') return { ...r, buyUnit: '', saleUnit: '' };
    if (r.sku === 'U-WHERR-5') return { ...r, wh: wh1.name };
    if (r.sku === 'USED-UNIT-1') return { ...r, unit: '个', buyUnit: '盒', saleUnit: '个' };
    return { ...r };
  });
  const pvOk = await req('POST', '/api/products/import/preview', { rows: fixedRows, update: true, wh: wh1.id }, adminToken);
  assert.equal(pvOk.data.canConfirm, true, JSON.stringify(pvOk.data.rows.filter(r => r.errors.length)));
  assert.equal(pvOk.data.summary.created, 8);
  assert.equal(pvOk.data.summary.updated, 2);

  const cm = await req('POST', '/api/products/import', { rows: fixedRows, update: true, wh: wh1.id }, adminToken);
  assert.equal(cm.status, 200, cm.text);
  assert.equal(cm.data.created, 8);
  assert.equal(cm.data.updated, 2);

  const finalRaw = (await req('GET', '/api/data', undefined, adminToken)).data;
  const pMap = new Map((finalRaw.data?.products || finalRaw.products).map(p => [p.sku, p]));
  assert.equal(pMap.get('U-NEW-1').buyUnit, '件');
  assert.equal(pMap.get('U-NEW-1').saleUnit, '件');
  assert.equal(pMap.get('U-NEW-1').wh[wh1.id], 5);
  assert.equal(pMap.get('U-NEW-2').wh[wh2.id], 2);
  assert.equal(pMap.get('U-OK-4').buyUnit, '箱');
  assert.equal(pMap.get('U-OK-4').saleUnit, '个');
  assert.equal(pMap.get('OLD-UNIT-1').buyUnit, '箱', 'blank buyUnit on update preserves original');
  assert.equal(pMap.get('OLD-UNIT-1').saleUnit, '个', 'blank saleUnit on update preserves original');
  assert.equal(pMap.get('USED-UNIT-1').unit, '个');
  assert.equal(pMap.get('USED-UNIT-1').buyUnit, '盒');
});

test('Dot 10:39 P1 VM: changing resolution synchronously disables #imGo, discards late responses, blocks failed previews, and commits ONLY verified snapshot', async () => {
  const m = HTML_SRC.match(/async function importPreview\([\s\S]*?\n\}/);
  assert.ok(m, 'importPreview found');
  const els = new Map();
  const makeEl = id => {
    const el = { id, value: '', checked: false, disabled: false, title: '', textContent: '', innerHTML: '', style: {}, onclick: null, onchange: null, oninput: null, addEventListener() {} };
    els.set(id, el);
    return el;
  };
  const sel0 = makeEl('sel0');
  const statusBar = makeEl('#imPreviewStatus');
  const goBtn = makeEl('#imGo');
  let modalHtml = '';
  const commitBodies = [];
  const deferredPreviews = [];
  const makeSrvResp = target => ({
    defaultWhError: '',
    defaultWhName: '主仓',
    canConfirm: true,
    rows: [{ rowNo: 2, sku: 'S1', name: '商品1', status: '新增', whId: 'w1', whName: '主仓', whStatus: 'ok', whError: '', rawCategory: 'A', matchedCategory: target, catStatus: 'resolved_map', catStatusLabel: '已人工指定', catBlocking: false, errors: [], notes: [] }],
    categoryGroups: [{ rawCategory: 'A', count: 1, rowNos: [2], rowNosCount: 1, rowNosTruncated: false, status: 'resolved_map', statusLabel: '已人工指定', matchedCategory: target, candidates: [], reason: '', blocking: false, resolution: { action: 'map', target } }],
    existingCategories: ['A', 'B', 'C', 'D'],
    summary: { total: 1, created: 1, updated: 0, skipped: 0, error: 0 },
  });
  const sandbox = {
    api: (method, url, body) => {
      if (url === '/api/products/import/preview') {
        const tgt = body.categoryResolutions?.A?.target || 'A';
        return new Promise((resolve, reject) => deferredPreviews.push({ tgt, resolve, reject }));
      }
      if (url === '/api/products/import') {
        commitBodies.push(JSON.parse(JSON.stringify(body)));
        return Promise.resolve({ created: 1, updated: 0, skipped: 0 });
      }
      throw new Error('Unexpected API ' + url);
    },
    canCost: () => true,
    canSalePrice: () => true,
    modalHead: s => s,
    esc: s => String(s ?? ''),
    badge: s => `[${s}]`,
    openModal: h => { modalHtml = h; goBtn.disabled = /id="imGo"[^>]*disabled/.test(h); },
    closeModal: () => {},
    reload: async () => {},
    render: () => {},
    toast: () => {},
    extractExplicitCatPrefixGroup: () => null,
    compareCatPathNatural: (a, b) => String(a).localeCompare(String(b), 'zh-CN'),
    document: {
      querySelector: sel => sel === '.im-cat-sel[data-gi="0"]' ? sel0 : null,
      querySelectorAll: () => [],
    },
    $: id => {
      if (id === '#imGo') return goBtn;
      if (id === '#imPreviewStatus') return statusBar;
      return els.get(id) || makeEl(id);
    },
  };
  vm.createContext(sandbox);
  vm.runInContext(m[0], sandbox);

  // 1) Initial preview A -> A completes and enables #imGo
  const initP = sandbox.importPreview([{ _row: 2, sku: 'S1', name: '商品1', category: 'A' }], true, 't.xlsx', false, '');
  assert.equal(deferredPreviews.length, 1);
  deferredPreviews[0].resolve(makeSrvResp('A'));
  await initP;
  assert.equal(goBtn.disabled, false, 'initial verified preview enables #imGo');

  // 2) User changes A -> B; preview is IN-FLIGHT -> #imGo MUST be disabled synchronously!
  sel0.value = 'map:B';
  sel0.onchange();
  assert.equal(deferredPreviews.length, 2);
  assert.equal(deferredPreviews[1].tgt, 'B');
  assert.equal(goBtn.disabled, true, 'changing resolution MUST disable #imGo synchronously before preview returns');
  assert.equal(statusBar.style.display, 'block');
  // Attempting to invoke stale #imGo onclick while preview is in-flight MUST send 0 commits!
  await goBtn.onclick();
  assert.equal(commitBodies.length, 0, 'in-flight preview MUST block commit');

  // 3) User rapidly changes A -> C; C resolves BEFORE late B!
  sel0.value = 'map:C';
  sel0.onchange();
  assert.equal(deferredPreviews.length, 3);
  assert.equal(deferredPreviews[2].tgt, 'C');
  deferredPreviews[2].resolve(makeSrvResp('C'));
  await new Promise(r => setImmediate(r));
  assert.equal(goBtn.disabled, false, 'latest completed preview C enables #imGo');

  // Late response for B arrives AFTER C -> MUST be discarded!
  deferredPreviews[1].resolve(makeSrvResp('B'));
  await new Promise(r => setImmediate(r));
  assert.equal(goBtn.disabled, false);

  // 4) User changes A -> D and preview FAILS -> #imGo stays disabled & #imPreviewErr shown
  sel0.value = 'map:D';
  sel0.onchange();
  assert.equal(goBtn.disabled, true);
  deferredPreviews[3].reject(new Error('模拟网络超时'));
  await new Promise(r => setImmediate(r));
  assert.equal(goBtn.disabled, true, 'failed preview MUST keep #imGo disabled');
  assert.match(modalHtml, /imPreviewErr/);
  await goBtn.onclick();
  assert.equal(commitBodies.length, 0, 'failed preview MUST NOT allow commit');

  // 5) Retry D succeeds -> #imGo enabled -> commits exact D snapshot!
  const retryBtn = els.get('#imRetryPreviewErrBtn');
  assert.ok(retryBtn && typeof retryBtn.onclick === 'function');
  retryBtn.onclick();
  assert.equal(goBtn.disabled, true);
  deferredPreviews[4].resolve(makeSrvResp('D'));
  await new Promise(r => setImmediate(r));
  assert.equal(goBtn.disabled, false);
  await goBtn.onclick();
  assert.equal(commitBodies.length, 1);
  assert.equal(commitBodies[0].categoryResolutions.A.target, 'D', 'commit submits ONLY the exact verified snapshot');
});

test('Dot 10:39 P2 HTTP/SQLite: 500 & 501-row single category group preserve ALL rowNos without truncation and isolate other groups', async t => {
  const { req, adminToken } = await startServer(t);
  await req('PUT', '/api/categories', { list: ['13、电线电缆', '20、包装材料'] }, adminToken);

  for (const N of [500, 501]) {
    const rows = Array.from({ length: N }, (_, i) => ({
      _row: i + 2,
      sku: `BIG-${N}-${String(i + 1).padStart(4, '0')}`,
      name: `大批量商品${i + 1}`,
      unit: '个',
      category: '13-大批量弯头',
      stock: 1,
      cost: 10,
    }));
    // Add 3 rows in a separate category group to verify strict group isolation
    for (let j = 0; j < 3; j++) {
      rows.push({
        _row: N + 2 + j,
        sku: `OTH-${N}-${j + 1}`,
        name: `其他组${j + 1}`,
        unit: '个',
        category: '20-其他组',
        stock: 1,
        cost: 5,
      });
    }
    const pv = await req('POST', '/api/products/import/preview', {
      rows, strictCategoryMatch: true,
    }, adminToken);
    assert.equal(pv.status, 200);
    const gBig = pv.data.categoryGroups.find(g => g.rawCategory === '13-大批量弯头');
    const gOth = pv.data.categoryGroups.find(g => g.rawCategory === '20-其他组');
    assert.ok(gBig && gOth);
    assert.equal(gBig.count, N);
    assert.equal(gBig.rowNos.length, N, `${N}-row group must return ALL ${N} rowNos (no 500 cap!)`);
    assert.equal(gBig.rowNosCount, N);
    assert.equal(gBig.rowNosTruncated, false);
    assert.equal(gBig.rowNos[N - 1], N + 1, `exact last row number (${N + 1}) must be present`);
    assert.equal(gOth.count, 3);
    assert.equal(gOth.rowNos.length, 3);
    assert.deepEqual(gOth.rowNos, [N + 2, N + 3, N + 4]);

    if (N === 501) {
      const resolutions = {
        '13-大批量弯头': { action: 'map', target: '13、电线电缆' },
        '20-其他组': { action: 'map', target: '20、包装材料' },
      };
      const cm = await req('POST', '/api/products/import', {
        rows, strictCategoryMatch: true, categoryResolutions: resolutions,
      }, adminToken);
      assert.equal(cm.status, 200, cm.text);
      assert.equal(cm.data.created, 504);
      const after = (await req('GET', '/api/data', undefined, adminToken)).data;
      const prods = after.data?.products || after.products;
      assert.ok(prods.find(p => p.sku === 'BIG-501-0501')?.category === '13、电线电缆', 'row 501 persisted accurately');
      assert.ok(prods.find(p => p.sku === 'OTH-501-3')?.category === '20、包装材料');
    }
  }
});
