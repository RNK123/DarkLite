import test from 'node:test';
import assert from 'node:assert/strict';

import { DEFAULT_CONFIG, ROLE } from '../../src/core/constants.js';
import { ThemeTransformer, oklabToRgb255Gamut, rgb255ToOklab } from '../../src/core/color-math.js';
import { VarGraph } from '../../src/core/var-graph.js';
import {
  detachSlice,
  scanCssText,
  scanFlatBodySlice,
  DF_COLOR_SCHEME,
  DF_URL,
} from '../../src/core/css-text-parser.js';
import {
  compileCssText,
  createPaletteMap,
  emitPaletteCss,
  recomputePaletteCss,
} from '../../src/core/sheet-text.js';
import { buildBaseCss, buildBasePaletteVarsCss } from '../../src/core/sheet-base-css.js';
import { compileCssomSheet } from '../../src/core/sheet-engine.js';
import { remoteMethods } from '../../src/core/engine-remote.js';
import { sheetMethods } from '../../src/core/engine-sheets.js';
import { DarkLiteEngine } from '../../src/core/engine.js';

function makeMockEngine(overrides = {}) {
  let commitCount = 0;
  const storageMap = new Map();
  let getItemCalls = 0;
  const sessionStorage = {
    getItem(k) {
      getItemCalls++;
      return storageMap.has(k) ? storageMap.get(k) : null;
    },
    setItem(k, v) { storageMap.set(k, String(v)); },
    removeItem(k) { storageMap.delete(k); },
  };
  const win = {
    location: { href: 'https://app.example.com/page', origin: 'https://app.example.com' },
    sessionStorage,
  };
  const engine = {
    active: true,
    mode: 'dynamic',
    useAdopted: true,
    isSubframe: false,
    _forcedColors: false,
    themeHash: 'h1',
    transformer: new ThemeTransformer(DEFAULT_CONFIG),
    varGraph: new VarGraph(),
    win,
    doc: {
      body: null,
      readyState: 'complete',
      styleSheets: [],
      querySelectorAll: () => [],
    },
    remoteRawCache: new Map(),
    remoteInFlight: new Map(),
    prefetchedVeilUrls: new Set(),
    watchedLinks: new WeakSet(),
    failedLinks: new WeakSet(),
    pendingRemoteCount: 0,
    remoteVeilSheet: null,
    remoteVeilTimer: 0,
    _teardownGen: 0,
    orderedEntries: [],
    sheetEntries: new Map(),
    nextSheetId: 1,
    metrics: { sheetsFailed: 0, lastUpdateMs: 0, remoteMs: 0, varsMapped: 0 },
    _lastVarCss: '',
    varSheet: null,
    _sessionDeltaStore: null,
    _makeSheet(css, tag) {
      const s = { css, tag, replaceSync(next) { s.css = next; } };
      return s;
    },
    _commitAdoptedOrder() { commitCount++; },
    _syncBaseLayerName() {},
    _flushVarSheet() {},
    _scheduleUiIconScan() {},
    _recomputeDeltaMetrics() {},
    _emitState() {},
    _syncAllDocumentSheets() { return false; },
    get _commitCount() { return commitCount; },
    get _getItemCalls() { return getItemCalls; },
    ...overrides,
  };
  Object.assign(engine, sheetMethods, remoteMethods, {
    _makeSheet(css, tag) {
      const s = { css, tag, replaceSync(next) { s.css = next; } };
      return s;
    },
    _commitAdoptedOrder() { commitCount++; },
    _syncBaseLayerName() {},
    _flushVarSheet() {},
    _scheduleUiIconScan() {},
    _recomputeDeltaMetrics() {},
    _emitState() {},
    _syncAllDocumentSheets() { return false; },
  }, overrides);
  return engine;
}

