// test/phase2-inline-engine.test.js
import test from 'node:test';
import assert from 'node:assert/strict';

// ---------- Minimal mock helpers ----------
function makeEl(tag = 'DIV') {
  const attrs = {};
  const style = {};
  const children = [];
  const el = {
    tagName: tag,
    nodeType: 1,
    namespaceURI: 'http://www.w3.org/1999/xhtml',
    parentElement: null,
    _children: children,
    childElementCount: 0,
    firstChild: null,
    firstElementChild: null,
    textContent: '',
    className: '',
    isConnected: true,
    getAttribute: (k) => (k in attrs ? attrs[k] : null),
    setAttribute: (k, v) => { attrs[k] = String(v); },
    removeAttribute: (k) => { delete attrs[k]; },
    hasAttribute: (k) => Object.prototype.hasOwnProperty.call(attrs, k),
    querySelectorAll: (sel) => [],
    querySelector: () => null,
    closest: () => null,
    contains: () => false,
    getBoundingClientRect: () => ({ width: 0, height: 0, left: 0, top: 0, right: 0, bottom: 0 }),
    style,
  };
  Object.defineProperty(el, 'children', { get: () => children });
  return el;
}

// ---------- Test 1: read-before-write batching ----------
test('1. _markOnLight batches reads before writes', async () => {
  const seq = [];
  const makeText = (n) => {
    const el = makeEl('SPAN');
    el.getComputedStyle = () => ({ backgroundColor: 'rgb(0,0,0)', backgroundImage: 'none' });
    return el;
  };
  const backdrop = makeEl('DIV');
  const engine = {
    onLightEls: new Set(), keepColorEls: new Set(), _hasLightZone: false,
    _collectInvertBlendTargets() {},
    _applyInvertBlendNorm() {},
    _revertInlineProp() {},
    onNeedOverlay: null,
    touchedRefs: new Set(),
    origStyles: new WeakMap(),
    origSvgAttrs: new WeakMap(),
  };
  // attach method
  const { inlineBackdropMethods } = await import('../../src/core/inline-backdrops.js');
  Object.assign(engine, inlineBackdropMethods);

  // monkeypatch window
  global.window = { getComputedStyle: (el) => { seq.push('R'); return { backgroundColor: 'rgb(255,255,255)', backgroundImage: 'none', borderTopWidth: '0' }; } };
  const t1 = makeText(1), t2 = makeText(2);
  // track setAttribute
  const origSet = t1.setAttribute.bind(t1);
  t1.setAttribute = (k, v) => { seq.push('W'); origSet(k, v); };
  const origSet2 = t2.setAttribute.bind(t2);
  t2.setAttribute = (k, v) => { seq.push('W'); origSet2(k, v); };

  engine._markOnLight([t1, t2], backdrop);

  // find last R index and first W index
  let lastR = -1, firstW = Infinity;
  seq.forEach((x, i) => { if (x === 'R') lastR = Math.max(lastR, i); if (x === 'W' && i < firstW) firstW = i; });
  assert.ok(lastR < firstW, `reads must precede writes; seq=${seq.join('')}`);
});

