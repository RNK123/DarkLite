import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

globalThis.CSSStyleSheet = class FakeCSSStyleSheet {
  constructor() { this.cssText = ''; this.cssRules = []; }
  replaceSync(text) { this.cssText = String(text); }
};
globalThis.MutationObserver = class FakeMutationObserver {
  constructor(cb) { this.cb = cb; this.disconnected = false; }
  observe() {}
  disconnect() { this.disconnected = true; }
};
globalThis.NodeFilter = { SHOW_ELEMENT: 1 };
globalThis.Document = class FakeDocument {
  get adoptedStyleSheets() { return []; }
};

const { domMethods } = await import('../../src/core/engine-dom.js');
const { curtainMethods } = await import('../../src/core/engine-curtain.js');
const { remoteMethods } = await import('../../src/core/engine-remote.js');
const { inlineUiIconMethods } = await import('../../src/core/inline-ui-icons.js');
const { inlineLogoMethods } = await import('../../src/core/inline-logos.js');
const { inlineStyleMethods } = await import('../../src/core/inline-style.js');
const { registerOwnedSheet } = await import('../../src/core/engine-sheet-utils.js');

function makeEngine(overrides = {}) {
  const eng = {
    active: true,
    mode: 'dynamic',
    status: 'active',
    reason: 'site-forced',
    config: { autoDetectDark: false },
    doc: {
      body: { childElementCount: 0 },
      readyState: 'complete',
      adoptedStyleSheets: [],
      querySelectorAll: () => [],
      getElementById: () => null,
    },
    win: {},
    host: 'example.com',
    useAdopted: true,
    watchedIframes: new WeakSet(),
    watchedLinks: new WeakSet(),
    failedLinks: new WeakSet(),
    childEngines: new Map(),
    pendingIframeObservers: new Map(),
    _htmlRescanTimer: 0,
    _teardownGen: 0,
    _listenerAbort: typeof AbortController === 'function' ? new AbortController() : null,
    _tryAttachIframe: () => {},
    _tryResolveProbe: () => {},
    _syncAllDocumentSheets: () => false,
    _flushVarSheet: () => {},
    _commitAdoptedOrder: () => {},
    _hasPendingHeadStylesheets: () => false,
    _scheduleUiIconScan: () => {},
    _queueThemeRecheck: () => {},
    removeEarlyCurtain: () => {},
    ...overrides,
  };
  Object.assign(eng, domMethods, curtainMethods, remoteMethods, overrides);
  return eng;
}

describe('Fix 1: detached iframe & pendingIframeObservers pruning', () => {
  it('_pruneDetachedIframes destroys disconnected childEngines, resets __darkliteStarted, and disconnects stale observers', () => {
    const eng = makeEngine();
    const liveFrame = { isConnected: true };
    const liveWin = { __darkliteStarted: true };
    const liveChild = { win: liveWin, destroyed: false, destroy() { this.destroyed = true; } };
    eng.childEngines.set(liveFrame, liveChild);

    const deadFrame = { isConnected: false };
    const deadWin = { __darkliteStarted: true };
    const deadChild = { win: deadWin, destroyed: false, destroy() { this.destroyed = true; } };
    eng.childEngines.set(deadFrame, deadChild);

    const staleObsFrame = { isConnected: false };
    const staleObs = { disconnected: false, disconnect() { this.disconnected = true; } };
    eng.pendingIframeObservers.set(staleObsFrame, staleObs);

    const attachedObsFrame = { isConnected: true };
    const attachedObs = { disconnected: false, disconnect() { this.disconnected = true; } };
    eng.childEngines.set(attachedObsFrame, { win: {}, destroy() {} });
    eng.pendingIframeObservers.set(attachedObsFrame, attachedObs);

    const liveObsFrame = { isConnected: true };
    const liveObs = { disconnected: false, disconnect() { this.disconnected = true; } };
    eng.pendingIframeObservers.set(liveObsFrame, liveObs);

    eng._pruneDetachedIframes();

    assert.equal(liveChild.destroyed, false);
    assert.equal(liveWin.__darkliteStarted, true);
    assert.equal(eng.childEngines.has(liveFrame), true);

    assert.equal(deadChild.destroyed, true);
    assert.equal(deadWin.__darkliteStarted, false);
    assert.equal(eng.childEngines.has(deadFrame), false);

    assert.equal(staleObs.disconnected, true);
    assert.equal(eng.pendingIframeObservers.has(staleObsFrame), false);

    assert.equal(attachedObs.disconnected, true);
    assert.equal(eng.pendingIframeObservers.has(attachedObsFrame), false);

    assert.equal(liveObs.disconnected, false);
    assert.equal(eng.pendingIframeObservers.has(liveObsFrame), true);
  });

  it('_watchEmptyIframeDoc prunes disconnected entries even when size <= 8', () => {
    const eng = makeEngine();
    const deadFrame = { isConnected: false };
    const deadObs = { disconnected: false, disconnect() { this.disconnected = true; } };
    eng.pendingIframeObservers.set(deadFrame, deadObs);

    const newFrame = { isConnected: true };
    eng._watchEmptyIframeDoc(newFrame, {});

    assert.equal(deadObs.disconnected, true);
    assert.equal(eng.pendingIframeObservers.has(deadFrame), false);
    assert.equal(eng.pendingIframeObservers.has(newFrame), true);
  });
});

