import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { domMethods } from '../../src/core/engine-dom.js';
import { remoteMethods } from '../../src/core/engine-remote.js';
import { hasEarlyDarkHint, isPageNativelyDark } from '../../src/core/dark-detect.js';

function makeDomCtx(overrides = {}) {
  const ctx = {
    active: true,
    mode: 'dynamic',
    doc: { body: null },
    sheetEntries: new Map(),
    dirtyCssomSheets: new Set(),
    dirtySheetLinks: new Set(),
    removedSheetNodes: new Set(),
    pendingSheetSync: false,
    pendingInlineNodes: [],
    pendingAttrNodes: [],
    pendingShadowRoots: [],
    _pendingInlineSet: new Set(),
    _pendingAttrSet: new Set(),
    _pendingShadowSet: new Set(),
    metrics: {},
    inlineEngine: { processSync: () => {}, processAttrSync: () => {} },
    _syncAllDocumentSheets: () => false,
    _commitAdoptedOrder: () => {},
    _processShadowRoot: () => {},
    _scanShadowSubtree: () => {},
    _flushVarSheet: () => {},
    _hasActiveVeil: () => false,
    _scheduleUiIconScan: () => {},
    _recomputeDeltaMetrics: () => {},
    _scheduleBatch: () => {},
    _scheduleUrgentSync: () => {},
    ...overrides,
  };
  Object.assign(ctx, domMethods);
  Object.assign(ctx, overrides);
  return ctx;
}

