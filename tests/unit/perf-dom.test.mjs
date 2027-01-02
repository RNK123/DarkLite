import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { ThemeTransformer } from '../../src/core/color-math.js';
import { mergeConfig } from '../../src/core/config.js';
import { isPageNativelyDark } from '../../src/core/dark-detect.js';
import { InlineEngine } from '../../src/core/inline-engine.js';
import { DarkLiteEngine } from '../../src/core/engine.js';
import { domMethods } from '../../src/core/engine-dom.js';
import { sheetMethods } from '../../src/core/engine-sheets.js';
import { remoteMethods } from '../../src/core/engine-remote.js';
import { shadowMethods } from '../../src/core/engine-shadow.js';
import { VarGraph } from '../../src/core/var-graph.js';

function makeTransformer() {
  return new ThemeTransformer(mergeConfig(null));
}

function makeStyleDecl(init = {}) {
  const map = new Map(Object.entries(init));
  const decl = {
    get length() { return map.size; },
    getPropertyValue: (k) => map.get(k) || '',
    getPropertyPriority: () => '',
    setProperty: (k, v) => { map.set(k, String(v)); },
    removeProperty: (k) => { map.delete(k); },
  };
  return new Proxy(decl, {
    get(target, prop) {
      if (typeof prop === 'string' && /^\d+$/.test(prop)) {
        return Array.from(map.keys())[Number(prop)];
      }
      return target[prop];
    },
  });
}

function makeEl(tag, opts = {}) {
  const attrs = new Map(Object.entries(opts.attrs || {}));
  const style = opts.style || makeStyleDecl(opts.styleInit || {});
  const el = {
    nodeType: 1,
    tagName: tag.toUpperCase(),
    namespaceURI: opts.ns || 'http://www.w3.org/1999/xhtml',
    isConnected: opts.isConnected !== false,
    parentElement: opts.parentElement || null,
    firstElementChild: opts.firstElementChild || null,
    firstChild: opts.firstChild !== undefined ? opts.firstChild : (opts.textContent ? { nodeType: 3, data: opts.textContent } : null),
    childElementCount: opts.childElementCount ?? (opts.children ? opts.children.length : 0),
    textContent: opts.textContent || '',
    className: opts.className || (attrs.get('class') || ''),
    style,
    getAttribute: (k) => (attrs.has(k) ? attrs.get(k) : null),
    hasAttribute: (k) => attrs.has(k),
    setAttribute: (k, v) => {
      if (opts.onWrite) opts.onWrite('setAttribute', el, k, v);
      attrs.set(k, String(v));
    },
    removeAttribute: (k) => {
      if (opts.onWrite) opts.onWrite('removeAttribute', el, k);
      attrs.delete(k);
    },
    matches: opts.matches || (() => false),
    closest: opts.closest || (() => null),
    querySelector: opts.querySelector || (() => null),
    querySelectorAll: opts.querySelectorAll || (() => []),
    getElementsByTagName: opts.getElementsByTagName || (() => []),
    getBoundingClientRect: opts.getBoundingClientRect || (() => ({ width: 80, height: 32, top: 0, left: 0, right: 80, bottom: 32 })),
  };
  return el;
}