describe('Fix 2: _withoutOwnSheets Xray safety & empty restore guard', () => {
  it('restores [this.overlaySheet] without undefined when prevAdopted is empty', () => {
    const baseSheet = new globalThis.CSSStyleSheet();
    const overlaySheet = new globalThis.CSSStyleSheet();
    registerOwnedSheet(baseSheet);
    registerOwnedSheet(overlaySheet);

    const curtainSheet = new globalThis.CSSStyleSheet();
    const adoptedHistory = [];
    const eng = makeEngine({
      overlaySheet,
      curtainSheet,
      doc: {
        body: {},
        adoptedStyleSheets: [curtainSheet],
        querySelectorAll: () => [],
        getElementById: () => null,
      },
      _getOwnedDocSheets: () => [],
      _detachDocumentSheets: () => { eng.doc.adoptedStyleSheets = []; },
      _attachDocumentSheets: (list) => {
        adoptedHistory.push(list.slice());
        eng.doc.adoptedStyleSheets = list.slice();
      },
      _scheduleNoTransCleanup: () => {},
    });

    const out = eng._withoutOwnSheets(() => 'ok');
    assert.equal(out, 'ok');
    const restored = adoptedHistory[adoptedHistory.length - 1];
    assert.deepEqual(restored, [curtainSheet, overlaySheet]);
    assert.equal(restored.includes(undefined), false);
  });

  it('uses sameSheet comparison instead of Array.prototype.includes on Xray-wrapped arrays', () => {
    const overlaySheet = new globalThis.CSSStyleSheet();
    const baseSheet = new globalThis.CSSStyleSheet();
    registerOwnedSheet(overlaySheet);
    registerOwnedSheet(baseSheet);

    let includesCalled = false;
    const prevList = [baseSheet, overlaySheet];
    Object.defineProperty(prevList, 'includes', {
      value: () => { includesCalled = true; throw new Error('Xray permission denied'); },
    });

    let lastAttached = null;
    const eng = makeEngine({
      overlaySheet,
      doc: {
        body: {},
        adoptedStyleSheets: [baseSheet, overlaySheet],
        querySelectorAll: () => [],
        getElementById: () => null,
      },
      _getOwnedDocSheets: () => prevList,
      _makeSheet: () => new globalThis.CSSStyleSheet(),
      _detachDocumentSheets: () => { eng.doc.adoptedStyleSheets = []; },
      _attachDocumentSheets: (list) => {
        lastAttached = list.slice();
        eng.doc.adoptedStyleSheets = list.slice();
      },
      _scheduleNoTransCleanup: () => {},
    });

    eng._withoutOwnSheets(() => 'ok');
    assert.equal(includesCalled, false);
    assert.equal(lastAttached.length, 3);
    assert.equal(lastAttached[0], baseSheet);
    assert.equal(lastAttached[1], overlaySheet);
  });
});

