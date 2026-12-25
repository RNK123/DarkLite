import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

import {
  makeStyleSheet,
  acquireAdoptedLock,
  releaseAdoptedLock,
} from '../../src/core/engine-sheet-utils.js';
import { iframeMethods } from '../../src/core/engine-iframes.js';
import { resolveSiteState } from '../../src/core/site-rules.js';
import { normalizeBugCapture } from '../../src/core/bug-capture-model.js';
import { hydrateTelemetry, MAX_SITES, TELEMETRY_VERSION } from '../../src/core/telemetry.js';
import { reconcileUpdateState } from '../../src/core/updater.js';
import { DarkLiteEngine } from '../../src/core/engine.js';

function createMockDoc() {
  const attrs = new Map();
  const root = {
    getAttribute: (k) => (attrs.has(k) ? attrs.get(k) : null),
    setAttribute: (k, v) => { attrs.set(k, String(v)); },
    removeAttribute: (k) => { attrs.delete(k); },
    hasAttribute: (k) => attrs.has(k),
  };
  return {
    documentElement: root,
    attrs,
    createElement: (t) => ({
      tagName: t.toUpperCase(),
      media: '',
      setAttribute() {},
      textContent: '',
    }),
  };
}

test('makeStyleSheet sets media="screen" for constructable sheets and <style> fallback', () => {
  // 1a. Constructable CSSStyleSheet supporting constructor options
  const ctorCalls = [];
  class ScreenCtor {
    constructor(opts) {
      ctorCalls.push(opts);
      this.media = { mediaText: opts?.media || '' };
      this.css = '';
    }
    replaceSync(t) { this.css = t; }
  }
  const doc1 = { defaultView: { CSSStyleSheet: ScreenCtor }, ...createMockDoc() };
  const s1 = makeStyleSheet(doc1, 'body{color:#fff}', 'base', true);
  assert.equal(ctorCalls[0]?.media, 'screen');
  assert.equal(s1.media.mediaText, 'screen');

  // 1b. Constructable CSSStyleSheet rejecting constructor opts uses media.mediaText fallback
  class LegacyCtor {
    constructor(opts) {
      if (opts !== undefined) throw new TypeError('no args');
      this.media = { mediaText: '' };
    }
    replaceSync() {}
  }
  const doc2 = { defaultView: { CSSStyleSheet: LegacyCtor }, ...createMockDoc() };
  const s2 = makeStyleSheet(doc2, 'body{}', 'delta', true);
  assert.equal(s2.media.mediaText, 'screen');

  // 1c. <style> element fallback
  const doc3 = createMockDoc();
  const el = makeStyleSheet(doc3, 'body{}', 'delta', false);
  assert.equal(el.media, 'screen');
});

test('acquireAdoptedLock / releaseAdoptedLock reference-counts data-dl-adopted-lock', () => {
  const doc = createMockDoc();
  const rt = doc.documentElement;
  assert.equal(rt.getAttribute('data-dl-adopted-lock'), null);
  acquireAdoptedLock(doc);
  assert.equal(rt.getAttribute('data-dl-adopted-lock'), '1');
  acquireAdoptedLock(doc);
  assert.equal(rt.getAttribute('data-dl-adopted-lock'), '2');
  releaseAdoptedLock(doc);
  assert.equal(rt.getAttribute('data-dl-adopted-lock'), '1');
  releaseAdoptedLock(doc);
  assert.equal(rt.getAttribute('data-dl-adopted-lock'), null);
  // Extra release is a safe no-op
  releaseAdoptedLock(doc);
  assert.equal(rt.getAttribute('data-dl-adopted-lock'), null);
});

