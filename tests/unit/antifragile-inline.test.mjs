import { test } from 'node:test';
import assert from 'node:assert/strict';
import { inlineBackdropMethods } from '../../src/core/inline-backdrops.js';
import { inlineControlHelperMethods } from '../../src/core/inline-controls-helpers.js';
import { inlineUiIconMethods } from '../../src/core/inline-ui-icons.js';
import { inlineLogoMethods } from '../../src/core/inline-logos.js';
import { inlineSvgMethods } from '../../src/core/inline-svg.js';
import { InlineEngine } from '../../src/core/inline-engine.js';
import { coalesceUiRoots } from '../../src/core/inline-roots.js';
import { observeCanvasResize, pruneObservedCanvases } from '../../src/core/inline-canvas-backdrop.js';
import { runVisualAudit } from '../../src/core/visual-audit.js';
import { ThemeTransformer } from '../../src/core/color-math.js';

function makeMockEl(tag, opts = {}) {
  const attrs = new Map(Object.entries(opts.attrs || {}));
  const styleMap = new Map(Object.entries(opts.style || {}));
  const el = {
    nodeType: 1,
    tagName: tag.toUpperCase(),
    namespaceURI: opts.namespaceURI || 'http://www.w3.org/1999/xhtml',
    id: opts.id || '',
    className: opts.className || '',
    textContent: opts.textContent ?? '',
    value: opts.value ?? '',
    disabled: !!opts.disabled,
    open: !!opts.open,
    isContentEditable: !!opts.isContentEditable,
    isConnected: opts.isConnected !== false,
    parentElement: opts.parentElement || null,
    parentNode: opts.parentElement || null,
    children: [],
    childNodes: [],
    currentSrc: opts.currentSrc || '',
    complete: opts.complete !== false,
    naturalWidth: opts.naturalWidth ?? 32,
    naturalHeight: opts.naturalHeight ?? 32,
    get childElementCount() { return this.children.length; },
    get firstElementChild() { return this.children[0] || null; },
    get firstChild() { return this.childNodes[0] || null; },
    getAttribute(k) { return attrs.has(k) ? attrs.get(k) : null; },
    setAttribute(k, v) { attrs.set(k, String(v)); },
    removeAttribute(k) { attrs.delete(k); },
    hasAttribute(k) { return attrs.has(k); },
    getBoundingClientRect: opts.getBoundingClientRect || (() => opts.rect || { left: 0, top: 0, right: 100, bottom: 40, width: 100, height: 40 }),
    matches: opts.matches || (() => false),
    closest: opts.closest || (() => null),
    contains(other) {
      let cur = other;
      while (cur) { if (cur === this) return true; cur = cur.parentElement; }
      return false;
    },
    querySelector: opts.querySelector || (() => null),
    querySelectorAll: opts.querySelectorAll || (() => []),
    getElementsByTagName: opts.getElementsByTagName || (() => []),
    style: {
      setProperty(p, v) { styleMap.set(p, v); },
      getPropertyValue(p) { return styleMap.get(p) || ''; },
      removeProperty(p) { styleMap.delete(p); },
    },
  };
  if (opts.textContent) {
    el.childNodes.push({ nodeType: 3, nodeValue: opts.textContent, data: opts.textContent });
  }
  return el;
}

