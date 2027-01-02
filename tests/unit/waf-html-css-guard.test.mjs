import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { readFileSync } from 'node:fs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

// ========== 1. css-fetch-guard.js tests ==========
const cssFetchGuard = await import('../../src/core/css-fetch-guard.js');

test('isAcceptableCssContentType rejects HTML, JS, JSON, PNG', () => {
  const rejected = [
    'text/html',
    'text/html; charset=utf-8',
    'application/xhtml+xml',
    'text/javascript',
    'application/json',
    'image/png',
  ];
  for (const ct of rejected) {
    assert.equal(cssFetchGuard.isAcceptableCssContentType(ct), false, `reject ${ct}`);
  }
});

test('isAcceptableCssContentType accepts CSS, plain text, octet-stream, SVG, XML', () => {
  const accepted = [
    'text/css',
    'text/css; charset=utf-8',
    'text/plain',
    'application/octet-stream',
    'image/svg+xml',
    'text/xml',
    'application/xml',
    '',
    null,
  ];
  for (const ct of accepted) {
    assert.equal(cssFetchGuard.isAcceptableCssContentType(ct), true, `accept ${ct}`);
  }
});

test('isHtmlPayload detects Aliyun ESA spaceless doctype', () => {
  const html = '<!doctypehtml><html><head><style>body{background:#fff}</style></head></html>';
  assert.equal(cssFetchGuard.isHtmlPayload(html), true);
});

test('isHtmlPayload detects standard DOCTYPE', () => {
  const html = '<!DOCTYPE html><html><body>test</body></html>';
  assert.equal(cssFetchGuard.isHtmlPayload(html), true);
});

test('isHtmlPayload detects BOM + HTML comment + <html>', () => {
  const html = '\uFEFF<!-- test --><html><body>test</body></html>';
  assert.equal(cssFetchGuard.isHtmlPayload(html), true);
});

test('isHtmlPayload detects <script> tag', () => {
  const html = '<script>alert(1)</script>';
  assert.equal(cssFetchGuard.isHtmlPayload(html), true);
});

test('isHtmlPayload detects <head> tag', () => {
  const html = '<head><title>test</title></head>';
  assert.equal(cssFetchGuard.isHtmlPayload(html), true);
});

test('isHtmlPayload detects <body> tag', () => {
  const html = '<body>test</body>';
  assert.equal(cssFetchGuard.isHtmlPayload(html), true);
});

test('isHtmlPayload detects XHTML', () => {
  const html = '<?xml version="1.0"?><!DOCTYPE html><html><body>test</body></html>';
  assert.equal(cssFetchGuard.isHtmlPayload(html), true);
});

test('isHtmlPayload allows normal CSS', () => {
  const css = 'body{background:#fff}';
  assert.equal(cssFetchGuard.isHtmlPayload(css), false);
});

test('isHtmlPayload allows CSS starting with comment', () => {
  const css = '/* <html> */ body{}';
  assert.equal(cssFetchGuard.isHtmlPayload(css), false);
});

test('isHtmlPayload allows CSS with CDO', () => {
  const css = '<!-- body{color:#000} -->';
  assert.equal(cssFetchGuard.isHtmlPayload(css), false);
});

test('isHtmlPayload allows SVG', () => {
  const svg = '<svg xmlns="http://www.w3.org/2000/svg"></svg>';
  assert.equal(cssFetchGuard.isHtmlPayload(svg), false);
});

test('isHtmlPayload allows XML+SVG', () => {
  const xmlsvg = '<?xml version="1.0"?><!DOCTYPE svg><svg></svg>';
  assert.equal(cssFetchGuard.isHtmlPayload(xmlsvg), false);
});

test('isNonCssMarkup rejects HTML', () => {
  const html = '<html><body>test</body></html>';
  assert.equal(cssFetchGuard.isNonCssMarkup(html), true);
});

test('isNonCssMarkup rejects SVG', () => {
  const svg = '<svg xmlns="http://www.w3.org/2000/svg"></svg>';
  assert.equal(cssFetchGuard.isNonCssMarkup(svg), true);
});

test('isNonCssMarkup rejects XML error', () => {
  const xml = '<?xml version="1.0"?><Error><Code>AccessDenied</Code></Error>';
  assert.equal(cssFetchGuard.isNonCssMarkup(xml), true);
});

