import test from 'node:test';
import assert from 'node:assert/strict';

import { InlineEngine } from '../../src/core/inline-engine.js';
import {
  isExcludedCanvasBackdrop,
  applyBackdropFilterClause,
  watchPendingCanvasBackdrop,
  CANVAS_DARK_FILTER,
} from '../../src/core/inline-canvas-backdrop.js';
import { ThemeTransformer } from '../../src/core/color-math.js';
import { DEFAULT_CONFIG } from '../../src/core/config.js';

function makeFakeStyle(initial = {}) {
  const props = new Map();
  const prios = new Map();
  const obj = {
    get length() { return props.size; },
    item(i) { return Array.from(props.keys())[i] || ''; },
    getPropertyValue(k) { return props.get(k) || ''; },
    getPropertyPriority(k) { return prios.get(k) || ''; },
    setProperty(k, v, p = '') { props.set(k, String(v)); prios.set(k, p); syncKeys(); },
    removeProperty(k) { props.delete(k); prios.delete(k); syncKeys(); },
    get fill() { return props.get('fill') || ''; },
    get stroke() { return props.get('stroke') || ''; },
    get backgroundColor() { return props.get('background-color') || ''; },
    get filter() { return props.get('filter') || ''; },
    _props: props,
    _prios: prios,
  };
  function syncKeys() {
    const keys = Array.from(props.keys());
    for (let i = 0; i < keys.length; i++) obj[i] = keys[i];
  }
  for (const [k, v] of Object.entries(initial)) props.set(k, v);
  syncKeys();
  return obj;
}

function makeFakeEl(tagName, { attrs = {}, style = {}, rect = { width: 100, height: 40, left: 0, top: 0, right: 100, bottom: 40 }, children = [], textContent = '', parentElement = null, namespaceURI = 'http://www.w3.org/1999/xhtml', className = '' } = {}) {
  const attrMap = new Map(Object.entries(attrs));
  if (className && !attrMap.has('class')) attrMap.set('class', className);
  const styleObj = makeFakeStyle(style);
  const el = {
    nodeType: 1,
    tagName: tagName.toUpperCase(),
    namespaceURI,
    isConnected: true,
    parentElement,
    className: attrMap.get('class') || className || '',
    id: attrMap.get('id') || '',
    textContent,
    children,
    get childElementCount() { return this.children.length; },
    get firstChild() {
      if (this.children.length > 0) return this.children[0];
      if (this.textContent) return { nodeType: 3, data: this.textContent };
      return null;
    },
    style: styleObj,
    getAttribute(k) {
      if (k === 'style') {
        if (attrMap.has('style')) return attrMap.get('style');
        return Array.from(styleObj._props.entries()).map(([p, v]) => `${p}: ${v}`).join('; ');
      }
      return attrMap.has(k) ? attrMap.get(k) : null;
    },
    setAttribute(k, v) { attrMap.set(k, String(v)); if (k === 'class') this.className = String(v); },
    removeAttribute(k) { attrMap.delete(k); },
    hasAttribute(k) {
      if (k === 'style') return attrMap.has('style') || styleObj._props.size > 0;
      return attrMap.has(k);
    },
    getBoundingClientRect() { return rect; },
    closest(sel) {
      let cur = this;
      while (cur) {
        if (sel.includes(cur.tagName.toLowerCase())) return cur;
        if (sel.includes('[role="banner"]') && cur.getAttribute('role') === 'banner') return cur;
        if (sel.includes('[role="navigation"]') && cur.getAttribute('role') === 'navigation') return cur;
        if (sel.includes('[role="contentinfo"]') && cur.getAttribute('role') === 'contentinfo') return cur;
        cur = cur.parentElement;
      }
      return null;
    },
    querySelectorAll() { return []; },
    matches() { return false; },
  };
  for (const c of children) c.parentElement = el;
  return el;
}

