'use strict';

// Pure-Node zero-dependency lossless XLSX reader & numeric cell patcher.
// Uses node:zlib only. Preserves xl/styles.xml, xl/sharedStrings.xml, <dataValidations>,
// hidden sheets, formulas, and all untouched ZIP entries byte-for-byte.

const zlib = require('node:zlib');

// Standard CRC-32 table
const CRC_TABLE = new Uint32Array(256);
for (let i = 0; i < 256; i++) {
  let c = i;
  for (let j = 0; j < 8; j++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
  CRC_TABLE[i] = c >>> 0;
}
function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function findEocd(buf) {
  const min = Math.max(0, buf.length - 65557);
  for (let i = buf.length - 22; i >= min; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) return i;
  }
  throw new Error('无效的 .xlsx 文件（缺少 ZIP 结束目录）');
}

function readZipEntries(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 22) throw new Error('无效的 .xlsx 文件');
  const eocd = findEocd(buf);
  const count = buf.readUInt16LE(eocd + 10);
  const cdOffset = buf.readUInt32LE(eocd + 16);
  const entries = [];
  let pos = cdOffset;
  for (let i = 0; i < count; i++) {
    if (pos + 46 > buf.length || buf.readUInt32LE(pos) !== 0x02014b50) throw new Error('ZIP 中央目录损坏');
    const method = buf.readUInt16LE(pos + 10);
    const modTime = buf.readUInt16LE(pos + 12);
    const modDate = buf.readUInt16LE(pos + 14);
    const crc = buf.readUInt32LE(pos + 16);
    const compSize = buf.readUInt32LE(pos + 20);
    const uncompSize = buf.readUInt32LE(pos + 24);
    const nameLen = buf.readUInt16LE(pos + 28);
    const extraLen = buf.readUInt16LE(pos + 30);
    const commentLen = buf.readUInt16LE(pos + 32);
    const versionMade = buf.readUInt16LE(pos + 4);
    const versionNeeded = buf.readUInt16LE(pos + 6);
    const flags = buf.readUInt16LE(pos + 8);
    const diskStart = buf.readUInt16LE(pos + 34);
    const intAttr = buf.readUInt16LE(pos + 36);
    const extAttr = buf.readUInt32LE(pos + 38);
    const localOffset = buf.readUInt32LE(pos + 42);
    const nameBuf = buf.subarray(pos + 46, pos + 46 + nameLen);
    const name = nameBuf.toString('utf8');
    const cdExtra = buf.subarray(pos + 46 + nameLen, pos + 46 + nameLen + extraLen);
    const comment = buf.subarray(pos + 46 + nameLen + extraLen, pos + 46 + nameLen + extraLen + commentLen);
    if (localOffset + 30 > buf.length || buf.readUInt32LE(localOffset) !== 0x04034b50) throw new Error('ZIP 本地文件头损坏');
    const lNameLen = buf.readUInt16LE(localOffset + 26);
    const lExtraLen = buf.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + lNameLen + lExtraLen;
    const rawComp = buf.subarray(dataStart, dataStart + compSize);
    const localExtra = buf.subarray(localOffset + 30 + lNameLen, dataStart);
    entries.push({
      name, nameBuf, method, modTime, modDate, crc, compSize, uncompSize,
      versionMade, versionNeeded, flags: flags & ~0x08, // clear data descriptor bit when rewriting cleanly
      diskStart, intAttr, extAttr, cdExtra, comment, localExtra, rawComp,
    });
    pos += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}

function inflateEntry(entry) {
  if (entry.method === 0) return Buffer.from(entry.rawComp);
  if (entry.method === 8) return zlib.inflateRawSync(entry.rawComp);
  throw new Error(`不支持的 ZIP 压缩方式: ${entry.method}`);
}