test('isNonCssMarkup allows normal CSS', () => {
  const css = 'body{background:#fff}';
  assert.equal(cssFetchGuard.isNonCssMarkup(css), false);
});

test('isNonCssMarkup allows CSS starting with comment', () => {
  const css = '/* comment */ body{}';
  assert.equal(cssFetchGuard.isNonCssMarkup(css), false);
});

test('isNonCssMarkup allows CSS starting with CDO comment', () => {
  const css = '<!-- comment --> body{color:red}';
  assert.equal(cssFetchGuard.isNonCssMarkup(css), false);
});

// ========== 2. bg-cache.js tests ==========
// Install in-memory caches mock BEFORE importing bg-cache
const stores = new Map(); // cacheName -> Map(url -> Response)
const putCalls = []; // list of { name, url }

class MemCache {
  constructor(name) { this.name = name; }
  async match(req) {
    const s = stores.get(this.name);
    return s.has(String(req)) ? s.get(String(req)) : undefined;
  }
  async put(req, resp) {
    putCalls.push({ name: this.name, url: String(req) });
    stores.get(this.name).set(String(req), resp);
  }
  async delete(req) {
    return stores.get(this.name).delete(String(req));
  }
  async keys() {
    return [...stores.get(this.name).keys()];
  }
}

globalThis.caches = {
  async open(name) {
    if (!stores.has(name)) stores.set(name, new Map());
    return new MemCache(name);
  },
  async delete(name) { return stores.delete(name); },
};

const bgCache = await import('../../src/extension/bg-cache.js');

test('darklite-css-v2 is used and legacy caches are purged automatically on first openPersistCache', async () => {
  stores.clear();
  putCalls.length = 0;
  const legacyCssStore = new Map();
  const legacyCacheStore = new Map();
  stores.set('darklite-css-v1', legacyCssStore);
  stores.set('darklite-cache-v1', legacyCacheStore);
  legacyCssStore.set('https://darklite.cache/raw?k=legacy-key', new Response('<!doctypehtml>waf', { headers: { 'x-dl-ts': String(Date.now()) } }));

  await bgCache.persistPut('raw', 'new-key', 'body { color: #000; }');

  assert.ok(!stores.has('darklite-css-v1'), 'darklite-css-v1 should be purged automatically');
  assert.ok(!stores.has('darklite-cache-v1'), 'darklite-cache-v1 should be purged automatically');
  assert.ok(stores.has('darklite-css-v2'), 'darklite-css-v2 should be created');
  assert.equal(await bgCache.persistGet('raw', 'new-key'), 'body { color: #000; }');
});

test('purgeLegacyPersistCaches removes legacy caches on fresh module instance', async () => {
  const bgCacheFresh = await import(`../../src/extension/bg-cache.js?t=${Date.now()}`);
  stores.set('darklite-css-v1', new Map());
  stores.set('darklite-cache-v1', new Map());
  await bgCacheFresh.purgeLegacyPersistCaches();
  assert.ok(!stores.has('darklite-css-v1'), 'darklite-css-v1 should be deleted');
  assert.ok(!stores.has('darklite-cache-v1'), 'darklite-cache-v1 should be deleted');
});

test('fetchRemoteCss rejects HTML content-type', async () => {
  const origFetch = globalThis.fetch;
  let fetchCalled = false;
  globalThis.fetch = async () => {
    fetchCalled = true;
    return new Response('<!doctypehtml><html><style>body{background:#fff}</style></html>', {
      status: 200,
      headers: { 'content-type': 'text/html; charset=utf-8' },
    });
  };
  
  const result = await bgCache.fetchRemoteCss('https://example.com/test.css');
  assert.equal(result, null, 'should reject HTML content-type');
  assert.ok(fetchCalled, 'fetch should be called');
  
  globalThis.fetch = origFetch;
});

test('fetchRemoteCss rejects HTML body even with text/plain content-type', async () => {
  const origFetch = globalThis.fetch;
  let fetchCalled = false;
  globalThis.fetch = async () => {
    fetchCalled = true;
    return new Response('<!doctypehtml><html><style>body{background:#fff}</style></html>', {
      status: 200,
      headers: { 'content-type': 'text/plain' },
    });
  };
  
  const result = await bgCache.fetchRemoteCss('https://example.com/test.css');
  assert.equal(result, null, 'should reject HTML body with text/plain content-type');
  assert.ok(fetchCalled, 'fetch should be called');
  
  globalThis.fetch = origFetch;
});

