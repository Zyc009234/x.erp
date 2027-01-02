'use strict';

/**
 * Shared zero-dependency sanitizer, variable renderer, and plain-text extractor
 * for Word/WPS pasted rich-text contracts & contract templates.
 */

const path = require('node:path');
const CONTRACT_VARS = require(path.join(__dirname, 'vendor', 'contract-vars.js'));

const MAX_RAW_HTML_BYTES = 4 * 1024 * 1024;
const MAX_HTML_BYTES = 1500 * 1024;
const MAX_PLAIN_TEXT_CHARS = 50000;
const MAX_IMAGES = 10;
const MAX_IMAGE_BYTES = 300 * 1024;
const MAX_TOTAL_IMAGE_BYTES = 1200 * 1024;
const MAX_TABLES = 30;
const MAX_TABLE_ROWS = 200;
const MAX_TABLE_COLS = 30;
const MAX_TABLE_CELLS = 2000;
const MAX_DEPTH = 24;

const VOID_TAGS = new Set(['br', 'hr', 'img', 'col']);
const ALLOWED_TAGS = new Set([
  'p', 'div', 'br', 'hr', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
  'strong', 'b', 'em', 'i', 'u', 's', 'del', 'sub', 'sup', 'span',
  'ul', 'ol', 'li', 'blockquote',
  'table', 'thead', 'tbody', 'tfoot', 'tr', 'th', 'td', 'colgroup', 'col', 'caption',
  'img',
]);
const DROP_CONTENT_TAGS = new Set([
  'script', 'style', 'iframe', 'frame', 'frameset', 'object', 'embed', 'applet',
  'svg', 'math', 'form', 'input', 'textarea', 'button', 'select', 'option',
  'link', 'meta', 'base', 'title', 'head', 'noscript', 'template',
  'audio', 'video', 'source', 'canvas', 'xml',
]);
const DROP_VOID_TAGS = new Set(['embed', 'input', 'link', 'meta', 'base', 'source', 'frame']);
const UNSAFE_DETECT_TAGS = new Set(['script', 'iframe', 'frame', 'frameset', 'object', 'embed', 'applet', 'svg', 'math', 'form']);
const UNWRAP_TAGS = new Set([
  'html', 'body', 'section', 'article', 'header', 'footer', 'main', 'nav', 'aside', 'figure', 'figcaption', 'a', 'label',
]);
const ALLOWED_ALIGN = new Set(['left', 'center', 'right', 'justify']);
const ALLOWED_VALIGN = new Set(['top', 'middle', 'bottom']);
const ALIGN_TAGS = new Set(['p', 'div', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'li', 'tr', 'th', 'td', 'table', 'caption']);
const TABLE_CELL_TAGS = new Set(['td', 'th']);
const BLOCK_TEXT_TAGS = new Set(['p', 'div', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'li', 'blockquote', 'caption']);

const FONT_SIZE_MAP = { 1: '8pt', 2: '10pt', 3: '12pt', 4: '14pt', 5: '18pt', 6: '24pt', 7: '36pt' };

const ALLOWED_CSS_PROPS = new Set([
  'text-align', 'vertical-align', 'font-size', 'font-weight', 'font-style',
  'text-decoration', 'line-height', 'text-indent',
  'margin', 'margin-top', 'margin-bottom', 'margin-left', 'margin-right',
  'padding', 'padding-top', 'padding-bottom', 'padding-left', 'padding-right',
  'width', 'min-width', 'max-width', 'height',
  'color', 'background-color',
  'border', 'border-top', 'border-bottom', 'border-left', 'border-right',
  'border-collapse', 'border-spacing', 'list-style-type', 'table-layout', 'word-break',
  'page-break-before', 'page-break-after', 'page-break-inside', 'break-inside',
]);

const COLOR_NAMES = new Set([
  'black', 'white', 'red', 'green', 'blue', 'gray', 'grey', 'silver', 'navy',
  'maroon', 'purple', 'teal', 'olive', 'orange', 'yellow', 'brown', 'transparent', 'inherit', 'initial',
]);

const ENTITY_MAP = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ',
  ndash: '–', mdash: '—', lsquo: '‘', rsquo: '’', ldquo: '“', rdquo: '”',
  hellip: '…', copy: '©', reg: '®', middot: '·', times: '×', divide: '÷',
  yen: '¥', rmb: '¥', bull: '•',
};

function escHtml(v) {
  return String(v ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

function escAttr(v) {
  return escHtml(v);
}

function decodeEntities(s) {
  return String(s || '').replace(/&(#x[0-9a-f]+|#[0-9]+|[a-z]+);/gi, (m, code) => {
    const low = code.toLowerCase();
    if (low in ENTITY_MAP) return ENTITY_MAP[low];
    if (low.startsWith('#x')) {
      const cp = parseInt(low.slice(2), 16);
      return Number.isFinite(cp) && cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : m;
    }
    if (low.startsWith('#')) {
      const cp = parseInt(low.slice(1), 10);
      return Number.isFinite(cp) && cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : m;
    }
    return m;
  });
}

function safeInt(v, min, max) {
  const n = parseInt(String(v || '').trim(), 10);
  if (!Number.isFinite(n)) return null;
  return Math.max(min, Math.min(max, n));
}

function isSafeColor(val) {
  const v = String(val || '').trim().toLowerCase();
  if (!v) return false;
  if (COLOR_NAMES.has(v)) return true;
  if (/^#([0-9a-f]{3}|[0-9a-f]{6})$/.test(v)) return true;
  const mRgb = /^rgba?\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})(?:\s*,\s*(0|1|0?\.\d+))?\s*\)$/.exec(v);
  if (mRgb) {
    return +mRgb[1] <= 255 && +mRgb[2] <= 255 && +mRgb[3] <= 255;
  }
  return false;
}

function clampFontSize(val) {
  const m = /^(\d+(?:\.\d+)?)(pt|px|em|rem|%)$/i.exec(String(val || '').trim());
  if (!m) return null;
  const n = parseFloat(m[1]), u = m[2].toLowerCase();
  if (!Number.isFinite(n) || n <= 0) return null;
  if (u === 'pt') return `${Math.max(8, Math.min(48, Math.round(n * 10) / 10))}pt`;
  if (u === 'px') return `${Math.max(10, Math.min(64, Math.round(n * 10) / 10))}px`;
  if (u === 'em' || u === 'rem') return `${Math.max(0.7, Math.min(3, Math.round(n * 100) / 100))}${u}`;
  if (u === '%') return `${Math.max(70, Math.min(300, Math.round(n)))}%`;
  return null;
}

function isSafeLength(val, allowNeg = false) {
  const v = String(val || '').trim().toLowerCase();
  if (v === '0' || v === 'auto' || v === 'none' || v === 'normal') return true;
  const re = allowNeg
    ? /^-?\d{1,4}(?:\.\d{1,2})?(px|pt|em|rem|cm|mm|in|%)$/
    : /^\d{1,4}(?:\.\d{1,2})?(px|pt|em|rem|cm|mm|in|%)$/;
  return re.test(v);
}

function isSafeMultiLength(val, allowNeg = false) {
  const parts = String(val || '').trim().split(/\s+/).filter(Boolean);
  if (!parts.length || parts.length > 4) return false;
  return parts.every(p => isSafeLength(p, allowNeg));
}

function isSafeBorder(val) {
  const v = String(val || '').trim().toLowerCase();
  if (v === '0' || v === 'none') return true;
  const tokens = v.split(/\s+/).filter(Boolean);
  if (!tokens.length || tokens.length > 5) return false;
  const styles = new Set(['solid', 'dashed', 'dotted', 'double', 'none', 'hidden', 'groove', 'ridge', 'inset', 'outset']);
  const widths = new Set(['thin', 'medium', 'thick']);
  // Merge rgb(...) tokens if split on spaces inside parens
  const compact = v.replace(/\(\s*([^)]+?)\s*\)/g, (_, inner) => '(' + inner.replace(/\s+/g, '') + ')').split(/\s+/);
  return compact.every(tok =>
    styles.has(tok) ||
    widths.has(tok) ||
    tok === '0' ||
    /^\d{1,2}(?:\.\d{1,2})?(px|pt|em|mm)$/.test(tok) ||
    isSafeColor(tok.replace(/rgba?\(([^)]+)\)/, m => m))
  );
}

