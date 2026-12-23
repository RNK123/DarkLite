import test from 'node:test';
import assert from 'node:assert/strict';
import {
  parseCssFilterOps,
  applyFilterOpsToRgb,
  estimateGradientColor,
  runVisualAudit,
  formatAuditReport,
} from '../../src/core/visual-audit.js';
import { ThemeTransformer } from '../../src/core/color-math.js';
import { VarGraph } from '../../src/core/var-graph.js';
import { compileCssomSheet, compileCssText } from '../../src/core/sheet-engine.js';
import { buildBaseCss, buildOverlayCss } from '../../src/core/sheet-base-css.js';
import { inlineBackdropMethods } from '../../src/core/inline-backdrops.js';

function createMockDom(nodes) {
  const styleMap = new WeakMap();
  const makeEl = (spec, parent = null) => {
    const el = {
      nodeType: 1,
      tagName: (spec.tag || 'div').toUpperCase(),
      id: spec.id || '',
      className: spec.className || '',
      attributes: Object.entries(spec.attrs || {}).map(([name, value]) => ({ name, value })),
      parentElement: parent,
      children: [],
      firstChild: null,
      nextSibling: null,
      currentSrc: spec.src || '',
      alt: spec.alt || '',
      getAttribute(name) {
        if (name === 'style') return spec.inlineStyle || null;
        if (name === 'src') return spec.src || null;
        return (spec.attrs && spec.attrs[name]) ?? null;
      },
      hasAttribute(name) {
        return !!(spec.attrs && Object.prototype.hasOwnProperty.call(spec.attrs, name));
      },
      getBoundingClientRect() {
        const r = spec.rect || { left: 10, top: 10, width: 200, height: 40 };
        return {
          left: r.left,
          top: r.top,
          width: r.width,
          height: r.height,
          right: r.left + r.width,
          bottom: r.top + r.height,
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
      querySelectorAll(sel) {
        const out = [];
        const tags = sel === '*' ? null : new Set(sel.toLowerCase().split(',').map((s) => s.trim()));
        const walk = (n) => {
          for (const c of n.children) {
            if (!tags || tags.has(c.tagName.toLowerCase())) out.push(c);
            walk(c);
          }
        };
        walk(el);
        return out;
      },
    };
    const cs = {
      display: 'block',
      visibility: 'visible',
      opacity: '1',
      overflow: 'visible',
      clip: 'auto',
      clipPath: 'none',
      textIndent: '0px',
      colorScheme: 'dark',
      backgroundColor: 'rgba(0, 0, 0, 0)',
      backgroundImage: 'none',
      color: 'rgb(232, 230, 227)',
      fontSize: '16px',
      fontWeight: '400',
      textShadow: 'none',
      filter: 'none',
      fill: 'none',
      stroke: 'none',
      strokeWidth: '1',
      ...(spec.style || {}),
    };
    styleMap.set(el, cs);

    if (spec.text) {
      el.firstChild = { nodeType: 3, nodeValue: spec.text, nextSibling: null };
    }
    if (Array.isArray(spec.children)) {
      for (const childSpec of spec.children) {
        el.children.push(makeEl(childSpec, el));
      }
    }
    return el;
  };

  const doc = {
    location: { href: 'https://example.test/', hostname: 'example.test' },
    defaultView: null,
    documentElement: null,
    body: null,
  };
  doc.defaultView = {
    innerWidth: 1280,
    innerHeight: 820,
    location: doc.location,
    getComputedStyle(el) { return styleMap.get(el); },
  };
  const html = makeEl({
    tag: 'html',
    style: { backgroundColor: 'rgb(24, 26, 27)', colorScheme: 'dark' },
    rect: { left: 0, top: 0, width: 1280, height: 820 },
  });
  const body = makeEl({
    tag: 'body',
    style: { backgroundColor: 'rgb(24, 26, 27)', color: 'rgb(232, 230, 227)' },
    rect: { left: 0, top: 0, width: 1280, height: 820 },
    children: nodes,
  }, html);
  html.children.push(body);
  doc.documentElement = html;
  doc.body = body;
  return doc;
}

test('filter parsing and color filter simulation handle invert + brightness', () => {
  const ops = parseCssFilterOps('invert(0.9) hue-rotate(180deg) brightness(1.1)');
  assert.equal(ops.length, 3);
  const out = applyFilterOpsToRgb([20, 20, 20, 1], ops);
  assert.ok(out[0] > 220, `expected dark color inverted to bright, got ${out[0]}`);
});

test('estimateGradientColor parses linear-gradient stops', () => {
  const c = estimateGradientColor('linear-gradient(180deg, #ffffff 0%, #f0f0f0 100%)');
  assert.ok(c && c[0] > 240 && c[1] > 240 && c[2] > 240);
});

test('runVisualAudit detects dark-on-dark text, bright surface, invisible SVG, and inverted photo', () => {
  const doc = createMockDom([
    // Good readable paragraph
    { tag: 'p', text: 'Readable dark mode text', style: { color: 'rgb(230, 230, 230)' } },
    // Broken dark-on-dark text
    { tag: 'p', className: 'broken', text: 'Invisible dark text', style: { color: 'rgb(25, 25, 25)' } },
    // Forgotten bright white card with nested bright child (should only flag parent once!)
    {
      tag: 'div',
      className: 'white-card',
      style: { backgroundColor: 'rgb(255, 255, 255)' },
      rect: { left: 20, top: 100, width: 300, height: 150 },
      children: [
        {
          tag: 'div',
          className: 'nested-white',
          style: { backgroundColor: 'rgb(250, 250, 250)' },
          rect: { left: 30, top: 110, width: 200, height: 80 },
        },
      ],
    },
    // Invisible dark SVG icon on dark bg
    {
      tag: 'svg',
      className: 'dark-icon',
      rect: { left: 400, top: 20, width: 24, height: 24 },
      children: [{ tag: 'path', style: { fill: 'rgb(20, 20, 20)' } }],
    },
    // Properly inverted dark SVG icon (should NOT be flagged!)
    {
      tag: 'svg',
      className: 'good-icon',
      rect: { left: 440, top: 20, width: 24, height: 24 },
      style: { filter: 'invert(0.95)' },
      children: [{ tag: 'path', style: { fill: 'rgb(20, 20, 20)' } }],
    },
    // Accidentally inverted photo
    {
      tag: 'img',
      className: 'hero-photo',
      src: 'https://cdn.example.test/photo.jpg',
      rect: { left: 500, top: 100, width: 320, height: 200 },
      style: { filter: 'invert(1)' },
    },
  ]);

  const res = runVisualAudit(doc);
  assert.equal(res.counts['low-contrast-text'], 1);
  assert.equal(res.counts['bright-surface'], 1); // deduplicated child!
  assert.equal(res.counts['invisible-icon'], 1); // inverted SVG not flagged!
  assert.equal(res.counts['inverted-media'], 1);
  assert.equal(res.byPattern['dark-on-dark-text'], 1);
  assert.equal(res.byPattern['dark-svg-on-dark-bg'], 1);
  assert.ok(res.score < 80);

  const md = formatAuditReport(res);
  assert.match(md, /DarkLite Visual Audit/);
  assert.match(md, /dark-on-dark-text/);
});

test('runVisualAudit scores a clean dark page 100/100', () => {
  const doc = createMockDom([
    { tag: 'h1', text: 'Clean Heading', style: { color: 'rgb(240, 240, 240)', fontSize: '28px' } },
    {
      tag: 'div',
      style: { backgroundColor: 'rgb(34, 38, 42)' },
      rect: { left: 20, top: 80, width: 400, height: 120 },
      children: [
        { tag: 'p', text: 'Well contrasted body text', style: { color: 'rgb(215, 220, 225)' } },
      ],
    },
    {
      tag: 'img',
      src: 'https://cdn.example.test/banner.webp',
      rect: { left: 20, top: 220, width: 400, height: 240 },
    },
  ]);
  const res = runVisualAudit(doc);
  assert.equal(res.counts.total, 0);
  assert.equal(res.score, 100);
});

test('CSSOM pending-substitution background shorthand with overridden background-repeat falls back to style.cssText', () => {
  const tr = new ThemeTransformer({ bgColor: '#181a1b', textColor: '#e8e6e3' });
  const vg = new VarGraph();
  const fakeStyle = {
    0: 'background-image',
    1: 'background-color',
    2: 'background-repeat',
    length: 3,
    cssText: 'background: linear-gradient(rgba(255, 255, 255, 0), var(--background-color-base, #fff)); background-repeat: no-repeat;',
    getPropertyValue(p) {
      if (p === 'background-repeat') return 'no-repeat';
      // Blink/Gecko return "" for pending-substitution longhands AND shorthand when a longhand overrides it
      return '';
    },
    getPropertyPriority() { return ''; },
  };
  const fakeSheet = {
    cssRules: [{
      type: 1,
      selectorText: '.vector-sticky-pinned-container::after',
      style: fakeStyle,
    }],
  };
  const compiled = compileCssomSheet(fakeSheet, 1, tr, vg, { smartIcons: true });
  assert.match(compiled.css, /\.vector-sticky-pinned-container::after\{background-image:linear-gradient\(/);
  assert.match(compiled.css, /--_dl-b-background-color-base/);
  assert.doesNotMatch(compiled.css, /\bbackground:/);
});

test('CSSOM pending-substitution composite background shorthand preserves overridden background-repeat & background-clip:text', () => {
  const tr = new ThemeTransformer({ bgColor: '#181a1b', textColor: '#e8e6e3' });
  const vg = new VarGraph();
  const fakeStyle = {
    0: 'background-image',
    1: 'background-color',
    2: 'background-repeat',
    3: 'background-clip',
    length: 4,
    cssText: 'background: var(--ai-grad); background-repeat: no-repeat; background-clip: text;',
    getPropertyValue(p) {
      if (p === 'background-repeat') return 'no-repeat';
      if (p === 'background-clip') return 'text';
      return '';
    },
    getPropertyPriority() { return ''; },
  };
  const fakeSheet = {
    cssRules: [{
      type: 1,
      selectorText: '.ai-badge',
      style: fakeStyle,
    }],
  };
  const compiled = compileCssomSheet(fakeSheet, 1, tr, vg, { smartIcons: true });
  assert.match(compiled.css, /\.ai-badge\{background:var\(--_dl-t-ai-grad, var\(--ai-grad\)\);/);
  assert.match(compiled.css, /-webkit-background-clip:text;background-clip:text;/);
  assert.match(compiled.css, /background-repeat:no-repeat;/);
});

test('Material icon filter is skipped on form controls and rules with opaque background-color', () => {
  const tr = new ThemeTransformer({ bgColor: '#181a1b', textColor: '#e8e6e3' });
  const css = `
    .go-Select { background-image: url("/static/arrow_drop_down_gm_grey_24dp.svg"); background-color: var(--bg); }
    select.picker { background-image: url("/static/arrow_drop_down_black_24dp.svg"); }
    .icon-only { background-image: url("/static/arrow_drop_down_black_24dp.svg"); }
    .go-Select::after { background-image: url("/static/arrow_drop_down_gm_grey_24dp.svg"); }
  `;
  const res = compileCssText(css, 1, tr, new VarGraph(), { smartIcons: true });
  assert.ok(!res.css.includes('.go-Select{filter:invert'), '.go-Select must NOT get filter:invert');
  assert.ok(!res.css.includes('select.picker{filter:invert'), 'select.picker must NOT get filter:invert');
  assert.match(res.css, /\.icon-only(?:,[^{]*)?\{filter:invert\(/, 'pure icon element should still get filter:invert');
  assert.match(res.css, /\.go-Select::after(?:,[^{]*)?\{filter:invert\(/, '::after pseudo-element should still get filter:invert');
});

test('buildBaseCss resets top-level iframe color-scheme to normal to prevent W3C §2.3 opaque iframe backdrops', () => {
  const tr = new ThemeTransformer({ bgColor: '#181a1b', textColor: '#e8e6e3' });
  const topCss = buildBaseCss(tr, { imageDim: 100, smartIcons: true }, '', '', false, false);
  const subCss = buildBaseCss(tr, { imageDim: 100, smartIcons: true }, '', '', false, true);
  assert.ok(topCss.includes(':where(iframe){color-scheme:normal;}'));
  assert.ok(!subCss.includes(':where(iframe){color-scheme:normal;}'));
});

test('runVisualAudit detects double-frame, harsh-synthetic-rim, and phantom-white-border extra frames', () => {
  const doc = createMockDom([
    // Clean subtle card with NO border and subtle 0.07 rim -> 0 extra-frame issues
    {
      tag: 'div',
      className: 'clean-card',
      style: {
        backgroundColor: 'rgb(34, 38, 42)',
        boxShadow: 'rgba(255, 255, 255, 0.07) 0px 0px 0px 1px, rgba(0, 0, 0, 0.35) 0px 4px 20px 0px',
      },
      rect: { left: 20, top: 20, width: 220, height: 120 },
    },
    // Double frame: visible border + synthetic 1px rim
    {
      tag: 'div',
      className: 'double-card',
      style: {
        backgroundColor: 'rgb(30, 32, 34)',
        borderTopStyle: 'solid',
        borderTopWidth: '1px',
        borderTopColor: 'rgb(50, 54, 58)',
        boxShadow: 'rgba(255, 255, 255, 0.07) 0px 0px 0px 1px',
      },
      rect: { left: 260, top: 20, width: 220, height: 120 },
    },
    // Harsh synthetic rim on sticky header
    {
      tag: 'header',
      className: 'sticky-nav',
      style: {
        backgroundColor: 'rgb(24, 26, 27)',
        boxShadow: 'rgba(255, 255, 255, 0.14) 0px 0px 0px 1px',
      },
      rect: { left: 0, top: 160, width: 800, height: 56 },
    },
    // Un-darkened blinding white border box on dark page
    {
      tag: 'div',
      className: 'white-frame',
      style: {
        backgroundColor: 'rgb(24, 26, 27)',
        borderTopStyle: 'solid',
        borderTopWidth: '1px',
        borderTopColor: 'rgb(255, 255, 255)',
      },
      rect: { left: 20, top: 240, width: 240, height: 90 },
    },
  ]);

  const res = runVisualAudit(doc);
  assert.equal(res.counts['extra-frame'], 3, `Expected 3 extra-frame issues, got ${JSON.stringify(res.issues)}`);
  assert.equal(res.byPattern['double-frame'], 1);
  assert.equal(res.byPattern['harsh-synthetic-rim'], 1);
  assert.equal(res.byPattern['phantom-white-border'], 1);
  const md = formatAuditReport(res);
  assert.ok(md.includes('frames: 3'), `Expected markdown report to include frame count: ${md}`);
});

test('CSSOM pending-substitution var() border suppresses duplicate synthetic outer rim on bordered cards', () => {
  const tr = new ThemeTransformer({ bgColor: '#181a1b', textColor: '#e8e6e3' });
  const vg = new VarGraph();
  const props = ['border-top-color', 'border-right-color', 'border-bottom-color', 'border-left-color', 'box-shadow'];
  const fakeStyle = {
    length: props.length,
    cssText: 'border: 1px solid var(--color-primary-200) !important; box-shadow: rgba(15, 23, 42, 0.04) 0px 4px 16px !important;',
    getPropertyValue(p) {
      if (p === 'border') return '1px solid var(--color-primary-200)';
      if (p === 'box-shadow') return 'rgba(15, 23, 42, 0.04) 0px 4px 16px';
      return '';
    },
    getPropertyPriority() { return 'important'; },
  };
  props.forEach((p, i) => { fakeStyle[i] = p; });
  const compiled = compileCssomSheet({ cssRules: [{ type: 1, selectorText: '.nixcloud-card', style: fakeStyle }] }, 1, tr, vg, { smartIcons: true });
  assert.doesNotMatch(compiled.css, /0 0 0 1px/, `Expected no duplicate outer rim: ${compiled.css}`);
});

test('SVG backdrop with transparent low-opacity <pattern> dots returns lum 0 instead of null (no false data-dl-on-light)', () => {
  const circle = {
    tagName: 'circle',
    getAttribute: (k) => (k === 'opacity' ? '0.06' : k === 'fill' ? '#3b82f6' : null),
    closest: (s) => (s.includes('pattern') ? {} : null),
  };
  const pat = {
    tagName: 'pattern',
    getAttribute: (k) => (k === 'id' ? 'dots-pat' : null),
    querySelectorAll: () => [circle],
  };
  const rect = {
    tagName: 'rect',
    getAttribute: (k) => (k === 'fill' ? 'url(#dots-pat)' : null),
    closest: () => null,
    getBoundingClientRect: () => ({ left: 0, top: 0, right: 800, bottom: 400, width: 800, height: 400 }),
  };
  const svg = {
    querySelectorAll: (sel) => (sel === 'pattern' ? [pat] : [circle, rect]),
  };
  const ctx = {
    _computeOverlapUnion: inlineBackdropMethods._computeOverlapUnion,
  };
  const lum = inlineBackdropMethods._sampleSvgBackdropLuminance.call(
    ctx,
    svg,
    [{ left: 100, top: 100, right: 300, bottom: 150 }],
    { left: 0, top: 0, right: 800, bottom: 400, width: 800, height: 400 }
  );
  assert.equal(lum, 0);
});

test('buildOverlayCss boosts [data-dl-inv-ctrl="1"] specificity so !important .bg-white rules cannot leave black-on-black text', () => {
  const tr = new ThemeTransformer({ bgColor: '#181a1b', textColor: '#e8e6e3' });
  const css = buildOverlayCss(tr, true);
  assert.match(css, /\[data-dl-inv-ctrl="1"\]\[data-dl-inv-ctrl="1"\]\[data-dl-inv-ctrl="1"\]\[data-dl-inv-ctrl="1"\]\{background-color:/);
});



