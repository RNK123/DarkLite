import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_CONFIG } from '../../src/core/constants.js';
import { ThemeTransformer } from '../../src/core/color-math.js';
import { InlineEngine } from '../../src/core/inline-engine.js';

function createMockDom(nodes) {
  const styleMap = new WeakMap();
  const makeEl = (spec, parent = null, doc = null) => {
    const el = {
      nodeType: 1,
      tagName: (spec.tag || 'div').toUpperCase(),
      id: spec.id || '',
      className: spec.className || '',
      attributes: Object.entries(spec.attrs || {}).map(([name, value]) => ({ name, value })),
      parentElement: parent,
      ownerDocument: doc,
      isConnected: true,
      children: [],
      firstChild: null,
      firstElementChild: null,
      childElementCount: 0,
      nextSibling: null,
      textContent: spec.text || '',
      currentSrc: spec.src || '',
      alt: spec.alt || '',
      getAttribute(name) {
        if (name === 'style') return spec.inlineStyle || null;
        if (name === 'src') return spec.src || null;
        if (name === 'class') return spec.className || null;
        return (spec.attrs && spec.attrs[name]) ?? null;
      },
      hasAttribute(name) {
        return !!(spec.attrs && Object.prototype.hasOwnProperty.call(spec.attrs, name));
      },
      setAttribute(name, value) {
        if (!spec.attrs) spec.attrs = {};
        spec.attrs[name] = String(value);
      },
      removeAttribute(name) {
        if (spec.attrs) delete spec.attrs[name];
      },
      getBoundingClientRect() {
        const r = spec.rect || { left: 10, top: 10, width: 200, height: 40 };
        return {
          left: r.left, top: r.top, width: r.width, height: r.height,
          right: r.left + r.width, bottom: r.top + r.height,
        };
      },
      getRootNode() { return doc; },
      contains(other) {
        let cur = other;
        while (cur) {
          if (cur === el) return true;
          cur = cur.parentElement;
        }
        return false;
      },
      closest(selector) {
        const sels = selector.toLowerCase().split(',').map((s) => s.trim());
        let cur = el;
        while (cur) {
          const cls = typeof cur.className === 'string' ? cur.className.toLowerCase() : '';
          const tag = cur.tagName.toLowerCase();
          for (const sel of sels) {
            const attr = sel.match(/^\[([^=\]]+)(?:=["']?([^"'\]]+)["']?)?\]$/);
            if (attr) {
              const value = cur.getAttribute(attr[1]);
              if (value !== null && (attr[2] === undefined || value.toLowerCase() === attr[2].toLowerCase())) return cur;
            } else if (sel === tag || (cls && sel.startsWith('.') && cls.split(/\s+/).includes(sel.slice(1)))) {
              return cur;
            }
          }
          cur = cur.parentElement;
        }
        return null;
      },
      querySelectorAll(sel) {
        const selectors = sel.toLowerCase().split(',').map((s) => s.trim());
        const out = [];
        const matches = (n) => selectors.some((s) => {
          const parts = s.split(/\s+/);
          const last = parts[parts.length - 1];
          if (!n.closest(last)) return false;
          if (parts.length > 1) {
            const ancestorSel = parts.slice(0, -1).join(' ');
            let p = n.parentElement;
            let found = false;
            while (p) {
              if (p.closest(ancestorSel)) { found = true; break; }
              p = p.parentElement;
            }
            if (!found) return false;
          }
          return true;
        });
        const walk = (n) => {
          for (const c of n.children) {
            if (matches(c)) out.push(c);
            walk(c);
          }
        };
        walk(el);
        return out;
      },
      querySelector(sel) { return this.querySelectorAll(sel)[0] || null; },
    };
    const cs = {
      display: 'block', visibility: 'visible', opacity: '1', overflow: 'visible',
      clip: 'auto', clipPath: 'none', textIndent: '0px', colorScheme: 'dark',
      backgroundColor: 'rgba(0, 0, 0, 0)', backgroundImage: 'none',
      backgroundSize: 'auto', backgroundRepeat: 'repeat', backgroundClip: 'border-box',
      webkitBackgroundClip: 'border-box', webkitTextFillColor: 'rgb(232, 230, 227)',
      color: 'rgb(232, 230, 227)', fontSize: '16px', fontWeight: '400',
      textShadow: 'none', filter: 'none', fill: 'none', stroke: 'none', strokeWidth: '1',
      borderRadius: '0', borderTopWidth: '0', borderRightWidth: '0',
      borderBottomWidth: '0', borderLeftWidth: '0',
      ...(spec.style || {}),
    };
    styleMap.set(el, cs);
    if (Array.isArray(spec.children)) {
      for (const childSpec of spec.children) el.children.push(makeEl(childSpec, el, doc));
      el.childElementCount = el.children.length;
      el.firstElementChild = el.children[0] || null;
    }
    if (spec.text) el.firstChild = { nodeType: 3, nodeValue: spec.text, data: spec.text, nextSibling: null };
    return el;
  };

  const doc = {
    location: { href: 'https://example.test/', hostname: 'example.test' },
    defaultView: null, documentElement: null, body: null,
  };
  doc.defaultView = {
    innerWidth: 1280, innerHeight: 820, location: doc.location,
    getComputedStyle(el) { return styleMap.get(el); },
  };
  const html = makeEl({
    tag: 'html', doc,
    style: { backgroundColor: 'rgb(24, 26, 27)', colorScheme: 'dark' },
    rect: { left: 0, top: 0, width: 1280, height: 820 },
  }, null, doc);
  const body = makeEl({
    tag: 'body', doc,
    style: { backgroundColor: 'rgb(24, 26, 27)', color: 'rgb(232, 230, 227)' },
    rect: { left: 0, top: 0, width: 1280, height: 820 }, children: nodes,
  }, html, doc);
  html.children.push(body);
  html.childElementCount = 1;
  html.firstElementChild = body;
  doc.documentElement = html;
  doc.body = body;
  return doc;
}