// 1. P0 _probeRemoteBackdrop null fallback (firefox-text-on-image regression)
test('_probeRemoteBackdrop falls back to dim/scrim on null when fallbackOnNull=true and skips white-on-dark-hero', async () => {
  const dimmed = [];
  const scrimmed = [];
  const marked = [];
  const makeCtx = (probeRes) => ({
    _gen: 1,
    transformer: new ThemeTransformer({ mode: 'dark' }),
    probedRemoteBackdrops: new WeakSet(),
    probeImage: async () => probeRes,
    _resolveHttpUrl: (u) => u,
    _cachedImageProbe: (_k, _req, cb) => cb(probeRes),
    _applyBackdropDimFilter: (el) => { dimmed.push(el); el.setAttribute('data-dl-dim', '1'); },
    _applyBgImageScrim: (el, bg) => { scrimmed.push([el, bg]); el.setAttribute('data-dl-dim', '1'); },
    _markOnLight: (els, el) => marked.push([els, el]),
    _probeRemoteBackdrop: inlineBackdropMethods._probeRemoteBackdrop,
  });

  // (a) Cross-origin <img> with dark overlaid text + probe returning null -> must fall back to dim + _markOnLight
  const img = makeMockEl('img', { attrs: { src: 'https://cdn.example.com/wave.png' } });
  const heading = makeMockEl('h2', { textContent: 'Dark text' });
  const ctxNull = makeCtx(null);
  ctxNull._probeRemoteBackdrop(img, [heading], { rx: 0, ry: 0, rw: 1, rh: 1 }, null, null, true);
  assert.equal(dimmed.length, 1);
  assert.equal(img.getAttribute('data-dl-dim'), '1');
  assert.equal(marked.length, 1);

  // (b) Cross-origin CSS background-image with fallbackOnNull=true -> falls back to scrim
  const hero = makeMockEl('div');
  ctxNull._probeRemoteBackdrop(hero, [heading], null, 'https://cdn.example.com/bg.jpg', 'url("https://cdn.example.com/bg.jpg")', true);
  assert.equal(scrimmed.length, 1);

  // (c) White text on dark hero (fallbackOnNull=false) + probe returning null -> NEVER dims
  const darkHeroImg = makeMockEl('img', { attrs: { src: 'https://cdn.example.com/dark-hero.jpg' } });
  ctxNull._probeRemoteBackdrop(darkHeroImg, [heading], null, null, null, false);
  assert.equal(dimmed.length, 1);
  assert.equal(darkHeroImg.getAttribute('data-dl-dim'), null);

  // (d) Verified dark image (meanLum < 0.32) even when fallbackOnNull=true -> NEVER dims
  const darkImg = makeMockEl('img', { attrs: { src: 'https://cdn.example.com/dark.jpg' } });
  const ctxDark = makeCtx({ meanLum: 0.12, opaqueRatio: 1 });
  ctxDark._probeRemoteBackdrop(darkImg, [heading], null, null, null, true);
  assert.equal(dimmed.length, 1);
  assert.equal(darkImg.getAttribute('data-dl-dim'), null);
});

// 2. P1 _isEligibleInvControl guards & cross-frame _invCtrlFgSig
test('_isEligibleInvControl excludes disabled/aria-disabled/readonly/popover/contenteditable and _invCtrlFgSig uses ownerDocument.defaultView', () => {
  const base = (extra = {}) => makeMockEl('button', { textContent: 'Save', rect: { width: 64, height: 32 }, ...extra });
  assert.ok(inlineControlHelperMethods._isEligibleInvControl(base(), 1280));
  assert.equal(inlineControlHelperMethods._isEligibleInvControl(base({ disabled: true }), 1280), null);
  assert.equal(inlineControlHelperMethods._isEligibleInvControl(base({ attrs: { disabled: '' } }), 1280), null);
  assert.equal(inlineControlHelperMethods._isEligibleInvControl(base({ attrs: { 'aria-disabled': 'true' } }), 1280), null);
  assert.equal(inlineControlHelperMethods._isEligibleInvControl(base({ attrs: { readonly: '' } }), 1280), null);
  assert.equal(inlineControlHelperMethods._isEligibleInvControl(base({ attrs: { popover: 'auto' } }), 1280), null);
  assert.equal(inlineControlHelperMethods._isEligibleInvControl(base({ isContentEditable: true }), 1280), null);
  assert.equal(inlineControlHelperMethods._isEligibleInvControl(base({ attrs: { contenteditable: 'true' } }), 1280), null);
  // contenteditable="false" should still be eligible
  assert.ok(inlineControlHelperMethods._isEligibleInvControl(base({ attrs: { contenteditable: 'false' } }), 1280));

  // Cross-frame _invCtrlFgSig must use el.ownerDocument.defaultView.getComputedStyle
  let frameCalls = 0;
  let globalCalls = 0;
  const origWin = globalThis.window;
  globalThis.window = { getComputedStyle: () => { globalCalls++; return { color: 'rgb(0,0,0)', fill: 'none', stroke: 'none' }; } };
  try {
    const frameWin = {
      getComputedStyle: (n) => {
        frameCalls++;
        return n.tagName === 'SVG'
          ? { color: 'rgb(200, 200, 200)' }
          : { fill: 'rgb(255, 255, 255)', stroke: 'none' };
      },
    };
    const pathEl = makeMockEl('path');
    const svgEl = makeMockEl('svg', { querySelector: () => pathEl });
    const btn = makeMockEl('button', { textContent: '', querySelector: () => svgEl });
    btn.ownerDocument = { defaultView: frameWin };
    const sig = inlineControlHelperMethods._invCtrlFgSig(btn, { color: 'rgb(240, 240, 240)' });
    assert.equal(frameCalls, 2);
    assert.equal(globalCalls, 0);
    assert.equal(sig, 'rgb(240, 240, 240)|rgb(200, 200, 200)|rgb(255, 255, 255)|none');
  } finally {
    if (origWin === undefined) delete globalThis.window;
    else globalThis.window = origWin;
  }
});