function writeZip(entries) {
  const localParts = [];
  const cdParts = [];
  let offset = 0;
  for (const e of entries) {
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0);
    lh.writeUInt16LE(e.versionNeeded || 20, 4);
    lh.writeUInt16LE(e.flags || 0, 6);
    lh.writeUInt16LE(e.method, 8);
    lh.writeUInt16LE(e.modTime || 0, 10);
    lh.writeUInt16LE(e.modDate || 0, 12);
    lh.writeUInt32LE(e.crc >>> 0, 14);
    lh.writeUInt32LE(e.rawComp.length, 18);
    lh.writeUInt32LE(e.uncompSize, 22);
    lh.writeUInt16LE(e.nameBuf.length, 26);
    lh.writeUInt16LE((e.localExtra || Buffer.alloc(0)).length, 28);
    localParts.push(lh, e.nameBuf, e.localExtra || Buffer.alloc(0), e.rawComp);

    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0);
    ch.writeUInt16LE(e.versionMade || 20, 4);
    ch.writeUInt16LE(e.versionNeeded || 20, 6);
    ch.writeUInt16LE(e.flags || 0, 8);
    ch.writeUInt16LE(e.method, 10);
    ch.writeUInt16LE(e.modTime || 0, 12);
    ch.writeUInt16LE(e.modDate || 0, 14);
    ch.writeUInt32LE(e.crc >>> 0, 16);
    ch.writeUInt32LE(e.rawComp.length, 20);
    ch.writeUInt32LE(e.uncompSize, 24);
    ch.writeUInt16LE(e.nameBuf.length, 28);
    ch.writeUInt16LE((e.cdExtra || Buffer.alloc(0)).length, 30);
    ch.writeUInt16LE((e.comment || Buffer.alloc(0)).length, 32);
    ch.writeUInt16LE(e.diskStart || 0, 34);
    ch.writeUInt16LE(e.intAttr || 0, 36);
    ch.writeUInt32LE(e.extAttr || 0, 38);
    ch.writeUInt32LE(offset, 42);
    cdParts.push(ch, e.nameBuf, e.cdExtra || Buffer.alloc(0), e.comment || Buffer.alloc(0));

    offset += lh.length + e.nameBuf.length + (e.localExtra || Buffer.alloc(0)).length + e.rawComp.length;
  }
  const cdBuf = Buffer.concat(cdParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...localParts, cdBuf, eocd]);
}

function unescXml(s) {
  return String(s || '')
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&apos;/g, "'")
    .replace(/&#x([0-9a-fA-F]+);/g, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(parseInt(d, 10)))
    .replace(/&amp;/g, '&');
}

function parseSharedStrings(xml) {
  const out = [];
  if (!xml) return out;
  for (const m of xml.matchAll(/<si\b[^>]*>([\s\S]*?)<\/si>/g)) {
    const body = m[1];
    const parts = [];
    for (const tm of body.matchAll(/<t\b[^>]*>([\s\S]*?)<\/t>/g)) parts.push(unescXml(tm[1]));
    out.push(parts.join(''));
  }
  return out;
}

function parseAttr(attrStr, key) {
  const re = new RegExp(`\\b${key}\\s*=\\s*"([^"]*)"`);
  const m = re.exec(attrStr || '');
  return m ? unescXml(m[1]) : '';
}

function resolveSheets(entries) {
  const byName = new Map(entries.map(e => [e.name, e]));
  const wbEntry = byName.get('xl/workbook.xml');
  if (!wbEntry) throw new Error('无效的 .xlsx 文件（缺少 xl/workbook.xml）');
  const wbXml = inflateEntry(wbEntry).toString('utf8');
  const relEntry = byName.get('xl/_rels/workbook.xml.rels');
  const relMap = new Map();
  if (relEntry) {
    const relXml = inflateEntry(relEntry).toString('utf8');
    for (const m of relXml.matchAll(/<Relationship\b([^>]*)\/?>/g)) {
      const id = parseAttr(m[1], 'Id');
      let target = parseAttr(m[1], 'Target').replace(/^\/+/, '');
      if (target && !target.startsWith('xl/')) target = 'xl/' + target;
      if (id && target) relMap.set(id, target);
    }
  }
  const sheets = [];
  for (const m of wbXml.matchAll(/<sheet\b([^>]*)\/?>/g)) {
    const name = parseAttr(m[1], 'name');
    const rid = parseAttr(m[1], 'r:id');
    const state = parseAttr(m[1], 'state') || 'visible';
    const zipPath = relMap.get(rid) || `xl/worksheets/sheet${sheets.length + 1}.xml`;
    if (byName.has(zipPath)) sheets.push({ name, state, zipPath });
  }
  return sheets;
}

