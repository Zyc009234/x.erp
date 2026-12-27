import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { execFileSync, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { start } from './helpers/open-api.mjs';

const require = createRequire(import.meta.url);
const { qrSvg } = require('../src/qr-svg.js');
const FX = require('../src/currency.js');
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const html = fs.readFileSync(path.join(root, 'src/index.html'), 'utf8');
const protoPath = path.join(root, 'harmony-mobile/entry/src/main/ets/common/HarmonyCoreProtocol.ts');
const bridgePath = path.join(root, 'harmony-mobile/entry/src/main/ets/bridge/XerpHarmonyBridge.ets');
const invPagePath = path.join(root, 'harmony-mobile/entry/src/main/ets/pages/InventoryScanPage.ets');
const ZXING_JAR = path.join(root, 'android/libs/zxing-core-3.5.3.jar');

function resolveJavaToolchain() {
  const ext = process.platform === 'win32' ? '.exe' : '';
  const home = os.homedir();
  const dirs = [
    process.env.JAVA_HOME ? path.join(process.env.JAVA_HOME, 'bin') : '',
    path.join(home, '.cache', 'xerp-android-tools', 'jdk17', 'Contents', 'Home', 'bin'),
    path.join(home, '.cache', 'xerp-android-tools', 'jdk17', 'bin'),
    '', // system PATH fallback
  ];
  for (const dir of dirs) {
    const javac = dir ? path.join(dir, 'javac' + ext) : 'javac' + ext;
    const java = dir ? path.join(dir, 'java' + ext) : 'java' + ext;
    if (dir && (!fs.existsSync(javac) || !fs.existsSync(java))) continue;
    const c = spawnSync(javac, ['-version'], { stdio: 'ignore' });
    const r = spawnSync(java, ['-version'], { stdio: 'ignore' });
    if (c.status === 0 && r.status === 0) return { javac, java };
  }
  return null;
}

// Self-contained independent ISO/IEC 18004 QR decoder (Versions 1-40, Byte mode, UTF-8)
// Runs unconditionally on rasterized SVG pixel buffers even when no JDK/ZXing is installed.
const ECC_CODEWORDS_PER_BLOCK = [
  [-1, 7, 10, 15, 20, 26, 18, 20, 24, 30, 18, 20, 24, 26, 30, 22, 24, 28, 30, 28, 28, 28, 28, 30, 30, 26, 28, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30],
  [-1, 10, 16, 26, 18, 24, 16, 18, 22, 22, 26, 30, 22, 22, 24, 24, 28, 28, 26, 26, 26, 26, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28],
  [-1, 13, 22, 18, 26, 18, 24, 18, 22, 20, 24, 28, 26, 24, 20, 30, 24, 28, 28, 26, 30, 28, 30, 30, 30, 30, 28, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30],
  [-1, 17, 28, 22, 16, 22, 28, 26, 26, 24, 28, 24, 28, 22, 24, 24, 30, 28, 28, 26, 28, 30, 24, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30],
];
const NUM_ECC_BLOCKS = [
  [-1, 1, 1, 1, 1, 1, 2, 2, 2, 2, 4, 4, 4, 4, 4, 6, 6, 6, 6, 7, 8, 8, 9, 9, 10, 12, 12, 12, 13, 14, 15, 16, 17, 18, 19, 19, 20, 21, 22, 24, 25],
  [-1, 1, 1, 1, 2, 2, 4, 4, 4, 5, 5, 5, 8, 9, 9, 10, 10, 11, 13, 14, 16, 17, 17, 18, 20, 21, 23, 25, 26, 28, 29, 31, 33, 35, 37, 38, 40, 43, 45, 47, 49],
  [-1, 1, 1, 2, 2, 4, 4, 6, 6, 8, 8, 8, 10, 12, 16, 12, 17, 16, 18, 21, 20, 23, 23, 25, 27, 29, 34, 34, 35, 38, 40, 43, 45, 48, 51, 53, 56, 59, 62, 65, 68],
  [-1, 1, 1, 2, 4, 4, 4, 5, 6, 8, 8, 11, 11, 16, 16, 18, 16, 19, 21, 25, 25, 25, 34, 30, 32, 35, 37, 40, 42, 45, 48, 51, 54, 57, 60, 63, 66, 70, 74, 77, 81],
];
const FMT_BITS_TO_ORD = { 1: 0, 0: 1, 3: 2, 2: 3 }; // L=0, M=1, Q=2, H=3

function gfMul(a, b) {
  let r = 0;
  for (let i = 7; i >= 0; i--) {
    r = (r << 1) ^ ((r >>> 7) * 0x11d);
    r ^= ((b >>> i) & 1) * a;
  }
  return r;
}
function gfPow(exp) {
  let v = 1;
  for (let i = 0; i < exp; i++) v = gfMul(v, 2);
  return v;
}
function rsVerifyZeroSyndromes(block, eccLen) {
  for (let i = 0; i < eccLen; i++) {
    const root = gfPow(i);
    let syn = 0;
    for (const byte of block) syn = gfMul(syn, root) ^ byte;
    if (syn !== 0) return false;
  }
  return true;
}
function bchRemainder15(val) {
  let rem = val;
  for (let i = 14; i >= 10; i--) {
    if ((rem >>> i) & 1) rem ^= 0x537 << (i - 10);
  }
  return rem;
}
function getAlignPositions(ver) {
  if (ver === 1) return [];
  const numAlign = Math.floor(ver / 7) + 2;
  const step = Math.floor((ver * 8 + numAlign * 3 + 5) / (numAlign * 4 - 4)) * 2;
  const res = [6];
  for (let pos = ver * 4 + 10; res.length < numAlign; pos -= step) res.splice(1, 0, pos);
  return res;
}
function decodeRasterizedQrPureJs(pxBuf, pxSize, scale) {
  const fullMod = Math.floor(pxSize / scale);
  const sample = (x, y) => (pxBuf[(y * scale + Math.floor(scale / 2)) * pxSize + (x * scale + Math.floor(scale / 2))] < 128 ? 1 : 0);
  // Detect quiet zone automatically (require >= 4 on all sides)
  let minX = fullMod, minY = fullMod, maxX = -1, maxY = -1;
  for (let y = 0; y < fullMod; y++) {
    for (let x = 0; x < fullMod; x++) {
      if (sample(x, y)) {
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
  }
  assert.ok(minX >= 4 && minY >= 4 && (fullMod - 1 - maxX) >= 4 && (fullMod - 1 - maxY) >= 4, 'Quiet zone < 4 modules');
  const modSize = maxX - minX + 1;
  assert.equal(modSize, maxY - minY + 1, 'QR matrix must be square');
  assert.equal((modSize - 17) % 4, 0, `Invalid QR module size ${modSize}`);
  const ver = (modSize - 17) / 4;
  assert.ok(ver >= 1 && ver <= 40, `Invalid QR version ${ver}`);

  const m = Array.from({ length: modSize }, (_, y) =>
    Array.from({ length: modSize }, (_, x) => sample(minX + x, minY + y))
  );
  // Verify 3 finder patterns (7x7) and dark module
  const checkFinder = (ox, oy) => {
    for (let dy = 0; dy < 7; dy++) {
      for (let dx = 0; dx < 7; dx++) {
        const exp = (dx === 0 || dx === 6 || dy === 0 || dy === 6 || (dx >= 2 && dx <= 4 && dy >= 2 && dy <= 4)) ? 1 : 0;
        assert.equal(m[oy + dy][ox + dx], exp, `Finder mismatch at (${ox + dx},${oy + dy})`);
      }
    }
  };
  checkFinder(0, 0);
  checkFinder(modSize - 7, 0);
  checkFinder(0, modSize - 7);
  assert.equal(m[modSize - 8][8], 1, 'Always-dark module missing');
  // Verify timing patterns
  for (let i = 8; i < modSize - 8; i++) {
    assert.equal(m[6][i], i % 2 === 0 ? 1 : 0, `Horizontal timing mismatch at x=${i}`);
    assert.equal(m[i][6], i % 2 === 0 ? 1 : 0, `Vertical timing mismatch at y=${i}`);
  }
  // Read & BCH-verify both 15-bit format info copies
  let fmt1 = 0;
  for (let i = 0; i <= 5; i++) fmt1 |= m[i][8] << i;
  fmt1 |= m[7][8] << 6;
  fmt1 |= m[8][8] << 7;
  fmt1 |= m[8][7] << 8;
  for (let i = 9; i < 15; i++) fmt1 |= m[8][14 - i] << i;
  let fmt2 = 0;
  for (let i = 0; i < 8; i++) fmt2 |= m[8][modSize - 1 - i] << i;
  for (let i = 8; i < 15; i++) fmt2 |= m[modSize - 15 + i][8] << i;
  assert.equal(fmt1, fmt2, 'Format info copies disagree');
  const rawFmt = fmt1 ^ 0x5412;
  assert.equal(bchRemainder15(rawFmt), 0, 'Format info BCH check failed');
  const eclFmt = (rawFmt >>> 13) & 0x3;
  const eclOrd = FMT_BITS_TO_ORD[eclFmt];
  const mask = (rawFmt >>> 10) & 0x7;

  // Build function-module map
  const isFn = Array.from({ length: modSize }, () => new Uint8Array(modSize));
  const markRect = (x0, y0, w, h) => {
    for (let y = Math.max(0, y0); y < Math.min(modSize, y0 + h); y++)
      for (let x = Math.max(0, x0); x < Math.min(modSize, x0 + w); x++) isFn[y][x] = 1;
  };
  markRect(0, 0, 9, 9);
  markRect(modSize - 8, 0, 8, 9);
  markRect(0, modSize - 8, 9, 8);
  for (let i = 0; i < modSize; i++) { isFn[6][i] = 1; isFn[i][6] = 1; }
  const align = getAlignPositions(ver);
  for (let i = 0; i < align.length; i++) {
    for (let j = 0; j < align.length; j++) {
      if ((i === 0 && j === 0) || (i === 0 && j === align.length - 1) || (i === align.length - 1 && j === 0)) continue;
      markRect(align[i] - 2, align[j] - 2, 5, 5);
    }
  }
  if (ver >= 7) {
    markRect(modSize - 11, 0, 3, 6);
    markRect(0, modSize - 11, 6, 3);
  }
  const maskBit = (x, y) => {
    switch (mask) {
      case 0: return (x + y) % 2 === 0;
      case 1: return y % 2 === 0;
      case 2: return x % 3 === 0;
      case 3: return (x + y) % 3 === 0;
      case 4: return (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0;
      case 5: return ((x * y) % 2) + ((x * y) % 3) === 0;
      case 6: return (((x * y) % 2) + ((x * y) % 3)) % 2 === 0;
      case 7: return (((x + y) % 2) + ((x * y) % 3)) % 2 === 0;
      default: return false;
    }
  };
  // Read zigzag data+ECC codewords
  const bits = [];
  for (let right = modSize - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let vert = 0; vert < modSize; vert++) {
      for (let j = 0; j < 2; j++) {
        const x = right - j;
        const upward = ((right + 1) & 2) === 0;
        const y = upward ? modSize - 1 - vert : vert;
        if (!isFn[y][x]) bits.push(m[y][x] ^ (maskBit(x, y) ? 1 : 0));
      }
    }
  }
  const rawCodewordsCount = Math.floor(bits.length / 8);
  const codewords = [];
  for (let i = 0; i < rawCodewordsCount; i++) {
    let b = 0;
    for (let k = 0; k < 8; k++) b = (b << 1) | bits[i * 8 + k];
    codewords.push(b);
  }
  // De-interleave & verify zero Reed-Solomon syndromes on every block
  const numBlocks = NUM_ECC_BLOCKS[eclOrd][ver];
  const blockEccLen = ECC_CODEWORDS_PER_BLOCK[eclOrd][ver];
  const numShort = numBlocks - (rawCodewordsCount % numBlocks);
  const shortLen = Math.floor(rawCodewordsCount / numBlocks);
  const blocks = Array.from({ length: numBlocks }, (_, i) => new Array(shortLen + (i < numShort ? 0 : 1)));
  let idx = 0;
  for (let i = 0; i < shortLen - blockEccLen; i++) {
    for (let b = 0; b < numBlocks; b++) blocks[b][i] = codewords[idx++];
  }
  for (let b = numShort; b < numBlocks; b++) blocks[b][shortLen - blockEccLen] = codewords[idx++];
  for (let i = 0; i < blockEccLen; i++) {
    for (let b = 0; b < numBlocks; b++) {
      const pos = shortLen - blockEccLen + (b < numShort ? 0 : 1) + i;
      blocks[b][pos] = codewords[idx++];
    }
  }
  const dataBytes = [];
  for (const blk of blocks) {
    assert.equal(rsVerifyZeroSyndromes(blk, blockEccLen), true, `RS syndrome check failed for v${ver}`);
    dataBytes.push(...blk.slice(0, blk.length - blockEccLen));
  }
  // Decode Byte-mode UTF-8 payload
  const dataBits = [];
  for (const byte of dataBytes) for (let i = 7; i >= 0; i--) dataBits.push((byte >>> i) & 1);
  let p = 0;
  const readBits = n => { let v = 0; for (let i = 0; i < n; i++) v = (v << 1) | dataBits[p++]; return v; };
  const mode = readBits(4);
  assert.equal(mode, 4, `Expected Byte mode (4), got ${mode}`);
  const len = readBits(ver <= 9 ? 8 : 16);
  const out = Buffer.alloc(len);
  for (let i = 0; i < len; i++) out[i] = readBits(8);
  return out.toString('utf8');
}

function extractSvgModules(svg) {
  assert.match(svg, /^<svg\b[^>]*xmlns="http:\/\/www\.w3\.org\/2000\/svg"/);
  const vbMatch = svg.match(/viewBox="0 0 (\d+) (\d+)"/);
  assert.ok(vbMatch, 'SVG must have integer viewBox');
  const w = Number(vbMatch[1]);
  const h = Number(vbMatch[2]);
  assert.equal(w, h, 'QR SVG viewBox must be square');
  const dMatch = svg.match(/<path\s+d="([^"]*)"/);
  assert.ok(dMatch, 'SVG must contain <path d="...">');
  const grid = Array.from({ length: h }, () => new Uint8Array(w));
  const re = /M(\d+),(\d+)h1v1h-1z/g;
  let m;
  let darkCount = 0;
  while ((m = re.exec(dMatch[1])) !== null) {
    const x = Number(m[1]);
    const y = Number(m[2]);
    assert.ok(x >= 0 && x < w && y >= 0 && y < h, `module out of bounds (${x},${y})`);
    grid[y][x] = 1;
    darkCount++;
  }
  assert.ok(darkCount > 0, 'QR SVG must have dark modules');
  for (let i = 0; i < 4; i++) {
    for (let j = 0; j < w; j++) {
      assert.equal(grid[i][j], 0, `top quiet zone violation at (${j},${i})`);
      assert.equal(grid[h - 1 - i][j], 0, `bottom quiet zone violation at (${j},${h - 1 - i})`);
      assert.equal(grid[j][i], 0, `left quiet zone violation at (${i},${j})`);
      assert.equal(grid[j][w - 1 - i], 0, `right quiet zone violation at (${w - 1 - i},${j})`);
    }
  }
  return { size: w, grid };
}

function buildZxingRunner(jdk, tmpDir) {
  const javaSrc = path.join(tmpDir, 'QrDecodeCheck.java');
  fs.writeFileSync(javaSrc, `
import com.google.zxing.*;
import com.google.zxing.common.HybridBinarizer;
import com.google.zxing.qrcode.QRCodeReader;
import java.io.*;
import java.util.*;

public class QrDecodeCheck {
  public static void main(String[] args) throws Exception {
    FileInputStream fis = new FileInputStream(args[0]);
    DataInputStream dis = new DataInputStream(fis);
    int size = dis.readInt();
    int[] pixels = new int[size * size];
    for (int i = 0; i < pixels.length; i++) {
      int v = dis.readUnsignedByte();
      pixels[i] = (0xFF << 24) | (v << 16) | (v << 8) | v;
    }
    dis.close();
    RGBLuminanceSource src = new RGBLuminanceSource(size, size, pixels);
    BinaryBitmap bmp = new BinaryBitmap(new HybridBinarizer(src));
    QRCodeReader reader = new QRCodeReader();
    Map<DecodeHintType, Object> hints = new EnumMap<>(DecodeHintType.class);
    hints.put(DecodeHintType.CHARACTER_SET, "UTF-8");
    Result r1 = reader.decode(bmp, hints);
    Map<DecodeHintType, Object> pureHints = new EnumMap<>(DecodeHintType.class);
    pureHints.put(DecodeHintType.CHARACTER_SET, "UTF-8");
    pureHints.put(DecodeHintType.PURE_BARCODE, Boolean.TRUE);
    Result r2 = reader.decode(bmp, pureHints);
    if (!r1.getText().equals(r2.getText())) {
      throw new IllegalStateException("Standard vs Pure mismatch");
    }
    System.out.print(r1.getText());
  }
}
`, 'utf8');
  execFileSync(jdk.javac, ['-cp', ZXING_JAR, javaSrc], { stdio: 'pipe' });
}

function rasterizeSvg(svg, scale) {
  const { size, grid } = extractSvgModules(svg);
  const pxSize = size * scale;
  const pxBuf = new Uint8Array(pxSize * pxSize);
  for (let y = 0; y < pxSize; y++) {
    const gy = Math.floor(y / scale);
    for (let x = 0; x < pxSize; x++) {
      const gx = Math.floor(x / scale);
      pxBuf[y * pxSize + x] = grid[gy][gx] ? 0 : 255;
    }
  }
  return { size, pxSize, pxBuf };
}

function decodeSvgWithZxing(jdk, tmpDir, raster, scale) {
  const buf = Buffer.alloc(4 + raster.pxBuf.length);
  buf.writeInt32BE(raster.pxSize, 0);
  Buffer.from(raster.pxBuf.buffer, raster.pxBuf.byteOffset, raster.pxBuf.byteLength).copy(buf, 4);
  const binPath = path.join(tmpDir, `qr_${raster.size}_${scale}.bin`);
  fs.writeFileSync(binPath, buf);
  const cp = [ZXING_JAR, tmpDir].join(path.delimiter);
  return execFileSync(jdk.java, ['-cp', cp, 'QrDecodeCheck', binPath], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function extractFunctionSource(source, name) {
  const startIdx = source.indexOf(`async function ${name}(`);
  assert.ok(startIdx >= 0, `Could not find ${name}`);
  let brace = source.indexOf('{', startIdx);
  let depth = 0;
  for (let i = brace; i < source.length; i++) {
    if (source[i] === '{') depth++;
    else if (source[i] === '}') {
      depth--;
      if (depth === 0) return source.slice(startIdx, i + 1);
    }
  }
  throw new Error(`Unclosed function ${name}`);
}

test('Dot R7 #203: CNY repair order stays CNY across pay/refund/reversal when sales currency is PHP @ 8', async t => {
  const srv = await start();
  t.after(srv.close);
  await srv.ok('PUT', '/api/settings', {
    modules: ['inventory', 'products', 'sales', 'parties', 'finance', 'repairs'],
    currency: { purchase: 'CNY', sales: 'PHP', rate: 8 },
  });
  const boot0 = (await srv.ok('GET', '/api/data')).data;
  const acct = boot0.accounts[0];
  const opening = +(acct.opening || 0);

  const ro = await srv.ok('POST', '/api/repairs', {
    deviceName: '示波器', faultDesc: '电源异常',
  });
  assert.equal(ro.currency, undefined);
  await srv.ok('PUT', `/api/repairs/${ro.id}`, {
    version: ro.version,
    serviceItems: [{ name: '检测维修费', amount: 100 }],
  });

  const afterPay = await srv.ok('POST', `/api/repairs/${ro.id}/pay`, { amount: 100, account: acct.id });
  const afterRef = await srv.ok('POST', `/api/repairs/${ro.id}/refund`, { amount: 40, account: acct.id });
  assert.equal(afterPay.paid, 100);
  assert.equal(afterRef.paid, 60);

  const boot1 = (await srv.ok('GET', '/api/data')).data;
  const finRows = boot1.finance.filter(f => f.ref === ro.no);
  assert.equal(finRows.length, 2);
  const inc = finRows.find(f => f.category === '维修收款');
  const ref = finRows.find(f => f.category === '维修退款');
  assert.ok(inc && ref);
  assert.equal(inc.currency, 'CNY', '维修收款 must stay CNY, NOT inherit sales currency PHP');
  assert.equal(ref.currency, 'CNY', '维修退款 must stay CNY, NOT inherit sales currency PHP');

  const settings = boot1.settings;
  const netCny = finRows.reduce((s, f) => {
    const cnyAmt = FX.convert(f.amount, FX.finance(settings, f), 'CNY', settings, f.exchangeRate || 0);
    return s + (f.type === 'income' ? cnyAmt : -cnyAmt);
  }, 0);
  assert.equal(+netCny.toFixed(2), 60.00);

  const balances = await srv.ok('GET', '/api/accounts/balances');
  assert.equal(+(balances[acct.id] - opening).toFixed(2), 60.00);

  const delIncBlocked = await srv.admin('DELETE', `/api/repairs/${ro.id}/pays/${inc.id}`, { reason: '误删测试' });
  assert.equal(delIncBlocked.status, 409);

  const afterRevRef = await srv.ok('DELETE', `/api/repairs/${ro.id}/pays/${ref.id}`, { reason: '冲销退款' });
  assert.equal(afterRevRef.paid, 100);
  const afterRevInc = await srv.ok('DELETE', `/api/repairs/${ro.id}/pays/${inc.id}`, { reason: '撤销收款' });
  assert.equal(afterRevInc.paid, 0);
  const balancesFinal = await srv.ok('GET', '/api/accounts/balances');
  assert.equal(+(balancesFinal[acct.id] - opening).toFixed(2), 0.00);

  assert.equal(FX.kind(settings, 'repair', { currency: 'PHP' }), 'PHP');
  assert.equal(FX.kind(settings, 'repair', {}), 'CNY');
  assert.equal(FX.finance(settings, { category: '维修收款' }), 'CNY');
  assert.equal(FX.finance(settings, { category: '维修退款' }), 'CNY');
});

test('Dot R7 #218: rendered QR SVG decodes cleanly via pure-JS ISO decoder (+ ZXing 3.5.3 when JDK present) at 4/6/10/16 px/module', async t => {
  const jdk = resolveJavaToolchain();
  const useZxing = !!(jdk && fs.existsSync(ZXING_JAR));
  const tmpDir = useZxing ? fs.mkdtempSync(path.join(os.tmpdir(), 'xerp-zxing-r7-')) : null;
  if (tmpDir) t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  if (useZxing) buildZxingRunner(jdk, tmpDir);

  const srv = await start();
  t.after(srv.close);
  await srv.ok('PUT', '/api/settings', {
    modules: ['inventory', 'products', 'sales', 'parties', 'finance', 'repairs'],
  });
  await srv.ok('PUT', '/api/repair-intake/public-base', { publicBaseUrl: 'https://erp.company.example/' });
  const entry = await srv.ok('POST', '/api/repair-intake/entries', { name: '前台二维码' });
  assert.match(entry.publicUrl, /^https:\/\/erp\.company\.example\/r\//);

  const cases = [
    { label: 'live-entry', svg: entry.qrSvg, url: entry.publicUrl },
    { label: 'short-M', url: 'https://a.co/r/1', ecl: 'M' },
    { label: 'subpath-M', url: 'https://erp.company.example:8443/subpath/r/shop_b/0123456789abcdef0123456789abcdef?src=poster&v=2', ecl: 'M' },
    { label: 'long-utf8-M', url: 'https://erp.example.com/r/default/' + 'a1b2c3d4'.repeat(16) + '?branch=' + encodeURIComponent('华东旗舰店'), ecl: 'M' },
    { label: 'live-L', url: entry.publicUrl, ecl: 'L' },
    { label: 'live-Q', url: entry.publicUrl, ecl: 'Q' },
    { label: 'live-H', url: entry.publicUrl, ecl: 'H' },
  ];
  for (const tc of cases) {
    const svg = tc.svg || qrSvg(tc.url, { size: 168, ecl: tc.ecl });
    for (const scale of [4, 6, 10, 16]) {
      const raster = rasterizeSvg(svg, scale);
      const pureOut = decodeRasterizedQrPureJs(raster.pxBuf, raster.pxSize, scale);
      assert.equal(pureOut, tc.url, `Pure-JS ISO decoder mismatch for ${tc.label} at scale=${scale}`);
      if (useZxing) {
        const zxOut = decodeSvgWithZxing(jdk, tmpDir, raster, scale);
        assert.equal(zxOut, tc.url, `ZXing mismatch for ${tc.label} at scale=${scale}`);
      }
    }
  }
});

test('Dot R7 #218 P2: photo preview aborts on mid-fetch session switch and revokes blob URLs on closeModal', async () => {
  const fnSrc = extractFunctionSource(html, 'previewRepairIntakePhotos');
  const openIdx = html.indexOf('function openModal(');
  const closeIdx = html.indexOf('function closeModal()');
  assert.ok(openIdx > 0 && closeIdx > openIdx);
  assert.match(html.slice(openIdx, closeIdx + 400), /_onClose/);

  const created = [];
  const revoked = [];
  let modalOpened = 0;
  const modalEl = { _onClose: null, innerHTML: '', style: {}, className: '' };
  const btnEl = { onclick: null };

  let sessionSeq = 1;
  let token = 'tok-company-A';
  let company = 'coA';
  let fetchStep = 0;

  const sandbox = {
    _sessionSeq: sessionSeq,
    LS: { get: k => (k === 'token' ? token : '') },
    _curSessionCo: () => company,
    _isStaleSession: (seq, tok, co) => seq !== sandbox._sessionSeq || tok !== token || co !== company,
    esc: s => String(s ?? ''),
    toast: () => {},
    modalHead: t => `<h3>${t}</h3>`,
    $: sel => (sel === '#modal' ? modalEl : sel === '#riPhClose' ? btnEl : null),
    URL: {
      createObjectURL: () => { const u = `blob:test/${created.length + 1}`; created.push(u); return u; },
      revokeObjectURL: u => revoked.push(u),
    },
    openModal: () => {
      if (typeof modalEl._onClose === 'function') {
        const fn = modalEl._onClose;
        modalEl._onClose = null;
        fn();
      }
      modalOpened++;
    },
    closeModal: () => {
      if (typeof modalEl._onClose === 'function') {
        const fn = modalEl._onClose;
        modalEl._onClose = null;
        fn();
      }
    },
    fetch: async () => {
      fetchStep++;
      if (fetchStep === 2) {
        sandbox._sessionSeq++;
        token = 'tok-company-B';
        company = 'coB';
      }
      return { ok: true, blob: async () => ({ size: 12 }) };
    },
  };
  vm.createContext(sandbox);
  vm.runInContext(fnSrc, sandbox);

  await sandbox.previewRepairIntakePhotos({
    id: 'ik1', no: 'RI-001', photos: [{ id: 'p1', name: '1.jpg' }, { id: 'p2', name: '2.jpg' }],
  });
  assert.equal(modalOpened, 0, 'Modal must not open after stale session switch');
  assert.deepEqual(revoked, created, 'All created blob URLs must be revoked on stale abort');

  created.length = 0; revoked.length = 0; fetchStep = 100;
  sandbox.fetch = async () => ({ ok: true, blob: async () => ({ size: 20 }) });
  await sandbox.previewRepairIntakePhotos({
    id: 'ik2', no: 'RI-002', photos: [{ id: 'p3', name: '3.jpg' }, { id: 'p4', name: '4.jpg' }],
  });
  assert.equal(modalOpened, 1);
  assert.equal(created.length, 2);
  assert.equal(revoked.length, 0);
  sandbox.closeModal();
  assert.deepEqual([...revoked].sort(), [...created].sort(), 'closeModal must revoke all photo blob URLs');
});

test('Dot R7 #220 H2 P2: duplicate scanInventory does not stack pages & permission denial notifies web end once', async () => {
  const { ScanSessionCoordinator } = await import(protoPath);
  const bridgeSrc = fs.readFileSync(bridgePath, 'utf8');
  const invSrc = fs.readFileSync(invPagePath, 'utf8');

  assert.match(bridgeSrc, /claimInventoryRoutePush\(/);
  assert.match(bridgeSrc, /claimInventoryEndNotify\(/);
  assert.match(invSrc, /bridge\.notifyInventoryScanEnd\(this\.session,\s*this\.gen\)/);

  const coord = new ScanSessionCoordinator();

  const s1 = coord.beginInventoryScan('ck-dup', '主仓', 'http://127.0.0.1:8686');
  assert.equal(coord.claimInventoryRoutePush(s1.session, s1.gen), true);
  const s1Again = coord.beginInventoryScan('ck-dup', '主仓', 'http://127.0.0.1:8686');
  assert.equal(s1Again.gen, s1.gen);
  assert.equal(coord.claimInventoryRoutePush(s1Again.session, s1Again.gen), false, 'duplicate push must be blocked');

  const reasons = [];
  coord.subscribeInventoryCancel(s1.session, s1.gen, r => reasons.push(r));
  const perm = coord.markInventoryPermission(s1.session, s1.gen, false);
  assert.equal(perm.startNow, false);
  assert.deepEqual(reasons, ['permission_denied']);
  assert.equal(coord.claimInventoryEndNotify(s1.session, s1.gen), true, 'permission denial must allow end notification');
  assert.equal(coord.claimInventoryEndNotify(s1.session, s1.gen), false, 'end notification must fire at most once');

  const s2 = coord.beginInventoryScan('ck-dup-2', '主仓', 'http://127.0.0.1:8686');
  assert.equal(coord.claimInventoryRoutePush(s2.session, s2.gen), true);
  const cancelRes = coord.cancelScan('ck-dup-2');
  assert.equal(cancelRes.canceledInventorySession, 'ck-dup-2');
  assert.equal(cancelRes.canceledInventoryGen, s2.gen);
  assert.equal(coord.claimInventoryEndNotify(cancelRes.canceledInventorySession, cancelRes.canceledInventoryGen), true);
  assert.equal(coord.claimInventoryEndNotify(s2.session, s2.gen), false);
});