describe('Fix 3 & 6: timer tracking, gen invalidation & surfaceCache reuse', () => {
  it('_scanDarkIndicatorDots tracks timers, short-circuits on _gen change, and reuses surfaceCache when sheetGen unchanged', () => {
    const origSetTimeout = globalThis.setTimeout;
    const origNow = performance.now;
    let nowVal = 0;
    const queued = [];
    globalThis.setTimeout = (fn) => { queued.push(fn); return queued.length; };
    performance.now = () => { nowVal += 10; return nowVal; };

    try {
      const seenCaches = [];
      const dots = Array.from({ length: 40 }, () => ({
        isConnected: true,
        childElementCount: 0,
        firstChild: null,
        tagName: 'DIV',
        className: 'w-3 h-3 rounded-full',
        getBoundingClientRect: () => ({ width: 10, height: 10 }),
      }));
      const scope = {
        isConnected: true,
        querySelectorAll: () => dots,
      };
      const origGcs = globalThis.window?.getComputedStyle;
      globalThis.window = {
        getComputedStyle: () => ({ backgroundImage: 'none', backgroundColor: 'rgb(10, 10, 10)', borderRadius: '50%' }),
      };

      const inline = {
        ...inlineUiIconMethods,
        _gen: 1,
        sheetGen: 5,
        transformer: { textCss: '#e0e0e0' },
        checkedDots: new WeakSet(),
        _isOnDarkSurface: (_el, _flag, cache) => { seenCaches.push(cache); return false; },
        _writeInlineProp: () => {},
      };

      const initialCache = new Map();
      inline._scanDarkIndicatorDots(scope, initialCache, [], 15, 0);
      assert.equal(inline._dotScanTimers.size, 1);
      assert.equal(queued.length, 1);

      // Run continuation with unchanged sheetGen -> reuses initialCache
      nowVal = 0;
      const origInnerScan = inline._scanDarkIndicatorDots;
      let passedCache = null;
      inline._scanDarkIndicatorDots = (_s, cache) => { passedCache = cache; };
      queued[0]();
      assert.equal(passedCache, initialCache);
      assert.equal(inline._dotScanTimers.size, 0);

      // Schedule again with sheetGen change -> creates new Map
      inline._scanDarkIndicatorDots = origInnerScan;
      queued.length = 0;
      nowVal = 0;
      inline._scanDarkIndicatorDots(scope, initialCache, [], 15, 0);
      inline.sheetGen = 6;
      inline._scanDarkIndicatorDots = (_s, cache) => { passedCache = cache; };
      queued[0]();
      assert.notEqual(passedCache, initialCache);
      assert.ok(passedCache instanceof Map);

      // Schedule again with _gen change -> short-circuits completely
      inline._scanDarkIndicatorDots = origInnerScan;
      queued.length = 0;
      nowVal = 0;
      inline._scanDarkIndicatorDots(scope, initialCache, [], 15, 0);
      inline._gen = 2;
      let called = false;
      inline._scanDarkIndicatorDots = () => { called = true; };
      queued[0]();
      assert.equal(called, false);
      assert.equal(inline._dotScanTimers.size, 0);

      if (origGcs) globalThis.window.getComputedStyle = origGcs;
    } finally {
      globalThis.setTimeout = origSetTimeout;
      performance.now = origNow;
    }
  });

  it('_scheduleLogoProbe tracks timers and short-circuits when _gen changes or img disconnects', () => {
    const origRic = globalThis.requestIdleCallback;
    const origSt = globalThis.setTimeout;
    const queued = [];
    globalThis.requestIdleCallback = undefined;
    globalThis.setTimeout = (fn) => { queued.push(fn); return queued.length; };

    try {
      let probed = 0;
      const logoCtx = {
        _gen: 1,
        probedImgs: new WeakSet(),
        probeCount: 0,
        _probeLogoNow: () => { probed++; },
        ...inlineLogoMethods,
      };
      const img = { isConnected: true, getAttribute: () => '' };
      logoCtx._scheduleLogoProbe(img);
      assert.equal(logoCtx._logoProbeTimerIds.size, 1);

      logoCtx._gen = 2;
      queued[0]();
      assert.equal(probed, 0);
      assert.equal(logoCtx._logoProbeTimerIds.size, 0);

      logoCtx._scheduleLogoProbe(img);
      img.isConnected = false;
      queued[1]();
      assert.equal(probed, 0);
      assert.equal(logoCtx._logoProbeTimerIds.size, 0);
    } finally {
      globalThis.requestIdleCallback = origRic;
      globalThis.setTimeout = origSt;
    }
  });

  it('scanUiIcons skips boxes with childElementCount === 0 and checks firstChild before textContent', () => {
    let qsaCalls = 0;
    let textContentReads = 0;
    const emptyBox = {
      tagName: 'BUTTON',
      childElementCount: 0,
      querySelectorAll: () => { qsaCalls++; return []; },
    };
    const textLeaf = {
      tagName: 'SPAN',
      firstChild: { nodeType: 3, data: 'Label' },
      get textContent() { textContentReads++; return 'Label'; },
    };
    const nonEmptyBox = {
      tagName: 'BUTTON',
      childElementCount: 1,
      querySelectorAll: (sel) => {
        if (sel.includes('svg,img')) return [textLeaf];
        return [emptyBox, nonEmptyBox];
      },
    };
    const scope = {
      isConnected: true,
      querySelectorAll: () => [emptyBox, nonEmptyBox],
    };
    const inline = {
      transformer: { textCss: '#e0e0e0' },
      probedImgs: new WeakSet(),
      checkedDots: new WeakSet(),
      _inspectUiChromeElement: () => {},
      _inspectUiSvgIcon: () => {},
      _scanDarkIndicatorDots: () => {},
      checkImage: () => {},
      ...inlineUiIconMethods,
    };

    inline.scanUiIcons(scope);
    assert.equal(qsaCalls, 0);
    assert.equal(textContentReads, 0);
  });
});