// 3. P1 _flushPseudoBarBatch zero interleaved reflows + _dotScanTimers cleanup in restoreAll()
test('_flushPseudoBarBatch batches all removeAttribute calls before any getComputedStyle call and restoreAll clears _dotScanTimers', async () => {
  const ops = [];
  const makeBtn = (id) => {
    const b = makeMockEl('button', { id, attrs: { 'data-dl-pseudo-bar': 'before' } });
    const origRem = b.removeAttribute.bind(b);
    const origSet = b.setAttribute.bind(b);
    b.removeAttribute = (k) => { ops.push(`rem:${id}`); origRem(k); };
    b.setAttribute = (k, v) => { ops.push(`set:${id}:${v}`); origSet(k, v); };
    return b;
  };
  const b1 = makeBtn('b1');
  const b2 = makeBtn('b2');
  const origWin = globalThis.window;
  globalThis.window = {
    getComputedStyle: (el, pseudo) => {
      if (pseudo) ops.push(`read:${el.id}:${pseudo}`);
      return {
        content: '""', width: '18px', height: '2px',
        backgroundColor: 'rgb(20, 20, 20)', borderRadius: '0px',
        maskImage: 'none', borderTopStyle: 'none', borderBottomStyle: 'none',
      };
    },
  };
  try {
    const engine = {
      _readPseudoBarTokens: inlineUiIconMethods._readPseudoBarTokens,
      _flushPseudoBarBatch: inlineUiIconMethods._flushPseudoBarBatch,
      _isDarkNeutralColor: () => true,
      _isOnDarkSurface: () => true,
    };
    const writes = [];
    engine._flushPseudoBarBatch([
      { el: b1, isChromeSelf: true, isSelectedTab: false, prevAttr: 'before' },
      { el: b2, isChromeSelf: true, isSelectedTab: false, prevAttr: 'before' },
    ], new Map(), writes);
    const firstReadIdx = ops.findIndex((o) => o.startsWith('read:'));
    const lastRemIdx = ops.findLastIndex((o) => o.startsWith('rem:'));
    const firstSetIdx = ops.findIndex((o) => o.startsWith('set:'));
    assert.ok(lastRemIdx < firstReadIdx, `all removeAttribute must precede reads: ${ops.join(', ')}`);
    assert.ok(firstReadIdx < firstSetIdx, `all reads must precede restore writes: ${ops.join(', ')}`);
  } finally {
    if (origWin === undefined) delete globalThis.window;
    else globalThis.window = origWin;
  }

  // Verify restoreAll() clears _dotScanTimers so callbacks never fire post-restore
  let fired = false;
  const eng = new InlineEngine(new ThemeTransformer({ mode: 'dark' }));
  eng._dotScanTimers = new Set();
  const tid = setTimeout(() => { fired = true; }, 25);
  eng._dotScanTimers.add(tid);
  eng.restoreAll();
  assert.equal(eng._dotScanTimers.size, 0);
  await new Promise((r) => setTimeout(r, 45));
  assert.equal(fired, false);
});