// ---------- Test 2: SVG WeakMap caching ----------
test('2. SVG WeakMap caching', async () => {
  const { inlineSvgMethods } = await import('../../src/core/inline-svg.js');
  const engine = { svgSizeCache: null, origSvgAttrs: new WeakMap(), touchedRefs: new Set(), transformer: { textCss: '#fff' }, stats: { inlineTouched: 0 } };
  Object.assign(engine, inlineSvgMethods);

  // 2a: _getSvgRenderedSize caches
  const svg = makeEl('svg');
  svg.getAttribute = (k) => (k === 'width' ? '' : k === 'height' ? '' : null);
  let rectCalls = 0;
  svg.getBoundingClientRect = () => { rectCalls++; return { width: 100, height: 50 }; };
  engine._getSvgRenderedSize(svg);
  engine._getSvgRenderedSize(svg);
  assert.equal(rectCalls, 1);

  // 2b: _svgHasExplicitPaint caches querySelectorAll
  const svg2 = makeEl('svg');
  svg2.childElementCount = 3;
  let qCalls = 0;
  svg2.querySelectorAll = (sel) => { qCalls++; return []; };
  engine.svgExplicitPaintCache = null;
  engine._svgHasExplicitPaint(svg2);
  engine._svgHasExplicitPaint(svg2);
  assert.equal(qCalls, 1);

  // invalidate on fill mutation
  engine.svgExplicitPaintCache = engine.svgExplicitPaintCache || new WeakMap();
  // ensure cache populated
  engine._svgHasExplicitPaint(svg2);
  const before = engine.svgExplicitPaintCache.get(svg2);
  assert.ok(before);
  // trigger invalidation via _setSvgAttr
  engine.origSvgAttrs = new WeakMap();
  engine.touchedRefs = new Set();
  engine._inRetheme = true;
  // make ownerSVGElement
  const child = makeEl('path');
  child.ownerSVGElement = svg2;
  child.tagName = 'path';
  child.setAttribute('fill', '#000');
  engine._setSvgAttr(child, 'fill', '#fff', '#000');
  assert.equal(engine.svgExplicitPaintCache.get(svg2), undefined);

  // 2c: _classifySvgColorRole never calls path.getBoundingClientRect()
  const { ROLE: REAL_ROLE } = await import('../../src/core/constants.js');
  const root = makeEl('svg');
  root.getAttribute = (k) => (k === 'viewBox' ? '0 0 100 50' : k === 'width' ? '100' : k === 'height' ? '50' : '');
  root.viewBox = { baseVal: { width: 100, height: 50 } };
  root.querySelectorAll = () => ({ length: 0 });
  root.childElementCount = 1;
  root.getBoundingClientRect = () => ({ width: 100, height: 50 });
  const parsed = [0, 0, 0, 1];
  const barPath = makePathEl("M0 0 H100 V50 H0 Z");
  barPath.getBoundingClientRect = () => { throw new Error('path rect should not be called'); };
  const roleDarkBar = engine._classifySvgColorRole(barPath, 'fill', parsed, 'diagram', root, false);
  assert.equal(roleDarkBar, 'DARK_BAR');
  const dotPath = makePathEl("M0 0 L6 0 L3 6 Z");
  dotPath.getBoundingClientRect = () => { throw new Error('path rect should not be called'); };
  const roleText = engine._classifySvgColorRole(dotPath, 'fill', parsed, 'diagram', root, false);
  assert.equal(roleText, REAL_ROLE.TEXT);
});

function makePathEl(d) {
  const el = makeEl('path');
  el.getAttribute = (k) => (k === 'd' ? d : k === 'class' ? '' : null);
  el.tagName = 'path';
  el.ownerSVGElement = null;
  el.closest = () => null;
  el.querySelector = () => null;
  return el;
}

// ---------- Test 3: indicator-dot rect-read cap ----------
test('3. _scanDarkIndicatorDots rect-read cap', async () => {
  const { inlineUiIconMethods } = await import('../../src/core/inline-ui-icons.js');
  const engine = { checkedDots: new Set(), transformer: { textCss: '#fff', textRgb: [255, 255, 255] }, _isOnDarkSurface: () => false };
  Object.assign(engine, inlineUiIconMethods);

  // create 800 empty spans
  const spans = [];
  for (let i = 0; i < 800; i++) {
    const sp = makeEl('SPAN');
    sp.isConnected = true;
    sp.childElementCount = 0;
    sp.firstChild = null;
    sp.getBoundingClientRect = () => ({ width: 0, height: 0 });
    spans.push(sp);
  }
  const scope = makeEl('DIV');
  scope.querySelectorAll = (sel) => spans;
  scope.getElementsByTagName = () => [];
  scope.isConnected = true;

  let rectCalls = 0;
  // wrap each span's getBoundingClientRect to count
  for (const sp of spans) {
    const orig = sp.getBoundingClientRect;
    sp.getBoundingClientRect = () => { rectCalls++; return orig(); };
  }

  engine._scanDarkIndicatorDots(scope, new Map(), [], 0, 0);
  assert.ok(rectCalls <= 600, `rectCalls=${rectCalls}`);
});

