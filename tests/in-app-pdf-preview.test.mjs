import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { createRequire } from 'node:module';
import { start } from './helpers/open-api.mjs';

async function startServer(t) {
  const h = await start();
  t.after(() => h.close());
  h.req = async (m, u, b, tok) => {
    const r = await h.admin(m, u, b, tok);
    return { status: r.status, body: r.data };
  };
  return h;
}

const require = createRequire(import.meta.url);
const ROOT = path.resolve(import.meta.dirname, '..');
const HTML = fs.readFileSync(path.join(ROOT, 'src', 'index.html'), 'utf8');
const SERVER_JS = fs.readFileSync(path.join(ROOT, 'src', 'server.js'), 'utf8');
const CLIENT_JS = fs.readFileSync(path.join(ROOT, 'src', 'client.js'), 'utf8');
const FNOS_PS1 = fs.readFileSync(path.join(ROOT, 'fnos', 'build-fnos.ps1'), 'utf8');

function buildSyntheticPdf(pages = ['Page 1 - Contract', 'Page 2 - Terms', 'Page 3 - Sign']) {
  const objects = [];
  const addObj = body => {
    objects.push(body);
    return objects.length;
  };
  const catalogId = addObj(''); // 1
  const pagesId = addObj(''); // 2
  const fontId = addObj('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>'); // 3
  const kids = [];
  for (let i = 0; i < pages.length; i++) {
    const text = String(pages[i]).replace(/[()\\]/g, '\\$&');
    const stream = `BT /F1 20 Tf 72 720 Td (${text}) Tj ET\n`;
    const contentId = addObj(`<< /Length ${Buffer.byteLength(stream, 'latin1')} >>\nstream\n${stream}endstream`);
    const pageId = addObj(`<< /Type /Page /Parent ${pagesId} 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${fontId} 0 R >> >> /Contents ${contentId} 0 R >>`);
    kids.push(`${pageId} 0 R`);
  }
  objects[catalogId - 1] = `<< /Type /Catalog /Pages ${pagesId} 0 R >>`;
  objects[pagesId - 1] = `<< /Type /Pages /Kids [${kids.join(' ')}] /Count ${kids.length} >>`;

  let out = '%PDF-1.4\n%\xE2\xE3\xCF\xD3\n';
  const offsets = [0];
  for (let i = 0; i < objects.length; i++) {
    offsets.push(Buffer.byteLength(out, 'latin1'));
    out += `${i + 1} 0 obj\n${objects[i]}\nendobj\n`;
  }
  const xrefPos = Buffer.byteLength(out, 'latin1');
  out += `xref\n0 ${objects.length + 1}\n`;
  out += '0000000000 65535 f \n';
  for (let i = 1; i <= objects.length; i++) {
    out += String(offsets[i]).padStart(10, '0') + ' 00000 n \n';
  }
  out += `trailer\n<< /Size ${objects.length + 1} /Root ${catalogId} 0 R >>\nstartxref\n${xrefPos}\n%%EOF\n`;
  return Buffer.from(out, 'latin1');
}

const VALID_3PAGE_PDF = buildSyntheticPdf();
const CORRUPT_PDF = Buffer.from('%PDF-1.4\nCORRUPT-SYNTHETIC-BODY-NOT-READABLE\n', 'utf8');
const PNG_1X1 = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');

function extractFn(src, sig) {
  const start = src.indexOf(sig);
  assert.ok(start >= 0, 'function not found: ' + sig);
  // Skip parameter list parens (handles default object params like `{ ... } = {}`)
  let p = src.indexOf('(', start);
  let pDepth = 0;
  let inStr = '';
  for (; p < src.length; p++) {
    const ch = src[p];
    if (inStr) {
      if (ch === '\\') { p++; continue; }
      if (ch === inStr) inStr = '';
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') { inStr = ch; continue; }
    if (ch === '(') pDepth++;
    else if (ch === ')') {
      pDepth--;
      if (pDepth === 0) break;
    }
  }
  let i = src.indexOf('{', p);
  let depth = 0;
  inStr = '';
  for (; i < src.length; i++) {
    const ch = src[i];
    if (inStr) {
      if (ch === '\\') { i++; continue; }
      if (ch === inStr) inStr = '';
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') { inStr = ch; continue; }
    if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) return src.slice(start, i + 1);
    }
  }
  throw new Error('unclosed function: ' + sig);
}

