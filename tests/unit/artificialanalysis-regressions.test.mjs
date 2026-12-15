import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_CONFIG } from '../../src/core/constants.js';
import { parseColor } from '../../src/core/color-parse.js';
import { ThemeTransformer, relativeLuminance } from '../../src/core/color-math.js';
import { VarGraph } from '../../src/core/var-graph.js';
import { InlineEngine } from '../../src/core/inline-engine.js';
import { isDarkMonochromeRasterData } from '../../src/core/raster-logo.js';

function makeMockStyle(initial = {}) {
  const entries = new Map();
  for (const [k, v] of Object.entries(initial)) entries.set(k, { value: v, prio: '' });
  const syncKeys = (obj) => {
    for (let i = 0; i < 20; i++) delete obj[i];
    let idx = 0;
    for (const k of entries.keys()) obj[idx++] = k;
    obj.length = idx;
  };
  const style = {
    length: 0,
    getPropertyValue(p) { return entries.get(p)?.value || ''; },
    getPropertyPriority(p) { return entries.get(p)?.prio || ''; },
    setProperty(p, v, prio = '') { entries.set(p, { value: String(v), prio: prio || '' }); syncKeys(style); },
    removeProperty(p) { entries.delete(p); syncKeys(style); },
    toCssText() { return [...entries.entries()].map(([k, r]) => `${k}: ${r.value}${r.prio ? ' !' + r.prio : ''};`).join(' '); },
  };
  syncKeys(style);
  return style;
}

