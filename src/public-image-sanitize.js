'use strict';

// Pure-Node zero-dependency image validator & metadata stripper for public intake uploads.
// Supports JPEG, PNG, and WebP only. Strips EXIF/GPS/XMP/comment/text metadata segments.

const MAX_DIM = 4096;
const MAX_PIXELS = 12_000_000;

function detectMime(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 12) return '';
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47 && buf[4] === 0x0d && buf[5] === 0x0a && buf[6] === 0x1a && buf[7] === 0x0a) return 'image/png';
  if (buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP') return 'image/webp';
  return '';
}

function sanitizeJpeg(buf) {
  let pos = 2;
  let width = 0, height = 0;
  const out = [buf.subarray(0, 2)]; // SOI
  let sawSos = false;
  while (pos < buf.length) {
    if (buf[pos] !== 0xff) throw new Error('JPEG 结构损坏');
    while (pos < buf.length && buf[pos] === 0xff) pos++;
    if (pos >= buf.length) break;
    const marker = buf[pos++];
    if (marker === 0xd9) { out.push(Buffer.from([0xff, 0xd9])); break; } // EOI
    if (marker === 0x00 || (marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) {
      out.push(Buffer.from([0xff, marker]));
      continue;
    }
    if (pos + 2 > buf.length) throw new Error('JPEG 段长度异常');
    const segLen = buf.readUInt16BE(pos);
    if (segLen < 2 || pos + segLen > buf.length) throw new Error('JPEG 段越界');
    const segEnd = pos + segLen;
    // Start of Frame (baseline / extended / progressive)
    if ([0xc0, 0xc1, 0xc2, 0xc3].includes(marker) && segLen >= 7) {
      height = buf.readUInt16BE(pos + 3);
      width = buf.readUInt16BE(pos + 5);
    }
    // Start of Scan: copy remaining compressed image data as-is
    if (marker === 0xda) {
      out.push(Buffer.from([0xff, marker]), buf.subarray(pos));
      sawSos = true;
      break;
    }
    // Strip APP1..APP15 (EXIF/XMP/IPTC/ICC profiles) & COM (0xFE); keep APP0 (JFIF) & APP14 (Adobe)
    const strip = (marker >= 0xe1 && marker <= 0xef && marker !== 0xee) || marker === 0xfe;
    if (!strip) out.push(Buffer.from([0xff, marker]), buf.subarray(pos, segEnd));
    pos = segEnd;
  }
  if (!sawSos || !width || !height) throw new Error('JPEG 图片缺少有效像素数据或尺寸信息');
  return { mime: 'image/jpeg', ext: '.jpg', width, height, data: Buffer.concat(out) };
}

function sanitizePng(buf) {
  const sig = buf.subarray(0, 8);
  let pos = 8;
  let width = 0, height = 0, sawIend = false, sawIdat = false;
  const out = [sig];
  const DROP_TYPES = new Set(['eXIf', 'tEXt', 'zTXt', 'iTXt', 'tIME']);
  while (pos + 12 <= buf.length) {
    const len = buf.readUInt32BE(pos);
    const type = buf.subarray(pos + 4, pos + 8).toString('ascii');
    const total = 12 + len;
    if (pos + total > buf.length) throw new Error('PNG 数据块越界');
    if (type === 'IHDR') {
      if (len < 13) throw new Error('PNG IHDR 无效');
      width = buf.readUInt32BE(pos + 8);
      height = buf.readUInt32BE(pos + 12);
    } else if (type === 'IDAT') {
      sawIdat = true;
    } else if (type === 'IEND') {
      sawIend = true;
    }
    if (!DROP_TYPES.has(type)) out.push(buf.subarray(pos, pos + total));
    pos += total;
    if (type === 'IEND') break;
  }
  if (!width || !height || !sawIdat || !sawIend) throw new Error('PNG 图片结构不完整');
  return { mime: 'image/png', ext: '.png', width, height, data: Buffer.concat(out) };
}

function sanitizeWebp(buf) {
  if (buf.length < 21) throw new Error('WebP 文件过短');
  let pos = 12;
  let width = 0, height = 0;
  const chunks = [];
  while (pos + 8 <= buf.length) {
    const fourcc = buf.subarray(pos, pos + 4).toString('ascii');
    const size = buf.readUInt32LE(pos + 4);
    const padded = size + (size & 1);
    if (pos + 8 + size > buf.length) throw new Error('WebP 块越界');
    const payloadStart = pos + 8;
    const payloadEnd = payloadStart + size;
    if (fourcc === 'VP8X' && size >= 10) {
      const vp8x = Buffer.from(buf.subarray(payloadStart, payloadEnd));
      // Clear EXIF (bit 3 = 0x08) and XMP (bit 2 = 0x04) flags
      vp8x[0] = vp8x[0] & ~(0x08 | 0x04);
      width = 1 + (vp8x[4] | (vp8x[5] << 8) | (vp8x[6] << 16));
      height = 1 + (vp8x[7] | (vp8x[8] << 8) | (vp8x[9] << 16));
      const hdr = Buffer.alloc(8);
      hdr.write('VP8X', 0, 'ascii');
      hdr.writeUInt32LE(vp8x.length, 4);
      chunks.push(hdr, vp8x, vp8x.length & 1 ? Buffer.from([0]) : Buffer.alloc(0));
    } else if (fourcc === 'VP8 ' && size >= 10) {
      if (!width || !height) {
        if (buf[payloadStart + 3] === 0x9d && buf[payloadStart + 4] === 0x01 && buf[payloadStart + 5] === 0x2a) {
          width = buf.readUInt16LE(payloadStart + 6) & 0x3fff;
          height = buf.readUInt16LE(payloadStart + 8) & 0x3fff;
        }
      }
      chunks.push(buf.subarray(pos, Math.min(buf.length, pos + 8 + padded)));
    } else if (fourcc === 'VP8L' && size >= 5) {
      if (!width || !height) {
        const b = buf.readUInt32LE(payloadStart + 1);
        width = 1 + (b & 0x3fff);
        height = 1 + ((b >> 14) & 0x3fff);
      }
      chunks.push(buf.subarray(pos, Math.min(buf.length, pos + 8 + padded)));
    } else if (fourcc === 'EXIF' || fourcc === 'XMP ') {
      // strip metadata chunk
    } else {
      chunks.push(buf.subarray(pos, Math.min(buf.length, pos + 8 + padded)));
    }
    pos += 8 + padded;
  }
  if (!width || !height) throw new Error('WebP 尺寸无法解析');
  const body = Buffer.concat(chunks);
  const riff = Buffer.alloc(12);
  riff.write('RIFF', 0, 'ascii');
  riff.writeUInt32LE(4 + body.length, 4);
  riff.write('WEBP', 8, 'ascii');
  return { mime: 'image/webp', ext: '.webp', width, height, data: Buffer.concat([riff, body]) };
}

function sanitizePublicImage(input, { maxBytes = 2 * 1024 * 1024 } = {}) {
  let buf;
  if (Buffer.isBuffer(input)) {
    buf = input;
  } else if (typeof input === 'string') {
    const m = /^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/=\s]+)$/i.exec(input.trim());
    if (!m) throw new Error('仅支持 JPG / PNG / WebP 格式图片');
    buf = Buffer.from(m[2].replace(/\s+/g, ''), 'base64');
  } else {
    throw new Error('图片格式不正确');
  }
  if (!buf.length) throw new Error('图片内容为空');
  if (buf.length > maxBytes) throw new Error(`单张图片不能超过 ${Math.round(maxBytes / 1024 / 1024 * 10) / 10} MB`);
  const mime = detectMime(buf);
  if (!mime) throw new Error('文件内容不是有效的 JPG / PNG / WebP 图片');
  const res = mime === 'image/jpeg' ? sanitizeJpeg(buf) : mime === 'image/png' ? sanitizePng(buf) : sanitizeWebp(buf);
  if (res.width > MAX_DIM || res.height > MAX_DIM || res.width * res.height > MAX_PIXELS) {
    throw new Error(`图片分辨率过高（${res.width}×${res.height}），请先缩小至 4096px 以内`);
  }
  return { mime: res.mime, ext: res.ext, width: res.width, height: res.height, size: res.data.length, data: res.data };
}

module.exports = { sanitizePublicImage, detectMime, MAX_DIM, MAX_PIXELS };