test('1. Bundled PDF.js vendor assets are served offline with proper MIME types and strict traversal guards', async t => {
  const h = await startServer(t);
  for (const name of ['pdf.min.js', 'pdf.worker.min.js']) {
    const r = await fetch(`${h.base}/vendor/${name}`);
    assert.equal(r.status, 200, name);
    assert.match(r.headers.get('content-type') || '', /javascript/i);
    assert.equal(r.headers.get('cache-control'), 'public, max-age=604800');
    const txt = await r.text();
    assert.ok(txt.length > 100000, `${name} must be full vendored bundle`);
  }
  for (const cmap of ['UniGB-UCS2-H.bcmap', 'Adobe-GB1-UCS2.bcmap', 'UniCNS-UCS2-H.bcmap']) {
    const r = await fetch(`${h.base}/vendor/pdf-cmaps/${cmap}`);
    assert.equal(r.status, 200, cmap);
    assert.equal(r.headers.get('content-type'), 'application/octet-stream');
    const ab = await r.arrayBuffer();
    assert.ok(ab.byteLength > 1000, `${cmap} size`);
  }
  // Traversal & non-bcmap files strictly rejected (use raw HTTP for literal .. so fetch doesn't normalize)
  const http = await import('node:http');
  const rawStatus = reqPath => new Promise((res, rej) => {
    const u = new URL(h.base);
    const req = http.request({ host: u.hostname, port: u.port, path: reqPath, method: 'GET' }, r => { r.resume(); res(r.statusCode); });
    req.on('error', rej);
    req.end();
  });
  for (const bad of [
    '/vendor/pdf-cmaps/%2e%2e/%2e%2e/server.js',
    '/vendor/pdf-cmaps/../../server.js',
    '/vendor/pdf-cmaps/LICENSE',
    '/vendor/pdf-LICENSE.txt',
    '/vendor/../server.js',
    '/vendor/pdf-cmaps/sub/UniGB-UCS2-H.bcmap',
  ]) {
    assert.equal(await rawStatus(bad), 404, `expected 404 for ${bad}`);
  }
  // License files kept on disk for compliance
  assert.ok(fs.existsSync(path.join(ROOT, 'src', 'vendor', 'pdf-LICENSE.txt')));
  assert.ok(fs.existsSync(path.join(ROOT, 'src', 'vendor', 'pdf-cmaps', 'LICENSE')));
  // fnOS LF-conversion must skip binary .bcmap files
  assert.match(FNOS_PS1, /'\.bcmap'/);
  // client.js mirrors vendor allowlist & MIME handling
  assert.ok(CLIENT_JS.includes("'pdf.min.js'") && CLIENT_JS.includes("'pdf.worker.min.js'") && CLIENT_JS.includes('PDF_CMAP_RE'));
});

test('2. No third-party online PDF viewers or external CDNs referenced in viewer code', () => {
  const modalCode = extractFn(HTML, 'function openPdfAttachmentModal(');
  for (const banned of ['docs.google.com', 'officeapps.live.com', 'mozilla.github.io', 'cdnjs', 'unpkg.com', 'jsdelivr']) {
    assert.ok(!modalCode.includes(banned), `must not reference ${banned}`);
  }
  assert.ok(modalCode.includes("cMapUrl: 'vendor/pdf-cmaps/'"));
  assert.ok(modalCode.includes('data: rawBytes.slice()'), 'must clone buffer before passing to PDF.js Worker');
  assert.ok(modalCode.includes('loadPdfJsWorkerMainThread'), 'must support restricted WebView main-thread worker fallback');
  assert.ok(SERVER_JS.includes("'pdf.min.js'") && SERVER_JS.includes('PDF_CMAP_RE'));
});

