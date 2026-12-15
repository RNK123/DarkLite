import test from 'node:test';
import assert from 'node:assert/strict';

import { DEFAULT_CONFIG, ROLE } from '../../src/core/constants.js';
import { ThemeTransformer, oklabToRgb255Gamut, rgb255ToOklab } from '../../src/core/color-math.js';
import { VarGraph } from '../../src/core/var-graph.js';
import {
  detachSlice,
  scanFlatBodySlice,
  DF_COLOR_SCHEME,
  DF_URL,
} from '../../src/core/css-text-parser.js';
import { compileCssText } from '../../src/core/sheet-text.js';
import { compileCssomSheet } from '../../src/core/sheet-engine.js';
import { remoteMethods } from '../../src/core/engine-remote.js';
import { sheetMethods } from '../../src/core/engine-sheets.js';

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

test('flatTemplate re-theme produces exact CSS & VarCSS parity with raw compileCssText', () => {
  const css = [
    ':root { --bg: #ffffff; --fg: #1f2937; --sp: 8px; }',
    '.a { background-color: var(--bg); color: var(--fg); border: 1px solid #e5e7eb; }',
    '.b { background-color: var(--bg); color: var(--fg); border: 1px solid #e5e7eb; }',
    '@media (min-width: 768px) { .c { background: linear-gradient(90deg, #fff, #f3f4f6); box-shadow: 0 2px 6px rgba(0,0,0,0.1); } }',
  ].join('\n');

  const tr1 = new ThemeTransformer(DEFAULT_CONFIG);
  const vg1 = new VarGraph();
  const cold = compileCssText(css, 1, tr1, vg1, { smartIcons: true, buildTemplate: true });
  assert.ok(cold.flatTemplate && cold.flatTemplate.isFlatTemplate);

  const cfg2 = { ...DEFAULT_CONFIG, brightness: 108, contrast: 106, sepia: 10 };
  const trRaw = new ThemeTransformer(cfg2);
  const vgRaw = new VarGraph();
  const resRaw = compileCssText(css, 1, trRaw, vgRaw, { smartIcons: true });
  const vRaw = vgRaw.emitCss(trRaw, { smartIcons: true });

  const trTpl = new ThemeTransformer(cfg2);
  const vgTpl = new VarGraph();
  const resTpl = compileCssText('', 1, trTpl, vgTpl, { smartIcons: true }, '', cold.flatTemplate);
  const vTpl = vgTpl.emitCss(trTpl, { smartIcons: true });

  assert.equal(resTpl.css, resRaw.css);
  assert.equal(vTpl, vRaw);
});

test('flatTemplate records cross-sheet sharedBodyCache===false hits for live re-theme and disables on keyframes', () => {
  const tr1 = new ThemeTransformer(DEFAULT_CONFIG);
  const vg1 = new VarGraph();
  // Sheet 1 seeds tr1._rawBodyCache with `background-color:#181a1b;` => false (already dark on Default theme)
  compileCssText('.seed { background-color:#181a1b; }', 1, tr1, vg1, { smartIcons: true });

  // Sheet 2 builds flatTemplate and hits sharedBodyCache === false for the same body
  const css2 = '.panel { background-color:#181a1b; } .card { background-color:#ffffff; color:#111111; }';
  const cold = compileCssText(css2, 2, tr1, new VarGraph(), { smartIcons: true, buildTemplate: true });
  assert.ok(cold.flatTemplate && cold.flatTemplate.isFlatTemplate);

  // Live re-theme to Sepia/High-Contrast where #181a1b DOES change
  const cfg2 = { ...DEFAULT_CONFIG, preset: 'sepia', sepia: 40, brightness: 110 };
  const trRaw = new ThemeTransformer(cfg2);
  const resRaw = compileCssText(css2, 2, trRaw, new VarGraph(), { smartIcons: true });
  const trTpl = new ThemeTransformer(cfg2);
  const resTpl = compileCssText('', 2, trTpl, new VarGraph(), { smartIcons: true }, '', cold.flatTemplate);
  assert.equal(resTpl.css, resRaw.css, 'flatTemplate must preserve cross-sheet sharedBodyCache===false rules on re-theme');

  // Keyframes with frames.length > 0 must disable flatTemplate even when no delta is emitted on Default theme
  const kfCss = '@keyframes pulse { from { background-color: #181a1b; } to { background-color: #181a1b; } } .x { color: #111; }';
  const kfRes = compileCssText(kfCss, 3, new ThemeTransformer(DEFAULT_CONFIG), new VarGraph(), { smartIcons: true, buildTemplate: true });
  assert.equal(kfRes.flatTemplate, null, 'keyframes with frames must disable flatTemplate');
});

test('engine-sheets invalidates _styleTemplateCache when dirtyCssomSheets triggers forceFull', () => {
  const bigRules = [];
  for (let i = 0; i < 900; i++) bigRules.push(`.k${i}{background-color:#ffffff;color:#111111;}`);
  const initialCss = bigRules.join('\n');
  const owner = { tagName: 'STYLE', textContent: initialCss };
  const src = {
    ownerNode: owner,
    cssRules: [{ type: 1, selectorText: '.after-delete', style: { length: 1, 0: 'color', getPropertyValue: () => '#222222', getPropertyPriority: () => '' } }],
  };
  const engine = makeMockEngine({
    doc: { body: null, readyState: 'complete', styleSheets: [src], querySelectorAll: () => [] },
    dirtyStyleNodes: new WeakSet(),
    dirtyCssomSheets: new Set(),
    watchedStyleNodes: new WeakSet(),
    _watchStyleNode() {},
  });
  // Initial compile populates _styleTemplateCache for src (>= 32 KB)
  engine._syncAllDocumentSheets = sheetMethods._syncAllDocumentSheets;
  engine._syncAllDocumentSheets();
  const entry = engine.sheetEntries.get(src);
  assert.ok(entry && entry.cssBytes > 0);

  // Mark src as dirtyCssomSheets (e.g. CSSOM deleteRule) and re-sync
  engine.dirtyCssomSheets.add(src);
  engine._syncAllDocumentSheets();
  // Live re-theme afterwards must NOT replay the stale pre-deleteRule template
  engine.transformer = new ThemeTransformer({ ...DEFAULT_CONFIG, sepia: 30 });
  engine.sheetEntries.clear();
  engine._syncAllDocumentSheets();
  const afterEntry = engine.sheetEntries.get(src);
  assert.match(afterEntry.deltaSheet.css, /\.after-delete/);
});