function readWorkbook(buf) {
  const entries = readZipEntries(buf);
  const byName = new Map(entries.map(e => [e.name, e]));
  const sheets = resolveSheets(entries);
  if (!sheets.length) throw new Error('.xlsx 中未找到工作表');
  const sstEntry = byName.get('xl/sharedStrings.xml');
  const sst = sstEntry ? parseSharedStrings(inflateEntry(sstEntry).toString('utf8')) : [];
  const mainSheet = sheets.find(s => s.state !== 'hidden' && s.state !== 'veryHidden') || sheets[0];
  const xml = inflateEntry(byName.get(mainSheet.zipPath)).toString('utf8');

  const rows = [];
  for (const rm of xml.matchAll(/<row\b([^>]*)>([\s\S]*?)<\/row>/g)) {
    const rowNum = Number(parseAttr(rm[1], 'r')) || (rows.length + 1);
    const cells = [];
    for (const cm of rm[2].matchAll(/<c\b([^>]*)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
      const attrs = cm[1], inner = cm[2] || '';
      const ref = parseAttr(attrs, 'r');
      const colMatch = /^([A-Z]+)(\d+)$/.exec(ref);
      const colLetters = colMatch ? colMatch[1] : '';
      const type = parseAttr(attrs, 't');
      let rawText = '', value = '';
      if (type === 'inlineStr') {
        rawText = [...inner.matchAll(/<t\b[^>]*>([\s\S]*?)<\/t>/g)].map(t => unescXml(t[1])).join('');
        value = rawText;
      } else {
        const vm = /<v\b[^>]*>([\s\S]*?)<\/v>/.exec(inner);
        rawText = vm ? unescXml(vm[1]) : '';
        if (type === 's') {
          const idx = Number(rawText);
          value = Number.isInteger(idx) && sst[idx] !== undefined ? sst[idx] : rawText;
        } else {
          value = rawText;
        }
      }
      cells.push({ ref, colLetters, rowNum, type, rawText, value });
    }
    rows.push({ rowNum, cells });
  }
  return { sheets, sheet: mainSheet, rows, entryNames: entries.map(e => e.name) };
}

function patchNumericCells(buf, sheetZipPath, edits) {
  if (!Array.isArray(edits) || !edits.length) return Buffer.from(buf);
  const editMap = new Map();
  for (const ed of edits) {
    const ref = String(ed && ed.ref || '').trim().toUpperCase();
    const valText = String(ed && ed.valueText || '').trim();
    if (!/^[A-Z]+\d+$/.test(ref)) throw new Error(`无效的单元格坐标: ${ref}`);
    if (!/^-?\d+(?:\.\d+)?$/.test(valText)) throw new Error(`无效的数值: ${valText}`);
    editMap.set(ref, valText);
  }
  const entries = readZipEntries(buf);
  const target = entries.find(e => e.name === sheetZipPath);
  if (!target) throw new Error(`工作表不存在: ${sheetZipPath}`);
  let xml = inflateEntry(target).toString('utf8');
  const patched = new Set();

  xml = xml.replace(/<c\b([^>]*)(?:\/>|>([\s\S]*?)<\/c>)/g, (full, attrs, inner) => {
    const ref = parseAttr(attrs, 'r').toUpperCase();
    if (!editMap.has(ref)) return full;
    patched.add(ref);
    // Preserve style index `s="..."` and all non-type attributes; drop `t="..."` so cell is numeric.
    const keptAttrs = attrs
      .replace(/\s+t\s*=\s*"[^"]*"/g, '')
      .replace(/\s+$/, '');
    // Preserve formula? Phase 1 only patches plain value cells, drop old <v> / <is>.
    return `<c${keptAttrs}><v>${editMap.get(ref)}</v></c>`;
  });

  if (patched.size !== editMap.size) {
    const missing = [...editMap.keys()].filter(r => !patched.has(r));
    throw new Error(`原工作表中未找到待更新单元格: ${missing.join(', ')}`);
  }

  const uncomp = Buffer.from(xml, 'utf8');
  target.method = 8;
  target.rawComp = zlib.deflateRawSync(uncomp);
  target.compSize = target.rawComp.length;
  target.uncompSize = uncomp.length;
  target.crc = crc32(uncomp);

  return writeZip(entries);
}

// Helper for tests and PoC builders: build a valid .xlsx buffer from { name: Buffer|string } map.
function buildZip(files) {
  const entries = Object.entries(files).map(([name, content]) => {
    const uncomp = Buffer.isBuffer(content) ? content : Buffer.from(String(content), 'utf8');
    const rawComp = zlib.deflateRawSync(uncomp);
    return {
      name, nameBuf: Buffer.from(name, 'utf8'),
      method: 8, modTime: 0, modDate: 0, crc: crc32(uncomp),
      compSize: rawComp.length, uncompSize: uncomp.length,
      versionMade: 20, versionNeeded: 20, flags: 0,
      diskStart: 0, intAttr: 0, extAttr: 0,
      cdExtra: Buffer.alloc(0), comment: Buffer.alloc(0), localExtra: Buffer.alloc(0),
      rawComp,
    };
  });
  return writeZip(entries);
}

module.exports = { readZipEntries, inflateEntry, readWorkbook, patchNumericCells, buildZip, crc32 };