test('3. Client detection, PDF header validator, permission gating, overlay dialog & back-key priority', () => {
  const isAndroidSrc = extractFn(HTML, 'function isAndroidWebView()');
  const shouldUseSrc = extractFn(HTML, 'function shouldUseInAppPdfViewer()');
  const isValidHdrSrc = extractFn(HTML, 'function isValidPdfHeaderBytes(');
  const runDetect = (ua, nativeObj = null) => {
    const ctx = vm.createContext({
      NATIVE: nativeObj,
      navigator: { userAgent: ua },
    });
    vm.runInContext(`${isAndroidSrc}\n${shouldUseSrc}\n${isValidHdrSrc}`, ctx);
    return ctx;
  };
  assert.equal(runDetect('Mozilla/5.0 XerpAndroid/3.2.1').shouldUseInAppPdfViewer(), true);
  assert.equal(runDetect('Mozilla/5.0 XerpMobile/3.2.1 XerpAndroid/3.2.1').shouldUseInAppPdfViewer(), true);
  assert.equal(runDetect('Mozilla/5.0 XerpHarmony/3.2.1').shouldUseInAppPdfViewer(), true);
  assert.equal(runDetect('Mozilla/5.0 (Linux; Android 13; wv) AppleWebKit/537.36').shouldUseInAppPdfViewer(), true);
  assert.equal(runDetect('Mozilla/5.0 Desktop Safari', { openFile() {} }).shouldUseInAppPdfViewer(), true);
  assert.equal(runDetect('Mozilla/5.0 (Macintosh; Intel Mac OS X) Chrome/130.0.0.0').shouldUseInAppPdfViewer(), false);

  const v = runDetect('Mozilla/5.0');
  assert.equal(v.isValidPdfHeaderBytes(new Uint8Array(VALID_3PAGE_PDF)), true);
  assert.equal(v.isValidPdfHeaderBytes(new Uint8Array(Buffer.concat([Buffer.from('   \n'), VALID_3PAGE_PDF]))), true);
  assert.equal(v.isValidPdfHeaderBytes(new Uint8Array(0)), false);
  assert.equal(v.isValidPdfHeaderBytes(new Uint8Array(PNG_1X1)), false);
  assert.equal(v.isValidPdfHeaderBytes(new Uint8Array(Buffer.from('not a pdf at all'))), false);

  // Verify ALL attachment modules route PDFs through openPdfAttachmentModal without auto-calling openPdfBytes
  const pmSrc = extractFn(HTML, 'async function pmOpenFile(');
  assert.ok(pmSrc.includes('openPdfAttachmentModal(') && pmSrc.includes("can('project.download')"));
  assert.ok(!pmSrc.includes('if (hasNativeOpen) openPdfBytes('), 'projects must not auto-open external app');
  const agSrc = extractFn(HTML, 'async function agAttachmentView(');
  assert.ok(agSrc.includes('openPdfAttachmentModal('));
  assert.ok(!agSrc.includes('if(hasNativeOpen)openPdfBytes('), 'attachments must not auto-open external app');
  assert.ok(HTML.includes('{overlay:useOverlay}'), 'docFilesModal must pass overlay option for nested invoice modal');
  assert.ok(HTML.includes("document.querySelector('dialog.xerp-pdf-dlg[open]')"), '__xerpBack must close PDF overlay first');
});