function sanitizeStyle(rawStyle, stats) {
  const s = decodeEntities(String(rawStyle || '')).replace(/\/\*[\s\S]*?\*\//g, '');
  const out = [];
  const decls = s.split(';');
  for (const decl of decls) {
    const idx = decl.indexOf(':');
    if (idx <= 0) continue;
    const prop = decl.slice(0, idx).trim().toLowerCase();
    const val = decl.slice(idx + 1).trim();
    if (!prop || !val) continue;
    const lowVal = val.toLowerCase();
    if (/url\s*\(|expression\s*\(|javascript:|vbscript:|@import|behavior\s*:|-moz-binding|\\/.test(lowVal)) {
      stats.strippedUnsafeCss++;
      continue;
    }
    if (prop === 'position' && /^(absolute|fixed|sticky)$/i.test(val)) {
      stats.strippedComplex++;
      continue;
    }
    if (prop.startsWith('mso-position-') || prop.startsWith('mso-wrap-')) {
      stats.strippedComplex++;
      continue;
    }
    if (!ALLOWED_CSS_PROPS.has(prop)) continue;
    // Strip !important safely
    const cleanVal = val.replace(/\s*!important\s*$/i, '').trim();
    if (!cleanVal) continue;
    let ok = null;
    if (prop === 'text-align') {
      if (ALLOWED_ALIGN.has(cleanVal.toLowerCase())) ok = cleanVal.toLowerCase();
    } else if (prop === 'vertical-align') {
      if (/^(top|middle|bottom|baseline|sub|super)$/i.test(cleanVal)) ok = cleanVal.toLowerCase();
    } else if (prop === 'font-size') {
      ok = clampFontSize(cleanVal);
    } else if (prop === 'font-weight') {
      if (/^(normal|bold|bolder|lighter|[1-9]00)$/i.test(cleanVal)) ok = cleanVal.toLowerCase();
    } else if (prop === 'font-style') {
      if (/^(normal|italic|oblique)$/i.test(cleanVal)) ok = cleanVal.toLowerCase();
    } else if (prop === 'text-decoration') {
      if (/^(none|underline|line-through|overline)(\s+(underline|line-through|overline))*$/i.test(cleanVal)) ok = cleanVal.toLowerCase();
    } else if (prop === 'line-height') {
      if (/^(normal|\d{1,3}(?:\.\d{1,2})?(px|pt|em|rem|%)?)$/i.test(cleanVal)) ok = cleanVal.toLowerCase();
    } else if (prop === 'text-indent') {
      if (isSafeLength(cleanVal, true)) ok = cleanVal.toLowerCase();
    } else if (prop.startsWith('margin') || prop.startsWith('padding')) {
      if (isSafeMultiLength(cleanVal, prop.startsWith('margin'))) ok = cleanVal.toLowerCase();
    } else if (prop === 'width' || prop === 'min-width' || prop === 'max-width' || prop === 'height') {
      if (isSafeLength(cleanVal, false)) ok = cleanVal.toLowerCase();
    } else if (prop === 'color' || prop === 'background-color') {
      if (isSafeColor(cleanVal)) ok = cleanVal.toLowerCase();
    } else if (prop.startsWith('border') && prop !== 'border-collapse' && prop !== 'border-spacing') {
      if (isSafeBorder(cleanVal)) ok = cleanVal.replace(/rgba?\([^)]+\)/gi, m => m.replace(/\s+/g, ''));
    } else if (prop === 'border-collapse') {
      if (/^(collapse|separate)$/i.test(cleanVal)) ok = cleanVal.toLowerCase();
    } else if (prop === 'border-spacing') {
      if (isSafeMultiLength(cleanVal, false)) ok = cleanVal.toLowerCase();
    } else if (prop === 'table-layout') {
      if (/^(auto|fixed)$/i.test(cleanVal)) ok = cleanVal.toLowerCase();
    } else if (prop === 'word-break') {
      if (/^(normal|break-word|break-all)$/i.test(cleanVal)) ok = cleanVal.toLowerCase();
    } else if (prop === 'list-style-type') {
      if (/^(none|disc|circle|square|decimal|decimal-leading-zero|lower-roman|upper-roman|lower-alpha|upper-alpha|cjk-ideographic|simp-chinese-formal|trad-chinese-formal)$/i.test(cleanVal)) {
        ok = cleanVal.toLowerCase();
      }
    } else if (prop === 'page-break-before' || prop === 'page-break-after') {
      if (/^(auto|always|avoid|left|right)$/i.test(cleanVal)) ok = cleanVal.toLowerCase();
    } else if (prop === 'page-break-inside' || prop === 'break-inside') {
      if (/^(auto|avoid)$/i.test(cleanVal)) ok = cleanVal.toLowerCase();
    }
    if (ok !== null) out.push(`${prop}:${ok}`);
  }
  return out.join(';');
}

function sniffImageMime(buf) {
  if (!buf || buf.length < 12) return '';
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47 &&
      buf[4] === 0x0d && buf[5] === 0x0a && buf[6] === 0x1a && buf[7] === 0x0a) return 'image/png';
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf.subarray(0, 6).toString('ascii') === 'GIF87a' || buf.subarray(0, 6).toString('ascii') === 'GIF89a') return 'image/gif';
  if (buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP') return 'image/webp';
  return '';
}

function validateDataImage(rawSrc, stats, strict) {
  const src = decodeEntities(String(rawSrc || '')).trim();
  const m = /^data:image\/(png|jpeg|jpg|webp|gif);base64,([A-Za-z0-9+/=\s]+)$/i.exec(src);
  if (!m) {
    stats.strippedRemoteImages++;
    return null;
  }
  const declared = 'image/' + (m[1].toLowerCase() === 'jpg' ? 'jpeg' : m[1].toLowerCase());
  const b64 = m[2].replace(/\s+/g, '');
  if (!b64) {
    stats.strippedRemoteImages++;
    return null;
  }
  const estBytes = Math.floor(b64.length * 3 / 4);
  if (estBytes > MAX_IMAGE_BYTES + 16) {
    if (strict) throw new Error(`合同内嵌图片单张超过 ${Math.round(MAX_IMAGE_BYTES / 1024)}KB 上限`);
    stats.strippedLargeImages++;
    return null;
  }
  if (stats.images >= MAX_IMAGES) {
    if (strict) throw new Error(`合同内嵌图片数量超过 ${MAX_IMAGES} 张上限`);
    stats.strippedLargeImages++;
    return null;
  }
  const buf = Buffer.from(b64, 'base64');
  const actual = sniffImageMime(buf);
  if (!actual || actual !== declared) {
    stats.strippedRemoteImages++;
    return null;
  }
  if (buf.length > MAX_IMAGE_BYTES) {
    if (strict) throw new Error(`合同内嵌图片单张超过 ${Math.round(MAX_IMAGE_BYTES / 1024)}KB 上限`);
    stats.strippedLargeImages++;
    return null;
  }
  if (stats.imageBytes + buf.length > MAX_TOTAL_IMAGE_BYTES) {
    if (strict) throw new Error(`合同内嵌图片总大小超过 ${Math.round(MAX_TOTAL_IMAGE_BYTES / 1024)}KB 上限`);
    stats.strippedLargeImages++;
    return null;
  }
  stats.images++;
  stats.imageBytes += buf.length;
  return `data:${actual};base64,${buf.toString('base64')}`;
}

function parseAttributes(attrText) {
  const attrs = [];
  let i = 0;
  const n = attrText.length;
  while (i < n) {
    while (i < n && /[\s/]/.test(attrText[i])) i++;
    if (i >= n) break;
    const nameStart = i;
    while (i < n && !/[\s=/>]/.test(attrText[i])) i++;
    const name = attrText.slice(nameStart, i).toLowerCase();
    while (i < n && /\s/.test(attrText[i])) i++;
    let value = '';
    if (i < n && attrText[i] === '=') {
      i++;
      while (i < n && /\s/.test(attrText[i])) i++;
      if (i < n && (attrText[i] === '"' || attrText[i] === "'")) {
        const q = attrText[i++];
        const valStart = i;
        while (i < n && attrText[i] !== q) i++;
        value = attrText.slice(valStart, i);
        if (i < n && attrText[i] === q) i++;
      } else {
        const valStart = i;
        while (i < n && !/[\s>]/.test(attrText[i])) i++;
        value = attrText.slice(valStart, i);
      }
    }
    if (name) attrs.push([name, value]);
  }
  return attrs;
}

function preCleanWordHtml(raw, stats) {
  let s = String(raw || '').replace(/^\uFEFF/, '').replace(/\u0000/g, '');
  // XML processing instructions
  s = s.replace(/<\?[\s\S]*?\?>/g, () => { stats.strippedComplex++; return ''; });
  // MSO conditional comments
  s = s.replace(/<!--\[if\s+([^\]]+)\]>([\s\S]*?)<!\[endif\]-->/gi, (_, cond, inner) => {
    const lowCond = String(cond || '').toLowerCase();
    const lowInner = String(inner || '').toLowerCase();
    if (lowCond.includes('!supportlists') && !/<(script|iframe|xml|v:|w:)/i.test(inner)) {
      return '';
    }
    if (lowInner.includes('<xml') || lowInner.includes('<v:') || lowInner.includes('<w:') || lowCond.includes('gte mso') || lowCond.includes('mso')) {
      stats.strippedComplex++;
      return '';
    }
    return inner;
  });
  // Standard HTML comments (repeat until clean to prevent nested comment tricks)
  let prev;
  do {
    prev = s;
    s = s.replace(/<!--[\s\S]*?-->/g, '');
  } while (s !== prev);
  s = s.replace(/<!\[endif\]-->/gi, '');
  s = s.replace(/<!\[if[^\]]*\]>/gi, '');
  return s;
}

function buildWarnings(stats) {
  const warnings = [];
  if (stats.strippedScripts > 0) warnings.push('已自动移除不安全脚本、事件或嵌入内容');
  if (stats.strippedUnsafeCss > 0) warnings.push('已自动移除不安全样式属性（如外部链接或表达式）');
  if (stats.strippedRemoteImages > 0) warnings.push(`已移除 ${stats.strippedRemoteImages} 张外部或本地路径图片，请改为粘贴图片或点“插入本地图片”上传`);
  if (stats.strippedLargeImages > 0) warnings.push(`已跳过 ${stats.strippedLargeImages} 张超限图片（单张不超过 300KB，总计不超过 10 张）`);
  if (stats.strippedComplex > 0) warnings.push('已简化复杂 Word/WPS 格式（如浮动定位、图形/艺术字或兼容注释），请核对排版');
  if (stats.strippedTables > 0) warnings.push('部分超出限制的表格或单元格已被截断，请拆分文档');
  if (stats.truncatedDepth > 0) warnings.push('部分过深的嵌套标签已自动拍平');
  return warnings;
}

