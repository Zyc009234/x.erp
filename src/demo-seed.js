'use strict';

const crypto = require('node:crypto');

const DEMO_LEDGER_CODE = 'demo';
const DEMO_LEDGER_NAME = '示例账套';
const DEMO_COMPANY_DISPLAY = '示例账套（虚构演示企业）';
const DEMO_SEED_VERSION = 1;

const ALL_MODULE_KEYS = [
  'dashboard', 'inventory', 'products', 'sales', 'purchase', 'parties',
  'finance', 'reports', 'bom', 'production', 'projects', 'engineering',
  'repairs', 'hr', 'medical', 'shipping', 'agri',
];

const GL_DEFAULT_RULES = {
  cash: ['1001', '库存现金'],
  bank: ['1002', '银行存款'],
  receivable: ['1122', '应收账款'],
  prepay: ['1123', '预付账款'],
  advance: ['1221', '备用金'],
  inventory: ['1405', '库存商品'],
  accumDep: ['1602', '累计折旧'],
  inventoryVariance: ['1901', '待处理财产损溢'],
  payable: ['2202', '应付账款'],
  preReceipt: ['2203', '预收账款'],
  otherPayable: ['2241', '其他应付款'],
  inputTax: ['222101', '进项税额'],
  outputTax: ['222102', '销项税额'],
  equity: ['4001', '期初权益'],
  wip: ['5001', '生产成本'],
  revenue: ['6001', '销售收入'],
  cogs: ['6401', '销售成本'],
  expense: ['6602', '管理费用'],
};

const GL_SMALL_EXTRAS = [
  ['1101', '短期投资', ''],
  ['1601', '固定资产', ''],
  ['1701', '无形资产', ''],
  ['1702', '累计摊销', 'accumAmort'],
  ['5601', '销售费用', 'expense'],
  ['5603', '财务费用', 'expense'],
];

const round2 = n => Math.round((Number(n) || 0) * 100) / 100;
const round4 = n => Math.round((Number(n) || 0) * 10000) / 10000;

function parseDate(str) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(str || ''));
  if (!m) return new Date();
  return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
}

function fmtDate(d) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function shiftDate(baseStr, deltaDays) {
  const d = parseDate(baseStr);
  d.setDate(d.getDate() + deltaDays);
  return fmtDate(d);
}

function monthBounds(dateStr) {
  const d = parseDate(dateStr);
  const y = d.getFullYear();
  const m = d.getMonth();
  const start = fmtDate(new Date(y, m, 1));
  const end = fmtDate(new Date(y, m + 1, 0));
  return { start, end, ym: `${y}-${String(m + 1).padStart(2, '0')}` };
}

function canonicalize(val) {
  if (val === undefined || val === null) return null;
  if (typeof val !== 'object') return val;
  if (Array.isArray(val)) return val.map(canonicalize);
  const out = {};
  for (const k of Object.keys(val).sort()) {
    if (val[k] !== undefined) out[k] = canonicalize(val[k]);
  }
  return out;
}

function canonicalHash(val) {
  return crypto.createHash('sha256').update(JSON.stringify(canonicalize(val))).digest('hex');
}

function buildDemoPdfBuffer(quote=false) {
  const pages = quote?['Fictional supplier quote - DEMO-Q1','Sample part A - 10 units at USD 2.50 each']: [
    'x.erp Demo PDF (Fictional) - Page 1 of 2',
    'x.erp Demo PDF (Fictional) - Page 2 of 2',
  ];
  const objs = [
    '1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n',
    `2 0 obj << /Type /Pages /Count ${pages.length} /Kids [ ${pages.map((_, i) => `${3 + i * 2} 0 R`).join(' ')} ] >> endobj\n`,
  ];
  const fontId = 3 + pages.length * 2;
  pages.forEach((text, i) => {
    const pid = 3 + i * 2;
    const cid = pid + 1;
    const sub = i === 0
      ? 'This fictional sample attachment lets you test zoom, rotate, paging & print.'
      : 'No real customer, legal, or financial data is contained in this PDF.';
    const stream = `BT /F1 18 Tf 56 720 Td (${text}) Tj 0 -36 Td /F1 12 Tf (${sub}) Tj ET\n`;
    objs.push(`${pid} 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${fontId} 0 R >> >> /Contents ${cid} 0 R >> endobj\n`);
    objs.push(`${cid} 0 obj << /Length ${Buffer.byteLength(stream, 'latin1')} >> stream\n${stream}endstream endobj\n`);
  });
  objs.push(`${fontId} 0 obj << /Type /Font /Subtype /Type1 /BaseFont /Helvetica >> endobj\n`);
  const parts = [Buffer.from('%PDF-1.4\n', 'latin1')];
  const offsets = [0];
  let cursor = parts[0].length;
  for (const o of objs) {
    offsets.push(cursor);
    const b = Buffer.from(o, 'latin1');
    parts.push(b);
    cursor += b.length;
  }
  const xref = [`xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`];
  for (let i = 1; i < offsets.length; i++) {
    xref.push(`${String(offsets[i]).padStart(10, '0')} 00000 n \n`);
  }
  xref.push(`trailer << /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${cursor}\n%%EOF\n`);
  parts.push(Buffer.from(xref.join(''), 'latin1'));
  return Buffer.concat(parts);
}

function buildDemoManifest({ colsMap = {}, pmTablesMap = {}, costLayerIds = [], imageHashes = {} } = {}) {
  const cols = {};
  let seededCount = 0;
  for (const [col, rows] of Object.entries(colsMap)) {
    if (!Array.isArray(rows) || !rows.length) continue;
    const map = {};
    for (const r of rows) {
      if (!r || r.id == null) continue;
      map[String(r.id)] = canonicalHash(r);
      seededCount++;
    }
    if (Object.keys(map).length) cols[col] = map;
  }
  const pm = {};
  for (const [tbl, rows] of Object.entries(pmTablesMap)) {
    if (!Array.isArray(rows) || !rows.length) continue;
    const map = {};
    for (const r of rows) {
      if (!r || r.id == null) continue;
      map[String(r.id)] = canonicalHash(r);
      seededCount++;
    }
    if (Object.keys(map).length) pm[tbl] = map;
  }
  const images = imageHashes && typeof imageHashes === 'object' ? { ...imageHashes } : {};
  return {
    version: DEMO_SEED_VERSION,
    seededCount,
    cols,
    pm,
    images,
    costLayerIds: Array.isArray(costLayerIds) ? [...costLayerIds].map(String).sort() : [],
  };
}

const SYSTEM_DERIVED_BUCKETS = new Set(['glEvents', 'project_cost_events']);

function inspectDemoMixedData({
  manifest,
  currentColsMap = {},
  currentPmTablesMap = {},
  imageIds = [],
  imageHashes = null,
  ecommerceCount = 0,
} = {}) {
  if (!manifest || typeof manifest !== 'object' || !manifest.cols) {
    return {
      mixed: true,
      addedCount: 0,
      modifiedCount: 0,
      extraImagesCount: Array.isArray(imageIds) ? imageIds.length : 0,
      ecommerceCount: Number(ecommerceCount) || 0,
      totalMixed: 1,
      missingManifest: true,
      byCollection: [{ col: 'demoLedger', added: 0, modified: 1, sampleIds: ['missing-manifest'] }],
    };
  }
  let addedCount = 0;
  let modifiedCount = 0;
  const byCollection = [];

  const checkBucket = (label, expectedMap, rows) => {
    const exp = expectedMap && typeof expectedMap === 'object' ? expectedMap : {};
    let added = 0;
    let modified = 0;
    const sampleIds = [];
    for (const r of Array.isArray(rows) ? rows : []) {
      if (!r || r.id == null) continue;
      const id = String(r.id);
      if (!Object.prototype.hasOwnProperty.call(exp, id)) {
        added++;
        if (sampleIds.length < 5) sampleIds.push(id);
      } else if (canonicalHash(r) !== exp[id]) {
        modified++;
        if (sampleIds.length < 5) sampleIds.push(id);
      }
    }
    if (added > 0 || modified > 0) {
      addedCount += added;
      modifiedCount += modified;
      byCollection.push({ col: label, added, modified, sampleIds });
    }
  };

  const allCols = new Set([...Object.keys(manifest.cols || {}), ...Object.keys(currentColsMap || {})]);
  for (const col of allCols) {
    if (SYSTEM_DERIVED_BUCKETS.has(col)) continue;
    checkBucket(col, manifest.cols[col], currentColsMap[col]);
  }
  const allPm = new Set([...Object.keys(manifest.pm || {}), ...Object.keys(currentPmTablesMap || {})]);
  for (const tbl of allPm) {
    if (SYSTEM_DERIVED_BUCKETS.has(`project_${tbl}`)) continue;
    checkBucket(`project_${tbl}`, (manifest.pm || {})[tbl], currentPmTablesMap[tbl]);
  }
  const expImages = manifest.images && typeof manifest.images === 'object' ? manifest.images : null;
  let extraImagesCount = 0;
  let modImagesCount = 0;
  const badImageIds = [];
  for (const idRaw of Array.isArray(imageIds) ? imageIds : []) {
    const id = String(idRaw);
    if (!expImages || !Object.prototype.hasOwnProperty.call(expImages, id)) {
      extraImagesCount++;
      if (badImageIds.length < 5) badImageIds.push(id);
    } else if (imageHashes && imageHashes[id] && imageHashes[id] !== expImages[id]) {
      modImagesCount++;
      if (badImageIds.length < 5) badImageIds.push(id);
    }
  }
  if (extraImagesCount > 0 || modImagesCount > 0) {
    addedCount += extraImagesCount;
    modifiedCount += modImagesCount;
    byCollection.push({ col: 'images', added: extraImagesCount, modified: modImagesCount, sampleIds: badImageIds });
  }
  const ecCount = Math.max(0, Number(ecommerceCount) || 0);
  if (ecCount > 0) {
    byCollection.push({ col: 'ecommerce', added: ecCount, modified: 0, sampleIds: [] });
  }

  const totalMixed = addedCount + modifiedCount + ecCount;
  return {
    mixed: totalMixed > 0,
    addedCount,
    modifiedCount,
    extraImagesCount,
    ecommerceCount: ecCount,
    totalMixed,
    byCollection,
  };
}