// 4. P1 Switch thumb lift (radix-ui rt-SwitchThumb)
test('lifts dark neutral 18x18 rounded switch thumb on dark surface', () => {
  const sw = makeMockEl('button', { attrs: { role: 'switch' }, className: 'rt-SwitchRoot' });
  const thumb = makeMockEl('span', {
    className: 'rt-SwitchThumb',
    parentElement: sw,
    rect: { width: 18, height: 18 },
  });
  const origWin = globalThis.window;
  globalThis.window = {
    getComputedStyle: () => ({
      visibility: 'visible', opacity: '1',
      backgroundColor: 'rgb(24, 26, 27)', backgroundImage: 'none',
      borderRadius: '9999px', maskImage: 'none', boxShadow: 'none',
      borderTopStyle: 'none', borderBottomStyle: 'none',
    }),
  };
  try {
    const writes = [];
    const ctx = {
      transformer: new ThemeTransformer({ mode: 'dark' }),
      _inspectUiChromeElement: inlineUiIconMethods._inspectUiChromeElement,
      _inspectPseudoBars: () => {},
      _isDarkNeutralColor: () => true,
      _isOnDarkSurface: () => true,
    };
    ctx._inspectUiChromeElement(thumb, false, new Map(), writes);
    assert.ok(writes.some((w) => w[1] === thumb && w[2] === 'background-color'), 'switch thumb should be lifted');
  } finally {
    if (origWin === undefined) delete globalThis.window;
    else globalThis.window = origWin;
  }
});

// 5. P1 Canvas ResizeObserver unobserve leak fix
test('observeCanvasResize & pruneObservedCanvases unobserve disconnected canvases', () => {
  const unobserved = [];
  let roCb = null;
  const origRO = globalThis.ResizeObserver;
  globalThis.ResizeObserver = class {
    constructor(cb) { roCb = cb; }
    observe() {}
    unobserve(el) { unobserved.push(el); }
    disconnect() {}
  };
  try {
    const engine = {
      transformer: {},
      observedCanvases: new WeakSet(),
      canvasRetryCount: new WeakMap(),
      checkedBackdropSig: new WeakMap(),
      scheduleUiIconScan: () => {},
    };
    const c1 = makeMockEl('canvas');
    const c2 = makeMockEl('canvas');
    observeCanvasResize(engine, c1);
    observeCanvasResize(engine, c2);
    assert.equal(engine._observedCanvasSet.size, 2);

    c1.isConnected = false;
    pruneObservedCanvases(engine);
    assert.ok(unobserved.includes(c1));
    assert.equal(engine._observedCanvasSet.has(c1), false);

    // Also unobserve inside ResizeObserver callback when dimmed
    c2.setAttribute('data-dl-dim', '1');
    roCb([{ target: c2 }]);
    assert.ok(unobserved.includes(c2));
    assert.equal(engine._observedCanvasSet.size, 0);
  } finally {
    if (origRO === undefined) delete globalThis.ResizeObserver;
    else globalThis.ResizeObserver = origRO;
  }
});