function sanitizeContractHtml(rawHtml, opts = {}) {
  const strict = opts.strict === true;
  const raw = String(rawHtml || '');
  const rawBytes = Buffer.byteLength(raw, 'utf8');
  if (rawBytes > MAX_RAW_HTML_BYTES) {
    if (strict) throw new Error('粘贴的合同内容过大（超过 4MB），请精简内容或减少图片');
    return {
      html: '',
      text: '',
      warnings: ['粘贴的合同内容过大（超过 4MB），请精简内容或减少图片'],
      stats: { images: 0, imageBytes: 0, tables: 0, cells: 0 },
    };
  }

  const stats = {
    images: 0,
    imageBytes: 0,
    tables: 0,
    cells: 0,
    strippedScripts: 0,
    strippedUnsafeCss: 0,
    strippedRemoteImages: 0,
    strippedLargeImages: 0,
    strippedComplex: 0,
    strippedTables: 0,
    truncatedDepth: 0,
  };

  const s = preCleanWordHtml(raw, stats);
  const out = [];
  const stack = []; // { tag, kind: 'keep'|'table'|'tr', rowCount, colCount, dropped }
  let dropStack = []; // tag names currently dropping content
  let activeTableRows = [];
  let activeRowCols = [];
  let i = 0;
  const n = s.length;

  const isDropping = () => dropStack.length > 0;
  const keepDepth = () => stack.filter(x => x.emitted).length;

  const pushText = txt => {
    if (isDropping() || !txt) return;
    if (activeTableRows.length && !activeRowCols.length) {
      // Ignore stray whitespace outside table cells
      if (!txt.trim()) return;
    }
    const decoded = decodeEntities(txt);
    out.push(escHtml(decoded));
  };

  const closeTop = () => {
    const top = stack.pop();
    if (!top) return;
    if (top.tag === 'table' && top.emitted) activeTableRows.pop();
    if (top.tag === 'tr' && top.emitted) activeRowCols.pop();
    if (top.emitted) out.push(`</${top.tag}>`);
  };

  while (i < n) {
    const lt = s.indexOf('<', i);
    if (lt < 0) {
      pushText(s.slice(i));
      break;
    }
    if (lt > i) pushText(s.slice(i, lt));

    // Handle malformed trailing '<'
    if (lt + 1 >= n) break;

    const nextCh = s[lt + 1];
    // Declaration like <!DOCTYPE ...>
    if (nextCh === '!') {
      const gt = s.indexOf('>', lt + 2);
      if (gt < 0) break;
      i = gt + 1;
      continue;
    }

    // Closing tag </...>
    if (nextCh === '/') {
      const gt = s.indexOf('>', lt + 2);
      if (gt < 0) break;
      const rawName = s.slice(lt + 2, gt).trim().split(/[\s/]/)[0].toLowerCase();
      i = gt + 1;
      if (!rawName) continue;
      if (isDropping()) {
        const idx = dropStack.lastIndexOf(rawName);
        if (idx >= 0) dropStack.length = idx;
        continue;
      }
      if (rawName === 'font') {
        const idx = stack.map(x => x.alias).lastIndexOf('font');
        if (idx >= 0) {
          while (stack.length > idx) closeTop();
        }
        continue;
      }
      if (!ALLOWED_TAGS.has(rawName) || VOID_TAGS.has(rawName)) continue;
      // Pop matching tag from stack
      let found = -1;
      for (let k = stack.length - 1; k >= 0; k--) {
        if (stack[k].tag === rawName) { found = k; break; }
      }
      if (found >= 0) {
        while (stack.length > found) closeTop();
      }
      continue;
    }

    // Start tag <tag ...>
    if (!/[a-zA-Z]/.test(nextCh)) {
      pushText('<');
      i = lt + 1;
      continue;
    }

    // Find matching '>' respecting quoted attribute values
    let j = lt + 1;
    let inQuote = '';
    while (j < n) {
      const ch = s[j];
      if (inQuote) {
        if (ch === inQuote) inQuote = '';
      } else if (ch === '"' || ch === "'") {
        inQuote = ch;
      } else if (ch === '>') {
        break;
      }
      j++;
    }
    if (j >= n) break;

    const tagContent = s.slice(lt + 1, j);
    const selfClosing = /\/\s*$/.test(tagContent);
    const trimmed = selfClosing ? tagContent.replace(/\/\s*$/, '') : tagContent;
    const mName = /^([a-zA-Z][a-zA-Z0-9:_-]*)/.exec(trimmed);
    i = j + 1;
    if (!mName) continue;

    const tag = mName[1].toLowerCase();
    const attrStr = trimmed.slice(mName[1].length);

    if (isDropping()) {
      if (!VOID_TAGS.has(tag) && !DROP_VOID_TAGS.has(tag) && !selfClosing && (DROP_CONTENT_TAGS.has(tag) || tag === dropStack[dropStack.length - 1])) {
        dropStack.push(tag);
      }
      continue;
    }

    // Drop dangerous / non-body containers + inner content
    if (DROP_CONTENT_TAGS.has(tag)) {
      if (UNSAFE_DETECT_TAGS.has(tag)) stats.strippedScripts++;
      else if (tag === 'xml') stats.strippedComplex++;
      if (!selfClosing && !VOID_TAGS.has(tag) && !DROP_VOID_TAGS.has(tag)) dropStack.push(tag);
      continue;
    }

    // Office namespace handling
    if (tag.includes(':')) {
      if (tag === 'o:p' || tag.startsWith('st1:')) {
        continue; // unwrap keeping text/children
      }
      stats.strippedComplex++;
      if (!selfClosing) dropStack.push(tag);
      continue;
    }

    if (UNWRAP_TAGS.has(tag)) {
      const attrs = parseAttributes(attrStr);
      for (const [ak, av] of attrs) {
        if (ak.startsWith('on')) stats.strippedScripts++;
        else if (tag === 'a' && ak === 'href' && /^\s*(javascript|vbscript|data):/i.test(decodeEntities(av))) {
          stats.strippedScripts++;
        }
      }
      continue;
    }

    // Convert legacy <font size color> to safe <span style="...">
    if (tag === 'font') {
      const attrs = parseAttributes(attrStr);
      const styleParts = [];
      for (const [ak, av] of attrs) {
        if (ak.startsWith('on')) { stats.strippedScripts++; continue; }
        const dv = decodeEntities(av).trim();
        if (ak === 'size' && FONT_SIZE_MAP[dv]) styleParts.push(`font-size:${FONT_SIZE_MAP[dv]}`);
        if (ak === 'color' && isSafeColor(dv)) styleParts.push(`color:${dv.toLowerCase()}`);
        if (ak === 'style') {
          const cs = sanitizeStyle(dv, stats);
          if (cs) styleParts.push(cs);
        }
      }
      if (styleParts.length && keepDepth() < MAX_DEPTH) {
        out.push(`<span style="${escAttr(styleParts.join(';'))}">`);
        stack.push({ tag: 'span', alias: 'font', emitted: true });
      }
      continue;
    }

    if (!ALLOWED_TAGS.has(tag)) continue;

    // Enforce table / row / col / cell limits
    if (tag === 'table') {
      if (stats.tables >= MAX_TABLES) {
        if (strict) throw new Error(`合同表格数量超过 ${MAX_TABLES} 个上限`);
        stats.strippedTables++;
        if (!selfClosing) dropStack.push(tag);
        continue;
      }
      stats.tables++;
      activeTableRows.push(0);
    } else if (tag === 'tr') {
      if (!activeTableRows.length) continue;
      const rowIdx = activeTableRows.length - 1;
      if (activeTableRows[rowIdx] >= MAX_TABLE_ROWS) {
        if (strict) throw new Error(`单个表格行数超过 ${MAX_TABLE_ROWS} 行上限`);
        stats.strippedTables++;
        if (!selfClosing) dropStack.push(tag);
        continue;
      }
      activeTableRows[rowIdx]++;
      activeRowCols.push(0);
    } else if (TABLE_CELL_TAGS.has(tag)) {
      if (!activeRowCols.length) continue;
      const colIdx = activeRowCols.length - 1;
      if (activeRowCols[colIdx] >= MAX_TABLE_COLS || stats.cells >= MAX_TABLE_CELLS) {
        if (strict) {
          throw new Error(stats.cells >= MAX_TABLE_CELLS
            ? `合同表格单元格总数超过 ${MAX_TABLE_CELLS} 个上限`
            : `单行表格列数超过 ${MAX_TABLE_COLS} 列上限`);
        }
        stats.strippedTables++;
        if (!selfClosing) dropStack.push(tag);
        continue;
      }
      activeRowCols[colIdx]++;
      stats.cells++;
    }

    // Parse & sanitize allowed attributes
    const attrs = parseAttributes(attrStr);
    const outAttrs = [];
    let skipTag = false;
    let imgSrc = null;

    for (const [ak, av] of attrs) {
      if (ak.startsWith('on')) { stats.strippedScripts++; continue; }
      const dv = decodeEntities(av).trim();
      if (ak === 'style') {
        const cleanStyle = sanitizeStyle(dv, stats);
        if (cleanStyle) outAttrs.push(`style="${escAttr(cleanStyle)}"`);
      } else if (ak === 'align' && ALIGN_TAGS.has(tag)) {
        const low = dv.toLowerCase();
        if (ALLOWED_ALIGN.has(low)) outAttrs.push(`align="${low}"`);
      } else if (ak === 'valign' && TABLE_CELL_TAGS.has(tag)) {
        const low = dv.toLowerCase();
        if (ALLOWED_VALIGN.has(low)) outAttrs.push(`valign="${low}"`);
      } else if ((ak === 'colspan' || ak === 'rowspan') && TABLE_CELL_TAGS.has(tag)) {
        const v = safeInt(dv, 1, 50);
        if (v !== null && v > 1) outAttrs.push(`${ak}="${v}"`);
      } else if (ak === 'span' && tag === 'col') {
        const v = safeInt(dv, 1, 50);
        if (v !== null && v > 1) outAttrs.push(`span="${v}"`);
      } else if (ak === 'border' && tag === 'table') {
        if (dv === '0' || dv === '1') outAttrs.push(`border="${dv}"`);
      } else if (tag === 'table' && ak === 'class' && dv === 'ct-items-tbl') {
        outAttrs.push('class="ct-items-tbl"');
      } else if (tag === 'tr' && ak === 'data-ct-repeat' && dv === 'items') {
        outAttrs.push('data-ct-repeat="items"');
      } else if (tag === 'table' && ak === 'data-ct-table' && dv === 'items') {
        outAttrs.push('data-ct-table="items"');
      } else if (tag === 'img' && ak === 'src') {
        if (/^\s*(javascript|vbscript):/i.test(dv)) stats.strippedScripts++;
        imgSrc = validateDataImage(dv, stats, strict);
      } else if (tag === 'img' && ak === 'alt') {
        if (dv) outAttrs.push(`alt="${escAttr(dv.slice(0, 120))}"`);
      } else if (tag === 'img' && (ak === 'width' || ak === 'height')) {
        if (/^\d{1,4}$/.test(dv)) {
          const px = safeInt(dv, 1, 1600);
          if (px !== null) outAttrs.push(`${ak}="${px}"`);
        } else if (/^\d{1,3}%$/.test(dv)) {
          const pct = safeInt(dv, 1, 100);
          if (pct !== null) outAttrs.push(`${ak}="${pct}%"`);
        }
      }
    }

    if (tag === 'img') {
      if (!imgSrc) {
        skipTag = true;
      } else {
        outAttrs.unshift(`src="${escAttr(imgSrc)}"`);
      }
    }

    if (skipTag) continue;

    // Enforce nesting depth for container tags
    if (!VOID_TAGS.has(tag) && keepDepth() >= MAX_DEPTH) {
      stats.truncatedDepth++;
      stack.push({ tag, emitted: false });
      continue;
    }

    const attrOut = outAttrs.length ? ' ' + outAttrs.join(' ') : '';
    if (VOID_TAGS.has(tag)) {
      out.push(`<${tag}${attrOut}>`);
    } else {
      out.push(`<${tag}${attrOut}>`);
      stack.push({ tag, emitted: true });
    }
  }

  while (stack.length) closeTop();

  const html = out.join('');
  const htmlBytes = Buffer.byteLength(html, 'utf8');
  if (htmlBytes > MAX_HTML_BYTES) {
    if (strict) throw new Error('合同富文本内容超过 1.5MB 上限，请减少图片或精简内容');
    throw new Error('合同富文本内容超过 1.5MB 上限');
  }

  const text = extractPlainTextFromHtml(html);
  return { html, text, warnings: buildWarnings(stats), stats };
}

function extractPlainTextRaw(html) {
  let s = String(html || '');
  if (!s) return '';
  s = s.replace(/<br\s*\/?>/gi, '\n');
  s = s.replace(/<hr\s*\/?>/gi, '\n---\n');
  s = s.replace(/<\/(p|div|h[1-6]|li|blockquote|caption)>/gi, '\n');
  s = s.replace(/<(li)[^>]*>/gi, '• ');
  s = s.replace(/<\/(td|th)>/gi, ' | ');
  s = s.replace(/<\/tr>/gi, '\n');
  s = s.replace(/<[^>]+>/g, '');
  s = decodeEntities(s);
  s = s.replace(/[ \t]+\|/g, ' |').replace(/\|\s*\n/g, '\n');
  s = s.replace(/\r\n?/g, '\n').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n');
  return s.trim();
}

function extractPlainTextFromHtml(html) {
  return extractPlainTextRaw(html).slice(0, MAX_PLAIN_TEXT_CHARS);
}

const INLINE_VAR_TAGS = new Set(['span', 'strong', 'b', 'em', 'i', 'u', 's', 'del', 'sub', 'sup', 'font']);
const BLOCK_SPLIT_RE = /(<\/?(?:p|div|h[1-6]|li|blockquote|caption|td|th|tr|table|thead|tbody|tfoot|ul|ol|br|hr)(?:\s[^>]*)?\/?>)/gi;
const TAG_TOKEN_RE = /(<\/?([a-zA-Z][a-zA-Z0-9]*)(?:\s[^>]*)?\/?>)/g;

/**
 * Reassemble Word/WPS inline-run split template variables like:
 *   <strong>{{comp</strong><span>any}}</span>  -> <strong>{{company}}</strong>
 *   <span>{{</span><b>party</b><span>}}</span>   -> <b>{{party}}</b>
 * Never crosses block boundaries (<p>, <div>, <td>, <br>, etc.).
 */
