import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { ThemeTransformer } from '../../src/core/color-math.js';
import { mergeConfig } from '../../src/core/config.js';
import { isPageNativelyDark } from '../../src/core/dark-detect.js';
import { InlineEngine } from '../../src/core/inline-engine.js';
import { DarkLiteEngine } from '../../src/core/engine.js';
import { domMethods } from '../../src/core/engine-dom.js';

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
    const domSrc = fs.readFileSync(new URL('../../src/core/engine-dom.js', import.meta.url), 'utf8');
    assert.match(engineSrc, /import\s+\/\*@lazy\*\/\s+\{\s*remoteMethods\s*\}\s+from\s+'\.\/engine-remote\.js'/);
    assert.match(engineSrc, /import\s+\/\*@lazy\*\/\s+\{\s*shadowMethods\s*\}\s+from\s+'\.\/engine-shadow\.js'/);
    assert.ok(!domSrc.includes("from './engine-shadow.js'"), 'engine-dom.js must not eagerly import engine-shadow.js');

    const doc = {
      readyState: 'complete',
      documentElement: makeEl('HTML'),
      body: makeEl('BODY'),
      styleSheets: [],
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
