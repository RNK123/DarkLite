import test from 'node:test';
import assert from 'node:assert/strict';
import { ThemeTransformer, relativeLuminance } from '../../src/core/color-math.js';
import { parseColor } from '../../src/core/color-parse.js';
import { VarGraph } from '../../src/core/var-graph.js';
import { compileCssomSheet, compileCssText } from '../../src/core/sheet-engine.js';
import { isDarkMonochromeRasterData } from '../../src/core/raster-logo.js';
import { runVisualAudit } from '../../src/core/visual-audit.js';

function makeBuf(drawPixel) {
  const data = new Uint8ClampedArray(16 * 16 * 4);
  for (let y = 0; y < 16; y++) {
    for (let x = 0; x < 16; x++) {
      const [r, g, b, a] = drawPixel(x, y);
      const i = (y * 16 + x) * 4;
      data[i] = r;
      data[i + 1] = g;
      data[i + 2] = b;
      data[i + 3] = a;
    }
  }
  return data;
}

function makeMockStyle(entries) {
  const map = new Map(entries.map(([p, v, imp]) => [p, { v, imp: !!imp }]));
  const keys = [...map.keys()];
  const st = {
    length: keys.length,
    getPropertyValue: (p) => (map.has(p) ? map.get(p).v : ''),
    getPropertyPriority: (p) => (map.has(p) && map.get(p).imp ? 'important' : ''),
  };
  keys.forEach((k, idx) => { st[idx] = k; });
  return st;
}

test('compileCssText rewrites @keyframes color animations while preserving non-color properties', () => {
  const tr = new ThemeTransformer({});
  const vg = new VarGraph();
  const css = `
    @keyframes spin {
      from { transform: rotate(0deg); opacity: 0.5; }
      to { transform: rotate(360deg); opacity: 1; }
    }
    @keyframes colorChangeRibbon {
      0% { color: #F0F0F0; background-color: #0071e3; transform: translateY(-4px); }
      50% { opacity: 0.9; }
      100% { color: #000; background-color: #fff; transform: translateY(0); }
    }
    @-webkit-keyframes pulseBorder {
      0% { border: 2px solid #ffffff; }
      100% { border: 2px solid #eeeeee; }
    }
  `;

  const res = compileCssText(css, 1, tr, vg);
  assert.ok(!res.css.includes('@keyframes spin'), 'Pure transform/opacity @keyframes must not be emitted');
  assert.ok(res.css.includes('@keyframes colorChangeRibbon'), 'Color-changing @keyframes must be rewritten');
  assert.ok(res.css.includes('transform:translateY(-4px)'), 'Non-color declarations in color keyframes must be preserved');
  assert.ok(res.css.includes('50%{opacity:0.9;}'), 'Non-color intermediate frames must be preserved verbatim');
  assert.ok(!/background-color:\s*#fff\b/i.test(res.css), 'White 100% keyframe background must be darkened');
  assert.ok(!/color:\s*#000\b/i.test(res.css), 'Black 100% keyframe text color must be lightened');

  const mBg = res.css.match(/100%\{[^}]*background-color:([^;}\s]+)/);
  const mFg = res.css.match(/100%\{(?:[^}]*;)?color:([^;}\s]+)/);
  assert.ok(mBg && mFg, `Expected transformed 100% colors in ${res.css}`);
  const bg = parseColor(mBg[1]);
  const fg = parseColor(mFg[1]);
  assert.ok(relativeLuminance(bg[0], bg[1], bg[2]) < 0.05, `100% bg ${mBg[1]} should be dark`);
  assert.ok(relativeLuminance(fg[0], fg[1], fg[2]) > 0.65, `100% fg ${mFg[1]} should be light`);

  assert.ok(res.css.includes('@-webkit-keyframes pulseBorder'), 'Prefixed @-webkit-keyframes should be rewritten');
  assert.ok(res.css.includes('border:2px solid #ffffff;border-color:'), 'Narrowed shorthand in keyframe must keep original width/style');
});

test('compileCssText rewrites var() inside @keyframes and registers varGraph usage', () => {
  const tr = new ThemeTransformer({});
  const vg = new VarGraph();
  const css = `
    :root { --rib-bg: #ffffff; }
    @keyframes ribFade {
      0% { background-color: #0071e3; }
      100% { background-color: var(--rib-bg); }
    }
  `;
  const res = compileCssText(css, 1, tr, vg);
  assert.ok(res.css.includes('--_dl-b-rib-bg'), `Expected var shadow in keyframe: ${res.css}`);
  const varCss = vg.emitCss(tr);
  assert.ok(varCss.includes('--_dl-b-rib-bg:'), `Expected varGraph to emit --_dl-b-rib-bg: ${varCss}`);
  assert.ok(!varCss.includes('100%{'), 'varGraph must not emit keyframe stop selectors');
});