function normalizeSplitTemplateVars(html) {
  const s = String(html || '');
  if (!s || !s.includes('{')) return s;
  const segments = s.split(BLOCK_SPLIT_RE);
  for (let si = 0; si < segments.length; si++) {
    if (si % 2 === 1) continue; // block tag delimiter
    const seg = segments[si];
    if (!seg || !seg.includes('{')) continue;
    // Fast skip if no tags inside this segment
    if (!seg.includes('<')) continue;
    // Tokenize into text nodes and inline tags
    const parts = [];
    let last = 0, m;
    TAG_TOKEN_RE.lastIndex = 0;
    while ((m = TAG_TOKEN_RE.exec(seg))) {
      if (m.index > last) parts.push({ kind: 'text', val: seg.slice(last, m.index) });
      const tagName = m[2].toLowerCase();
      parts.push({ kind: INLINE_VAR_TAGS.has(tagName) ? 'inline' : 'other', val: m[0], tag: tagName });
      last = m.index + m[0].length;
    }
    if (last < seg.length) parts.push({ kind: 'text', val: seg.slice(last) });
    // Build text char map over consecutive inline+text runs (stop at 'other' tags)
    const run = [];
    const chars = [];
    const flushRun = () => {
      if (!chars.length) return;
      const joined = chars.map(c => c.ch).join('');
      const varRe = /\{\{([A-Za-z0-9_\u4e00-\u9fa5]+)\}\}/g;
      let vm;
      while ((vm = varRe.exec(joined))) {
        const startC = vm.index, endC = vm.index + vm[0].length - 1;
        const firstPart = chars[startC].partIdx;
        const lastPart = chars[endC].partIdx;
        if (firstPart === lastPart) continue; // already contiguous
        // Check if this span contains only inline tags between start and end
        let allInline = true;
        for (let k = firstPart + 1; k < lastPart; k++) {
          if (parts[k].kind === 'other') { allInline = false; break; }
        }
        if (!allInline) continue;
        // Put the whole {{var}} at the opening char's position (or the inner text if wrapped in a single bold tag)
        const tokenText = vm[0];
        // Prefer placing inside the longest text-bearing slice if braces were purely in sibling spans
        let bestIdx = chars[startC].partIdx;
        let maxLen = 0;
        const innerCounts = new Map();
        for (let ci = startC + 2; ci <= endC - 2; ci++) {
          const pi = chars[ci].partIdx;
          innerCounts.set(pi, (innerCounts.get(pi) || 0) + 1);
        }
        if (innerCounts.size === 1) {
          bestIdx = [...innerCounts.keys()][0];
        } else {
          for (const [pi, cnt] of innerCounts.entries()) {
            if (cnt > maxLen) { maxLen = cnt; bestIdx = pi; }
          }
        }
        // Clear matched chars from their original positions, emit tokenText once at bestIdx
        let placed = false;
        for (let ci = startC; ci <= endC; ci++) {
          const cObj = chars[ci];
          const arr = cObj.arr;
          if (!placed && cObj.partIdx === bestIdx) {
            arr[cObj.offset] = tokenText;
            placed = true;
          } else {
            arr[cObj.offset] = '';
          }
        }
      }
      for (const r of run) parts[r.partIdx].val = r.arr.join('');
      run.length = 0;
      chars.length = 0;
    };
    for (let pi = 0; pi < parts.length; pi++) {
      const p = parts[pi];
      if (p.kind === 'text') {
        const arr = [...p.val];
        run.push({ partIdx: pi, arr });
        for (let oi = 0; oi < arr.length; oi++) chars.push({ ch: arr[oi], partIdx: pi, arr, offset: oi });
      } else if (p.kind === 'other') {
        flushRun();
      }
    }
    flushRun();
    // Clean out empty formatting tag pairs introduced by collapsing split vars (e.g. <span></span>)
    let out = parts.map(p => p.val).join('');
    let prev;
    do {
      prev = out;
      out = out.replace(/<(span|strong|b|em|i|u|s|del|sub|sup|font)(?:\s[^>]*)?>\s*<\/\1>/gi, '');
    } while (out !== prev);
    segments[si] = out;
  }
  return segments.join('');
}

const UNWRAP_FOR_TABLE_TAGS = new Set(['p', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'strong', 'b', 'em', 'i', 'u', 's', 'del', 'sub', 'sup', 'span', 'font']);

/**
 * Replace a block-level placeholder (e.g. {{itemsTable}}) with blockHtml without ever
 * nesting <table> inside <p>, <h1-h6>, or inline tags (<strong>, <span>, etc.).
 */
function insertBlockPlaceholder(html, placeholder, blockHtml) {
  const s = String(html || '');
  if (!s.includes(placeholder)) return s;
  const openStack = []; // { tag, openTag }
  const out = [];
  const tokenRe = /(<\/?([a-zA-Z][a-zA-Z0-9]*)(?:\s[^>]*)?\/?>)/g;
  const splitParts = s.split(placeholder);

  const scanInto = fragment => {
    let last = 0, m;
    tokenRe.lastIndex = 0;
    while ((m = tokenRe.exec(fragment))) {
      const full = m[0], tag = m[2].toLowerCase();
      const isClose = full.startsWith('</');
      const isSelf = full.endsWith('/>') || VOID_TAGS.has(tag);
      if (isClose) {
        for (let i = openStack.length - 1; i >= 0; i--) {
          if (openStack[i].tag === tag) { openStack.splice(i, 1); break; }
        }
      } else if (!isSelf) {
        openStack.push({ tag, openTag: full });
      }
      last = m.index + full.length;
    }
  };

  for (let i = 0; i < splitParts.length; i++) {
    const chunk = splitParts[i];
    out.push(chunk);
    scanInto(chunk);
    if (i === splitParts.length - 1) break;
    // Determine if we are currently inside any paragraph/heading/inline tag that cannot validly contain <table>
    let cutIdx = -1;
    for (let j = openStack.length - 1; j >= 0; j--) {
      const t = openStack[j].tag;
      if (t === 'td' || t === 'th' || t === 'li' || t === 'blockquote' || t === 'div') break;
      if (UNWRAP_FOR_TABLE_TAGS.has(t)) cutIdx = j;
    }
    if (cutIdx < 0) {
      out.push(blockHtml);
    } else {
      const toClose = openStack.slice(cutIdx);
      for (let j = toClose.length - 1; j >= 0; j--) out.push(`</${toClose[j].tag}>`);
      out.push(blockHtml);
      // Only reopen if the next chunk starts with non-empty visible content before its matching closing tag
      const nextChunk = splitParts[i + 1] || '';
      const hasTrailingBeforeClose = (() => {
        const tmp = nextChunk.replace(/^\s+/, '');
        if (!tmp) return false;
        const mClose = new RegExp(`^</(${toClose.map(x => x.tag).join('|')})>`, 'i').exec(tmp);
        return !mClose;
      })();
      if (hasTrailingBeforeClose) {
        for (let j = 0; j < toClose.length; j++) out.push(toClose[j].openTag);
      } else {
        // Consume the immediately following redundant closing tags from nextChunk
        let trimmedNext = nextChunk;
        for (let j = toClose.length - 1; j >= 0; j--) {
          const re = new RegExp(`^\\s*</${toClose[j].tag}>`, 'i');
          if (re.test(trimmedNext)) trimmedNext = trimmedNext.replace(re, '');
        }
        splitParts[i + 1] = trimmedNext;
        openStack.splice(cutIdx);
      }
    }
  }
  let res = out.join('');
  // Remove empty <p></p> or <strong></strong> shells left right before/after a table
  let prev;
  do {
    prev = res;
    res = res.replace(/<(p|h[1-6]|strong|b|em|i|u|s|del|sub|sup|span|font)(?:\s[^>]*)?>\s*<\/\1>/gi, '');
  } while (res !== prev);
  return res;
}

const CONTRACT_ITEM_FIELDS = [
  { key: 'idx', defaultLabel: '序号', defaultVisible: true, defaultWidth: 6, align: 'center' },
  { key: 'name', defaultLabel: '商品名称', defaultVisible: true, defaultWidth: 24, align: 'left' },
  { key: 'spec', defaultLabel: '规格', defaultVisible: true, defaultWidth: 14, align: 'left' },
  { key: 'qty', defaultLabel: '数量', defaultVisible: true, defaultWidth: 10, align: 'right' },
  { key: 'unit', defaultLabel: '单位', defaultVisible: true, defaultWidth: 8, align: 'center' },
  { key: 'price', defaultLabel: '单价', defaultVisible: true, defaultWidth: 14, align: 'right', currencySuffix: true },
  { key: 'amount', defaultLabel: '小计', defaultVisible: true, defaultWidth: 16, align: 'right', currencySuffix: true },
  { key: 'sku', defaultLabel: '商品编码', defaultVisible: false, defaultWidth: 12, align: 'left' },
  { key: 'category', defaultLabel: '分类', defaultVisible: false, defaultWidth: 12, align: 'left' },
  { key: 'brand', defaultLabel: '品牌', defaultVisible: false, defaultWidth: 10, align: 'left' },
  { key: 'color', defaultLabel: '颜色', defaultVisible: false, defaultWidth: 8, align: 'left' },
  { key: 'barcode', defaultLabel: '条码', defaultVisible: false, defaultWidth: 14, align: 'left' },
  { key: 'note', defaultLabel: '备注', defaultVisible: false, defaultWidth: 14, align: 'left' },
  { key: 'grossPrice', defaultLabel: '含税单价', defaultVisible: false, defaultWidth: 14, align: 'right', currencySuffix: true },
  { key: 'grossCents', defaultLabel: '含税总价', defaultVisible: false, defaultWidth: 14, align: 'right', currencySuffix: true },
  { key: 'netCents', defaultLabel: '未税金额', defaultVisible: false, defaultWidth: 14, align: 'right', currencySuffix: true },
  { key: 'taxCents', defaultLabel: '税额', defaultVisible: false, defaultWidth: 14, align: 'right', currencySuffix: true },
  { key: 'docNo', defaultLabel: '来源单号', defaultVisible: false, defaultWidth: 14, align: 'left' },
];
const CONTRACT_ITEM_FIELD_MAP = new Map(CONTRACT_ITEM_FIELDS.map(f => [f.key, f]));

function getDefaultContractItemsTableConfig() {
  return {
    columns: CONTRACT_ITEM_FIELDS.map(f => ({
      key: f.key,
      visible: f.defaultVisible,
      label: f.defaultLabel,
      width: 0,
    })),
  };
}

function cleanContractColLabel(raw, fallback) {
  const s = String(raw ?? '').replace(/[\r\n\t|]+/g, ' ').replace(/[\x00-\x1f\x7f]/g, '').trim().slice(0, 30);
  return s || fallback;
}

function cleanContractColWidth(raw) {
  if (raw === '' || raw == null) return 0;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.max(3, Math.min(80, Math.round(n * 10) / 10));
}

function sanitizeContractItemsTableConfig(raw, { strict = false } = {}) {
  if (raw == null) return undefined;
  const list = Array.isArray(raw) ? raw : (raw && typeof raw === 'object' && Array.isArray(raw.columns) ? raw.columns : null);
  if (!list) {
    if (strict) throw new Error('明细表格列配置格式不正确');
    return undefined;
  }
  const seen = new Set();
  const cols = [];
  for (const entry of list) {
    if (!entry || typeof entry !== 'object') continue;
    const key = String(entry.key || '').trim();
    const def = CONTRACT_ITEM_FIELD_MAP.get(key);
    if (!def || seen.has(key)) continue;
    seen.add(key);
    cols.push({
      key,
      visible: entry.visible !== undefined ? !!entry.visible : def.defaultVisible,
      label: cleanContractColLabel(entry.label, def.defaultLabel),
      width: cleanContractColWidth(entry.width),
      ...(['left','center','right'].includes(entry.align) ? { align: entry.align } : {}), ...(['left','center','right'].includes(entry.headerAlign) ? { headerAlign: entry.headerAlign } : {}),
    });
  }
  for (const def of CONTRACT_ITEM_FIELDS) {
    if (!seen.has(def.key)) {
      cols.push({
        key: def.key,
        visible: false,
        label: def.defaultLabel,
        width: 0,
      });
    }
  }
  if (!cols.some(c => c.visible)) {
    if (strict) throw new Error('明细表格至少需要保留 1 列显示');
    return getDefaultContractItemsTableConfig();
  }
  return { columns: cols };
}

function resolveContractTableColumns(itemsTableConfig, { showDocNo = false, label = '元', legacyPlainDocNo = false } = {}) {
  const safeCfg = itemsTableConfig ? sanitizeContractItemsTableConfig(itemsTableConfig, { strict: false }) : null;
  if (safeCfg) {
    return safeCfg.columns.filter(c => c.visible).map(c => {
      const def = CONTRACT_ITEM_FIELD_MAP.get(c.key);
      const header = def.currencySuffix && c.label === def.defaultLabel ? `${c.label}(${label})` : c.label;
      return {
        key: c.key,
        header,
        align: c.align || def.align || 'left', headerAlign: c.headerAlign || def.align || 'left', width: c.width || 0,
        legacy: false,
      };
    });
  }
  const keys = legacyPlainDocNo
    ? ['idx', 'docNo', 'name', 'qty', 'unit', 'price', 'amount']
    : (showDocNo
      ? ['idx', 'docNo', 'name', 'spec', 'qty', 'unit', 'price', 'amount']
      : ['idx', 'name', 'spec', 'qty', 'unit', 'price', 'amount']);
  return keys.map(k => {
    const def = CONTRACT_ITEM_FIELD_MAP.get(k);
    const header = def.currencySuffix ? `${def.defaultLabel}(${label})` : def.defaultLabel;
    return {
      key: k,
      header,
      align: def.align || 'left',
      width: 0,
      legacy: true,
    };
  });
}

