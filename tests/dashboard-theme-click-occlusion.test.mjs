import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';

const ROOT = path.resolve(import.meta.dirname, '..');
const html = fs.readFileSync(path.join(ROOT, 'src/index.html'), 'utf8');

function extractRule(src, selector) {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`${escaped}\\s*\\{([^}]*)\\}`);
  const m = src.match(re);
  assert.ok(m, `CSS rule not found for selector: ${selector}`);
  return m[1];
}

test('CSS stacking & pointer-events prevent decorative layers from occluding dashboard controls', () => {
  const welcomeAfter = extractRule(html, '.welcome::after');
  assert.match(welcomeAfter, /pointer-events\s*:\s*none/i, '.welcome::after must not intercept pointer events');
  assert.match(welcomeAfter, /z-index\s*:\s*0\b/i, '.welcome::after must sit at z-index: 0');

  const welcomeChildren = extractRule(html, '.welcome>*');
  assert.match(welcomeChildren, /position\s*:\s*relative/i, '.welcome>* must establish stacking context');
  assert.match(welcomeChildren, /z-index\s*:\s*1\b/i, '.welcome>* must sit above .welcome::after');

  const seg = extractRule(html, '.dash-theme-seg');
  assert.match(seg, /position\s*:\s*relative/i, '.dash-theme-seg must sit in elevated stacking layer');
  assert.match(seg, /z-index\s*:\s*1\b/i, '.dash-theme-seg must have z-index: 1');
  assert.match(seg, /max-width\s*:\s*100%/i, '.dash-theme-seg must fit narrow viewports');

  const segBtn = extractRule(html, '.dash-theme-seg button');
  assert.match(segBtn, /touch-action\s*:\s*manipulation/i, '.dash-theme-seg button should avoid double-tap delay on touch');

  assert.match(html, /\.dash-theme-seg button:focus-visible\{[^}]*outline:/, 'classic theme switcher buttons must have visible keyboard focus');
  assert.match(html, /\.dash-cc \.dash-theme-seg button:focus-visible\{[^}]*outline:/, 'command-center theme switcher buttons must have visible keyboard focus');

  const mobile600 = html.slice(html.indexOf('@media (max-width:600px){'));
  assert.match(mobile600.slice(0, 600), /\.dash-theme-seg button\{[^}]*min-height:\s*36px/, 'narrow mobile viewport should give theme buttons comfortable touch target height');

  const ccKpiBefore = extractRule(html, '.dash-cc-kpi::before');
  assert.match(ccKpiBefore, /pointer-events\s*:\s*none/i, '.dash-cc-kpi::before must not intercept pointer events');

  const ccHdrBeforeAfter = extractRule(html, '.dash-cc-hdr::before,.dash-cc-hdr::after');
  assert.match(ccHdrBeforeAfter, /pointer-events\s*:\s*none/i, '.dash-cc-hdr pseudo-elements must not intercept pointer events');
});

test('inline scripts parse cleanly with zero syntax errors', () => {
  for (const m of html.matchAll(/<script([^>]*)>([\s\S]*?)<\/script>/gi)) {
    if (!/\bsrc\s*=/i.test(m[1]) && m[2].trim()) {
      new Function(m[2]);
    }
  }
});

test('getDashTheme / setDashTheme / dashThemeSwitcherHtml preserve all 4 ledger defaults and 3-theme round-trip', () => {
  const fnStart = html.indexOf('function dashThemeKey()');
  const fnEnd = html.indexOf('function animateDashCounters(', fnStart);
  assert.ok(fnStart > 0 && fnEnd > fnStart, 'theme helper block must exist');
  const snippet = html.slice(fnStart, fnEnd);

  const store = new Map();
  let renderCount = 0;
  const ctx = {
    DASH_THEMES: [['classic', '经典商务'], ['tech', '科技总控'], ['luxury', '极简高级']],
    ME: { id: 'u1' },
    SERVER_ADDR: 'http://127.0.0.1:19201',
    location: { origin: 'http://127.0.0.1:19201', pathname: '/' },
    db: { settings: { dashboardDefaultTheme: '' } },
    _dashFullscreen: false,
    _dashRefreshTimer: null,
    _dashClockTimer: null,
    _dashCarouselTimer: null,
    LS: {
      get: (k, d) => (store.has(k) ? store.get(k) : d),
      set: (k, v) => store.set(k, v),
    },
    render: () => { renderCount++; },
    clearInterval: () => {},
  };
  ctx.globalThis = ctx;
  vm.createContext(ctx);
  vm.runInContext(snippet, ctx);

  // 1. Default unset -> personal preference persisted in LS
  assert.equal(ctx.getDashTheme(), 'classic');
  ctx.setDashTheme('tech');
  assert.equal(ctx.getDashTheme(), 'tech');
  assert.equal(store.get('dashTheme:u1'), 'tech');
  ctx.setDashTheme('luxury');
  assert.equal(ctx.getDashTheme(), 'luxury');
  ctx.setDashTheme('classic');
  assert.equal(ctx.getDashTheme(), 'classic');
  ctx.setDashTheme('tech');
  assert.equal(store.get('dashTheme:u1'), 'tech');

  // 2. HTML markup carries exact buttons and data-act="setDashTheme"
  const segHtml = ctx.dashThemeSwitcherHtml('tech');
  assert.match(segHtml, /id="dashThemeSeg"/);
  assert.match(segHtml, /data-act="setDashTheme" data-id="classic"/);
  assert.match(segHtml, /class="on" data-act="setDashTheme" data-id="tech"/);
  assert.match(segHtml, /data-act="setDashTheme" data-id="luxury"/);

  // 3. Ledger defaults ('classic', 'tech', 'luxury') override personal preference initially,
  //    allow temporary session switch without overwriting personal LS, and clear on reload/change
  for (const ledgerDef of ['classic', 'tech', 'luxury']) {
    ctx.db.settings.dashboardDefaultTheme = ledgerDef;
    ctx.globalThis.__xerpDashSessionTheme = '';
    ctx.globalThis.__xerpDashSessionScope = '';
    assert.equal(ctx.getDashTheme(), ledgerDef, `ledger default=${ledgerDef}`);
    const alt = ledgerDef === 'tech' ? 'luxury' : 'tech';
    ctx.setDashTheme(alt);
    assert.equal(ctx.getDashTheme(), alt, 'session switch must apply immediately');
    assert.equal(store.get('dashTheme:u1'), 'tech', 'personal LS must not be overwritten by session override');
    // Simulating fresh reload clears in-memory session override
    ctx.globalThis.__xerpDashSessionTheme = '';
    ctx.globalThis.__xerpDashSessionScope = '';
    assert.equal(ctx.getDashTheme(), ledgerDef, 'reload restores ledger default');
  }

  // 4. Clearing ledger default restores personal LS preference and wipes stale session override
  ctx.setDashTheme('luxury');
  ctx.db.settings.dashboardDefaultTheme = '';
  assert.equal(ctx.getDashTheme(), 'tech');
  assert.equal(ctx.globalThis.__xerpDashSessionTheme, '');
  assert.equal(ctx.globalThis.__xerpDashSessionScope, '');
  assert.ok(renderCount >= 6);
});
