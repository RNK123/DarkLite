import test from 'node:test';
import assert from 'node:assert/strict';

import { getHeadStyleLinks } from '../../src/core/engine-sheet-utils.js';
import { resolveEarliestLayerName } from '../../src/core/engine-sheets-collect.js';
import { analyzeMonochromeSvgText } from '../../src/core/inline-logo-svg-analysis.js';
import { inlineSvgMethods } from '../../src/core/inline-svg.js';
import { iframeMethods } from '../../src/core/engine-iframes.js';
import { inlineUiIconMethods } from '../../src/core/inline-ui-icons.js';
import { inlineScanMethods } from '../../src/core/inline-engine-scan.js';
import { inlineLogoMethods } from '../../src/core/inline-logos.js';
import { attachEngineMixins } from '../../src/core/engine-mixins.js';

test('getHeadStyleLinks caches querySelectorAll within a single microtask tick', async () => {
  let calls = 0;
  const fakeLinks = [{ sheet: null }];
  const eng = {
    doc: {
      querySelectorAll(sel) {
        assert.equal(sel, 'link[rel~="stylesheet" i]');
        calls++;
        return fakeLinks;
      },
    },
  };
  const a = getHeadStyleLinks(eng);
  const b = getHeadStyleLinks(eng);
  assert.equal(a, b);
  assert.equal(calls, 1);
  await Promise.resolve();
  const c = getHeadStyleLinks(eng);
  assert.equal(c, fakeLinks);
  assert.equal(calls, 2);
});

test('analyzeMonochromeSvgText classifies dark, light, and large-raster SVGs in one pass', () => {
  const darkSvg = '<svg viewBox="0 0 24 24"><path fill="#111111" d="M0 0h10v10z"/></svg>';
  const lightSvg = '<svg viewBox="0 0 24 24"><path fill="#ffffff" d="M0 0h10v10z"/></svg>';
  const mixedSvg = '<svg viewBox="0 0 24 24"><path fill="#111111"/><path fill="#ff0000"/></svg>';
  const rasterSvg = '<svg viewBox="0 0 100 100"><image width="100" height="100" href="photo.png"/></svg>';

  assert.deepEqual(analyzeMonochromeSvgText(darkSvg), { isDark: true, isLight: false, hasLargeRaster: false });
  assert.deepEqual(analyzeMonochromeSvgText(lightSvg), { isDark: false, isLight: true, hasLargeRaster: false });
  assert.deepEqual(analyzeMonochromeSvgText(mixedSvg), { isDark: false, isLight: false, hasLargeRaster: false });
  assert.deepEqual(analyzeMonochromeSvgText(rasterSvg), { isDark: false, isLight: false, hasLargeRaster: true });
});

test('_getSvgRenderedSize and _getSvgCoordSize share svgSizeCache', () => {
  let rectCalls = 0;
  const svg = {
    className: 'ico',
    ownerDocument: { defaultView: { innerWidth: 1280, innerHeight: 800 } },
    viewBox: { baseVal: { width: 0, height: 0 } },
    getAttribute() { return ''; },
    getBoundingClientRect() {
      rectCalls++;
      return { width: 32, height: 32 };
    },
  };
  const ctx = { sheetGen: 1, _svgLayoutEpoch: 0 };
  const s1 = inlineSvgMethods._getSvgRenderedSize.call(ctx, svg);
  const s2 = inlineSvgMethods._getSvgCoordSize.call(ctx, svg);
  assert.deepEqual(s1, { w: 32, h: 32 });
  assert.deepEqual(s2, { w: 32, h: 32 });
  assert.equal(rectCalls, 1);
});

test('_pruneDetachedIframes skips iteration when _iframesDirty is false', () => {
  let checked = 0;
  const fakeChild = { doc: {}, win: {}, destroy() {} };
  const fakeFrame = {
    get isConnected() { checked++; return true; },
    contentDocument: fakeChild.doc,
  };
  const ctx = {
    _iframesDirty: false,
    pendingIframeObservers: new Map(),
    childEngines: new Map([[fakeFrame, fakeChild]]),
  };
  iframeMethods._pruneDetachedIframes.call(ctx);
  assert.equal(checked, 0);
  ctx._iframesDirty = true;
  iframeMethods._pruneDetachedIframes.call(ctx);
  assert.ok(checked > 0);
  assert.equal(ctx._iframesDirty, false);
});

