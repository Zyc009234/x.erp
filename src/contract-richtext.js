'use strict';

/**
 * Shared zero-dependency sanitizer, variable renderer, and plain-text extractor
 * for Word/WPS pasted rich-text contracts & contract templates.
 */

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
  'width', 'min-width', 'max-width',
  'color', 'background-color',
  'border', 'border-top', 'border-bottom', 'border-left', 'border-right',
  'border-collapse', 'border-spacing', 'list-style-type',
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
    } else if (prop === 'width' || prop === 'min-width' || prop === 'max-width') {
      if (isSafeLength(cleanVal, false)) ok = cleanVal.toLowerCase();
    } else if (prop === 'color' || prop === 'background-color') {
      if (isSafeColor(cleanVal)) ok = cleanVal.toLowerCase();
    } else if (prop.startsWith('border') && prop !== 'border-collapse' && prop !== 'border-spacing') {
      if (isSafeBorder(cleanVal)) ok = cleanVal.replace(/rgba?\([^)]+\)/gi, m => m.replace(/\s+/g, ''));
    } else if (prop === 'border-collapse') {
      if (/^(collapse|separate)$/i.test(cleanVal)) ok = cleanVal.toLowerCase();
    } else if (prop === 'border-spacing') {
      if (isSafeMultiLength(cleanVal, false)) ok = cleanVal.toLowerCase();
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

function extractPlainTextFromHtml(html) {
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
  return s.trim().slice(0, MAX_PLAIN_TEXT_CHARS);
}

function renderContractItemsTableHtml(items, opts = {}) {
  const label = opts.label || '元';
  const showDocNo = !!opts.showDocNo;
  const rows = Array.isArray(items) ? items : [];
  const headCells = showDocNo
    ? ['序号', '来源单号', '商品名称', '规格', '数量', '单位', `单价(${label})`, `小计(${label})`]
    : ['序号', '商品名称', '规格', '数量', '单位', `单价(${label})`, `小计(${label})`];
  const isNumCol = h => /数量|单价|小计|金额|税额|合计|折扣/.test(h);
  const thead = `<thead><tr>${headCells.map(h => `<th style="border:1px solid #333;padding:5px 7px;background-color:#f3f4f6;text-align:${isNumCol(h) ? 'right' : h === '序号' ? 'center' : 'left'};font-weight:bold">${escHtml(h)}</th>`).join('')}</tr></thead>`;
  const tbody = `<tbody>${rows.map((it, idx) => {
    const qty = Number(it.qty || 0);
    const price = Number(it.price || 0);
    const subtotal = it.amount != null ? Number(it.amount) : (qty * price - Number(it.lineDiscount || 0));
    const vals = showDocNo
      ? [String(idx + 1), it.docNo || '-', it.name || '', it.spec || '-', String(it.qty ?? ''), it.unit || '', price.toFixed(2), subtotal.toFixed(2)]
      : [String(idx + 1), it.name || '', it.spec || '-', String(it.qty ?? ''), it.unit || '', price.toFixed(2), subtotal.toFixed(2)];
    return `<tr>${vals.map((v, ci) => `<td style="border:1px solid #333;padding:5px 7px;text-align:${isNumCol(headCells[ci]) ? 'right' : ci === 0 ? 'center' : 'left'}">${escHtml(v)}</td>`).join('')}</tr>`;
  }).join('')}</tbody>`;
  return `<table style="width:100%;border-collapse:collapse;margin:8px 0;font-size:12px">${thead}${tbody}</table>`;
}

function substituteContractHtml(bodyHtml, vars = {}, opts = {}) {
  const src = String(bodyHtml || '').replace(/<p(?:\s[^>]*)?>\s*\{\{itemsTable\}\}\s*<\/p>/gi, '{{itemsTable}}');
  const replaced = src.replace(/\{\{(\w+)\}\}/g, (match, key) => {
    if (key === 'itemsTable') {
      if (opts.itemsTableHtml) return opts.itemsTableHtml;
      if (vars.itemsTable != null) return escHtml(vars.itemsTable).replace(/\n/g, '<br>');
      return match;
    }
    if (key === 'items') {
      if (vars.items != null) return escHtml(vars.items).replace(/\n/g, '<br>');
      return match;
    }
    if (Object.prototype.hasOwnProperty.call(vars, key) && vars[key] != null) {
      return escHtml(vars[key]);
    }
    return match;
  });
  return sanitizeContractHtml(replaced, { strict: false });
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
  extractPlainTextFromHtml,
  renderContractItemsTableHtml,
  substituteContractHtml,
  replaceContractNoInHtml,
};