function formatContractItemCellValue(it, colKey, rowIdx, { legacy = false } = {}) {
  const empty = legacy ? '-' : '—';
  const safeStr = v => {
    const s = String(v ?? '').trim();
    return s || empty;
  };
  const toFixed2 = v => {
    const c = CONTRACT_VARS.toCanonicalCents(v);
    return c == null ? '0.00' : (c / 100).toFixed(2);
  };
  switch (colKey) {
    case 'grossPrice': case 'grossCents': case 'netCents': case 'taxCents': return CONTRACT_VARS.itemTaxValue(it, colKey);
    case 'idx': return String(rowIdx + 1);
    case 'name': return String(it?.name || '');
    case 'spec': return safeStr(it?.spec);
    case 'qty': return String(it?.qty ?? '');
    case 'unit': return String(it?.unit || '');
    case 'price': return toFixed2(it?.price || 0);
    case 'amount': {
      const qty = Number(it?.qty || 0);
      const price = Number(it?.price || 0);
      const sub = it?.amount != null ? Number(it.amount) : (qty * price - Number(it?.lineDiscount || 0));
      return toFixed2(sub);
    }
    case 'sku': return safeStr(it?.sku);
    case 'category': return safeStr(it?.category);
    case 'brand': return safeStr(it?.brand);
    case 'color': return safeStr(it?.color);
    case 'barcode': return safeStr(it?.barcode);
    case 'note': return safeStr(it?.note || it?.remark);
    case 'docNo': return safeStr(it?.docNo);
    default: return empty;
  }
}

function buildContractColgroupAndWidths(cols) {
  const hasWidth = cols.some(c => c.width > 0);
  if (!hasWidth) return { colgroup: '', tableStyle: 'width:100%;border-collapse:collapse;margin:8px 0;font-size:12px' };
  const autoCount = cols.filter(c => !(c.width > 0)).length;
  const fixedSum = cols.reduce((s, c) => s + (c.width > 0 ? c.width : 0), 0);
  const rawWidths = cols.map(c => {
    if (c.width > 0) return c.width;
    return autoCount > 0 ? Math.max(4, (100 - fixedSum) / autoCount) : 0;
  });
  const total = rawWidths.reduce((s, w) => s + w, 0) || 100;
  const norm = rawWidths.map(w => Math.round((w / total) * 1000) / 10);
  const colgroup = `<colgroup>${norm.map(w => `<col style="width:${w}%">`).join('')}</colgroup>`;
  return {
    colgroup,
    normWidths: norm,
    tableStyle: 'width:100%;table-layout:fixed;border-collapse:collapse;margin:8px 0;font-size:12px',
  };
}

function renderContractItemsTableHtml(items, opts = {}) {
  const label = opts.label || '元';
  const showDocNo = !!opts.showDocNo;
  const itemsTableConfig = opts.itemsTableConfig || null;
  const cols = resolveContractTableColumns(itemsTableConfig, { showDocNo, label });
  const rows = Array.isArray(items) ? items : [];
  const { colgroup, normWidths, tableStyle } = buildContractColgroupAndWidths(cols);
  const thead = `<thead><tr>${cols.map((c, ci) => {
    const wStyle = normWidths ? `width:${normWidths[ci]}%;` : '';
    return `<th style="${wStyle}border:1px solid #333;padding:5px 7px;background-color:#f3f4f6;text-align:${c.headerAlign || c.align};font-weight:bold;word-break:break-word">${escHtml(c.header)}</th>`;
  }).join('')}</tr></thead>`;
  // Paginate large orders into sequential valid tables (<= 100 data rows per table, always <= MAX_TABLE_ROWS)
  const chunkSize = Math.min(100, MAX_TABLE_ROWS - 1);
  if (!rows.length) {
    return `<table class="ct-items-tbl" data-ct-table="items" style="${tableStyle}">${colgroup}${thead}<tbody></tbody></table>`;
  }
  const tables = [];
  for (let start = 0; start < rows.length; start += chunkSize) {
    const end = Math.min(rows.length, start + chunkSize);
    const sliceRows = rows.slice(start, end);
    const caption = rows.length > chunkSize
      ? `<caption style="text-align:left;font-weight:bold;padding:4px 0">商品明细（第 ${start + 1}–${end} 项，共 ${rows.length} 项）</caption>`
      : '';
    const tbody = `<tbody>${sliceRows.map((it, localIdx) => {
      const idx = start + localIdx;
      return `<tr>${cols.map(c => {
        const v = formatContractItemCellValue(it, c.key, idx, { legacy: c.legacy });
        return `<td style="border:1px solid #333;padding:5px 7px;text-align:${c.align};word-break:break-word">${escHtml(v)}</td>`;
      }).join('')}</tr>`;
    }).join('')}</tbody>`;
    tables.push(`<table class="ct-items-tbl" data-ct-table="items" style="${tableStyle}">${caption}${colgroup}${thead}${tbody}</table>`);
  }
  return tables.join('');
}

function escapeMarkdownPipeCell(v) {
  return String(v ?? '').replace(/\r?\n+/g, ' ').replace(/\|/g, '／');
}

function renderContractItemsTableMarkdown(items, opts = {}) {
  const label = opts.label || '元';
  const showDocNo = !!opts.showDocNo;
  const legacyPlainDocNo = !!opts.legacyPlainDocNo;
  const itemsTableConfig = opts.itemsTableConfig || null;
  const cols = resolveContractTableColumns(itemsTableConfig, { showDocNo, label, legacyPlainDocNo });
  const rows = Array.isArray(items) ? items : [];
  const headLine = `| ${cols.map(c => escapeMarkdownPipeCell(c.header)).join(' | ')} |`;
  const sepLine = `| ${cols.map(() => '---').join(' | ')} |`;
  const bodyLines = rows.map((it, idx) => `| ${cols.map(c => escapeMarkdownPipeCell(formatContractItemCellValue(it, c.key, idx, { legacy: c.legacy }))).join(' | ')} |`);
  return [headLine, sepLine, ...bodyLines].join('\n');
}

function sanitizeContractItemsTableIndices(raw) {
  if (!Array.isArray(raw)) return undefined;
  const set = new Set();
  for (const v of raw) {
    const n = Number(v);
    if (Number.isInteger(n) && n >= 0 && n <= 500) set.add(n);
  }
  return [...set].sort((a, b) => a - b).slice(0, 50);
}

function findPlainMarkdownTableStartLines(text) {
  const lines = String(text || '').split('\n');
  const isPipeRow = s => /^\|.+\|$/.test(s.trim());
  const isSepRow = s => /^\|\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|$/.test(s.trim());
  const splitCells = s => s.trim().slice(1, -1).split('|').map(c => c.trim());
  const tableLines = [];
  for (let i = 0; i < lines.length; i++) {
    if (isPipeRow(lines[i]) && i + 1 < lines.length && isSepRow(lines[i + 1])) {
      const headers = splitCells(lines[i]);
      const seps = splitCells(lines[i + 1]);
      if (!headers.length || seps.length !== headers.length) continue;
      tableLines.push(i);
      i += 2;
      while (i < lines.length && isPipeRow(lines[i])) i++;
      i--;
    }
  }
  return tableLines;
}

function substituteContractPlainText(template, vars = {}) {
  const src = String(template || '');
  const spans = [];
  let content = '';
  let lastIdx = 0;
  const re = /\{\{(\w+)\}\}/g;
  let m;
  while ((m = re.exec(src)) !== null) {
    content += src.slice(lastIdx, m.index);
    const key = m[1];
    const hasKey = vars && Object.prototype.hasOwnProperty.call(vars, key) && vars[key] !== undefined && vars[key] !== null;
    const val = hasKey ? String(vars[key]) : m[0];
    if (key === 'itemsTable' && hasKey && val.trim()) {
      const startLine = content.split('\n').length - 1;
      const expanded = val.split('\n').length - 1;
      spans.push([startLine, startLine + expanded]);
    }
    content += val;
    lastIdx = re.lastIndex;
  }
  content += src.slice(lastIdx);
  const tableLines = findPlainMarkdownTableStartLines(content);
  const itemsTableIndices = [];
  tableLines.forEach((lineNo, tblIdx) => {
    if (spans.some(([s, e]) => lineNo >= s && lineNo <= e)) itemsTableIndices.push(tblIdx);
  });
  return { content, itemsTableIndices, totalTables: tableLines.length };
}

function substituteContractPlainSections(sections, vars = {}) {
  const list = Array.isArray(sections) ? sections : [];
  let tableOffset = 0;
  const itemsTableIndices = [];
  const outSections = list.map(s => {
    const heading = substituteContractPlainText(s?.heading || '', vars).content;
    const subText = substituteContractPlainText(s?.text || '', vars);
    const combined = [heading ? String(heading) : '', subText.content || ''].filter(Boolean).join('\n');
    const headingLines = heading ? heading.split('\n').length : 0;
    const textLines = subText.content ? subText.content.split('\n') : [];
    const subCombined = substituteContractPlainText(
      [s?.heading ? String(s.heading) : '', s?.text || ''].filter(Boolean).join('\n'),
      vars
    );
    const totalInSec = findPlainMarkdownTableStartLines(combined).length;
    if (headingLines >= 0 && textLines.length >= 0) {
      for (const idx of subCombined.itemsTableIndices) itemsTableIndices.push(tableOffset + idx);
    }
    tableOffset += totalInSec;
    return {
      heading,
      text: subText.content,
      columns: [1, 2, 3].includes(Number(s?.columns)) ? Number(s.columns) : 0,
    };
  });
  return { sections: outSections, itemsTableIndices };
}

function extractPlainMarkdownTables(source) {
  const blocks = Array.isArray(source)
    ? source.map(s => [s?.heading ? String(s.heading) : '', s?.text || ''].filter(Boolean).join('\n'))
    : [String(source || '')];
  const isPipeRow = s => /^\|.+\|$/.test(s.trim());
  const isSepRow = s => /^\|\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|$/.test(s.trim());
  const splitCells = s => s.trim().slice(1, -1).split('|').map(c => c.trim());
  const normCell = c => String(c ?? '').trim().replace(/\s+/g, ' ');
  const tables = [];
  for (const blk of blocks) {
    const lines = String(blk || '').split('\n');
    for (let i = 0; i < lines.length; i++) {
      if (isPipeRow(lines[i]) && i + 1 < lines.length && isSepRow(lines[i + 1])) {
        const rawHeaders = splitCells(lines[i]);
        const seps = splitCells(lines[i + 1]);
        if (!rawHeaders.length || seps.length !== rawHeaders.length) continue;
        const headers = rawHeaders.map(normCell);
        const headerSig = headers.join('\u001f');
        i += 2;
        const rows = [];
        while (i < lines.length && isPipeRow(lines[i])) {
          rows.push(splitCells(lines[i]).map(normCell));
          i++;
        }
        i--;
        const bodySig = headerSig + '\u001e' + rows.map(r => r.join('\u001f')).join('\u001e');
        tables.push({ index: tables.length, headers, headerSig, rows, bodySig });
      }
    }
  }
  return tables;
}

