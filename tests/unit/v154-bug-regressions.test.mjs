import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ThemeTransformer } from '../../src/core/color-math.js';
import { VarGraph } from '../../src/core/var-graph.js';
import { classifyColorSwatchSelector } from '../../src/core/sheet-decl.js';
import { compileCssText } from '../../src/core/sheet-text.js';
import { compileCssomSheet } from '../../src/core/sheet-engine.js';
import { buildOverlayCss } from '../../src/core/sheet-base-css.js';
import { inlineLogoMethods } from '../../src/core/inline-logos.js';
import { inlineBackdropMethods } from '../../src/core/inline-backdrops.js';
import { inlineUiIconMethods } from '../../src/core/inline-ui-icons.js';
import { domMethods } from '../../src/core/engine-dom.js';
import { InlineEngine } from '../../src/core/inline-engine.js';

function makeEl(tag, opts = {}) {
  const attrs = new Map(Object.entries(opts.attrs || {})), styleMap = new Map(Object.entries(opts.style || {}));
  const el = {
    nodeType: 1, tagName: tag.toUpperCase(), namespaceURI: opts.ns || 'http://www.w3.org/1999/xhtml',
    className: opts.className || '', id: opts.id || '', isConnected: opts.isConnected ?? true,
    parentElement: opts.parentElement || null, children: opts.children || [], childNodes: opts.childNodes || opts.children || [],
    get childElementCount() { return this.children.length; }, textContent: opts.textContent || '',
    getAttribute: (k) => (attrs.has(k) ? attrs.get(k) : null), setAttribute: (k, v) => { attrs.set(k, String(v)); },
    hasAttribute: (k) => attrs.has(k), removeAttribute: (k) => { attrs.delete(k); },
    getBoundingClientRect: () => opts.rect || { width: 20, height: 20, top: 0, left: 0, right: 20, bottom: 20 },
    contains(o) { for (let c = o; c; c = c.parentElement) if (c === this) return true; return false; },
    querySelectorAll: () => [], matches: (s) => s.includes('aria-selected="true"') && attrs.get('aria-selected') === 'true',
    style: { getPropertyValue: (p) => styleMap.get(p) || '', getPropertyPriority: () => '', setProperty: (p, v) => { styleMap.set(p, String(v)); }, removeProperty: (p) => { styleMap.delete(p); } },
  };
  for (const c of el.children) c.parentElement = el;
  return el;
}

