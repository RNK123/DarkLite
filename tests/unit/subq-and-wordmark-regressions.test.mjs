import test from 'node:test';
import assert from 'node:assert/strict';
import { ThemeTransformer } from '../../src/core/color-math.js';
import { VarGraph } from '../../src/core/var-graph.js';
import { compileCssText } from '../../src/core/sheet-text.js';
import { isDarkMonochromeRasterData } from '../../src/core/raster-logo.js';
import { inlineLogoMethods } from '../../src/core/inline-logos.js';
import { domMethods } from '../../src/core/engine-dom.js';
import { inlineControlMethods } from '../../src/core/inline-controls.js';
import { buildOverlayCss } from '../../src/core/sheet-base-css.js';
import { sheetMethods } from '../../src/core/engine-sheets.js';

function makeCanvas16(painter) {
  const data = new Uint8ClampedArray(16 * 16 * 4);
  for (let y = 0; y < 16; y++) {
    for (let x = 0; x < 16; x++) {
      const px = painter(x, y);
      if (!px) continue;
      const off = (y * 16 + x) * 4;
      data[off] = px[0];
      data[off + 1] = px[1];
      data[off + 2] = px[2];
      data[off + 3] = px[3] ?? 255;
    }
  }
  return data;
}

test('compileCssText preserves rules and :root vars after Tailwind v4 escaped quotes and braces in selectors', () => {
  const css = [
    '@layer utilities{',
    '.before\\:bg-linear-to-r:before{background-image:linear-gradient(var(--tw-gradient-stops))}',
    '.before\\:content-\\[\\\'\\\'\\]:before{--tw-content:"";content:var(--tw-content)}',
    '.after\\:content-\\[\\"x\\"\\]:after{content:"x"}',
    '.w-\\[\\{1\\}\\]{width:1px}',
    '.data-\\[active\\=true\\]\\:text-foreground[data-active=true]{color:var(--foreground)}',
    '}',
    ':root{--ink:#0f0e0d;--foreground:var(--ink);}',
  ].join('');

  const vg = new VarGraph();
  const transformer = new ThemeTransformer({});
  const res = compileCssText(css, 1, transformer, vg, {});
  const out = typeof res === 'string' ? res : res.css;
  vg.propagate();
  const varCss = vg.emitCss(transformer, {});

  assert.match(
    out,
    /data-active=true\]\{color:var\(--_dl-t-foreground,\s*var\(--foreground\)\);?\}/,
    'active-state rule after escaped-quote selector must be compiled'
  );
  assert.match(varCss, /--_dl-t-ink:/, ':root --ink token after @layer utilities must emit --_dl-t-ink');
  assert.doesNotMatch(varCss, /--_dl-t-ink:\s*#0f0e0d\b/i, '--_dl-t-ink must be lifted to a light ink color');
});

test('isDarkMonochromeRasterData lifts wide two-tone PNG wordmarks (Suez/SubQ) while rejecting light-text & shaded renders', () => {
  // Suez pattern: ~40% bright lime-green swirl + ~60% flat dark-navy #1d2458 text on transparent bg
  const suezPng = makeCanvas16((x, y) => {
    if (y < 4 || y > 11) return null;
    if (x >= 1 && x <= 5 && ((x + y) % 2 === 0 || y === 6 || y === 9)) return [140, 210, 40, 255];
    if (x >= 7 && x <= 14 && (y === 5 || y === 8 || y === 10 || x === 8 || x === 11 || x === 14)) return [29, 36, 88, 255];
    return null;
  });
  assert.equal(isDarkMonochromeRasterData(suezPng, false, false, true), true, 'Suez two-tone dark-navy PNG wordmark');

  // SubQ / Subquadratic pattern: ~40% colorful 4-square emblem + ~60% flat black text on transparent bg
  const subqPng = makeCanvas16((x, y) => {
    if (y < 4 || y > 11) return null;
    if (x >= 1 && x <= 4 && y >= 5 && y <= 10) {
      return x <= 2 ? (y <= 7 ? [255, 226, 55, 255] : [8, 52, 188, 255]) : (y <= 7 ? [235, 82, 30, 255] : [63, 125, 49, 255]);
    }
    if (x >= 6 && x <= 14 && (y === 5 || y === 8 || y === 10 || x === 7 || x === 10 || x === 13)) return [12, 12, 12, 255];
    return null;
  });
  assert.equal(isDarkMonochromeRasterData(subqPng, false, false, true), true, 'SubQ two-tone colorful-emblem + black PNG wordmark');

  // White-text wordmark + colored mark -> must NOT invert
  const whiteTextLogo = makeCanvas16((x, y) => {
    if (y < 4 || y > 11) return null;
    if (x >= 1 && x <= 4 && y >= 5 && y <= 10) return [235, 82, 30, 255];
    if (x >= 6 && x <= 10 && (y === 5 || y === 10)) return [15, 15, 15, 255];
    if (x >= 11 && x <= 14 && (y === 5 || y === 8 || y === 10)) return [245, 245, 245, 255];
    return null;
  });
  assert.equal(isDarkMonochromeRasterData(whiteTextLogo, false, false, true), false, 'must not invert logo containing white text');

  // 3D-shaded dark grayscale photo -> must NOT invert
  const shadedRender = makeCanvas16((x, y) => {
    if (x < 2 || x > 13 || y < 2 || y > 13) return null;
    const l = Math.min(255, Math.round(10 + (x - 2) * 7 + (y - 2) * 3));
    return [l, l, l, 255];
  });
  assert.equal(isDarkMonochromeRasterData(shadedRender, false, false, true), false, 'must reject 3D-shaded grayscale render');
});

