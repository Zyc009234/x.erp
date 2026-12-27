'use strict';

// Minimal zero-dependency offline QR Code SVG generator (Byte mode, ECC Level M, Versions 1..10).
// Supports UTF-8 URLs up to ~213 bytes cleanly for self-service repair intake QR cards.

const EXP = new Uint8Array(512);
const LOG = new Uint8Array(256);
(() => {
  let x = 1;
  for (let i = 0; i < 255; i++) {
    EXP[i] = x;
    LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i++) EXP[i] = EXP[i - 255];
})();

const gfMul = (a, b) => (a === 0 || b === 0 ? 0 : EXP[LOG[a] + LOG[b]]);

function rsGenPoly(deg) {
  let p = [1];
  for (let i = 0; i < deg; i++) {
    const next = new Array(p.length + 1).fill(0);
    const f = EXP[i];
    for (let j = 0; j < p.length; j++) {
      next[j] ^= p[j];
      next[j + 1] ^= gfMul(p[j], f);
    }
    p = next;
  }
  return p;
}

function rsRemainder(data, ecLen) {
  const gen = rsGenPoly(ecLen);
  const res = new Uint8Array(data.length + ecLen);
  res.set(data);
  for (let i = 0; i < data.length; i++) {
    const factor = res[i];
    if (factor === 0) continue;
    for (let j = 1; j < gen.length; j++) res[i + j] ^= gfMul(gen[j], factor);
  }
  return res.subarray(data.length);
}

// [version, totalCodewords, ecPerBlock, g1Blocks, g1Data, g2Blocks, g2Data, alignCenters]
const SPEC_M = [
  null,
  [1, 26, 10, 1, 16, 0, 0, []],
  [2, 44, 16, 1, 28, 0, 0, [6, 18]],
  [3, 70, 26, 1, 44, 0, 0, [6, 22]],
  [4, 100, 18, 2, 32, 0, 0, [6, 26]],
  [5, 134, 24, 2, 43, 0, 0, [6, 30]],
  [6, 172, 16, 4, 27, 0, 0, [6, 34]],
  [7, 196, 18, 4, 31, 0, 0, [6, 22, 38]],
  [8, 242, 22, 2, 38, 2, 39, [6, 24, 42]],
  [9, 292, 22, 3, 36, 2, 37, [6, 26, 46]],
  [10, 346, 26, 4, 43, 1, 44, [6, 28, 50]],
];

function bchFormat(val) {
  let d = val << 10;
  for (let i = 4; i >= 0; i--) if ((d >> (i + 10)) & 1) d ^= 0x537 << i;
  return ((val << 10) | d) ^ 0x5412;
}

function bchVersion(ver) {
  let d = ver << 12;
  for (let i = 5; i >= 0; i--) if ((d >> (i + 12)) & 1) d ^= 0x1f25 << i;
  return (ver << 12) | d;
}

function encodeData(bytes) {
  let sp = null;
  for (let v = 1; v < SPEC_M.length; v++) {
    const s = SPEC_M[v];
    const cap = s[3] * s[4] + s[5] * s[6];
    const countBits = v >= 10 ? 16 : 8;
    const needed = Math.ceil((4 + countBits + bytes.length * 8) / 8);
    if (needed <= cap) { sp = s; break; }
  }
  if (!sp) throw new Error('QR 内容过长');
  const [ver, , ecPerBlock, g1b, g1d, g2b, g2d] = sp;
  const dataCap = g1b * g1d + g2b * g2d;
  const bits = [];
  const push = (val, len) => { for (let i = len - 1; i >= 0; i--) bits.push((val >> i) & 1); };
  push(0b0100, 4); // byte mode
  push(bytes.length, ver >= 10 ? 16 : 8);
  for (const b of bytes) push(b, 8);
  const rem = Math.min(4, dataCap * 8 - bits.length);
  push(0, rem);
  while (bits.length % 8 !== 0) bits.push(0);
  const code = [];
  for (let i = 0; i < bits.length; i += 8) {
    let v = 0;
    for (let j = 0; j < 8; j++) v = (v << 1) | bits[i + j];
    code.push(v);
  }
  const pads = [0xec, 0x11];
  for (let i = 0; code.length < dataCap; i++) code.push(pads[i & 1]);

  const dataBlocks = [], ecBlocks = [];
  let off = 0;
  for (let i = 0; i < g1b; i++) { const b = code.slice(off, off + g1d); off += g1d; dataBlocks.push(b); ecBlocks.push([...rsRemainder(b, ecPerBlock)]); }
  for (let i = 0; i < g2b; i++) { const b = code.slice(off, off + g2d); off += g2d; dataBlocks.push(b); ecBlocks.push([...rsRemainder(b, ecPerBlock)]); }

  const out = [];
  const maxD = Math.max(g1d, g2d);
  for (let i = 0; i < maxD; i++) for (const b of dataBlocks) if (i < b.length) out.push(b[i]);
  for (let i = 0; i < ecPerBlock; i++) for (const b of ecBlocks) out.push(b[i]);
  return { sp, bytes: out };
}