describe('Fix 4: listener cleanup on iframe load and stylesheet link', () => {
  it('_checkIframe passes AbortSignal when present and undefined when absent', () => {
    const ac = new AbortController();
    const engWithAbort = makeEngine({ _listenerAbort: ac });
    let seenOpts = 'unset';
    const iframe1 = {
      isConnected: true,
      addEventListener: (_type, _cb, opts) => { seenOpts = opts; },
    };
    engWithAbort._checkIframe(iframe1);
    assert.equal(seenOpts.signal, ac.signal);

    const engNoAbort = makeEngine({ _listenerAbort: null });
    let seenOpts2 = 'unset';
    const iframe2 = {
      isConnected: true,
      addEventListener: (_type, _cb, opts) => { seenOpts2 = opts; },
    };
    engNoAbort._checkIframe(iframe2);
    assert.equal(seenOpts2, undefined);
  });

  it('_watchStylesheetLink removes sibling listener and guards _teardownGen', () => {
    const ac = new AbortController();
    let probeCalls = 0;
    const eng = makeEngine({
      _listenerAbort: ac,
      status: 'probing',
      _tryResolveProbe: () => { probeCalls++; },
    });

    const handlers = {};
    const removed = [];
    const link = {
      addEventListener: (type, cb, opts) => {
        handlers[type] = { cb, opts };
      },
      removeEventListener: (type, cb) => {
        removed.push({ type, cb });
      },
    };

    eng._watchStylesheetLink(link);
    assert.equal(handlers.load.opts.once, true);
    assert.equal(handlers.load.opts.signal, ac.signal);
    assert.equal(handlers.error.opts.once, true);
    assert.equal(handlers.error.opts.signal, ac.signal);

    handlers.load.cb();
    assert.equal(probeCalls, 1);
    assert.equal(removed.length, 1);
    assert.equal(removed[0].type, 'error');
    assert.equal(removed[0].cb, handlers.error.cb);

    // Guard against stale callback after _teardownGen increment
    eng._teardownGen++;
    handlers.error.cb();
    assert.equal(probeCalls, 1);
    assert.equal(removed.length, 2);
    assert.equal(removed[1].type, 'load');
  });
});