test('_isDarkMonochromeSvgText accepts horizontal multi-color-emblem + black wordmarks (SubQ) and rejects square/light-text SVGs', () => {
  const subqSvg = `<svg viewBox="0 0 154.45 38.97" xmlns="http://www.w3.org/2000/svg">
    <path style="fill:#000000" d="M0 0"/>
    <path style="fill:#000000" d="M1 0"/>
    <path style="fill:#000000" d="M2 0"/>
    <path style="fill:#000000" d="M3 0"/>
    <path style="fill:#ffe237" d="M4 0"/>
    <path style="fill:#888888" d="M5 0"/>
    <path style="fill:#0834bc" d="M6 0"/>
    <path style="fill:#3f7d31" d="M7 0"/>
    <path style="fill:#eb521e" d="M8 0"/>
  </svg>`;
  assert.equal(inlineLogoMethods._isDarkMonochromeSvgText(subqSvg), true, 'horizontal SubQ lockup SVG must invert');

  const squareSvg = subqSvg.replace('viewBox="0 0 154.45 38.97"', 'viewBox="0 0 40 40"');
  assert.equal(inlineLogoMethods._isDarkMonochromeSvgText(squareSvg), false, 'square colorful SVG must not invert');

  const whiteSvg = subqSvg.replace('fill:#000000', 'fill:#ffffff');
  assert.equal(inlineLogoMethods._isDarkMonochromeSvgText(whiteSvg), false, 'SVG with white fill must not invert');
});

test('engine-dom MutationObserver re-probes <img> on src swap and syncs subframe CSSOM insertRule growth', () => {
  const origMO = globalThis.MutationObserver;
  let capturedCb = null;
  let observedOpts = null;
  globalThis.MutationObserver = class MockMO {
    constructor(cb) { capturedCb = cb; }
    observe(_target, opts) { observedOpts = opts; }
    disconnect() {}
  };

  try {
    const img = {
      tagName: 'IMG',
      nodeType: 1,
      _attrs: { 'data-dl-inv': '1', src: 'blob:https://mail.proton.me/abc' },
      getAttribute(k) { return this._attrs[k] ?? null; },
      removeAttribute(k) { delete this._attrs[k]; },
    };
    const checked = [];
    const styleSheet = { ownerNode: { tagName: 'STYLE' }, cssRules: [{}, {}] };
    const ctx = {
      ...domMethods,
      active: true,
      mode: 'dynamic',
      isSubframe: true,
      config: { autoDetectDark: false },
      reason: 'site-forced',
      doc: {
        documentElement: { tagName: 'HTML' },
        body: { tagName: 'BODY' },
        styleSheets: [styleSheet],
      },
      win: {},
      sheetEntries: new Map([[styleSheet, { ruleCount: 1 }]]),
      dirtyCssomSheets: new Set(),
      dirtyStyleNodes: new Set(),
      pendingInlineNodes: [],
      pendingAttrNodes: [],
      pendingShadowRoots: [],
      pendingSheetSync: false,
      inlineEngine: {
        probedImgs: new WeakSet([img]),
        probedRemoteImgs: new WeakSet([img]),
        probedBgSvgs: new WeakSet([img]),
        checkImage(el) { checked.push(el); },
      },
      _ensureRootThemeObserver() {},
      _scheduleUrgentSync() {},
      _scheduleUiIconScan() {},
    };

    ctx._ensureDomObserver(false);
    assert.ok(observedOpts.attributeFilter.includes('src'), 'SUBTREE_OBSERVE_ATTRS must include src');

    // 1. Proxied <img> src swap clears probedImgs/data-dl-inv and re-checks image
    capturedCb([{ type: 'attributes', attributeName: 'src', target: img }]);
    assert.equal(ctx.inlineEngine.probedImgs.has(img), false, 'probedImgs cleared on img src swap');
    assert.equal(img.getAttribute('data-dl-inv'), null, 'stale data-dl-inv removed on img src swap');
    assert.deepEqual(checked, [img], 'checkImage re-invoked on img src swap');

    // 2. Subframe childList insertion triggers CSSOM ruleCount check on <style> sheets
    const addedDiv = { tagName: 'DIV', nodeType: 1, childElementCount: 0, className: '' };
    capturedCb([{ type: 'childList', target: ctx.doc.body, addedNodes: [addedDiv], removedNodes: [] }]);
    assert.equal(ctx.pendingSheetSync, true, 'subframe pendingSheetSync set when <style> cssRules grew via insertRule');
    assert.equal(ctx.dirtyCssomSheets.has(styleSheet), true, 'grew <style> sheet added to dirtyCssomSheets');
  } finally {
    globalThis.MutationObserver = origMO;
  }
});