test('compileCssomSheet rewrites CSSKeyframesRule (type 7) and skips non-color animations', () => {
  const tr = new ThemeTransformer({});
  const vg = new VarGraph();
  const sheet = {
    media: { mediaText: '' },
    cssRules: [
      {
        type: 7,
        name: 'onlyMove',
        cssRules: [
          { keyText: '0%', style: makeMockStyle([['transform', 'translateX(0)']]) },
          { keyText: '100%', style: makeMockStyle([['transform', 'translateX(10px)']]) },
        ],
      },
      {
        type: 7,
        name: 'colorChangeRibbon',
        cssRules: [
          { keyText: '0%', style: makeMockStyle([['color', 'rgb(240, 240, 240)'], ['background-color', 'rgb(0, 113, 227)']]) },
          { keyText: '100%', style: makeMockStyle([['color', 'rgb(0, 0, 0)'], ['background-color', 'rgb(255, 255, 255)'], ['opacity', '1']]) },
        ],
      },
    ],
  };

  const res = compileCssomSheet(sheet, 1, tr, vg);
  assert.ok(!res.css.includes('onlyMove'), 'Non-color CSSKeyframesRule must be skipped');
  assert.ok(res.css.includes('@keyframes colorChangeRibbon'), 'Color CSSKeyframesRule must be emitted');
  assert.ok(res.css.includes('opacity:1;'), 'Non-color property inside color keyframe must be preserved');
  assert.ok(!res.css.includes('rgb(255, 255, 255)'), 'White keyframe background must be darkened');
  assert.ok(!res.css.includes('rgb(0, 0, 0)'), 'Black keyframe text must be lightened');
});

test('isDarkMonochromeRasterData rejects dark product photos and color swatches while inverting real monochrome logos/icons', () => {
  // 1. Dark burgundy iPhone product photo (saturated dark red + 3D shading + solid body)
  const burgundyPhone = makeBuf((x, y) => {
    if (x < 2 || x > 13 || y < 1 || y > 14) return [0, 0, 0, 0];
    const shade = Math.round(((x + y) / 28) * 55);
    return [65 + shade, 26 + Math.round(shade * 0.5), 28 + Math.round(shade * 0.5), 255];
  });
  assert.equal(isDarkMonochromeRasterData(burgundyPhone, false, false), false,
    'Dark burgundy product photo must NOT be inverted');

  // 2. Grayscale Space Black product photo (achromatic but 3D-shaded with highlights/lenses)
  const grayscalePhone = makeBuf((x, y) => {
    if (x < 3 || x > 12 || y < 1 || y > 14) return [0, 0, 0, 0];
    const v = (x <= 6 && y <= 5) ? 92 : (22 + ((x * 5 + y * 3) % 52));
    return [v, v, v, 255];
  });
  assert.equal(isDarkMonochromeRasterData(grayscalePhone, false, false), false,
    '3D-shaded grayscale product photo must NOT be inverted');

  // 3. Solid black/midnight circular color swatch (_SW_COLOR)
  const blackSwatch = makeBuf((x, y) => {
    const dx = x - 7.5;
    const dy = y - 7.5;
    return (dx * dx + dy * dy <= 49) ? [48, 48, 50, 255] : [0, 0, 0, 0];
  });
  assert.equal(isDarkMonochromeRasterData(blackSwatch, true, false), false,
    'Solid dark circle color swatch must NOT be inverted');

  // 4. Padded dark circular color swatch (smaller radius inside 16x16)
  const paddedSwatch = makeBuf((x, y) => {
    const dx = x - 7.5;
    const dy = y - 7.5;
    return (dx * dx + dy * dy <= 28) ? [36, 36, 38, 255] : [0, 0, 0, 0];
  });
  assert.equal(isDarkMonochromeRasterData(paddedSwatch, true, false), false,
    'Padded solid dark circle color swatch must NOT be inverted');

  // 5. Real monochrome dark wordmark PNG (thin flat strokes on transparent canvas)
  const wordmark = makeBuf((x, y) => {
    const stroke = (y === 5 || y === 10) && x >= 1 && x <= 14 || (x % 3 === 1 && y >= 5 && y <= 10);
    return stroke ? [29, 29, 31, 255] : [0, 0, 0, 0];
  });
  assert.equal(isDarkMonochromeRasterData(wordmark, false, false), true,
    'Flat dark monochrome wordmark PNG MUST be inverted');

  // 6. Real small UI hamburger PNG icon (3 horizontal charcoal bars)
  const hamburger = makeBuf((x, y) => {
    const bar = (y === 3 || y === 4 || y === 7 || y === 8 || y === 11 || y === 12) && x >= 2 && x <= 13;
    return bar ? [40, 40, 44, 255] : [0, 0, 0, 0];
  });
  assert.equal(isDarkMonochromeRasterData(hamburger, true, false), true,
    'Small charcoal hamburger PNG icon MUST be inverted');

  // 7. Near-black dark navy monochrome wordmark (#0f2b46, luma ~38)
  const darkNavyLogo = makeBuf((x, y) => {
    const stroke = (y === 6 || y === 9) && x >= 2 && x <= 13 || (x % 4 === 2 && y >= 5 && y <= 10);
    return stroke ? [15, 43, 70, 255] : [0, 0, 0, 0];
  });
  assert.equal(isDarkMonochromeRasterData(darkNavyLogo, false, false), true,
    'Dark navy wordmark PNG (#0f2b46) MUST still be inverted');
});