function makeMatrix(text) {
  const { sp, bytes } = encodeData(Buffer.from(String(text || ''), 'utf8'));
  const ver = sp[0], size = ver * 4 + 17, aligns = sp[7];
  const m = Array.from({ length: size }, () => new Int8Array(size).fill(-1));
  const f = Array.from({ length: size }, () => new Uint8Array(size));

  const set = (r, c, v, isFn = true) => {
    if (r < 0 || c < 0 || r >= size || c >= size) return;
    m[r][c] = v ? 1 : 0;
    if (isFn) f[r][c] = 1;
  };
  const finder = (r0, c0) => {
    for (let dr = -1; dr <= 7; dr++) {
      for (let dc = -1; dc <= 7; dc++) {
        const inside = dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6;
        const dark = inside && (dr === 0 || dr === 6 || dc === 0 || dc === 6 || (dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4));
        set(r0 + dr, c0 + dc, dark ? 1 : 0);
      }
    }
  };
  finder(0, 0); finder(0, size - 7); finder(size - 7, 0);
  for (const r of aligns) {
    for (const c of aligns) {
      if ((r === 6 && c === 6) || (r === 6 && c === size - 7) || (r === size - 7 && c === 6)) continue;
      for (let dr = -2; dr <= 2; dr++) for (let dc = -2; dc <= 2; dc++) set(r + dr, c + dc, Math.max(Math.abs(dr), Math.abs(dc)) !== 1 ? 1 : 0);
    }
  }
  for (let i = 8; i < size - 8; i++) { set(6, i, (i & 1) === 0); set(i, 6, (i & 1) === 0); }
  set(size - 8, 8, 1); // dark module
  // Reserve format info cells
  for (let i = 0; i < 9; i++) { if (!f[8][i]) set(8, i, 0); if (!f[i][8]) set(i, 8, 0); }
  for (let i = 0; i < 8; i++) { set(8, size - 1 - i, 0); set(size - 1 - i, 8, 0); }
  if (ver >= 7) {
    const vb = bchVersion(ver);
    for (let i = 0; i < 18; i++) {
      const bit = (vb >> i) & 1;
      const a = size - 11 + (i % 3), b = Math.floor(i / 3);
      set(a, b, bit); set(b, a, bit);
    }
  }

  // Place data bits (zigzag) + mask 0: (r + c) % 2 === 0
  let bi = 0;
  const totalBits = bytes.length * 8;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let vert = 0; vert < size; vert++) {
      const r = ((right + 1) & 2) === 0 ? size - 1 - vert : vert;
      for (let j = 0; j < 2; j++) {
        const c = right - j;
        if (f[r][c]) continue;
        const bit = bi < totalBits ? (bytes[bi >> 3] >> (7 - (bi & 7))) & 1 : 0;
        bi++;
        m[r][c] = bit ^ (((r + c) & 1) === 0 ? 1 : 0);
      }
    }
  }
  // Write format info (ECC M = 00, mask = 000)
  const fmt = bchFormat((0b00 << 3) | 0b000);
  for (let i = 0; i <= 5; i++) m[8][i] = (fmt >> i) & 1;
  m[8][7] = (fmt >> 6) & 1;
  m[8][8] = (fmt >> 7) & 1;
  m[7][8] = (fmt >> 8) & 1;
  for (let i = 9; i < 15; i++) m[14 - i][8] = (fmt >> i) & 1;
  for (let i = 0; i < 8; i++) m[size - 1 - i][8] = (fmt >> i) & 1;
  for (let i = 8; i < 15; i++) m[8][size - 15 + i] = (fmt >> i) & 1;
  return m;
}

function qrSvg(text, { margin = 2, size = 180 } = {}) {
  const m = makeMatrix(text);
  const n = m.length, vb = n + margin * 2;
  const parts = [];
  for (let r = 0; r < n; r++) {
    for (let c = 0; c < n; c++) {
      if (m[r][c] === 1) parts.push(`M${c + margin},${r + margin}h1v1h-1z`);
    }
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${vb} ${vb}" width="${size}" height="${size}" shape-rendering="crispEdges"><rect width="100%" height="100%" fill="#fff"/><path d="${parts.join('')}" fill="#000"/></svg>`;
}

module.exports = { qrSvg, makeMatrix };