test('1 [P0] inline-logos: resets probeCanvas & probeCtx on SecurityError tainting', () => {
  const origDoc = globalThis.document;
  let canvasesCreated = 0;
  globalThis.document = {
    createElement(tag) {
      if (tag === 'canvas') {
        canvasesCreated++;
        const id = canvasesCreated;
        return {
          width: 16,
          height: 16,
          getContext() {
            return {
              clearRect() {},
              drawImage() {},
              getImageData() {
                if (id === 1) {
                  const err = new Error('The canvas has been tainted by cross-origin data.');
                  err.name = 'SecurityError';
                  throw err;
                }
                // Dark monochrome pixels on transparent background
                const data = new Uint8ClampedArray(16 * 16 * 4);
                for (let i = 0; i < 64; i++) {
                  data[i * 4] = 15;
                  data[i * 4 + 1] = 15;
                  data[i * 4 + 2] = 15;
                  data[i * 4 + 3] = 255;
                }
                return { data };
              },
            };
          },
        };
      }
      return {};
    },
  };
  try {
    const engine = new InlineEngine(new ThemeTransformer(DEFAULT_CONFIG));
    engine._ensureLogoMixin();
    engine._isOnDarkSurface = () => true;
    engine._markInverted = (img) => img.setAttribute('data-dl-inv', '1');

    const crossOriginImg = makeFakeEl('img', {
      attrs: { src: 'https://cdn.other.com/avatar.png' },
      rect: { width: 32, height: 32 },
    });
    crossOriginImg.complete = true;
    crossOriginImg.naturalWidth = 32;
    crossOriginImg.naturalHeight = 32;
    crossOriginImg.currentSrc = 'https://cdn.other.com/avatar.png';

    engine._probeLogoNow(crossOriginImg);
    assert.equal(engine.probeCanvas, null, 'probeCanvas must be reset to null after SecurityError');
    assert.equal(engine.probeCtx, null, 'probeCtx must be reset to null after SecurityError');

    const sameOriginLogo = makeFakeEl('img', {
      attrs: { src: 'https://example.com/logo.png' },
      rect: { width: 120, height: 32 },
    });
    sameOriginLogo.complete = true;
    sameOriginLogo.naturalWidth = 120;
    sameOriginLogo.naturalHeight = 32;
    sameOriginLogo.currentSrc = 'https://example.com/logo.png';

    engine._probeLogoNow(sameOriginLogo);
    assert.equal(canvasesCreated, 2, 'must allocate a fresh probeCanvas after taint reset');
    assert.equal(sameOriginLogo.getAttribute('data-dl-inv'), '1', 'subsequent same-origin logo must be inverted');
  } finally {
    globalThis.document = origDoc;
  }
});

test('2 [P0] inline-style: small swatch does not poison _inlineStyleCache and barSafe rejects dark swatch lum < 0.35', () => {
  const engine = new InlineEngine(new ThemeTransformer(DEFAULT_CONFIG));
  const rawStyle = 'background-color: #222222';

  const swatch = makeFakeEl('div', {
    attrs: { class: 'w-4 h-4', style: rawStyle },
    style: { 'background-color': '#222222' },
    rect: { width: 16, height: 16 },
  });
  engine._processInlineStyle(swatch);
  assert.equal(engine._inlineStyleCache.has(rawStyle), false, 'small swatch must not populate _inlineStyleCache');

  const card = makeFakeEl('div', {
    attrs: { style: rawStyle },
    style: { 'background-color': '#222222' },
    textContent: 'Card content',
  });
  engine._processInlineStyle(card);
  const cached = engine._inlineStyleCache.get(rawStyle);
  assert.ok(cached, 'content-bearing card may populate _inlineStyleCache');
  assert.equal(cached.barSafe, false, 'dark color (lum < 0.35) must set barSafe=false');
});