test('4. Live HTTP/SQLite: valid 3-page PDF & corrupt PDF upload/serve across Contracts, Invoices, Expenses, Sales, Projects + RBAC unchanged', async t => {
  const h = await startServer(t);
  await h.req('PUT', '/api/settings', {
    company: 'PDF 测试公司',
    modules: ['dashboard', 'inventory', 'products', 'purchase', 'sales', 'parties', 'finance', 'reports', 'projects'],
    orderApprove: { sales: false, purchase: false },
  }, h.token);
  const cust = (await h.req('POST', '/api/customers', { name: 'PDF 客户' }, h.token)).body;
  const prod = (await h.req('POST', '/api/products', { sku: 'PDF-1', name: '测试品', unit: '件', price: 100, cost: 50 }, h.token)).body;
  const validB64 = 'data:application/pdf;base64,' + VALID_3PAGE_PDF.toString('base64');
  const corruptB64 = 'data:application/pdf;base64,' + CORRUPT_PDF.toString('base64');
  const pngB64 = 'data:image/png;base64,' + PNG_1X1.toString('base64');

  // Contract attachment (valid PDF + corrupt PDF + PNG)
  const ct = (await h.req('POST', '/api/contracts', {
    title: 'PDF 合同', kind: '销售合同', partyType: 'customer', partyId: cust.id, partyName: cust.name,
    amount: 100, date: '2026-12-31', status: '草稿', content: '测试正文',
  }, h.token)).body;
  const ctUp = await h.req('POST', `/api/contracts/${ct.id}/files`, { name: '三页合同.pdf', data: validB64 }, h.token);
  assert.equal(ctUp.status, 200, JSON.stringify(ctUp.body));
  const ctKey = ctUp.body.files[0].key;
  const ctGet = await fetch(`${h.base}/api/contracts/${ct.id}/files/${ctKey}`, { headers: { Authorization: 'Bearer ' + h.token } });
  assert.equal(ctGet.status, 200);
  assert.equal(ctGet.headers.get('content-type'), 'application/pdf');
  assert.deepEqual(Buffer.from(await ctGet.arrayBuffer()), VALID_3PAGE_PDF);
  const ctNoAuth = await fetch(`${h.base}/api/contracts/${ct.id}/files/${ctKey}`);
  assert.equal(ctNoAuth.status, 401, 'unauthenticated PDF fetch must remain 401');

  // Corrupt PDF accepted by %PDF- header check or rejected cleanly; if accepted, bytes round-trip safely
  const ctBad = await h.req('POST', `/api/contracts/${ct.id}/files`, { name: '损坏.pdf', data: corruptB64 }, h.token);
  if (ctBad.status === 200) {
    const badKey = ctBad.body.files.find(f => f.name === '损坏.pdf').key;
    const badGet = await fetch(`${h.base}/api/contracts/${ct.id}/files/${badKey}`, { headers: { Authorization: 'Bearer ' + h.token } });
    assert.equal(badGet.status, 200);
    assert.deepEqual(Buffer.from(await badGet.arrayBuffer()), CORRUPT_PDF);
  }
  const ctPng = await h.req('POST', `/api/contracts/${ct.id}/files`, { name: '像素.png', data: pngB64 }, h.token);
  assert.equal(ctPng.status, 200);

  // Invoice attachment
  const inv = (await h.req('POST', '/api/invoices', {
    dir: 'out', type: '普通发票', no: 'INV-PDF-001', partyId: cust.id, partyName: cust.name, amount: 100, date: '2026-12-31',
  }, h.token)).body;
  assert.ok(inv.id, JSON.stringify(inv));
  const invUp = await h.req('POST', `/api/invoices/${inv.id}/files`, { name: '发票.pdf', data: validB64 }, h.token);
  assert.equal(invUp.status, 200, JSON.stringify(invUp.body));
  const invGet = await fetch(`${h.base}/api/invoices/${inv.id}/files/${invUp.body.files[0].key}`, { headers: { Authorization: 'Bearer ' + h.token } });
  assert.equal(invGet.status, 200);
  assert.equal(invGet.headers.get('content-type'), 'application/pdf');

  // Expense attachment (/api/document-files/expenses/:id)
  const exp = (await h.req('POST', '/api/expenses', {
    date: '2026-12-31', applicant: '测试员', reason: '差旅报销', lines: [{ category: '差旅', amount: 88, note: '车票' }],
  }, h.token)).body;
  assert.ok(exp.id, JSON.stringify(exp));
  const expUp = await h.req('POST', `/api/document-files/expenses/${exp.id}`, {
    idempotencyKey: 'pdf-exp-key-001',
    files: [{ name: '报销票据.pdf', mime: 'application/pdf', data: validB64 }],
  }, h.token);
  assert.equal(expUp.status, 200, JSON.stringify(expUp.body));
  const expFiles = (await h.req('GET', `/api/document-files/expenses/${exp.id}`, undefined, h.token)).body.files;
  assert.ok(expFiles.length === 1);
  const expGet = await fetch(`${h.base}/api/document-files/expenses/${exp.id}/${expFiles[0].id}`, { headers: { Authorization: 'Bearer ' + h.token } });
  assert.equal(expGet.status, 200);
  assert.equal(expGet.headers.get('content-type'), 'application/pdf');
  const expNoAuth = await fetch(`${h.base}/api/document-files/expenses/${exp.id}/${expFiles[0].id}`);
  assert.equal(expNoAuth.status, 401);

  // Sales order attachment (/api/document-files/sales/:id)
  const so = (await h.req('POST', '/api/orders/sales', {
    partyId: cust.id, date: '2026-12-31', items: [{ productId: prod.id, qty: 1, price: 100, unit: '件' }],
  }, h.token)).body;
  assert.ok(so.id, JSON.stringify(so));
  const soUp = await h.req('POST', `/api/document-files/sales/${so.id}`, {
    idempotencyKey: 'pdf-so-key-001',
    files: [{ name: '销售附件.pdf', mime: 'application/pdf', data: validB64 }],
  }, h.token);
  assert.equal(soUp.status, 200, JSON.stringify(soUp.body));
  const soFiles = (await h.req('GET', `/api/document-files/sales/${so.id}`, undefined, h.token)).body.files;
  const soGet = await fetch(`${h.base}/api/document-files/sales/${so.id}/${soFiles[0].id}`, { headers: { Authorization: 'Bearer ' + h.token } });
  assert.equal(soGet.status, 200);
  assert.equal(soGet.headers.get('content-type'), 'application/pdf');

  // Project document version PDF via real chunked upload (?preview=1)
  const cryptoMod = await import('node:crypto');
  const pdfSha = cryptoMod.createHash('sha256').update(VALID_3PAGE_PDF).digest('hex');
  const pj = (await h.req('POST', '/api/projects', { name: 'PDF 项目', status: '进行中', idempotencyKey: 'pdf-pj-key-001' }, h.token)).body;
  assert.ok(pj.id, JSON.stringify(pj));
  const upStart = (await h.req('POST', `/api/projects/${pj.id}/uploads`, {
    name: '项目图纸.pdf', size: VALID_3PAGE_PDF.byteLength, sha256: pdfSha, idempotencyKey: 'pdf-up-start-001',
  }, h.token)).body;
  assert.ok(upStart.id, JSON.stringify(upStart));
  const upChunk = await h.req('POST', `/api/projects/${pj.id}/uploads/${upStart.id}/chunks`, {
    seq: 0, data: VALID_3PAGE_PDF.toString('base64'), idempotencyKey: 'pdf-up-chunk-001',
  }, h.token);
  assert.equal(upChunk.status, 200, JSON.stringify(upChunk.body));
  const upDone = (await h.req('POST', `/api/projects/${pj.id}/uploads/${upStart.id}/complete`, {
    idempotencyKey: 'pdf-up-done-001',
  }, h.token)).body;
  assert.ok(upDone.id, JSON.stringify(upDone));
  const pdoc = (await h.req('POST', `/api/projects/${pj.id}/documents`, {
    title: '项目图纸', fileId: upDone.id, revision: 'V1', idempotencyKey: 'pdf-doc-key-001',
  }, h.token)).body;
  const verId = pdoc.currentVersionId || pdoc.version?.id || pdoc.id;
  assert.ok(verId, JSON.stringify(pdoc));
  const pGet = await fetch(`${h.base}/api/projects/${pj.id}/document-versions/${verId}/file?preview=1`, { headers: { Authorization: 'Bearer ' + h.token } });
  assert.equal(pGet.status, 200);
  assert.equal(pGet.headers.get('content-type'), 'application/pdf');
  assert.deepEqual(Buffer.from(await pGet.arrayBuffer()), VALID_3PAGE_PDF);
  const pNoAuth = await fetch(`${h.base}/api/projects/${pj.id}/document-versions/${verId}/file?preview=1`);
  assert.equal(pNoAuth.status, 401);

  // Restricted non-admin user without contract/project perms must receive 403
  const rRole = (await h.req('POST', '/api/roles', { name: '受限角色', perms: ['dashboard'] }, h.token)).body;
  assert.ok(rRole.id, JSON.stringify(rRole));
  const rUser = (await h.req('POST', '/api/users', { username: 'pdfnoaccess', name: '受限用户', password: 'UserPass!123', roleId: rRole.id }, h.token)).body;
  assert.ok(rUser.id || rUser.username, JSON.stringify(rUser));
  const rLogin = (await h.req('POST', '/api/login', { username: 'pdfnoaccess', password: 'UserPass!123' }, null)).body;
  assert.ok(rLogin.token, JSON.stringify(rLogin));
  const ctForbidden = await fetch(`${h.base}/api/contracts/${ct.id}/files/${ctKey}`, { headers: { Authorization: 'Bearer ' + rLogin.token } });
  assert.equal(ctForbidden.status, 403, 'restricted user must get 403 on contract PDF');
  const pjForbidden = await fetch(`${h.base}/api/projects/${pj.id}/document-versions/${verId}/file?preview=1`, { headers: { Authorization: 'Bearer ' + rLogin.token } });
  assert.equal(pjForbidden.status, 403, 'restricted user must get 403 on project PDF');
});

