import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import vm from 'node:vm';
import net from 'node:net';
import { spawn } from 'node:child_process';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const HTML = fs.readFileSync(path.join(ROOT, 'src/index.html'), 'utf8');
const SERVER = fs.readFileSync(path.join(ROOT, 'src/server.js'), 'utf8');

function freePort() {
  return new Promise(resolve => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
  });
}

async function startServer(dataDir) {
  const port = await freePort();
  return new Promise((resolve, reject) => {
    const p = spawn(process.execPath, [path.join(ROOT, 'src/server.js'), '--data', dataDir, '--port', String(port)], {
      env: { ...process.env, XERP_DEMO: '0', XERP_NO_DEMO: '1', XERP_STATS_URL: '', XERP_FEEDBACK_URL: '', XERP_CLOUD_URL: '' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '', err = '';
    const timer = setTimeout(() => { p.kill(); reject(new Error('server timeout: ' + out + err)); }, 15000);
    p.stdout.on('data', c => {
      out += c.toString();
      if (out.includes(String(port))) {
        clearTimeout(timer);
        resolve({
          base: `http://127.0.0.1:${port}`,
          stop: () => new Promise(r => {
            if (p.exitCode !== null) return r();
            const t = setTimeout(() => { try { p.kill('SIGKILL'); } catch {} r(); }, 2000);
            p.once('exit', () => { clearTimeout(t); r(); });
            try { p.kill('SIGTERM'); } catch { clearTimeout(t); r(); }
          }),
        });
      }
    });
    p.stderr.on('data', c => { err += c.toString(); });
    p.once('exit', code => { clearTimeout(timer); reject(new Error('exited ' + code + ': ' + err)); });
  });
}

async function req(base, method, urlPath, body, token) {
  const res = await fetch(base + urlPath, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let data = {};
  try { data = JSON.parse(text); } catch { data = { raw: text }; }
  return { status: res.status, data, headers: res.headers };
}

test('fid379(2): repair done banner no longer duplicates 已', () => {
  assert.ok(HTML.includes('<span>工单${o.status}，如需修改或删除需经过审核确认。</span>'));
  assert.ok(!HTML.includes('<span>工单已${o.status}，如需修改或删除需经过审核确认。</span>'));
});

test('fid383: sales order import accepts template CSV, varied date formats, Excel serials, empty date, and rejects invalid dates', async () => {
  // 1. Frontend parseCSV + normSoDate + parseAoa VM check
  const soStart = HTML.indexOf('const normSoDate = v => {');
  const soEnd = HTML.indexOf('  let fileRows = null;', soStart);
  assert.ok(soStart > 0 && soEnd > soStart);
  const parseCsvStart = HTML.indexOf('function parseCSV(t)');
  const parseCsvEnd = HTML.indexOf('\nasync function readSheet', parseCsvStart);
  const ctx = vm.createContext({});
  vm.runInContext(HTML.slice(parseCsvStart, parseCsvEnd) + '\n' + HTML.slice(soStart, soEnd) + '\nthis.parseAoa = parseAoa; this.normSoDate = normSoDate;', ctx);

  // Exact output of exportCSV template download
  const tplCsv = '\uFEFF"订单分组号","客户","收货人","电话","收货地址","货品编号或69码","数量","单价","日期","备注"\n"SO-G1","示例客户","张三","13800138000","广东省深圳市南山区科技园南区100号","A1001","2","","2026-12-28","代发示例"';
  const rows = ctx.parseAoa(ctx.parseCSV(tplCsv.replace(/^\uFEFF/, '')));
  assert.equal(rows.length, 1);
  assert.equal(rows[0].date, '2026-12-28');
  assert.equal(ctx.normSoDate('2026/1/5'), '2026-01-05');
  assert.equal(ctx.normSoDate('2026.1.5'), '2026-01-05');
  assert.equal(ctx.normSoDate('2026年1月5日'), '2026-01-05');
  assert.equal(ctx.normSoDate('2026-12-28 14:30:00'), '2026-12-28');
  assert.equal(ctx.normSoDate("'2026-12-28"), '2026-12-28');
  assert.equal(ctx.normSoDate(' ２０２６／１／５ '), '2026-01-05');
  assert.equal(ctx.normSoDate(46384), '2026-12-28'); // Excel serial for 2026-12-28
  assert.equal(ctx.normSoDate(''), '');
  assert.equal(ctx.normSoDate('bad-date'), 'bad-date');

  // 2. Backend HTTP integration
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'xerp-gb383-'));
  const app = await startServer(tmpDir);
  try {
    const login = await req(app.base, 'POST', '/api/login', { username: 'admin', password: 'admin123' });
    const tok = login.data.token;
    await req(app.base, 'PUT', '/api/settings', { modules: ['inventory', 'products', 'sales', 'parties'] }, tok);
    const p = await req(app.base, 'POST', '/api/products', { name: '示例商品', sku: 'A1001', unit: '个', price: 10, cost: 5, stock: 100 }, tok);
    assert.equal(p.status, 200);

    const validCases = [
      ['G-ISO', '2026-12-28', '2026-12-28'],
      ['G-SLASH', '2026/1/5', '2026-01-05'],
      ['G-DASH', '2026-1-5', '2026-01-05'],
      ['G-DOT', '2026.1.5', '2026-01-05'],
      ['G-CN', '2026年1月5日', '2026-01-05'],
      ['G-TIME', '2026-12-28 13:14:15', '2026-12-28'],
      ['G-SER-N', 46384, '2026-12-28'],
      ['G-SER-S', '46384', '2026-12-28'],
      ['G-QUOTE', "'2026-12-20", '2026-12-20'],
      ['G-FULLW', ' ２０２６／１／９ ', '2026-01-09'],
      ['G-EMPTY', '', null],
    ];
    for (const [orderNo, dateVal, expected] of validCases) {
      const r = await req(app.base, 'POST', '/api/orders/sales/import', {
        rows: [{ orderNo, customer: '客户A', receiver: '张三', phone: '13800138000', address: '深圳市南山区100号', code: 'A1001', qty: 1, date: dateVal }],
      }, tok);
      assert.equal(r.status, 200, `case ${orderNo} date=${JSON.stringify(dateVal)}: ${JSON.stringify(r.data)}`);
      if (expected) {
        const d = await req(app.base, 'GET', '/api/data', undefined, tok);
        const created = d.data.data.sales.find(o => o.importOrderNo === orderNo);
        assert.equal(created.date, expected, `date mismatch for ${orderNo}`);
      }
    }

    for (const bad of ['2026-02-30', '2026-13-01', 'abc', '999999', 999999, 0]) {
      const r = await req(app.base, 'POST', '/api/orders/sales/import', {
        rows: [{ orderNo: 'G-BAD-' + String(bad), customer: '客户A', receiver: '张三', phone: '13800138000', address: '深圳市', code: 'A1001', qty: 1, date: bad }],
      }, tok);
      assert.equal(r.status, 400, `expected 400 for bad date ${JSON.stringify(bad)}, got ${r.status}`);
      assert.match(r.data.error, /日期无效/);
    }
  } finally {
    await app.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('fid384(1): project docs support xls/doc/ppt/pptx/csv, delete versions safely, preserve shared sha256, and unblock project delete', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'xerp-gb384-'));
  const app = await startServer(tmpDir);
  const k = () => crypto.randomUUID();
  const sha = buf => crypto.createHash('sha256').update(buf).digest('hex');

  try {
    const login = await req(app.base, 'POST', '/api/login', { username: 'admin', password: 'admin123' });
    const tok = login.data.token;
    await req(app.base, 'PUT', '/api/settings', { modules: ['inventory', 'products', 'projects', 'production', 'bom'] }, tok);

    // Create a second reviewer user with project.publish to test published-version delete guard
    const pubRole = await req(app.base, 'POST', '/api/roles', {
      name: '项目审核员',
      perms: ['project.view', 'project.document', 'project.publish', 'project.download'],
    }, tok);
    assert.equal(pubRole.status, 200);
    await req(app.base, 'POST', '/api/users', { username: 'reviewer', name: '审核员', password: 'password123', roleId: pubRole.data.id }, tok);
    const revLogin = await req(app.base, 'POST', '/api/login', { username: 'reviewer', password: 'password123' });
    const revTok = revLogin.data.token;

    const p1 = await req(app.base, 'POST', '/api/projects', { name: '项目A', code: 'PRJ-A', idempotencyKey: k() }, tok);
    const p2 = await req(app.base, 'POST', '/api/projects', { name: '项目B', code: 'PRJ-B', idempotencyKey: k() }, tok);
    assert.equal(p1.status, 200);
    assert.equal(p2.status, 200);

    const uploadDoc = async (pid, name, buf, revision = 'A') => {
      const h = sha(buf);
      const u = await req(app.base, 'POST', `/api/projects/${pid}/uploads`, { name, size: buf.length, sha256: h, idempotencyKey: k() }, tok);
      assert.equal(u.status, 200, JSON.stringify(u.data));
      const ch = await req(app.base, 'POST', `/api/projects/${pid}/uploads/${u.data.id}/chunks`, { seq: 0, data: buf.toString('base64'), idempotencyKey: k() }, tok);
      assert.equal(ch.status, 200);
      const done = await req(app.base, 'POST', `/api/projects/${pid}/uploads/${u.data.id}/complete`, { idempotencyKey: k() }, tok);
      assert.equal(done.status, 200);
      const ver = await req(app.base, 'POST', `/api/projects/${pid}/documents`, { title: name, revision, fileId: done.data.id, idempotencyKey: k() }, tok);
      assert.equal(ver.status, 200);
      return { file: done.data, version: ver.data, hash: h };
    };

    // Upload legacy & modern office formats
    const sharedBuf = Buffer.from('legacy-xls-shared-content-bytes');
    for (const ext of ['xls', 'doc', 'ppt', 'pptx', 'csv']) {
      const up = await uploadDoc(p1.data.id, `sample.${ext}`, ext === 'xls' ? sharedBuf : Buffer.from(`content-${ext}`), 'A');
      // Preview should cleanly return 415 for Office/CSV (no inline HTML execution)
      const prevRes = await fetch(`${app.base}/api/projects/${p1.data.id}/document-versions/${up.version.id}/file?preview=1`, {
        headers: { Authorization: 'Bearer ' + tok },
      });
      assert.equal(prevRes.status, 415, `expected 415 preview for .${ext}`);
      // Download should return 200 attachment
      const dlRes = await fetch(`${app.base}/api/projects/${p1.data.id}/document-versions/${up.version.id}/file`, {
        headers: { Authorization: 'Bearer ' + tok },
      });
      assert.equal(dlRes.status, 200, `expected 200 download for .${ext}`);
      assert.match(dlRes.headers.get('content-disposition') || '', /^attachment;/);
      if (ext !== 'xls') {
        const delRes = await req(app.base, 'DELETE', `/api/projects/${p1.data.id}/document-versions/${up.version.id}`, { idempotencyKey: k() }, tok);
        assert.equal(delRes.status, 200, `delete draft .${ext} failed: ${JSON.stringify(delRes.data)}`);
      }
    }

    // Shared sha256 test: same xls content uploaded to Project B
    const p1Docs = await req(app.base, 'GET', `/api/projects/${p1.data.id}/documents`, undefined, tok);
    const xlsVer = p1Docs.data.versions[0];
    const xlsHash = sha(sharedBuf);
    const p2Xls = await uploadDoc(p2.data.id, 'sample2.xls', sharedBuf, 'A');
    assert.equal(p2Xls.hash, xlsHash);

    // Submit & publish xlsVer on Project A; direct delete must be rejected 409
    const sub = await req(app.base, 'POST', `/api/projects/${p1.data.id}/document-versions/${xlsVer.id}/actions/submit`, { idempotencyKey: k() }, tok);
    assert.equal(sub.status, 200, JSON.stringify(sub.data));
    await req(app.base, 'POST', `/api/projects/${p1.data.id}/members`, { userId: revLogin.data.user.id, role: 'reviewer', idempotencyKey: k() }, tok);
    const pub = await req(app.base, 'POST', `/api/projects/${p1.data.id}/document-versions/${xlsVer.id}/actions/publish`, { idempotencyKey: k() }, revTok);
    assert.equal(pub.status, 200, JSON.stringify(pub.data));
    const delPub = await req(app.base, 'DELETE', `/api/projects/${p1.data.id}/document-versions/${xlsVer.id}`, { idempotencyKey: k() }, tok);
    assert.equal(delPub.status, 409);

    // Void then delete on Project A; shared blob on disk MUST survive for Project B
    await req(app.base, 'POST', `/api/projects/${p1.data.id}/document-versions/${xlsVer.id}/actions/void`, { reason: '测试作废', idempotencyKey: k() }, revTok);
    const delVoid = await req(app.base, 'DELETE', `/api/projects/${p1.data.id}/document-versions/${xlsVer.id}`, { idempotencyKey: k() }, tok);
    assert.equal(delVoid.status, 200);
    assert.ok(fs.existsSync(path.join(tmpDir, 'project-files', xlsHash)), 'shared sha256 blob must be preserved for Project B');

    // Now Project A has zero docs & only completed upload history -> DELETE project MUST succeed!
    const delProjA = await req(app.base, 'DELETE', `/api/projects/${p1.data.id}`, { idempotencyKey: k() }, tok);
    assert.equal(delProjA.status, 200, JSON.stringify(delProjA.data));

    // Delete Project B's xls doc -> blob should now be garbage-collected and Project B deletable
    const delP2Doc = await req(app.base, 'DELETE', `/api/projects/${p2.data.id}/document-versions/${p2Xls.version.id}`, { idempotencyKey: k() }, tok);
    assert.equal(delP2Doc.status, 200);
    assert.ok(!fs.existsSync(path.join(tmpDir, 'project-files', xlsHash)), 'unreferenced sha256 blob should be removed');
    const delProjB = await req(app.base, 'DELETE', `/api/projects/${p2.data.id}`, { idempotencyKey: k() }, tok);
    assert.equal(delProjB.status, 200);
  } finally {
    await app.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('fid385(2): image viewer opens fitted to viewport with zoom/actual/fit controls and pinch-to-zoom handlers', () => {
  const start = HTML.indexOf('function bindImageZoomViewer(');
  const end = HTML.indexOf('\nconst AG_DOCUMENTS=', start);
  assert.ok(start > 0 && end > start);

  const listeners = {};
  const mkEl = (tag = 'div') => ({
    tag, style: {}, dataset: {}, value: '100', textContent: '', innerHTML: '',
    addEventListener(type, fn) { (listeners[type] ||= []).push(fn); },
    querySelector() { return mkEl(); },
    querySelectorAll() { return []; },
    remove() {},
  });
  const wrap = mkEl('div'), im = mkEl('img'), slider = mkEl('input'), fitBtn = mkEl('button'), actualBtn = mkEl('button'), minusBtn = mkEl('button'), plusBtn = mkEl('button'), pctEl = mkEl('span');
  const ctx = vm.createContext({
    document: { createElement: mkEl, body: { append() {} } },
    esc: s => String(s ?? ''),
    printFrame() {},
  });
  vm.runInContext(HTML.slice(start, end), ctx);
  const v = ctx.bindImageZoomViewer(wrap, im, slider, { fitBtn, actualBtn, minusBtn, plusBtn, pctEl, maxFitH: '62vh' });

  // Initial state: fitted whole image, NOT width:100% + maxWidth:none
  assert.equal(im.style.maxWidth, '100%');
  assert.equal(im.style.maxHeight, '62vh');
  assert.equal(im.style.width, 'auto');
  assert.equal(pctEl.textContent, '适应');

  // Double pinch zoom 100px -> 200px => 200%
  listeners.touchstart[0]({ touches: [{ clientX: 0, clientY: 0 }, { clientX: 100, clientY: 0 }] });
  let prevented = false;
  listeners.touchmove[0]({ touches: [{ clientX: 0, clientY: 0 }, { clientX: 200, clientY: 0 }], preventDefault() { prevented = true; } });
  assert.equal(prevented, true);
  assert.equal(im.style.width, '200%');
  assert.equal(im.style.maxWidth, 'none');
  assert.equal(pctEl.textContent, '200%');
  listeners.touchend[0]({ touches: [] });

  // Fit button resets cleanly
  fitBtn.onclick();
  assert.equal(im.style.maxWidth, '100%');
  assert.equal(im.style.width, 'auto');
  assert.equal(pctEl.textContent, '适应');

  // Actual 100% button shows native resolution
  actualBtn.onclick();
  assert.equal(im.style.maxWidth, 'none');
  assert.equal(im.style.maxHeight, 'none');
  assert.equal(im.style.width, 'auto');

  // Rotation works
  v.rotate(90);
  assert.equal(im.style.transform, 'rotate(90deg)');
  assert.ok(HTML.includes('id="agImgFit"') && HTML.includes('id="agImgActual"') && HTML.includes('data-photo-fit') && HTML.includes('data-photo-actual'));
});