test('page-hook.js cross-world lock suppresses adopted events, tracks owned sheets, and survives throwing attachShadow init.mode', async () => {
  const src = readFileSync(new URL('../../src/extension/page-hook.js', import.meta.url), 'utf8');
  const events = [];
  const docAttrs = new Map();
  let docAdopted = [];
  let srAdopted = [];

  class MockCustomEvent {
    constructor(type, init = {}) {
      this.type = type;
      this.detail = init.detail;
    }
  }
  class MockSheet {
    constructor() { this.cssRules = []; }
    insertRule(r) { this.cssRules.push(r); return 0; }
    deleteRule(i) { this.cssRules.splice(i, 1); }
    replaceSync() {}
    replace() { return Promise.resolve(this); }
  }
  class MockDocument {}
  Object.defineProperty(MockDocument.prototype, 'adoptedStyleSheets', {
    configurable: true,
    get() { return docAdopted; },
    set(v) { docAdopted = v; },
  });
  class MockShadowRoot {
    constructor(host) { this.host = host; }
  }
  Object.defineProperty(MockShadowRoot.prototype, 'adoptedStyleSheets', {
    configurable: true,
    get() { return srAdopted; },
    set(v) { srAdopted = v; },
  });
  class MockElement {
    constructor() { this.isConnected = true; }
    attachShadow() { return new MockShadowRoot(this); }
    dispatchEvent(ev) { events.push(ev.detail); }
  }

  const win = {
    __dlSettingAdopted: false,
    dispatchEvent: (ev) => events.push(ev.detail),
    addEventListener: () => {},
    removeEventListener: () => {},
  };
  const doc = Object.assign(new MockDocument(), {
    documentElement: {
      hasAttribute: (k) => docAttrs.has(k),
      getAttribute: (k) => (docAttrs.has(k) ? docAttrs.get(k) : null),
    },
  });

  runInNewContext(src, {
    window: win,
    document: doc,
    Element: MockElement,
    CSSStyleSheet: MockSheet,
    Document: MockDocument,
    ShadowRoot: MockShadowRoot,
    CustomEvent: MockCustomEvent,
    queueMicrotask,
    setTimeout,
    WeakSet,
    Set,
    Map,
    Object,
  });

  const el = new MockElement();
  const sr = el.attachShadow({ mode: 'open' });
  await new Promise((r) => queueMicrotask(r));
  events.length = 0;

  // 3a. Cross-world lock suppresses 'adopted' & 'shadow-adopted' even with __dlSettingAdopted = false
  const owned = new MockSheet();
  docAttrs.set('data-dl-adopted-lock', '1');
  doc.adoptedStyleSheets = [owned];
  sr.adoptedStyleSheets = [owned];
  await new Promise((r) => queueMicrotask(r));
  assert.deepEqual(events, []);

  // 3b. MAIN-world WeakSet recognizes `owned` after lock is cleared (no __dlOwned expando needed!)
  docAttrs.delete('data-dl-adopted-lock');
  owned.insertRule('a{}');
  owned.deleteRule(0);
  owned.replaceSync('b{}');
  await owned.replace('c{}');
  await new Promise((r) => queueMicrotask(r));
  assert.deepEqual(events, []);

  // 3c. Unowned page sheet still emits cssom notification
  const pageSheet = new MockSheet();
  pageSheet.insertRule('p{}');
  await new Promise((r) => queueMicrotask(r));
  assert.equal(events.includes('cssom'), true);

  // 3d. Throwing getter on init.mode must not crash attachShadow
  const badInit = {
    get mode() { throw new Error('hostile getter'); },
  };
  assert.doesNotThrow(() => el.attachShadow(badInit));
});

test('engine-iframes _checkIframe tracks fallback listeners when AbortController is absent', () => {
  const removed = [];
  const listeners = [];
  const iframe = {
    isConnected: false,
    addEventListener(evt, fn) { listeners.push([evt, fn]); },
    removeEventListener(evt, fn) { removed.push([evt, fn]); },
  };
  const ctx = {
    active: true,
    mode: 'dynamic',
    watchedIframes: new WeakSet(),
    childEngines: new Map(),
    pendingIframeObservers: new Map(),
    _teardownGen: 1,
    _listenerAbort: null,
    _fallbackIframeListeners: [],
    _tryAttachIframe() {},
    ...iframeMethods,
  };
  ctx._checkIframe(iframe);
  assert.equal(listeners.length, 1);
  assert.equal(ctx._fallbackIframeListeners.length, 1);

  // Simulate _teardownDynamic cleanup
  for (const [el, evt, fn] of ctx._fallbackIframeListeners) el.removeEventListener(evt, fn);
  ctx._fallbackIframeListeners.length = 0;
  assert.equal(removed.length, 1);
  assert.equal(removed[0][0], 'load');
  assert.equal(removed[0][1], listeners[0][1]);
});