describe('Fix 7: inline-style dimension fast-paths avoid forced reflow', () => {
  const makeStyle = (map) => ({
    getPropertyValue: (prop) => map[prop] || '',
  });

  it('_isSmallLegendSwatch resolves inline px dimensions without reading offsetWidth/offsetHeight', () => {
    let offsetReads = 0;
    const el = {
      tagName: 'DIV',
      childElementCount: 0,
      textContent: '',
      className: '',
      get offsetWidth() { offsetReads++; return 12; },
      get offsetHeight() { offsetReads++; return 12; },
    };
    assert.equal(
      inlineStyleMethods._isSmallLegendSwatch(el, makeStyle({ 'background-image': 'repeating-linear-gradient(red, blue)', width: '12px', height: '12px' })),
      true
    );
    assert.equal(
      inlineStyleMethods._isSmallLegendSwatch(el, makeStyle({ 'background-image': 'repeating-linear-gradient(red, blue)', width: '60px', height: '12px' })),
      false
    );
    assert.equal(
      inlineStyleMethods._isSmallLegendSwatch(el, makeStyle({ 'background-image': 'repeating-linear-gradient(red, blue)', width: '60px' })),
      false
    );
    assert.equal(offsetReads, 0);
  });

  it('_isInlineThinBar skips offsetWidth/offsetHeight when inline px decides or exceeds 44px', () => {
    let offsetReads = 0;
    const el = {
      tagName: 'SPAN',
      childElementCount: 0,
      textContent: '',
      closest: () => ({}),
      get offsetWidth() { offsetReads++; return 18; },
      get offsetHeight() { offsetReads++; return 2; },
    };
    assert.equal(
      inlineStyleMethods._isInlineThinBar(el, makeStyle({ width: '18px', height: '2px' })),
      true
    );
    assert.equal(
      inlineStyleMethods._isInlineThinBar(el, makeStyle({ width: '120px', 'background-color': '#111111' })),
      false
    );
    assert.equal(offsetReads, 0);
  });
});

describe('Fix 8: _teardownDynamic resets watchedIframes and watchedLinks', () => {
  it('clears WeakSet tracking so existing iframes and links re-attach listeners after teardown', async () => {
    const { DarkLiteEngine } = await import('../../src/core/engine.js');
    const iframe = {};
    const link = {};
    const oldAbort = new AbortController();
    const eng = Object.create(DarkLiteEngine.prototype);
    Object.assign(eng, {
      batchRaf: 0,
      _initialShadowScanRaf: 0,
      _htmlRescanTimer: 0,
      _noTransTimer: 0,
      _listenerAbort: oldAbort,
      _lastEarlyHintOk: true,
      _teardownGen: 0,
      prefetchedVeilUrls: new Set(),
      urgentMicrotaskQueued: false,
      pendingUiIconScan: false,
      pendingSheetSync: false,
      pendingInlineNodes: [],
      pendingAttrNodes: [],
      pendingShadowRoots: [],
      dirtyCssomSheets: new Set(),
      probeTimer: 0,
      remoteVeilTimer: 0,
      pendingRemoteCount: 0,
      remoteVeilSheet: null,
      watchedIframes: new WeakSet([iframe]),
      watchedLinks: new WeakSet([link]),
      childEngines: new Map(),
      orderedEntries: [],
      pendingIframeObservers: new Map(),
      shadowRefs: new Set(),
      metrics: {},
      _shadowAttachCache: new Map(),
      shadowDeltaCache: new Map(),
      sheetEntries: new Map(),
      _clearNoTransCleanup: () => {},
      _removeSheet: () => {},
      _stopObservers: () => {},
      _teardownInline: () => {},
      _destroyChildEngines: () => {},
      _clearCuratedOverrides: () => {},
    });

    assert.equal(eng.watchedIframes.has(iframe), true);
    assert.equal(eng.watchedLinks.has(link), true);

    eng._teardownDynamic();

    assert.equal(oldAbort.signal.aborted, true);
    assert.equal(eng.watchedIframes.has(iframe), false);
    assert.equal(eng.watchedLinks.has(link), false);
  });
});