test('3 [P0] inline-canvas-backdrop: applyBackdropFilterClause deduplicates existing DarkLite filter', () => {
  const origWin = globalThis.window;
  let computedFilter = 'none';
  globalThis.window = {
    getComputedStyle() {
      return { filter: computedFilter };
    },
  };
  try {
    const engine = {
      _writeInlineProp(el, prop, val) {
        el.style.setProperty(prop, val, 'important');
        computedFilter = val;
      },
      _markDimmed(el) {
        el.setAttribute('data-dl-dim', '1');
      },
    };
    const canvas = makeFakeEl('canvas');
    applyBackdropFilterClause(engine, canvas, CANVAS_DARK_FILTER);
    applyBackdropFilterClause(engine, canvas, CANVAS_DARK_FILTER);

    const out = canvas.style.getPropertyValue('filter');
    assert.equal(out, CANVAS_DARK_FILTER, 'must not stack duplicate CANVAS_DARK_FILTER clauses');
    assert.equal(out.split('invert(').length - 1, 1, 'must contain exactly one invert()');
  } finally {
    globalThis.window = origWin;
  }
});

test('4 [P1] inline-controls: _unmarkInvertedCtrl re-processes inline styles and SVG shapes', () => {
  const engine = new InlineEngine(new ThemeTransformer(DEFAULT_CONFIG));
  engine._ensurePostPaintMixins();
  const processedInline = [];
  const processedSvg = [];
  engine._processInlineStyle = (el) => processedInline.push(el);
  engine._processSvgElement = (el) => processedSvg.push(el);

  const span = makeFakeEl('span', { attrs: { style: 'color: #111' }, style: { color: '#111' } });
  const path = makeFakeEl('path', { attrs: { fill: '#111' }, namespaceURI: 'http://www.w3.org/2000/svg' });
  const btn = makeFakeEl('button', {
    attrs: { 'data-dl-inv-ctrl': '1', 'data-dl-inv-bd': '1', style: 'background-color: #fff' },
    style: { 'background-color': '#fff' },
    children: [span],
  });
  btn.querySelectorAll = (sel) => {
    if (sel.includes('span')) return [span];
    if (sel.includes('svg path')) return [path];
    return [];
  };

  engine._unmarkInvertedCtrl(btn);
  assert.equal(btn.getAttribute('data-dl-inv-ctrl'), null);
  assert.equal(btn.getAttribute('data-dl-inv-bd'), null);
  assert.ok(processedInline.includes(btn), 'control itself must be re-processed');
  assert.ok(processedInline.includes(span), 'styled text descendant must be re-processed');
  assert.ok(processedSvg.includes(path), 'SVG shape descendant must be re-processed');
});

test('5 [P1] inline-svg: rescues attribute-less <text> inside illustration SVGs', () => {
  const engine = new InlineEngine(new ThemeTransformer(DEFAULT_CONFIG));
  const svgRoot = makeFakeEl('svg', { namespaceURI: 'http://www.w3.org/2000/svg' });
  const textEl = makeFakeEl('text', {
    namespaceURI: 'http://www.w3.org/2000/svg',
    textContent: 'Axis Label',
    parentElement: svgRoot,
  });
  textEl.ownerSVGElement = svgRoot;
  textEl.closest = (sel) => (sel === 'svg' ? svgRoot : null);
  engine._ensureSvgMixin();
  engine._classifySvg = () => 'illustration';
  engine._hasAncestorSvgFill = () => false;

  engine._processSvgElement(textEl);
  assert.equal(textEl.getAttribute('fill'), engine.transformer.textCss, 'illustration <text> without fill must be rescued');
});

