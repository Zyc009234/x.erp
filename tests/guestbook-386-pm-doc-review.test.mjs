import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import vm from 'node:vm';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const HTML = fs.readFileSync(path.join(ROOT, 'src/index.html'), 'utf8');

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
    p.once('exit', code => { clearTimeout(timer); if (code) reject(new Error(`exit ${code}: ${out}${err}`)); });
  });
}

async function req(base, method, url, body, token) {
  const res = await fetch(base + url, {
    method,
    headers: {
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...(token ? { Authorization: 'Bearer ' + token } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  let data;
  try { data = JSON.parse(text); } catch { data = text; }
  return { status: res.status, data };
}

test('fid386: solo admin can withdraw or self-publish pending doc & self-approve proposal; no deadlock on close/delete', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'xerp-gb386-solo-'));
  const app = await startServer(tmpDir);
  const k = () => crypto.randomUUID();
  const sha = buf => crypto.createHash('sha256').update(buf).digest('hex');

  try {
    const login = await req(app.base, 'POST', '/api/login', { username: 'admin', password: 'admin123' });
    assert.equal(login.status, 200);
    const tok = login.data.token;
    await req(app.base, 'PUT', '/api/settings', { modules: ['inventory', 'products', 'projects', 'production', 'bom'] }, tok);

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
      return ver.data;
    };

    // Scenario 1a: Create project, upload drawing, submit, withdraw, re-submit, solo publish, solo project lifecycle -> close
    const p1 = await req(app.base, 'POST', '/api/projects', { name: '单人项目结项', code: 'SOLO-1', idempotencyKey: k() }, tok);
    assert.equal(p1.status, 200);
    const v1 = await uploadDoc(p1.data.id, 'drawing.pdf', Buffer.from('%PDF-1.7\nsolo-drawing-bytes\n'), 'A');

    let subDoc = await req(app.base, 'POST', `/api/projects/${p1.data.id}/document-versions/${v1.id}/actions/submit`, { idempotencyKey: k() }, tok);
    assert.equal(subDoc.status, 200);
    assert.equal(subDoc.data.status, '待审核');

    const docsRes = await req(app.base, 'GET', `/api/projects/${p1.data.id}/documents`, undefined, tok);
    assert.equal(docsRes.status, 200);
    assert.equal(docsRes.data.hasOtherPublisher, false);

    const detailRes = await req(app.base, 'GET', `/api/projects/${p1.data.id}`, undefined, tok);
    assert.equal(detailRes.status, 200);
    assert.equal(detailRes.data.hasOtherApprover, false);

    // Withdraw back to draft
    const wdDoc = await req(app.base, 'POST', `/api/projects/${p1.data.id}/document-versions/${v1.id}/actions/withdraw`, { idempotencyKey: k() }, tok);
    assert.equal(wdDoc.status, 200, JSON.stringify(wdDoc.data));
    assert.equal(wdDoc.data.status, '草稿');

    // Submit again and solo publish
    subDoc = await req(app.base, 'POST', `/api/projects/${p1.data.id}/document-versions/${v1.id}/actions/submit`, { idempotencyKey: k() }, tok);
    assert.equal(subDoc.status, 200);
    const pubDoc = await req(app.base, 'POST', `/api/projects/${p1.data.id}/document-versions/${v1.id}/actions/publish`, { idempotencyKey: k() }, tok);
    assert.equal(pubDoc.status, 200, JSON.stringify(pubDoc.data));
    assert.equal(pubDoc.data.status, '已发布');

    // Verify soloSelfApprove recorded in project_approvals
    const db = new DatabaseSync(path.join(tmpDir, 'erp.db'), { readOnly: true });
    const appRows = db.prepare('SELECT data FROM project_approvals WHERE project_id = ?').all(p1.data.id).map(r => JSON.parse(r.data));
    db.close();
    assert.ok(appRows.some(a => a.action === 'document-withdraw' && a.versionId === v1.id));
    assert.ok(appRows.some(a => a.action === 'document-publish' && a.versionId === v1.id && a.soloSelfApprove === true));

    // Solo project proposal submit -> approve -> accept -> close
    let proj = p1.data;
    const pSub = await req(app.base, 'POST', `/api/projects/${proj.id}/actions/submit`, { version: proj.version, idempotencyKey: k() }, tok);
    assert.equal(pSub.status, 200);
    assert.equal(pSub.data.status, '待批准');
    const pApp = await req(app.base, 'POST', `/api/projects/${proj.id}/actions/approve`, { version: pSub.data.version, idempotencyKey: k() }, tok);
    assert.equal(pApp.status, 200, JSON.stringify(pApp.data));
    assert.equal(pApp.data.status, '执行中');
    const pAcc = await req(app.base, 'POST', `/api/projects/${proj.id}/actions/accept`, { version: pApp.data.version, idempotencyKey: k() }, tok);
    assert.equal(pAcc.status, 200, JSON.stringify(pAcc.data));
    const pClose = await req(app.base, 'POST', `/api/projects/${proj.id}/actions/close`, { version: pAcc.data.version, idempotencyKey: k() }, tok);
    assert.equal(pClose.status, 200, JSON.stringify(pClose.data));
    assert.equal(pClose.data.status, '已完结');

    // Verify soloSelfApprove recorded for project approval
    const db2 = new DatabaseSync(path.join(tmpDir, 'erp.db'), { readOnly: true });
    const appRows2 = db2.prepare('SELECT data FROM project_approvals WHERE project_id = ?').all(p1.data.id).map(r => JSON.parse(r.data));
    db2.close();
    assert.ok(appRows2.some(a => a.action === 'approve' && a.soloSelfApprove === true));

    // Scenario 1b: Pending doc withdrawn & deleted -> empty project can be deleted cleanly
    const p2 = await req(app.base, 'POST', '/api/projects', { name: '单人撤回删项目', code: 'SOLO-2', idempotencyKey: k() }, tok);
    assert.equal(p2.status, 200);
    const v2 = await uploadDoc(p2.data.id, 'tmp.pdf', Buffer.from('%PDF-1.7\nsolo-tmp-bytes\n'), 'A');
    const sub2 = await req(app.base, 'POST', `/api/projects/${p2.data.id}/document-versions/${v2.id}/actions/submit`, { idempotencyKey: k() }, tok);
    assert.equal(sub2.status, 200);
    const wd2 = await req(app.base, 'POST', `/api/projects/${p2.data.id}/document-versions/${v2.id}/actions/withdraw`, { idempotencyKey: k() }, tok);
    assert.equal(wd2.status, 200);
    const delV2 = await req(app.base, 'DELETE', `/api/projects/${p2.data.id}/document-versions/${v2.id}`, { idempotencyKey: k() }, tok);
    assert.equal(delV2.status, 200);
    const delP2 = await req(app.base, 'DELETE', `/api/projects/${p2.data.id}`, { idempotencyKey: k() }, tok);
    assert.equal(delP2.status, 200, JSON.stringify(delP2.data));

    // Scenario 1c: Solo reject with reason
    const p3 = await req(app.base, 'POST', '/api/projects', { name: '单人驳回测试', code: 'SOLO-3', idempotencyKey: k() }, tok);
    const v3 = await uploadDoc(p3.data.id, 'rej.pdf', Buffer.from('%PDF-1.7\nsolo-rej-bytes\n'), 'A');
    await req(app.base, 'POST', `/api/projects/${p3.data.id}/document-versions/${v3.id}/actions/submit`, { idempotencyKey: k() }, tok);
    const rej3 = await req(app.base, 'POST', `/api/projects/${p3.data.id}/document-versions/${v3.id}/actions/reject`, { reason: '图号有误', idempotencyKey: k() }, tok);
    assert.equal(rej3.status, 200);
    assert.equal(rej3.data.status, '已驳回');
  } finally {
    await app.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('fid386: multi-user SoD preserved; disabled reviewer restores solo mode; viewer cannot withdraw others doc', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'xerp-gb386-multi-'));
  const app = await startServer(tmpDir);
  const k = () => crypto.randomUUID();
  const sha = buf => crypto.createHash('sha256').update(buf).digest('hex');

  try {
    const login = await req(app.base, 'POST', '/api/login', { username: 'admin', password: 'admin123' });
    const tok = login.data.token;
    await req(app.base, 'PUT', '/api/settings', { modules: ['inventory', 'products', 'projects', 'production', 'bom'] }, tok);

    // Create reviewer user with full project review perms
    const revRole = await req(app.base, 'POST', '/api/roles', {
      name: '项目独立审批员',
      perms: ['project.view', 'project.document', 'project.publish', 'project.approve', 'project.download'],
    }, tok);
    assert.equal(revRole.status, 200);
    const revUser = await req(app.base, 'POST', '/api/users', { username: 'reviewer', name: '审批员', password: 'password123', roleId: revRole.data.id }, tok);
    assert.equal(revUser.status, 200);
    const revLogin = await req(app.base, 'POST', '/api/login', { username: 'reviewer', password: 'password123' });
    const revTok = revLogin.data.token;

    // Create viewer user (no upload/publish)
    const viewRole = await req(app.base, 'POST', '/api/roles', {
      name: '项目只读员',
      perms: ['project.view', 'project.document'],
    }, tok);
    assert.equal(viewRole.status, 200);
    const viewUser = await req(app.base, 'POST', '/api/users', { username: 'viewer', name: '只读员', password: 'password123', roleId: viewRole.data.id }, tok);
    assert.equal(viewUser.status, 200);
    const viewLogin = await req(app.base, 'POST', '/api/login', { username: 'viewer', password: 'password123' });
    const viewTok = viewLogin.data.token;

    const p = await req(app.base, 'POST', '/api/projects', { name: '多人项目SoD', code: 'MULTI-1', idempotencyKey: k() }, tok);
    assert.equal(p.status, 200);
    await req(app.base, 'POST', `/api/projects/${p.data.id}/members`, { userId: revUser.data.id, role: 'reviewer', idempotencyKey: k() }, tok);
    await req(app.base, 'POST', `/api/projects/${p.data.id}/members`, { userId: viewUser.data.id, role: 'viewer', idempotencyKey: k() }, tok);

    // Upload & submit doc as admin
    const buf = Buffer.from('%PDF-1.7\nmulti-doc-bytes\n');
    const u = await req(app.base, 'POST', `/api/projects/${p.data.id}/uploads`, { name: 'm.pdf', size: buf.length, sha256: sha(buf), idempotencyKey: k() }, tok);
    await req(app.base, 'POST', `/api/projects/${p.data.id}/uploads/${u.data.id}/chunks`, { seq: 0, data: buf.toString('base64'), idempotencyKey: k() }, tok);
    const done = await req(app.base, 'POST', `/api/projects/${p.data.id}/uploads/${u.data.id}/complete`, { idempotencyKey: k() }, tok);
    const v = await req(app.base, 'POST', `/api/projects/${p.data.id}/documents`, { title: '多人工艺图', revision: 'A', fileId: done.data.id, idempotencyKey: k() }, tok);
    assert.equal(v.status, 200);
    await req(app.base, 'POST', `/api/projects/${p.data.id}/document-versions/${v.data.id}/actions/submit`, { idempotencyKey: k() }, tok);

    // Even WITHOUT adding another user as member on another project, system-wide SoD MUST still be true
    const pOther = await req(app.base, 'POST', '/api/projects', { name: '未加成员防绕过', code: 'MULTI-2', idempotencyKey: k() }, tok);
    const dOther = await req(app.base, 'GET', `/api/projects/${pOther.data.id}/documents`, undefined, tok);
    assert.equal(dOther.data.hasOtherPublisher, true);
    const detOther = await req(app.base, 'GET', `/api/projects/${pOther.data.id}`, undefined, tok);
    assert.equal(detOther.data.hasOtherApprover, true);

    // Flags true in multi-user deployment
    const docsRes = await req(app.base, 'GET', `/api/projects/${p.data.id}/documents`, undefined, tok);
    assert.equal(docsRes.data.hasOtherPublisher, true);

    // Admin self-publish & self-reject MUST be rejected 403
    const selfPub = await req(app.base, 'POST', `/api/projects/${p.data.id}/document-versions/${v.data.id}/actions/publish`, { idempotencyKey: k() }, tok);
    assert.equal(selfPub.status, 403);
    assert.match(selfPub.data.error || '', /不能发布本人版本/);
    const selfRej = await req(app.base, 'POST', `/api/projects/${p.data.id}/document-versions/${v.data.id}/actions/reject`, { reason: '自驳回', idempotencyKey: k() }, tok);
    assert.equal(selfRej.status, 403);

    // Viewer without upload/publish MUST NOT withdraw others' pending doc (403)
    const viewerWd = await req(app.base, 'POST', `/api/projects/${p.data.id}/document-versions/${v.data.id}/actions/withdraw`, { idempotencyKey: k() }, viewTok);
    assert.equal(viewerWd.status, 403);

    // Submitter (admin) CAN withdraw back to draft, then re-submit
    const wd = await req(app.base, 'POST', `/api/projects/${p.data.id}/document-versions/${v.data.id}/actions/withdraw`, { idempotencyKey: k() }, tok);
    assert.equal(wd.status, 200);
    assert.equal(wd.data.status, '草稿');
    await req(app.base, 'POST', `/api/projects/${p.data.id}/document-versions/${v.data.id}/actions/submit`, { idempotencyKey: k() }, tok);

    // Independent reviewer publishes -> 200
    const revPub = await req(app.base, 'POST', `/api/projects/${p.data.id}/document-versions/${v.data.id}/actions/publish`, { idempotencyKey: k() }, revTok);
    assert.equal(revPub.status, 200);
    assert.equal(revPub.data.status, '已发布');

    // Proposal submit -> multi-user self-approve MUST be 403, withdraw MUST be 200
    const pSub = await req(app.base, 'POST', `/api/projects/${p.data.id}/actions/submit`, { version: p.data.version, idempotencyKey: k() }, tok);
    assert.equal(pSub.status, 200);
    const selfApp = await req(app.base, 'POST', `/api/projects/${p.data.id}/actions/approve`, { version: pSub.data.version, idempotencyKey: k() }, tok);
    assert.equal(selfApp.status, 403);
    assert.match(selfApp.data.error || '', /不能批准本人提交的立项/);
    const pWd = await req(app.base, 'POST', `/api/projects/${p.data.id}/actions/withdraw`, { version: pSub.data.version, idempotencyKey: k() }, tok);
    assert.equal(pWd.status, 200);
    assert.equal(pWd.data.status, '草稿');

    // Disable reviewer -> system has no other enabled publisher -> solo mode restored automatically
    const disRes = await req(app.base, 'PUT', `/api/users/${revUser.data.id}`, { name: '审批员', roleId: revRole.data.id, disabled: true }, tok);
    assert.equal(disRes.status, 200, JSON.stringify(disRes.data));
    const docsAfterDis = await req(app.base, 'GET', `/api/projects/${p.data.id}/documents`, undefined, tok);
    assert.equal(docsAfterDis.data.hasOtherPublisher, false);
    // Actually verify solo self-publish succeeds after reviewer is disabled
    const bufB = Buffer.from('%PDF-1.7\nmulti-doc-revB\n');
    const uB = await req(app.base, 'POST', `/api/projects/${p.data.id}/uploads`, { name: 'mB.pdf', size: bufB.length, sha256: sha(bufB), idempotencyKey: k() }, tok);
    await req(app.base, 'POST', `/api/projects/${p.data.id}/uploads/${uB.data.id}/chunks`, { seq: 0, data: bufB.toString('base64'), idempotencyKey: k() }, tok);
    const doneB = await req(app.base, 'POST', `/api/projects/${p.data.id}/uploads/${uB.data.id}/complete`, { idempotencyKey: k() }, tok);
    const vB = await req(app.base, 'POST', `/api/projects/${p.data.id}/documents`, { title: '多人工艺图B', revision: 'B', fileId: doneB.data.id, idempotencyKey: k() }, tok);
    await req(app.base, 'POST', `/api/projects/${p.data.id}/document-versions/${vB.data.id}/actions/submit`, { idempotencyKey: k() }, tok);
    const soloPubB = await req(app.base, 'POST', `/api/projects/${p.data.id}/document-versions/${vB.data.id}/actions/publish`, { idempotencyKey: k() }, tok);
    assert.equal(soloPubB.status, 200, JSON.stringify(soloPubB.data));
    assert.equal(soloPubB.data.status, '已发布');
  } finally {
    await app.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('fid386 UI: pmDocumentView renders solo publish/reject/withdraw when alone, withdraw+hint when multi-user', async () => {
  const start = HTML.indexOf('async function pmDocumentView(d, epoch, token) {');
  const end = HTML.indexOf('function pmUploadDialog(', start);
  assert.ok(start > 0 && end > start, 'pmDocumentView function slice found');
  const src = HTML.slice(start, end);

  const runRender = async ({ hasOtherPublisher, creatorId, perms }) => {
    const els = { '#pmExtras': { innerHTML: '', onclick: null }, '#pmUploadDoc': null };
    const ctx = {
      pmPageEpoch: 1,
      pmSelected: 'p1',
      pmPageDocuments: null,
      ME: { id: 'u-admin' },
      LS: { get: () => 'tok' },
      can: p => perms.includes(p),
      isAdmin: () => true,
      esc: s => String(s ?? ''),
      $: sel => els[sel] || null,
      api: async () => ({
        hasCadConverter: false,
        hasOtherPublisher,
        documents: [{ id: 'd1', title: '测试图纸', currentVersionId: '' }],
        versions: [{ id: 'v1', documentId: 'd1', fileId: 'f1', revision: 'A', status: '待审核', creatorId }],
        files: [{ id: 'f1', name: 'a.png', ext: 'png' }],
      }),
      pmOpenFile: async () => {},
      pmWrite: async () => {},
      pmShow: async () => {},
      pmForm: () => {},
      pmUploadDialog: () => {},
      openModal: () => {},
      modalHead: () => '',
      confirmBox: () => {},
      toast: () => {},
    };
    vm.createContext(ctx);
    vm.runInContext(src, ctx);
    await ctx.pmDocumentView({ project: { id: 'p1' } }, 1, 'tok');
    return els['#pmExtras'].innerHTML;
  };

  const soloHtml = await runRender({
    hasOtherPublisher: false,
    creatorId: 'u-admin',
    perms: ['project.view', 'project.document', 'project.upload', 'project.publish', 'project.download'],
  });
  assert.match(soloHtml, /通过并发布（单人）/);
  assert.match(soloHtml, /data-mode="reject"/);
  assert.match(soloHtml, /data-mode="withdraw"/);
  assert.doesNotMatch(soloHtml, /待他人审核/);

  const multiHtml = await runRender({
    hasOtherPublisher: true,
    creatorId: 'u-admin',
    perms: ['project.view', 'project.document', 'project.upload', 'project.publish', 'project.download'],
  });
  assert.doesNotMatch(multiHtml, /data-mode="publish"/);
  assert.match(multiHtml, /data-mode="withdraw"/);
  assert.match(multiHtml, /待他人审核/);
});