test('5. Client VM: Android & HarmonyOS default to in-app viewer, never auto-open external app, gate downloads, handle empty/corrupt errors, and support back-key close', async () => {
  const isAndroidSrc = extractFn(HTML, 'function isAndroidWebView()');
  const shouldUseSrc = extractFn(HTML, 'function shouldUseInAppPdfViewer()');
  const isValidHdrSrc = extractFn(HTML, 'function isValidPdfHeaderBytes(');
  const bytesToB64Src = extractFn(HTML, 'function bytesToBase64(');
  const openPdfBytesSrc = extractFn(HTML, 'function openPdfBytes(');
  const openModalFnSrc = extractFn(HTML, 'function openPdfAttachmentModal(');

  const runModalSim = async ({ ua, platform, pdfBytes, canDownload = true, overlay = false }) => {
    const calls = { openFile: 0, saveFile: 0, closed: 0, backCalled: 0 };
    const els = new Map();
    const makeEl = id => {
      const obj = {
        id,
        innerHTML: '',
        textContent: '',
        disabled: false,
        value: '',
        max: '',
        href: '',
        style: {},
        className: '',
        open: true,
        onclick: null,
        onchange: null,
        _onClose: null,
        close() { this.open = false; calls.closed++; if (this.onclose) this.onclose(); },
        remove() { this.open = false; els.delete('dialog'); },
        showModal() { this.open = true; },
        querySelector(sel) {
          const key = sel.startsWith('#') ? sel.slice(1) : sel;
          if (!els.has(key)) els.set(key, makeEl(key));
          return els.get(key);
        },
      };
      return obj;
    };
    const modalRoot = makeEl('modal');
    let lastHtml = '';
    const nativeObj = {
      platform: () => platform,
      openFile: (n, m, b) => { calls.openFile++; calls.lastOpen = { n, m, len: b.length }; },
      saveFile: (n, m, b) => { calls.saveFile++; calls.lastSave = { n, m, len: b.length }; },
    };
    const fakeDoc = {
      body: { append(d) { els.set('dialog', d); } },
      createElement(tag) { const d = makeEl(tag); if (tag === 'dialog') els.set('dialog', d); return d; },
      querySelector(sel) {
        if (sel === 'dialog.xerp-pdf-dlg[open]') {
          const d = els.get('dialog');
          return d && d.open && d.className === 'xerp-pdf-dlg' ? d : null;
        }
        return modalRoot.querySelector(sel);
      },
    };
    const ctx = vm.createContext({
      NATIVE: nativeObj,
      navigator: { userAgent: ua },
      document: fakeDoc,
      window: { addEventListener() {}, removeEventListener() {}, devicePixelRatio: 1 },
      URL: { createObjectURL: () => 'blob:mock', revokeObjectURL() {} },
      Blob: class MockBlob {},
      btoa: s => Buffer.from(s, 'binary').toString('base64'),
      Uint8Array, ArrayBuffer, TextEncoder, setTimeout, clearTimeout,
      esc: s => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'),
      ic: () => '×',
      $: sel => (sel === '#modal' ? modalRoot : modalRoot.querySelector(sel)),
      openModal: html => { lastHtml = html; modalRoot.innerHTML = html; },
      closeModal: () => { calls.closed++; if (modalRoot._onClose) modalRoot._onClose(); },
      saveFile: (n, m, d) => nativeObj.saveFile(n, m, ctx.bytesToBase64(d)),
      loadPdfJs: async () => ({ getDocument: () => ({ promise: Promise.reject(Object.assign(new Error('Invalid PDF structure'), { name: 'InvalidPDFException' })), destroy() {} }) }),
      loadPdfJsWorkerMainThread: async () => {},
      printFrame() {},
      console,
    });
    vm.runInContext(`${bytesToB64Src}\n${isAndroidSrc}\n${shouldUseSrc}\n${isValidHdrSrc}\n${openPdfBytesSrc}\n${openModalFnSrc}`, ctx);
    ctx.openPdfAttachmentModal({
      name: '测试合同.pdf',
      buffer: pdfBytes,
      size: pdfBytes.byteLength,
      canDownload,
      overlay,
      back: () => { calls.backCalled++; },
    });
    await new Promise(r => setTimeout(r, 20));
    const hostHtml = overlay ? (els.get('dialog')?.innerHTML || '') : lastHtml;
    const stageHtml = (overlay ? els.get('dialog') : modalRoot).querySelector('#pdfStage').innerHTML;
    return { calls, hostHtml, stageHtml, els, modalRoot, fakeDoc, ctx };
  };

  // Android APP: defaults to in-app viewer, never auto-calls openFile, shows corrupt error, buttons work
  const andSim = await runModalSim({
    ua: 'Mozilla/5.0 XerpMobile/3.2.1 XerpAndroid/3.2.1',
    platform: 'android',
    pdfBytes: CORRUPT_PDF,
    canDownload: true,
    overlay: true,
  });
  assert.ok(andSim.hostHtml.includes('pdf-tb'), 'Android must default to in-app toolbar');
  assert.ok(!andSim.hostHtml.includes('<iframe'), 'Android must not default to iframe');
  assert.equal(andSim.calls.openFile, 0, 'must NOT auto-open external app on preview open');
  assert.ok(andSim.stageHtml.includes('文件损坏或格式无效'), 'corrupt PDF must show friendly error: ' + andSim.stageHtml);
  andSim.els.get('dialog').querySelector('#pdfExtBtn').onclick();
  assert.equal(andSim.calls.openFile, 1, 'explicit External Open button calls NATIVE.openFile');
  andSim.els.get('dialog').querySelector('#pdfDlBtn').onclick();
  assert.equal(andSim.calls.saveFile, 1, 'explicit Download button calls NATIVE.saveFile');

  // Verify back-key logic closes open PDF overlay dialog before anything else
  const pdfDlg = andSim.fakeDoc.querySelector('dialog.xerp-pdf-dlg[open]');
  assert.ok(pdfDlg, 'overlay dialog must be open');
  pdfDlg.close();
  assert.equal(andSim.fakeDoc.querySelector('dialog.xerp-pdf-dlg[open]'), null, 'overlay dialog closed cleanly');

  // HarmonyOS APP with empty PDF and canDownload=false (e.g. project view-only user)
  const hmySim = await runModalSim({
    ua: 'Mozilla/5.0 XerpHarmony/3.2.1',
    platform: 'harmony',
    pdfBytes: new Uint8Array(0),
    canDownload: false,
    overlay: false,
  });
  assert.ok(hmySim.hostHtml.includes('pdf-tb'), 'HarmonyOS must default to in-app toolbar');
  assert.ok(!hmySim.hostHtml.includes('pdfDlBtn'), 'download button hidden when canDownload=false');
  assert.ok(!hmySim.hostHtml.includes('pdfExtBtn'), 'external open button hidden when canDownload=false');
  assert.ok(hmySim.stageHtml.includes('附件内容为空'), 'empty PDF must show friendly empty message');
});