test('6 [P1] inline-canvas-backdrop: isExcludedCanvasBackdrop walks 8 ancestors & detects WebGL/chart attrs', () => {
  // Deep ancestor at depth 7 with webgl/game class
  let ancestor = makeFakeEl('div', { className: 'three-scene-wrapper' });
  let cur = ancestor;
  for (let i = 0; i < 6; i++) {
    const next = makeFakeEl('div', { parentElement: cur });
    cur = next;
  }
  const deepCanvas = makeFakeEl('canvas', { parentElement: cur });
  assert.equal(isExcludedCanvasBackdrop(deepCanvas), true, 'must exclude canvas with matching ancestor at depth 7');

  const threeCanvas = makeFakeEl('canvas', { attrs: { 'data-engine': 'three.js r160' } });
  assert.equal(isExcludedCanvasBackdrop(threeCanvas), true, 'must exclude Three.js data-engine canvas');

  const echartsCanvas = makeFakeEl('canvas', { attrs: { 'data-zr-dom-id': 'zr_0' } });
  assert.equal(isExcludedCanvasBackdrop(echartsCanvas), true, 'must exclude ECharts data-zr-dom-id canvas');

  const heroCanvas = makeFakeEl('canvas', { className: 'hero-sky-backdrop' });
  assert.equal(isExcludedCanvasBackdrop(heroCanvas), false, 'must allow decorative hero sky canvas');
});

test('7 [P1] inline-backdrops: BODY-container full-viewport <img> with overlaid text is not skipped; positioned gradient scrims are evaluated', () => {
  const origWin = globalThis.window;
  globalThis.window = {
    innerWidth: 1280,
    innerHeight: 800,
    getComputedStyle(el) {
      return {
        backgroundImage: el._bgImg || 'none',
        backgroundSize: 'cover',
        backgroundRepeat: 'no-repeat',
        position: el._pos || 'static',
        color: 'rgb(240, 240, 240)',
      };
    },
  };
  try {
    const engine = new InlineEngine(new ThemeTransformer(DEFAULT_CONFIG));
    engine._ensurePostPaintMixins();
    engine.hasCssBgUrl = true;

    const body = makeFakeEl('body', { rect: { width: 1280, height: 800 } });
    const heroImg = makeFakeEl('img', {
      attrs: { src: 'https://example.com/hero.jpg' },
      rect: { width: 1280, height: 800, left: 0, top: 0, right: 1280, bottom: 800 },
      parentElement: body,
    });
    heroImg.complete = true;
    heroImg.naturalWidth = 1280;
    heroImg.naturalHeight = 800;
    heroImg.currentSrc = 'https://example.com/hero.jpg';

    const gradOverlay = makeFakeEl('div', {
      rect: { width: 600, height: 300, left: 0, top: 0, right: 600, bottom: 300 },
      textContent: 'Hero Title',
      parentElement: body,
    });
    gradOverlay._bgImg = 'linear-gradient(180deg, #ffffff, #f0f0f0)';
    gradOverlay._pos = 'absolute';

    const normalGrad = makeFakeEl('div', {
      rect: { width: 600, height: 300, left: 0, top: 0, right: 600, bottom: 300 },
      textContent: 'Normal Section',
      parentElement: body,
    });
    normalGrad._bgImg = 'linear-gradient(180deg, #ffffff, #f0f0f0)';
    normalGrad._pos = 'static';

    body.querySelectorAll = (sel) => {
      if (sel.includes('img')) return [heroImg];
      return [gradOverlay, normalGrad];
    };

    engine._findBackdropContainer = () => body;
    engine._findOverlaidLightText = () => ({ textEls: [gradOverlay], textRects: [gradOverlay.getBoundingClientRect()] });
    engine._isOccludedNegativeZ = () => false;
    engine._sampleMediaLuminance = () => 0.85;
    let dimmedImg = false;
    engine._applyBackdropDimFilter = (el) => { if (el === heroImg) dimmedImg = true; };
    engine._markOnLight = () => {};
    const evaluatedBg = [];
    engine._evaluateOrigTextAndDim = (items) => {
      for (const it of items) evaluatedBg.push(it.el);
    };

    engine.scanBrightBackdrops(body);
    assert.equal(dimmedImg, true, 'full-viewport BODY <img> with overlaid light text must be dimmed');
    assert.ok(evaluatedBg.includes(gradOverlay), 'positioned gradient-only scrim must be evaluated');
    assert.ok(!evaluatedBg.includes(normalGrad), 'normal static gradient div must be skipped');
  } finally {
    globalThis.window = origWin;
  }
});