function makeRemoteCtx(overrides = {}) {
  const store = new Map();
  const ctx = {
    active: true,
    mode: 'dynamic',
    themeHash: 'h1',
    doc: { body: null },
    win: {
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
    _isCrossOriginHref: () => true,
    _engageRemoteVeil: () => {},
    _releaseRemoteVeil: () => {},
    _commitAdoptedOrder: () => {},
    _flushVarSheet: () => {},
    _syncBaseLayerName: () => {},
    _registerCachedShadowUses: () => {},
    _setEntryDelta: (entry, css) => { entry.delta = css; },
    _scheduleUiIconScan: () => {},
    _recomputeDeltaMetrics: () => {},
    _emitState: () => {},
    ...overrides,
  };
  Object.assign(ctx, remoteMethods);
  Object.assign(ctx, overrides);
  return { ctx, store };
}

describe('Cluster B — domMethods queue deduplication & flush hygiene', () => {
  it('deduplicates pendingInlineNodes, pendingAttrNodes, and pendingShadowRoots while preserving arrays', () => {
    const ctx = makeDomCtx();
    const a = { id: 'a' };
    const b = { id: 'b' };
    const sr1 = { host: a };
    const sr2 = { host: b };

    ctx._enqueueInlineNode(a);
    ctx._enqueueInlineNode(a);
    ctx._enqueueInlineNode(b);
    assert.deepEqual(ctx.pendingInlineNodes, [a, b]);

    ctx._enqueueAttrNode(a);
    ctx._enqueueAttrNode(a);
    ctx._enqueueAttrNode(b);
    assert.deepEqual(ctx.pendingAttrNodes, [a, b]);

    ctx._enqueueShadowRoot(sr1);
    ctx._enqueueShadowRoot(sr1);
    ctx._enqueueShadowRoot(sr2);
    assert.deepEqual(ctx.pendingShadowRoots, [sr1, sr2]);
  });

  it('_flushPending clears companion sets, dirtySheetLinks, removedSheetNodes, and prevents same-tick double shadow-root processing', () => {
    const sr1 = { host: { isConnected: true } };
    const n1 = { id: 'n1' };
    const deadSheet = {};
    const removedNode = { isConnected: false, sheet: deadSheet };
    const linkNode = { id: 'link' };
    const processed = [];

    const ctx = makeDomCtx({
      _processShadowRoot: (sr) => processed.push(sr),
      inlineEngine: {
        processSync: (_nodes, _budget, cb) => {
          // Simulates inlineEngine reporting the same shadow root already flushed this tick
          if (cb) cb(sr1, false);
        },
        processAttrSync: () => {},
      },
    });
    ctx.sheetEntries.set(deadSheet, {});
    ctx.dirtyCssomSheets.add(deadSheet);
    ctx.dirtySheetLinks.add(linkNode);
    ctx.removedSheetNodes.add(removedNode);
    ctx.pendingSheetSync = true;
    ctx._enqueueShadowRoot(sr1);
    ctx._enqueueInlineNode(n1);
    ctx._enqueueAttrNode(n1);

    ctx._flushPending(true);

    assert.equal(processed.length, 1, 'same shadow root must not be processed twice in one flush tick');
    assert.equal(ctx._pendingShadowSet.size, 0);
    assert.equal(ctx._pendingInlineSet.size, 0);
    assert.equal(ctx._pendingAttrSet.size, 0);
    assert.equal(ctx.dirtySheetLinks.size, 0);
    assert.equal(ctx.removedSheetNodes.size, 0);
    assert.equal(ctx.dirtyCssomSheets.has(deadSheet), false);
  });
});

describe('Cluster B — remoteMethods failure hygiene, coalescing & TTL', () => {
  it('records http-4xx and stops retry loops across _fetchRemoteRaw and _prefetchRemoteUrl', async () => {
    const origFetch = globalThis.fetch;
    let fetchCalls = 0;
    globalThis.fetch = async () => {
      fetchCalls++;
      return { ok: false, status: 404, text: async () => '' };
    };
    try {
      const { ctx } = makeRemoteCtx({ fetchCss: null });
      const url = 'https://cdn.example.org/missing.css';
      const first = await ctx._fetchRemoteRaw(url);
      assert.equal(first, null);
      assert.equal(ctx.failedRemoteUrls.has(url), true);
      assert.equal(ctx.remoteFailureReasons.get(url), 'http-4xx');
      assert.equal(fetchCalls, 1);

      const second = await ctx._fetchRemoteRaw(url);
      assert.equal(second, null);
      assert.equal(fetchCalls, 1, 'failed URL must short-circuit without re-fetching');

      const prefetched = ctx._prefetchRemoteUrl(url);
      assert.equal(prefetched, false);
      assert.equal(fetchCalls, 1);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it('records cors failure when fetch throws', async () => {
    const origFetch = globalThis.fetch;
    globalThis.fetch = async () => { throw new TypeError('Failed to fetch'); };
    try {
      const { ctx } = makeRemoteCtx({ fetchCss: null });
      const url = 'https://cdn.example.org/blocked.css';
      const res = await ctx._fetchRemoteRaw(url);
      assert.equal(res, null);
      assert.equal(ctx.failedRemoteUrls.has(url), true);
      assert.equal(ctx.remoteFailureReasons.get(url), 'cors');
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it('coalesces concurrent _fetchAndCompileRemote calls for same (url, themeHash)', async () => {
    let fetchCssCalls = 0;
    let release;
    const gate = new Promise((r) => { release = r; });
    const { ctx } = makeRemoteCtx({
      fetchCss: async () => {
        fetchCssCalls++;
        await gate;
        return { compiledCss: 'body{color:#fff}', hasVars: false };
      },
    });
    const url = 'https://cdn.example.org/shared.css';
    const e1 = { src: { id: 1 }, css: '', cssBytes: 0 };
    const e2 = { src: { id: 2 }, css: '', cssBytes: 0 };
    ctx.sheetEntries.set(e1.src, e1);
    ctx.sheetEntries.set(e2.src, e2);

    const p1 = ctx._fetchAndCompileRemote(e1, url, false);
    const p2 = ctx._fetchAndCompileRemote(e2, url, false);
    release();
    await Promise.all([p1, p2]);

    assert.equal(fetchCssCalls, 1, 'concurrent remote ops for same (url, themeHash) must coalesce');
    assert.equal(e1.css, 'body{color:#fff}');
    assert.equal(e2.css, 'body{color:#fff}');
    assert.equal(ctx.remoteOpInFlight.size, 0);
  });

  it('enforces 6h max-age TTL on _readSessionRemoteDelta while keeping fresh and timeless records', () => {
    const { ctx, store } = makeRemoteCtx();
    const url = 'https://cdn.example.org/ttl.css';
    const now = Date.now();
    const key = (u) => `h1|${u}`;
    store.set('__dl_xc_v2__', JSON.stringify({
      [key(url + '?old')]: { css: '.old{}', v: '', hv: false, t: now - 7 * 60 * 60 * 1000 },
      [key(url + '?fresh')]: { css: '.fresh{}', v: '', hv: false, t: now - 60 * 1000 },
      [key(url + '?notime')]: { css: '.notime{}', v: '', hv: false },
    }));
    ctx._sessionDeltaStore = null;

    assert.equal(ctx._readSessionRemoteDelta(url + '?old', 'h1'), null);
    assert.deepEqual(ctx._readSessionRemoteDelta(url + '?fresh', 'h1'), { css: '.fresh{}', v: '', hv: false, stale: false });
    assert.deepEqual(ctx._readSessionRemoteDelta(url + '?notime', 'h1'), { css: '.notime{}', v: '', hv: false, stale: false });
  });
});

describe('Cluster B — dark-detect auto token tightening & csCache', () => {
  function makeEl(attrs = {}, tagName = 'DIV', textContent = '') {
    return {
      nodeType: 1,
      tagName,
      className: '',
      textContent,
      childElementCount: 0,
      parentElement: null,
      hasAttributes: () => Object.keys(attrs).length > 0,
      hasAttribute: (k) => Object.prototype.hasOwnProperty.call(attrs, k),
      getAttribute: (k) => (Object.prototype.hasOwnProperty.call(attrs, k) ? attrs[k] : null),
    };
  }

  it('requires explicit dark data-dark-theme token for data-color-mode="auto"', () => {
    const makeDW = (rootAttrs) => ({
      doc: {
        documentElement: makeEl(rootAttrs, 'HTML'),
        body: null,
        querySelectorAll: () => [],
      },
      win: { matchMedia: () => ({ matches: true }) },
    });

    const noToken = makeDW({ 'data-color-mode': 'auto' });
    assert.equal(hasEarlyDarkHint(noToken.doc, noToken.win).isDark, false);

    const lightToken = makeDW({ 'data-color-mode': 'auto', 'data-dark-theme': 'light' });
    assert.equal(hasEarlyDarkHint(lightToken.doc, lightToken.win).isDark, false);

    const darkToken = makeDW({ 'data-color-mode': 'auto', 'data-dark-theme': 'dark' });
    assert.equal(hasEarlyDarkHint(darkToken.doc, darkToken.win).isDark, true);
  });

  it('caches getComputedStyle per element inside a single isPageNativelyDark probe', () => {
    const root = makeEl({}, 'HTML');
    const body = makeEl({}, 'BODY');
    const main = makeEl({}, 'MAIN', 'Hello dark world');
    main.parentElement = body;

    const counts = new Map();
    const styles = new Map([
      [root, { colorScheme: 'dark', backgroundColor: 'rgb(10, 12, 16)', backgroundImage: 'none', color: 'rgb(230, 230, 230)' }],
      [body, { colorScheme: 'dark', backgroundColor: 'rgb(10, 12, 16)', backgroundImage: 'none', color: 'rgb(230, 230, 230)' }],
      [main, { colorScheme: 'normal', backgroundColor: 'rgba(0, 0, 0, 0)', backgroundImage: 'none', color: 'rgb(230, 230, 230)', display: 'block', visibility: 'visible', opacity: '1' }],
    ]);
    const doc = {
      documentElement: root,
      body,
      querySelector: (sel) => (sel === 'main' ? main : null),
      querySelectorAll: () => [],
      elementFromPoint: () => main,
    };
    const win = {
      innerWidth: 1440,
      innerHeight: 900,
      matchMedia: () => ({ matches: true }),
      getComputedStyle: (el) => {
        counts.set(el, (counts.get(el) || 0) + 1);
        return styles.get(el) || { colorScheme: 'normal', backgroundColor: 'rgba(0, 0, 0, 0)', backgroundImage: 'none' };
      },
    };

    const res = isPageNativelyDark(doc, win);
    assert.equal(res.isDark, true);
    for (const [el, n] of counts.entries()) {
      assert.equal(n, 1, `expected getComputedStyle(${el.tagName}) to be called once, got ${n}`);
    }
  });
});

describe('Cluster B — dynamic checkbox aria-checked / data-state mutations', () => {
  it('routes aria-checked and data-state toggles on form check controls into pendingAttrNodes', () => {
    let cb = null;
    const origMO = globalThis.MutationObserver;
    globalThis.MutationObserver = class {
      constructor(fn) { cb = fn; }
      observe() {}
      disconnect() {}
    };
    try {
      const attrs = { role: 'checkbox', 'aria-checked': 'true', 'data-state': 'unchecked' };
      const checkboxEl = {
        nodeType: 1,
        tagName: 'BUTTON',
        className: 'rounded-4 bg-white border',
        childElementCount: 0,
        parentElement: null,
        hasAttribute: (k) => Object.prototype.hasOwnProperty.call(attrs, k),
        getAttribute: (k) => (Object.prototype.hasOwnProperty.call(attrs, k) ? attrs[k] : null),
      };
      const ctx = makeDomCtx({
        doc: { documentElement: {}, body: {}, head: null },
        _probeDirty: false,
      });
      ctx._ensureDomObserver(false);
      assert.equal(typeof cb, 'function');

      cb([{ type: 'attributes', attributeName: 'data-state', target: checkboxEl }]);
      assert.deepEqual(ctx.pendingAttrNodes, [checkboxEl], 'data-state="unchecked" on checkbox must enqueue into pendingAttrNodes');

      ctx.pendingAttrNodes.length = 0;
      ctx._pendingAttrSet.clear();
      cb([{ type: 'attributes', attributeName: 'aria-checked', target: checkboxEl }]);
      assert.deepEqual(ctx.pendingAttrNodes, [checkboxEl], 'aria-checked toggle on checkbox must enqueue into pendingAttrNodes');
    } finally {
      globalThis.MutationObserver = origMO;
    }
  });
});