function relocatePlainItemsTableIndices(oldSource, oldIndices, newSource) {
  if (!Array.isArray(oldIndices)) return undefined;
  const oldTables = extractPlainMarkdownTables(oldSource);
  const newTables = extractPlainMarkdownTables(newSource);
  const validOld = [...new Set(
    oldIndices.map(Number).filter(n => Number.isInteger(n) && n >= 0 && n < oldTables.length)
  )].sort((a, b) => a - b);
  if (!validOld.length) return [];
  // Tier 0: table sequence untouched
  if (oldTables.length === newTables.length && oldTables.every((t, i) => t.bodySig === newTables[i].bodySig)) {
    return validOld;
  }
  const oldItemSet = new Set(validOld);
  const oldBySig = new Map();
  for (const t of oldTables) {
    const entry = oldBySig.get(t.bodySig) || { oldItemIdxs: [], oldNonItemIdxs: [] };
    if (oldItemSet.has(t.index)) entry.oldItemIdxs.push(t.index);
    else entry.oldNonItemIdxs.push(t.index);
    oldBySig.set(t.bodySig, entry);
  }
  const newBySig = new Map();
  for (const t of newTables) {
    if (!newBySig.has(t.bodySig)) newBySig.set(t.bodySig, []);
    newBySig.get(t.bodySig).push(t.index);
  }
  const consumedNew = new Set();
  const matchedNew = new Set();
  const unmatchedOldItems = [];
  // Tier 1: exact bodySig relocation
  for (const [sig, entry] of oldBySig.entries()) {
    const newList = newBySig.get(sig) || [];
    if (entry.oldItemIdxs.length === 0) {
      if (entry.oldNonItemIdxs.length > 0 && newList.length <= entry.oldNonItemIdxs.length) {
        for (const ni of newList) consumedNew.add(ni);
      }
      continue;
    }
    if (entry.oldNonItemIdxs.length > 0) {
      // Identical body shared by item & non-item table -> ambiguous, do not guess
      continue;
    }
    if (newList.length === 0) {
      for (const oi of entry.oldItemIdxs) unmatchedOldItems.push(oi);
    } else if (newList.length <= entry.oldItemIdxs.length) {
      const matchedOldInNew = new Set();
      for (const ni of newList) {
        matchedNew.add(ni);
        consumedNew.add(ni);
        if (entry.oldItemIdxs.includes(ni)) matchedOldInNew.add(ni);
      }
      if (newList.length < entry.oldItemIdxs.length) {
        // Record remaining unmatched old item tables so Tier 2a can preserve identity
        // when only a subset of identical repeated {{itemsTable}} blocks was edited in place.
        const deficit = entry.oldItemIdxs.length - newList.length;
        const remaining = entry.oldItemIdxs.filter(oi => !matchedOldInNew.has(oi));
        for (const oi of remaining.slice(0, deficit)) unmatchedOldItems.push(oi);
      }
    }
    // else newList.length > oldItemIdxs.length -> duplicated/ambiguous, conservatively do not guess
  }
  // Tier 2: conservative edited-items-table fallback
  if (unmatchedOldItems.length > 0) {
    const sameCountNonItemsIntact = oldTables.length === newTables.length
      && oldTables.every((t, i) => oldItemSet.has(i) || newTables[i].bodySig === t.bodySig);
    if (sameCountNonItemsIntact) {
      // Sub-case 2a: in-place edit with zero structural shift
      for (const oi of unmatchedOldItems) {
        if (!consumedNew.has(oi) && newTables[oi].headerSig === oldTables[oi].headerSig) {
          matchedNew.add(oi);
          consumedNew.add(oi);
        }
      }
    } else if (unmatchedOldItems.length === 1) {
      // Sub-case 2b: single unique unconsumed same-header table with row continuity
      const oldTarget = oldTables[unmatchedOldItems[0]];
      const oldRowSigs = new Set(oldTarget.rows.map(r => r.join('\u001f')));
      if (oldRowSigs.size > 0) {
        const cands = newTables.filter(t => !consumedNew.has(t.index) && t.headerSig === oldTarget.headerSig);
        if (cands.length === 1) {
          const cand = cands[0];
          const hasContinuity = cand.rows.some(r => oldRowSigs.has(r.join('\u001f')));
          if (hasContinuity) {
            matchedNew.add(cand.index);
            consumedNew.add(cand.index);
          }
        }
      }
    }
  }
  return [...matchedNew].sort((a, b) => a - b);
}

function resolveContractDeliveryTerm(salesDocs) {
  if (!Array.isArray(salesDocs) || !salesDocs.length) return '';
  const rows = salesDocs.map(x => ({
    no: String(x?.no || '').trim() || '订单',
    val: String(x?.deliveryTerm || '').trim(),
  }));
  if (rows.length === 1) {
    return rows[0].val || '（待确认交货时间，请手工填写）';
  }
  if (rows.every(r => !r.val)) {
    return '（待确认交货时间，请手工填写）';
  }
  if (rows.every(r => r.val && r.val === rows[0].val)) {
    return rows[0].val;
  }
  return rows.map(r => `${r.no}：${r.val || '未填写'}`).join('；') + '（多单货期不一致，请手工确认）';
}

const CONTRACT_SIGN_DEFAULT_ROWS = [
  { key: 'stamp', label: '盖章', left: '', right: '', isStamp: true },
  { key: 'unitName', label: '单位名称', left: '', right: '' },
  { key: 'taxNo', label: '税号', left: '', right: '' },
  { key: 'address', label: '地址', left: '', right: '' },
  { key: 'bankName', label: '开户银行', left: '', right: '' },
  { key: 'bankAccount', label: '账号', left: '', right: '' },
  { key: 'signDate', label: '日期', left: '', right: '' },
];

function getDefaultContractSignBlock({ enabled = false } = {}) {
  return {
    enabled: !!enabled,
    leftTitle: '需方',
    rightTitle: '供方',
    rows: CONTRACT_SIGN_DEFAULT_ROWS.map(r => ({ ...r })),
  };
}

function cleanSignText(raw, maxLen) {
  return String(raw ?? '').replace(/[\r\n\t]+/g, ' ').replace(/[\x00-\x1f\x7f]/g, '').trim().slice(0, maxLen);
}

function sanitizeContractSignBlock(raw, { strict = false } = {}) {
  if (raw == null) return undefined;
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    if (strict) throw new Error('双方签章信息表配置格式不正确');
    return undefined;
  }
  const enabled = !!raw.enabled;
  const leftTitle = cleanSignText(raw.leftTitle, 20) || '需方';
  const rightTitle = cleanSignText(raw.rightTitle, 20) || '供方';
  const rawRows = Array.isArray(raw.rows) ? raw.rows : [];
  if (!rawRows.length) {
    if (enabled && strict) throw new Error('双方签章信息表至少需要保留 1 行');
    return {
      enabled,
      leftTitle,
      rightTitle,
      rows: CONTRACT_SIGN_DEFAULT_ROWS.map(r => ({ ...r })),
    };
  }
  if (rawRows.length > 20 && strict) {
    throw new Error('双方签章信息表最多支持 20 行');
  }
  const seen = new Set();
  const rows = [];
  for (let i = 0; i < Math.min(rawRows.length, 20); i++) {
    const r = rawRows[i];
    if (!r || typeof r !== 'object') continue;
    let key = String(r.key || '').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 32) || `row_${i + 1}`;
    if (seen.has(key)) {
      let n = 2;
      while (seen.has(`${key}_${n}`)) n++;
      key = `${key}_${n}`.slice(0, 32);
    }
    seen.add(key);
    const leftVal = cleanSignText(r.left, 200);
    const rightVal = cleanSignText(r.right, 200);
    rows.push({
      key,
      label: cleanSignText(r.label, 30) || '自定义项',
      left: leftVal,
      right: rightVal,
      ...(r.isStamp || key === 'stamp' ? { isStamp: true } : {}),
      ...(r.leftManual && leftVal ? { leftManual: true } : {}),
      ...(r.rightManual && rightVal ? { rightManual: true } : {}),
    });
  }
  if (!rows.length) {
    if (enabled && strict) throw new Error('双方签章信息表至少需要保留 1 行');
    return {
      enabled,
      leftTitle,
      rightTitle,
      rows: CONTRACT_SIGN_DEFAULT_ROWS.map(r => ({ ...r })),
    };
  }
  return { enabled, leftTitle, rightTitle, rows };
}

function resolveContractTaxNo(obj) {
  return CONTRACT_VARS.resolveContractTaxNo(obj);
}

function materializeContractSignBlock(tplSignBlock, { kind = '', partyType = '', company = null, party = null } = {}) {
  if (!tplSignBlock || !tplSignBlock.enabled) return undefined;
  const base = sanitizeContractSignBlock(tplSignBlock, { strict: false });
  if (!base || !base.enabled) return undefined;
  const isWeBuyer = kind === '采购合同' || (kind !== '销售合同' && partyType === 'supplier');
  const mkProfile = (obj, fallbackName) => {
    const o = obj && typeof obj === 'object' ? obj : {};
    return {
      unitName: String(o.invoiceTitle || o.company || o.name || fallbackName || '').trim(),
      taxNo: resolveContractTaxNo(o),
      address: String(o.regAddress || o.address || '').trim(),
      bankName: String(o.bankName || '').trim(),
      bankAccount: String(o.bankAccount || '').trim(),
    };
  };
  const selfProf = mkProfile(company, '');
  const partyProf = mkProfile(party, '');
  const leftSide = isWeBuyer ? selfProf : partyProf;
  const rightSide = isWeBuyer ? partyProf : selfProf;
  const autoKeys = new Set(['unitName', 'taxNo', 'address', 'bankName', 'bankAccount']);
  return {
    enabled: true,
    leftTitle: base.leftTitle,
    rightTitle: base.rightTitle,
    rows: base.rows.map(r => {
      if (r.isStamp || r.key === 'stamp' || r.key === 'signDate') {
        // Never auto-stamp, auto-sign, or auto-fill signing date.
        return { ...r, left: r.left || '', right: r.right || '' };
      }
      if (autoKeys.has(r.key)) {
        const { leftManual, rightManual, ...rest } = r;
        const leftAuto = !rest.left;
        const rightAuto = !rest.right;
        return {
          ...rest,
          left: rest.left || leftSide[rest.key] || '',
          right: rest.right || rightSide[rest.key] || '',
          ...(leftManual && !leftAuto ? { leftManual: true } : {}),
          ...(rightManual && !rightAuto ? { rightManual: true } : {}),
        };
      }
      return { ...r, left: r.left || '', right: r.right || '' };
    }),
  };
}

function renderContractSignBlockHtml(signBlock) {
  if (!signBlock || !signBlock.enabled) return '';
  const safe = sanitizeContractSignBlock(signBlock, { strict: false });
  if (!safe || !safe.enabled) return '';
  const head = `<thead><tr><th colspan="2" style="border:1px solid #333;padding:6px 8px;background-color:#f3f4f6;text-align:center;font-weight:bold">${escHtml(safe.leftTitle)}</th><th colspan="2" style="border:1px solid #333;padding:6px 8px;background-color:#f3f4f6;text-align:center;font-weight:bold">${escHtml(safe.rightTitle)}</th></tr></thead>`;
  const bodyRows = safe.rows.map(r => {
    const isStamp = !!(r.isStamp || r.key === 'stamp');
    const tdStyle = isStamp
      ? 'border:1px solid #333;padding:6px 8px;height:54px;vertical-align:middle;word-break:break-word'
      : 'border:1px solid #333;padding:5px 8px;vertical-align:top;word-break:break-word';
    const thStyle = isStamp
      ? 'border:1px solid #333;padding:6px 8px;background-color:#f8fafc;font-weight:bold;text-align:center;vertical-align:middle;word-break:break-word'
      : 'border:1px solid #333;padding:5px 8px;background-color:#f8fafc;font-weight:bold;text-align:center;vertical-align:top;word-break:break-word';
    return `<tr><th style="${thStyle}">${escHtml(r.label)}</th><td style="${tdStyle}">${r.left ? escHtml(r.left) : '&nbsp;'}</td><th style="${thStyle}">${escHtml(r.label)}</th><td style="${tdStyle}">${r.right ? escHtml(r.right) : '&nbsp;'}</td></tr>`;
  }).join('');
  return `<table class="ct-sign-tbl" style="width:100%;table-layout:fixed;border-collapse:collapse;margin-top:18px;font-size:12px;page-break-inside:avoid;break-inside:avoid"><colgroup><col style="width:14%"><col style="width:36%"><col style="width:14%"><col style="width:36%"></colgroup>${head}<tbody>${bodyRows}</tbody></table>`;
}

