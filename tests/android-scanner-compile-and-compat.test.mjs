import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import zlib from 'node:zlib';
import { execFileSync, spawn } from 'node:child_process';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const APP = path.join(ROOT, 'android-scanner');
const ZXING = path.join(ROOT, 'android/libs/zxing-core-3.5.3.jar');
const SERVER = path.join(ROOT, 'src/server.js');

function findSdk() {
  const candidates = [
    process.env.ANDROID_HOME,
    process.env.ANDROID_SDK_ROOT,
    path.join(os.homedir(), '.cache/xerp-android-tools/sdk'),
    path.join(os.homedir(), 'Library/Android/sdk'),
  ].filter(Boolean);
  for (const dir of candidates) {
    const jar = path.join(dir, 'platforms/android-36/android.jar');
    const bt = path.join(dir, 'build-tools/36.1.0');
    if (fs.existsSync(jar) && fs.existsSync(bt)) return { dir, jar, bt };
  }
  return null;
}

function findJdkBin() {
  const candidates = [
    process.env.JAVA_HOME ? path.join(process.env.JAVA_HOME, 'bin') : null,
    path.join(os.homedir(), '.cache/xerp-android-tools/jdk17/Contents/Home/bin'),
  ].filter(Boolean);
  for (const bin of candidates) {
    if (fs.existsSync(path.join(bin, 'javac')) && fs.existsSync(path.join(bin, 'java'))) return bin;
  }
  return '';
}

function writeSolidPng(file, size) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const raw = Buffer.alloc((size * 4 + 1) * size);
  for (let y = 0; y < size; y++) {
    const row = y * (size * 4 + 1);
    raw[row] = 0;
    for (let x = 0; x < size; x++) {
      raw[row + 1 + x * 4] = 4;
      raw[row + 2 + x * 4] = 120;
      raw[row + 3 + x * 4] = 87;
      raw[row + 4 + x * 4] = 255;
    }
  }
  const chunk = (tag, data) => {
    const t = Buffer.from(tag, 'ascii');
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length, 0);
    const crcBuf = Buffer.alloc(4); crcBuf.writeUInt32BE(zlib.crc32(Buffer.concat([t, data])) >>> 0, 0);
    return Buffer.concat([len, t, data, crcBuf]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0); ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; ihdr[9] = 6;
  fs.writeFileSync(file, Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]));
}

function countBraces(src) {
  let depth = 0, minDepth = 0, i = 0;
  const n = src.length;
  while (i < n) {
    const c = src[i], nx = src[i + 1];
    if (c === '/' && nx === '/') { i += 2; while (i < n && src[i] !== '\n') i++; continue; }
    if (c === '/' && nx === '*') { i += 2; while (i < n && !(src[i] === '*' && src[i + 1] === '/')) i++; i += 2; continue; }
    if (c === '"' || c === "'") {
      const q = c; i++;
      while (i < n) {
        if (src[i] === '\\') { i += 2; continue; }
        if (src[i] === q) { i++; break; }
        i++;
      }
      continue;
    }
    if (c === '{') depth++;
    else if (c === '}') { depth--; if (depth < minDepth) minDepth = depth; }
    i++;
  }
  return { depth, minDepth };
}

function listFiles(dir, ext) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listFiles(full, ext));
    else if (entry.name.endsWith(ext)) out.push(full);
  }
  return out.sort();
}