test('8 [P1] inline-ui-icons: probedBgSvgs WeakMap re-probes on URL/<use href> change & clears data-dl-inv in light zone', () => {
  const origWin = globalThis.window;
  let curBgImg = 'url("https://example.com/a.svg")';
  globalThis.window = {
    getComputedStyle() {
      return {
        backgroundImage: curBgImg,
        backgroundColor: 'rgba(0,0,0,0)',
        maskImage: 'none',
        webkitMaskImage: 'none',
        borderTopWidth: '0px',
        borderBottomWidth: '0px',
        borderLeftWidth: '0px',
        borderRightWidth: '0px',
        borderTopStyle: 'none',
        borderBottomStyle: 'none',
      };
    },
  };
  try {
    const engine = new InlineEngine(new ThemeTransformer(DEFAULT_CONFIG));
    engine._ensurePostPaintMixins();
    const inspected = [];
    engine._inspectExternalSvgAndInvert = (el, url, frag) => {
      inspected.push([el, url, frag]);
      el.setAttribute('data-dl-inv', '1');
    };
    let onDark = true;
    engine._isOnDarkSurface = () => onDark;

    const icon = makeFakeEl('span', { rect: { width: 20, height: 20 } });
    engine._inspectUiChromeElement(icon, false, new Map(), null);
    assert.equal(inspected.length, 1);
    assert.equal(icon.getAttribute('data-dl-inv'), '1');

    // Swap URL -> must re-probe
    curBgImg = 'url("https://example.com/b.svg")';
    engine._inspectUiChromeElement(icon, false, new Map(), null);
    assert.equal(inspected.length, 2, 'swapping background-image URL must trigger re-probe');

    // Move into light zone -> must clear data-dl-inv
    onDark = false;
    engine._inspectUiChromeElement(icon, false, new Map(), null);
    assert.equal(icon.getAttribute('data-dl-inv'), null, 'entering light zone must clear data-dl-inv');
  } finally {
    globalThis.window = origWin;
  }
});

test('9 [P2] inline-logos chrome reserve budget & inline-canvas-backdrop IntersectionObserver fallback', () => {
  const engine = new InlineEngine(new ThemeTransformer(DEFAULT_CONFIG));
  engine._ensureLogoMixin();
  engine.probeCount = 96;

  const header = makeFakeEl('header');
  const headerLogo = makeFakeEl('img', { parentElement: header });
  const bodyImg = makeFakeEl('img', { parentElement: makeFakeEl('main') });

  assert.equal(engine._hasLogoProbeBudget(bodyImg), false, 'non-chrome img must stop at MAX_LOGO_PROBES=96');
  assert.equal(engine._hasLogoProbeBudget(headerLogo), true, 'header logo must use chrome reserve budget');
  engine.probeCount = 112;
  assert.equal(engine._hasLogoProbeBudget(headerLogo), false, 'chrome reserve budget must cap at 96+16=112');

  // IntersectionObserver fallback when CANVAS_RETRY_DELAYS exhausts
  const origIO = globalThis.IntersectionObserver;
  let observedTarget = null;
  globalThis.IntersectionObserver = class {
    constructor(cb) { this.cb = cb; }
    observe(t) { observedTarget = t; }
    unobserve() {}
    disconnect() {}
  };
  try {
    const canvas = makeFakeEl('canvas');
    canvas.width = 800;
    canvas.height = 400;
    engine.canvasRetryCount.set(canvas, 6);
    watchPendingCanvasBackdrop(engine, canvas, makeFakeEl('div'));
    assert.equal(observedTarget, canvas, 'must attach IntersectionObserver once fixed retry delays exhaust');
  } finally {
    globalThis.IntersectionObserver = origIO;
  }
});