// 6. P1 CORS-tainted logo negative cache (bounded 512)
test('caches CORS-tainted SecurityError URLs in bounded _corsTaintedLogoUrls and skips repeated canvas draws', () => {
  let drawCalls = 0;
  const origDoc = globalThis.document;
  globalThis.document = {
    createElement: () => ({
      width: 0, height: 0,
      getContext: () => ({
        clearRect() {},
        drawImage() { drawCalls++; },
        getImageData() {
          const e = new Error('The canvas has been tainted by cross-origin data');
          e.name = 'SecurityError';
          throw e;
        },
      }),
    }),
  };
  try {
    const engine = {
      smartIcons: true,
      probeImage: null,
      probedImgs: new WeakSet(),
      probedBgSvgs: new WeakMap(),
      probeCount: 0,
      _eagerLogoQueue: [],
      _getCachedLogoVerdict: () => undefined,
      _hasLogoProbeBudget: () => true,
      _isOnDarkSurface: () => false,
      _isInChromeLandmark: () => true,
      _markCorsTaintedLogoUrl: inlineLogoMethods._markCorsTaintedLogoUrl,
      _probeLogoNow: inlineLogoMethods._probeLogoNow,
      checkImage: inlineLogoMethods.checkImage,
    };
    const url = 'https://cdn.example.org/brand.png';
    const img1 = makeMockEl('img', { currentSrc: url, rect: { width: 80, height: 24 }, naturalWidth: 80, naturalHeight: 24 });
    engine._probeLogoNow(img1, new Map());
    assert.equal(drawCalls, 1);
    assert.ok(engine._corsTaintedLogoUrls.has(url));

    // Second image with same tainted URL must NOT draw onto canvas again
    const img2 = makeMockEl('img', { currentSrc: url, rect: { width: 80, height: 24 }, naturalWidth: 80, naturalHeight: 24 });
    engine._probeLogoNow(img2, new Map());
    assert.equal(drawCalls, 1);

    // Bounded cap at 512 entries
    for (let i = 0; i < 600; i++) engine._markCorsTaintedLogoUrl(`https://cdn.example.org/i${i}.png`);
    assert.equal(engine._corsTaintedLogoUrls.size, 512);
  } finally {
    if (origDoc === undefined) delete globalThis.document;
    else globalThis.document = origDoc;
  }
});

// 7. P1 _getSvgRenderedSize cache invalidation on CSS style/class/sheetGen resize
test('_getSvgRenderedSize invalidates cached rect when style, class, or sheetGen changes', () => {
  let rect = { width: 24, height: 24 };
  let rectCalls = 0;
  const svg = makeMockEl('svg', {
    getBoundingClientRect: () => { rectCalls++; return rect; },
  });
  const engine = { sheetGen: 1, _svgLayoutEpoch: 0, _getSvgRenderedSize: inlineSvgMethods._getSvgRenderedSize };

  assert.deepEqual(engine._getSvgRenderedSize(svg), { w: 24, h: 24 });
  assert.deepEqual(engine._getSvgRenderedSize(svg), { w: 24, h: 24 });
  assert.equal(rectCalls, 1);

  // CSS style resize invalidates cache
  rect = { width: 180, height: 60 };
  svg.setAttribute('style', 'width: 180px; height: 60px');
  assert.deepEqual(engine._getSvgRenderedSize(svg), { w: 180, h: 60 });
  assert.equal(rectCalls, 2);

  // Class resize invalidates cache
  rect = { width: 320, height: 120 };
  svg.className = 'w-80';
  assert.deepEqual(engine._getSvgRenderedSize(svg), { w: 320, h: 120 });
  assert.equal(rectCalls, 3);
});

// 8. P1 coalesceUiRoots O(roots * depth) LCA
test('coalesceUiRoots computes exact LCA for 300 deeply nested nodes in linear time', () => {
  const body = { tagName: 'BODY', isConnected: true, nodeType: 1, parentElement: null };
  const doc = { body };
  const chart = { tagName: 'DIV', isConnected: true, nodeType: 1, parentElement: body, ownerDocument: doc };
  const leaves = [];
  for (let i = 0; i < 300; i++) {
    let cur = chart;
    for (let d = 0; d < 12; d++) {
      cur = { tagName: 'DIV', isConnected: true, nodeType: 1, parentElement: cur, ownerDocument: doc };
    }
    leaves.push(cur);
  }
  const t0 = performance.now();
  const out = coalesceUiRoots(leaves);
  const dt = performance.now() - t0;
  assert.deepEqual(out, [chart]);
  assert.ok(dt < 50, `LCA took too long: ${dt}ms`);
});