describe('Phase 2 DOM / Inline Engine / Observer performance optimizations', () => {
  it('processAttrSync skips subtree QSA/shadow walks and skips UI icon scan for non-color style mutations', () => {
    const tr = makeTransformer();
    const eng = new InlineEngine(tr, null, { smartIcons: true });
    let qsaCalls = 0;
    let imgTagCalls = 0;
    let uiScans = 0;
    eng.scheduleUiIconScan = () => { uiScans++; };

    const container = makeEl('DIV', {
      attrs: { style: 'transform: translateY(120px); opacity: 0.9;' },
      firstElementChild: makeEl('SPAN'),
      childElementCount: 50,
      querySelectorAll: () => { qsaCalls++; return []; },
      getElementsByTagName: () => { imgTagCalls++; return []; },
    });

    const processed = eng.processAttrSync([container], 2.0);
    assert.equal(processed, 0, 'non-color style attr on untouched element must skip processElement');
    assert.equal(qsaCalls, 0, 'attribute mutation must never run subtree querySelectorAll');
    assert.equal(imgTagCalls, 0, 'attribute mutation must never run subtree getElementsByTagName');
    assert.equal(uiScans, 0, 'non-color style attr on untouched element must skip scheduleUiIconScan');

    const colored = makeEl('DIV', {
      attrs: { style: 'background-color: #ffffff; color: #111111;' },
      styleInit: { 'background-color': '#ffffff', color: '#111111' },
      firstElementChild: makeEl('SPAN'),
      childElementCount: 20,
      querySelectorAll: () => { qsaCalls++; return []; },
      getElementsByTagName: () => { imgTagCalls++; return []; },
    });
    const processed2 = eng.processAttrSync([colored], 2.0);
    assert.equal(processed2, 1, 'color style attr must process the mutated element itself');
    assert.equal(qsaCalls, 0, 'color style attr must still never rescan descendants');
    assert.equal(imgTagCalls, 0, 'color style attr must still never scan descendant imgs');
  });

  it('prunes unmarked/disconnected invCtrlEls & onLightEls so _inlineStyleCache re-enables immediately', () => {
    const tr = makeTransformer();
    const eng = new InlineEngine(tr, null, { smartIcons: true });
    eng._ensurePostPaintMixins();

    const pill = makeEl('BUTTON', { textContent: 'Tab' });
    eng._markInvertedCtrl(pill, false, true);
    assert.equal(eng.invCtrlEls.size, 1);
    assert.equal(eng._hasLiveLightZones(), true);

    // Unmark removes the WeakRef immediately in O(1)
    eng._unmarkInvertedCtrl(pill);
    assert.equal(eng.invCtrlEls.size, 0);
    assert.equal(eng._hasLiveLightZones(), false);

    // Disconnected onLight element is pruned lazily on check so _inlineStyleCache stays enabled
    const transient = makeEl('DIV', { attrs: { 'data-dl-on-light': '1' }, isConnected: false });
    eng.onLightEls.add(new WeakRef(transient));
    assert.equal(eng.onLightEls.size, 1);
    assert.equal(eng._hasLiveLightZones(), false, 'disconnected on-light element must be pruned');
    assert.equal(eng.onLightEls.size, 0);

    // Verify _inlineStyleCache actually populates and hits once light zones are empty
    const el1 = makeEl('DIV', {
      attrs: { style: 'background-color: #ffffff; color: #222222;' },
      styleInit: { 'background-color': '#ffffff', color: '#222222' },
      textContent: 'Hello',
    });
    eng._processInlineStyle(el1);
    assert.ok(eng._inlineStyleCache.size > 0, '_inlineStyleCache must populate when no live light zones exist');
  });

  it('isPageNativelyDark computes sampleVisibleTextLum lazily and skips TreeWalker on light pages', () => {
    let treeWalkerCalls = 0;
    const html = {
      tagName: 'HTML',
      parentElement: null,
      className: '',
      getAttribute: () => null,
    };
    const body = {
      tagName: 'BODY',
      parentElement: html,
      className: '',
      getAttribute: () => null,
    };
    const main = {
      tagName: 'MAIN',
      parentElement: body,
      className: '',
      getAttribute: () => null,
    };
    const doc = {
      documentElement: html,
      body,
      querySelector: (sel) => (sel === 'main' ? main : null),
      querySelectorAll: () => [],
      elementsFromPoint: () => [main, body],
      createTreeWalker: () => {
        treeWalkerCalls++;
        return { nextNode: () => null };
      },
    };
    const win = {
      innerWidth: 1280,
      innerHeight: 800,
      getComputedStyle: (el) => ({
        backgroundColor: el === main ? 'rgb(230, 230, 230)' : 'rgba(0, 0, 0, 0)',
        color: 'rgb(17, 17, 17)',
        colorScheme: 'light',
      }),
    };

    const res = isPageNativelyDark(doc, win);
    assert.equal(res.isDark, false);
    assert.equal(res.reason, 'light');
    assert.equal(treeWalkerCalls, 0, 'light page must not invoke sampleVisibleTextLum / createTreeWalker');
  });

  it('scanInvertedControls batches all DOM writes after the read loop and prevents nested child inversion', () => {
    const tr = makeTransformer();
    const eng = new InlineEngine(tr, null, { smartIcons: true, withoutOwnSheets: (fn) => fn() });
    eng._ensurePostPaintMixins();

    const ops = [];
    const onWrite = (kind, el) => ops.push(`write:${kind}:${el._id}`);

    const parentBtn = makeEl('BUTTON', {
      textContent: 'Selected',
      onWrite,
      matches: () => true,
      getBoundingClientRect: () => { ops.push('read:rect:parent'); return { width: 90, height: 32, top: 0, left: 0, right: 90, bottom: 32 }; },
    });
    parentBtn._id = 'parent';

    const childBtn = makeEl('BUTTON', {
      parentElement: parentBtn,
      textContent: 'Inner',
      onWrite,
      matches: () => true,
      getBoundingClientRect: () => { ops.push('read:rect:child'); return { width: 40, height: 20, top: 0, left: 0, right: 40, bottom: 20 }; },
    });
    childBtn._id = 'child';

    const siblingBtn = makeEl('BUTTON', {
      textContent: 'Other',
      onWrite,
      matches: () => true,
      getBoundingClientRect: () => { ops.push('read:rect:sibling'); return { width: 80, height: 32, top: 0, left: 100, right: 180, bottom: 32 }; },
    });
    siblingBtn._id = 'sibling';

    const scope = makeEl('DIV', {
      querySelectorAll: () => [parentBtn, childBtn, siblingBtn],
    });

    const prevWindow = globalThis.window;
    globalThis.window = {
      innerWidth: 1280,
      getComputedStyle: (el) => {
        ops.push(`read:gcs:${el._id || el.tagName}`);
        return {
          visibility: 'visible',
          backgroundColor: 'rgb(0, 0, 0)',
          backgroundImage: 'none',
          color: 'rgb(255, 255, 255)',
          transitionDuration: '0s',
          borderTopStyle: 'none',
          mixBlendMode: 'normal',
        };
      },
    };
    try {
      eng.scanInvertedControls(scope);
    } finally {
      globalThis.window = prevWindow;
    }

    assert.equal(parentBtn.getAttribute('data-dl-inv-ctrl'), '1', 'parent dark pill must be inverted');
    assert.equal(siblingBtn.getAttribute('data-dl-inv-ctrl'), '1', 'sibling dark pill must be inverted');
    assert.equal(childBtn.getAttribute('data-dl-inv-ctrl'), null, 'nested child inside pendingMarkedSet parent must not be inverted');

    const firstWriteIdx = ops.findIndex((op) => op.startsWith('write:'));
    assert.ok(firstWriteIdx > 0, 'writes must occur');
    const lastSiblingReadIdx = ops.findIndex((op) => op === 'read:rect:sibling');
    assert.ok(
      lastSiblingReadIdx < firstWriteIdx,
      `all candidate reads must finish before first DOM write (ops=${JSON.stringify(ops)})`
    );
  });

  it('DarkLiteEngine lazy-loads engine-remote and engine-shadow on demand with zero eager imports', () => {
    const engineSrc = fs.readFileSync(new URL('../../src/core/engine.js', import.meta.url), 'utf8');
    const mixinsSrc = fs.readFileSync(new URL('../../src/core/engine-mixins.js', import.meta.url), 'utf8');
    const domSrc = fs.readFileSync(new URL('../../src/core/engine-dom.js', import.meta.url), 'utf8');
    assert.match(engineSrc, /import\s+\/\*@lazy\*\/\s+\{\s*remoteMethods\s*\}\s+from\s+'\.\/engine-remote\.js'/);
    assert.match(mixinsSrc, /import\s+\/\*@lazy\*\/\s+\{\s*shadowMethods\s*\}\s+from\s+'\.\/engine-shadow\.js'/);
    assert.ok(!engineSrc.includes("from './engine-shadow.js'"), 'engine.js must not eagerly import engine-shadow.js');
    assert.ok(!domSrc.includes("from './engine-shadow.js'"), 'engine-dom.js must not eagerly import engine-shadow.js');

    const doc = {
      readyState: 'complete',
      documentElement: makeEl('HTML'),
      body: makeEl('BODY'),
      styleSheets: [],
      getElementById: () => null,
      querySelectorAll: () => [],
    };
    const win = { location: { hostname: 'example.com', href: 'https://example.com/', origin: 'https://example.com' }, self: null, top: null };
    win.self = win;
    win.top = win;
    const eng = new DarkLiteEngine({ doc, win });
    eng.active = true;
    eng.mode = 'dynamic';

    // Common non-remote checks must work via inline fast paths
    assert.equal(eng._hasActiveVeil(), false);
    assert.equal(eng._prefetchPendingLinks(), false);
    eng._refreshCachedRemoteVars();

    // On-demand hydration of remote & shadow methods works seamlessly
    assert.equal(eng._isCrossOriginHref('https://cdn.other.org/app.css'), true);
    assert.equal(eng._isCrossOriginHref('https://example.com/app.css'), false);
    assert.equal(typeof eng._processShadowRoot, 'function');
    assert.equal(typeof eng._scanShadowSubtree, 'function');

    // Regression: fresh DarkLiteEngine before remote hydration supports all 4 cache methods and forwards deferCommit
    const freshEng = new DarkLiteEngine({ doc, win });
    freshEng.active = true;
    freshEng.mode = 'dynamic';
    freshEng._setRemoteRawCache('https://cdn.other.org/a.css', '.a{color:#111}');
    assert.equal(freshEng._getRemoteRawCache('https://cdn.other.org/a.css'), '.a{color:#111}');
    freshEng._setRemoteCompiledCache('https://cdn.other.org/b.css', 'h1', '\x01.b{color:#eee}', false);
    assert.equal(freshEng._takeRemoteCompiled('https://cdn.other.org/b.css', 'h1', true), '.b{color:#eee}');

    const freshPrefetch = new DarkLiteEngine({ doc, win, fetchCss: () => new Promise(() => {}) });
    freshPrefetch.active = true;
    freshPrefetch.mode = 'dynamic';
    freshPrefetch.transformer = makeTransformer();
    freshPrefetch._makeSheet = (css, tag) => ({ css, tag, replaceSync() {} });
    let commitCalls = 0;
    freshPrefetch._commitAdoptedOrder = () => { commitCalls++; };
    freshPrefetch._prefetchRemoteUrl('https://cdn.other.org/c.css', null, true);
    clearTimeout(freshPrefetch.remoteVeilTimer);
    assert.equal(commitCalls, 0, '_prefetchRemoteUrl stub must forward deferCommit=true');
  });

  it('skips scanUiIcons & _scanDarkIndicatorDots for control-only roots and respects dot deadline', async () => {
    const tr = makeTransformer();
    const eng = new InlineEngine(tr, null, { smartIcons: true });
    eng._ensurePostPaintMixins();

    let invCalls = 0;
    let backdropCalls = 0;
    let uiIconCalls = 0;
    eng.scanInvertedControls = () => { invCalls++; };
    eng.scanBrightBackdrops = () => { backdropCalls++; };
    eng.scanUiIcons = () => { uiIconCalls++; };

    const ctrl = makeEl('BUTTON');
    const prevRaf = globalThis.requestAnimationFrame;
    globalThis.requestAnimationFrame = (fn) => { fn(); return 1; };
    try {
      eng.scheduleUiIconScan(ctrl, true);
    } finally {
      globalThis.requestAnimationFrame = prevRaf;
    }

    assert.equal(invCalls, 1, 'control-only scan must run scanInvertedControls');
    assert.equal(backdropCalls, 0, 'control-only scan must skip scanBrightBackdrops');
    assert.equal(uiIconCalls, 0, 'control-only scan must skip scanUiIcons');

    // _scanDarkIndicatorDots must immediately bail when caller deadline is already elapsed
    let qsaCalled = false;
    const dotScope = makeEl('DIV', {
      querySelectorAll: () => { qsaCalled = true; return []; },
    });
    eng._scanDarkIndicatorDots(dotScope, new Map(), [], performance.now() - 1);
    assert.equal(qsaCalled, false, '_scanDarkIndicatorDots must bail before QSA when deadline already passed');
  });

  it('skips repeated full-body BG_CONTAINER_SELECTOR QSA when sheetGen is unchanged', () => {
    const tr = makeTransformer();
    const eng = new InlineEngine(tr, null, { smartIcons: true });
    eng._ensurePostPaintMixins();
    eng.hasCssBgUrl = true;
    eng.sheetGen = 3;

    let bgQsaCount = 0;
    const body = makeEl('BODY', {
      querySelectorAll: (sel) => {
        if (sel.includes('div,section,article')) bgQsaCount++;
        return [];
      },
    });
    const prevWindow = globalThis.window;
    globalThis.window = { innerWidth: 1280, innerHeight: 800, getComputedStyle: () => ({ backgroundImage: 'none' }) };
    try {
      eng.scanBrightBackdrops(body);
      eng.scanBrightBackdrops(body);
      assert.equal(bgQsaCount, 1, 'second full-body scan at same sheetGen must skip BG_CONTAINER_SELECTOR QSA');
      eng.sheetGen = 4;
      eng.scanBrightBackdrops(body);
      assert.equal(bgQsaCount, 2, 'bumping sheetGen must re-enable full-body BG_CONTAINER_SELECTOR QSA');
    } finally {
      globalThis.window = prevWindow;
    }
  });

  it('domObserver routes attr mutations to pendingAttrNodes, stops HEADER/NAV class fan-out, consolidates subtree QSA, and gates _recomputeDeltaMetrics', () => {
    let observerCb = null;
    const prevMO = globalThis.MutationObserver;
    globalThis.MutationObserver = class {
      constructor(cb) { observerCb = cb; }
      observe() {}
      disconnect() {}
    };

    const nav = makeEl('NAV');
    const spanInNav = makeEl('SPAN', { parentElement: nav });
    const btnInNav = makeEl('BUTTON', { parentElement: nav });
    const spanInBtn = makeEl('SPAN', { parentElement: btnInNav });
    const styleEl = makeEl('DIV', { attrs: { style: 'transform: scale(1.1);' } });
    let addedQsaCalls = 0;
    const subStyle = makeEl('STYLE');
    const addedContainer = makeEl('DIV', {
      childElementCount: 1,
      querySelectorAll: () => { addedQsaCalls++; return [subStyle]; },
    });

    const scheduledUi = [];
    let recomputeCalls = 0;
    let attrSyncCalls = 0;
    const ctx = {
      ...domMethods,
      active: true,
      mode: 'dynamic',
      status: 'active',
      config: { autoDetectDark: false },
      reason: 'enabled',
      doc: { documentElement: makeEl('HTML'), body: makeEl('BODY') },
      win: {},
      isSubframe: false,
      domObserver: null,
      rootThemeObserver: null,
      pendingSheetSync: false,
      pendingInlineNodes: [],
      pendingAttrNodes: [],
      pendingShadowRoots: [],
      dirtyStyleNodes: new WeakSet(),
      dirtyCssomSheets: new Set(),
      _observedStyles: new WeakSet(),
      metrics: { lastUpdateMs: 0 },
      inlineEngine: {
        isSelfStyleMutation: () => false,
        markExternalStyleMutation: () => {},
        processSync: () => 0,
        processAttrSync: (nodes) => { attrSyncCalls += nodes.length; return 0; },
      },
      _ensureRootThemeObserver: () => {},
      _scheduleUrgentSync: () => {},
      _scheduleUiIconScan: (root, skipBackdrops) => scheduledUi.push({ root, skipBackdrops }),
      _syncAllDocumentSheets: () => false,
      _commitAdoptedOrder: () => {},
      _flushVarSheet: () => {},
      _recomputeDeltaMetrics: () => { recomputeCalls++; },
      _watchStyleNode: () => {},
      _watchStylesheetLink: () => {},
      _prefetchRemoteUrl: () => {},
      _checkIframe: () => {},
    };

    try {
      ctx._ensureDomObserver(false);
      observerCb([
        { type: 'attributes', target: spanInNav, attributeName: 'class' },
        { type: 'attributes', target: spanInBtn, attributeName: 'class' },
        { type: 'attributes', target: styleEl, attributeName: 'style' },
        { type: 'childList', target: ctx.doc.body, addedNodes: [addedContainer], removedNodes: [] },
      ]);
    } finally {
      globalThis.MutationObserver = prevMO;
    }

    assert.equal(scheduledUi.length, 1, 'descendant class toggle in <nav> must not schedule nav scan, only <button>');
    assert.equal(scheduledUi[0].root, btnInNav);
    assert.equal(scheduledUi[0].skipBackdrops, true);
    assert.deepEqual(ctx.pendingAttrNodes, [styleEl], 'style attr mutation must queue into pendingAttrNodes');
    assert.deepEqual(ctx.pendingInlineNodes, [addedContainer], 'childList addition must queue into pendingInlineNodes');
    assert.equal(addedQsaCalls, 1, 'added subtree must run only 1 consolidated querySelectorAll');

    // Flush without sheet changes must skip _recomputeDeltaMetrics and use processAttrSync
    ctx.pendingSheetSync = false;
    ctx._flushPending(true);
    assert.equal(attrSyncCalls, 1);
    assert.equal(recomputeCalls, 0, '_recomputeDeltaMetrics must not run when sheetsSynced is false');

    // Flush with sheet changes must call _recomputeDeltaMetrics
    ctx.pendingSheetSync = true;
    ctx._syncAllDocumentSheets = () => true;
    ctx._flushPending(true);
    assert.equal(recomputeCalls, 1, '_recomputeDeltaMetrics must run when sheetsSynced is true');
  });
});