test('10 [Live] inline-ui-icons: lifts dark wikipedia cdx-radio__icon and lemonde li.ds-dot-nav__dot on dark surfaces', () => {
  const origWin = globalThis.window;
  globalThis.window = {
    getComputedStyle(el) {
      return {
        backgroundImage: 'none',
        backgroundColor: 'rgb(24, 26, 27)',
        borderRadius: '50%',
      };
    },
  };
  try {
    const engine = new InlineEngine(new ThemeTransformer(DEFAULT_CONFIG));
    engine._ensurePostPaintMixins();
    engine._isOnDarkSurface = () => true;

    const radioIcon = makeFakeEl('span', { className: 'cdx-radio__icon', rect: { width: 18, height: 18 } });
    const dotLi = makeFakeEl('li', { className: 'ds-dot-nav__dot', rect: { width: 9, height: 9 } });
    const scope = makeFakeEl('div');
    scope.querySelectorAll = (sel) => {
      assert.ok(sel.includes('radio__icon'), 'INDICATOR_DOT_SELECTOR must include radio__icon');
      assert.ok(sel.includes('dot'), 'INDICATOR_DOT_SELECTOR must include dot');
      return [radioIcon, dotLi];
    };

    const writes = [];
    engine._scanDarkIndicatorDots(scope, new Map(), writes, performance.now() + 50);
    const touched = writes.map((w) => w[1]);
    assert.ok(touched.includes(radioIcon), 'cdx-radio__icon must have its dark bg lifted');
    assert.ok(touched.includes(dotLi), 'li.ds-dot-nav__dot must have its dark bg lifted');
  } finally {
    globalThis.window = origWin;
  }
});

test('inline-backdrops: positioned bright gradient overlay gets scrimmed even when probeImage is set', () => {
  const origWin = globalThis.window;
  const gradEl = makeFakeEl('div', { className: 'hero-grad-scrim', rect: { width: 400, height: 240 } });
  const textEl = makeFakeEl('span', { textContent: 'Hero Title', rect: { width: 120, height: 24 } });
  const gradStyles = new Map([
    [gradEl, { position: 'absolute', backgroundImage: 'linear-gradient(180deg, rgba(255,255,255,0.9), rgba(240,240,240,0.85))', backgroundSize: 'auto', backgroundRepeat: 'repeat', color: 'rgb(20, 20, 20)', visibility: 'visible', opacity: '1' }],
    [textEl, { color: 'rgb(20, 20, 20)', visibility: 'visible', opacity: '1' }],
  ]);
  globalThis.window = {
    innerWidth: 1280,
    innerHeight: 800,
    getComputedStyle: (el) => gradStyles.get(el) || { color: 'rgb(20, 20, 20)', backgroundImage: 'none', position: 'static', backgroundRepeat: 'repeat', backgroundSize: 'auto', visibility: 'visible', opacity: '1' },
  };
  try {
    const engine = new InlineEngine(new ThemeTransformer(DEFAULT_CONFIG));
    engine.withoutOwnSheets = (fn) => fn();
    engine.probeImage = async () => null;
    engine._ensurePostPaintMixins();
    const scrimApplied = [];
    engine._applyBgImageScrim = (el, bgImg, alpha) => { scrimApplied.push({ el, bgImg, alpha }); };
    engine._markOnLight = () => {};
    engine._evaluateOrigTextAndDim([{
      kind: 'bg',
      el: gradEl,
      textEls: [textEl],
      bgImg: 'linear-gradient(180deg, rgba(255,255,255,0.9), rgba(240,240,240,0.85))',
      bgUrl: '',
      region: null,
      isCoverBg: false,
      isGradientOverlay: true,
    }]);
    assert.equal(scrimApplied.length, 1, 'gradient overlay must hit scrim path even when probeImage is set');
    assert.equal(scrimApplied[0].el, gradEl);
  } finally {
    globalThis.window = origWin;
  }
});
