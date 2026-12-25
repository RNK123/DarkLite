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