test('DarkLiteEngine beforeprint/afterprint suspends/restores data-dl-* and cleans up listeners on destroy()', () => {
  const winListeners = new Map();
  const docListeners = new Map();
  const trackedEl = {
    isConnected: true,
    attrs: new Map([['data-dl-inv', '1'], ['data-dl-dim', '1']]),
    hasAttribute(k) { return this.attrs.has(k); },
    getAttribute(k) { return this.attrs.get(k) ?? null; },
    setAttribute(k, v) { this.attrs.set(k, String(v)); },
    removeAttribute(k) { this.attrs.delete(k); },
  };
  const fakeWin = {
    addEventListener(t, fn) {
      if (!winListeners.has(t)) winListeners.set(t, new Set());
      winListeners.get(t).add(fn);
    },
    removeEventListener(t, fn) { winListeners.get(t)?.delete(fn); },
    matchMedia() { return { matches: false, addEventListener() {}, removeEventListener() {} }; },
    getComputedStyle() { return {}; },
    setTimeout,
    clearTimeout,
  };
  const fakeDoc = {
    readyState: 'complete',
    documentElement: { hasAttribute: () => false, getAttribute: () => null, setAttribute() {}, removeAttribute() {} },
    body: { childElementCount: 0 },
    styleSheets: [],
    getElementById: () => null,
    addEventListener(t, fn) {
      if (!docListeners.has(t)) docListeners.set(t, new Set());
      docListeners.get(t).add(fn);
    },
    removeEventListener(t, fn) { docListeners.get(t)?.delete(fn); },
    querySelectorAll(sel) { return sel.includes('data-dl-inv') ? [trackedEl] : []; },
  };

  const engine = new DarkLiteEngine({ doc: fakeDoc, win: fakeWin, host: 'example.com' });
  engine.start({ enabled: false });
  assert.equal(winListeners.get('beforeprint')?.size, 1);
  assert.equal(winListeners.get('afterprint')?.size, 1);

  // Force active state to test suspend/restore cycle directly
  engine.active = true;
  engine.mode = 'dynamic';
  engine._suspendForPrint();
  assert.equal(trackedEl.attrs.has('data-dl-inv'), false);
  assert.equal(trackedEl.attrs.has('data-dl-dim'), false);

  engine._restoreFromPrint();
  assert.equal(trackedEl.attrs.get('data-dl-inv'), '1');
  assert.equal(trackedEl.attrs.get('data-dl-dim'), '1');

  engine.destroy();
  assert.equal(winListeners.get('beforeprint')?.size, 0);
  assert.equal(winListeners.get('afterprint')?.size, 0);
});

test('resolveSiteState guards non-array includedSites/excludedSites and intentionally skips excalidraw.com', () => {
  const incRes = resolveSiteState(
    { enabled: true, listMode: 'include', includedSites: null, excludedSites: null, skipCanvasApps: true },
    'example.com'
  );
  assert.equal(incRes.active, false);
  assert.equal(incRes.reason, 'not-included');

  const excRes = resolveSiteState(
    { enabled: true, listMode: 'exclude', includedSites: null, excludedSites: 'bad', skipCanvasApps: true },
    'excalidraw.com'
  );
  assert.equal(excRes.active, false);
  assert.equal(excRes.reason, 'canvas-app');
});