describe('v1.5.4 bug regressions', () => {
  it('1. Tediber Alma SVG: accepts small <=18% embedded raster mark in dark vector badge, rejects full-bleed raster wrappers', () => {
    const almaLike = `<svg viewBox="0 0 341 84" width="341" height="84"><defs><pattern id="pat0"><use href="#img0"/></pattern><image id="img0" width="48" height="20" href="data:image/png;base64,AAA"/></defs><path fill="#111" d="M0 0"/><path fill="#1a1a1a" d="M1 1"/><path fill="#000" d="M2 2"/><path fill="#222" d="M3 3"/><rect stroke-width="2" width="48" height="20" fill="url(#pat0)"/></svg>`;
    assert.equal(inlineLogoMethods._isDarkMonochromeSvgText(almaLike), true);
    const fullBleed = `<svg viewBox="0 0 200 100"><defs><pattern id="p1"><image href="data:image/png;base64,AAA"/></pattern></defs><path fill="#111" d="M0 0"/><path fill="#111" d="M1 1"/><path fill="#111" d="M2 2"/><rect stroke-width="2" width="180" height="90" fill="url(#p1)"/></svg>`;
    assert.equal(inlineLogoMethods._isDarkMonochromeSvgText(fullBleed), false);
    const pctImg = `<svg viewBox="0 0 200 100"><path fill="#111" d="M0 0"/><path fill="#111" d="M1 1"/><path fill="#111" d="M2 2"/><image width="100%" height="100%" href="data:image/png;base64,AAA"/></svg>`;
    assert.equal(inlineLogoMethods._isDarkMonochromeSvgText(pctImg), false);
    const tooFew = `<svg viewBox="0 0 340 84"><path fill="#111" d="M0 0"/><path fill="#111" d="M1 1"/><image width="20" height="20" href="data:image/png;base64,AAA"/></svg>`;
    assert.equal(inlineLogoMethods._isDarkMonochromeSvgText(tooFew), false);
  });

  it('2. Apple RED banner CTAs: honors Grid/Flex z-index on static items & promotes transparent outlined CTA wrappers', () => {
    const prevWin = globalThis.window, styles = new Map();
    globalThis.window = { getComputedStyle: (el) => styles.get(el) || {} };
    try {
      const grid = makeEl('div'), bannerText = makeEl('div', { parentElement: grid });
      const block = makeEl('div'), blockChild = makeEl('div', { parentElement: block });
      styles.set(grid, { display: 'grid', position: 'static', zIndex: 'auto' });
      styles.set(bannerText, { display: 'block', position: 'static', zIndex: '2' });
      styles.set(block, { display: 'block', position: 'static', zIndex: 'auto' });
      styles.set(blockChild, { display: 'block', position: 'static', zIndex: '5' });
      assert.deepEqual(inlineBackdropMethods._getStackingInfo(bannerText, grid), { positioned: true, z: 2, hasExplicitZ: true });
      assert.equal(inlineBackdropMethods._getStackingInfo(blockChild, block).positioned, false);

      const backdrop = makeEl('picture'), ctaLink = makeEl('a'), ctaSpan = makeEl('span', { parentElement: ctaLink, textContent: 'Shop' });
      const darkBtn = makeEl('button'), darkSpan = makeEl('span', { parentElement: darkBtn, textContent: 'Buy' });
      ctaLink.children = [ctaSpan]; darkBtn.children = [darkSpan];
      styles.set(ctaLink, { backgroundColor: 'rgba(0, 0, 0, 0)', borderTopWidth: '1px', borderTopColor: 'rgb(255, 255, 255)' });
      styles.set(ctaSpan, { backgroundColor: 'rgba(0, 0, 0, 0)' });
      styles.set(darkBtn, { backgroundColor: 'rgb(20, 20, 22)', borderTopWidth: '1px', borderTopColor: 'rgb(255, 255, 255)' });
      styles.set(darkSpan, { backgroundColor: 'rgba(0, 0, 0, 0)' });

      const ctx = {
        ...inlineBackdropMethods, onLightEls: new Set(), keepColorEls: new Set(), origSvgAttrs: new WeakMap(),
        _hasLightZone: false, _collectInvertBlendTargets() {}, _applyInvertBlendNorm() {}, _revertInlineProp() {},
      };
      ctx._markOnLight([ctaSpan, darkSpan], backdrop);
      assert.equal(ctaLink.getAttribute('data-dl-on-light'), '1');
      assert.equal(ctaLink.getAttribute('data-dl-on-light-bd'), '1');
      assert.equal(darkBtn.getAttribute('data-dl-on-light'), null);

      const tr = new ThemeTransformer({ bgColor: '#181a1b', textColor: '#e8e6e3' });
      assert.match(buildOverlayCss(tr, true), /\[data-dl-on-light="1"\]\[data-dl-on-light-bd="1"\]\{border-color:/);
      const ie = new InlineEngine(tr);
      ie.onLightEls.add(new WeakRef(ctaLink));
      ie.restoreAll();
      assert.equal(ctaLink.getAttribute('data-dl-on-light-bd'), null);
    } finally { globalThis.window = prevWin; }
  });

  it('3. Apple color swatches: preserves literal swatch fills & lifts ::after rings via ROLE.TEXT in CSS-text & CSSOM', () => {
    assert.equal(classifyColorSwatchSelector('.colorindicator .colorindicator-swatch'), 1);
    assert.equal(classifyColorSwatchSelector('.colorindicator .colorindicator-swatch::after'), 2);
    assert.equal(classifyColorSwatchSelector('.colorindicator-swatch-list'), 0);
    assert.equal(classifyColorSwatchSelector('.colorindicator .colorindicator-swatch picture img'), 0);

    const tr = new ThemeTransformer({ bgColor: '#181a1b', textColor: '#e8e6e3' }), vg = new VarGraph();
    const css = `.colorindicator{--sk-colorindicator-swatch-border-color:conic-gradient(from 270deg,rgba(0,0,0,0.08) 0deg,rgba(0,0,0,0.48) 90deg);--finish-color:#f5f5f7;}.colorindicator-swatch{--sk-colorindicator-background-color:var(--finish-color);}.colorindicator .colorindicator-swatch{background:var(--sk-colorindicator-background-color);background-color:#ffffff;background-image:linear-gradient(90deg,#fff,#e3c8a8);}.colorindicator .colorindicator-swatch::after{content:"";background-image:var(--sk-colorindicator-swatch-border-color);}`;
    const out = compileCssText(css, 1, tr, vg, {});
    vg.propagate();
    const varCss = vg.emitCss(tr);
    assert.ok(!out.css.includes('colorindicator-background-color'));
    assert.ok(!/\.colorindicator \.colorindicator-swatch\{[^}]*background/.test(out.css));
    assert.match(out.css, /\.colorindicator \.colorindicator-swatch::after\{background-image:var\(--_dl-t-sk-colorindicator-swatch-border-color,/);
    assert.match(varCss, /--_dl-t-sk-colorindicator-swatch-border-color:conic-gradient\([^)]*rgba\(2[34]\d,/);

    const mkRule = (selectorText, decls) => {
      const ks = Object.keys(decls), style = { length: ks.length, getPropertyValue: (p) => decls[p] || '', getPropertyPriority: () => '' };
      ks.forEach((k, i) => { style[i] = k; });
      return { type: 1, selectorText, style };
    };
    const cssom = compileCssomSheet({ cssRules: [
      mkRule('.colorindicator .colorindicator-swatch', { 'background-color': 'rgb(255, 255, 255)', 'background-image': 'linear-gradient(90deg, #fff, #ddd)' }),
      mkRule('.colorindicator .colorindicator-swatch::after', { 'background-image': 'var(--sk-colorindicator-swatch-border-color)' }),
    ] }, 2, tr, new VarGraph(), {});
    assert.ok(!/\.colorindicator \.colorindicator-swatch\{/.test(cssom.css));
    assert.match(cssom.css, /\.colorindicator \.colorindicator-swatch::after\{background-image:var\(--_dl-t-sk-colorindicator-swatch-border-color,/);
  });

  it('4. Apple dotnav: rescues .visuallyhidden pill & re-evaluates data-dl-pseudo-bar on slide switches', () => {
    const prevWin = globalThis.window, styles = new Map(), pseudos = new Map();
    globalThis.window = { getComputedStyle: (el, p) => (p ? ((pseudos.get(el) && pseudos.get(el)[p]) || { content: 'none' }) : (styles.get(el) || {})) };
    try {
      const tr = new ThemeTransformer({ bgColor: '#181a1b', textColor: '#e8e6e3' }), written = [];
      const ctx = {
        ...inlineUiIconMethods, transformer: tr, pseudoBarEls: new Set(),
        _hasLiveLightZones: () => false,
        _writeInlineProp(el, prop, val) { written.push([el, prop, val]); el.style.setProperty(prop, val); },
        _markInverted() {},
      };
      const sr = makeEl('span', { className: 'visuallyhidden', textContent: 'Slide 1', rect: { width: 1, height: 1 } });
      const dot = makeEl('a', { className: 'dotnav-link', children: [sr], textContent: 'Slide 1', rect: { width: 8, height: 8 } });
      styles.set(dot, { display: 'block', visibility: 'visible', opacity: '1', backgroundColor: 'rgba(0, 0, 0, 0.88)', backgroundImage: 'none', borderRadius: '50%' });
      ctx._inspectUiChromeElement(dot, true, new WeakMap(), null);
      assert.ok(written.some(([el, prop]) => el === dot && prop === 'background-color'));

      const lbl = makeEl('span', { className: 'lbl', textContent: 'Next', rect: { width: 32, height: 16 } });
      const btn = makeEl('a', { children: [lbl], textContent: 'Next', rect: { width: 40, height: 24 } });
      styles.set(lbl, { display: 'inline', visibility: 'visible', opacity: '1', overflow: 'visible', clip: 'auto', clipPath: 'none' });
      styles.set(btn, { display: 'inline-block', visibility: 'visible', opacity: '1', backgroundColor: 'rgb(16, 16, 16)', backgroundImage: 'none', borderRadius: '999px' });
      const nBefore = written.length;
      ctx._inspectUiChromeElement(btn, true, new WeakMap(), null);
      assert.equal(written.length, nBefore);

      const pDot = makeEl('a', { className: 'dotnav-item', rect: { width: 12, height: 12 } });
      styles.set(pDot, { display: 'block', visibility: 'visible', opacity: '1', backgroundColor: 'rgba(0, 0, 0, 0)' });
      pseudos.set(pDot, { '::after': { content: '""', width: '8px', height: '8px', borderRadius: '50%', backgroundColor: 'rgba(0, 0, 0, 0.88)' } });
      ctx._inspectPseudoBars(pDot, true, new WeakMap(), null, false);
      assert.equal(pDot.getAttribute('data-dl-pseudo-bar'), 'after');
      pseudos.set(pDot, { '::after': { content: '""', width: '8px', height: '8px', borderRadius: '50%', backgroundColor: 'rgba(0, 0, 0, 0.42)' } });
      ctx._inspectPseudoBars(pDot, true, new WeakMap(), null, false);
      assert.equal(pDot.getAttribute('data-dl-pseudo-bar'), 'after-muted');
      pseudos.set(pDot, { '::after': { content: '""', width: '8px', height: '8px', borderRadius: '50%', backgroundColor: 'rgba(255, 255, 255, 0.9)' } });
      ctx._inspectPseudoBars(pDot, true, new WeakMap(), null, false);
      assert.equal(pDot.getAttribute('data-dl-pseudo-bar'), null);
    } finally { globalThis.window = prevWin; }
  });

  it('5. Proton Mail reused iframe: tears down stale childEngine and re-attaches on contentDocument swap', () => {
    let destroyed = 0, destroyed2 = 0;
    const mkDoc = (id) => ({ id, readyState: 'complete', documentElement: makeEl('html'), body: makeEl('body', { textContent: `Message ${id}` }) });
    const oldWin = { __darkliteStarted: true }, oldDoc = mkDoc('m1');
    const newWin = { __darkliteStarted: false }, newDoc = mkDoc('m2');
    const doc3 = mkDoc('m3'), win3 = { __darkliteStarted: false };
    const iframe = makeEl('iframe', { attrs: { srcdoc: '<p>mail</p>' } });
    iframe.contentWindow = oldWin; iframe.contentDocument = oldDoc;
    const staleChild = { win: oldWin, doc: oldDoc, destroy() { destroyed++; } };
    const attached = [];
    class FakeChildEngine {
      constructor({ doc, win }) { this.doc = doc; this.win = win; }
      applyEarlyCurtain() {}
      start() { attached.push(this.doc); }
      destroy() {}
    }
    const engine = {
      ...domMethods, constructor: FakeChildEngine, win: {}, host: 'mail.proton.me', config: {},
      active: true, mode: 'dynamic', _teardownGen: 0, watchedIframes: new WeakSet(),
      childEngines: new Map([[iframe, staleChild]]), pendingIframeObservers: new Map(),
    };
    engine._pruneDetachedIframes();
    assert.equal(destroyed, 0);
    iframe.contentWindow = newWin; iframe.contentDocument = newDoc;
    engine._pruneDetachedIframes();
    assert.equal(destroyed, 1);
    assert.equal(oldWin.__darkliteStarted, false);
    assert.equal(attached[0], newDoc);
    assert.equal(newWin.__darkliteStarted, true);
    engine.childEngines.set(iframe, { win: newWin, doc: newDoc, destroy() { destroyed2++; } });
    iframe.contentWindow = win3; iframe.contentDocument = doc3;
    engine._tryAttachIframe(iframe);
    assert.equal(destroyed2, 1);
    assert.equal(attached[1], doc3);
    assert.equal(win3.__darkliteStarted, true);
  });
});