test('remote prefetch caches compiledCss and _compileEntry consumes it honoring \\x01 & !hasPriorDelta invariants', async () => {
  const url = 'https://cdn.example.org/app.css';
  let fetchCalls = 0;
  const engine = makeMockEngine({
    async fetchCss(u, hash) {
      fetchCalls++;
      return {
        css: '.box { background: #ffffff; color: #111111; }',
        compiledCss: '.box{background-color:#181a1b;color:#e8e6e3;}',
        hasVars: false,
      };
    },
  });

  await engine._fetchRemoteRaw(url);
  assert.equal(fetchCalls, 1);
  assert.equal(engine._remoteCompiledCache.has(url), true);

  // Case A: no prior delta -> non-\x01 compiledCss is sound and consumed synchronously without recompiling raw CSS
  let compileRawCalled = false;
  const origCompileRaw = engine._compileRemoteRawIntoEntry;
  engine._compileRemoteRawIntoEntry = (...args) => {
    compileRawCalled = true;
    return origCompileRaw.apply(engine, args);
  };

  const secSrc = {
    href: url,
    get cssRules() {
      const e = new Error('blocked');
      e.name = 'SecurityError';
      throw e;
    },
  };
  const entryA = {
    id: 1, src: secSrc, href: url, ruleCount: -1, css: '', cssBytes: 0,
    deltaSheet: null, appendSheet: null, importSheets: [], firstLayer: '',
    crossOrigin: false, cached: false, stats: { totalRules: 0, rewrittenRules: 0, skippedRules: 0 },
  };
  const changedA = engine._compileEntry(entryA, { seen: { bg: false, bgImg: false, shadow: false, textShadow: false, border: false, fill: false, stroke: false } });
  assert.equal(changedA, true);
  assert.equal(compileRawCalled, false);
  assert.equal(entryA.cached, true);
  assert.equal(entryA.deltaSheet.css, '.box{background-color:#181a1b;color:#e8e6e3;}');

  // Case B: hasPriorDelta === true -> non-\x01 compiledCss MUST NOT be consumed (must fall back to raw compile)
  const entryB = {
    id: 2, src: secSrc, href: url, ruleCount: -1, css: '', cssBytes: 0,
    deltaSheet: null, appendSheet: null, importSheets: [], firstLayer: '',
    crossOrigin: false, cached: false, stats: { totalRules: 0, rewrittenRules: 0, skippedRules: 0 },
  };
  engine.orderedEntries = [entryA];
  engine._compileEntry(entryB, { seen: { bg: true, bgImg: false, shadow: false, textShadow: false, border: false, fill: false, stroke: false } });
  assert.equal(compileRawCalled, true);

  // Case C: \x01-prefixed (isAllSeen) compiledCss IS sound even when hasPriorDelta === true
  const url2 = 'https://cdn.example.org/allseen.css';
  engine._setRemoteCompiledCache(url2, 'h1', '\x01.card{background-color:#1a1c1d;}', false);
  const taken = engine._takeRemoteCompiled(url2, 'h1', true);
  assert.equal(taken, '.card{background-color:#1a1c1d;}');
  assert.equal(engine._takeRemoteCompiled(url2, 'other-hash', true), null);
});

test('remoteRawCache enforces 2 MB LRU bound and entry.css drops large non-var remote deltas when useAdopted', () => {
  const engine = makeMockEngine();
  const chunk = 'a'.repeat(900 * 1024); // 900 KB
  engine._setRemoteRawCache('https://cdn.example.org/1.css', chunk);
  engine._setRemoteRawCache('https://cdn.example.org/2.css', chunk);
  // Touch 1.css so 2.css becomes LRU
  assert.equal(engine._getRemoteRawCache('https://cdn.example.org/1.css'), chunk);
  engine._setRemoteRawCache('https://cdn.example.org/3.css', chunk);

  assert.equal(engine.remoteRawCache.has('https://cdn.example.org/2.css'), false);
  assert.equal(engine.remoteRawCache.has('https://cdn.example.org/1.css'), true);
  assert.equal(engine.remoteRawCache.has('https://cdn.example.org/3.css'), true);
  assert.ok(engine._remoteRawBytes <= 2 * 1024 * 1024);

  // Large non-var remote sheet clears entry.css when useAdopted === true
  const bigRules = [];
  for (let i = 0; i < 600; i++) bigRules.push(`.r-${i}{background-color:#ffffff;color:#111111;}`);
  const entryNoVar = {
    id: 1, src: { media: null }, href: 'https://cdn.example.org/big.css',
    css: '', cssBytes: 0, deltaSheet: null, importSheets: [], firstLayer: '',
    stats: { totalRules: 0, rewrittenRules: 0, skippedRules: 0 },
  };
  engine._compileRemoteRawIntoEntry(entryNoVar, entryNoVar.href, bigRules.join('\n'), 'h1');
  assert.ok(entryNoVar.cssBytes > 16384);
  assert.equal(entryNoVar.hasVars, false);
  assert.equal(entryNoVar.css, '');

  // Large var-defining remote sheet RETAINS entry.css so _refreshCachedRemoteVars() works
  const entryWithVar = {
    id: 2, src: { media: null }, href: 'https://cdn.example.org/big-vars.css',
    css: '', cssBytes: 0, deltaSheet: null, importSheets: [], firstLayer: '',
    stats: { totalRules: 0, rewrittenRules: 0, skippedRules: 0 },
  };
  engine._compileRemoteRawIntoEntry(entryWithVar, entryWithVar.href, `:root{--brand:#ffffff;}\n${bigRules.join('\n')}`, 'h1');
  assert.ok(entryWithVar.cssBytes > 16384);
  assert.equal(entryWithVar.hasVars, true);
  assert.equal(entryWithVar.css.length, entryWithVar.cssBytes);
});

test('_prefetchPendingLinks and _queueCrossOriginImports batch _commitAdoptedOrder to once per call', () => {
  const mkLink = (href) => ({
    href,
    disabled: false,
    sheet: null,
    isConnected: true,
    getAttribute: () => '',
    addEventListener() {},
  });
  const links = [
    mkLink('https://cdn.example.org/a.css'),
    mkLink('https://cdn.example.org/b.css'),
    mkLink('https://cdn.example.org/c.css'),
  ];
  const engine = makeMockEngine({
    doc: { body: null, readyState: 'loading', styleSheets: [], querySelectorAll: () => links },
    fetchCss: () => new Promise(() => {}), // keep pending
  });

  engine._prefetchPendingLinks();
  assert.equal(engine._commitCount, 1);

  const entry = { id: 1, importSheets: [], stats: { totalRules: 0, rewrittenRules: 0, skippedRules: 0 } };
  engine._queueCrossOriginImports(entry, [
    { url: 'https://cdn.example.org/i1.css', wrappers: [] },
    { url: 'https://cdn.example.org/i2.css', wrappers: [] },
    { url: 'https://cdn.example.org/i3.css', wrappers: [] },
  ]);
  assert.equal(engine._commitCount, 2);
});