// ---------- Test 4: processSync ancestor dedup ----------
test('4. processSync ancestor dedup', async () => {
  const { InlineEngine } = await import('../../src/core/inline-engine.js');
  const engine = new InlineEngine({ textCss: '#fff', bgLum: 0.1 }, { roles: new Map() });
  // ensure mixins
  engine._ensureStyleMixin();
  engine._ensureSvgMixin();

  const parent = makeEl('DIV');
  const child = makeEl('SPAN');
  child.parentElement = parent;
  parent.childElementCount = 1;
  parent.firstElementChild = child;
  child.firstElementChild = makeEl('I');
  parent.querySelectorAll = (sel) => {
    parent._called = true;
    return [];
  };
  child.querySelectorAll = (sel) => {
    child._called = true;
    return [];
  };

  engine.processSync([parent, child]);
  assert.equal(parent._called, true);
  assert.notEqual(child._called, true);
});

// ---------- Test 5: swatch & thin-bar invariants ----------
test('5. swatch & thin-bar defer layout reads', async () => {
  const { inlineStyleMethods } = await import('../../src/core/inline-style.js');
  const engine = { _deferredSwatchEls: null, _deferredThinBarEls: null, _revertInlineProp: () => {}, touchedRefs: new Set(), stats: { inlineTouched: 0 }, origStyles: new WeakMap() };
  Object.assign(engine, inlineStyleMethods);

  // swatch: repeating gradient, missing dimensions -> deferred, no offsetWidth read
  const sw = makeEl('DIV');
  sw.tagName = 'DIV';
  sw.childElementCount = 0;
  sw.textContent = '';
  sw.className = '';
  const swStyle = { getPropertyValue: (p) => (p === 'background-image' ? 'repeating-linear-gradient(#000,#fff)' : p === 'width' ? '' : p === 'height' ? '' : '') };
  sw.style = swStyle;
  let offReads = 0;
  Object.defineProperty(sw, 'offsetWidth', { configurable: true, get: () => { offReads++; return 0; } });
  Object.defineProperty(sw, 'offsetHeight', { configurable: true, get: () => { offReads++; return 0; } });

  const r1 = engine._isSmallLegendSwatch(sw, swStyle);
  assert.equal(r1, false);
  assert.ok(engine._deferredSwatchEls && engine._deferredSwatchEls.has(sw));
  assert.equal(offReads, 0);

  // thin bar: dark paint, missing dims -> deferred
  const tb = makeEl('SPAN');
  tb.tagName = 'SPAN';
  tb.childElementCount = 0;
  tb.textContent = '';
  tb.closest = () => ({}); // inside button-ish
  const tbStyle = { getPropertyValue: (p) => (p === 'background-color' ? '#111' : p === 'width' ? '' : p === 'height' ? '' : '') };
  tb.style = tbStyle;
  let offReads2 = 0;
  Object.defineProperty(tb, 'offsetWidth', { configurable: true, get: () => { offReads2++; return 0; } });
  Object.defineProperty(tb, 'offsetHeight', { configurable: true, get: () => { offReads2++; return 0; } });

  const r2 = engine._isInlineThinBar(tb, tbStyle);
  assert.equal(r2, false);
  assert.ok(engine._deferredThinBarEls && engine._deferredThinBarEls.has(tb));
  assert.equal(offReads2, 0);

  // flush batches reads before writes
  const calls = [];
  // redefine getters to record
  Object.defineProperty(tb, 'offsetWidth', { configurable: true, get: () => { calls.push('R'); return 10; } });
  Object.defineProperty(tb, 'offsetHeight', { configurable: true, get: () => { calls.push('R'); return 2; } });
  Object.defineProperty(sw, 'offsetWidth', { configurable: true, get: () => { calls.push('R'); return 10; } });
  Object.defineProperty(sw, 'offsetHeight', { configurable: true, get: () => { calls.push('R'); return 10; } });

  let reverted = [];
  engine._revertInlineProp = (el, prop) => { calls.push('W'); reverted.push([el, prop]); };
  engine._flushDeferredLayoutCandidates();
  // all R before all W
  let lastR = -1, firstW = Infinity;
  calls.forEach((x, i) => { if (x === 'R') lastR = Math.max(lastR, i); if (x === 'W' && i < firstW) firstW = i; });
  assert.ok(lastR < firstW, `reads before writes; calls=${calls.join('')}`);
});