describe('Round 2 DOM / Shadow / Inline / Lazy-Sheets optimizations', () => {
  it('lean shadow fast-path omits form CSS on non-form roots, skips nodeType=11 UI scan, reuses MRU cache, and upgrades on dynamic form controls', () => {
    let shadowObserverCb = null;
    const prevMO = globalThis.MutationObserver;
    const prevCSS = globalThis.CSSStyleSheet;
    globalThis.MutationObserver = class {
      constructor(cb) { shadowObserverCb = cb; }
      observe() {}
      disconnect() {}
    };
    globalThis.CSSStyleSheet = class {
      constructor() { this.cssText = ''; }
      replaceSync(css) { this.cssText = css; }
    };

    try {
      const doc = {
        readyState: 'complete',
        documentElement: makeEl('HTML'),
        body: makeEl('BODY'),
        styleSheets: [],
        querySelectorAll: () => [],
      };
      const win = {
        location: { hostname: 'example.com', href: 'https://example.com/', origin: 'https://example.com' },
        self: null,
        top: null,
        CSSStyleSheet: globalThis.CSSStyleSheet,
      };
      win.self = win;
      win.top = win;
      const eng = new DarkLiteEngine({ doc, win });
      eng.active = true;
      eng.mode = 'dynamic';
      eng.useAdopted = true;
      eng.themeHash = 't1';
      eng.transformer = makeTransformer();
      eng.varGraph = new VarGraph();
      eng.inlineEngine = new InlineEngine(eng.transformer, eng.varGraph, { smartIcons: true });
      let uiScanCalls = 0;
      eng._scheduleUiIconScan = () => { uiScanCalls++; };

      const cssText = '.card { background: #ffffff; color: #111111; }';
      const makeShadowRoot = (childEl) => {
        const styleNode = { tagName: 'STYLE', textContent: cssText, __dlOwned: false };
        const sr = {
          nodeType: 11,
          styleSheets: [{ ownerNode: styleNode, disabled: false, cssRules: null }],
          adoptedStyleSheets: [],
          firstElementChild: childEl || null,
          getRootNode() { return sr; },
        };
        return sr;
      };

      const cardDiv1 = makeEl('DIV', { textContent: 'Card 1' });
      const sr1 = makeShadowRoot(cardDiv1);
      eng._processShadowRoot(sr1);

      assert.equal(uiScanCalls, 0, 'nodeType=11 shadow root must skip _scheduleUiIconScan');
      const rec1 = eng.shadowMap.get(sr1);
      assert.equal(rec1.attached.length, 1, 'non-form shadow root must attach only 1 lean delta sheet');
      assert.ok(!rec1.attached[0].cssText.includes('input:not('), 'lean shadow sheet must omit heavy input:not() form rules');
      assert.ok(rec1.attached[0].cssText.includes(':host{color-scheme:dark;}'), 'lean shadow sheet must keep :host color-scheme');

      // Second identical shadow root hits MRU cache without recompiling and reuses exact same sheet
      const sr2 = makeShadowRoot(makeEl('DIV', { textContent: 'Card 2' }));
      eng._processShadowRoot(sr2);
      assert.equal(eng.shadowMap.get(sr2).attached[0], rec1.attached[0], 'identical <style> must share compiled sheet');
      assert.equal(eng.metrics.shadowSheetsReused, 1);

      // Shadow root with initial <button> gets [shadowFormSheet, deltaSheet]
      const btn = makeEl('BUTTON', { textContent: 'Submit' });
      const srForm = makeShadowRoot(btn);
      eng._processShadowRoot(srForm);
      const recForm = eng.shadowMap.get(srForm);
      assert.equal(recForm.attached.length, 2, 'shadow root with form control must attach form sheet + delta sheet');
      assert.ok(recForm.attached[0].cssText.includes('input:not('), 'form sheet must contain form-control rules');
      assert.equal(recForm.attached[1], rec1.attached[0], 'form shadow root still shares compiled delta sheet');

      // Dynamic <input> appended later into sr1 via sharedShadowObserver upgrades sr1 to include shadowFormSheet
      const dynInput = makeEl('INPUT');
      shadowObserverCb([{ type: 'childList', target: sr1, addedNodes: [dynInput], removedNodes: [] }]);
      assert.ok(eng.pendingShadowRoots.includes(sr1), 'dynamic form control must queue shadow root for form sheet upgrade');
      eng._processShadowRoot(sr1);
      assert.equal(rec1.attached.length, 2, 'upgraded shadow root must now attach [shadowFormSheet, deltaSheet]');
      assert.equal(rec1.attached[0], recForm.attached[0], 'shared shadowFormSheet must be reused');
    } finally {
      globalThis.MutationObserver = prevMO;
      globalThis.CSSStyleSheet = prevCSS;
    }
  });

  it('inline style cache checks Map before regex, caches non-color styles as null, and processSync skips DOM crossings after timeout', () => {
    const tr = makeTransformer();
    const eng = new InlineEngine(tr, null, { smartIcons: true });
    eng._ensureStyleMixin();

    // Non-color style caches as null on first miss
    const plain = makeEl('DIV', { attrs: { style: 'display: flex; gap: 8px;' }, textContent: 'A' });
    eng._processInlineStyle(plain);
    assert.equal(eng._inlineStyleCache.get('display: flex; gap: 8px;'), null, 'non-color style must cache as null');

    // Pre-populated cache hit bypasses regex/var checks completely
    let writeCount = 0;
    const fakeHit = {
      writes: [['color', 'rgb(220, 220, 220)', null, '']],
      origMap: new Map(),
      outAttr: 'color: rgb(220, 220, 220);',
      barSafe: true,
    };
    eng._inlineStyleCache.set('padding: 4px;', fakeHit);
    const cachedEl = makeEl('DIV', {
      attrs: { style: 'padding: 4px;' },
      style: new Proxy(makeStyleDecl(), {
        set(target, prop, val) { if (prop === 'color') writeCount++; target[prop] = val; return true; },
      }),
    });
    eng._processInlineStyle(cachedEl, false, 'padding: 4px;', false);
    assert.equal(writeCount, 1, 'cache lookup must run before COLOR_STYLE_ATTR_RE and apply cached writes');

    // processSync after timeout must enqueue remaining nodes without crossing isConnected/firstElementChild/shadowRoot
    let connectedReads = 0;
    let firstChildReads = 0;
    let shadowReads = 0;
    const makeTrackedNode = () => ({
      nodeType: 1,
      tagName: 'DIV',
      namespaceURI: 'http://www.w3.org/1999/xhtml',
      get isConnected() { connectedReads++; return true; },
      get firstElementChild() { firstChildReads++; return null; },
      get shadowRoot() { shadowReads++; return null; },
      getAttribute: () => null,
      hasAttribute: () => false,
      closest: () => null,
    });
    const nodes = Array.from({ length: 40 }, makeTrackedNode);
    const prevNow = performance.now;
    let nowVal = 100;
    performance.now = () => { nowVal += 10; return nowVal; };
    const prevRaf = globalThis.requestAnimationFrame;
    globalThis.requestAnimationFrame = () => 1;
    try {
      eng.processSync(nodes, 0.25, () => {});
    } finally {
      performance.now = prevNow;
      globalThis.requestAnimationFrame = prevRaf;
    }
    assert.ok(eng.queue.length >= 20, 'timed-out nodes must be enqueued');
    assert.ok(connectedReads < 25, `timed-out nodes must skip isConnected reads (got ${connectedReads})`);
    assert.ok(firstChildReads < 25, `timed-out nodes must skip firstElementChild reads (got ${firstChildReads})`);
    assert.equal(shadowReads < 25, true, `timed-out nodes must skip shadowRoot reads (got ${shadowReads})`);
  });

  it('DarkLiteEngine lazy-loads engine-sheets/remote/shadow via direct mangler-safe stubs with ...args forwarding', () => {
    const engineSrc = fs.readFileSync(new URL('../../src/core/engine.js', import.meta.url), 'utf8');
    const mixinsSrc = fs.readFileSync(new URL('../../src/core/engine-mixins.js', import.meta.url), 'utf8');
    assert.match(mixinsSrc, /import\s+\/\*@lazy\*\/\s+\{\s*sheetMethods\s*\}\s+from\s+'\.\/engine-sheets\.js'/);
    assert.ok(!engineSrc.includes("from './engine-sheets.js'"), 'engine.js must not eagerly import engine-sheets.js');
    assert.doesNotMatch(engineSrc, /function\s+installLazyStubs\(/, 'must not use string-array installLazyStubs (breaks private-prop mangling)');
    assert.doesNotMatch(mixinsSrc, /function\s+installLazyStubs\(/, 'must not use string-array installLazyStubs (breaks private-prop mangling)');
    assert.doesNotMatch(engineSrc, /'_makeSheet'|'_commitAdoptedOrder'|'_processShadowRoot'/, 'lazy stubs must not put _* names in string literals');
    assert.doesNotMatch(mixinsSrc, /'_makeSheet'|'_commitAdoptedOrder'|'_processShadowRoot'/, 'lazy stubs must not put _* names in string literals');

    // Every externally-called lazy mixin entry point must exist on DarkLiteEngine.prototype before mixins load
    for (const k of [
      '_makeSheet', '_setAdopted', '_ensureOverlaySheet', '_getOwnedDocSheets',
      '_attachDocumentSheets', '_detachDocumentSheets', '_commitAdoptedOrder',
      '_syncAllDocumentSheets', '_syncBaseLayerName', '_compileEntry', '_setEntryDelta',
      '_flushVarSheet', '_buildShadowBaseCss', '_getShadowBaseSheet',
      '_isCrossOriginHref', '_setRemoteRawCache', '_getRemoteRawCache',
      '_setRemoteCompiledCache', '_takeRemoteCompiled', '_prefetchRemoteUrl',
      '_watchStylesheetLink', '_readStorageDeltaStore', '_readSessionRemoteDelta',
      '_writeSessionRemoteDelta', '_readSessionLocalDelta', '_writeSessionLocalDelta',
      '_queueCrossOriginImports', '_registerCachedShadowUses', '_compileRemoteRawIntoEntry',
      '_fetchAndCompileRemote', '_fetchRemoteRaw',
      '_buildShadowLeanBaseCss', '_buildShadowFormCss', '_scanShadowSubtree',
      '_ensureSharedShadowObserver', '_processShadowRoot',
    ]) {
      assert.equal(typeof DarkLiteEngine.prototype[k], 'function', `${k} must be stubbed on DarkLiteEngine.prototype`);
    }

    // Already-dark disable() must NOT call _getOwnedDocSheets when no sheets exist
    const doc = {
      readyState: 'complete',
      documentElement: makeEl('HTML'),
      body: makeEl('BODY'),
      styleSheets: [],
      getElementById: () => null,
      querySelectorAll: () => [],
    };
    const win = { location: { hostname: 'example.com', href: 'https://example.com/', origin: 'https://example.com' }, self: null, top: null };
    win.self = win;
    win.top = win;
    const eng = new DarkLiteEngine({ doc, win });
    let sheetMixinCalls = 0;
    eng._ensureSheetMixin = () => { sheetMixinCalls++; };
    eng._ensureDomObserver = () => {};
    eng.disable('paused-native-dark', 'native-dark', true);
    assert.equal(sheetMixinCalls, 0, 'already-dark disable() must not hydrate engine-sheets.js');
  });

  it('inlineEngine.retheme updates shared cached styles in-place with exact new theme colors and reversible restoreAll', () => {
    const t1 = new ThemeTransformer(mergeConfig({ brightness: 100 }));
    const t2 = new ThemeTransformer(mergeConfig({ brightness: 80 }));
    const eng = new InlineEngine(t1, null, { smartIcons: false });

    const makeCard = () => {
      const styleMap = new Map([['background-color', '#ffffff'], ['color', '#111111']]);
      const styleObj = {
        get length() { return styleMap.size; },
        getPropertyValue: (k) => styleMap.get(k) || '',
        getPropertyPriority: () => '',
        setProperty: (k, v) => { styleMap.set(k, String(v)); },
        removeProperty: (k) => { styleMap.delete(k); },
      };
      const styleProxy = new Proxy(styleObj, {
        get(target, prop) {
          if (typeof prop === 'string' && /^\d+$/.test(prop)) return Array.from(styleMap.keys())[Number(prop)];
          if (prop === 'backgroundColor') return styleMap.get('background-color') || '';
          if (prop === 'color') return styleMap.get('color') || '';
          return target[prop];
        },
        set(target, prop, val) {
          if (prop === 'backgroundColor') { styleMap.set('background-color', String(val)); return true; }
          if (prop === 'color') { styleMap.set('color', String(val)); return true; }
          target[prop] = val;
          return true;
        },
      });
      return makeEl('DIV', {
        attrs: { style: 'background-color: #ffffff; color: #111111;' },
        style: styleProxy,
        textContent: 'Card text',
      });
    };

    const cards = [makeCard(), makeCard(), makeCard()];
    for (const c of cards) eng.processElement(c, 'DIV');
    const bgBefore = cards[0].style.getPropertyValue('background-color');
    assert.notEqual(bgBefore, '#ffffff', 'initial theme must darken white background');
    assert.equal(cards[1].style.getPropertyValue('background-color'), bgBefore);

    eng.retheme(t2, { smartIcons: false });
    const bgAfter = cards[0].style.getPropertyValue('background-color');
    assert.notEqual(bgAfter, bgBefore, 'retheme must update background color for new brightness');
    assert.equal(cards[1].style.getPropertyValue('background-color'), bgAfter, 'second shared-cache element must match retheme color');
    assert.equal(cards[2].style.getPropertyValue('background-color'), bgAfter, 'third shared-cache element must match retheme color');

    eng.restoreAll();
    for (const c of cards) {
      assert.equal(c.getAttribute('style'), 'background-color: #ffffff; color: #111111;', 'restoreAll must restore exact original inline style');
    }
  });

  it('inlineEngine.retheme terminates without duplicating touchedRefs across inline styles, legacy attrs, and SVG fills', () => {
    const t1 = new ThemeTransformer(mergeConfig({ brightness: 100 }));
    const t2 = new ThemeTransformer(mergeConfig({ brightness: 80, sepia: 35 }));
    const eng = new InlineEngine(t1, null, { smartIcons: false });

    const makeStyleProxy = (init) => {
      const styleMap = new Map(init);
      const styleObj = {
        get length() { return styleMap.size; },
        getPropertyValue: (k) => styleMap.get(k) || '',
        getPropertyPriority: () => '',
        setProperty: (k, v) => { styleMap.set(k, String(v)); },
        removeProperty: (k) => { styleMap.delete(k); },
      };
      return new Proxy(styleObj, {
        get(target, prop) {
          if (typeof prop === 'string' && /^\d+$/.test(prop)) return Array.from(styleMap.keys())[Number(prop)];
          if (prop === 'backgroundColor') return styleMap.get('background-color') || '';
          if (prop === 'color') return styleMap.get('color') || '';
          return target[prop];
        },
        set(target, prop, val) {
          if (prop === 'backgroundColor') { styleMap.set('background-color', String(val)); return true; }
          if (prop === 'color') { styleMap.set('color', String(val)); return true; }
          target[prop] = val;
          return true;
        },
      });
    };

    // 1. Inline style element
    const inlineEl = makeEl('DIV', {
      attrs: { style: 'background-color: #ffffff; color: #111111;' },
      style: makeStyleProxy([['background-color', '#ffffff'], ['color', '#111111']]),
      textContent: 'Inline',
    });

    // 2. Legacy bgcolor attribute element
    const legacyEl = makeEl('TD', {
      attrs: { bgcolor: '#f5f5f5' },
      style: makeStyleProxy([]),
      textContent: 'Cell',
    });

    // 3. SVG element with fill attribute
    const svgRoot = makeEl('svg', {
      ns: 'http://www.w3.org/2000/svg',
      attrs: { width: '24', height: '24' },
    });
    const svgEl = makeEl('path', {
      ns: 'http://www.w3.org/2000/svg',
      attrs: { fill: '#111111' },
      style: makeStyleProxy([]),
      ownerSVGElement: svgRoot,
      closest: (sel) => (sel === 'svg' ? svgRoot : null),
    });

    eng.processElement(inlineEl, 'DIV');
    eng.processElement(legacyEl, 'TD');
    eng.processElement(svgEl, 'path');

    const initialTouched = eng.touchedRefs.size;
    assert.equal(initialTouched, 3, 'all 3 elements should be tracked in touchedRefs');

    const inlineBgBefore = inlineEl.style.getPropertyValue('background-color');
    const legacyBgBefore = legacyEl.style.getPropertyValue('background-color');
    const svgFillBefore = svgEl.getAttribute('fill');
    assert.notEqual(inlineBgBefore, '#ffffff');
    assert.ok(legacyBgBefore && legacyBgBefore !== '#f5f5f5');
    assert.ok(svgFillBefore && svgFillBefore !== '#111111');

    // Retheme must terminate (no infinite loop!) and NOT grow touchedRefs with duplicate WeakRefs
    eng.retheme(t2, { smartIcons: false });
    assert.equal(eng.touchedRefs.size, initialTouched, 'retheme must not append duplicate WeakRefs to touchedRefs');
    assert.notEqual(inlineEl.style.getPropertyValue('background-color'), inlineBgBefore, 'inline style must update on retheme');
    assert.notEqual(legacyEl.style.getPropertyValue('background-color'), legacyBgBefore, 'legacy bgcolor must update on retheme');
    assert.notEqual(svgEl.getAttribute('fill'), svgFillBefore, 'SVG fill must update on retheme');

    // Second retheme back to t1 also keeps touchedRefs.size constant
    eng.retheme(t1, { smartIcons: false });
    assert.equal(eng.touchedRefs.size, initialTouched, 'repeated retheme must keep touchedRefs.size constant');
    assert.equal(legacyEl.style.getPropertyValue('background-color'), legacyBgBefore);
    assert.equal(svgEl.getAttribute('fill'), svgFillBefore);
  });
});