test('_readStorageDeltaStore reads sessionStorage once on cold init and reuses in-memory store', () => {
  const engine = makeMockEngine();
  engine.win.sessionStorage.setItem('__dl_xc_v2__', JSON.stringify({ 'h1|https://cdn.example.org/a.css': { css: '.a{color:#eee;}', v: '', hv: false } }));

  const first = engine._readSessionRemoteDelta('https://cdn.example.org/a.css', 'h1');
  const second = engine._readSessionRemoteDelta('https://cdn.example.org/a.css', 'h1');
  const third = engine._readSessionRemoteDelta('https://cdn.example.org/missing.css', 'h1');

  assert.equal(first.css, '.a{color:#eee;}');
  assert.equal(second.css, '.a{color:#eee;}');
  assert.equal(third, null);
  assert.equal(engine._getItemCalls, 1);
});

test('VarGraph incremental emit caches transforms, invalidates on theme/realMask change, and prunes propagated roles on clearSheet', () => {
  const vg = new VarGraph();
  const tr1 = new ThemeTransformer(DEFAULT_CONFIG);
  const tr2 = new ThemeTransformer({ ...DEFAULT_CONFIG, brightness: 112, contrast: 108 });

  // Diamond dependency graph: --top -> (--left, --right) -> --leaf
  vg.addDef(1, ':root', [], '--leaf', '#ffffff', false);
  vg.addDef(1, ':root', [], '--left', 'var(--leaf)', false);
  vg.addDef(1, ':root', [], '--right', 'var(--leaf)', false);
  vg.addDef(1, ':root', [], '--top', 'var(--left)', false);
  vg.addDef(1, '.alt', [], '--top', 'var(--right)', false);
  vg.addUse('--top', ROLE.BG);

  const css1 = vg.emitCss(tr1);
  assert.match(css1, /--_dl-b-leaf:/);
  assert.match(css1, /--_dl-b-top:var\(--_dl-b-left/);

  // Incremental emit with new var should reuse cached def._sDecl for unchanged vars
  const leafDef = vg.defs.get('--leaf')[0];
  const prevGen = leafDef._sGen;
  vg.addDef(2, ':root', [], '--extra', '#111111', false);
  vg.addUse('--extra', ROLE.TEXT);
  const css2 = vg.emitCss(tr1);
  assert.equal(leafDef._sGen, prevGen);
  assert.match(css2, /--_dl-t-extra:/);

  // Theme hash change invalidates cache and emits updated color
  const cssTheme2 = vg.emitCss(tr2);
  assert.notEqual(leafDef._sGen, prevGen);
  assert.notEqual(cssTheme2, css2);

  // Multi-def realMask change: `--maybe: none` should NOT emit alone, SHOULD emit once a real color def is added
  vg.addDef(3, ':root', [], '--maybe', 'none', false);
  vg.addUse('--maybe', ROLE.SHADOW);
  let cssMaybe = vg.emitCss(tr1);
  assert.doesNotMatch(cssMaybe, /--_dl-s-maybe:/);
  vg.addDef(3, '.card', [], '--maybe', '0 2px 4px rgba(0,0,0,0.2)', false);
  cssMaybe = vg.emitCss(tr1);
  assert.match(cssMaybe, /--_dl-s-maybe:none/);

  // clearSheet(1) prunes propagated roles (--leaf/--left/--right) while keeping direct addUse (--top)
  vg.clearSheet(1);
  assert.equal(vg.roles.has('--leaf'), false);
  assert.equal(vg.roles.has('--top'), true);
});

test('detachSlice preserves exact content and scanFlatBodySlice records DF_COLOR_SCHEME & DF_URL flags', () => {
  const big = 'x'.repeat(1000) + 'background-color: #ffffff; color: #111111;';
  const slice = big.slice(1000);
  const detached = detachSlice(slice);
  assert.equal(detached, slice);
  assert.equal(detachSlice('short'), 'short');

  const r1 = scanFlatBodySlice('color-scheme: light; color: #111;', 0, 33, null, null);
  assert.ok((r1.dFlags & DF_COLOR_SCHEME) !== 0);
  assert.equal((r1.dFlags & DF_URL), 0);

  const r2 = scanFlatBodySlice('background-image: url(icon.png);', 0, 32, null, null);
  assert.ok((r2.dFlags & DF_URL) !== 0);
  assert.equal((r2.dFlags & DF_COLOR_SCHEME), 0);
});

test('oklabToRgb255Gamut (hoisted evalOkLabChroma) matches exact round-trip & out-of-gamut clipping', () => {
  const samples = [
    [0, 0, 0],
    [255, 255, 255],
    [255, 102, 0],
    [9, 105, 218],
    [24, 26, 27],
    [232, 230, 227],
  ];
  for (const [r, g, b] of samples) {
    const [L, a, ob] = rgb255ToOklab(r, g, b);
    const [rr, gg, bb] = oklabToRgb255Gamut(L, a, ob);
    assert.ok(Math.abs(rr - r) <= 1 && Math.abs(gg - g) <= 1 && Math.abs(bb - b) <= 1);
  }
  // Out-of-gamut high-chroma point must binary-search cleanly into [0..255]
  const clipped = oklabToRgb255Gamut(0.75, 0.35, 0.25);
  for (const ch of clipped) {
    assert.ok(Number.isFinite(ch) && ch >= 0 && ch <= 255);
  }
});

test('CSSOM fast path handles initial/currentcolor inline and resumes from i on empty pending shorthand without re-reading 0..i-1', () => {
  const tr = new ThemeTransformer(DEFAULT_CONFIG);
  const vg = new VarGraph();
  const readCounts = {};
  const makeMockStyle = (entries) => {
    const map = new Map(entries);
    const props = entries.map(([k]) => k);
    const st = {
      length: props.length,
      getPropertyValue(p) {
        readCounts[p] = (readCounts[p] || 0) + 1;
        return map.has(p) ? map.get(p) : '';
      },
      getPropertyPriority() { return ''; },
    };
    props.forEach((p, idx) => { st[idx] = p; });
    return st;
  };

  // Rule 1: hits `initial` on background-color after `color` -> should NOT re-read `color`!
  const style1 = makeMockStyle([
    ['color', '#111111'],
    ['background-color', 'initial'],
    ['outline-color', 'currentcolor'],
    ['outline-style', 'none'],
  ]);
  const sheet = {
    cssRules: [
      { type: 1, selectorText: '.reset', style: style1 },
    ],
  };
  const res = compileCssomSheet(sheet, 1, tr, vg, { seen: { bg: true, bgImg: false, shadow: false, textShadow: false, border: false, fill: false, stroke: false } });
  assert.equal(readCounts['color'], 1);
  assert.match(res.css, /\.reset\{color:[^;]+;background-color:transparent;\}/);
  assert.doesNotMatch(res.css, /outline-color/);
});

test('fast-segment flat scanner matches AST compiler byte-for-byte across quotes, comments, @media, @keyframes, nesting, and tricky selectors', () => {
  const trickyCss = [
    '.layout-only { display: flex; margin: 0; padding: 8px; width: 100px; height: 40px; }',
    '.a { background-color: #ffffff; color: #111111; border: 1px solid #e5e7eb; }',
    '; } .after-stray { color: #222222; }',
    'input[data-x="a{b}c"] { background: #f9fafb; color: #1f2937; }',
    '.quoted-val { content: "hello } world"; background-color: #ffffff; }',
    '/* comment with { color: #000; } */ .after-cm { color: #333333; }',
    '.with-cm /* inline */ { background-color: #eeeeee; }',
    '.nested { color: #111111; .child { background-color: #ffffff; } }',
    '@media (min-width: 768px) { .m-layout { gap: 4px; } .m-col { background-color: #fafafa; box-shadow: 0 2px 6px rgba(0,0,0,0.1); } }',
    '@keyframes pulse { from { background-color: #ffffff; } to { background-color: #f3f4f6; } }',
    '.tail-1 { color: #444444; } .tail-2 { display: grid; } .tail-3 { border-color: #dddddd; }',
  ].join('\n');

  const trStream = new ThemeTransformer(DEFAULT_CONFIG);
  const vgStream = new VarGraph();
  const resStream = compileCssText(trickyCss, 1, trStream, vgStream, { smartIcons: true });

  const trAst = new ThemeTransformer(DEFAULT_CONFIG);
  const vgAst = new VarGraph();
  const scanned = scanCssText(trickyCss);
  const resAst = compileCssText(trickyCss, 1, trAst, vgAst, { smartIcons: true }, '', scanned);

  assert.equal(resStream.css, resAst.css);
  assert.match(resStream.css, /\.a\{/);
  assert.match(resStream.css, /\.after-stray\{/);
  assert.match(resStream.css, /input\[data-x="a\{b\}c"\]\{/);
  assert.match(resStream.css, /\.nested\{/);
  assert.match(resStream.css, /@keyframes pulse/);
  assert.doesNotMatch(resStream.css, /\.layout-only/);
  assert.doesNotMatch(resStream.css, /\.m-layout/);
});

test('buildBaseCss palette var mode keeps literal default, stays invariant across theme sliders, and reacts to structural options', () => {
  const tr1 = new ThemeTransformer(DEFAULT_CONFIG);
  const tr2 = new ThemeTransformer({ ...DEFAULT_CONFIG, preset: 'sepia', brightness: 108, contrast: 106, sepia: 30 });

  // Default mode (no opts) keeps exact literal colors
  const lit1 = buildBaseCss(tr1, DEFAULT_CONFIG, '', '', false, false, '');
  const lit2 = buildBaseCss(tr2, { ...DEFAULT_CONFIG, sepia: 30 }, '', '', false, false, '');
  assert.doesNotMatch(lit1, /var\(--_dl-bg\)/);
  assert.notEqual(lit1, lit2);

  // Opt-in palette var mode: identical baseSheet CSS string across pure color/slider/preset changes!
  const var1 = buildBaseCss(tr1, DEFAULT_CONFIG, '', '', false, false, '', { usePaletteVars: true });
  const var2 = buildBaseCss(tr2, { ...DEFAULT_CONFIG, preset: 'sepia', brightness: 108, contrast: 106, sepia: 30 }, '', '', false, false, '', { usePaletteVars: true });
  assert.match(var1, /var\(--_dl-bg\)/);
  assert.match(var1, /var\(--_dl-fg\)/);
  assert.match(var1, /var\(--_dl-sel\)/);
  assert.equal(var1, var2, 'baseSheet structural CSS must stay identical across color/slider/preset changes');

  // Structural changes (imageDim, smartIcons, baseLayerName, customCss) MUST change baseCss
  assert.notEqual(var1, buildBaseCss(tr1, { ...DEFAULT_CONFIG, imageDim: 80 }, '', '', false, false, '', { usePaletteVars: true }));
  assert.notEqual(var1, buildBaseCss(tr1, { ...DEFAULT_CONFIG, smartIcons: false }, '', '', false, false, '', { usePaletteVars: true }));
  assert.notEqual(var1, buildBaseCss(tr1, DEFAULT_CONFIG, '', '', false, false, 'base', { usePaletteVars: true }));
  assert.notEqual(var1, buildBaseCss(tr1, DEFAULT_CONFIG, '', '.x{color:red}', false, false, '', { usePaletteVars: true }));

  // buildBasePaletteVarsCss emits all 11 theme vars and updates on retheme
  const pal1 = buildBasePaletteVarsCss(tr1);
  const pal2 = buildBasePaletteVarsCss(tr2);
  for (const v of ['--_dl-bg:', '--_dl-fg:', '--_dl-surf:', '--_dl-elev:', '--_dl-bd:', '--_dl-link:', '--_dl-vis:', '--_dl-muted:', '--_dl-ph:', '--_dl-mark:', '--_dl-sel:']) {
    assert.ok(pal1.includes(v), `missing ${v}`);
  }
  assert.notEqual(pal1, pal2);
});

test('paletteMap hoists repeated declarations, preserves !important & var(), skips @keyframes, and invalidates cleanly on preset polarity change', () => {
  const css = [
    ':root { --bg: #ffffff; --fg: #1f2937; }',
    '.a { background-color: #ffffff; color: #111111 !important; border: 1px solid #e5e7eb; }',
    '.b { background-color: #ffffff; color: #111111; border: 1px solid #e5e7eb; }',
    '.v { background-color: var(--bg); color: var(--fg); }',
    '@media (min-width: 768px) { .c { background: linear-gradient(90deg, #fff, #f3f4f6); box-shadow: 0 2px 6px rgba(0,0,0,0.1); } }',
  ].join('\n');

  const tr1 = new ThemeTransformer(DEFAULT_CONFIG);
  const pal = createPaletteMap();
  const cold = compileCssText(css, 1, tr1, new VarGraph(), { smartIcons: true, paletteMap: pal });
  assert.equal(pal.hasUntracked, false);
  assert.ok(pal.entries.length >= 4);
  assert.match(cold.css, /color:var\(--_dl-p\d+\)!important;/);
  assert.match(cold.css, /var\(--_dl-b-bg/);
  assert.ok(pal.varUses.has('--bg'));

  // Helper to resolve all var(--_dl-pK) back to literals and compare against direct compileCssText
  const resolvePalette = (deltaCss, palCss) => {
    const map = new Map();
    for (const m of palCss.matchAll(/(--_dl-p\d+):([^;]+);/g)) map.set(m[1], m[2]);
    return deltaCss.replace(/var\((--_dl-p\d+)\)/g, (_, k) => map.get(k) || `var(${k})`);
  };

  // Cold parity
  const raw1 = compileCssText(css, 1, new ThemeTransformer(DEFAULT_CONFIG), new VarGraph(), { smartIcons: true });
  assert.equal(resolvePalette(cold.css, emitPaletteCss(pal)), raw1.css);

  // Slider drag retheme parity (0 deltaSheet rebuild!)
  const cfg2 = { ...DEFAULT_CONFIG, brightness: 108, contrast: 106, sepia: 10 };
  const tr2 = new ThemeTransformer(cfg2);
  const palCss2 = recomputePaletteCss(pal, tr2, { smartIcons: true });
  assert.ok(palCss2 !== null && palCss2.includes('--_dl-p0:'));
  const raw2 = compileCssText(css, 1, new ThemeTransformer(cfg2), new VarGraph(), { smartIcons: true });
  assert.equal(resolvePalette(cold.css, palCss2), raw2.css);

  // Preset switch parity across ALL presets (OLED, Sepia, Grayscale, High-Contrast) including dark & chromatic colors
  const cssMulti = '.panel { background-color: #181a1b; color: #e8e6e3; } .card { background-color: #ffffff; color: #0969da; border: 1px solid #d0d7de; }';
  const palMulti = createPaletteMap();
  const coldMulti = compileCssText(cssMulti, 2, new ThemeTransformer(DEFAULT_CONFIG), new VarGraph(), { smartIcons: true, paletteMap: palMulti });
  for (const presetCfg of [
    { ...DEFAULT_CONFIG, preset: 'oled' },
    { ...DEFAULT_CONFIG, preset: 'sepia', sepia: 40, brightness: 110 },
    { ...DEFAULT_CONFIG, preset: 'grayscale', grayscale: 100 },
    { ...DEFAULT_CONFIG, preset: 'high-contrast', contrast: 115 },
  ]) {
    const trP = new ThemeTransformer(presetCfg);
    const palCssP = recomputePaletteCss(palMulti, trP, { smartIcons: true });
    assert.ok(palCssP !== null, `preset ${presetCfg.preset} should recompute via palette vars`);
    const rawP = compileCssText(cssMulti, 2, new ThemeTransformer(presetCfg), new VarGraph(), { smartIcons: true });
    assert.equal(resolvePalette(coldMulti.css, palCssP), rawP.css, `exact byte parity for preset ${presetCfg.preset}`);
  }
  // Soundness guard: if a previously skipped static color transforms under a new theme, recomputePaletteCss returns null
  palMulti.skipped.push(['background-color', '#181a1b', 0, 0]);
  assert.equal(recomputePaletteCss(palMulti, new ThemeTransformer({ ...DEFAULT_CONFIG, preset: 'sepia', sepia: 40 }), { smartIcons: true }), null);

  // @keyframes with color frames marks hasUntracked = true so live retheme rebuilds keyframes accurately
  const palKf = createPaletteMap();
  compileCssText('@keyframes pulse { from { background-color: #ffffff; } to { background-color: #eeeeee; } } .x { color: #111; }', 3, new ThemeTransformer(DEFAULT_CONFIG), new VarGraph(), { smartIcons: true, paletteMap: palKf });
  assert.equal(palKf.hasUntracked, true);
  assert.equal(recomputePaletteCss(palKf, tr2, { smartIcons: true }), null);
});

test('engine-sheets reuses large deltaSheet with 0 replaceSync on live retheme, replays varGraph, updates tail, and invalidates on deleteRule', () => {
  const bigRules = [':root { --brand: #ffffff; }'];
  for (let i = 0; i < 900; i++) {
    bigRules.push(`.k${i}{background-color:#ffffff;color:#111111;border-color:var(--brand);}`);
  }
  const initialCss = bigRules.join('\n');
  assert.ok(initialCss.length >= 32768);
  const owner = { tagName: 'STYLE', textContent: initialCss };
  const mockRules = new Array(901).fill(0).map((_, idx) => ({
    type: 1,
    selectorText: idx === 0 ? ':root' : `.k${idx - 1}`,
    style: { length: 0, getPropertyValue: () => '', getPropertyPriority: () => '' },
  }));
  const src = { ownerNode: owner, cssRules: mockRules };

  let deltaReplaceCalls = 0;
  const engine = makeMockEngine({
    doc: { body: null, readyState: 'complete', styleSheets: [src], querySelectorAll: () => [] },
    dirtyStyleNodes: new WeakSet(),
    dirtyCssomSheets: new Set(),
    watchedStyleNodes: new WeakSet(),
    _watchStyleNode() {},
    varSheet: { css: '', replaceSync(next) { this.css = next; } },
    _lastVarCss: '',
    _makeSheet(css, tag) {
      const s = {
        css,
        tag,
        replaceSync(next) {
          if (tag && tag.startsWith('s')) deltaReplaceCalls++;
          s.css = next;
        },
      };
      return s;
    },
  });
  engine._syncAllDocumentSheets = sheetMethods._syncAllDocumentSheets;
  engine._flushVarSheet = sheetMethods._flushVarSheet;

  // Cold init: builds palette-mapped deltaSheet + varSheet
  engine._syncAllDocumentSheets();
  engine._flushVarSheet(true);
  const coldEntry = engine.sheetEntries.get(src);
  assert.ok(coldEntry && coldEntry.deltaSheet);
  assert.match(coldEntry.deltaSheet.css, /var\(--_dl-p0\)/);
  assert.match(engine.varSheet.css, /--_dl-bg:/);
  assert.match(engine.varSheet.css, /--_dl-p0:/);
  assert.match(engine.varSheet.css, /--_dl-r-brand:/);
  const coldVarCss = engine.varSheet.css;

  // Simulate CSSOM insertRule tail appended after cold init
  mockRules.push({
    type: 1,
    selectorText: '.tail-added',
    style: {
      length: 1,
      0: 'color',
      getPropertyValue: (p) => (p === 'color' ? '#222222' : ''),
      getPropertyPriority: () => '',
    },
  });

  // Live theme slider retheme (same as engine.js): MUST hit 0-deltaReplaceSync fast path!
  engine._reusableSheets = new Map([[src, {
    deltaSheet: coldEntry.deltaSheet,
    appendSheet: coldEntry.appendSheet,
    textHash: coldEntry.textHash,
    ruleCount: coldEntry.ruleCount,
    baseRuleCount: coldEntry._baseRuleCount,
  }]]);
  engine.transformer = new ThemeTransformer({ ...DEFAULT_CONFIG, brightness: 108, contrast: 106 });
  engine.varGraph.reset();
  engine.sheetEntries.clear();
  engine.orderedEntries = [];
  engine.nextSheetId = 1;
  engine._isRetheming = true;
  engine._syncAllDocumentSheets();
  engine._isRetheming = false;
  engine._reusableSheets = null;
  engine._flushVarSheet(true);

  const reEntry = engine.sheetEntries.get(src);
  assert.equal(deltaReplaceCalls, 0, 'live slider retheme must NOT call deltaSheet.replaceSync()');
  assert.equal(reEntry.deltaSheet, coldEntry.deltaSheet);
  assert.notEqual(engine.varSheet.css, coldVarCss);
  assert.match(engine.varSheet.css, /--_dl-p0:/);
  assert.match(engine.varSheet.css, /--_dl-r-brand:/, 'retheme must replay varGraph defs & uses');
  assert.ok(reEntry.appendSheet && reEntry.appendSheet.css.includes('.tail-added'), 'tail CSSOM rule must compile into appendSheet');

  // CSSOM deleteRule invalidates _sheetPaletteCache cleanly
  src.cssRules = [{
    type: 1,
    selectorText: '.after-delete',
    style: { length: 1, 0: 'color', getPropertyValue: () => '#222222', getPropertyPriority: () => '' },
  }];
  engine.dirtyCssomSheets.add(src);
  engine._syncAllDocumentSheets();
  assert.match(engine.sheetEntries.get(src).deltaSheet.css, /\.after-delete/);
});

test('engine-sheets defers hashString & textContent read on cold init of small <style> until dirtyStyleNodes fires', () => {
  let textReads = 0;
  let currentCss = '.sm { color: #111111; }';
  let currentColor = '#111111';
  const owner = {
    tagName: 'STYLE',
    get textContent() {
      textReads++;
      return currentCss;
    },
  };
  const src = {
    ownerNode: owner,
    cssRules: [{
      type: 1,
      selectorText: '.sm',
      style: {
        length: 1,
        0: 'color',
        getPropertyValue: (p) => (p === 'color' ? currentColor : ''),
        getPropertyPriority: () => '',
      },
    }],
  };
  const engine = makeMockEngine({
    doc: { body: null, readyState: 'complete', styleSheets: [src], querySelectorAll: () => [] },
    dirtyStyleNodes: new WeakSet(),
    dirtyCssomSheets: new Set(),
    watchedStyleNodes: new WeakSet(),
    _watchStyleNode() {},
  });
  engine._syncAllDocumentSheets = sheetMethods._syncAllDocumentSheets;

  // Cold init: small <style> (< 40 rules / < 4 KB) skips textContent read & hashString completely!
  engine._syncAllDocumentSheets();
  const entry = engine.sheetEntries.get(src);
  assert.equal(textReads, 0, 'cold init of small <style> must not read textContent or hashString');
  assert.equal(entry.textHash, '');
  const initialDelta = entry.deltaSheet.css;
  assert.match(initialDelta, /\.sm\{color:/);

  // Idle re-sync: still 0 textContent reads
  assert.equal(engine._syncAllDocumentSheets(), false);
  assert.equal(textReads, 0);

  // Mutation fires dirtyStyleNodes (even with same ruleCount = 1!): computes textHash and recompiles!
  currentCss = '.sm { color: #0055cc; }';
  currentColor = '#0055cc';
  engine.dirtyStyleNodes.add(owner);
  assert.equal(engine._syncAllDocumentSheets(), true);
  assert.equal(textReads, 1);
  assert.ok(entry.textHash.length > 0);
  const updatedDelta = entry.deltaSheet.css;
  assert.notEqual(updatedDelta, initialDelta);

  // No-op dirtyStyleNodes with identical textContent compares textHash and skips recompile
  engine.dirtyStyleNodes.add(owner);
  assert.equal(engine._syncAllDocumentSheets(), false);
  assert.equal(textReads, 2);
});

test('disable() -> re-enable with same theme on 0-var page still emits --_dl-bg..--_dl-sel in varSheet', () => {
  const tr = new ThemeTransformer(DEFAULT_CONFIG);
  const engine = makeMockEngine({
    transformer: tr,
    themeHash: tr.hash,
    varSheet: { css: '', tag: 'vars', replaceSync(next) { this.css = next; } },
    _lastVarCss: undefined,
    _lastVarThemeKey: '',
    _lastVarGraphCss: '',
    _flushVarSheet: sheetMethods._flushVarSheet,
    _clearNoTransCleanup() {},
    pendingInlineNodes: [],
    pendingAttrNodes: [],
    pendingShadowRoots: [],
    dirtyCssomSheets: new Set(),
    childEngines: new Map(),
    _getOwnedDocSheets: () => [],
    _detachDocumentSheets() {},
    shadowRefs: new Set(),
    _shadowAttachCache: new Map(),
    shadowDeltaCache: new Map(),
  });

  // First enable with 0 author CSS vars
  engine._flushVarSheet(true);
  assert.match(engine.varSheet.css, /--_dl-bg:/);
  assert.match(engine.varSheet.css, /--_dl-sel:/);
  assert.equal(engine._lastVarGraphCss, '');

  // Simulate disable() -> _teardownDynamic()
  DarkLiteEngine.prototype._teardownDynamic.call(engine);
  assert.equal(engine.varSheet, null);
  assert.equal(engine._lastVarCss, undefined);
  assert.equal(engine._lastVarThemeKey, '');
  assert.equal(engine._lastVarGraphCss, '');

  // Re-enable with the EXACT same theme (0 author CSS vars, varGraph.dirty === false)
  engine.transformer = new ThemeTransformer(DEFAULT_CONFIG);
  engine.themeHash = engine.transformer.hash;
  engine.varSheet = engine._makeSheet('', 'vars');
  engine._lastVarCss = undefined;
  engine._lastVarThemeKey = '';
  engine._lastVarGraphCss = '';

  engine._flushVarSheet(true);
  assert.match(engine.varSheet.css, /--_dl-bg:/, 'varSheet must emit --_dl-bg after disable -> re-enable with same theme');
  assert.match(engine.varSheet.css, /--_dl-sel:/, 'varSheet must emit --_dl-sel after disable -> re-enable with same theme');
});

test('cross-origin remote sheet with vars preserves base & sheet paletteCss in varSheet and keeps _lastVarGraphCss clean', () => {
  const tr = new ThemeTransformer(DEFAULT_CONFIG);
  const engine = makeMockEngine({
    transformer: tr,
    themeHash: tr.hash,
    varSheet: { css: '', tag: 'vars', replaceSync(next) { this.css = next; } },
    _lastVarCss: undefined,
    _lastVarThemeKey: '',
    _lastVarGraphCss: '',
    _flushVarSheet: sheetMethods._flushVarSheet,
  });
  // Existing same-origin sheet with paletteCss
  const localEntry = {
    id: 1,
    crossOrigin: false,
    paletteCss: ':root{--_dl-p0:#222426;}',
    css: '',
    cssBytes: 0,
  };
  const remoteEntry = {
    id: 2,
    src: { media: null },
    href: 'https://cdn.example.org/theme-vars.css',
    crossOrigin: true,
    cached: false,
    hasVars: false,
    css: '',
    cssBytes: 0,
    deltaSheet: null,
    importSheets: [],
    firstLayer: '',
    stats: { totalRules: 0, rewrittenRules: 0, skippedRules: 0 },
  };
  engine.orderedEntries = [localEntry, remoteEntry];

  // Initial flush emits base palette + local sheet paletteCss
  engine._flushVarSheet(true);
  assert.match(engine.varSheet.css, /--_dl-bg:/);
  assert.match(engine.varSheet.css, /--_dl-p0:#222426;/);

  // Compile cross-origin remote sheet that defines & uses a CSS var
  const raw = ':root { --brand-bg: #ffffff; } .hero { background-color: var(--brand-bg); }';
  engine._compileRemoteRawIntoEntry(remoteEntry, remoteEntry.href, raw, tr.hash);

  // varSheet must still contain base palette vars, local paletteCss, AND the remote varGraph var
  assert.match(engine.varSheet.css, /--_dl-bg:/, 'remote var compile must not wipe --_dl-bg');
  assert.match(engine.varSheet.css, /--_dl-sel:/, 'remote var compile must not wipe --_dl-sel');
  assert.match(engine.varSheet.css, /--_dl-p0:#222426;/, 'remote var compile must not wipe entry.paletteCss');
  assert.match(engine.varSheet.css, /--_dl-b-brand-bg:/, 'remote var compile must emit varGraph var');

  // _lastVarGraphCss and persisted sessionStorage record must contain ONLY varGraph CSS (no base/sheet palette vars)
  assert.match(engine._lastVarGraphCss, /--_dl-b-brand-bg:/);
  assert.doesNotMatch(engine._lastVarGraphCss, /--_dl-bg:/);
  assert.doesNotMatch(engine._lastVarGraphCss, /--_dl-p0:/);

  const persisted = engine._readSessionRemoteDelta(remoteEntry.href, tr.hash);
  assert.ok(persisted && persisted.hv);
  assert.match(persisted.v, /--_dl-b-brand-bg:/);
  assert.doesNotMatch(persisted.v, /--_dl-bg:/);
  assert.doesNotMatch(persisted.v, /--_dl-p0:/);

  // _refreshCachedRemoteVars() also persists only _lastVarGraphCss
  engine._refreshCachedRemoteVars();
  const refreshed = engine._readSessionRemoteDelta(remoteEntry.href, tr.hash);
  assert.match(refreshed.v, /--_dl-b-brand-bg:/);
  assert.doesNotMatch(refreshed.v, /--_dl-bg:/);
  assert.doesNotMatch(refreshed.v, /--_dl-p0:/);
});