function buildContractWordDocumentHtml({ title = '合同', no = '', date = '', headerTitle = '', bodyHtml = '', signHtml = '', signBlock = null, fontSize = 14, columns = 1 } = {}) {
  const fs = Math.min(24, Math.max(10, Number(fontSize) || 14));
  const colN = [1, 2, 3].includes(Number(columns)) ? Number(columns) : 1;
  const cleanedBody = bodyHtml ? sanitizeContractHtml(bodyHtml, { strict: false }).html : '';
  const signBlockHtml = signBlock && signBlock.enabled ? renderContractSignBlockHtml(signBlock) : '';
  const cleanedSign = signBlockHtml || (signHtml ? sanitizeContractHtml(signHtml, { strict: false }).html : '');
  const headTitle = String(headerTitle || title || '合同');
  const metaParts = [];
  if (no) metaParts.push(`合同编号：${escHtml(no)}`);
  if (date) metaParts.push(`签订日期：${escHtml(date)}`);
  const colCss = colN > 1 ? `column-count:${colN};column-gap:24px;` : '';
  return `\uFEFF<!DOCTYPE html>
<html xmlns:o="urn:schemas-microsoft-com:office:office" xmlns:w="urn:schemas-microsoft-com:office:word" xmlns="http://www.w3.org/TR/REC-html40">
<head>
<meta charset="utf-8">
<title>${escHtml(headTitle)}</title>
<!--[if gte mso 9]><xml><w:WordDocument><w:View>Print</w:View><w:Zoom>100</w:Zoom><w:DoNotOptimizeForBrowser/></w:WordDocument></xml><![endif]-->
<style>
@page { size: A4 portrait; margin: 16mm 14mm; }
body { font-family: "SimSun", "Songti SC", "Microsoft YaHei", Arial, serif; color: #111; font-size: ${fs}px; line-height: 1.75; }
h1.ct-doc-title { text-align: center; font-size: 20px; margin: 0 0 6px; }
.ct-doc-meta { text-align: center; font-size: 12px; color: #444; margin-bottom: 14px; }
.ct-word-body { ${colCss} word-break: break-word; }
table { border-collapse: collapse; width: 100%; margin: 8px 0; }
thead { display: table-header-group; }
tr { page-break-inside: avoid; break-inside: avoid; }
th, td { border: 1px solid #333; padding: 5px 7px; vertical-align: top; word-break: break-word; }
th { background-color: #f3f4f6; font-weight: bold; }
caption { text-align: left; font-weight: bold; padding: 4px 0; }
img { max-width: 100%; height: auto; }
</style>
</head>
<body>
<h1 class="ct-doc-title">${escHtml(headTitle)}</h1>
${metaParts.length ? `<p class="ct-doc-meta">${metaParts.join('　·　')}</p>` : ''}
<div class="ct-word-body">${cleanedBody}</div>
${cleanedSign}
</body>
</html>`;
}

function countTbodyRows(html) {
  let total = 0;
  const tbodyRe = /<tbody\b[^>]*>([\s\S]*?)<\/tbody>/gi;
  let m;
  while ((m = tbodyRe.exec(String(html || '')))) {
    const trs = m[1].match(/<tr\b/gi);
    total += trs ? trs.length : 0;
  }
  return total;
}

function validateContractDetailRows(html) {
  if (html.includes('data-ct-repeat')) CONTRACT_VARS.validateDetailRows(normalizeSplitTemplateVars(html), CONTRACT_ITEM_FIELD_MAP);
}

function substituteContractHtml(bodyHtml, vars = {}, opts = {}) {
  const strict = opts.strict !== false;
  const source = String(bodyHtml || '');
  const normalizedSrc = normalizeSplitTemplateVars(source.includes('data-ct-repeat') ? sanitizeContractHtml(source, {strict:true}).html : source);
  validateContractDetailRows(normalizedSrc);
  const hasItemsTableToken = normalizedSrc.includes('{{itemsTable}}');
  const beforeTbodyRows = countTbodyRows(CONTRACT_VARS.expandDetailRows(normalizedSrc, [], () => ''));
  const itemsBlock = opts.itemsTableHtml
    ? opts.itemsTableHtml
    : (vars.itemsTable != null ? `<p>${escHtml(vars.itemsTable).replace(/\n/g, '<br>')}</p>` : '');
  const withTable = hasItemsTableToken && itemsBlock
    ? insertBlockPlaceholder(normalizedSrc, '{{itemsTable}}', itemsBlock)
    : normalizedSrc;
  const unresolvedVars = [];
  const scalarHtml = withTable.replace(/\{\{([A-Za-z0-9_\u4e00-\u9fa5]+)\}\}/g, (match, key) => {
    if (key === '合同编号' || (key.startsWith('item_') && normalizedSrc.includes('data-ct-repeat'))) return match;
    if (key === 'itemsTable') return match;
    if (key === 'items') {
      if (vars.items != null) return escHtml(vars.items).replace(/\n/g, '<br>');
      unresolvedVars.push(match);
      return match;
    }
    if (Object.prototype.hasOwnProperty.call(vars, key) && vars[key] != null) {
      return escHtml(vars[key]);
    }
    unresolvedVars.push(match);
    return match;
  });
  const replaced = CONTRACT_VARS.expandDetailRows(scalarHtml, opts.items || [], (it,key,i) =>
    escHtml(formatContractItemCellValue(it,key,i)));
  let cleaned;
  try {
    cleaned = sanitizeContractHtml(replaced, { strict: true });
  } catch (e) {
    throw new Error(`合同商品明细或表格超出单份合同承载上限（${e.message}），为防止遗漏明细已阻止生成，请拆分订单或精简模板表格后重试`);
  }
  if (cleaned.stats.strippedTables > 0 || cleaned.stats.truncatedDepth > 0) {
    throw new Error('合同内容或商品明细超出承载上限，存在截断风险，已阻止生成，请拆分订单或精简模板后重试');
  }
  // Verify plain-text extraction did NOT truncate any content
  const fullPlainText = extractPlainTextRaw(cleaned.html);
  if (fullPlainText.length > MAX_PLAIN_TEXT_CHARS) {
    throw new Error(`合同纯文本摘要长度(${fullPlainText.length})超过 ${MAX_PLAIN_TEXT_CHARS} 字上限，为防止内容截断已阻止生成，请拆分订单或精简模板`);
  }
  // Verify all expected item rows survived sanitization intact
  if (hasItemsTableToken && opts.itemsTableHtml && opts.expectedItemCount > 0) {
    const afterTbodyRows = countTbodyRows(cleaned.html);
    if (afterTbodyRows - beforeTbodyRows < opts.expectedItemCount) {
      throw new Error(`合同商品明细行数异常（应有 ${opts.expectedItemCount} 行，实际仅生成 ${Math.max(0, afterTbodyRows - beforeTbodyRows)} 行），为防止明细缺失已阻止生成，请拆分订单`);
    }
  }
  // Check for malformed unclosed {{ or unresolved placeholders
  const textWithoutBalanced = cleaned.text.replace(/\{\{[^{}\n]{1,64}\}\}/g, '');
  const hasUnclosedBrace = textWithoutBalanced.includes('{{');
  const warnings = [...(cleaned.warnings || [])];
  if (unresolvedVars.length) {
    const uniq = [...new Set(unresolvedVars)].slice(0, 6);
    warnings.push(`存在未识别或未填充的占位符：${uniq.join('、')}`);
  } else if (hasUnclosedBrace) {
    warnings.push('检测到可能未闭合的变量占位符，请检查合同模板中的 {{...}} 写法');
  }
  return { ...cleaned, text: fullPlainText, warnings };
}

function stripContractPlaceholders(text) {
  return String(text || '').replace(/\{\{[^{}\n]{1,64}\}\}/g, ' ');
}

function buildContractSourceSnap({ partyRec = null, partyName = '', orderRec = null, orderKind = '', amount = 0, currency = 'CNY', contractNo = '', deliveryTerm = undefined } = {}) {
  const normCur = String(currency || 'CNY').trim().toUpperCase() || 'CNY';
  const amtCents = CONTRACT_VARS.toCanonicalCents(amount);
  const safeAmt = amtCents == null ? 0 : amtCents / 100;
  const effDelivery = deliveryTerm !== undefined
    ? String(deliveryTerm || '').trim()
    : ((orderKind === 'sales' && orderRec)
      ? resolveContractDeliveryTerm([{ no: orderRec.no, deliveryTerm: orderRec.deliveryTerm || '' }])
      : '');
  return {
    partyName: String(partyName || partyRec?.name || '').trim(),
    invoiceTitle: String(partyRec?.invoiceTitle || '').trim(),
    taxId: resolveContractTaxNo(partyRec),
    orderNo: String(orderRec?.no || '').trim(),
    deliveryTerm: effDelivery,
    contractNo: String(contractNo || '').trim(),
    amount: safeAmt,
    currency: normCur,
    amountText: safeAmt > 0 ? CONTRACT_VARS.formatCurrencyAmount(safeAmt, normCur) : '',
    amountCommas: safeAmt > 0 ? CONTRACT_VARS.formatNumberWithCommas(safeAmt) : '',
    amountFixed2: safeAmt > 0 ? safeAmt.toFixed(2) : '',
    amountUpper: safeAmt > 0 ? CONTRACT_VARS.formatContractAmountUpper(safeAmt, normCur) : '',
    orderAddress: String(orderRec?.address || '').trim(),
    regAddress: String(partyRec?.regAddress || '').trim(),
    contactAddress: String(partyRec?.address || '').trim(),
    address: String(orderRec?.address || partyRec?.regAddress || partyRec?.address || '').trim(),
    bankAccount: String(partyRec?.bankAccount || '').trim(),
  };
}