function makeEngine(doc, opts = {}) {
  const tr = new ThemeTransformer(DEFAULT_CONFIG);
  const eng = new InlineEngine(tr, null, { smartIcons: true, ...opts });
  eng._ensurePostPaintMixins();
  eng._writeInlineProp = (el, prop, value) => {
    if (!el.style) el.style = { _p: {}, setProperty(k, v) { this._p[k] = v; this[k] = v; }, getPropertyValue(k) { return this._p[k] || ''; } };
    el.style[prop] = value;
    if (typeof el.style.setProperty === 'function') el.style.setProperty(prop, value, 'important');
  };
  return { eng, tr };
}

const darkSvg = '<svg xmlns="http://www.w3.org/2000/svg"><path fill="rgb(17,17,17)" d="M0 0h10v10z"/></svg>';
const lightSvg = '<svg xmlns="http://www.w3.org/2000/svg"><path fill="white" d="M0 0h10v10z"/></svg>';

describe('Cluster C inline engine fixes and optimizations', () => {
  it('external pseudo SVG probes use a bounded pseudo cache, never logoUrlCache, and restoreAll clears it', async () => {
    const doc = createMockDom([{ tag: 'button', attrs: { 'data-dl-pseudo-bar': '' } }]);
    const { eng } = makeEngine(doc, {
      fetchCss: async (url) => url.endsWith('/dark.svg') ? darkSvg : lightSvg,
    });
    const urls = Array.from({ length: 270 }, (_, i) => `https://example.test/icon-${i}.svg`);
    for (let i = 0; i < urls.length; i++) {
      const node = { tagName: 'BUTTON', isConnected: true, ownerDocument: doc, setAttribute() {}, getAttribute() { return ''; } };
      eng._inspectExternalSvgPseudo(node, 'before-inv', urls[i]);
    }
    await new Promise((resolve) => setImmediate(resolve));

    assert.equal(eng._pseudoSvgCache.size, 256, 'pseudo cache must be bounded');
    assert.ok(urls.slice(14).every((url) => eng._pseudoSvgCache.has(url)), 'oldest entries should be evicted');
    assert.equal(eng.logoUrlCache.size, 0, 'pseudo probes must not pollute logoUrlCache');
    assert.ok([...eng.logoUrlCache.values()].every((v) => v !== 'other' && v !== 'dark'));

    const cache = eng._pseudoSvgCache;
    eng.restoreAll();
    assert.equal(eng._pseudoSvgCache, cache);
    assert.equal(cache.size, 0, 'restoreAll must clear pseudo SVG results');
  });

  it('lifts cmake-style li.dot pagination dots and 24px rounded-full neutral dots on dark surfaces', () => {
    const doc = createMockDom([
      {
        tag: 'ol', className: 'flickity-page-dots',
        children: [{ tag: 'li', className: 'dot', rect: { left: 10, top: 10, width: 8, height: 8 }, style: { backgroundColor: 'rgb(17, 17, 17)' } }],
      },
      {
        tag: 'span', className: 'rounded-full', rect: { left: 30, top: 30, width: 24, height: 24 },
        style: { backgroundColor: 'rgb(17, 17, 17)', borderRadius: '9999px' },
      },
    ]);
    const pageDot = doc.body.children[0].children[0];
    const roundDot = doc.body.children[1];
    doc.body.querySelectorAll = () => [pageDot, roundDot];
    const { eng, tr } = makeEngine(doc);
    const writes = [];
    eng._scanDarkIndicatorDots(doc.body, new Map(), writes, performance.now() + 1000);
    eng._flushUiWrites(writes);

    assert.equal(pageDot.style && (pageDot.style['background-color'] || pageDot.style.backgroundColor), tr.textCss);
    assert.equal(roundDot.style && (roundDot.style['background-color'] || roundDot.style.backgroundColor), tr.textCss);
  });

  it('lifts checked checkbox border, color, and inner SVG dark stroke', () => {
    const doc = createMockDom([{
      tag: 'button', attrs: { role: 'checkbox', 'aria-checked': 'true', 'data-state': 'checked' },
      rect: { left: 10, top: 10, width: 20, height: 20 },
      style: {
        backgroundColor: 'rgb(24, 26, 27)', color: 'rgb(17, 17, 17)',
        border: '1px solid rgb(24, 24, 24)', borderTopWidth: '1px',
        borderRightWidth: '1px', borderBottomWidth: '1px', borderLeftWidth: '1px',
        borderTopColor: 'rgb(24, 24, 24)', borderRightColor: 'rgb(24, 24, 24)',
        borderBottomColor: 'rgb(24, 24, 24)', borderLeftColor: 'rgb(24, 24, 24)',
      },
      children: [{
        tag: 'svg', children: [{
          tag: 'path', attrs: { stroke: 'rgb(17, 17, 17)' },
          style: { stroke: 'rgb(17, 17, 17)', strokeWidth: '2' },
        }],
      }],
    }]);
    const { eng, tr } = makeEngine(doc);
    const btn = doc.body.children[0];
    const path = btn.children[0].children[0];
    const writes = [];
    eng._ensureFormCheckVisibility(btn, new Map(), writes);
    eng._flushUiWrites(writes);

    assert.equal(btn.style.color, tr.textCss);
    assert.equal(btn.style['border-color'] || btn.style.borderTopColor, tr.textCss);
    assert.equal(path.style.stroke, tr.textCss, 'inner SVG stroke must be lifted');
  });

  it('invalidates svgKindCache when svgRoot.className changes', () => {
    const doc = createMockDom([{
      tag: 'svg', className: 'ui-icon', attrs: { width: '240', height: '160' },
      children: [{ tag: 'path', attrs: { d: 'M0 0h10v10z' } }],
    }]);
    const { eng } = makeEngine(doc);
    eng._ensureSvgMixin();
    const svg = doc.body.children[0];
    assert.equal(eng._classifySvg(svg), 'icon');
    const first = eng.svgKindCache.get(svg);
    assert.equal(first.cls, 'ui-icon');
    assert.equal(eng._classifySvg(svg), 'icon');
    assert.equal(eng.svgKindCache.get(svg), first, 'unchanged class should hit cache');

    svg.className = 'mermaid-chart hero-chart';
    assert.equal(eng._classifySvg(svg), 'diagram');
    assert.notEqual(eng.svgKindCache.get(svg), first);
    assert.equal(eng.svgKindCache.get(svg).cls, 'mermaid-chart hero-chart');
  });

  it('bumpSheetGen increments generation while preserving scan cache WeakMap identities', () => {
    const doc = createMockDom([]);
    const { eng } = makeEngine(doc);
    const dots = eng.checkedDots;
    const accents = eng.checkedAccentSpans;
    const surfLum = eng._origSurfLumCache;
    eng.sheetGen = 7;
    eng.bumpSheetGen();
    assert.equal(eng.sheetGen, 8);
    assert.equal(eng.checkedDots, dots);
    assert.equal(eng.checkedAccentSpans, accents);
    assert.equal(eng._origSurfLumCache, surfLum);
    eng.bumpSheetGen();
    assert.equal(eng.sheetGen, 9);
    assert.equal(eng.checkedDots, dots);
    assert.equal(eng.checkedAccentSpans, accents);
    assert.equal(eng._origSurfLumCache, surfLum);
  });

  it('finds nearest ancestor surface through the element ownerDocument defaultView', () => {
    const doc = createMockDom([{
      tag: 'div', className: 'control', children: [{
        tag: 'section', className: 'surface', style: { backgroundColor: 'rgb(42, 45, 47)' },
        children: [{ tag: 'button', text: 'Go' }],
      }],
    }]);
    const { eng } = makeEngine(doc);
    const surface = doc.body.children[0].children[0];
    const button = surface.children[0];
    const seen = [];
    const original = doc.defaultView.getComputedStyle;
    doc.defaultView.getComputedStyle = (el) => {
      seen.push(el);
      return original(el);
    };
    const previousWindow = globalThis.window;
    globalThis.window = {
      getComputedStyle() { throw new Error('raw global window must not be used'); },
    };
    try {
      const found = eng._findNearestAncestorSurface(button, new Map());
      assert.equal(found.el, surface);
      assert.equal(found.bg, 'rgb(42, 45, 47)');
      assert.ok(seen.includes(surface), 'ownerDocument.defaultView.getComputedStyle must be called');
    } finally {
      if (previousWindow === undefined) delete globalThis.window;
      else globalThis.window = previousWindow;
    }
  });
});