test('restoreAll cancels pending deferred layout flush and clears candidate sets', async () => {
  const { InlineEngine } = await import('../../src/core/inline-engine.js');
  const engine = new InlineEngine({ textCss: '#fff', bgLum: 0.1 }, { roles: new Map() });
  const sw = makeEl('SPAN');
  const tb = makeEl('SPAN');
  engine._deferredSwatchEls = new Set([sw]);
  engine._deferredThinBarEls = new Set([tb]);
  engine._deferredLayoutRafId = 99999;
  const origCancel = global.cancelAnimationFrame;
  let cancelled = 0;
  global.cancelAnimationFrame = (id) => { if (id === 99999) cancelled++; };
  try {
    engine.restoreAll();
    assert.equal(cancelled, 1, 'restoreAll should cancel pending deferred flush handle');
    assert.equal(engine._deferredLayoutRafId, 0);
    assert.equal(engine._deferredSwatchEls.size, 0);
    assert.equal(engine._deferredThinBarEls.size, 0);
  } finally {
    global.cancelAnimationFrame = origCancel;
  }
});

test('inline-backdrops uses ownerDocument.createTreeWalker with null filter (Firefox Xray safe)', async () => {
  const { InlineEngine } = await import('../../src/core/inline-engine.js');
  const { inlineBackdropMethods } = await import('../../src/core/inline-backdrops.js');
  const engine = new InlineEngine({ textCss: '#fff', bgLum: 0.1 }, { roles: new Map() });
  let seenFilter = 'unset';
  let usedOwnerDoc = false;
  const backdrop = makeEl('DIV');
  backdrop.contains = () => false;
  const container = makeEl('DIV');
  container.querySelectorAll = () => [];
  container.ownerDocument = {
    createTreeWalker(root, whatToShow, filter) {
      usedOwnerDoc = true;
      seenFilter = filter;
      return { nextNode: () => null };
    },
  };
  const bRect = { left: 0, top: 0, right: 200, bottom: 200, width: 200, height: 200 };
  inlineBackdropMethods._findOverlaidLightText.call(engine, backdrop, bRect, container, true);
  assert.equal(usedOwnerDoc, true, 'must use container.ownerDocument');
  assert.equal(seenFilter, null, 'must pass null filter to avoid Firefox Xray acceptNode error');
});

test('inline-svg rejects SVGO glued arc flags in estimateSvgPathBBoxSize', async () => {
  const fs = await import('node:fs');
  const src = fs.readFileSync(new URL('../../src/core/inline-svg.js', import.meta.url), 'utf8');
  assert.match(src, /\(f1 !== '0' && f1 !== '1'\) \|\| \(f2 !== '0' && f2 !== '1'\)/);
});

// ROLE constant
const ROLE = { TEXT: 2, BG: 1, BORDER: 4 };
global.ROLE = ROLE;