describe('artificialanalysis.ai visual & performance regressions', () => {
  const tr = new ThemeTransformer(DEFAULT_CONFIG);

  it('preserves tonal color-mix fills & applies gentle dim filter on decorative backdrop <svg> (Optima mint-wave card)', () => {
    const vg = new VarGraph();
    const inline = new InlineEngine(tr, vg, { smartIcons: true });
    inline._ensureSvgMixin();
    const svgStyle = makeMockStyle();
    const svgRoot = {
      tagName: 'svg',
      namespaceURI: 'http://www.w3.org/2000/svg',
      childElementCount: 2,
      style: svgStyle,
      getAttribute(n) {
        if (n === 'preserveAspectRatio') return 'xMaxYMax slice';
        if (n === 'class') return 'pointer-events-none absolute inset-0 -z-10 h-full w-full';
        return null;
      },
      querySelector(sel) { return sel.includes('filter') ? { tagName: 'filter' } : null; },
      querySelectorAll() { return []; },
    };
    const origFill = 'color-mix(in oklab, hsl(var(--brand-mint)), hsl(var(--brand-green-dark)) 54%)';
    const gStyle = makeMockStyle({ fill: origFill });
    const gEl = {
      tagName: 'g',
      namespaceURI: 'http://www.w3.org/2000/svg',
      ownerSVGElement: svgRoot,
      style: gStyle,
      closest() { return null; },
      getAttribute(n) { return n === 'style' ? gStyle.toCssText() : null; },
    };
    const floodStyle = makeMockStyle({ 'flood-color': 'hsl(var(--brand-green-dark))' });
    const floodEl = {
      tagName: 'feFlood',
      namespaceURI: 'http://www.w3.org/2000/svg',
      ownerSVGElement: svgRoot,
      style: floodStyle,
      closest() { return null; },
      getAttribute(n) { return n === 'style' ? floodStyle.toCssText() : null; },
    };

    inline._processInlineStyle(gEl, false, undefined, true);
    inline._processInlineStyle(floodEl, false, undefined, true);
    assert.equal(gStyle.getPropertyValue('fill'), origFill, 'Tonal backdrop SVG color-mix fill must be preserved intact');
    assert.equal(floodStyle.getPropertyValue('flood-color'), 'hsl(var(--brand-green-dark))', 'Tonal backdrop SVG flood-color must be preserved intact');
    assert.equal(svgStyle.getPropertyValue('filter'), 'brightness(0.84) contrast(1.02)', 'Tonal backdrop SVG root should receive gentle dark-mode dimming');
  });

  it('still darkens plain light-neutral backdrop <svg> fills via ROLE.BG (--_dl-hb-*)', () => {
    const vg = new VarGraph();
    const inline = new InlineEngine(tr, vg, { smartIcons: true });
    inline._ensureSvgMixin();
    const svgRoot = {
      tagName: 'svg',
      namespaceURI: 'http://www.w3.org/2000/svg',
      childElementCount: 1,
      getAttribute(n) {
        if (n === 'class') return 'pointer-events-none absolute inset-0 -z-10 h-full w-full';
        return null;
      },
      querySelector() { return null; },
      querySelectorAll() { return []; },
    };
    const pStyle = makeMockStyle({ fill: 'hsl(var(--bg-surface))' });
    const pEl = {
      tagName: 'path',
      namespaceURI: 'http://www.w3.org/2000/svg',
      ownerSVGElement: svgRoot,
      style: pStyle,
      closest() { return null; },
      getAttribute(n) { return n === 'style' ? pStyle.toCssText() : null; },
    };

    inline._processInlineStyle(pEl, false, undefined, true);
    const outFill = pStyle.getPropertyValue('fill');
    assert.ok(outFill.includes('--_dl-hb-bg-surface'), `Plain backdrop SVG var() fill must still use BG role (--_dl-hb-*), got: ${outFill}`);
    assert.equal(inline._classifySvgColorRole(pEl, 'fill', [255, 255, 255, 1], 'icon', svgRoot, false), 1, 'Plain white backdrop SVG fill must map to ROLE.BG');
    assert.equal(inline._classifySvgColorRole(pEl, 'fill', [16, 185, 129, 1], 'icon', svgRoot, false), 0, 'Chromatic backdrop SVG fill must be preserved');
  });

  it('reuses per-URL logo probe cache across repeated <img> logos even past MAX_LOGO_PROBES', () => {
    const vg = new VarGraph();
    const inline = new InlineEngine(tr, vg, { smartIcons: true });
    inline._ensureSvgMixin();
    inline._ensureLogoMixin();
    inline._isOnDarkSurface = () => true;

    const makeImg = (src) => {
      const attrs = new Map([['src', src]]);
      return {
        tagName: 'IMG',
        isConnected: true,
        complete: true,
        naturalWidth: 137,
        naturalHeight: 15,
        width: 137,
        height: 15,
        currentSrc: src,
        getAttribute(k) { return attrs.get(k) ?? null; },
        setAttribute(k, v) { attrs.set(k, String(v)); },
        closest() { return null; },
      };
    };

    // Seed cache for /img/chart-logo.svg as dark monochrome logo
    inline._setCachedLogoVerdict('https://artificialanalysis.ai/img/chart-logo.svg', false, true, true);
    // Simulate probeCount already at MAX_LOGO_PROBES (96)
    inline.probeCount = 96;

    const img = makeImg('https://artificialanalysis.ai/img/chart-logo.svg');
    inline._probeLogoNow(img);
    assert.equal(img.getAttribute('data-dl-inv'), '1', 'Cached logo URL must still invert even when probeCount >= MAX_LOGO_PROBES');
    assert.equal(inline.probeCount, 96, 'Cache hit must not increment probeCount');
  });

  it('lifts dark chromatic empty timeline dots (bg-brand-plum) on dark surfaces while preserving hue', () => {
    const vg = new VarGraph();
    const inline = new InlineEngine(tr, vg, { smartIcons: true });
    inline._ensureSvgMixin();
    inline._ensurePostPaintMixins();
    inline._isOnDarkSurface = () => true;

    const dotStyle = makeMockStyle();
    const dotEl = {
      tagName: 'DIV',
      nodeType: 1,
      isConnected: true,
      childElementCount: 0,
      firstChild: null,
      style: dotStyle,
      getAttribute(n) { return n === 'class' ? 'w-3 h-3 flex-none rounded-full bg-brand-plum' : (n === 'style' ? dotStyle.toCssText() : null); },
      getBoundingClientRect() { return { width: 12, height: 12 }; },
    };
    const scope = {
      querySelectorAll() { return [dotEl]; },
    };

    const origWin = globalThis.window;
    globalThis.window = {
      getComputedStyle() {
        return {
          visibility: 'visible',
          opacity: '1',
          borderRadius: '9999px',
          backgroundImage: 'none',
          backgroundColor: 'rgb(61, 2, 54)',
        };
      },
    };
    try {
      const writes = [];
      inline._scanDarkIndicatorDots(scope, new Map(), writes, performance.now() + 50);
      assert.equal(writes.length, 1, 'Expected 1 write for dark plum timeline dot');
      const lifted = parseColor(writes[0][3]);
      assert.ok(lifted, `Expected valid CSS color, got ${writes[0][3]}`);
      const lum = relativeLuminance(lifted[0], lifted[1], lifted[2]);
      assert.ok(lum > 0.40, `Lifted plum dot must be clearly visible on dark canvas (lum > 0.40), got ${writes[0][3]} (lum=${lum.toFixed(3)})`);
      assert.ok(lifted[0] > lifted[1] + 20 && lifted[2] > lifted[1] + 20, `Lifted plum dot should preserve purple/plum hue, got ${writes[0][3]}`);
    } finally {
      globalThis.window = origWin;
    }
  });

  it('skips tiny HTML-dimensioned <img>/<svg> in scanBrightBackdrops without forcing layout', () => {
    const vg = new VarGraph();
    const inline = new InlineEngine(tr, vg, { smartIcons: true });
    inline._ensureSvgMixin();
    inline._ensurePostPaintMixins();
    inline.hasCssBgUrl = false;

    let layoutCalls = 0;
    const tinyIcon = {
      tagName: 'IMG',
      nodeType: 1,
      isConnected: true,
      complete: true,
      currentSrc: 'https://artificialanalysis.ai/img/logos/openai.svg',
      getAttribute(k) {
        if (k === 'width') return '16';
        if (k === 'height') return '16';
        if (k === 'src') return 'https://artificialanalysis.ai/img/logos/openai.svg';
        return null;
      },
      getBoundingClientRect() { layoutCalls++; return { width: 16, height: 16 }; },
    };
    const scope = {
      nodeType: 1,
      isConnected: true,
      tagName: 'BODY',
      querySelectorAll() { return [tinyIcon]; },
    };

    const origWin = globalThis.window;
    globalThis.window = { getComputedStyle: () => ({}), innerWidth: 1280, innerHeight: 900 };
    try {
      inline.scanBrightBackdrops(scope);
      assert.equal(layoutCalls, 0, 'Tiny explicit-dimension icon must skip getBoundingClientRect()');
      assert.equal(inline.checkedBackdropSig.get(tinyIcon), tinyIcon.currentSrc, 'Tiny icon must be cached in checkedBackdropSig');
    } finally {
      globalThis.window = origWin;
    }
  });

  it('skips withoutOwnSheets() on tooltip/hover data-state or border-class mutations of already-verified light buttons, while still flipping newly selected dark pills', () => {
    let withoutOwnCalls = 0;
    let darkSheetsActive = true;
    const inline = new InlineEngine(tr, null, {
      smartIcons: true,
      withoutOwnSheets: (fn) => {
        withoutOwnCalls++;
        darkSheetsActive = false;
        try { return fn(); } finally { darkSheetsActive = true; }
      },
    });
    inline._ensurePostPaintMixins();

    const attrs = new Map([['data-state', 'closed'], ['class', 'bg-white text-black rounded-lg h-8 w-8']]);
    let origBg = 'rgb(255, 255, 255)';
    let darkBg = 'rgb(24, 26, 27)';
    let origFg = 'rgb(0, 0, 0)';
    let darkFg = 'rgb(232, 230, 227)';

    const svgPath = { tagName: 'path', nodeType: 1 };
    const svg = {
      tagName: 'svg',
      nodeType: 1,
      querySelector: () => svgPath,
      querySelectorAll: () => [svgPath],
    };
    const btn = {
      tagName: 'BUTTON',
      nodeType: 1,
      isConnected: true,
      childElementCount: 1,
      textContent: '',
      get className() { return attrs.get('class') || ''; },
      id: '',
      parentElement: null,
      ownerDocument: { documentElement: null, body: null },
      hasAttribute: (k) => attrs.has(k),
      getAttribute: (k) => (attrs.has(k) ? attrs.get(k) : null),
      setAttribute: (k, v) => attrs.set(k, String(v)),
      removeAttribute: (k) => attrs.delete(k),
      matches: () => true,
      closest: () => null,
      querySelector: (sel) => (sel === 'svg' ? svg : null),
      querySelectorAll: (sel) => (sel === 'svg' ? [svg] : (sel.includes('path') ? [svgPath] : [])),
      getBoundingClientRect: () => ({ width: 32, height: 32 }),
    };
    const scope = {
      nodeType: 1,
      isConnected: true,
      matches: () => false,
      querySelectorAll: () => [btn],
    };

    const origWin = globalThis.window;
    globalThis.window = {
      innerWidth: 1440,
      getComputedStyle: (el) => {
        if (el === btn) {
          return {
            visibility: 'visible',
            opacity: '1',
            backgroundImage: 'none',
            backgroundColor: darkSheetsActive ? darkBg : origBg,
            color: darkSheetsActive ? darkFg : origFg,
            borderTopStyle: 'solid',
            borderTopColor: 'rgb(220, 220, 220)',
          };
        }
        if (el === svg) return { color: darkSheetsActive ? darkFg : origFg };
        if (el === svgPath) return { fill: 'none', stroke: darkSheetsActive ? darkFg : origFg, strokeWidth: '2px' };
        return { backgroundColor: 'rgba(0, 0, 0, 0)', colorScheme: 'light' };
      },
    };
    try {
      // Initial scan verifies the darkened white button once
      inline.scanInvertedControls(scope);
      assert.equal(withoutOwnCalls, 1, 'Initial verification calls withoutOwnSheets once');
      assert.equal(btn.getAttribute('data-dl-inv-ctrl'), null);

      // Hovering Radix tooltip buttons toggles data-state & hover border class without changing bg/fg
      attrs.set('data-state', 'delayed-open');
      inline.scanInvertedControls(scope);
      attrs.set('data-state', 'instant-open');
      inline.scanInvertedControls(scope);
      attrs.set('class', 'bg-white text-black rounded-lg h-8 w-8 border-neutral-700');
      attrs.set('data-state', 'open');
      inline.scanInvertedControls(scope);
      attrs.set('data-state', 'closed');
      inline.scanInvertedControls(scope);
      assert.equal(withoutOwnCalls, 1, 'Tooltip data-state & hover border mutations must NOT re-trigger withoutOwnSheets()');

      // Clicking to actually select the pill (original bg becomes black, fg becomes white) MUST verify & flip!
      origBg = 'rgb(0, 0, 0)';
      darkBg = 'rgb(0, 0, 0)';
      origFg = 'rgb(255, 255, 255)';
      darkFg = 'rgb(232, 230, 227)';
      attrs.set('class', 'bg-black text-white rounded-lg h-8 w-8');
      attrs.set('data-state', 'active');
      inline.scanInvertedControls(scope);
      assert.equal(withoutOwnCalls, 2, 'Transition to dark selected pill must re-verify via withoutOwnSheets()');
      assert.equal(btn.getAttribute('data-dl-inv-ctrl'), '1', 'Selected dark pill must be flipped to data-dl-inv-ctrl="1"');
    } finally {
      globalThis.window = origWin;
    }
  });

  it('inverts two-tone horizontal brand wordmarks (purple mark + black text like chart-logo.svg in Gecko) while rejecting square colorful icons', () => {
    // Replicate Gecko 16x16 rasterization of /img/chart-logo.svg: 31 visible px (4 purple + 27 black) -> colorRatio 0.129
    const buf = new Uint8ClampedArray(16 * 16 * 4);
    for (let x = 0; x < 16; x++) {
      for (let y = 7; y <= 8; y++) {
        if (x === 15 && y === 8) continue; // 31 visible pixels
        const idx = (y * 16 + x) * 4;
        if (x < 2) {
          // #7F4BF3 purple brand emblem (4 pixels)
          buf[idx] = 127; buf[idx + 1] = 75; buf[idx + 2] = 243; buf[idx + 3] = 255;
        } else {
          // black serif "Artificial Analysis" text (27 pixels)
          buf[idx] = 0; buf[idx + 1] = 0; buf[idx + 2] = 0; buf[idx + 3] = 255;
        }
      }
    }
    assert.equal(isDarkMonochromeRasterData(buf, false, true, true), true,
      'Wide two-tone brand wordmark (purple emblem + black text) must invert');
    assert.equal(isDarkMonochromeRasterData(buf, true, true, false), false,
      'Small square icon with 12.9% vivid color must NOT invert under wide-wordmark rule');

    // External SVG text fallback for two-tone horizontal wordmark
    const inline = new InlineEngine(tr, null, { smartIcons: true });
    inline._ensureLogoMixin();
    const chartLogoSvg = `<svg viewBox="0 0 402 44" fill="none" xmlns="http://www.w3.org/2000/svg">
      <path d="M0 0h10" fill="#7F4BF3"/><path d="M0 10h10" fill="#7F4BF3"/>
      <path d="M50 0h10" fill="black"/><path d="M70 0h10" fill="black"/>
      <path d="M90 0h10" fill="black"/><path d="M110 0h10" fill="black"/>
      <path d="M130 0h10" fill="black"/><path d="M150 0h10" fill="black"/>
    </svg>`;
    assert.equal(inline._isDarkMonochromeSvgText(chartLogoSvg), true,
      'SVG text classifier must invert wide two-tone wordmark with small purple emblem + black letters');

    const squareColorfulSvg = `<svg viewBox="0 0 44 44" fill="none">
      <path d="M0 0h10" fill="#7F4BF3"/><path d="M0 10h10" fill="#7F4BF3"/>
      <path d="M10 0h10" fill="black"/><path d="M20 0h10" fill="black"/>
      <path d="M30 0h10" fill="black"/><path d="M40 0h10" fill="black"/>
      <path d="M10 10h10" fill="black"/><path d="M20 10h10" fill="black"/>
    </svg>`;
    assert.equal(inline._isDarkMonochromeSvgText(squareColorfulSvg), false,
      'Square colorful SVG icon must NOT invert');
  });
});