test('scanUiIcons shares visited Set with _scanFormCheckControls', () => {
  const formEl = {
    nodeType: 1,
    tagName: 'BUTTON',
    isConnected: true,
    childElementCount: 0,
    firstElementChild: null,
    firstChild: null,
    textContent: '',
    ownerDocument: { defaultView: { getComputedStyle: () => null } },
    getAttribute(n) { return n === 'role' ? 'checkbox' : null; },
    hasAttribute(n) { return n === 'aria-checked'; },
    matches() { return true; },
    closest() { return null; },
    querySelectorAll() { return []; },
    getElementsByTagName() { return []; },
    getBoundingClientRect() { return { width: 20, height: 20 }; },
  };
  let formChecks = 0;
  let chromeChecks = 0;
  const ctx = {
    ...inlineUiIconMethods,
    smartIcons: true,
    transformer: { bgLum: 0.01, bgRgb: [20, 20, 20], textCss: '#eee', textRgb: [238, 238, 238] },
    sheetGen: 1,
    hasCssMaskImg: false,
    hasCssBgUrl: false,
    _markInverted() {},
    _ensureFormCheckVisibility() { formChecks++; },
    _inspectUiChromeElement() { chromeChecks++; },
  };
  ctx.scanUiIcons(formEl);
  assert.equal(formChecks, 1);
  assert.equal(chromeChecks, 0);
});

test('resolveEarliestLayerName skips CSSOM rule walk when rawCss has no @layer', () => {
  let ruleAccessed = false;
  const rules = new Proxy([{ type: 1 }], {
    get(target, prop) {
      if (prop === '0') ruleAccessed = true;
      return Reflect.get(target, prop);
    },
  });
  const layer = resolveEarliestLayerName({ rules, rawCss: '.a{color:red}', compiledCss: '' });
  assert.equal(layer, '');
  assert.equal(ruleAccessed, false);
});

test('attachEngineMixins installs non-recursive forwarding stubs', () => {
  class Dummy {}
  attachEngineMixins(Dummy);
  assert.equal(typeof Dummy.prototype._ensureSheetMixin, 'function');
  assert.equal(typeof Dummy.prototype._ensureRemoteMixin, 'function');
  assert.equal(typeof Dummy.prototype._ensureShadowMixin, 'function');
  assert.equal(typeof Dummy.prototype._teardownDynamic, 'function');
  assert.equal(typeof Dummy.prototype._makeSheet, 'function');
});

test('scanRoot single-pass small ShadowRoot walk avoids QSA and skips UI scan when no UI targets exist', () => {
  let qsaCalls = 0;
  let uiScanCalls = 0;
  const processed = [];
  const div = { nodeType: 1, tagName: 'DIV', children: [], hasAttribute: (a) => a === 'style' };
  const sr = { nodeType: 11, children: [div], querySelectorAll() { qsaCalls++; return []; } };
  const ctx = {
    ...inlineScanMethods,
    smartIcons: true,
    processElement(el) { processed.push(el); },
    scheduleUiIconScan() { uiScanCalls++; },
  };
  ctx.scanRoot(sr);
  assert.equal(qsaCalls, 0);
  assert.equal(processed.length, 1);
  assert.equal(uiScanCalls, 0);

  const btn = { nodeType: 1, tagName: 'BUTTON', children: [], hasAttribute: () => false };
  const sr2 = { nodeType: 11, children: [btn], querySelectorAll() { qsaCalls++; return []; } };
  ctx.scanRoot(sr2);
  assert.equal(qsaCalls, 0);
  assert.equal(uiScanCalls, 1);
});

test('_probeLogoNow fast-rejects large non-logo raster photos before getBoundingClientRect', () => {
  let rectCalls = 0;
  const img = {
    isConnected: true,
    complete: true,
    naturalWidth: 640,
    naturalHeight: 220,
    width: 0,
    height: 0,
    currentSrc: 'https://example.com/sample-photo.png',
    alt: 'Sunset landscape',
    className: 'hero-img',
    closest: () => null,
    getAttribute: () => null,
    getBoundingClientRect() { rectCalls++; return { width: 640, height: 220 }; },
  };
  const ctx = {
    ...inlineLogoMethods,
    smartIcons: true,
    transformer: {},
    probedImgs: new WeakSet(),
  };
  ctx._probeLogoNow(img);
  assert.equal(rectCalls, 0);
  assert.equal(ctx.probedImgs.has(img), true);
});