test('android-scanner: all Java files have balanced braces and AppStore retains auth/history methods', () => {
  const javaFiles = listFiles(path.join(APP, 'src'), '.java');
  assert.ok(javaFiles.length >= 20, `expected >=20 scanner Java files, got ${javaFiles.length}`);
  for (const file of javaFiles) {
    const { depth, minDepth } = countBraces(fs.readFileSync(file, 'utf8'));
    assert.equal(minDepth >= 0, true, `${path.relative(ROOT, file)} has stray closing brace (minDepth=${minDepth})`);
    assert.equal(depth, 0, `${path.relative(ROOT, file)} has unbalanced braces (depth=${depth})`);
  }
  const appStore = fs.readFileSync(path.join(APP, 'src/com/xerp/scanner/AppStore.java'), 'utf8');
  assert.match(appStore, /public static String pickAutoSwitchUrl\(/);
  assert.match(appStore, /public List<String> getRecentServers\(/);
  assert.match(appStore, /public void clearAuth\(/);
  assert.match(appStore, /public boolean can\(String perm\)/);
  // Ensure existing auth/perm logic untouched
  assert.match(appStore, /public void clearAuth\(\) \{\s*token = "";\s*perms\.clear\(\);/);
});

test('android-scanner: full Android SDK 36 compile (aapt2 + javac) and AppStore static method behavior', t => {
  const sdk = findSdk();
  const jdkBin = findJdkBin();
  if (!sdk || !jdkBin) {
    t.skip('Android SDK 36 or JDK 17 not available in this environment');
    return;
  }
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'xerp-scanner-test-'));
  try {
    const resDir = path.join(tmp, 'res');
    const genDir = path.join(tmp, 'gen');
    const clsDir = path.join(tmp, 'classes');
    fs.cpSync(path.join(APP, 'res'), resDir, { recursive: true });
    fs.mkdirSync(genDir, { recursive: true });
    fs.mkdirSync(clsDir, { recursive: true });
    for (const [d, sz] of [['mipmap-mdpi', 48], ['mipmap-hdpi', 72], ['mipmap-xhdpi', 96], ['mipmap-xxhdpi', 144], ['mipmap-xxxhdpi', 192]]) {
      writeSolidPng(path.join(resDir, d, 'ic_launcher.png'), sz);
    }
    const aapt2 = path.join(sdk.bt, 'aapt2');
    execFileSync(aapt2, ['compile', '--dir', resDir, '-o', path.join(tmp, 'res.zip')], { stdio: 'pipe' });
    execFileSync(aapt2, [
      'link', '-o', path.join(tmp, 'raw.apk'), '-I', sdk.jar,
      '--manifest', path.join(APP, 'AndroidManifest.xml'),
      '--java', genDir, '--min-sdk-version', '24', '--target-sdk-version', '36',
      '--version-code', '30201', '--version-name', '3.2.1',
      path.join(tmp, 'res.zip'),
    ], { stdio: 'pipe' });

    const sources = [...listFiles(path.join(APP, 'src'), '.java'), ...listFiles(genDir, '.java')];
    const srcList = path.join(tmp, 'sources.txt');
    fs.writeFileSync(srcList, sources.join('\n') + '\n');
    const javac = path.join(jdkBin, 'javac');
    const java = path.join(jdkBin, 'java');
    execFileSync(javac, ['-encoding', 'UTF-8', '-source', '11', '-target', '11', '-cp', `${sdk.jar}:${ZXING}`, '-d', clsDir, `@${srcList}`], { stdio: 'pipe' });

    // Run JDK unit check directly against compiled AppStore.isLanUrl & AppStore.pickAutoSwitchUrl
    const probeJava = path.join(tmp, 'ScannerProbe.java');
    fs.writeFileSync(probeJava, `
import com.xerp.scanner.AppStore;
import java.util.*;
public class ScannerProbe {
  static void eq(Object a, Object b, String msg) {
    if (!Objects.equals(a, b)) throw new AssertionError(msg + ": got=" + a + " exp=" + b);
  }
  public static void main(String[] args) {
    eq(AppStore.isLanUrl("http://192.168.1.20:8686"), true, "192.168 LAN");
    eq(AppStore.isLanUrl("http://10.0.0.5:8686"), true, "10.x LAN");
    eq(AppStore.isLanUrl("https://erp.example.com"), false, "WAN");
    List<String[]> cands = Arrays.asList(
      new String[]{"https://wan2.example.com", "测试公司"},
      new String[]{"http://192.168.1.20:8686", "测试公司"},
      new String[]{"http://192.168.1.99:8686", "另一公司"}
    );
    eq(AppStore.pickAutoSwitchUrl("https://wan1.example.com", "测试公司", cands), "http://192.168.1.20:8686", "prefer LAN matching company");
    eq(AppStore.pickAutoSwitchUrl("https://wan1.example.com", "未知公司", cands), null, "reject mismatched company");
    eq(AppStore.pickAutoSwitchUrl("https://wan1.example.com", "", cands), null, "reject empty current company");
    System.out.println("JAVA_PROBE_OK");
  }
}
`);
    execFileSync(javac, ['-encoding', 'UTF-8', '-cp', `${clsDir}:${sdk.jar}:${ZXING}`, '-d', clsDir, probeJava], { stdio: 'pipe' });
    const out = execFileSync(java, ['-cp', `${clsDir}:${sdk.jar}:${ZXING}`, 'ScannerProbe'], { encoding: 'utf8' });
    assert.match(out, /JAVA_PROBE_OK/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

function freePort() {
  return new Promise(resolve => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
  });
}

test('android-scanner HTTP compat: ping/login/RBAC/barcode lookup/stockdoc/stocktake preserve existing auth & permissions', async t => {
  const port = await freePort();
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'xerp-scanner-http-'));
  const proc = spawn(process.execPath, [SERVER, '--data', dataDir, '--port', String(port)], {
    env: { ...process.env, TZ: 'Asia/Shanghai', XERP_STATS_URL: '', XERP_FEEDBACK_URL: '', XERP_ADMIN_PASSWORD: 'SynthScanner!2026' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(async () => {
    if (!proc.killed) {
      await new Promise(res => { proc.once('exit', res); proc.kill('SIGTERM'); setTimeout(() => { try { proc.kill('SIGKILL'); } catch {} res(); }, 2000); });
    }
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  const base = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 60; i++) {
    try { const r = await fetch(`${base}/api/ping`); if (r.ok) break; } catch {}
    await new Promise(r => setTimeout(r, 100));
  }
  const req = async (method, url, body, token) => {
    const headers = { 'content-type': 'application/json' };
    if (token) headers.authorization = 'Bearer ' + token;
    const r = await fetch(`${base}${url}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: r.status, json: await r.json().catch(() => null) };
  };

  // 1) /api/ping + invalid login 401 + admin login
  const ping = await req('GET', '/api/ping');
  assert.equal(ping.status, 200);
  assert.equal(ping.json.app, 'XERP');
  assert.equal((await req('POST', '/api/login', { username: 'admin', password: 'wrong' })).status, 401);
  const adminTok = (await req('POST', '/api/login', { username: 'admin', password: 'SynthScanner!2026' })).json.token;
  assert.ok(adminTok);

  // 2) Configure minimal modules and create viewer role (no inv.in / inv.out / inv.check)
  await req('PUT', '/api/settings', { modules: ['inventory', 'products'] }, adminTok);
  const viewerRole = (await req('POST', '/api/roles', { name: '只读扫码员', perms: ['inv.view'] }, adminTok)).json;
  await req('POST', '/api/users', { username: 'sc_view', name: '只读', password: 'SynthUser!2026', roleId: viewerRole.id }, adminTok);
  const viewerTok = (await req('POST', '/api/login', { username: 'sc_view', password: 'SynthUser!2026' })).json.token;

  // 3) Create product with barcode & verify barcode lookup via /api/data
  const prod = (await req('POST', '/api/products', { sku: 'SC-001', barcode: '6901234567890', name: '扫码测试货', unit: '个', cost: 10, price: 20, stock: 5 }, adminTok)).json;
  const boot = await req('GET', '/api/data', undefined, viewerTok);
  assert.equal(boot.status, 200);
  const found = boot.json.data.products.find(p => p.barcode === '6901234567890');
  assert.equal(found?.id, prod.id);
  const whId = boot.json.meta?.defaultWh || 'w1';
  const td = new Date(Date.now() + 8 * 3600e3).toISOString().slice(0, 10);

  // 4) Unauthorized viewer MUST get 403 on stockdoc & checkdocs
  assert.equal((await req('POST', '/api/stockdocs', { dir: 'in', type: '其他入库', date: td, wh: whId, items: [{ productId: prod.id, qty: 2 }] }, viewerTok)).status, 403);
  assert.equal((await req('POST', '/api/checkdocs', { date: td, wh: whId, lines: [{ productId: prod.id, counted: 7 }] }, viewerTok)).status, 403);

  // 5) Authorized admin normal inbound -> outbound -> stocktake post
  const inRes = await req('POST', '/api/stockdocs', { dir: 'in', type: '其他入库', date: td, wh: whId, items: [{ productId: prod.id, qty: 3 }] }, adminTok);
  assert.equal(inRes.status, 200, JSON.stringify(inRes.json));
  const outRes = await req('POST', '/api/stockdocs', { dir: 'out', type: '其他出库', date: td, wh: whId, items: [{ productId: prod.id, qty: 2 }] }, adminTok);
  assert.equal(outRes.status, 200, JSON.stringify(outRes.json));
  const cdRes = await req('POST', '/api/checkdocs', { date: td, wh: whId, lines: [{ productId: prod.id, counted: 10 }] }, adminTok);
  assert.equal(cdRes.status, 200, JSON.stringify(cdRes.json));
  const postRes = await req('POST', `/api/checkdocs/${cdRes.json.id}/post`, { version: cdRes.json.version, lines: [{ productId: prod.id, counted: 10, add: true }] }, adminTok);
  assert.equal(postRes.status, 200, JSON.stringify(postRes.json));

  const after = (await req('GET', '/api/data', undefined, adminTok)).json.data.products.find(p => p.id === prod.id);
  assert.equal(after.stock, 10, 'normal inbound(+3)/outbound(-2)/stocktake(=10) must reconcile cleanly');
});