test('6. R3: multi-page print vs current-page print, intrinsic PDF rotation stacking, and read-only __xerpBack vs dirty editable modal', () => {
  // 1) Print separation: in-app mode has explicit 打印全文 & 打印当前页, native mode keeps 打印
  assert.ok(HTML.includes('id="pdfPrintAllBtn"'), 'in-app viewer must expose full-document print button');
  assert.ok(HTML.includes('id="pdfPrintCurBtn"'), 'in-app viewer must expose current-page print button');
  assert.ok(HTML.includes("printPdfPages(Array.from({ length: totalPages }, (_, i) => i + 1), safeName, 'pdfPrintAllBtn')"));
  assert.ok(HTML.includes("printPdfPages([curPage], `${safeName} - 第${curPage}页`, 'pdfPrintCurBtn')"));
  assert.ok(HTML.includes("page-break-after:${isLast ? 'auto' : 'always'}"));
  assert.ok(HTML.includes('printFrame(docTitle, pagesHtml.join(\'\'), \'a4\')'));

  // 2) Rotation stacking: intrinsic page.rotate composed with userRotation (never forced to 0)
  const rotFnMatch = HTML.match(/const effectivePageRotation = page => ([^;]+);/);
  assert.ok(rotFnMatch, 'effectivePageRotation helper must exist');
  const testRot = (intrinsic, user) => {
    const fn = new Function('page', 'userRotation', `return ${rotFnMatch[1]};`);
    return fn({ rotate: intrinsic }, user);
  };
  assert.deepEqual(
    [0, 90, 180, 270, 360].map(u => testRot(90, u % 360)),
    [90, 180, 270, 0, 90],
    'intrinsic /Rotate 90 must stack cleanly with user rotation'
  );
  assert.equal(testRot(-90, 90), 0);
  assert.equal(testRot(270, 90), 0);
  assert.ok(HTML.includes('const vp = page.getViewport({ scale: cssScale, rotation: effRot });'));
  assert.ok(HTML.includes('const vp = page.getViewport({ scale: prScale, rotation: effRot });'));

  // 3) Read-only PDF preview dirty guard bypass & __xerpBack calls _onBack, while editable forms keep unsaved confirm
  assert.ok(HTML.includes('data-readonly-modal="1"'));
  assert.ok(HTML.includes('id="pdfPgIn" data-no-dirty="1"'));
  assert.ok(HTML.includes("e.dataset?.noDirty!=='1'"));
  assert.ok(HTML.includes('!m._readonlyModal'));
  assert.ok(HTML.includes('m._readonlyModal = true;'));

  // Simulate modalFormState + requestCloseModal directly in VM
  let confirms = 0;
  let closed = 0;
  const makeFakeModal = ({ readonly, inputs }) => ({
    _dirtyBase: '[]',
    _readonlyModal: !!readonly,
    querySelector: sel => {
      if (sel.includes('#mform')) return {};
      return null;
    },
    querySelectorAll: () => inputs,
  });
  let curModal = null;
  const ctx = vm.createContext({
    JSON,
    $: sel => (sel === '#modal' ? curModal : null),
    confirm: () => { confirms++; return false; },
    closeModal: () => { closed++; },
  });
  vm.runInContext(`${extractFn(HTML, 'function modalFormState(')}\n${extractFn(HTML, 'function requestCloseModal(')}`, ctx);

  // Read-only PDF modal after page flipped from 1 -> 2: ZERO confirm, closes cleanly!
  curModal = makeFakeModal({ readonly: true, inputs: [{ id: 'pdfPgIn', name: '', type: 'number', value: '2', disabled: false, dataset: { noDirty: '1' } }] });
  curModal._dirtyBase = ctx.modalFormState(curModal);
  assert.equal(ctx.modalFormState(curModal), '[]', 'no-dirty page input excluded from dirty state');
  assert.equal(ctx.requestCloseModal(), true);
  assert.equal(confirms, 0, 'read-only PDF modal must NEVER prompt unsaved changes');
  assert.equal(closed, 1);

  // Editable form with unsaved input: MUST still prompt confirm!
  curModal = makeFakeModal({ readonly: false, inputs: [{ id: 'pName', name: 'name', type: 'text', value: '新商品', disabled: false, dataset: {} }] });
  curModal._dirtyBase = JSON.stringify([['pName', 'name', '']]);
  assert.equal(ctx.requestCloseModal(), false);
  assert.equal(confirms, 1, 'editable modal with unsaved changes MUST still prompt confirm');
  assert.equal(closed, 1);
});