// 9 & 10. P1 visual-audit time-budget, spatial bucketing, 4-side borders, SVG <text>, data:image/svg+xml, ::placeholder, ::backdrop, overMedia gradient, WCAG & iframes
test('visual-audit covers time-budget, 4-side borders, SVG <text>, dark SVG <img>, ::placeholder, ::backdrop, gradient overMedia, WCAG & cross-origin iframes', () => {
  const styles = new Map();
  const pseudoStyles = new Map();
  const baseStyle = {
    display: 'block', visibility: 'visible', opacity: '1', filter: 'none',
    backgroundColor: 'rgba(0, 0, 0, 0)', backgroundImage: 'none', color: 'rgb(232, 230, 227)',
    fontSize: '16px', fontWeight: '400', boxShadow: 'none', mixBlendMode: 'normal',
    borderTopStyle: 'none', borderRightStyle: 'none', borderBottomStyle: 'none', borderLeftStyle: 'none',
    borderTopWidth: '0px', borderRightWidth: '0px', borderBottomWidth: '0px', borderLeftWidth: '0px',
    overflow: 'visible', colorScheme: 'dark',
  };
  const setStyle = (el, s) => styles.set(el, { ...baseStyle, ...s });

  const html = makeMockEl('html', { rect: { left: 0, top: 0, right: 1280, bottom: 820, width: 1280, height: 820 } });
  const body = makeMockEl('body', { parentElement: html, rect: { left: 0, top: 0, right: 1280, bottom: 820, width: 1280, height: 820 } });
  setStyle(html, { backgroundColor: 'rgb(24, 26, 27)' });
  setStyle(body, { backgroundColor: 'rgb(24, 26, 27)' });

  // (a) Bottom-only white border (phantom-white-border on non-top side)
  const card = makeMockEl('div', {
    id: 'bottom-border-card', parentElement: body,
    rect: { left: 10, top: 10, right: 210, bottom: 60, width: 200, height: 50 },
  });
  setStyle(card, { borderBottomStyle: 'solid', borderBottomWidth: '1px', borderBottomColor: 'rgb(255, 255, 255)' });

  // (b) Inline SVG <text> with dark fill on dark background
  const svg = makeMockEl('svg', { parentElement: body, rect: { left: 10, top: 70, right: 210, bottom: 130, width: 200, height: 60 } });
  const svgText = makeMockEl('text', {
    id: 'svg-label', parentElement: svg, textContent: 'Chart Label',
    namespaceURI: 'http://www.w3.org/2000/svg',
    rect: { left: 20, top: 80, right: 120, bottom: 100, width: 100, height: 20 },
  });
  setStyle(svg, {});
  setStyle(svgText, { fill: 'rgb(30, 32, 34)', color: 'rgb(232, 230, 227)' });

  // (c) Dark monochrome data:image/svg+xml <img>
  const svgImg = makeMockEl('img', {
    id: 'dark-svg-img', parentElement: body,
    currentSrc: 'data:image/svg+xml,<svg xmlns="http://www.w3.org/2000/svg"><path fill="#111111" d="M0 0h10v10z"/></svg>',
    rect: { left: 10, top: 140, right: 42, bottom: 172, width: 32, height: 32 },
  });
  setStyle(svgImg, {});

  // (d) Input with low-contrast ::placeholder
  const inp = makeMockEl('input', {
    id: 'search-box', parentElement: body, attrs: { placeholder: 'Search...' },
    rect: { left: 10, top: 180, right: 210, bottom: 214, width: 200, height: 34 },
  });
  setStyle(inp, { backgroundColor: 'rgb(24, 26, 27)' });
  pseudoStyles.set(`${inp.id}::placeholder`, { color: 'rgb(30, 32, 34)', opacity: '1' });

  // (e) Dialog with bright ::backdrop
  const dlg = makeMockEl('dialog', {
    id: 'modal-dlg', parentElement: body, open: true,
    rect: { left: 100, top: 100, right: 400, bottom: 300, width: 300, height: 200 },
  });
  setStyle(dlg, { backgroundColor: 'rgb(30, 32, 34)' });
  pseudoStyles.set(`${dlg.id}::backdrop`, { display: 'block', visibility: 'visible', backgroundColor: 'rgb(250, 250, 250)' });

  // (f) Gradient + url() background-image (overMedia with gradient fallback contrast check)
  const banner = makeMockEl('div', {
    id: 'grad-banner', parentElement: body, textContent: 'Low contrast over gradient',
    rect: { left: 10, top: 320, right: 310, bottom: 360, width: 300, height: 40 },
  });
  setStyle(banner, {
    backgroundImage: 'linear-gradient(rgb(20, 20, 20), rgb(25, 25, 25)), url("https://example.com/bg.jpg")',
    color: 'rgb(34, 36, 38)',
  });

  // (g) Good WCAG AAA text
  const goodP = makeMockEl('p', {
    id: 'good-text', parentElement: body, textContent: 'High contrast text',
    rect: { left: 10, top: 380, right: 210, bottom: 404, width: 200, height: 24 },
  });
  setStyle(goodP, { color: 'rgb(240, 240, 240)' });

  // (h) Cross-origin iframe (contentDocument throws)
  const xFrame = makeMockEl('iframe', {
    id: 'xo-embed', parentElement: body,
    rect: { left: 10, top: 420, right: 310, bottom: 620, width: 300, height: 200 },
  });
  Object.defineProperty(xFrame, 'contentDocument', { get() { throw new Error('SecurityError'); } });
  setStyle(xFrame, {});

  const allEls = [card, svg, svgText, svgImg, inp, dlg, banner, goodP, xFrame];
  body.querySelectorAll = (sel) => (sel === '*' ? allEls : []);
  const win = {
    innerWidth: 1280,
    innerHeight: 820,
    getComputedStyle: (el, pseudo) => {
      if (pseudo) return pseudoStyles.get(`${el.id}${pseudo}`) || { content: 'none', display: 'none' };
      return styles.get(el) || baseStyle;
    },
  };
  const doc = {
    documentElement: html,
    body,
    defaultView: win,
    location: { href: 'https://example.test/', hostname: 'example.test' },
    querySelectorAll: (sel) => (sel === 'iframe' ? [xFrame] : []),
  };

  const report = runVisualAudit(doc, { maxMs: 2500 });
  assert.equal(report.timedOut, false);
  assert.ok(report.byPattern['phantom-white-border'] >= 1, 'should catch bottom-only white border');
  assert.ok(report.byPattern['dark-on-dark-text'] >= 2, 'should catch SVG <text> and gradient-backed overMedia text');
  assert.ok(report.byPattern['dark-svg-img-on-dark'] >= 1, 'should catch dark data:image/svg+xml <img>');
  assert.ok(report.byPattern['low-contrast-placeholder'] >= 1, 'should catch low-contrast ::placeholder');
  assert.ok(report.byPattern['bright-pseudo-backdrop'] >= 1, 'should catch bright ::backdrop');
  assert.ok(report.wcag.checked >= 3 && report.wcag.aaPass >= 1 && report.wcag.aaFail >= 1);
  assert.equal(report.iframes.crossOrigin, 1);

  // Time-budget guard test with huge element list and tiny maxMs
  const manyEls = [];
  for (let i = 0; i < 2000; i++) {
    const p = makeMockEl('p', { parentElement: body, textContent: 'x', rect: { left: 0, top: 0, right: 50, bottom: 20, width: 50, height: 20 } });
    setStyle(p, {});
    manyEls.push(p);
  }
  body.querySelectorAll = () => manyEls;
  const origNow = performance.now.bind(performance);
  let ticks = 0;
  performance.now = () => (ticks++ * 10);
  try {
    const timed = runVisualAudit(doc, { maxMs: 5 });
    assert.equal(timed.timedOut, true);
  } finally {
    performance.now = origNow;
  }
});