function buildDemoDataset({ includeReceiptFreight = false, todayStr, adminUserId = 'u_admin', adminName = '管理员' } = {}) {
  const td = /^\d{4}-\d{2}-\d{2}$/.test(String(todayStr || '')) ? String(todayStr) : fmtDate(new Date());
  const { start: monthStart, end: monthEnd, ym } = monthBounds(td);
  const dAgo = n => shiftDate(td, -Math.max(0, n));
  const dFwd = n => shiftDate(td, Math.max(0, n));
  const preMonth = n => shiftDate(monthStart, -Math.max(1, n));
  const inMonth = (dayOfMonth) => {
    const day = String(dayOfMonth).padStart(2, '0');
    const cand = `${ym}-${day}`;
    return cand <= td ? cand : td;
  };
  // Pre-opening historical business dates are ALWAYS strictly < monthStart (GL opening cutoff)
  const dInitOld = preMonth(410);
  const dInit = preMonth(65);
  const dInitB = preMonth(50);
  const dPo1 = preMonth(40);
  const dPo2 = preMonth(18);
  const dPo3 = dAgo(2);
  const dProd1 = preMonth(14);
  const dProd2 = dAgo(3);
  const dTr1 = preMonth(12);
  const dOut1 = preMonth(10);
  const dGrain1 = preMonth(9);
  const dSo1 = preMonth(8);
  const dPret1 = preMonth(6);
  const dSret1 = preMonth(5);
  const dSo2 = preMonth(4);
  const dSo3 = dAgo(1);
  const dCk1 = preMonth(1);
  const dPay = inMonth(5);
  const dRent = inMonth(2);
  const dUtil = inMonth(6);
  const dExp1 = inMonth(4);
  const dExp2 = td;
  const dGl4 = inMonth(5);
  const stamp = d => `${d}T09:00:00.000Z`;
  const tagNo = (prefix, seq) => `${prefix}DEMO${td.replace(/-/g, '')}${String(seq).padStart(3, '0')}`;

  // -------- Master Data --------
  const warehouses = [
    { id: 'w1', code: 'W01', name: '示例-主仓库', remark: '虚构演示主仓', createdAt: dInitOld },
    { id: 'demo_wh_2', code: 'W02', name: '示例-华东分仓', remark: '虚构演示分仓', createdAt: dInit },
  ];
  const warehouseBins = [
    { id: 'demo_bin_a1', wh: 'w1', code: 'A-01-01', name: '示例-A区1架1层', remark: '精密零件示例库位', createdAt: dInit },
    { id: 'demo_bin_b1', wh: 'demo_wh_2', code: 'B-01-02', name: '示例-B区1架2层', remark: '华东分仓示例库位', createdAt: dInit },
  ];
  const demandUnits = [
    { id: 'demo_du_1', name: '示例-一车间需求部门', code: 'DU01', remark: '虚构演示领用单位', createdAt: dInit },
  ];
  const productFields = [
    { id: 'demo_pf_1', name: '示例-材质等级', type: 'text', required: false, sort: 1, options: [], remark: '自定义字段示例' },
  ];
  const returnReasons = [
    { id: 'demo_rr_1', name: '示例-包装破损', kind: 'both', sort: 1, enabled: true },
    { id: 'demo_rr_2', name: '示例-规格不符', kind: 'both', sort: 2, enabled: true },
  ];

  const products = [
    {
      id: 'demo_p1', sku: 'DEMO-J0001', name: '示例-高精度轴承 M10', spec: 'M10*26mm/镀铬',
      category: '示例-精密零件', unit: '个', units: [{ name: '箱', rate: 20 }],
      cost: 60, price: 120, stock: 0, wh: {}, safety: 20, weight: 0.25,
      brand: '示例-精密牌', color: '银白', barcode: '6999000000011',
      remark: '虚构演示商品（含超1年库龄批次与多单位示例）', custom: { demo_pf_1: 'A级' }, createdAt: dInitOld,
    },
    {
      id: 'demo_p2', sku: 'DEMO-J0002', name: '示例-伺服驱动模块 S200', spec: '220V/750W',
      category: '示例-精密零件', unit: '台', serial: true,
      cost: 800, price: 1480, stock: 0, wh: {}, safety: 5, weight: 2.1,
      brand: '示例-工控牌', color: '深灰', barcode: '6999000000028',
      remark: '虚构演示商品（序列号追踪示例）', custom: { demo_pf_1: '工业级' }, createdAt: dInit,
    },
    {
      id: 'demo_p3', sku: 'DEMO-H0001', name: '示例-工业润滑脂 5kg', spec: '5kg/桶',
      category: '示例-工业耗材', unit: '桶',
      cost: 90, price: 168, stock: 0, wh: {}, safety: 15, weight: 5.2,
      brand: '示例-润达', color: '琥珀', barcode: '6999000000035',
      remark: '虚构演示商品（低于安全库存预警示例）', custom: {}, createdAt: dInit,
    },
    {
      id: 'demo_p4', sku: 'DEMO-H0002', name: '示例-防静电包装盒', spec: '400*300*200mm',
      category: '示例-工业耗材', unit: '个', units: [{ name: '件', rate: 50 }],
      cost: 12, price: 25, stock: 0, wh: {}, safety: 30, weight: 0.35,
      brand: '示例-安包', color: '黑色', barcode: '6999000000042',
      remark: '虚构演示商品（包装耗材示例）', custom: {}, createdAt: dInit,
    },
    {
      id: 'demo_p5', sku: 'DEMO-B0001', name: '示例-智能控制箱成品', spec: 'CX-2026 标准版',
      category: '示例-整机成品', unit: '套',
      cost: 932, price: 2200, stock: 0, wh: {}, safety: 3, weight: 8.5,
      brand: '示例-智控', color: '灰白', barcode: '6999000000059',
      remark: '虚构演示商品（BOM 装配成品示例）', custom: {}, createdAt: dInit,
    },
    {
      id: 'demo_p6', sku: 'DEMO-M0001', name: '示例-红外测温仪（GSP示例）', spec: 'IR-88 非接触式',
      category: '示例-医疗器械', unit: '支', batch: true,
      cost: 150, price: 298, stock: 0, wh: {}, safety: 5, weight: 0.4,
      regNo: '示例械注准20260001', regHolder: '示例-康瑞医疗科技', manufacturer: '示例-康瑞医疗科技', regExp: dFwd(365),
      barcode: '6999000000066', remark: '虚构演示商品（医疗器械 GSP 批次效期示例）', custom: {}, createdAt: dInit,
    },
    {
      id: 'demo_p7', sku: 'DEMO-G0001', name: '示例-示范区优质小麦', spec: '国标二等粮',
      category: '示例-农产品', unit: '斤',
      cost: 1.2, price: 1.6, stock: 0, wh: {}, safety: 500, weight: 0.5,
      remark: '虚构演示商品（粮食收购示例）', custom: {}, createdAt: dInit,
    },
    {
      id: 'demo_p8', sku: 'DEMO-F0001', name: '示例-有机肥料（农资示例）', spec: '40kg/袋',
      category: '示例-农产品', unit: '袋',
      cost: 45, price: 75, stock: 0, wh: {}, safety: 10, weight: 40,
      remark: '虚构演示商品（农资种植示例）', custom: {}, createdAt: dInit,
    },
  ];
  const prodById = new Map(products.map(p => [p.id, p]));

  const kits = [
    {
      id: 'demo_kit_1', productId: 'demo_p5', name: '示例-智能控制箱 BOM',
      qty: 1,
      items: [
        { productId: 'demo_p2', qty: 1 },
        { productId: 'demo_p1', qty: 2 },
        { productId: 'demo_p4', qty: 1 },
      ],
      remark: '虚构演示物料清单', createdAt: dInit,
    },
  ];

  const customers = [
    { id: 'demo_c1', name: '示例-星河机电有限公司', contact: '林某（示例）', phone: '13800001001', email: 'demo-c1@example.invalid', level: 'VIP', address: '示例市高新区科技一路10号', regAddress: '示例市高新区科技一路10号', taxId: '91000000DEMO0001X1', bank: '示例银行示范支行', bankName: '示例银行示范支行', bankNo: '6222000000000001', bankAccount: '6222000000000001', remark: '虚构演示客户（含完整合同变量资料）', createdAt: dInitOld },
    { id: 'demo_c2', name: '示例-青蓝智能装备厂', contact: '周某（示例）', phone: '13800001002', email: 'demo-c2@example.invalid', level: 'A级', address: '示例市经开区工业大道28号', regAddress: '示例市经开区工业大道28号', taxId: '91000000DEMO0002X2', bankName: '示例招商银行示范支行', bankAccount: '6225000000000002', openingBalance: 3000, openingCurrency: 'CNY', remark: '虚构演示客户（含期初应收及部分核销示例）', createdAt: dInit },
    { id: 'demo_c3', name: '示例-远景工程建设公司', contact: '郑某（示例）', phone: '13800001003', email: 'demo-c3@example.invalid', level: 'B级', address: '示例市新城路66号', taxId: '91000000DEMO0003X3', remark: '虚构演示客户（关联项目与工程）', createdAt: dInit },
  ];
  const suppliers = [
    { id: 'demo_s1', name: '示例-华光精密制造有限公司', category: '示例-精密零件', contact: '陈某（示例）', phone: '13800002001', email: 'demo-s1@example.invalid', address: '示例市制造园88号', regAddress: '示例市制造园88号', taxId: '91000000DEMOS001S1', bank: '示例工商银行示范支行', bankName: '示例工商银行示范支行', bankNo: '6222000000001001', bankAccount: '6222000000001001', remark: '虚构演示供应商（含完整合同变量资料）', createdAt: dInitOld },
    { id: 'demo_s2', name: '示例-恒达化工原料供应', category: '示例-工业耗材', contact: '吴某（示例）', phone: '13800002002', email: 'demo-s2@example.invalid', address: '示例市化工园12号', regAddress: '示例市化工园12号', taxId: '91000000DEMOS002S2', bankName: '示例建设银行示范支行', bankAccount: '6217000000001002', openingBalance: 2000, openingCurrency: 'CNY', remark: '虚构演示供应商（含期初应付及部分核销示例）', createdAt: dInit },
    { id: 'demo_s3', name: '示例-丰年农业合作社', category: '示例-农产品', contact: '王某（示例）', phone: '13800002003', email: 'demo-s3@example.invalid', address: '示例县示范村1号', remark: '虚构演示粮食/农资供应商', createdAt: dInit },
  ];
  const priceRules = [
    { id: 'demo_prl_1', partyType: 'customer', partyId: 'demo_c1', level: 'VIP', productId: 'demo_p1', price: 112, unit: '个', remark: 'VIP 演示专属价', createdAt: dInit },
  ];
  const employees = [
    { id: 'demo_e1', no: 'DE001', name: '示例-张经理', gender: '男', dept: '销售部', position: '销售经理', phone: '13800003001', salary: 9000, joinDate: dInitOld, status: '在职' },
    { id: 'demo_e2', no: 'DE002', name: '示例-李主管', gender: '女', dept: '采购部', position: '采购主管', phone: '13800003002', salary: 8500, joinDate: dInitOld, status: '在职' },
    { id: 'demo_e3', no: 'DE003', name: '示例-赵仓管', gender: '男', dept: '仓储部', position: '仓库主管', phone: '13800003003', salary: 6500, joinDate: dInit, status: '在职' },
    { id: 'demo_e4', no: 'DE004', name: '示例-孙会计', gender: '女', dept: '财务部', position: '会计', phone: '13800003004', salary: 7500, joinDate: dInit, status: '在职' },
    { id: 'demo_e5', no: 'DE005', name: '示例-钱技师', gender: '男', dept: '生产部', position: '装配技师', phone: '13800003005', salary: 7000, joinDate: dInit, status: '在职' },
  ];
  const accounts = [
    { id: 'demo_acct_bank', name: '示例-对公银行', kind: '银行转账', no: 'DEMO-BANK-0001', opening: 200000, remark: '虚构演示对公账户', createdAt: dInitOld },
    { id: 'demo_acct_cash', name: '示例-备用现金', kind: '现金', no: '', opening: 10000, remark: '虚构演示现金账户', createdAt: dInitOld },
    { id: 'demo_acct_wx', name: '示例-微信商户', kind: '微信', no: 'DEMO-WX', opening: 0, remark: '虚构演示账户', createdAt: dInitOld },
    { id: 'demo_acct_ali', name: '示例-支付宝账户', kind: '支付宝', no: 'DEMO-ALI', opening: 0, remark: '虚构演示账户', createdAt: dInitOld },
  ];
  const carriers = [
    {
      id: 'demo_k1', name: '示例-顺通快运', code: 'STDEMO', enabled: true, step: 0.5, volDiv: 8000,
      pack: 0, insureRate: 0, insureMin: 0, tol: 0.5, remark: '虚构演示承运商', createdAt: dInit,
      zones: [{ name: '华东示例区', provinces: ['上海', '江苏', '浙江'], first: 1, firstFee: 10, addStep: 1, addFee: 3, bands: [], extra: 0, min: 0 }],
    },
    {
      id: 'demo_k2', name: '示例-德安物流', code: 'DADEMO', enabled: true, step: 1, volDiv: 6000,
      pack: 0, insureRate: 0, insureMin: 0, tol: 1, remark: '虚构演示大件物流', createdAt: dInit,
      zones: [{ name: '全国示例区', provinces: ['北京', '广东', '四川'], first: 3, firstFee: 25, addStep: 1, addFee: 5, bands: [], extra: 0, min: 0 }],
    },
  ];

  // -------- Chronological Stock Logs & Documents (Single Source of Truth) --------
  const stockLogs = [];
  const costLayers = [];
  const pushStock = ({ id, date, time = '09:30', productId, wh = 'w1', kind, qty, unitCost, ref, note = '', operator = adminName }) => {
    const p = prodById.get(productId);
    const q = round4(qty);
    stockLogs.push({ id, date, time, productId, wh, kind, qty: q, ref, note, operator });
    if (q > 0) {
      costLayers.push({
        id: `demo_cl_${id}`,
        product_id: productId,
        wh,
        date,
        qty: q,
        unit: unitCost != null ? Number(unitCost) : Number(p?.cost || 0),
        ref,
        created_at: stamp(date),
      });
    } else if (q < 0) {
      let rem = -q;
      for (const cl of costLayers) {
        if (rem <= 1e-9) break;
        if (cl.product_id === productId && cl.wh === wh && cl.qty > 1e-9) {
          const take = Math.min(cl.qty, rem);
          cl.qty = round4(cl.qty - take);
          rem = round4(rem - take);
        }
      }
      if (rem > 1e-9) {
        // Fallback across warehouses only if needed
        for (const cl of costLayers) {
          if (rem <= 1e-9) break;
          if (cl.product_id === productId && cl.qty > 1e-9) {
            const take = Math.min(cl.qty, rem);
            cl.qty = round4(cl.qty - take);
            rem = round4(rem - take);
          }
        }
      }
    }
  };

  // Opening stock (includes >1yr aged batch on demo_p1)
  const sdInitNo = tagNo('RK', 1);
  pushStock({ id: 'demo_sl_init1', date: dInitOld, productId: 'demo_p1', wh: 'w1', kind: '期初入库', qty: 30, unitCost: 60, ref: sdInitNo, note: '超1年库龄示例批次' });
  pushStock({ id: 'demo_sl_init2', date: dInit, productId: 'demo_p2', wh: 'w1', kind: '期初入库', qty: 6, unitCost: 800, ref: sdInitNo, note: '序列号初始库存' });
  pushStock({ id: 'demo_sl_init3', date: dInit, productId: 'demo_p3', wh: 'w1', kind: '期初入库', qty: 10, unitCost: 90, ref: sdInitNo, note: '初始润滑脂' });
  pushStock({ id: 'demo_sl_init4', date: dInit, productId: 'demo_p4', wh: 'w1', kind: '期初入库', qty: 80, unitCost: 12, ref: sdInitNo, note: '初始包装盒' });
  pushStock({ id: 'demo_sl_init5', date: dInit, productId: 'demo_p5', wh: 'w1', kind: '期初入库', qty: 4, unitCost: 932, ref: sdInitNo, note: '初始成品' });
  pushStock({ id: 'demo_sl_init6a', date: dInit, productId: 'demo_p6', wh: 'w1', kind: '期初入库', qty: 10, unitCost: 145, ref: sdInitNo, note: 'GSP批次A示例（145元/支）' });
  pushStock({ id: 'demo_sl_init6b', date: dInitB, productId: 'demo_p6', wh: 'w1', kind: '期初入库', qty: 5, unitCost: 158, ref: sdInitNo, note: 'GSP批次B示例（158元/支）' });
  pushStock({ id: 'demo_sl_init7', date: dInit, productId: 'demo_p8', wh: 'w1', kind: '期初入库', qty: 25, unitCost: 45, ref: sdInitNo, note: '农资示例' });

  // Purchase Orders
  const po1No = tagNo('PO', 1);
  const po2No = tagNo('PO', 2);
  const po3No = tagNo('PO', 3);
  const po4No = tagNo('PO', 4);
  const dPo4 = dAgo(3);
  const pr1No = tagNo('PR', 1);
  const pr2No = tagNo('PR', 2);
  const pret1No = tagNo('CT', 1);
  const purchases = [
    {
      id: 'demo_po_1', no: po1No, supplierId: 'demo_s1', date: dPo1, wh: 'w1', storeId: 'w1',
      status: '已入库', paid: 6200, handler: '示例-李主管', creator: adminName,
      items: [
        { lineId: 'demo_po1_l1', productId: 'demo_p1', qty: 50, price: 60, cost: 60, fulfilledQty: 50 },
        { lineId: 'demo_po1_l2', productId: 'demo_p2', qty: 4, price: 800, cost: 800, fulfilledQty: 4 },
      ],
      batchId: 'demo_pb_1', remark: '虚构演示采购单（已入库已全额付款）', createdAt: dPo1,
    },
    {
      id: 'demo_po_2', no: po2No, supplierId: 'demo_s2', date: dPo2, wh: 'w1', storeId: 'w1',
      status: '已入库', paid: 500, handler: '示例-李主管', creator: adminName,
      items: [
        { lineId: 'demo_po2_l1', productId: 'demo_p4', qty: 100, price: 12, cost: 12, fulfilledQty: 100 },
      ],
      remark: '虚构演示采购单（已入库部分付款，应付余额700）', createdAt: dPo2,
    },
    {
      id: 'demo_po_3', no: po3No, supplierId: 'demo_s1', date: dPo3, wh: 'w1', storeId: 'w1',
      status: '待审核', paid: 0, handler: '示例-李主管', creator: adminName,
      items: [
        { lineId: 'demo_po3_l1', productId: 'demo_p1', qty: 20, price: 60, cost: 60, fulfilledQty: 0 },
      ],
      remark: '虚构演示采购单（待审批可操作体验）', createdAt: dPo3,
    },
    {
      id: 'demo_po_4', no: po4No, supplierId: 'demo_s2', date: dPo4, wh: 'w1', storeId: 'w1',
      status: '已审核', paid: 0, handler: '示例-李主管', creator: adminName,
      items: [
        { lineId: 'demo_po4_l1', productId: 'demo_p3', qty: 20, price: 90, cost: 90, fulfilledQty: 0 },
      ],
      remark: '虚构演示采购单（已发在途12桶、未发8桶，供低库存预警与签收台账体验）', createdAt: dPo4,
    },
  ];
  const purchaseRequests = [
    {
      id: 'demo_pr_1', no: pr1No, date: dAgo(42), dept: '示例-一车间需求部门', applicant: '示例-赵仓管',
      status: '已转采购', remark: '已关联示例采购单', createdAt: dAgo(42),
      items: [{ productId: 'demo_p1', qty: 50, estPrice: 60, note: '常规补货示例' }],
    },
    {
      id: 'demo_pr_2', no: pr2No, date: dAgo(1), dept: '示例-一车间需求部门', applicant: '示例-钱技师',
      status: '待审批', remark: '待审批采购申请示例，可在审批中心体验', createdAt: dAgo(1),
      items: [{ productId: 'demo_p3', qty: 20, estPrice: 90, note: '低库存补充申请示例' }],
    },
  ];
  const purchaseBatches = [
    { id: 'demo_pb_1', code: 'PB-DEMO-01', name: '示例-月度常规备货批次', shipMode: '汽运', status: '已到达', remark: '虚构合批示例', createdAt: dPo1 },
  ];
  const sdPo1No = tagNo('RK', 2);
  const sdPo2No = tagNo('RK', 3);
  pushStock({ id: 'demo_sl_po1a', date: dPo1, productId: 'demo_p1', wh: 'w1', kind: '采购入库', qty: 50, unitCost: 60, ref: po1No, note: sdPo1No });
  pushStock({ id: 'demo_sl_po1b', date: dPo1, productId: 'demo_p2', wh: 'w1', kind: '采购入库', qty: 4, unitCost: 800, ref: po1No, note: sdPo1No });
  pushStock({ id: 'demo_sl_po2a', date: dPo2, productId: 'demo_p4', wh: 'w1', kind: '采购入库', qty: 100, unitCost: 12, ref: po2No, note: sdPo2No });

  // Production Order 1 (Completed: 2 x demo_p5)
  const prod1No = tagNo('SC', 1);
  const prod2No = tagNo('SC', 2);
  pushStock({ id: 'demo_sl_prod1_o1', date: dProd1, productId: 'demo_p2', wh: 'w1', kind: '生产领料', qty: -2, ref: prod1No });
  pushStock({ id: 'demo_sl_prod1_o2', date: dProd1, productId: 'demo_p1', wh: 'w1', kind: '生产领料', qty: -4, ref: prod1No });
  pushStock({ id: 'demo_sl_prod1_o3', date: dProd1, productId: 'demo_p4', wh: 'w1', kind: '生产领料', qty: -2, ref: prod1No });
  pushStock({ id: 'demo_sl_prod1_in', date: dProd1, productId: 'demo_p5', wh: 'w1', kind: '生产入库', qty: 2, unitCost: 932, ref: prod1No });

  const productionOrders = [
    {
      id: 'demo_prod_1', no: prod1No, productId: 'demo_p5', productName: '示例-智能控制箱成品',
      qty: 2, doneQty: 2, status: '已完工', issueWh: 'w1', receiptWh: 'w1',
      kitId: 'demo_kit_1', projectId: 'demo_proj_1', date: dProd1,
      items: [
        { productId: 'demo_p2', qty: 2, unitCost: 800 },
        { productId: 'demo_p1', qty: 4, unitCost: 60 },
        { productId: 'demo_p4', qty: 2, unitCost: 12 },
      ],
      materialCost: 1864, laborCost: 0, totalCost: 1864,
      costs: { materialCents: 186400, externalCents: 0, laborCents: 0, overheadCents: 0, totalCents: 186400, wipCents: 0, finishedCents: 186400 },
      bomSnapshot: [
        { productId: 'demo_p2', name: '示例-伺服驱动模块 S200', qty: 1 },
        { productId: 'demo_p1', name: '示例-高精度轴承 M10', qty: 2 },
        { productId: 'demo_p4', name: '示例-不锈钢法兰盘 DN50', qty: 1 },
      ],
      creator: adminName,
      remark: '虚构生产订单（已领料完工入库）', createdAt: dProd1,
    },
    {
      id: 'demo_prod_2', no: prod2No, productId: 'demo_p5', productName: '示例-智能控制箱成品',
      qty: 1, doneQty: 0, status: '待领料', issueWh: 'w1', receiptWh: 'w1',
      kitId: 'demo_kit_1', projectId: 'demo_proj_1', date: dProd2,
      items: [
        { productId: 'demo_p2', qty: 1, unitCost: 800 },
        { productId: 'demo_p1', qty: 2, unitCost: 60 },
        { productId: 'demo_p4', qty: 1, unitCost: 12 },
      ],
      costs: { materialCents: 0, externalCents: 0, laborCents: 0, overheadCents: 0, totalCents: 0, wipCents: 0, finishedCents: 0 },
      bomSnapshot: [
        { productId: 'demo_p2', name: '示例-伺服驱动模块 S200', qty: 1 },
        { productId: 'demo_p1', name: '示例-高精度轴承 M10', qty: 2 },
        { productId: 'demo_p4', name: '示例-不锈钢法兰盘 DN50', qty: 1 },
      ],
      creator: adminName,
      remark: '虚构生产订单（待领料可操作体验）', createdAt: dProd2,
    },
  ];
  const wo1No = tagNo('WO', 1);
  const mesWorkOrders = [
    {
      id: 'demo_mes_1', code: wo1No, no: wo1No, orderId: 'demo_prod_1', orderNo: prod1No, productId: 'demo_p5', productName: '示例-智能控制箱',
      unit: '台', project: '示例-自动化产线升级改造',
      planQty: 2, qty: 2, doneQty: 0, processes: [{ name: '装配' }, { name: '质检' }],
      status: '进行中', workstation: '示例-装配工位1', date: dProd1,
      remark: '虚构 MES 工单示例（装配已报工，可继续报工质检）', creatorId: adminUserId, createdAt: stamp(dProd1),
    },
  ];
  const mesReports = [
    {
      id: 'demo_mes_rep_1', workOrderId: 'demo_mes_1', code: wo1No, process: '装配',
      worker: '示例-钱技师', goodQty: 2, scrapQty: 0, date: dProd1,
      remark: '虚构首道工序报工示例（可继续报工质检工序）', creatorId: adminUserId, createdAt: stamp(dProd1),
    },
  ];
  const outsourceOrders = [
    {
      id: 'demo_os_1', no: tagNo('WXJ', 1), date: td, dueDate: dFwd(7),
      supplierId: 'demo_s1', supplierName: '示例-华光精密制造有限公司',
      productId: 'demo_p5', productName: '示例-智能控制箱', unit: '台',
      qty: 2, unitFee: 150, totalFee: 300, paid: 0, wh: 'w1',
      materials: [{ productId: 'demo_p1', name: '示例-高精度轴承 M10', unit: '个', qty: 4 }],
      status: '待发料', note: '虚构委外加工示例（可体验发料与收货）',
      creator: adminName, creatorId: adminUserId, createdAt: stamp(td),
    },
  ];

  // Transfer w1 -> demo_wh_2
  const tr1No = tagNo('DB', 1);
  pushStock({ id: 'demo_sl_tr1_o', date: dTr1, productId: 'demo_p1', wh: 'w1', kind: '调拨出库', qty: -15, ref: tr1No });
  pushStock({ id: 'demo_sl_tr1_i', date: dTr1, productId: 'demo_p1', wh: 'demo_wh_2', kind: '调拨入库', qty: 15, unitCost: 60, ref: tr1No });
  const transferDocs = [
    {
      id: 'demo_tr_1', no: tr1No, date: dTr1, fromWh: 'w1', toWh: 'demo_wh_2',
      status: '已生效', operator: '示例-赵仓管', remark: '虚构跨仓调拨示例',
      items: [{ productId: 'demo_p1', qty: 15 }], createdAt: dTr1,
    },
  ];

  // Requisition Out (drops demo_p3 from 10 -> 6, below safety 15 for low-stock alert!)
  const sdOut1No = tagNo('CK', 1);
  pushStock({ id: 'demo_sl_out1', date: dOut1, productId: 'demo_p3', wh: 'w1', kind: '其他出库', qty: -4, ref: sdOut1No, note: '车间领用示例' });

  // Grain Purchase In & Sale Out (demo_p7 base unit=斤; 1000kg=2000斤 in, 200kg=400斤 out -> stock=1600斤, costLayer=1600*1.2=1920)
  const grain1No = tagNo('GR', 1);
  const grain2No = tagNo('GR', 2);
  const sdGr1No = tagNo('RK', 4);
  const sdGr2No = tagNo('CK', 4);
  const dGrain2 = preMonth(3);
  const rep1No = tagNo('WX', 1);
  const rep2No = tagNo('WX', 2);
  const dRep1 = dGl4;
  const dRep2 = td;
  pushStock({ id: 'demo_sl_gr1', date: dGrain1, productId: 'demo_p7', wh: 'w1', kind: '农产品收购', qty: 2000, unitCost: 1.2, ref: grain1No, note: '粮食收购示例入库（1000kg=2000斤）' });
  pushStock({ id: 'demo_sl_gr2', date: dGrain2, productId: 'demo_p7', wh: 'w1', kind: '销售出库', qty: -400, unitCost: 1.2, ref: grain2No, note: '粮食销售出库示例（200kg=400斤）' });

  // Sales Orders
  const so1No = tagNo('SO', 1);
  const so2No = tagNo('SO', 2);
  const so3No = tagNo('SO', 3);
  const sret1No = tagNo('XT', 1);
  const qt1No = tagNo('QT', 1);
  const sales = [
    {
      id: 'demo_so_1', no: so1No, customerId: 'demo_c1', date: dSo1, wh: 'w1', storeId: 'w1',
      status: '已完成', received: 5600, deliveryTerm: '收到款项后3个工作日',
      address: '林某（示例） 13800001001 示例市高新区科技一路10号',
      items: [
        { lineId: 'demo_so1_l1', productId: 'demo_p1', qty: 10, price: 120, cost: 60, fulfilledQty: 10 },
        { lineId: 'demo_so1_l2', productId: 'demo_p5', qty: 2, price: 2200, cost: 932, fulfilledQty: 2 },
      ],
      remark: '虚构演示销售单（已完成已收款含物流）', createdAt: dSo1,
    },
    {
      id: 'demo_so_2', no: so2No, customerId: 'demo_c2', date: dSo2, wh: 'w1', storeId: 'w1',
      status: '已发货', received: 1000, deliveryTerm: '现货当日发出',
      address: '周某（示例） 13800001002 示例市经开区工业大道28号',
      items: [
        { lineId: 'demo_so2_l1', productId: 'demo_p2', qty: 1, price: 1480, cost: 800, fulfilledQty: 1 },
        { lineId: 'demo_so2_l2', productId: 'demo_p6', qty: 2, price: 298, cost: 150, fulfilledQty: 2 },
      ],
      remark: '虚构演示销售单（已发货部分收款，应收余额1076）', createdAt: dSo2,
    },
    {
      id: 'demo_so_3', no: so3No, customerId: 'demo_c3', date: dSo3, wh: 'w1', storeId: 'w1',
      status: '待发货', received: 0, deliveryTerm: '示例合同约定7个工作日内',
      address: '郑某（示例） 13800001003 示例市新城路66号',
      items: [
        { lineId: 'demo_so3_l1', productId: 'demo_p4', qty: 20, price: 25, cost: 12, fulfilledQty: 0 },
      ],
      remark: '虚构演示销售单（待发货可操作体验）', createdAt: dSo3,
    },
  ];
  const sdSo1No = tagNo('CK', 2);
  const sdSo2No = tagNo('CK', 3);
  pushStock({ id: 'demo_sl_so1a', date: dSo1, productId: 'demo_p1', wh: 'w1', kind: '销售出库', qty: -10, ref: so1No, note: sdSo1No });
  pushStock({ id: 'demo_sl_so1b', date: dSo1, productId: 'demo_p5', wh: 'w1', kind: '销售出库', qty: -2, ref: so1No, note: sdSo1No });
  pushStock({ id: 'demo_sl_so2a', date: dSo2, productId: 'demo_p2', wh: 'w1', kind: '销售出库', qty: -1, ref: so2No, note: sdSo2No });
  pushStock({ id: 'demo_sl_so2b', date: dSo2, productId: 'demo_p6', wh: 'w1', kind: '销售出库', qty: -2, ref: so2No, note: sdSo2No });

  // Purchase Return & Sales Return (reconciled with stock + finance!)
  const purchaseReturns = [
    {
      id: 'demo_pret_1', no: pret1No, supplierId: 'demo_s1', srcOrderId: 'demo_po_1', date: dPret1, wh: 'w1', storeId: 'w1',
      status: '已出库', refunded: 300,
      items: [{ lineId: 'demo_pret1_l1', productId: 'demo_p1', qty: 5, price: 60, cost: 60, returnReason: { reasonId: 'demo_rr_1', reasonName: '示例-包装破损', reasonNote: '虚构退货示例' } }],
      remark: '虚构采购退货单（关联demo_po_1，已退款300）', createdAt: dPret1,
    },
  ];
  pushStock({ id: 'demo_sl_pret1', date: dPret1, productId: 'demo_p1', wh: 'w1', kind: '采购退货出库', qty: -5, ref: pret1No });

  const salesReturns = [
    {
      id: 'demo_sret_1', no: sret1No, customerId: 'demo_c1', srcOrderId: 'demo_so_1', date: dSret1, wh: 'w1', storeId: 'w1',
      status: '已入库', refunded: 120,
      items: [{ lineId: 'demo_sret1_l1', productId: 'demo_p1', qty: 1, price: 120, cost: 60, returnReason: { reasonId: 'demo_rr_2', reasonName: '示例-规格不符', reasonNote: '虚构退货示例' } }],
      remark: '虚构销售退货单（关联demo_so_1，已退款120）', createdAt: dSret1,
    },
  ];
  pushStock({ id: 'demo_sl_sret1', date: dSret1, productId: 'demo_p1', wh: 'w1', kind: '销售退货入库', qty: 1, unitCost: 60, ref: sret1No });

  // Stock Docs
  const stockDocs = [
    {
      id: 'demo_sd_init', no: sdInitNo, dir: 'in', type: '期初入库', date: dInit, wh: 'w1', storeId: 'w1', status: '正常',
      items: [
        { productId: 'demo_p1', qty: 30, cost: 60 }, { productId: 'demo_p2', qty: 6, cost: 800 },
        { productId: 'demo_p3', qty: 10, cost: 90 }, { productId: 'demo_p4', qty: 80, cost: 12 },
        { productId: 'demo_p5', qty: 4, cost: 932 }, { productId: 'demo_p6', qty: 15, cost: 150 },
        { productId: 'demo_p8', qty: 25, cost: 45 },
      ],
      remark: '虚构期初入库单', operator: adminName, createdAt: dInit,
    },
    {
      id: 'demo_sd_po1', no: sdPo1No, dir: 'in', type: '采购入库', date: dPo1, wh: 'w1', storeId: 'w1', status: '正常',
      srcOrderId: 'demo_po_1', srcOrderKind: 'purchase', srcNo: po1No,
      items: [
        { productId: 'demo_p1', sourceLineId: 'demo_po1_l1', qty: 50, cost: 60 },
        { productId: 'demo_p2', sourceLineId: 'demo_po1_l2', qty: 4, cost: 800 },
      ],
      remark: '采购入库示例', operator: '示例-赵仓管', createdAt: dPo1,
    },
    {
      id: 'demo_sd_po2', no: sdPo2No, dir: 'in', type: '采购入库', date: dPo2, wh: 'w1', storeId: 'w1', status: '正常',
      ...(includeReceiptFreight ? {freightPending:true} : {}), srcOrderId: 'demo_po_2', srcOrderKind: 'purchase', srcNo: po2No,
      items: [{ productId: 'demo_p4', sourceLineId: 'demo_po2_l1', qty: 100, cost: 12 }],
      remark: '采购入库示例', operator: '示例-赵仓管', createdAt: dPo2,
    },
    {
      id: 'demo_sd_out_1', no: sdOut1No, dir: 'out', type: '其他出库', date: dOut1, wh: 'w1', storeId: 'w1', status: '正常',
      useDept: '示例-一车间需求部门',
      items: [{ productId: 'demo_p3', qty: 4, cost: 90 }],
      remark: '车间领用示例（导致润滑脂低于安全库存）', operator: '示例-赵仓管', createdAt: dOut1,
    },
    {
      id: 'demo_sd_so1', no: sdSo1No, dir: 'out', type: '销售出库', date: dSo1, wh: 'w1', storeId: 'w1', status: '正常',
      srcOrderId: 'demo_so_1', srcOrderKind: 'sales', srcNo: so1No,
      items: [
        { productId: 'demo_p1', sourceLineId: 'demo_so1_l1', qty: 10, cost: 60, sale: 120 },
        { productId: 'demo_p5', sourceLineId: 'demo_so1_l2', qty: 2, cost: 932, sale: 2200 },
      ],
      remark: '销售出库示例', operator: '示例-赵仓管', createdAt: dSo1,
    },
    {
      id: 'demo_sd_so2', no: sdSo2No, dir: 'out', type: '销售出库', date: dSo2, wh: 'w1', storeId: 'w1', status: '正常',
      srcOrderId: 'demo_so_2', srcOrderKind: 'sales', srcNo: so2No,
      items: [
        { productId: 'demo_p2', sourceLineId: 'demo_so2_l1', qty: 1, cost: 800, sale: 1480 },
        { productId: 'demo_p6', sourceLineId: 'demo_so2_l2', qty: 2, cost: 150, sale: 298 },
      ],
      remark: '销售出库示例', operator: '示例-赵仓管', createdAt: dSo2,
    },
    {
      id: 'demo_sd_gr1', no: sdGr1No, dir: 'in', type: '农产品收购', date: dGrain1, wh: 'w1', storeId: 'w1', status: '正常',
      srcOrderId: 'demo_grain_1', srcOrderNo: grain1No, srcOrderKind: 'grain', srcNo: grain1No,
      items: [{ productId: 'demo_p7', unit: '斤', qty: 2000, price: 1.2, cost: 1.2 }],
      remark: '粮食收购示例入库（1000kg=2000斤）', operator: '示例-赵仓管', createdAt: dGrain1,
    },
    {
      id: 'demo_sd_gr2', no: sdGr2No, dir: 'out', type: '销售出库', date: dGrain2, wh: 'w1', storeId: 'w1', status: '正常',
      srcOrderId: 'demo_grain_2', srcOrderNo: grain2No, srcOrderKind: 'grain', srcNo: grain2No,
      items: [{ productId: 'demo_p7', unit: '斤', qty: 400, price: 1.2, cost: 1.2, sale: 1.4 }],
      remark: '粮食销售出库示例（200kg=400斤）', operator: '示例-赵仓管', createdAt: dGrain2,
    },
  ];

  // Recompute product stock and per-warehouse balances from stockLogs!
  const totalsByProd = new Map();
  const whByProd = new Map();
  for (const log of stockLogs) {
    totalsByProd.set(log.productId, round4((totalsByProd.get(log.productId) || 0) + log.qty));
    const m = whByProd.get(log.productId) || {};
    m[log.wh] = round4((m[log.wh] || 0) + log.qty);
    whByProd.set(log.productId, m);
  }
  for (const p of products) {
    p.stock = round4(totalsByProd.get(p.id) || 0);
    p.wh = whByProd.get(p.id) || { w1: 0 };
  }

  // Prune zero-qty cost layers cleanly
  const activeCostLayers = costLayers.filter(cl => cl.qty > 1e-8);

  // Stocktake, Batches, Serials, Scrap
  const checkDocs = [
    {
      id: 'demo_ck_1', no: tagNo('PD', 1), date: dCk1, time: '10:00', wh: 'w1', storeId: 'w1',
      scope: '部分商品', status: '已完成', creator: adminName, creatorId: adminUserId,
      operator: '示例-赵仓管', remark: '虚构月度盘点示例（账实相符）', version: 1,
      blind: false, reviewRequired: false, assignments: {},
      lines: [
        { lineId: 'demo_ck1_l1', productId: 'demo_p3', book: 6, counted: 6, diff: 0, cost: 90 },
        { lineId: 'demo_ck1_l2', productId: 'demo_p6', book: 13, counted: 13, diff: 0, cost: 150 },
      ],
      createdAt: dCk1,
    },
  ];
  const batches = [
    { id: 'demo_bat_1', productId: 'demo_p1', wh: 'w1', no: 'DEMO-BAT-202501', batchNo: 'DEMO-BAT-202501', prodDate: dInitOld, mfgDate: dInitOld, origInDate: dInitOld, expDate: dFwd(700), qty: 30, unitCost: 60, costKnown: true, sourceDocNo: sdInitNo, remark: '超1年库龄示例批次', createdAt: dInitOld },
    { id: 'demo_bat_2a', productId: 'demo_p6', wh: 'w1', no: 'DEMO-GSP-202601A', batchNo: 'DEMO-GSP-202601A', prodDate: dInit, mfgDate: dInit, origInDate: dInit, expDate: dFwd(300), qty: 8, unitCost: 145, costKnown: true, sourceDocNo: sdInitNo, remark: '同编码多批次成本示例A（原10支，FIFO出库2支余8支）', createdAt: dInit },
    { id: 'demo_bat_2b', productId: 'demo_p6', wh: 'w1', no: 'DEMO-GSP-202601B', batchNo: 'DEMO-GSP-202601B', prodDate: dInitB, mfgDate: dInitB, origInDate: dInitB, expDate: dFwd(340), qty: 5, unitCost: 158, costKnown: true, sourceDocNo: sdInitNo, remark: '同编码多批次成本示例B（5支，进价158元/支）', createdAt: dInitB },
  ];
  const serials = [
    { id: 'demo_ser_1', productId: 'demo_p2', wh: 'w1', sn: 'DEMO-SN-S200-001', status: '在库', ref: sdInitNo, createdAt: dInit },
    { id: 'demo_ser_2', productId: 'demo_p2', wh: 'w1', sn: 'DEMO-SN-S200-002', status: '已出库', ref: so2No, createdAt: dInit },
  ];
  const scrapRecords = [
    {
      id: 'demo_scrap_1', no: tagNo('FJ', 1), dir: 'in', date: dAgo(7), wh: 'w1',
      category: '金属废料', source: '领用退旧', itemName: '示例-旧轴承边角料',
      qty: 12, unit: 'kg', unitValue: 5, totalValue: 60, status: '已生效',
      handler: '示例-赵仓管', remark: '虚构废旧物资回收示例', createdAt: dAgo(7),
    },
  ];

  // Quotations & Drafts
  const quotations = [
    {
      id: 'demo_qt_1', no: qt1No, customerId: 'demo_c2', date: dAgo(5), validUntil: dFwd(25),
      status: '已报价', deliveryTerm: '确认下单后5个工作日',
      items: [{ productId: 'demo_p5', qty: 3, price: 2150 }],
      remark: '虚构销售报价单示例', createdAt: dAgo(5),
    },
  ];
  const orderDrafts = [
    {
      id: 'demo_draft_1', kind: 'sales', title: '示例-未提交销售草稿',
      date: td, partyId: 'demo_c1', payload: { customerId: 'demo_c1', items: [{ productId: 'demo_p1', qty: 5, price: 112 }], remark: '草稿挂单示例' },
      updatedAt: stamp(td), createdAt: stamp(td),
    },
  ];

  // Shipping & Logistics
  const shipments = [
    {
      id: 'demo_ship_1', no: tagNo('WL', 1), srcType: 'sales', srcId: 'demo_so_1', srcNo: so1No,
      date: dSo1, carrierId: 'demo_k1', trackNo: 'DEMO-TRK-000101',
      party: '林某（示例）', mobile: '13800001001', province: '上海', address: '示例市高新区科技一路10号',
      weight: 19.5, chargeWeight: 19.5, weighed: true, estFee: 45, fee: 45, status: '待对账', remark: '虚构快递运单示例', createdAt: dSo1,
    },
  ];
  const shipBills = [
    {
      id: 'demo_sb_1', no: tagNo('ZD', 1), date: td, carrierId: 'demo_k1', period: ym,
      fileName: '示例顺通快递账单.xlsx', map: {}, status: '草稿', total: 45, estTotal: 45,
      missing: [],
      counts: { ok: 1, diff: 0, extra: 0, dup: 0, missing: 0 },
      rows: [{ line: 2, trackNo: 'DEMO-TRK-000101', date: dSo1, province: '上海', weight: 19.5, fee: 45, cat: 'ok', shipId: 'demo_ship_1', est: 45, diff: 0, reason: '' }],
      creator: adminName, createdAt: stamp(td),
    },
  ];
  // Inbound Parcel Receipt & Supplier Shipments (demo ONLY, manual tracking, zero external calls)
  const parcelStations = [
    { id: 'demo_pst_1', name: '示例-园区中转站', address: '示例市物流园1号门', kind: '中转点', sortOrder: 10, enabled: true, remark: '虚构演示中转站点', createdAt: stamp(dInit) },
    { id: 'demo_pst_2', name: '示例-主仓收货区', address: '示例市高新区科技一路10号主仓', kind: '终点', sortOrder: 20, enabled: true, remark: '虚构演示终点站点', createdAt: stamp(dInit) },
  ];
  const parcelRoutes = [
    { id: 'demo_prt_1', name: '示例-中转至主仓双站路线', stationIds: ['demo_pst_1', 'demo_pst_2'], enabled: true, remark: '虚构演示二站路线模板', createdAt: stamp(dInit) },
  ];
  const ss1No = tagNo('FH', 1);
  const supplierShipments = [
    {
      id: 'demo_ss_1', no: ss1No, purchaseOrderId: 'demo_po_4', purchaseOrderNo: po4No,
      supplierId: 'demo_s2', supplierName: '示例-恒达化工原料供应', shipDate: dAgo(2),
      isReship: false, status: '正常',
      items: [
        {
          poLineIndex: 0, productId: 'demo_p3', sku: 'DEMO-H0001', name: '示例-工业润滑脂 5kg', unit: '桶',
          orderedQty: 20, shippedQty: 12, confirmedShortQty: 0, confirmedCloseShortQty: 0,
          discrepancyNotes: [], note: '首批发货12桶，尚有8桶未发',
        },
      ],
      packages: [
        {
          pkgId: 'demo_ss1_pkg1', trackingNo: 'DEMO-TRK-0001', waybillNo: '', plateNo: '', driverContact: '',
          carrier: '示例-顺通快运', carrierCode: '', transportModeId: '', transportModeName: '',
          pieces: 2, routeId: 'demo_prt_1', remark: '虚构演示在途包裹',
        },
      ],
      parcelIds: ['demo_ip_1'],
      priorStockDocIds: [],
      priorLineReceived: {},
      priorLineReceivedSynced: true,
      remark: '虚构供应商发货示例（不自动修改库存与财务）',
      createdAt: stamp(dAgo(2)), createdBy: adminName, updatedAt: stamp(dAgo(1)),
      logs: [{ id: 'demo_ss1_log1', action: 'create', operator: adminName, at: stamp(dAgo(2)), note: `登记供应商发货 ${ss1No}（采购单 ${po4No}，12桶在途，2件包裹；纯手动演示，无外部接口调用）` }],
    },
  ];
  const inboundParcels = [
    {
      id: 'demo_ip_1', trackingNo: 'DEMO-TRK-0001', waybillNo: '', plateNo: '', driverContact: '',
      needsTrackingReview: false, purchaseSourceId: '', purchaseSourceName: '',
      transportModeId: '', transportModeName: '', carrier: '示例-顺通快运', carrierCode: '',
      supplierId: 'demo_s2', supplierName: '示例-恒达化工原料供应', supplierContact: '吴某（示例）',
      orderNo: po4No, purchaseOrderId: 'demo_po_4', purchaseOrderNo: po4No,
      linkedItems: [{ productId: 'demo_p3', sku: 'DEMO-H0001', name: '示例-工业润滑脂 5kg', unit: '桶', expectedQty: 12, poLineIndex: 0 }],
      destAddress: '示例市高新区科技一路10号主仓',
      itemSummary: '示例-工业润滑脂 5kg×12桶',
      boxes:[1,2].map(seq=>({id:'demo_box_'+seq,seq,original:{length:40,width:30,height:20,cbm:0.024,kg:seq===1?5:6},checks:seq===1?[{length:41,width:30,height:20,cbm:0.0246,kg:5.1,by:adminName,at:stamp(dAgo(1))}]:[]})),
      totalPieces: 2, routeId: 'demo_prt_1', routeName: '示例-中转至主仓双站路线',
      routeSteps: [
        {
          stepIndex: 0, stationId: 'demo_pst_1', stationName: '示例-园区中转站', stationAddress: '示例市物流园1号门', stationKind: '中转点',
          status: 'confirmed', receiver: '示例-中转签收员', receivedAt: stamp(dAgo(1)), pieces: 2,
          note: '中转站已核实2件完好', exceptionReason: '', confirmedBy: adminName, entryMode: 'proxy', confirmChannel: 'manual', proxyNote: '演示代录',
        },
        {
          stepIndex: 1, stationId: 'demo_pst_2', stationName: '示例-主仓收货区', stationAddress: '示例市高新区科技一路10号主仓', stationKind: '终点',
          status: 'pending', receiver: '', receivedAt: '', pieces: 0,
          note: '', exceptionReason: '', confirmedBy: '', entryMode: '', confirmChannel: '', proxyNote: '',
        },
      ],
      currentStepIndex: 1, status: '在途',
      trackingDisabled: true, carrierTrackingStatus: '未配置',
      carrierTrackingNote: '示例账套仅演示站内人工逐站签收，不发起外部轨迹查询',
      carrierTrackingProvider: '', carrierTrackingUpdatedAt: '', carrierTraces: [], trackingHistory: [],
      carrierFailCount: 0, lastCarrierQueryAt: '', consolidationId: '',
      supplierShipmentId: 'demo_ss_1', finalVerified: false, importSource: 'manual',
      remark: '虚构演示在途包裹（第1站已确认，第2站待确认）',
      createdDate: dAgo(2), createdAt: stamp(dAgo(2)), createdBy: adminName,
      logs: [
        { id: 'demo_ip1_log1', action: 'create', operator: adminName, at: stamp(dAgo(2)), note: `登记包裹 DEMO-TRK-0001（关联采购单 ${po4No}）` },
        { id: 'demo_ip1_log2', action: 'confirm', operator: adminName, at: stamp(dAgo(1)), note: '示例-园区中转站已确认实收2件' },
      ],
    },
  ];
  const carrier=suppliers[0];
  const batch={id:'demo_cons_1',code:'DEMO-HB-01',masterTrackingNo:'DEMO-MASTER-01',mode:'Air',carrier:carrier.name,
    parcelIds:['demo_ip_1'],verifiedMap:{},status:'已合并',createdAt:stamp(dAgo(1)),createdBy:adminName,logs:[],routeSteps:[]};
  const parcelConsolidations=includeReceiptFreight?[batch]:[];
  if(includeReceiptFreight)Object.assign(inboundParcels[0],{consolidationId:batch.id,consolidationCode:batch.code});
  const input={reference:'DEMO-FWD-01',sheet:'Demo',headers:['Tracking','kg','Amount'],rows:[['DEMO-TRK-0001','11.2','22.40']],numbers:[2],
    map:{tracking:0,kg:1,amount:2},rule:{carrierId:carrier.id,mode:batch.mode,currency:'CNY',level:'parcel',basis:'kg',price:'2',minimum:'0',precision:2,rounding:'nearest',kgTol:'0',cbmTol:'0',amountTol:'0'}};
  const result=require('./parcel-statement').compare(batch,inboundParcels,input,msg=>{throw Error(msg);});
  const snapshot={result,orders:['demo_po_4'],carrier:carrier.name,code:batch.code,master:batch.masterTrackingNo};
  const parcelStatements=[{id:'demo_statement_1',batchId:batch.id,version:1,input,...snapshot,by:adminName,operatorId:adminUserId,at:stamp(dAgo(1)),
    stamp:require('node:crypto').createHash('sha256').update(JSON.stringify([input,snapshot])).digest('hex')}];

  // Deliveries
  const deliveries = [
    {
      id: 'demo_deliv_1', no: tagNo('SH', 1), date: dSo2, mode: '门店派送', driver: '示例-配送司机', phone: '13800001099',
      party: '示例-青蓝智能装备厂', customerId: 'demo_c2', srcType: 'sales', srcId: 'demo_so_2', srcNo: so2No,
      address: '示例市经开区工业大道28号', amount: 60, paid: true, status: '已完成', note: '虚构送货记录示例', createdAt: dSo2,
    },
  ];

  // HR & Payroll (exact salary total = sum of employees)
  const salaryTotal = employees.reduce((s, e) => s + e.salary, 0);
  const attendance = [
    { id: 'demo_att_1', employeeId: 'demo_e1', date: td, status: '正常', hours: 8, remark: '考勤示例', createdAt: td },
    { id: 'demo_att_2', employeeId: 'demo_e3', date: td, status: '正常', hours: 8, remark: '考勤示例', createdAt: td },
  ];
  const leaves = [
    { id: 'demo_leave_1', employeeId: 'demo_e2', type: '年假', startDate: dFwd(3), endDate: dFwd(4), days: 2, status: '待审批', reason: '虚构请假审批示例', createdAt: td },
  ];
  const payrolls = [
    {
      id: 'demo_pay_1', month: ym, date: dPay, status: '已发放', total: salaryTotal,
      items: employees.map(e => ({ employeeId: e.id, name: e.name, dept: e.dept, base: e.salary, bonus: 0, deduct: 0, net: e.salary })),
      remark: `${ym} 虚构演示工资表（金额与财务支出对平）`, createdAt: dPay,
    },
  ];

  // Finance (strictly linked to demo accounts, orders, advances & transfers)
  const dAdv1 = inMonth(3);
  const adv1No = tagNo('YJ', 1);
  const finance = [
    { id: 'demo_fin_po1', date: dPo1, type: 'expense', category: '采购付款', amount: 6200, method: '银行转账', account: 'demo_acct_bank', ref: po1No, note: '示例采购单全额付款' },
    { id: 'demo_fin_po2', date: dPo2, type: 'expense', category: '采购付款', amount: 500, method: '银行转账', account: 'demo_acct_bank', ref: po2No, note: '示例采购单首付款（尚欠700）' },
    { id: 'demo_fin_pret1', date: dPret1, type: 'income', category: '采购退款', amount: 300, method: '银行转账', account: 'demo_acct_bank', ref: pret1No, note: '示例采购退货退款' },
    { id: 'demo_fin_so1', date: dSo1, type: 'income', category: '销售收款', amount: 5600, method: '银行转账', account: 'demo_acct_bank', ref: so1No, note: '示例销售单全额收款' },
    { id: 'demo_fin_so2', date: dSo2, type: 'income', category: '销售收款', amount: 1000, method: '银行转账', account: 'demo_acct_bank', ref: so2No, note: '示例销售单首付款（应收余款1076）' },
    { id: 'demo_fin_sret1', date: dSret1, type: 'expense', category: '销售退款', amount: 120, method: '银行转账', account: 'demo_acct_bank', ref: sret1No, note: '示例销售退货退款' },
    { id: 'demo_fin_rent', date: dRent, type: 'expense', category: '房租', amount: 8000, method: '银行转账', account: 'demo_acct_bank', ref: '', note: `${ym} 虚构办公场地租金` },
    { id: 'demo_fin_salary', date: dPay, type: 'expense', category: '工资', amount: salaryTotal, method: '银行转账', account: 'demo_acct_bank', ref: `demo_pay_1`, note: `${ym} 虚构工资发放（与工资表对平）` },
    { id: 'demo_fin_util', date: dUtil, type: 'expense', category: '水电', amount: 1200, method: '银行转账', account: 'demo_acct_bank', ref: '', note: `${ym} 虚构水电费用` },
    { id: 'demo_fin_exp1', date: dExp1, type: 'expense', category: '差旅', amount: 650, method: '现金', account: 'demo_acct_cash', exp: 'demo_exp_1', ref: tagNo('BX', 1), note: '已报销差旅费示例' },
    { id: 'demo_fin_adv1', date: dAdv1, type: 'expense', category: '备用金发放', nonExpense: true, amount: 2000, method: '银行转账', account: 'demo_acct_bank', ref: adv1No, note: '备用金发放 · 示例-张经理：示例员工备用金', operator: adminName },
    { id: 'demo_fin_rep1', date: dRep1, type: 'income', category: '维修收款', amount: 380, method: '银行转账', account: 'demo_acct_bank', ref: rep1No, currency: 'CNY', storeId: 'w1', note: '示例维修工单收款' },
    { id: 'demo_fin_open_ar1', date: dGl4, type: 'income', category: '销售收款', amount: 1200, method: '银行转账', account: 'demo_acct_bank', ref: '期初应收余额', currency: 'CNY', storeId: 'w1', partyType: 'customer', partyId: 'demo_c2', partyName: '示例-青蓝智能装备厂', note: '示例-青蓝智能装备厂期初应收部分核销（原3000元，核销1200元，余1800元）' },
    { id: 'demo_fin_open_ap1', date: dGl4, type: 'expense', category: '采购付款', amount: 800, method: '银行转账', account: 'demo_acct_bank', ref: '期初应付余额', currency: 'CNY', storeId: 'w1', partyType: 'supplier', partyId: 'demo_s2', partyName: '示例-恒达化工原料供应', note: '示例-恒达化工原料供应期初应付部分核销（原2000元，核销800元，余1200元）' },
  ];
  const acctTransfers = [
    { id: 'demo_xfer_1', date: dGl4, from: 'demo_acct_bank', to: 'demo_acct_cash', amount: 3000, note: '示例-对公银行取现补充备用现金', operator: adminName },
  ];
  // Reconciled customer receipt allocation (reuses demo_fin_so1 & demo_so_1; zero double-counting)
  const partyPayments = [
    {
      id: 'demo_pp_1', partyType: 'customer', partyId: 'demo_c1', partyName: '示例-星河机电有限公司',
      amount: 5600, currency: 'CNY', date: dSo1, account: 'demo_acct_bank', method: '银行转账',
      note: '示例-星河机电销售单货款核销（关联 demo_so_1）', financeId: 'demo_fin_so1', storeId: 'w1',
      appliedOrderId: 'demo_so_1', appliedOrderNo: so1No,
      appliedOrders: [{ orderId: 'demo_so_1', no: so1No, amount: 5600, date: dSo1 }],
      creator: adminName, createdAt: stamp(dSo1),
    },
    {
      id: 'demo_pp_open_ar1', partyType: 'customer', partyId: 'demo_c2', partyName: '示例-青蓝智能装备厂',
      amount: 1200, currency: 'CNY', date: dGl4, account: 'demo_acct_bank', method: '银行转账',
      note: '示例-青蓝智能装备厂期初应收部分核销（原期初3000元，余1800元）', financeId: 'demo_fin_open_ar1', storeId: 'w1',
      appliedOrders: [{ id: 'demo_oa_ar1', targetType: 'opening', no: '期初应收余额', amount: 1200, date: dGl4, operator: adminName, at: stamp(dGl4) }],
      allocEvents: [{ id: 'demo_oae_ar1', action: 'apply', allocId: 'demo_oa_ar1', targetType: 'opening', no: '期初应收余额', amount: 1200, date: dGl4, operator: adminName, at: stamp(dGl4) }],
      creator: adminName, createdAt: stamp(dGl4),
    },
    {
      id: 'demo_pp_open_ap1', partyType: 'supplier', partyId: 'demo_s2', partyName: '示例-恒达化工原料供应',
      amount: 800, currency: 'CNY', date: dGl4, account: 'demo_acct_bank', method: '银行转账',
      note: '示例-恒达化工原料供应期初应付部分核销（原期初2000元，余1200元）', financeId: 'demo_fin_open_ap1', storeId: 'w1',
      appliedOrders: [{ id: 'demo_oa_ap1', targetType: 'opening', no: '期初应付余额', amount: 800, date: dGl4, operator: adminName, at: stamp(dGl4) }],
      allocEvents: [{ id: 'demo_oae_ap1', action: 'apply', allocId: 'demo_oa_ap1', targetType: 'opening', no: '期初应付余额', amount: 800, date: dGl4, operator: adminName, at: stamp(dGl4) }],
      creator: adminName, createdAt: stamp(dGl4),
    },
  ];
  // Reconciled zero-delta landed cost confirmation (estimated == actual; keeps demo_po_1 & GL untouched)
  const landedCostAdjustments = [
    {
      id: 'demo_lca_1', no: tagNo('LC', 1), status: '正常', isReversal: false,
      postingSeq: 1, prevAdjId: '', prevPoVersion: 0, poVersion: 1,
      prevTargetCents: 0, targetCents: 0,
      date: dPo1, purchaseId: 'demo_po_1', purchaseNo: po1No, batchId: 'demo_pb_1', storeId: 'w1', wh: 'w1',
      receiptDocIds: ['demo_sd_po1'], receiptWhs: ['w1'], receiptStoreIds: ['w1'],
      estimatedFreight: 0, actualFreight: 0, delta: 0, pendingDelta: 0,
      inventoryDelta: 0, cogsDelta: 0, cogsAllocations: [],
      note: '示例-实际运费与预估一致（差额0元，不改变库存成本）',
      creator: adminName, creatorId: adminUserId, createdAt: stamp(dPo1),
      lines: [
        { lineId: 'demo_po1_l1', productId: 'demo_p1', sku: 'DEMO-J0001', name: '示例-高精度轴承 M10', wh: 'w1', storeId: 'w1', receiptDocId: 'demo_sd_po1', receiptDocNo: sdPo1No, receivedQty: 50, unsoldQty: 50, soldQty: 0, delta: 0, inventoryDelta: 0, cogsDelta: 0, invCents: 0, cogsCents: 0, prevCost: 60, newCost: 60, layerDeltas: [] },
        { lineId: 'demo_po1_l2', productId: 'demo_p2', sku: 'DEMO-J0002', name: '示例-伺服驱动模块 S200', wh: 'w1', storeId: 'w1', receiptDocId: 'demo_sd_po1', receiptDocNo: sdPo1No, receivedQty: 4, unsoldQty: 4, soldQty: 0, delta: 0, inventoryDelta: 0, cogsDelta: 0, invCents: 0, cogsCents: 0, prevCost: 800, newCost: 800, layerDeltas: [] },
      ],
    },
  ];
  const bankStatements = [
    {
      id: 'demo_bs_1', currency: 'CNY', account: 'demo_acct_bank', name: '示例-对公银行对账单',
      creatorId: adminUserId, createdAt: stamp(td), version: 1,
      rows: [
        { id: 'demo_bsr_1', externalId: 'DEMO-BNK-0001', date: dSo1, type: 'income', amountCents: 560000, note: '示例-星河机电货款', matches: ['demo_fin_so1'], status: '已勾对', checkedBy: adminUserId },
        { id: 'demo_bsr_2', externalId: 'DEMO-BNK-0002', date: dPo1, type: 'expense', amountCents: 620000, note: '示例-华光精密货款（待匹配体验）', matches: [], status: '未匹配' },
      ],
    },
  ];

  // Invoices, Expenses, Advances, Fixed Assets
  const invoices = [
    { id: 'demo_inv_in_1', dir: 'in', no: 'DEMO-FP-IN-001', date: dPo1, partyType: 'supplier', partyId: 'demo_s1', partyName: '示例-华光精密制造有限公司', refNo: po1No, amount: 6200, taxRate: 13, taxAmount: 713.27, status: '已收票', remark: '虚构进项发票示例', createdAt: dPo1 },
    { id: 'demo_inv_out_1', dir: 'out', no: 'DEMO-FP-OUT-001', date: dSo1, partyType: 'customer', partyId: 'demo_c1', partyName: '示例-星河机电有限公司', refNo: so1No, amount: 5600, taxRate: 13, taxAmount: 644.25, status: '已开票', remark: '虚构销项发票示例', createdAt: dSo1 },
  ];
  const expenses = [
    {
      id: 'demo_exp_1', no: tagNo('BX', 1), date: dExp1, employeeId: 'demo_e1', applicant: '示例-张经理',
      creatorId: adminUserId, dept: '销售部', category: '差旅', amount: 650, status: '已付款',
      reason: '拜访示例客户差旅费', financeId: 'demo_fin_exp1', createdAt: dExp1,
      lines: [{ category: '差旅', amount: 650, date: dExp1, note: '拜访示例客户差旅费' }],
    },
    {
      id: 'demo_exp_2', no: tagNo('BX', 2), date: dExp2, employeeId: 'demo_e3', applicant: '示例-赵仓管',
      creatorId: adminUserId, dept: '仓储部', category: '办公费', amount: 320, status: '待审批',
      reason: '采购仓库打印标签纸（待审批示例）', createdAt: dExp2,
      lines: [{ category: '办公费', amount: 320, date: dExp2, note: '采购仓库打印标签纸（待审批示例）' }],
    },
  ];
  const advances = [
    {
      id: 'demo_adv_1', no: adv1No, date: dAdv1, payDate: dAdv1, employeeId: 'demo_e1', applicant: '示例-张经理',
      applicantUserId: adminUserId, creatorId: adminUserId, dept: '销售部',
      amount: 2000, used: 0, returned: 0, repaid: 0, status: '已发放',
      account: 'demo_acct_bank', payFinanceId: 'demo_fin_adv1', payer: adminName, paidAt: stamp(dAdv1),
      purpose: '示例员工备用金', reason: '示例员工备用金', createdAt: dAdv1,
    },
  ];
  const fixedAssets = [
    { id: 'demo_fa_1', no: 'FA-DEMO-001', code: 'DEMO-FA-001', name: '示例-CNC检测平台', category: '生产设备', buyDate: monthStart, origValue: 36000, salvageRate: 5, lifeMonths: 60, accumDep: 3000, netValue: 33000, depMonths: [], status: '使用中', dept: '生产部', note: '虚构固定资产示例；账面既有累计折旧属于期初迁入的历史累计折旧，购置日期仅用于示例期初起算，不代表历史原始购置日期', createdAt: monthStart },
  ];

  // GL Accounting (Passes accounting.js validateRestore & matches real accounting.js recognition rules!)
  // Opening balances at monthStart carry forward all strictly pre-monthStart history:
  //   1002 Bank: 200000 + (-6200 -500 +300 +5600 +1000 -120) = 200080.00
  //   1001 Cash: 10000.00
  //   1405 Inventory: sum(activeCostLayers.qty * unit) = 20719.00 (exact 8-SKU endingValue & AVG===FIFO)
  //   1122 AR: 3000 (demo_c2 open) + 1076 (demo_so_2 shipped unpaid) = 4076.00
  //        (NOTE: grain sale demo_grain_2 ¥560 & repair demo_rep_2 ¥180 are cash-basis in accounting.js:415
  //         and recognized into 6001 upon receipt — intentionally NOT pre-accrued in 1122!)
  //   1601 Fixed Assets: 36000.00 (demo_fa_1 origValue)
  //   1602 Accum. Depreciation: Cr 3000.00 (demo_fa_1 accumDep; net fixed assets = 33000.00)
  //   2202 AP: 2000 (demo_s2 open) + 700 (demo_po_2) + 2400 (demo_grain_1) = 5100.00
  //   4001 Opening Equity: (200080 + 10000 + 20719 + 4076 + 36000) - (3000 + 5100) = 262775.00
  const glOpenBankCents = Math.round((200000 - 6200 - 500 + 300 + 5600 + 1000 - 120) * 100);
  const glOpenCashCents = 1000000;
  const glOpenInvCents = Math.round(activeCostLayers.reduce((s, cl) => s + cl.qty * cl.unit, 0) * 100);
  const glOpenArCents = Math.round((3000 + 1076) * 100);
  const glOpenFaCents = Math.round(fixedAssets.reduce((s, a) => s + (Number(a.origValue) || 0), 0) * 100);
  const glOpenDepCents = Math.round(fixedAssets.reduce((s, a) => s + (Number(a.accumDep) || 0), 0) * 100);
  const glOpenApCents = Math.round((2000 + 700 + 2400) * 100);
  const glOpenEqCents = glOpenBankCents + glOpenCashCents + glOpenInvCents + glOpenArCents + glOpenFaCents - glOpenDepCents - glOpenApCents;
  const glBookId = 'demo_gl_book_1';
  const glPeriodId = 'demo_gl_per_1';
  const glRules = Object.fromEntries(Object.entries(GL_DEFAULT_RULES).map(([k, v]) => [k, v[0]]));
  const glBooks = [
    {
      id: glBookId, code: 'primary', name: '示例-主核算账簿', standard: 'small', currency: 'CNY',
      startDate: monthStart, independentReview: false, legacyPolicy: 'review', enabled: true, version: 1,
      rules: glRules, categoryMap: {}, accountMap: {},
      openingBalances: {
        '1002': { debitCents: glOpenBankCents, creditCents: 0 },
        '1001': { debitCents: glOpenCashCents, creditCents: 0 },
        '1405': { debitCents: glOpenInvCents, creditCents: 0 },
        '1122': { debitCents: glOpenArCents, creditCents: 0 },
        '1601': { debitCents: glOpenFaCents, creditCents: 0 },
        '1602': { debitCents: 0, creditCents: glOpenDepCents },
        '2202': { debitCents: 0, creditCents: glOpenApCents },
        '4001': { debitCents: 0, creditCents: glOpenEqCents },
      },
    },
  ];
  const glSubjects = [];
  const seededSubj = new Set();
  for (const [role, [code, name]] of Object.entries(GL_DEFAULT_RULES)) {
    seededSubj.add(code);
    glSubjects.push({ id: `demo_gls_${code}`, bookId: glBookId, code, name, role, enabled: true, parentCode: '', requiredAux: [], version: 1 });
  }
  for (const [code, name, role] of GL_SMALL_EXTRAS) {
    if (seededSubj.has(code)) continue;
    seededSubj.add(code);
    glSubjects.push({ id: `demo_gls_${code}`, bookId: glBookId, code, name, role, enabled: true, parentCode: '', requiredAux: [], version: 1 });
  }
  const glPeriods = [
    { id: glPeriodId, bookId: glBookId, name: ym, start: monthStart, end: monthEnd, status: 'open', version: 1 },
  ];
  const glLine = (id, subjectCode, subjectName, debitCents, creditCents, summary, aux = {}) => ({
    id, subjectCode, subjectName, debitCents, creditCents, summary, aux,
  });
  const glVouchers = [
    {
      id: 'demo_glv_rent', bookId: glBookId, periodId: glPeriodId, date: dRent, originalDate: dRent,
      no: tagNo('JV', 1), kind: 'business', sourceKey: 'finance:demo_fin_rent', sourceEventId: '', ruleVersion: 1,
      exchangeRate: null, currency: 'CNY', status: 'posted', version: 1,
      summary: '示例房租支出', creatorId: adminUserId, at: stamp(dRent),
      lines: [
        glLine('demo_gll_rent_a', '6602', '管理费用', 800000, 0, '房租'),
        glLine('demo_gll_rent_b', '1002', '银行存款', 0, 800000, '房租', { accountId: 'demo_acct_bank' }),
      ],
    },
    {
      id: 'demo_glv_salary', bookId: glBookId, periodId: glPeriodId, date: dPay, originalDate: dPay,
      no: tagNo('JV', 2), kind: 'business', sourceKey: 'finance:demo_fin_salary', sourceEventId: '', ruleVersion: 1,
      exchangeRate: null, currency: 'CNY', status: 'posted', version: 1,
      summary: '示例工资发放', creatorId: adminUserId, at: stamp(dPay),
      lines: [
        glLine('demo_gll_sal_a', '6602', '管理费用', salaryTotal * 100, 0, '工资'),
        glLine('demo_gll_sal_b', '1002', '银行存款', 0, salaryTotal * 100, '工资', { accountId: 'demo_acct_bank' }),
      ],
    },
    {
      id: 'demo_glv_util', bookId: glBookId, periodId: glPeriodId, date: dUtil, originalDate: dUtil,
      no: tagNo('JV', 3), kind: 'business', sourceKey: 'finance:demo_fin_util', sourceEventId: '', ruleVersion: 1,
      exchangeRate: null, currency: 'CNY', status: 'posted', version: 1,
      summary: '示例水电支出', creatorId: adminUserId, at: stamp(dUtil),
      lines: [
        glLine('demo_gll_util_a', '6602', '管理费用', 120000, 0, '水电'),
        glLine('demo_gll_util_b', '1002', '银行存款', 0, 120000, '水电', { accountId: 'demo_acct_bank' }),
      ],
    },
    {
      id: 'demo_glv_exp_acc', bookId: glBookId, periodId: glPeriodId, date: dExp1, originalDate: dExp1,
      no: tagNo('JV', 4), kind: 'business', sourceKey: 'expenses:demo_exp_1', sourceEventId: '', ruleVersion: 1,
      exchangeRate: null, currency: 'CNY', status: 'posted', version: 1,
      summary: '示例差旅报销计提', creatorId: adminUserId, at: stamp(dExp1),
      lines: [
        glLine('demo_gll_expa_1', '6602', '管理费用', 65000, 0, tagNo('BX', 1)),
        glLine('demo_gll_expa_2', '2241', '其他应付款', 0, 65000, tagNo('BX', 1)),
      ],
    },
    {
      id: 'demo_glv_exp_pay', bookId: glBookId, periodId: glPeriodId, date: dExp1, originalDate: dExp1,
      no: tagNo('JV', 5), kind: 'business', sourceKey: 'finance:demo_fin_exp1', sourceEventId: '', ruleVersion: 1,
      exchangeRate: null, currency: 'CNY', status: 'posted', version: 1,
      summary: '示例差旅报销现金付款', creatorId: adminUserId, at: stamp(dExp1),
      lines: [
        glLine('demo_gll_expp_1', '2241', '其他应付款', 65000, 0, '差旅'),
        glLine('demo_gll_expp_2', '1001', '库存现金', 0, 65000, '差旅', { accountId: 'demo_acct_cash' }),
      ],
    },
    {
      id: 'demo_glv_adv', bookId: glBookId, periodId: glPeriodId, date: dAdv1, originalDate: dAdv1,
      no: tagNo('JV', 6), kind: 'business', sourceKey: 'finance:demo_fin_adv1', sourceEventId: '', ruleVersion: 1,
      exchangeRate: null, currency: 'CNY', status: 'posted', version: 1,
      summary: '示例备用金发放', creatorId: adminUserId, at: stamp(dAdv1),
      lines: [
        glLine('demo_gll_adv_1', '1221', '备用金', 200000, 0, '备用金发放'),
        glLine('demo_gll_adv_2', '1002', '银行存款', 0, 200000, '备用金发放', { accountId: 'demo_acct_bank' }),
      ],
    },
    {
      id: 'demo_glv_7', bookId: glBookId, periodId: glPeriodId, date: dGl4, originalDate: dGl4,
      no: tagNo('JV', 7), kind: 'business', sourceKey: 'acctTransfers:demo_xfer_1', sourceEventId: '', ruleVersion: 1,
      exchangeRate: null, currency: 'CNY', status: 'posted', version: 1,
      summary: '示例对公银行取现补充备用现金（内部划转）', creatorId: adminUserId, at: stamp(dGl4),
      lines: [
        glLine('demo_gll_7a', '1001', '库存现金', 300000, 0, '取现补充备用现金', { accountId: 'demo_acct_cash' }),
        glLine('demo_gll_7b', '1002', '银行存款', 0, 300000, '银行账户转出现金', { accountId: 'demo_acct_bank' }),
      ],
    },
    {
      id: 'demo_glv_8', bookId: glBookId, periodId: glPeriodId, date: dRep1, originalDate: dRep1,
      no: tagNo('JV', 8), kind: 'business', sourceKey: 'finance:demo_fin_rep1', sourceEventId: '', ruleVersion: 1,
      exchangeRate: null, currency: 'CNY', status: 'posted', version: 1,
      summary: '示例维修工单收款确认收入', creatorId: adminUserId, at: stamp(dRep1),
      lines: [
        glLine('demo_gll_8a', '1002', '银行存款', 38000, 0, '维修收款', { accountId: 'demo_acct_bank' }),
        glLine('demo_gll_8b', '6001', '销售收入', 0, 38000, '维修收款'),
      ],
    },
    {
      id: 'demo_glv_open_ar_fin', bookId: glBookId, periodId: glPeriodId, date: dGl4, originalDate: dGl4,
      no: tagNo('JV', 9), kind: 'business', sourceKey: 'finance:demo_fin_open_ar1', sourceEventId: '', ruleVersion: 1,
      exchangeRate: null, currency: 'CNY', status: 'posted', version: 1,
      summary: '示例期初应收核销收款（预收暂记）', creatorId: adminUserId, at: stamp(dGl4),
      lines: [
        glLine('demo_gll_oar_f1', '1002', '银行存款', 120000, 0, '销售收款', { accountId: 'demo_acct_bank' }),
        glLine('demo_gll_oar_f2', '2203', '预收账款', 0, 120000, '销售收款', { customerId: 'demo_c2' }),
      ],
    },
    {
      id: 'demo_glv_open_ar_pp', bookId: glBookId, periodId: glPeriodId, date: dGl4, originalDate: dGl4,
      no: tagNo('JV', 10), kind: 'business', sourceKey: 'partyPayments:demo_pp_open_ar1:evt:demo_oae_ar1', sourceEventId: '', ruleVersion: 1,
      exchangeRate: null, currency: 'CNY', status: 'posted', version: 1,
      summary: '示例核销青蓝智能期初应收1200元', creatorId: adminUserId, at: stamp(dGl4),
      lines: [
        glLine('demo_gll_oar_p1', '2203', '预收账款', 120000, 0, '期初应收核销', { customerId: 'demo_c2' }),
        glLine('demo_gll_oar_p2', '1122', '应收账款', 0, 120000, '期初应收核销', { customerId: 'demo_c2' }),
      ],
    },
    {
      id: 'demo_glv_open_ap_fin', bookId: glBookId, periodId: glPeriodId, date: dGl4, originalDate: dGl4,
      no: tagNo('JV', 11), kind: 'business', sourceKey: 'finance:demo_fin_open_ap1', sourceEventId: '', ruleVersion: 1,
      exchangeRate: null, currency: 'CNY', status: 'posted', version: 1,
      summary: '示例期初应付核销付款（预付暂记）', creatorId: adminUserId, at: stamp(dGl4),
      lines: [
        glLine('demo_gll_oap_f1', '1123', '预付账款', 80000, 0, '采购付款', { supplierId: 'demo_s2' }),
        glLine('demo_gll_oap_f2', '1002', '银行存款', 0, 80000, '采购付款', { accountId: 'demo_acct_bank' }),
      ],
    },
    {
      id: 'demo_glv_open_ap_pp', bookId: glBookId, periodId: glPeriodId, date: dGl4, originalDate: dGl4,
      no: tagNo('JV', 12), kind: 'business', sourceKey: 'partyPayments:demo_pp_open_ap1:evt:demo_oae_ap1', sourceEventId: '', ruleVersion: 1,
      exchangeRate: null, currency: 'CNY', status: 'posted', version: 1,
      summary: '示例核销恒达化工期初应付800元', creatorId: adminUserId, at: stamp(dGl4),
      lines: [
        glLine('demo_gll_oap_p1', '2202', '应付账款', 80000, 0, '期初应付核销', { supplierId: 'demo_s2' }),
        glLine('demo_gll_oap_p2', '1123', '预付账款', 0, 80000, '期初应付核销', { supplierId: 'demo_s2' }),
      ],
    },
  ];

  // Fictional 2-page PDF fixture for immediate built-in viewer demo (offline, zero external calls)
  const demoPdfBuf = buildDemoPdfBuffer();
  const demoPdfB64 = demoPdfBuf.toString('base64');
  const demoPdfSize = demoPdfBuf.length;
  const sampleQuote=buildDemoPdfBuffer(true);
  const documentFiles = [
    ...includeReceiptFreight?[{id:'demo_quote_1',col:'suppliers',recordId:carrier.id,by:adminUserId,uploaderName:adminName,at:stamp(dSo1),
      quote:{title:'DEMO-Q1',date:dSo1,note:'Demo'},name:'DEMO-Q1.pdf',mime:'application/pdf',size:sampleQuote.length}]:[],
    {
      id: 'demo_docf_1', col: 'sales', recordId: 'demo_so_1',
      by: adminUserId, uploaderName: adminName, at: stamp(dSo1),
      name: '示例-虚构演示销售单据附件（2页）.pdf', mime: 'application/pdf', size: demoPdfSize,
    },
  ];

  // Contracts & Templates
  const contractTpls = [
    {
      id: 'demo_ctpl_1', name: '示例-标准销售合同模板', kind: '销售合同', bodyFormat: 'text',
      body: '甲方（需方）：{{buyerName}}\n税号：{{buyerTaxNo}}  开户行：{{buyerBankName}}  账号：{{buyerBankAccount}}\n乙方（供方）：{{sellerName}}\n税号：{{sellerTaxNo}}  开户行：{{sellerBankName}}  账号：{{sellerBankAccount}}\n合同编号：{{no}}  签订日期：{{date}}\n交货时间：{{deliveryTerm}}\n\n一、商品明细\n{{itemsTable}}\n\n二、合同金额\n含税合计：{{amountFormatted}}（大写：{{amountUpper}}）\n\n注：本合同为系统自带虚构演示模板，含通用合同变量示例。',
      layout: { paper: 'A4', title: '销售合同（示例）', signBlock: { enabled: true, title: '双方签章信息' } },
      createdAt: dInit,
    },
    {
      id: 'demo_ctpl_2', name: '示例-标准采购合同模板', kind: '采购合同', bodyFormat: 'text',
      body: '需方：{{buyerName}}\n税号：{{buyerTaxNo}}\n供方：{{sellerName}}\n税号：{{sellerTaxNo}}  开户行：{{sellerBankName}}  账号：{{sellerBankAccount}}\n合同编号：{{no}}  签订日期：{{date}}\n交货时间：{{deliveryTerm}}\n\n一、采购明细\n{{itemsTable}}\n\n二、合同金额\n含税合计：{{amountFormatted}}（大写：{{amountUpper}}）\n\n注：本合同为系统自带虚构演示模板。',
      layout: { paper: 'A4', title: '采购合同（示例）', signBlock: { enabled: true, title: '双方签章信息' } },
      createdAt: dInit,
    },
  ];
  const contracts = [
    {
      id: 'demo_ct_1', no: tagNo('HT', 1), title: '示例-星河机电设备销售合同', kind: '销售合同', category: '销售合同', timing: 'after',
      tplId: 'demo_ctpl_1', orderKind: 'sales', orderId: 'demo_so_1', orderNo: so1No,
      partyType: 'customer', partyId: 'demo_c1', partyName: '示例-星河机电有限公司', date: dSo1,
      amount: 5600, deliveryTerm: '收到款项后3个工作日', status: '执行中', contentFormat: 'text',
      files: [{ key: 'demopdf1', name: '示例-虚构演示合同附件（2页）.pdf', mime: 'application/pdf', size: demoPdfSize }],
      content: `甲方（需方）：示例-星河机电有限公司\n乙方（供方）：${DEMO_COMPANY_DISPLAY}\n关联订单：${so1No}\n含税金额：¥5,600.00（伍仟陆佰元整）\n说明：虚构演示合同记录，不产生真实法律效力。`,
      note: '关联 demo_so_1（金额对平）', createdAt: dSo1,
    },
    {
      id: 'demo_ct_2', no: tagNo('HT', 2), title: '示例-华光精密物料采购合同', kind: '采购合同', category: '采购合同', timing: 'after',
      tplId: 'demo_ctpl_2', orderKind: 'purchase', orderId: 'demo_po_1', orderNo: po1No,
      partyType: 'supplier', partyId: 'demo_s1', partyName: '示例-华光精密制造有限公司', date: dPo1,
      amount: 6200, deliveryTerm: '下单后5日内送达主仓', status: '已完成', contentFormat: 'text',
      content: `需方：${DEMO_COMPANY_DISPLAY}\n供方：示例-华光精密制造有限公司\n关联采购单：${po1No}\n含税金额：¥6,200.00（陆仟贰佰元整）\n说明：虚构演示采购合同记录。`,
      note: '关联 demo_po_1（金额对平）', createdAt: dPo1,
    },
  ];

  // Projects & PM Tables (passes pmRestore!)
  const projects = [
    {
      id: 'demo_proj_1', no: 'PRJ-DEMO-001', name: '示例-产线自动化改造项目',
      customerId: 'demo_c3', customerName: '示例-远景工程建设公司',
      managerId: adminUserId, status: '进行中', progress: 50,
      budget: 50000, budgetCents: 5000000, startDate: dAgo(30), endDate: dFwd(30),
      pmVersion: 1, remark: '虚构演示项目（关联生产订单与任务）', createdAt: dAgo(30),
    },
  ];
  const pmTables = {
    members: [
      { id: 'demo_pm_m1', projectId: 'demo_proj_1', userId: adminUserId, name: adminName, role: 'manager', joinedAt: stamp(dAgo(30)) },
    ],
    tasks: [
      { id: 'demo_pm_t1', projectId: 'demo_proj_1', name: '示例-需求确认与图纸评审', status: '已完成', progress: 100, startDate: dAgo(28), endDate: dAgo(20), plannedMinutes: 480, assigneeId: adminUserId, version: 1, creatorId: adminUserId },
      { id: 'demo_pm_t2', projectId: 'demo_proj_1', name: '示例-控制箱装配与联调', status: '进行中', progress: 50, startDate: dAgo(15), endDate: dFwd(10), plannedMinutes: 960, assigneeId: adminUserId, productId: 'demo_p5', version: 1, creatorId: adminUserId },
      { id: 'demo_pm_t3', projectId: 'demo_proj_1', name: '示例-现场验收与交付', status: '未开始', progress: 0, startDate: dFwd(11), endDate: dFwd(25), plannedMinutes: 480, assigneeId: adminUserId, version: 1, creatorId: adminUserId },
    ],
    dependencies: [],
    baselines: [],
    links: [],
    approvals: [],
    requests: [],
    worklogs: [
      { id: 'demo_pm_wl1', projectId: 'demo_proj_1', taskId: 'demo_pm_t1', workerId: 'demo_e5', workerName: '示例-钱技师', date: dAgo(22), minutes: 480, rateCents: 5000, amountCents: 40000, status: '已批准', note: '虚构工时示例' },
    ],
    allocations: [],
    cost_events: [],
    cost_entries: [
      { id: 'demo_pm_ce1', projectId: 'demo_proj_1', category: '材料成本', date: dProd1, amountCents: 186400, ref: prod1No, note: '关联示例生产领料' },
    ],
    documents: [],
    document_versions: [],
    file_objects: [],
    reservations: [],
    conversion_jobs: [],
    uploads: [],
    resources: [],
    business_allocations: [],
  };

  // Engineering & Repairs
  const engJobs = [
    {
      id: 'demo_eng_1', no: tagNo('GC', 1), name: '示例-车间配电安装工程',
      customerId: 'demo_c3', customerName: '示例-远景工程建设公司',
      date: dAgo(16), amount: 28000, settled: 10000, status: '施工中',
      remark: '虚构工程结算示例', createdAt: dAgo(16),
    },
  ];
  const repairOrders = [
    {
      id: 'demo_rep_1', no: rep1No, customerId: 'demo_c1', customerName: '示例-星河机电有限公司',
      deviceName: '示例-伺服控制器 S200', faultDesc: '示例-风扇异响', date: dRep1,
      status: '已完成', parts: [], partsTotal: 0,
      serviceItems: [{ name: '示例-设备检修服务', amount: 380 }], serviceTotal: 380,
      laborFee: 0, otherFee: 0, totalAmount: 380, paid: 380,
      currency: 'CNY', wh: 'w1', storeId: 'w1', technician: '示例-钱技师',
      remark: '虚构维修工单示例', createdAt: dRep1,
    },
    {
      id: 'demo_rep_2', no: rep2No, customerId: 'demo_c2', customerName: '示例-青蓝智能装备厂',
      deviceName: '示例-红外测温仪 IR-88', faultDesc: '示例-校准偏差', date: dRep2,
      status: '维修中', parts: [], partsTotal: 0,
      serviceItems: [{ name: '示例-传感器校准', amount: 180 }], serviceTotal: 180,
      laborFee: 0, otherFee: 0, totalAmount: 180, paid: 0,
      currency: 'CNY', wh: 'w1', storeId: 'w1', technician: '示例-钱技师',
      remark: '虚构进行中维修单；现行维修工单自动入总账在实际收款时确认收入，经营未收款项仍真实列示，不能与总账应收账款（1122）直接相加比较', createdAt: dRep2,
    },
  ];

  // Agri / Grain
  const grainVehicles = [
    { id: 'demo_gv_1', plateNo: '示例A·00001', driverName: '示例-司机甲', driverPhone: '13800004001', feeMode: '按趟', defaultFee: 200, remark: '虚构演示粮车', createdAt: dInit },
  ];
  const grainDocs = [
    {
      id: 'demo_grain_1', no: grain1No, dir: 'in', date: dGrain1,
      partyType: 'supplier', partyId: 'demo_s3', farmerName: '示例-丰年农业合作社', farmerPhone: '13800002003',
      productId: 'demo_p7', productName: '示例-示范区优质小麦', wh: 'w1', storeId: 'w1',
      weightUnit: 'kg', unit: 'kg', priceUnit: '元/kg', stockQty: 2000, stockUnit: '斤',
      grossWeight: 1200, tareWeight: 200, rawNet: 1000, netWeight: 1000, qty: 1000,
      moisture: 12.5, impurity: 0.5, unitPrice: 2.4, baseUnitPrice: 2.4, unitCost: 1.2, grossAmount: 2400, amount: 2400, totalAmount: 2400, paid: 0,
      stockDocId: 'demo_sd_gr1', stockDocNo: sdGr1No,
      plateNo: '示例A·00001', status: '正常', note: '虚构粮食过磅入库示例（1000kg=2000斤，2.4元/kg=1.2元/斤）', createdAt: dGrain1,
    },
    {
      id: 'demo_grain_2', no: grain2No, dir: 'out', date: dGrain2,
      partyType: 'customer', partyId: 'demo_c1', farmerName: '示例-丰收粮站', stationName: '示例-丰收粮站',
      vehicleId: 'demo_gv_1', plateNo: '示例A·00001', driverName: '示例-司机甲', driverPhone: '13800004001',
      productId: 'demo_p7', productName: '示例-示范区优质小麦', wh: 'w1', storeId: 'w1',
      weightUnit: 'kg', unit: 'kg', priceUnit: '元/kg', stockQty: 400, stockUnit: '斤',
      grossWeight: 400, tareWeight: 200, rawNet: 200, netWeight: 200, qty: 200,
      moisture: 12.5, impurity: 0.5, unitPrice: 2.8, baseUnitPrice: 2.8, unitCost: 1.2, grossAmount: 560, amount: 560, totalAmount: 560, paid: 0,
      stockDocId: 'demo_sd_gr2', stockDocNo: sdGr2No,
      freightPayer: '公司支付', status: '正常',
      note: '虚构粮食出库销售示例（200kg=400斤，2.8元/kg=1.4元/斤）；现行粮食销售自动入总账在实际收款时确认收入，经营未收款项仍真实列示，不能与总账应收账款（1122）直接相加比较', createdAt: dGrain2,
    },
  ];
  const grainTransports = [
    {
      id: 'demo_gtr_1', no: tagNo('YS', 1), status: '待审核', paid: 0, date: dGrain2,
      docKind: 'grain', docId: 'demo_grain_2', docNo: grain2No,
      vehicleId: 'demo_gv_1', plateNo: '示例A·00001', driver: '示例-司机甲', phone: '13800004001',
      origin: '示例主仓库粮仓', destination: '示例-丰收粮站',
      grossWeight: 400, tareWeight: 200, weight: 200, feeMode: '按趟', unitFee: 200, baseFee: 200,
      freightPayer: '公司支付', otherFees: [], otherFeeTotal: 0, invoiceFee: 0, totalFee: 200,
      attachments: [], note: '虚构粮食运输单示例（待审核可体验）',
      creator: adminName, creatorId: adminUserId, createdAt: stamp(dGrain2),
    },
  ];
  const grainReturns = [
    {
      id: 'demo_gret_1', no: tagNo('LT', 1), status: '待审核', date: dGrain2,
      outDocId: 'demo_grain_2', outDocNo: grain2No, outDate: dGrain2,
      productId: 'demo_p7', productName: '示例-示范区优质小麦', unit: 'kg', wh: 'w1',
      farmerName: '示例-丰收粮站', stationName: '示例-丰收粮站',
      plateNo: '示例A·00001', driverName: '示例-司机甲', driverPhone: '13800004001',
      grossWeight: 220, tareWeight: 200, outWeight: 200, returnWeight: 20, lossWeight: 0,
      baseReturnWeight: 20, scaleSurplusWeight: 0, returnStockWeight: 20, baseStockWeight: 20, surplusStockWeight: 0,
      reason: '示例-扦样退回演示', note: '虚构粮食退货单示例（待审核）',
      creator: adminName, creatorId: adminUserId, createdAt: stamp(dGrain2),
    },
  ];
  const grainConfirmations = [
    {
      id: 'demo_gconf_1', no: tagNo('QR', 1), status: '待审核', date: dGrain2, confirmType: 'station',
      outDocId: 'demo_grain_2', outDocNo: grain2No, outDate: dGrain2, stationDate: dGrain2,
      transportId: 'demo_gtr_1', transportNo: tagNo('YS', 1),
      productId: 'demo_p7', productName: '示例-示范区优质小麦', unit: 'kg', wh: 'w1',
      customerName: '示例-丰收粮站', stationName: '示例-丰收粮站', saleMode: 'single',
      outWeight: 200, stationWeight: 200, diffWeight: 0, stationPrice: 2.8,
      freightFee: 200, otherFee: 0, freightPayer: '公司支付', allocations: [],
      totalAmount: 560, prepaidAmount: 0, remainingAmount: 560,
      note: '虚构粮站确认单示例（待审核）',
      creator: adminName, creatorId: adminUserId, createdAt: stamp(dGrain2),
    },
  ];
  const dryingSettlements = [
    {
      id: 'demo_gdry_1', no: tagNo('HG', 1), status: '待审核', date: dGrain1,
      docIds: ['demo_grain_1'], docNos: [grain1No], partyName: '示例-丰年农业合作社',
      totalWetWeight: 1000, rate: 40, rateUnit: '元/吨', extraFee: 0, totalAmount: 40, paid: 0,
      note: '虚构烘干结算单示例（1000kg×40元/吨=40元，待审核）',
      creator: adminName, creatorId: adminUserId, createdAt: stamp(dGrain1),
    },
  ];
  const grainSettlements = [
    {
      id: 'demo_gset_1', no: tagNo('LS', 1), status: '待审核', date: dGrain1, dir: 'in',
      title: '示例-客户收购汇总结算单（1笔）',
      docIds: ['demo_grain_1'], docNos: [grain1No],
      stationWeight: 1000, stationPrice: 2.4, deductPct: 0, allocations: [],
      totalAmount: 2400, prepaidAmount: 0, remainingAmount: 2400, paid: 0,
      note: '虚构粮食汇总结算单示例（待审核）',
      creator: adminName, creatorId: adminUserId, createdAt: stamp(dGrain1),
    },
  ];
  const fieldPlots = [
    { id: 'demo_plot_1', name: '示例-东区示范田1号', area: 12.5, crop: '优质小麦', manager: '示例-农户', remark: '虚构种植地块示例', createdAt: dInit },
  ];
  const farmLogs = [
    { id: 'demo_flog_1', plotId: 'demo_plot_1', date: dAgo(14), action: '施肥', materialProductId: 'demo_p8', qty: 0, workers: '示例-农户', cost: 200, remark: '虚构农事记录示例', createdAt: dAgo(14) },
  ];

  // Admin & Todos
  const adminSeals = [
    { id: 'demo_seal_1', name: '示例-演示专用章（非真实）', kind: '公章', keeper: '示例-张经理', status: '在库', remark: '虚构印章台账示例' },
  ];
  const adminSealLogs = [
    {
      id: 'demo_seallog_1', no: tagNo('YZ', 1), sealId: 'demo_seal_1', sealName: '示例-演示专用章（非真实）',
      applicant: adminName, applicantId: adminUserId, dept: '销售部', date: td,
      useType: '现场盖章', copies: 2, docTitle: '示例-星河机电设备销售合同', reason: '虚构用章审批示例',
      status: '待审批', approver: '', approvedAt: '', rejectReason: '', returnDate: '', returnNote: '',
      createdAt: stamp(td),
    },
  ];
  const adminVehicles = [
    { id: 'demo_veh_1', plateNo: '示例A·88888', brandModel: '示例-厢式货车', seats: 5, odometer: 12500, insuranceExp: dFwd(180), annualInspectExp: dFwd(240), status: '空闲', remark: '虚构车辆台账示例' },
  ];
  const adminVehicleLogs = [
    {
      id: 'demo_vehlog_1', no: tagNo('YC', 1), vehicleId: 'demo_veh_1', plateNo: '示例A·88888', model: '示例-厢式货车',
      applicant: adminName, applicantId: adminUserId, driver: '示例-赵仓管', date: td, returnDate: '',
      destination: '示例市高新区客户现场', reason: '虚构派车送货审批示例',
      startKm: 12500, endKm: 0, mileage: 0, fuelFee: 0, tollFee: 0, otherFee: 0, totalFee: 0,
      status: '待审批', approver: '', approvedAt: '', rejectReason: '',
      createdAt: stamp(td),
    },
  ];
  const todos = [
    { id: 'demo_todo_1', title: '体验示例：去「审批中心」处理待审单据', done: false, due: td, priority: 'normal', scope: 'team', creatorId: adminUserId, createdAt: td },
    { id: 'demo_todo_2', title: '体验示例：查看低库存预警（工业润滑脂）', done: false, due: td, priority: 'high', scope: 'team', creatorId: adminUserId, createdAt: td },
  ];

  // Strict zero-external-side-effect settings
  const settings = {
    company: DEMO_COMPANY_DISPLAY,
    taxId: '91000000DEMOSELF00',
    regAddress: '示例市示范大道1号',
    bankName: '示例银行总行演示支行',
    bankAccount: '6222000099990000',
    modules: [...ALL_MODULE_KEYS],
    inboundParcelConfig: {
      enabled: true,
      supplierShipmentEnabled: true,
      stagnantAlertEnabled: true,
      stagnantHours: 48,
      trackingQuery: {
        provider: 'manual',
        autoQueryEnabled: false,
        domesticPlanEnabled: true,
        internationalPlanEnabled: false,
        minIntervalMinutes: 60,
        dailyQuota: 200,
        maxFailRetries: 3,
      },
    },
    scrapMaterialConfig: {
      enabled: true,
      categories: ['金属废料', '机电旧件', '包材耗材废品', '报废设备'],
      sources: ['领用退旧', '报废转入', '资产退役', '生产边角料'],
      disposalMethods: ['回收变卖', '返修再利用', '委外拆解', '无害化报废'],
      valuationMode: 'residual',
      requireApproval: true,
      allowDisposeWithoutReceipt: false,
    },
    specialMaterialConfig: {
      enabled: true,
      mode: 'tag',
      tags: ['示例-专项储备', '示例-项目专用'],
      designatedWhIds: [],
      designatedCategories: [],
      requireTagOnSpecialWh: false,
      separateSummary: true,
    },
    categorySkuRules: {
      enabled: true,
      rules: [
        { category: '示例-精密零件', prefix: 'DEMO-J', digits: 4, defaultWh: 'w1', enabled: true },
        { category: '示例-工业耗材', prefix: 'DEMO-H', digits: 4, defaultWh: 'w1', enabled: true },
      ],
    },
    notify: {
      enabled: false,
      webhook: { enabled: false, url: '' },
      mail: { enabled: false, host: '', port: 465, secure: true, user: '', pass: '', from: '', to: '' },
      events: { lowStock: true, overdue: false, birthday: false, pendingApproval: false, daily: false },
    },
    kdn: { enabled: false, eBusinessID: '', apiKey: '' },
    bigSellerPocEnabled: false,
    purchaseApprove: true,
    purchaseRequestApprove: true,
    expenseApprove: true,
    dashboardDefaultTheme: '',
  };

  return {
    settings,
    data: {
      warehouses,
      warehouseBins,
      demandUnits,
      productFields,
      returnReasons,
      products,
      kits,
      priceRules,
      customers,
      suppliers,
      employees,
      accounts,
      carriers,
      stockLogs,
      stockDocs,
      costLayers: activeCostLayers,
      transferDocs,
      checkDocs,
      batches,
      serials,
      scrapRecords,
      purchaseRequests,
      purchaseBatches,
      purchases,
      purchaseReturns,
      quotations,
      orderDrafts,
      sales,
      salesReturns,
      shipments,
      shipBills,
      parcelStations,
      parcelRoutes,
      parcelFees:[{id:'demo_ip_1:-1',parcelId:'demo_ip_1',index:-1,revision:'demo-leg',reference:'DEMO-LEG-01',amount:'12.50',currency:'CNY',payee:'supplier'}],
      inboundParcels,
      parcelConsolidations,parcelStatements:includeReceiptFreight?parcelStatements:[],
      supplierShipments,
      deliveries,
      finance,
      acctTransfers,
      partyPayments,
      landedCostAdjustments,
      bankStatements,
      invoices,
      expenses,
      advances,
      fixedAssets,
      glBooks,
      glSubjects,
      glPeriods,
      glVouchers,
      contractTpls,
      contracts,
      documentFiles,
      projects,
      projectManagement: { tables: pmTables, files: [] },
      engJobs,
      repairOrders,
      productionOrders,
      outsourceOrders,
      mesWorkOrders,
      mesReports,
      attendance,
      leaves,
      payrolls,
      grainVehicles,
      grainDocs,
      grainTransports,
      grainReturns,
      grainConfirmations,
      dryingSettlements,
      grainSettlements,
      fieldPlots,
      farmLogs,
      adminSeals,
      adminSealLogs,
      adminVehicles,
      adminVehicleLogs,
      todos,
      images: [
        { id: 'ct_demo_ct_1_demopdf1', mime: 'application/pdf', data: demoPdfB64 },
        ...includeReceiptFreight?[{id:'doc_demo_quote_1',mime:'application/pdf',data:sampleQuote.toString('base64')}]:[],
        { id: 'doc_demo_docf_1', mime: 'application/pdf', data: demoPdfB64 },
      ],
    },
  };
}

module.exports = {
  DEMO_LEDGER_CODE,
  DEMO_LEDGER_NAME,
  DEMO_COMPANY_DISPLAY,
  DEMO_SEED_VERSION,
  ALL_MODULE_KEYS,
  canonicalize,
  canonicalHash,
  buildDemoPdfBuffer,
  buildDemoManifest,
  inspectDemoMixedData,
  buildDemoDataset,
};