test('scanInvertedControls recheckMarked suppresses CSS transitions via data-dl-recheck so transitioning primary buttons stay inverted', () => {
  const overlayCss = buildOverlayCss(new ThemeTransformer({}), { smartIcons: true });
  assert.match(overlayCss, /\[data-dl-recheck="1"\][^{]*\{transition:none!important/, 'overlayCss must disable transitions during recheck');

  const attrs = new Map([['data-dl-inv-ctrl', '1']]);
  let inWithoutOwn = false;
  const btn = {
    nodeType: 1,
    tagName: 'BUTTON',
    isConnected: true,
    className: 'bg-primary text-primary-foreground transition-colors',
    id: '',
    textContent: 'Generate new API key',
    childElementCount: 0,
    parentElement: null,
    getAttribute(k) { return attrs.has(k) ? attrs.get(k) : null; },
    setAttribute(k, v) { attrs.set(k, String(v)); },
    removeAttribute(k) { attrs.delete(k); },
    hasAttribute(k) { return attrs.has(k); },
    matches(sel) { return sel.includes('button'); },
    getBoundingClientRect() { return { width: 160, height: 36 }; },
    querySelector() { return null; },
    querySelectorAll() { return []; },
  };
  const body = {
    nodeType: 1,
    tagName: 'BODY',
    isConnected: true,
    getAttribute() { return null; },
    matches() { return false; },
    querySelectorAll() { return [btn]; },
  };
  btn.parentElement = body;

  const origWin = globalThis.window;
  globalThis.window = {
    innerWidth: 1280,
    getComputedStyle(el) {
      if (el === body) return { backgroundColor: 'rgb(240, 237, 232)', colorScheme: 'light' };
      if (inWithoutOwn) {
        return {
          backgroundColor: 'rgb(15, 14, 13)',
          backgroundImage: 'none',
          color: 'rgb(240, 237, 232)',
          borderTopStyle: 'none',
          transitionDuration: '0s',
          visibility: 'visible',
        };
      }
      // Simulate CSS `transition-colors`: if `data-dl-inv-ctrl` was stripped WITHOUT
      // `data-dl-recheck="1"`, computed style is still mid-transition at light `#d6d7d7`!
      const isStillLight = el.getAttribute('data-dl-inv-ctrl') === '1' || el.getAttribute('data-dl-recheck') !== '1';
      return {
        backgroundColor: isStillLight ? 'rgb(214, 215, 215)' : 'rgb(26, 25, 24)',
        backgroundImage: 'none',
        color: isStillLight ? 'rgb(18, 19, 19)' : 'rgb(218, 215, 211)',
        borderTopStyle: 'none',
        transitionDuration: el.getAttribute('data-dl-recheck') === '1' ? '0s' : '0.15s',
        visibility: 'visible',
      };
    },
  };

  try {
    const ie = Object.assign(Object.create(inlineControlMethods), {
      transformer: new ThemeTransformer({}),
      sheetGen: 2,
      invCtrlState: new WeakMap([[btn, { sig: 'old', sheetGen: 1, inverted: true, hasBorder: false }]]),
      invCtrlEls: new Set(),
      onLightEls: new Set(),
      origStyles: new WeakMap(),
      origAttrs: new WeakMap(),
      _revertInlineProp() {},
      _collectInvertBlendTargets() {},
      _applyInvertBlendNorm() {},
      _snapshotTempRestore() {},
      _restoreTempProps() {},
      _findNearestAncestorSurface() { return { el: null, bg: '' }; },
      _getInvCtrlClassKey() { return 'btn-primary'; },
      _getInvCtrlStableKey() { return 'btn-primary'; },
      withoutOwnSheets(fn) {
        inWithoutOwn = true;
        try { return fn(); } finally { inWithoutOwn = false; }
      },
    });

    ie.scanInvertedControls([body]);
    assert.equal(btn.getAttribute('data-dl-inv-ctrl'), '1', 'transitioning primary button must remain inverted after recheck');
    assert.equal(btn.getAttribute('data-dl-recheck'), null, 'temporary data-dl-recheck attribute must be cleaned up');
  } finally {
    globalThis.window = origWin;
  }
});

test('_syncAllDocumentSheets does not bump sheetGen when a small runtime <style> (e.g. react-remove-scroll) is removed', () => {
  let bumps = 0;
  const runtimeSheet = { ownerNode: { tagName: 'STYLE' }, cssRules: [] };
  const ctx = Object.assign(Object.create(sheetMethods), {
    doc: { styleSheets: [] },
    sheetEntries: new Map([[runtimeSheet, {
      id: 99,
      src: runtimeSheet,
      isRuntimeStyle: true,
      crossOrigin: false,
      stats: { totalRules: 2, rewrittenRules: 0, skippedRules: 2 },
    }]]),
    orderedEntries: [],
    dirtyCssomSheets: new Set(),
    dirtyStyleNodes: new Set(),
    varGraph: { clearSheet() {} },
    transformer: { theme: { smartIcons: true } },
    isSubframe: false,
    _forcedColors: false,
    _hasMajorSheetSynced: true,
    nativeDarkChecked: true,
    inlineEngine: { bumpSheetGen() { bumps++; } },
    _collectSourceSheets() { return []; },
    _syncBaseLayerName() {},
  });

  const changed = ctx._syncAllDocumentSheets();
  assert.equal(changed, true);
  assert.equal(ctx._lastSyncMajor, false, 'removing a small runtime <style> must not mark majorChanged');
  assert.equal(bumps, 0, 'removing a small runtime <style> must not bump sheetGen');
});

test('compileCssText lifts translucent color-mix(..., var(--...) 60%, transparent) text opacity for dark-mode WCAG AA contrast', () => {
  const css = [
    '.text-60{color:color-mix(in oklab,var(--sidebar-foreground) 60%,transparent)}',
    '.text-20{color:color-mix(in oklab,var(--sidebar-foreground) 20%,transparent)}',
    '.text-80{color:color-mix(in oklab,var(--sidebar-foreground) 80%,transparent)}',
    ':root{--sidebar-foreground:#0f0e0d;}',
  ].join('');

  const vg = new VarGraph();
  const transformer = new ThemeTransformer({});
  const res = compileCssText(css, 1, transformer, vg, {});
  const out = typeof res === 'string' ? res : res.css;

  assert.match(out, /\.text-60\{color:color-mix\(in oklab,\s*var\(--_dl-t-sidebar-foreground,\s*var\(--sidebar-foreground\)\) 75\.5%,\s*transparent\);?\}/, '60% translucent var() text must be lifted to 75.5%');
  assert.match(out, /\.text-20\{color:color-mix\(in oklab,\s*var\(--_dl-t-sidebar-foreground,\s*var\(--sidebar-foreground\)\) 20%,\s*transparent\);?\}/, 'low (<25%) decorative opacity stays untouched');
  assert.match(out, /\.text-80\{color:color-mix\(in oklab,\s*var\(--_dl-t-sidebar-foreground,\s*var\(--sidebar-foreground\)\) 80%,\s*transparent\);?\}/, 'high (>75%) opacity stays untouched');
});
