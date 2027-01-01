import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');

async function startServer() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xerp-pdf-'));
  const port = 19700 + Math.floor(Math.random() * 500);
  const child = spawn(process.execPath, [path.join(rootDir, 'src/server.js'), '--data', dir, '--port', String(port), '--host', '127.0.0.1'], {
    env: { ...process.env, XERP_NO_DEMO: '1', XERP_ADMIN_PASSWORD: 'TestPassword123!' },
    stdio: 'ignore',
  });
  const url = `http://127.0.0.1:${port}`;
  let ready = false;
  for (let i = 0; i < 60; i++) {
    try {
      const r = await fetch(`${url}/api/ping`);
      if (r.ok) { ready = true; break; }
    } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.ok(ready, 'server failed to start');
  const loginRes = await fetch(`${url}/api/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'admin', password: 'TestPassword123!' }),
  });
  const loginBody = await loginRes.json();
  assert.equal(loginRes.status, 200, `login failed: ${JSON.stringify(loginBody)}`);
  const token = loginBody.token;
  const api = async (method, p, body) => {
    const r = await fetch(`${url}${p}`, {
      method,
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    return { status: r.status, body: await r.json().catch(() => ({})) };
  };
  return {
    url,
    token,
    api,
    async close() {
      child.kill('SIGTERM');
      await new Promise((r) => setTimeout(r, 150));
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

const indexHtml = fs.readFileSync(path.join(rootDir, 'src/index.html'), 'utf8');
const mainActivityJava = fs.readFileSync(path.join(rootDir, 'android/src/com/xerp/client/MainActivity.java'), 'utf8');
const attachmentProviderJava = fs.readFileSync(path.join(rootDir, 'android/src/com/xerp/client/AttachmentProvider.java'), 'utf8');

function extractFn(src, name) {
  const start = src.indexOf(`function ${name}(`);
  const asyncStart = src.indexOf(`async function ${name}(`);
  const idx = asyncStart !== -1 && (start === -1 || asyncStart < start) ? asyncStart : start;
  assert.ok(idx !== -1, `Missing function ${name} in src/index.html`);
  let p = src.indexOf('(', idx), pDepth = 0, inStr = '', esc = false;
  for (; p < src.length; p++) {
    const ch = src[p];
    if (esc) { esc = false; continue; }
    if (inStr) { if (ch === '\\') { esc = true; continue; } if (ch === inStr) inStr = ''; continue; }
    if (ch === '"' || ch === "'" || ch === '`') { inStr = ch; continue; }
    if (ch === '(') pDepth++;
    else if (ch === ')') { pDepth--; if (pDepth === 0) break; }
  }
  let depth = 0; inStr = ''; esc = false;
  for (let i = src.indexOf('{', p); i < src.length; i++) {
    const ch = src[i];
    if (esc) { esc = false; continue; }
    if (inStr) {
      if (ch === '\\') { esc = true; continue; }
      if (ch === inStr) inStr = '';
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') { inStr = ch; continue; }
    if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) return src.slice(idx, i + 1);
    }
  }
  throw new Error(`Unclosed function ${name}`);
}

function buildViewSandbox({ nativeBridge = null, ua = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)' } = {}) {
  const state = {
    modalHtml: '',
    modalSize: '',
    toasts: [],
    createdBlobs: [],
    revokedUrls: [],
    windowOpens: [],
    downloaded: [],
    clicks: {},
    backCalls: 0,
  };
  const handlers = {};
  const $ = (sel) => {
    if (!handlers[sel]) {
      handlers[sel] = {
        onclick: null,
        oninput: null,
        onchange: null,
        style: {},
        innerHTML: '',
        textContent: '',
        disabled: false,
        contentWindow: { focus() {}, print() {} },
        querySelector: (s) => $(s),
      };
    }
    return handlers[sel];
  };
  const ctx = {
    NATIVE: nativeBridge,
    navigator: { userAgent: ua },
    LS: { get: () => 'tok-test' },
    esc: (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'),
    ic: () => '×',
    modalHead: (t) => `<div class="m-head">${t}</div>`,
    openModal: (html, size) => { state.modalHtml = html; state.modalSize = size; },
    closeModal: () => { if (handlers['#modal']?._onClose) handlers['#modal']._onClose(); },
    toast: (msg, kind) => state.toasts.push({ msg, kind }),
    printFrame: () => {},
    loadPdfJs: async () => ({ getDocument: () => ({ promise: Promise.reject(Object.assign(new Error('Invalid PDF'), { name: 'InvalidPDFException' })), destroy() {} }) }),
    loadPdfJsWorkerMainThread: async () => {},
    $,
    window: { open: (...args) => state.windowOpens.push(args), addEventListener() {}, removeEventListener() {}, devicePixelRatio: 1 },
    document: {
      querySelector: (s) => $(s),
      createElement: () => ({
        href: '',
        download: '',
        click() { state.downloaded.push({ href: this.href, download: this.download }); },
      }),
    },
    URL: {
      createObjectURL: (blob) => {
        const u = `blob:http://127.0.0.1:8686/mock-${state.createdBlobs.length + 1}`;
        state.createdBlobs.push({ u, blob });
        return u;
      },
      revokeObjectURL: (u) => state.revokedUrls.push(u),
    },
    Blob,
    Uint8Array,
    ArrayBuffer,
    TextEncoder,
    btoa: (bin) => Buffer.from(bin, 'binary').toString('base64'),
    setTimeout: (fn) => { if (typeof fn === 'function') fn(); return 1; },
    clearTimeout: () => {},
    fetch: async () => {
      throw new Error('fetch not stubbed');
    },
  };
  vm.createContext(ctx);
  const code = [
    extractFn(indexHtml, 'bytesToBase64'),
    extractFn(indexHtml, 'isAndroidWebView'),
    extractFn(indexHtml, 'shouldUseInAppPdfViewer'),
    extractFn(indexHtml, 'isValidPdfHeaderBytes'),
    extractFn(indexHtml, 'openPdfBytes'),
    extractFn(indexHtml, 'saveFile'),
    extractFn(indexHtml, 'openPdfAttachmentModal'),
    extractFn(indexHtml, 'agAttachmentView'),
  ].join('\n');
  vm.runInContext(code, ctx);
  return { ctx, state, handlers };
}

test('backend PDF attachment endpoints return inline Content-Disposition and nosniff headers', async () => {
  const srv = await startServer();
  try {
    const auth = { Authorization: `Bearer ${srv.token}` };
    const pdfBytes = Buffer.from('%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n', 'utf8');
    const pdfDataUrl = 'data:application/pdf;base64,' + pdfBytes.toString('base64');

    // Enable contracts module for full document-files + contract files coverage
    const sRes = await srv.api('GET', '/api/data');
    assert.equal(sRes.status, 200);
    const curMods = Array.isArray(sRes.body.settings?.modules) ? sRes.body.settings.modules : [];
    const putSet = await srv.api('PUT', '/api/settings', {
      ...(sRes.body.settings || {}),
      modules: [...new Set([...curMods, 'contracts', 'finance', 'sales'])],
    });
    assert.equal(putSet.status, 200);

    // Create a contract so we can test both /api/document-files/contracts/:id and /api/contracts/:id/files
    const cRes = await srv.api('POST', '/api/contracts', {
      title: 'PDF测试合同',
      kind: '销售合同',
      partyName: '测试客户',
      amount: 1000,
      date: '2026-12-17',
      status: '履行中',
    });
    assert.equal(cRes.status, 200, JSON.stringify(cRes.body));
    const contractId = cRes.body.id;

    // 1) /api/document-files/contracts/:id
    const upDoc = await srv.api('POST', `/api/document-files/contracts/${contractId}`, {
      files: [{ name: '测试合同附件.pdf', data: pdfDataUrl }],
      idempotencyKey: 'pdf-test-key-1',
    });
    assert.equal(upDoc.status, 200, JSON.stringify(upDoc.body));
    const docFileId = upDoc.body[0].id;
    const dlDoc = await fetch(`${srv.url}/api/document-files/contracts/${contractId}/${docFileId}`, { headers: auth });
    assert.equal(dlDoc.status, 200);
    assert.equal(dlDoc.headers.get('content-type'), 'application/pdf');
    assert.equal(dlDoc.headers.get('x-content-type-options'), 'nosniff');
    assert.match(dlDoc.headers.get('content-disposition') || '', /^inline; filename\*=UTF-8''/);
    assert.equal(Buffer.from(await dlDoc.arrayBuffer()).toString('utf8'), pdfBytes.toString('utf8'));

    // 2) /api/contracts/:id/files
    const upCt = await srv.api('POST', `/api/contracts/${contractId}/files`, {
      name: '合同扫描件.pdf',
      data: pdfDataUrl,
    });
    assert.equal(upCt.status, 200);
    const ctKey = upCt.body.files[0].key;
    const dlCt = await fetch(`${srv.url}/api/contracts/${contractId}/files/${ctKey}`, { headers: auth });
    assert.equal(dlCt.status, 200);
    assert.equal(dlCt.headers.get('content-type'), 'application/pdf');
    assert.equal(dlCt.headers.get('x-content-type-options'), 'nosniff');
    assert.match(dlCt.headers.get('content-disposition') || '', /^inline; filename\*=UTF-8''/);
    assert.equal(Buffer.from(await dlCt.arrayBuffer()).toString('utf8'), pdfBytes.toString('utf8'));
  } finally {
    await srv.close();
  }
});

test('Web desktop PDF preview uses inline iframe + download button; image preview unaffected', async () => {
  const { ctx, state, handlers } = buildViewSandbox({ nativeBridge: null });
  const pdfBytes = Buffer.from('%PDF-1.4\nhello', 'utf8');
  ctx.fetch = async () => ({
    ok: true,
    headers: { get: (k) => (k.toLowerCase() === 'content-type' ? 'application/pdf' : null) },
    arrayBuffer: async () => pdfBytes.buffer.slice(pdfBytes.byteOffset, pdfBytes.byteOffset + pdfBytes.byteLength),
  });

  await ctx.agAttachmentView({ name: '报价单.pdf', mime: 'application/pdf', size: pdfBytes.length }, '/api/test/1', () => { state.backCalls++; });
  assert.match(state.modalHtml, /<iframe id="agPdf"/);
  assert.match(state.modalHtml, /id="pdfDlBtn"/);
  assert.match(state.modalHtml, /id="pdfModeSwitchBtn"/);
  assert.equal(state.createdBlobs.length, 1);
  assert.equal(state.windowOpens.length, 0);

  // Clicking download button triggers browser download
  handlers['#pdfDlBtn'].onclick();
  assert.equal(state.downloaded.length, 1);
  assert.equal(state.downloaded[0].download, '报价单.pdf');

  // Image preview on desktop still renders #agBigImage + rotate/zoom
  const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
  ctx.fetch = async () => ({
    ok: true,
    headers: { get: (k) => (k.toLowerCase() === 'content-type' ? 'image/png' : null) },
    arrayBuffer: async () => pngBytes.buffer.slice(pngBytes.byteOffset, pngBytes.byteOffset + pngBytes.byteLength),
  });
  await ctx.agAttachmentView({ name: '收据.png', mime: 'image/png', size: pngBytes.length }, '/api/test/2', () => {});
  assert.match(state.modalHtml, /id="agBigImage"/);
  assert.doesNotMatch(state.modalHtml, /<iframe/);
});

test('Android app (new APK with NATIVE.openFile) defaults to in-app PDF viewer with explicit external open & download', async () => {
  const opened = [];
  const saved = [];
  const nativeBridge = {
    openFile: (name, mime, b64) => opened.push({ name, mime, b64 }),
    saveFile: (name, mime, b64) => saved.push({ name, mime, b64 }),
  };
  const { ctx, state, handlers } = buildViewSandbox({
    nativeBridge,
    ua: 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/120.0 Mobile Safari/537.36 XerpAndroid/2.22.1',
  });
  const pdfBytes = Buffer.from('%PDF-1.4\nandroid-preview', 'utf8');
  ctx.fetch = async () => ({
    ok: true,
    headers: { get: (k) => (k.toLowerCase() === 'content-type' ? 'application/pdf' : null) },
    arrayBuffer: async () => pdfBytes.buffer.slice(pdfBytes.byteOffset, pdfBytes.byteOffset + pdfBytes.byteLength),
  });

  await ctx.agAttachmentView({ name: '送货单.pdf', mime: 'application/pdf', size: pdfBytes.length }, '/api/test/pdf', () => { state.backCalls++; });

  // Defaults to built-in in-app viewer: no dead iframe, no blob URL, no window.open, no auto external open
  assert.doesNotMatch(state.modalHtml, /<iframe/);
  assert.equal(state.createdBlobs.length, 0);
  assert.equal(state.windowOpens.length, 0);
  assert.match(state.modalHtml, /class="pdf-tb"/);
  assert.match(state.modalHtml, /id="pdfExtBtn"/);
  assert.match(state.modalHtml, /外部应用打开/);
  assert.equal(opened.length, 0);

  // Explicit click opens via NATIVE.openFile with exact PDF bytes
  handlers['#pdfExtBtn'].onclick();
  assert.equal(opened.length, 1);
  assert.equal(opened[0].name, '送货单.pdf');
  assert.equal(opened[0].mime, 'application/pdf');
  assert.equal(Buffer.from(opened[0].b64, 'base64').toString('utf8'), pdfBytes.toString('utf8'));

  // Clicking save button invokes NATIVE.saveFile
  handlers['#pdfDlBtn'].onclick();
  assert.equal(saved.length, 1);
  assert.equal(saved[0].name, '送货单.pdf');
  assert.equal(saved[0].mime, 'application/pdf');

  // Image attachment on Android app STILL previews inline via <img>
  const imgBytes = Buffer.from([0xff, 0xd8, 0xff, 0xe0]);
  ctx.fetch = async () => ({
    ok: true,
    headers: { get: (k) => (k.toLowerCase() === 'content-type' ? 'image/jpeg' : null) },
    arrayBuffer: async () => imgBytes.buffer.slice(imgBytes.byteOffset, imgBytes.byteOffset + imgBytes.byteLength),
  });
  await ctx.agAttachmentView({ name: '签收照.jpg', mime: 'image/jpeg', size: imgBytes.length }, '/api/test/img', () => {});
  assert.match(state.modalHtml, /id="agBigImage"/);
  assert.equal(opened.length, 1);
});

test('Android app (legacy APK with only NATIVE.saveFile) uses in-app viewer and falls back to saveFile without external-open button', async () => {
  const saved = [];
  const nativeBridge = {
    saveFile: (name, mime, b64) => saved.push({ name, mime, b64 }),
  };
  const { ctx, state, handlers } = buildViewSandbox({
    nativeBridge,
    ua: 'Mozilla/5.0 (Linux; Android 12; wv) AppleWebKit/537.36 XerpAndroid/2.21.0',
  });
  const pdfBytes = Buffer.from('%PDF-1.4\nlegacy-apk', 'utf8');
  ctx.fetch = async () => ({
    ok: true,
    headers: { get: (k) => (k.toLowerCase() === 'content-type' ? 'application/pdf' : null) },
    arrayBuffer: async () => pdfBytes.buffer.slice(pdfBytes.byteOffset, pdfBytes.byteOffset + pdfBytes.byteLength),
  });

  await ctx.agAttachmentView({ name: '对账单.pdf', mime: 'application/pdf', size: pdfBytes.length }, '/api/test/pdf', () => {});
  assert.doesNotMatch(state.modalHtml, /<iframe/);
  assert.equal(state.createdBlobs.length, 0);
  assert.match(state.modalHtml, /class="pdf-tb"/);
  assert.doesNotMatch(state.modalHtml, /id="pdfExtBtn"/);
  assert.equal(saved.length, 0); // Does not abruptly open save dialog before user taps

  handlers['#pdfDlBtn'].onclick();
  assert.equal(saved.length, 1);
  assert.equal(saved[0].name, '对账单.pdf');
  assert.equal(saved[0].mime, 'application/pdf');
  assert.equal(Buffer.from(saved[0].b64, 'base64').toString('utf8'), pdfBytes.toString('utf8'));
});

test('Android Java sources block blob: intents and expose read-only ContentProvider PDF preview', () => {
  // MainActivity.java guards blob: before ACTION_VIEW
  const overrideIdx = mainActivityJava.indexOf('shouldOverrideUrlLoading');
  const blobGuardIdx = mainActivityJava.indexOf('"blob".equals(scheme)', overrideIdx);
  const actionViewIdx = mainActivityJava.indexOf('new Intent(Intent.ACTION_VIEW, u)', overrideIdx);
  assert.ok(overrideIdx !== -1 && blobGuardIdx !== -1 && actionViewIdx !== -1);
  assert.ok(blobGuardIdx < actionViewIdx, 'blob: guard must run before Intent.ACTION_VIEW');

  // Bridge.openFile uses content://...attachments/preview/... with FLAG_GRANT_READ_URI_PERMISSION
  assert.match(mainActivityJava, /@JavascriptInterface\s+public\s+void\s+openFile\(/);
  assert.match(mainActivityJava, /appendPath\("preview"\)/);
  assert.match(mainActivityJava, /FLAG_GRANT_READ_URI_PERMISSION/);
  assert.match(mainActivityJava, /Intent\.createChooser\(/);

  // AttachmentProvider.java enforces read-only preview PDF regex and preserves camera capture
  assert.match(attachmentProviderJava, /pdf-\[A-Za-z0-9_-\]\+\\\\\.pdf/);
  assert.match(attachmentProviderJava, /preview is read-only/);
  assert.match(attachmentProviderJava, /"application\/pdf"/);
  assert.match(attachmentProviderJava, /capture-\[A-Za-z0-9-\]\+\\\\\.jpg/);
});