test('fetchRemoteCss accepts valid CSS', async () => {
  const origFetch = globalThis.fetch;
  let fetchCalled = false;
  globalThis.fetch = async () => {
    fetchCalled = true;
    return new Response('body { background: #fff; }', {
      status: 200,
      headers: { 'content-type': 'text/css' },
    });
  };
  
  const result = await bgCache.fetchRemoteCss('https://example.com/test.css');
  assert.equal(result, 'body { background: #fff; }', 'should accept valid CSS');
  assert.ok(fetchCalled, 'fetch should be called');
  
  globalThis.fetch = origFetch;
});

test('fetchRemoteCss accepts valid SVG', async () => {
  const origFetch = globalThis.fetch;
  let fetchCalled = false;
  globalThis.fetch = async () => {
    fetchCalled = true;
    return new Response('<svg viewBox="0 0 24 24"></svg>', {
      status: 200,
      headers: { 'content-type': 'image/svg+xml' },
    });
  };
  
  const result = await bgCache.fetchRemoteCss('https://example.com/test.svg');
  assert.equal(result, '<svg viewBox="0 0 24 24"></svg>', 'should accept valid SVG');
  assert.ok(fetchCalled, 'fetch should be called');
  
  globalThis.fetch = origFetch;
});

test('putCompiledCache ignores HTML payloads', () => {
  bgCache.clearL1Caches();
  const html = '<!doctypehtml><html><style>body{background:#fff}</style></html>';
  bgCache.putCompiledCache('key', html, false);
  const stats = bgCache.getCacheStats();
  assert.equal(stats.compiledEntries, 0, 'HTML payload should not be stored in compiledCache');
});

// ========== 3. engine-remote.js and engine-sheets.js tests ==========
const colorMath = await import('../../src/core/color-math.js');
const varGraph = await import('../../src/core/var-graph.js');
const engineRemote = await import('../../src/core/engine-remote.js');
const engineSheets = await import('../../src/core/engine-sheets.js');

// Helper to create remote context
function makeRemoteCtx(overrides = {}) {
  const store = new Map();
  const transformer = new colorMath.ThemeTransformer({ mode: 'dynamic' });
  const vg = new varGraph.VarGraph(transformer);
  const ctx = {
    active: true,
    mode: 'dynamic',
    theme: { mode: 'dynamic', contrast: 100, brightness: 100, sepia: 0, grayscale: 0 },
    themeHash: 'h1',
    transformer,
    varGraph: vg,
    doc: { body: null },
    win: {
      location: { href: 'https://example.com/item/1', origin: 'https://example.com' },
      sessionStorage: {
        getItem: (k) => (store.has(k) ? store.get(k) : null),
        setItem: (k, v) => store.set(k, v),
      },
    },
    useAdopted: true,
    _forcedColors: false,
    isSubframe: false,
    orderedEntries: [],
    sheetEntries: new Map(),
    remoteRawCache: new Map(),
    remoteInFlight: new Map(),
    remoteOpInFlight: new Map(),
    failedRemoteUrls: new Set(),
    remoteFailureReasons: new Map(),
    _remoteCompiledCache: new Map(),
    prefetchedVeilUrls: new Set(),
    pendingRemoteCount: 0,
    _teardownGen: 0,
    metrics: { sheetsFailed: 0, lastUpdateMs: 0, remoteMs: 0 },
    _isCrossOriginHref: (u) => {
      try { return new URL(u, 'https://example.com/item/1').origin !== 'https://example.com'; } catch { return false; }
    },
    _engageRemoteVeil: () => {},
    _releaseRemoteVeil: () => {},
    _commitAdoptedOrder: () => {},
    _flushVarSheet: () => {},
    _syncBaseLayerName: () => {},
    _registerCachedShadowUses: () => {},
    _setEntryDelta: (entry, css) => { entry.delta = css; },
    _clearAppendSheet: () => {},
    _scheduleUiIconScan: () => {},
    _recomputeDeltaMetrics: () => {},
    _emitState: () => {},
    ...overrides,
  };
  Object.assign(ctx, engineRemote.remoteMethods);
  Object.assign(ctx, overrides);
  return { ctx, store };
}