test('normalizeBugCapture skips __proto__, constructor, and prototype keys', () => {
  const rawAttrs = Object.create(null);
  rawAttrs.constructor = 'evil-ctor';
  rawAttrs.prototype = 'evil-proto';
  rawAttrs['data-dl-inv'] = '1';
  Object.defineProperty(rawAttrs, '__proto__', { value: 'evil', enumerable: true });

  const cap = normalizeBugCapture({ url: 'https://example.com', ancestors: [{ tag: 'div', dlAttrs: rawAttrs }] });
  const dlAttrs = cap.ancestors?.[0]?.dlAttrs || {};
  assert.equal(Object.prototype.hasOwnProperty.call(dlAttrs, '__proto__'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(dlAttrs, 'constructor'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(dlAttrs, 'prototype'), false);
  assert.equal(dlAttrs['data-dl-inv'], '1');
});

test('hydrateTelemetry sorts raw.sites by lastSeen descending before slicing to MAX_SITES', () => {
  const rawSites = {};
  const totalOld = MAX_SITES + 20;
  for (let i = 0; i < totalOld; i++) {
    rawSites[`old-${i}.example`] = { visits: 1, lastSeen: 1000 + i };
  }
  rawSites['newest.example'] = { visits: 2, lastSeen: 999999 };
  const h = hydrateTelemetry({ version: TELEMETRY_VERSION, sites: rawSites });
  assert.equal(Object.keys(h.sites).length, MAX_SITES);
  assert.ok(h.sites['newest.example'], 'newest site should be kept after LRU sort');
  assert.equal(h.sites['old-0.example'], undefined, 'oldest site should be evicted');
});

test('reconcileUpdateState normalizes NaN and Infinity for assetSize and checkedAt to 0', () => {
  const out = reconcileUpdateState({ assetSize: NaN, checkedAt: Infinity }, '1.5.8');
  assert.equal(out.assetSize, 0);
  assert.equal(out.checkedAt, 0);
});

test('canonicalJson is key-order independent including nested objects', async () => {
  const { canonicalJson } = await import('../../src/extension/storage.js?canonical=1');
  assert.equal(
    canonicalJson({ b: 2, a: { y: 1, x: 2 } }),
    canonicalJson({ a: { x: 2, y: 1 }, b: 2 })
  );
  assert.notEqual(
    canonicalJson({ a: 1, b: 2 }),
    canonicalJson({ a: 1, b: 3 })
  );
});

test('bg-telemetry clearTelemetry awaits inFlightFlush before resetting and writing empty store', async () => {
  let resolveSlowSet = null;
  let armSlow = false;
  const writes = [];
  globalThis.chrome = {
    runtime: { lastError: null, getManifest: () => ({ version: '1.5.8' }) },
    storage: {
      local: {
        get: (_k, cb) => cb({}),
        set: (obj, cb) => {
          writes.push(JSON.parse(JSON.stringify(obj)));
          if (armSlow && !resolveSlowSet) {
            return new Promise((r) => {
              resolveSlowSet = () => { cb(); r(); };
            });
          }
          cb();
          return Promise.resolve();
        },
      },
    },
  };

  // Import storage.js AFTER setting globalThis.chrome so api binds cleanly
  const bgTel = await import('../../src/extension/bg-telemetry.js');
  armSlow = true;
  const recP = bgTel.recordBackgroundError('test', 'boom');
  // Let recordBackgroundError enter storageSetObj (inFlightFlush) before starting clearTelemetry
  await new Promise((r) => setTimeout(r, 15));
  const writesBeforeClear = writes.length;
  assert.equal(writesBeforeClear, 1, 'in-flight flush should have started');
  const clearP = bgTel.clearTelemetry();
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(writes.length, writesBeforeClear, 'clearTelemetry must wait for inFlightFlush before writing empty store');
  if (resolveSlowSet) resolveSlowSet();
  await Promise.all([recP, clearP]);
  assert.equal(writes.length, writesBeforeClear + 1);
  const finalStore = writes[writes.length - 1].darklite_telemetry_v1;
  assert.equal(Object.keys(finalStore.sites || {}).length, 0);
  assert.equal((finalStore.recentErrors || []).length, 0);
});

test('page-hook.js does not poison pre-existing page-owned adoptedStyleSheets when DarkLite appends its sheets', async () => {
  const hookSrc = readFileSync(new URL('../../src/extension/page-hook.js', import.meta.url), 'utf8');
  const events = [];
  const docAttrs = new Map();
  let docSheets = [];
  let srSheets = [];

  class FakeCSSStyleSheet {
    constructor(name) { this.name = name; this.rules = []; }
    insertRule(r) { this.rules.push(r); return this.rules.length - 1; }
    deleteRule(i) { this.rules.splice(i, 1); }
    replaceSync(t) { this.rules = [t]; }
  }
  class FakeDocument {}
  Object.defineProperty(FakeDocument.prototype, 'adoptedStyleSheets', {
    configurable: true,
    enumerable: true,
    get() { return docSheets; },
    set(v) { docSheets = v; },
  });
  class FakeShadowRoot {}
  Object.defineProperty(FakeShadowRoot.prototype, 'adoptedStyleSheets', {
    configurable: true,
    enumerable: true,
    get() { return srSheets; },
    set(v) { srSheets = v; },
  });

  const doc = new FakeDocument();
  doc.documentElement = {
    getAttribute: (k) => (docAttrs.has(k) ? docAttrs.get(k) : null),
    hasAttribute: (k) => docAttrs.has(k),
    setAttribute: (k, v) => docAttrs.set(k, String(v)),
    removeAttribute: (k) => docAttrs.delete(k),
  };
  const sr = new FakeShadowRoot();
  const win = {
    dispatchEvent: (ev) => events.push(ev.detail),
    addEventListener: () => {},
    removeEventListener: () => {},
  };

  runInNewContext(hookSrc, {
    window: win,
    document: doc,
    Document: FakeDocument,
    ShadowRoot: FakeShadowRoot,
    Element: class FakeElement { attachShadow() { return sr; } },
    CSSStyleSheet: FakeCSSStyleSheet,
    CustomEvent: class CustomEvent { constructor(t, o) { this.type = t; this.detail = o && o.detail; } },
    MutationObserver: class { observe() {} disconnect() {} },
    queueMicrotask,
    WeakSet,
    WeakMap,
    Set,
    Proxy,
    Reflect,
    Object,
  });

  // Pre-existing page-owned sheet on document and shadowRoot
  const pageDocSheet = new FakeCSSStyleSheet('page-doc');
  const dlDocSheet = new FakeCSSStyleSheet('dl-doc');
  doc.adoptedStyleSheets = [pageDocSheet];
  const pageSrSheet = new FakeCSSStyleSheet('page-sr');
  const dlSrSheet = new FakeCSSStyleSheet('dl-sr');
  sr.adoptedStyleSheets = [pageSrSheet];
  await new Promise((r) => setTimeout(r, 10));
  events.length = 0;

  // DarkLite appends its own sheets under data-dl-adopted-lock
  acquireAdoptedLock(doc);
  doc.adoptedStyleSheets = [pageDocSheet, dlDocSheet];
  sr.adoptedStyleSheets = [pageSrSheet, dlSrSheet];
  releaseAdoptedLock(doc);
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(events.length, 0, 'locked DarkLite adoptedStyleSheets writes must stay suppressed');

  // DarkLite's newly added sheets MUST be suppressed on insertRule
  dlDocSheet.insertRule('a{color:#fff}');
  dlSrSheet.insertRule('a{color:#fff}');
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(events.length, 0, 'DarkLite-owned sheets must remain suppressed on insertRule');

  // Pre-existing page-owned sheets MUST STILL trigger cssom notifications!
  pageDocSheet.insertRule('.btn{background:#fff}');
  await new Promise((r) => setTimeout(r, 10));
  assert.ok(events.includes('cssom'), 'page-owned doc sheet must retain insertRule cssom notifications');

  events.length = 0;
  pageSrSheet.insertRule('.chip{background:#eee}');
  await new Promise((r) => setTimeout(r, 10));
  assert.ok(events.includes('cssom'), 'page-owned shadow sheet must retain insertRule cssom notifications');
});

test('engine-sheets stamps data-dl-scope and passes scopeAttr to compileCssText for inline <style> @scope', async () => {
  const doc = createMockDoc();
  doc.getElementById = () => null;
  const win = {
    location: { href: 'https://example.test/', origin: 'https://example.test' },
    addEventListener: () => {},
    removeEventListener: () => {},
  };
  const eng = new DarkLiteEngine({ doc, win });
  eng._ensureSheetMixin();
  const { ThemeTransformer } = await import('../../src/core/color-math.js');
  eng.transformer = new ThemeTransformer({ mode: 'dark' });
  eng.themeHash = eng.transformer.hash;
  eng.active = true;
  eng.mode = 'dynamic';

  const parentAttrs = new Map();
  const section = {
    tagName: 'SECTION',
    getAttribute: (k) => (parentAttrs.has(k) ? parentAttrs.get(k) : null),
    setAttribute: (k, v) => parentAttrs.set(k, String(v)),
  };
  const filler = Array.from({ length: 45 }, (_, i) => `.pad-${i}{background:#ffffff;color:#111111;border-color:#cccccc;}`).join('\n');
  const rawCss = `${filler}\n@scope { .scoped-card { background: #ffffff; color: #111111; } }\n${'/*pad*/'.repeat(300)}`;
  assert.ok(rawCss.length >= 4096, 'fixture CSS must enter >= 4 KB streaming text path');

  const owner = { tagName: 'STYLE', parentElement: section, textContent: rawCss };
  const fakeRules = Array.from({ length: 46 }, () => ({}));
  const srcSheet = {
    ownerNode: owner,
    href: null,
    disabled: false,
    media: { mediaText: '' },
    cssRules: fakeRules,
  };
  const entry = {
    id: 7,
    src: srcSheet,
    href: '',
    ruleCount: -1,
    _baseRuleCount: -1,
    textHash: '',
    _reusedHash: '',
    _reusedRuleCount: -1,
    _rethemePlan: null,
    css: '',
    deltaSheet: null,
    appendSheet: null,
    appendCss: '',
    appendBytes: 0,
    appendRuleCount: 0,
    scopeAttr: '',
    crossOrigin: false,
    cached: false,
    stats: null,
  };
  const opts = { smartIcons: true, seen: {}, isSubframe: false, forcedColors: false };
  eng._compileEntry(entry, opts);

  assert.equal(parentAttrs.get('data-dl-scope'), 's7', 'parent element must be stamped with data-dl-scope');
  assert.equal(entry.scopeAttr, 'data-dl-scope="s7"', 'entry.scopeAttr must be cached');
  assert.ok(entry.css.includes('@scope ([data-dl-scope="s7"])'), `compiled CSS must preserve scoped @scope block, got: ${entry.css.slice(-240)}`);
});

test('DarkLiteEngine._teardownDynamic resets _suspendedForPrint, _savedInlineForPrint, and _printSavedDataAttrs', () => {
  const doc = createMockDoc();
  doc.getElementById = () => null;
  const win = {
    addEventListener: () => {},
    removeEventListener: () => {},
  };
  const eng = new DarkLiteEngine({ doc, win });
  eng.active = true;
  eng.mode = 'dynamic';
  const el = {
    attrs: new Map([['data-dl-inv', '1']]),
    hasAttribute(k) { return this.attrs.has(k); },
    getAttribute(k) { return this.attrs.get(k); },
    removeAttribute(k) { this.attrs.delete(k); },
    setAttribute(k, v) { this.attrs.set(k, v); },
    isConnected: true,
  };
  doc.querySelectorAll = () => [el];
  eng.inlineEngine = { restoreAll: () => {} };

  eng._suspendForPrint();
  assert.equal(eng._suspendedForPrint, true);
  assert.equal(eng._savedInlineForPrint, true);
  assert.ok(Array.isArray(eng._printSavedDataAttrs) && eng._printSavedDataAttrs.length === 1);

  eng.disable('disabled', 'user-disabled', false);
  assert.equal(eng._suspendedForPrint, false, 'disable() must reset _suspendedForPrint');
  assert.equal(eng._savedInlineForPrint, false, 'disable() must reset _savedInlineForPrint');
  assert.equal(eng._printSavedDataAttrs, null, 'disable() must release _printSavedDataAttrs DOM refs');
});

test('page-hook.js records newly added DarkLite sheets on same-length and shrinking adoptedStyleSheets swaps', async () => {
  const hookSrc = readFileSync(new URL('../../src/extension/page-hook.js', import.meta.url), 'utf8');
  const events = [];
  const docAttrs = new Map();
  let docSheets = [];

  class FakeCSSStyleSheet {
    constructor() { this.rules = []; this.cssRules = this.rules; }
    insertRule(r) { this.rules.push(r); return this.rules.length - 1; }
    deleteRule(i) { this.rules.splice(i, 1); }
    replaceSync(t) { this.rules = [t]; this.cssRules = this.rules; }
  }
  class FakeDocument {}
  Object.defineProperty(FakeDocument.prototype, 'adoptedStyleSheets', {
    configurable: true,
    enumerable: true,
    get() { return docSheets; },
    set(v) { docSheets = v; },
  });
  class FakeShadowRoot {}

  const doc = new FakeDocument();
  doc.documentElement = {
    hasAttribute: (k) => docAttrs.has(k),
    getAttribute: (k) => (docAttrs.has(k) ? docAttrs.get(k) : null),
    setAttribute: (k, v) => docAttrs.set(k, String(v)),
    removeAttribute: (k) => docAttrs.delete(k),
  };
  const win = {
    dispatchEvent: (ev) => events.push(ev.detail),
    addEventListener: () => {},
    removeEventListener: () => {},
    __dlSettingAdopted: false,
  };

  const prevGlobals = {
    window: globalThis.window,
    document: globalThis.document,
    Element: globalThis.Element,
    CSSStyleSheet: globalThis.CSSStyleSheet,
    Document: globalThis.Document,
    ShadowRoot: globalThis.ShadowRoot,
    CustomEvent: globalThis.CustomEvent,
    MutationObserver: globalThis.MutationObserver,
  };
  globalThis.window = win;
  globalThis.document = doc;
  globalThis.Element = class FakeElement { attachShadow() { return new FakeShadowRoot(); } };
  globalThis.CSSStyleSheet = FakeCSSStyleSheet;
  globalThis.Document = FakeDocument;
  globalThis.ShadowRoot = FakeShadowRoot;
  globalThis.CustomEvent = class CustomEvent { constructor(t, o) { this.type = t; this.detail = o && o.detail; } };
  globalThis.MutationObserver = class { observe() {} disconnect() {} };

  try {
    const fn = new Function('window', 'document', 'globalThis', hookSrc);
    fn(win, doc, globalThis);

    const pageSheet = new FakeCSSStyleSheet();
    const veilSheet = new FakeCSSStyleSheet();
    const baseSheet = new FakeCSSStyleSheet();
    const swapSheet = new FakeCSSStyleSheet();

    doc.adoptedStyleSheets = [pageSheet, veilSheet];
    await new Promise((r) => setTimeout(r, 10));
    events.length = 0;

    docAttrs.set('data-dl-adopted-lock', '1');
    doc.adoptedStyleSheets = [pageSheet, baseSheet];
    doc.adoptedStyleSheets = [swapSheet];
    docAttrs.delete('data-dl-adopted-lock');

    baseSheet.insertRule('a{}');
    swapSheet.insertRule('b{}');
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(events.length, 0, 'DarkLite-owned sheets must stay suppressed');

    pageSheet.insertRule('p{}');
    await new Promise((r) => setTimeout(r, 40));
    assert.ok(events.length >= 1, 'page-owned sheet insert must notify');
  } finally {
    globalThis.window = prevGlobals.window;
    globalThis.document = prevGlobals.document;
    globalThis.Element = prevGlobals.Element;
    globalThis.CSSStyleSheet = prevGlobals.CSSStyleSheet;
    globalThis.Document = prevGlobals.Document;
    globalThis.ShadowRoot = prevGlobals.ShadowRoot;
    globalThis.CustomEvent = prevGlobals.CustomEvent;
    globalThis.MutationObserver = prevGlobals.MutationObserver;
  }
});