function classifyContractAddressRole(text, matchIdx) {
  const s = String(text || '');
  const idx = Math.max(0, Number(matchIdx) || 0);
  const lineStart = Math.max(s.lastIndexOf('\n', idx - 1), s.lastIndexOf('\r', idx - 1)) + 1;
  const rawPrefix = s.slice(Math.max(lineStart, idx - 64), idx);
  const clause = rawPrefix.split(/[，,。；;]/).pop() || '';
  const segs = clause.split(/[|\t]/);
  let labelPart = segs[segs.length - 1] || '';
  const cleanSep = x => String(x || '').replace(/[\s:：|\t\-—–·「『“"【\[（(]+$/g, '').trim();
  if (!cleanSep(labelPart) && segs.length >= 2) {
    for (let i = segs.length - 2; i >= 0; i--) {
      const c = cleanSep(segs[i]);
      if (c) { labelPart = c; break; }
    }
  } else {
    labelPart = cleanSep(labelPart);
  }
  if (!labelPart) return 'unknown';
  if (/(?:订单|交货|收货|送货|到货|配送|发货|交付|提货|物流)(?:详细)?(?:地址|地点|仓库?|位置)[为是在于到至]?$|(?:交货至|送货至|收货至|发往|运至|送至|交至)$/.test(labelPart)) {
    return 'orderAddress';
  }
  if (/(?:工商|企业|公司|营业执照|税务|开票)?(?:注册|登记|开票)(?:详细)?(?:地址|地点)[为是在]?$/.test(labelPart)) {
    return 'regAddress';
  }
  if (/(?:联系|通讯|通信|办公|经营|住所|居住|门店|公司办公)(?:详细)?(?:地址|地点)[为是在]?$/.test(labelPart)) {
    return 'contactAddress';
  }
  return 'unknown';
}

function detectStaleContractValues(plainBody, prevSnap, nextSnap) {
  if (!prevSnap || typeof prevSnap !== 'object') return [];
  const next = nextSnap && typeof nextSnap === 'object' ? nextSnap : {};
  const stripped = stripContractPlaceholders(plainBody);
  if (!stripped.trim()) return [];
  const hits = [];
  const seenVals = new Set();
  const addHit = (field, label, oldValue, newValue, suggestedVar) => {
    const ov = String(oldValue || '').trim();
    const nv = String(newValue || '').trim();
    if (ov.length < 2 || ov === nv || (nv && nv.includes(ov)) || seenVals.has(ov)) return;
    if (!stripped.includes(ov)) return;
    seenVals.add(ov);
    hits.push({ field, label, oldValue: ov, newValue: nv, suggestedVar });
  };
  const strFields = [
    ['partyName', '对方单位', '{{buyerName}}/{{sellerName}}'],
    ['invoiceTitle', '开票抬头', '{{buyerName}}/{{sellerName}}'],
    ['taxId', '税号', '{{buyerTaxNo}}/{{sellerTaxNo}}'],
    ['orderNo', '关联单号', '{{orderNo}}'],
    ['deliveryTerm', '交货时间', '{{deliveryTerm}}'],
    ['bankAccount', '银行账号', '{{buyerBankAccount}}/{{sellerBankAccount}}'],
  ];
  for (const [field, label, suggestedVar] of strFields) {
    addHit(field, label, prevSnap[field], next[field], suggestedVar);
  }
  const typedAddrMeta = [
    { field: 'regAddress', label: '注册地址', suggestedVar: '{{buyerAddress}}/{{sellerAddress}}' },
    { field: 'contactAddress', label: '联系地址', suggestedVar: '{{buyerAddress}}/{{sellerAddress}}' },
    { field: 'orderAddress', label: '订单交货地址', suggestedVar: '{{partyAddress}}/{{buyerAddress}}' },
  ];
  const hasAnyPrevTyped = typedAddrMeta.some(m => String(prevSnap[m.field] || '').trim().length > 0);
  if (hasAnyPrevTyped) {
    const changedByVal = new Map();
    for (const m of typedAddrMeta) {
      const ov = String(prevSnap[m.field] || '').trim();
      const nv = String(next[m.field] || '').trim();
      if (ov.length < 2 || ov === nv || (nv && nv.includes(ov))) continue;
      if (!changedByVal.has(ov)) changedByVal.set(ov, []);
      changedByVal.get(ov).push(m);
    }
    for (const [ov, changedRoles] of changedByVal.entries()) {
      if (seenVals.has(ov)) continue;
      const occs = [];
      let pos = 0;
      while ((pos = stripped.indexOf(ov, pos)) !== -1) {
        occs.push(pos);
        pos += Math.max(1, ov.length);
      }
      if (!occs.length) continue;
      const unchangedNextRoles = typedAddrMeta.filter(m => {
        const v = String(next[m.field] || '').trim();
        return v && (v === ov || v.includes(ov));
      });
      const occRoles = occs.map(i => classifyContractAddressRole(stripped, i));
      const changedFieldSet = new Set(changedRoles.map(r => r.field));
      const matchedChangedField = occRoles.find(r => changedFieldSet.has(r));
      const matchedChangedRole = matchedChangedField
        ? changedRoles.find(r => r.field === matchedChangedField)
        : null;
      const primary = matchedChangedRole || changedRoles[0];
      if (unchangedNextRoles.length === 0) {
        seenVals.add(ov);
        hits.push({
          field: primary.field,
          label: primary.label,
          oldValue: ov,
          newValue: String(next[primary.field] || next.address || '').trim(),
          suggestedVar: primary.suggestedVar,
        });
      } else if (matchedChangedRole) {
        seenVals.add(ov);
        hits.push({
          field: matchedChangedRole.field,
          label: matchedChangedRole.label,
          oldValue: ov,
          newValue: String(next[matchedChangedRole.field] || '').trim(),
          suggestedVar: matchedChangedRole.suggestedVar,
        });
      } else if (occRoles.some(r => r === 'unknown')) {
        seenVals.add(ov);
        hits.push({
          field: primary.field,
          label: `${primary.label}（与${unchangedNextRoles.map(x => x.label).join('/')}相同，请人工核对）`,
          oldValue: ov,
          newValue: String(next[primary.field] || '').trim(),
          suggestedVar: primary.suggestedVar,
          ambiguousRole: true,
        });
      }
    }
  } else {
    const legacyOv = String(prevSnap.address || '').trim();
    const nextAddrPool = [next.address, next.regAddress, next.contactAddress, next.orderAddress]
      .map(v => String(v || '').trim())
      .filter(Boolean);
    if (legacyOv.length >= 2 && !seenVals.has(legacyOv) && !nextAddrPool.some(nv => nv === legacyOv || nv.includes(legacyOv)) && stripped.includes(legacyOv)) {
      seenVals.add(legacyOv);
      hits.push({ field: 'address', label: '地址', oldValue: legacyOv, newValue: String(next.address || '').trim(), suggestedVar: '{{buyerAddress}}/{{sellerAddress}}' });
    }
  }
  const prevAmtCents = CONTRACT_VARS.toCanonicalCents(prevSnap.amount || 0);
  const nextAmtCents = CONTRACT_VARS.toCanonicalCents(next.amount || 0);
  const prevCur = String(prevSnap.currency || 'CNY').trim().toUpperCase();
  const nextCur = String(next.currency || 'CNY').trim().toUpperCase();
  if ((prevAmtCents || 0) > 0 && (prevAmtCents !== nextAmtCents || prevCur !== nextCur)) {
    const nextForms = new Set([next.amountText, next.amountCommas, next.amountFixed2].filter(Boolean));
    for (const cand of [prevSnap.amountText, prevSnap.amountCommas, prevSnap.amountFixed2]) {
      const c = String(cand || '').trim();
      if (c.length >= 2 && !nextForms.has(c) && stripped.includes(c)) {
        if (!seenVals.has(c)) {
          seenVals.add(c);
          hits.push({ field: 'amountText', label: '合同金额', oldValue: c, newValue: String(next.amountText || ''), suggestedVar: '{{amountFormatted}}' });
        }
        break;
      }
    }
    addHit('amountUpper', '金额大写', prevSnap.amountUpper, next.amountUpper, '{{amountUpper}}');
  }
  return hits;
}

function detectTemplateConcreteValues(plainBody, curSnap) {
  if (!curSnap || typeof curSnap !== 'object') return [];
  const stripped = stripContractPlaceholders(plainBody);
  if (!stripped.trim()) return [];
  const hits = [];
  const seenVals = new Set();
  const addHit = (field, label, value, suggestedVar) => {
    const v = String(value || '').trim();
    if (v.length < 2 || seenVals.has(v)) return;
    if (field === 'deliveryTerm' && v === '（待确认交货时间，请手工填写）') return;
    if (!stripped.includes(v)) return;
    seenVals.add(v);
    hits.push({ field, label, value: v, suggestedVar });
  };
  addHit('partyName', '对方单位', curSnap.partyName, '{{buyerName}}/{{sellerName}}');
  addHit('invoiceTitle', '开票抬头', curSnap.invoiceTitle, '{{buyerName}}/{{sellerName}}');
  addHit('taxId', '税号', curSnap.taxId, '{{buyerTaxNo}}/{{sellerTaxNo}}');
  addHit('orderNo', '关联单号', curSnap.orderNo, '{{orderNo}}');
  addHit('deliveryTerm', '交货时间', curSnap.deliveryTerm, '{{deliveryTerm}}');
  addHit('contractNo', '合同编号', curSnap.contractNo, '{{no}}');
  if ((CONTRACT_VARS.toCanonicalCents(curSnap.amount || 0) || 0) > 0) {
    for (const cand of [curSnap.amountText, curSnap.amountCommas, curSnap.amountFixed2]) {
      const c = String(cand || '').trim();
      if (c.length >= 2 && stripped.includes(c)) {
        if (!seenVals.has(c)) {
          seenVals.add(c);
          hits.push({ field: 'amountText', label: '合同金额', value: c, suggestedVar: '{{amountFormatted}}' });
        }
        break;
      }
    }
    addHit('amountUpper', '金额大写', curSnap.amountUpper, '{{amountUpper}}');
  }
  addHit('address', '地址', curSnap.address, '{{buyerAddress}}/{{sellerAddress}}');
  addHit('regAddress', '注册地址', curSnap.regAddress, '{{buyerAddress}}/{{sellerAddress}}');
  addHit('contactAddress', '联系地址', curSnap.contactAddress, '{{buyerAddress}}/{{sellerAddress}}');
  addHit('orderAddress', '订单地址', curSnap.orderAddress, '{{buyerAddress}}/{{sellerAddress}}');
  addHit('bankAccount', '银行账号', curSnap.bankAccount, '{{buyerBankAccount}}/{{sellerBankAccount}}');
  return hits;
}

function replaceContractNoInHtml(html, no) {
  const safeNo = escHtml(no || '');
  return String(html || '')
    .replace(/\{\{合同编号\}\}/g, safeNo)
    .replace(/(合同编号[：:]\s*)自动生成/g, '$1' + safeNo);
}

module.exports = {
  MAX_RAW_HTML_BYTES,
  MAX_HTML_BYTES,
  MAX_PLAIN_TEXT_CHARS,
  MAX_IMAGES,
  MAX_IMAGE_BYTES,
  MAX_TOTAL_IMAGE_BYTES,
  MAX_TABLES,
  MAX_TABLE_ROWS,
  MAX_TABLE_COLS,
  MAX_TABLE_CELLS,
  MAX_DEPTH,
  escHtml,
  sanitizeContractHtml,
  validateContractDetailRows,
  extractPlainTextFromHtml,
  normalizeSplitTemplateVars,
  insertBlockPlaceholder,
  CONTRACT_ITEM_FIELDS,
  getDefaultContractItemsTableConfig,
  sanitizeContractItemsTableConfig,
  resolveContractTableColumns,
  formatContractItemCellValue,
  renderContractItemsTableHtml,
  renderContractItemsTableMarkdown,
  sanitizeContractItemsTableIndices,
  substituteContractPlainText,
  substituteContractPlainSections,
  extractPlainMarkdownTables,
  relocatePlainItemsTableIndices,
  resolveContractDeliveryTerm,
  CONTRACT_SIGN_DEFAULT_ROWS,
  getDefaultContractSignBlock,
  sanitizeContractSignBlock,
  resolveContractTaxNo,
  materializeContractSignBlock,
  renderContractSignBlockHtml,
  buildContractWordDocumentHtml,
  substituteContractHtml,
  replaceContractNoInHtml,
  buildContractSourceSnap,
  detectStaleContractValues,
  detectTemplateConcreteValues,
  CONTRACT_VARIABLE_CATEGORIES: CONTRACT_VARS.CONTRACT_VARIABLE_CATEGORIES,
  CONTRACT_VARIABLE_CATALOG: CONTRACT_VARS.CONTRACT_VARIABLE_CATALOG,
  toCanonicalCents: CONTRACT_VARS.toCanonicalCents,
  formatNumberWithCommas: CONTRACT_VARS.formatNumberWithCommas,
  formatCurrencyAmount: CONTRACT_VARS.formatCurrencyAmount,
  formatRmbUpper: CONTRACT_VARS.formatRmbUpper,
  formatContractAmountUpper: CONTRACT_VARS.formatContractAmountUpper,
  resolveContractPaymentTerms: CONTRACT_VARS.resolveContractPaymentTerms,
  resolveContractPartyProfiles: CONTRACT_VARS.resolveContractPartyProfiles,
  buildContractVariables: CONTRACT_VARS.buildContractVariables,
  buildContractSampleVariables: CONTRACT_VARS.buildContractSampleVariables,
};