test('_fetchAndCompileRemote with sameOrigin:true preserves existing CSS on WAF HTML response', async () => {
  const origFetch = globalThis.fetch;
  let fetchCalled = false;
  globalThis.fetch = async () => {
    fetchCalled = true;
    return new Response('<!doctypehtml><style>body{background:#fff}</style>', {
      status: 200,
      headers: { 'content-type': 'text/html' },
    });
  };
  
  const { ctx } = makeRemoteCtx();
  const entry = {
    src: { id: 1 },
    css: 'body { color: #000; }',
    cssBytes: 20,
    deltaSheet: null,
  };
  ctx.sheetEntries.set(entry.src, entry);
  
  await ctx._fetchAndCompileRemote(entry, 'https://example.com/test.css', false, { preserveExisting: true, sameOrigin: true });
  
  assert.equal(entry.css, 'body { color: #000; }', 'existing CSS should be preserved');
  assert.equal(entry.cssBytes, 20, 'existing cssBytes should be preserved');
  assert.equal(ctx.metrics.sheetsFailed, 0, 'sheetsFailed should remain 0');
  assert.equal(ctx.remoteRawCache.size, 0, 'remoteRawCache should not be poisoned');
  
  globalThis.fetch = origFetch;
});

test('_fetchAndCompileRemote with sameOrigin:true preserves existing CSS on plain-text error', async () => {
  const origFetch = globalThis.fetch;
  let seenInit = null;
  globalThis.fetch = async (_url, init) => {
    seenInit = init;
    return new Response('Access Denied', {
      status: 200,
      headers: { 'content-type': 'text/plain' },
    });
  };
  try {
    const { ctx } = makeRemoteCtx();
    const entry = {
      id: 1,
      src: { id: 1, media: { mediaText: '' } },
      ruleCount: 3628,
      css: '.card { background-color: rgb(24, 26, 27); }',
      cssBytes: 44,
      delta: '.card { background-color: rgb(24, 26, 27); }',
    };
    ctx.sheetEntries.set(entry.src, entry);

    await ctx._fetchAndCompileRemote(entry, 'https://example.com/assets/index.css', false, { preserveExisting: true, sameOrigin: true });

    assert.equal(seenInit && seenInit.credentials, 'same-origin', 'direct fallback must use same-origin credentials');
    assert.equal(entry.css, '.card { background-color: rgb(24, 26, 27); }', 'existing CSS should be preserved');
    assert.equal(entry.delta, '.card { background-color: rgb(24, 26, 27); }', 'existing delta should be preserved');
    assert.equal(entry.cssBytes, 44, 'existing cssBytes should be preserved');
    assert.equal(ctx.metrics.sheetsFailed, 0, 'sheetsFailed should remain 0');
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('_fetchAndCompileRemote with sameOrigin:true upgrades deltaSheet on real CSS and skips bg cache', async () => {
  const fetchCalls = [];
  let bgCached = 0;
  const { ctx } = makeRemoteCtx({
    fetchCss: async (url, hash, opts) => {
      fetchCalls.push({ url, hash, opts });
      return { css: 'body { background: #ffffff; color: #111111; }' };
    },
    cacheCompiledCss: () => { bgCached++; },
  });
  const entry = {
    id: 2,
    src: { id: 2, media: { mediaText: '' } },
    ruleCount: 10,
    css: '.old { color: #000; }',
    cssBytes: 21,
    delta: '.old { color: #000; }',
  };
  ctx.sheetEntries.set(entry.src, entry);

  await ctx._fetchAndCompileRemote(entry, 'https://example.com/assets/index.css', false, { preserveExisting: true, sameOrigin: true });

  assert.equal(fetchCalls.length, 1);
  assert.deepEqual(fetchCalls[0].opts, { sameOrigin: true }, 'must pass { sameOrigin: true } to fetchCss');
  assert.ok(entry.delta && entry.delta.includes('background-color:'), 'delta should be upgraded with dark CSS');
  assert.equal(bgCached, 0, 'must not push same-origin cookie-fetched lossy fallback into shared background cache');
});

test('_compileEntry with lossy shorthand commits CSSOM delta first then schedules remote fetch with preserveExisting+sameOrigin', () => {
  const scheduled = [];
  const deltaHistory = [];
  const { ctx } = makeRemoteCtx({ fetchCss: async () => null });
  Object.assign(ctx, engineSheets.sheetMethods);
  ctx._setEntryDelta = (entry, css, tag) => {
    entry.delta = css;
    deltaHistory.push({ css, tag, cssBytes: entry.cssBytes });
  };
  ctx._clearAppendSheet = () => {};
  ctx._fetchAndCompileRemote = (entry, url, useVeil, opts) => {
    scheduled.push({ entryCssBytes: entry.cssBytes, entryDelta: entry.delta, url, useVeil, opts });
  };

  const makeRule = (sel, props, cssText = '') => {
    const keys = Object.keys(props);
    const style = {
      length: keys.length,
      cssText,
      getPropertyValue: (p) => (p in props ? props[p] : ''),
      getPropertyPriority: () => '',
    };
    for (let i = 0; i < keys.length; i++) style[i] = keys[i];
    return { type: 1, selectorText: sel, style };
  };
  const srcSheet = {
    href: 'https://example.com/assets/index.28e5d166.css',
    ownerNode: { tagName: 'LINK' },
    media: { mediaText: '' },
    cssRules: [
      makeRule('.card', { 'background-color': 'rgb(255, 255, 255)', color: 'rgb(17, 17, 17)' }),
      makeRule('.lossy', { 'background-color': '', 'background-image': '' }, ''),
    ],
  };
  const entry = {
    id: 7,
    src: srcSheet,
    ruleCount: -1,
    css: '',
    cssBytes: 0,
    delta: '',
    crossOrigin: false,
    lossyFallbackRequested: false,
  };
  ctx.sheetEntries.set(srcSheet, entry);

  const changed = ctx._compileEntry(entry, false, { seen: { bg: false, bgImg: false, text: false, border: false, shadow: false, textShadow: false, bgImgNone: false } });
  assert.equal(changed, true);
  assert.equal(deltaHistory.length, 1, 'CSSOM delta must be committed synchronously');
  assert.ok(deltaHistory[0].css.includes('background-color:'), 'CSSOM delta must contain transformed .card background');
  assert.equal(scheduled.length, 1, 'lossy fallback must be scheduled once');
  assert.equal(scheduled[0].useVeil, false);
  assert.deepEqual(scheduled[0].opts, { preserveExisting: true, sameOrigin: true });
  assert.ok(scheduled[0].entryCssBytes > 0 && scheduled[0].entryDelta.length > 0, 'CSSOM delta must already be set before _fetchAndCompileRemote is called');
});

// ========== 4. Source checks ==========
test('content.js imports isAcceptableCssContentType and isHtmlPayload', () => {
  const src = readFileSync(join(ROOT, 'src', 'extension', 'content.js'), 'utf8');
  assert.match(src, /import\s+\{.*isAcceptableCssContentType.*\}/, 'content.js should import isAcceptableCssContentType');
  assert.match(src, /import\s+\{.*isHtmlPayload.*\}/, 'content.js should import isHtmlPayload');
});

test('content.js uses credentials: same-origin and cache: force-cache for same-origin fetch', () => {
  const src = readFileSync(join(ROOT, 'src', 'extension', 'content.js'), 'utf8');
  assert.match(src, /credentials:\s*['"]same-origin['"]/, 'content.js should use credentials: same-origin');
  assert.match(src, /cache:\s*['"]force-cache['"]/, 'content.js should use cache: force-cache');
});

test('content.js guards FETCH_CSS and fallback responses', () => {
  const src = readFileSync(join(ROOT, 'src', 'extension', 'content.js'), 'utf8');
  assert.match(src, /FETCH_CSS/, 'content.js should have FETCH_CSS constant');
  assert.match(src, /isHtmlPayload/, 'content.js should use isHtmlPayload to guard responses');
});

test('background.js imports and calls purgeLegacyPersistCaches on extension update', () => {
  const src = readFileSync(join(ROOT, 'src', 'extension', 'bg-lifecycle.js'), 'utf8');
  assert.match(src, /import\s+\{[\s\S]*?purgeLegacyPersistCaches[\s\S]*?\}/, 'bg-lifecycle.js should import purgeLegacyPersistCaches');
  assert.match(src, /purgeLegacyPersistCaches\(\)/, 'bg-lifecycle.js should call purgeLegacyPersistCaches');
});