test('runVisualAudit skips aria-hidden/low-opacity carousel slides and text over media inside opaque-backed containers', () => {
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
      complete: true,
      naturalWidth: spec.tag === 'img' ? 930 : undefined,
      getAttribute: (name) => (spec.attrs && spec.attrs[name]) ?? null,
      hasAttribute: (name) => !!(spec.attrs && Object.prototype.hasOwnProperty.call(spec.attrs, name)),
      getBoundingClientRect: () => {
        const r = spec.rect || { left: 0, top: 0, width: 100, height: 40 };
        return { ...r, right: r.left + r.width, bottom: r.top + r.height };
      },
      getRootNode: () => doc,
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
    styleMap.set(el, {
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
      fontSize: '17px',
      fontWeight: '400',
      filter: 'none',
      textShadow: 'none',
      ...spec.style,
    });
    if (spec.text) {
      el.firstChild = { nodeType: 3, nodeValue: spec.text, nextSibling: null };
    }
    if (spec.children) {
      for (const ch of spec.children) el.children.push(makeEl(ch, el));
    }
    return el;
  };

  let doc;
  const html = makeEl({ tag: 'html', style: { backgroundColor: 'rgb(24, 26, 27)' } });
  const body = makeEl({
    tag: 'body',
    style: { backgroundColor: 'rgb(24, 26, 27)' },
    children: [
      // Inactive carousel slide: opaque dark <a> containing both <img> and opacity:0.36 caption/button
      {
        tag: 'li',
        className: 'media-gallery-item',
        attrs: { 'aria-hidden': 'true' },
        rect: { left: 100, top: 100, width: 930, height: 523 },
        children: [
          {
            tag: 'a',
            id: 'tv-gallery-item-2-link',
            style: { backgroundColor: 'rgb(4, 5, 5)' },
            rect: { left: 100, top: 100, width: 930, height: 523 },
            children: [
              { tag: 'img', src: 'https://example.com/poster.jpg', rect: { left: 100, top: 100, width: 930, height: 523 } },
              {
                tag: 'div',
                className: 'media-gallery-bottom-content',
                style: { opacity: '0.36' },
                rect: { left: 100, top: 530, width: 930, height: 84 },
                children: [
                  { tag: 'div', className: 'button button-neutral', text: 'Regarder', style: { color: 'rgb(232, 230, 227)', backgroundColor: 'rgb(30, 31, 33)' }, rect: { left: 150, top: 540, width: 114, height: 44 } },
                  { tag: 'p', className: 'media-gallery-longnote', text: 'Inactive dimmed slide text', style: { color: 'rgb(226, 224, 223)' }, rect: { left: 280, top: 545, width: 400, height: 30 } },
                ],
              },
            ],
          },
        ],
      },
      // Active card where text sits directly over poster <img> inside dark opaque <a> (NOT aria-hidden!)
      {
        tag: 'a',
        id: 'active-poster-card',
        style: { backgroundColor: 'rgb(4, 5, 5)' },
        rect: { left: 100, top: 700, width: 600, height: 300 },
        children: [
          { tag: 'img', src: 'https://example.com/hero.jpg', rect: { left: 100, top: 700, width: 600, height: 300 } },
          { tag: 'p', text: 'Overlay text on bright poster', style: { color: 'rgb(20, 20, 20)' }, rect: { left: 140, top: 920, width: 300, height: 24 } },
        ],
      },
      // Real dark-on-dark-text bug (opacity 1, not aria-hidden, not over media) -> MUST STILL BE FLAGGED!
      {
        tag: 'p',
        id: 'real-bug',
        text: 'Truly unreadable dark text on dark background',
        style: { color: 'rgb(40, 42, 44)', backgroundColor: 'rgb(24, 26, 27)' },
        rect: { left: 100, top: 1050, width: 350, height: 24 },
      },
    ],
  }, html);
  html.children.push(body);
  doc = {
    documentElement: html,
    body,
    defaultView: {
      innerWidth: 1280,
      innerHeight: 1200,
      getComputedStyle: (el) => styleMap.get(el) || null,
    },
  };

  const report = runVisualAudit(doc, { maxViewports: 2 });
  const textIssues = report.issues.filter((i) => i.type === 'low-contrast-text');
  assert.equal(textIssues.length, 1, `Expected only the 1 real dark-on-dark issue, got: ${JSON.stringify(textIssues)}`);
  assert.ok(textIssues[0].selector.includes('#real-bug'), `Expected #real-bug to be flagged, got ${textIssues[0].selector}`);
});
