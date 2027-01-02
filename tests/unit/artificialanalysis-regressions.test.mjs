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
      assert.ok(withoutOwnCalls <= 2, `Transition to dark selected pill should flip with at most 1 withoutOwnSheets() (got ${withoutOwnCalls})`);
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

  it('keeps dark brand bars (#1f1f1f) dark charcoal and darkens #ddd hatched <pattern> tiles for white label readability', () => {
    const inline = new InlineEngine(tr, null, { smartIcons: true });
    inline._ensureSvgMixin();

    const makeSvgEl = (tagName, initAttrs = {}, { parentElement = null, inPattern = false, rect = null } = {}) => {
      const attrs = new Map(Object.entries(initAttrs));
      return {
        tagName,
        namespaceURI: 'http://www.w3.org/2000/svg',
        parentElement,
        ownerSVGElement: null,
        hasAttribute(k) { return attrs.has(k); },
        getAttribute(k) { return attrs.has(k) ? attrs.get(k) : null; },
        setAttribute(k, v) { attrs.set(k, String(v)); },
        closest(sel) {
          if (sel === 'pattern') return inPattern ? { tagName: 'pattern' } : null;
          return null;
        },
        querySelector() { return null; },
        querySelectorAll() { return []; },
        getBoundingClientRect() { return rect || { width: 28, height: 180 }; },
      };
    };

    const svgRoot = {
      tagName: 'svg',
      namespaceURI: 'http://www.w3.org/2000/svg',
      childElementCount: 20,
      getAttribute(k) {
        if (k === 'class') return 'recharts-surface';
        if (k === 'width') return '1084';
        if (k === 'height') return '330';
        return null;
      },
      querySelector() { return null; },
      querySelectorAll(sel) { return (sel === 'text' || /\btext\b/.test(sel)) ? [{ tagName: 'text' }, { tagName: 'text' }, { tagName: 'text' }, { tagName: 'text' }] : []; },
    };

    // 1. Solid dark OpenAI bar (<path class="recharts-rectangle" fill="#1f1f1f">) must lift to dark charcoal, NOT bleach to #d0cecb
    const barPath = makeSvgEl('path', {
      class: 'recharts-rectangle',
      fill: '#1f1f1f',
      width: '28',
      height: '180',
      d: 'M 45,110 h 28 v 180 h -28 Z',
    });
    barPath.ownerSVGElement = svgRoot;
    inline._processSvgElement(barPath);
    const barRgb = parseColor(barPath.getAttribute('fill'));
    assert.ok(barRgb, `Expected valid hex/rgb bar fill, got ${barPath.getAttribute('fill')}`);
    const barLum = relativeLuminance(barRgb[0], barRgb[1], barRgb[2]);
    const whiteContrast = (1.0 + 0.05) / (barLum + 0.05);
    assert.ok(barLum >= 0.04 && barLum <= 0.12,
      `Dark brand bar must stay visible dark charcoal (0.04..0.12), got ${barPath.getAttribute('fill')} (lum=${barLum.toFixed(3)})`);
    assert.ok(whiteContrast >= 7.0,
      `White percentage label on dark brand bar must keep WCAG AAA contrast (>= 7:1), got ${whiteContrast.toFixed(2)}:1`);

    // 2. Light-neutral hatched <pattern id="texture-hatched-ddd"> (<rect width="4.5" height="9" fill="#ddd">)
    // must darken to ROLE.BG so inverted white labels (34%, 38%) on top stay readable
    const hatchedRect = makeSvgEl('rect', { width: '4.5', height: '9', fill: '#ddd' }, { inPattern: true });
    hatchedRect.ownerSVGElement = svgRoot;
    inline._processSvgElement(hatchedRect);
    const hatchedRgb = parseColor(hatchedRect.getAttribute('fill'));
    assert.ok(hatchedRgb, `Expected valid color for hatched pattern rect, got ${hatchedRect.getAttribute('fill')}`);
    const hatchedLum = relativeLuminance(hatchedRgb[0], hatchedRgb[1], hatchedRgb[2]);
    assert.ok(hatchedLum < 0.06,
      `Light-neutral #ddd hatched pattern must darken to dark surface (lum < 0.06), got ${hatchedRect.getAttribute('fill')} (lum=${hatchedLum.toFixed(3)})`);

    // 3. Dark crosshatch <pattern> (#1f1f1f base + #444444 lines) must lift monotonically without bleaching
    const crossBase = makeSvgEl('rect', { width: '12', height: '12', fill: '#1f1f1f' }, { inPattern: true });
    const crossLine = makeSvgEl('path', { d: 'M0,0 L12,12', stroke: '#444444' }, { inPattern: true });
    crossBase.ownerSVGElement = svgRoot;
    crossLine.ownerSVGElement = svgRoot;
    inline._processSvgElement(crossBase);
    inline._processSvgElement(crossLine);
    const baseRgb = parseColor(crossBase.getAttribute('fill'));
    const lineRgb = parseColor(crossLine.getAttribute('stroke'));
    assert.ok(relativeLuminance(baseRgb[0], baseRgb[1], baseRgb[2]) < 0.12,
      `Dark crosshatch pattern base must stay dark charcoal, got ${crossBase.getAttribute('fill')}`);
    assert.ok(lineRgb[0] - baseRgb[0] >= 20,
      `Crosshatch pattern must preserve texture contrast between base (${crossBase.getAttribute('fill')}) and lines (${crossLine.getAttribute('stroke')})`);

    // 4. Small scatter plot marker (<circle r="5" fill="#1f1f1f">) must STILL lift to bright ROLE.TEXT
    const scatterDot = makeSvgEl('circle', { r: '5', fill: '#1f1f1f' }, { rect: { width: 10, height: 10 } });
    scatterDot.ownerSVGElement = svgRoot;
    inline._processSvgElement(scatterDot);
    const dotRgb = parseColor(scatterDot.getAttribute('fill'));
    assert.ok(relativeLuminance(dotRgb[0], dotRgb[1], dotRgb[2]) > 0.50,
      `Small scatter marker must remain bright on dark charts, got ${scatterDot.getAttribute('fill')}`);
  });

  it('lifts darkened square brand swatches & checkerboard repeating-conic-gradient legends without touching neutral cursors', () => {
    const vg = new VarGraph();
    const inline = new InlineEngine(tr, vg, { smartIcons: true });
    inline._ensurePostPaintMixins();
    inline._isOnDarkSurface = () => true;

    const makeSwatch = (cls, w, h, cs) => ({
      tagName: 'DIV',
      nodeType: 1,
      isConnected: true,
      childElementCount: 0,
      firstChild: null,
      style: makeMockStyle(),
      getAttribute(n) { return n === 'class' ? cls : null; },
      getBoundingClientRect() { return { width: w, height: h }; },
      _cs: cs,
    });

    const yellowSq = makeSwatch('w-4 h-4 shrink-0 bg-brand-yellow', 16, 16, {
      visibility: 'visible', opacity: '1', borderRadius: '0px',
      backgroundImage: 'none', backgroundColor: 'rgb(71, 55, 0)',
    });
    const orangeSq = makeSwatch('w-4 h-4 shrink-0 bg-brand-orange', 16, 16, {
      visibility: 'visible', opacity: '1', borderRadius: '0px',
      backgroundImage: 'none', backgroundColor: 'rgb(126, 46, 0)',
    });
    const purpleSq = makeSwatch('w-4 h-4 shrink-0 bg-brand-purple', 16, 16, {
      visibility: 'visible', opacity: '1', borderRadius: '0px',
      backgroundImage: 'none', backgroundColor: 'rgb(105, 34, 205)',
    });
    const neutralCursor = makeSwatch('bg-neutral-600', 8, 16, {
      visibility: 'visible', opacity: '1', borderRadius: '0px',
      backgroundImage: 'none', backgroundColor: 'rgb(61, 62, 63)',
    });
    const checkerSwatch = makeSwatch('flex-shrink-0 w-3 h-2 rounded-sm bg-neutral-100', 12, 8, {
      visibility: 'visible', opacity: '1', borderRadius: '2px',
      backgroundImage: 'repeating-conic-gradient(rgb(52, 54, 55) 0%, rgb(52, 54, 55) 25%, rgba(0, 0, 0, 0) 0%, rgba(0, 0, 0, 0) 50%)',
      backgroundColor: 'rgb(35, 36, 37)',
    });
    const twoToneChecker = makeSwatch('w-4 h-3 rounded-sm', 16, 12, {
      visibility: 'visible', opacity: '1', borderRadius: '2px',
      backgroundImage: 'repeating-conic-gradient(rgb(30, 31, 32) 0% 25%, rgb(52, 54, 55) 0% 50%)',
      backgroundColor: 'rgba(0, 0, 0, 0)',
    });

    const scope = {
      querySelectorAll() { return [yellowSq, orangeSq, purpleSq, neutralCursor, checkerSwatch, twoToneChecker]; },
    };

    const origWin = globalThis.window;
    globalThis.window = { getComputedStyle(el) { return el._cs; } };
    try {
      const writes = [];
      inline._scanDarkIndicatorDots(scope, new Map(), writes, performance.now() + 50);

      const byEl = new Map(writes.map(w => [w[1], w]));
      assert.ok(byEl.has(yellowSq), 'Darkened .bg-brand-yellow square must be lifted');
      const yRgb = parseColor(byEl.get(yellowSq)[3]);
      assert.ok(relativeLuminance(yRgb[0], yRgb[1], yRgb[2]) > 0.40, `Lifted yellow must be bright, got ${byEl.get(yellowSq)[3]}`);
      assert.ok(yRgb[0] > 180 && yRgb[1] > 140 && yRgb[2] < 80, `Lifted yellow must stay vivid golden-yellow, got ${byEl.get(yellowSq)[3]}`);

      assert.ok(byEl.has(orangeSq), 'Darkened .bg-brand-orange square must be lifted');
      const oRgb = parseColor(byEl.get(orangeSq)[3]);
      assert.ok(relativeLuminance(oRgb[0], oRgb[1], oRgb[2]) > 0.35, `Lifted orange must be bright, got ${byEl.get(orangeSq)[3]}`);

      assert.ok(!byEl.has(purpleSq), 'Already-vibrant .bg-brand-purple square must stay untouched');
      assert.ok(!byEl.has(neutralCursor), 'Rectangular neutral cursor/spacer must stay untouched');

      assert.ok(byEl.has(checkerSwatch), 'Darkened repeating-conic-gradient checkerboard swatch must be lifted');
      assert.equal(byEl.get(checkerSwatch)[2], 'background-image');
      const outGrad = byEl.get(checkerSwatch)[3];
      assert.ok(!outGrad.includes('rgb(52, 54, 55)'), `Dark stop must be replaced, got ${outGrad}`);
      assert.ok(outGrad.includes('rgba(0, 0, 0, 0)'), `Transparent stop must be preserved, got ${outGrad}`);

      assert.ok(byEl.has(twoToneChecker), 'Two-opaque-stop dark checkerboard must be lifted');
      const twoGrad = byEl.get(twoToneChecker)[3];
      assert.ok(twoGrad.includes('rgb(30, 31, 32)'), `Darker stop in 2-tone checkerboard must stay dark for contrast, got ${twoGrad}`);
      assert.ok(!twoGrad.includes('rgb(52, 54, 55)'), `Lighter stop in 2-tone checkerboard must be lifted, got ${twoGrad}`);
    } finally {
      globalThis.window = origWin;
    }
  });

  it('skips withoutOwnSheets() on non-color inline style animations (clip-path) and mid-transition scroll-spy dot toggles', () => {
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

    const makeDot = (cls, darkBg, origBg, transitionDuration = '0.15s') => {
      const attrs = new Map([['class', cls]]);
      const parentA = { tagName: 'A', nodeType: 1, className: 'group flex items-start gap-2', parentElement: null, getAttribute: () => null };
      return {
        tagName: 'SPAN',
        nodeType: 1,
        isConnected: true,
        childElementCount: 0,
        textContent: '',
        id: '',
        parentElement: parentA,
        ownerDocument: { documentElement: null, body: null },
        _darkBg: darkBg,
        _origBg: origBg,
        _td: transitionDuration,
        get className() { return attrs.get('class') || ''; },
        hasAttribute: (k) => attrs.has(k),
        getAttribute: (k) => (attrs.has(k) ? attrs.get(k) : null),
        setAttribute: (k, v) => attrs.set(k, String(v)),
        removeAttribute: (k) => attrs.delete(k),
        matches: (sel) => sel === ':hover,:focus' ? false : true,
        closest: () => null,
        querySelector: () => null,
        querySelectorAll: () => [],
        getBoundingClientRect: () => ({ width: 8, height: 8 }),
      };
    };

    // Dot 1 starts settled as bg-black (darkBg = rgb(24,26,27) to force 1 initial withoutOwnSheets verification)
    const dot1 = makeDot('h-2 w-2 flex-shrink-0 transition-colors mt-1 bg-black', 'rgb(24, 26, 27)', 'rgb(0, 0, 0)');
    // Dot 2 starts inactive (bg-neutral-300) and later switches to bg-black caught mid-transition at rgb(55, 57, 57)
    const dot2 = makeDot('h-2 w-2 flex-shrink-0 transition-colors mt-1 bg-neutral-300', 'rgb(61, 63, 64)', 'rgb(212, 212, 212)');
    const scope = { nodeType: 1, isConnected: true, matches: () => false, querySelectorAll: () => [dot1, dot2] };

    const origWin = globalThis.window;
    globalThis.window = {
      innerWidth: 1440,
      getComputedStyle: (el) => {
        if (el === dot1 || el === dot2) {
          const isMarked = el.getAttribute('data-dl-inv-ctrl') === '1';
          return {
            visibility: 'visible',
            opacity: '1',
            transitionDuration: el._td,
            backgroundImage: 'none',
            backgroundColor: isMarked ? 'rgb(214, 215, 215)' : (darkSheetsActive ? el._darkBg : el._origBg),
            color: 'rgb(232, 230, 227)',
            borderTopStyle: 'none',
          };
        }
        return { backgroundColor: 'rgba(0, 0, 0, 0)', colorScheme: 'light' };
      },
    };
    try {
      inline.scanInvertedControls(scope);
      assert.equal(withoutOwnCalls, 1, 'Initial load verifies dot1 once');
      assert.equal(dot1.getAttribute('data-dl-inv-ctrl'), '1');
      assert.equal(dot2.getAttribute('data-dl-inv-ctrl'), null);

      // Animate non-color inline clip-path on dot1 -> MUST NOT re-verify!
      dot1.setAttribute('style', 'clip-path: inset(4px 251px 4px 4px round 9999px)');
      inline.scanInvertedControls(scope);
      assert.equal(withoutOwnCalls, 1, 'Non-color inline style animation must call 0 withoutOwnSheets()');
      assert.equal(dot1.getAttribute('data-dl-inv-ctrl'), '1');

      // Scroll-spy swaps dot1 -> bg-neutral-300 and dot2 -> bg-black (caught mid-transition at rgb(55, 57, 57)!)
      dot1.setAttribute('class', 'h-2 w-2 flex-shrink-0 transition-colors mt-1 bg-neutral-300');
      dot1._darkBg = 'rgb(61, 63, 64)';
      dot1._origBg = 'rgb(212, 212, 212)';
      dot2.setAttribute('class', 'h-2 w-2 flex-shrink-0 transition-colors mt-1 bg-black');
      dot2._darkBg = 'rgb(55, 57, 57)';
      dot2._origBg = 'rgb(0, 0, 0)';
      inline.scanInvertedControls(scope);
      assert.equal(withoutOwnCalls, 1, 'Scroll-spy toggle + mid-transition bg-black dot must hit cache with 0 extra withoutOwnSheets()');
      assert.equal(dot1.getAttribute('data-dl-inv-ctrl'), null, 'Deselected dot1 must unmark cleanly');
      assert.equal(dot2.getAttribute('data-dl-inv-ctrl'), '1', 'Newly active dot2 must flip via stable class cache');
    } finally {
      globalThis.window = origWin;
    }
  });

  it('coalesces 9+ mutated nodes inside a chart container to their LCA instead of escalating to document.body', () => {
    const inline = new InlineEngine(tr, null, { smartIcons: true });
    const body = { tagName: 'BODY', nodeType: 1, isConnected: true, parentElement: null };
    const main = { tagName: 'MAIN', nodeType: 1, isConnected: true, parentElement: body };
    const chartBox = { tagName: 'DIV', nodeType: 1, isConnected: true, parentElement: main };
    const rows = Array.from({ length: 12 }, (_, i) => {
      const wrap = { tagName: 'DIV', nodeType: 1, isConnected: true, parentElement: chartBox, ownerDocument: { body } };
      return { tagName: 'SPAN', nodeType: 1, isConnected: true, parentElement: wrap, ownerDocument: { body }, _i: i };
    });
    const coalesced = inline._coalesceUiRoots(rows);
    assert.deepEqual(coalesced, [chartBox], 'Must collapse burst to shared chart container LCA, not document.body');
  });

  it('caches compiled same-origin <link> delta CSS and VarGraph defs in sessionStorage across reloads', async () => {
    const { DarkLiteEngine } = await import('../../src/core/engine.js');
    const storageMap = new Map();
    const ss = {
      getItem: (k) => (storageMap.has(k) ? storageMap.get(k) : null),
      setItem: (k, v) => { storageMap.set(k, String(v)); },
    };
    const makeRule = (i) => ({
      type: 1,
      selectorText: `.c${i}`,
      style: {
        length: 2,
        0: '--tok',
        1: 'background-color',
        getPropertyValue: (p) => (p === '--tok' ? '#ffffff' : (p === 'background-color' ? 'var(--tok)' : '')),
        getPropertyPriority: () => '',
      },
      cssRules: null,
    });
    const rules = Array.from({ length: 90 }, (_, i) => makeRule(i));
    const linkSheet = {
      href: 'https://artificialanalysis.ai/_next/static/immutable/chunks/test.css',
      disabled: false,
      media: { mediaText: '' },
      ownerNode: { tagName: 'LINK' },
      cssRules: rules,
    };
    const makeEnv = () => {
      const sheets = [];
      const doc = {
        readyState: 'complete',
        documentElement: { tagName: 'HTML', nodeType: 1, hasAttribute: () => false, getAttribute: () => null, className: '', style: {} },
        body: null,
        head: { appendChild() {}, querySelectorAll: () => [] },
        styleSheets: [linkSheet],
        adoptedStyleSheets: sheets,
        createElement: (tag) => ({ tagName: tag.toUpperCase(), nodeType: 1, textContent: '', setAttribute() {}, getAttribute: () => null }),
        getElementById: () => null,
        querySelectorAll: () => [],
        addEventListener() {},
        removeEventListener() {},
      };
      const win = {
        location: { href: 'https://artificialanalysis.ai/', origin: 'https://artificialanalysis.ai', hostname: 'artificialanalysis.ai' },
        sessionStorage: ss,
        CSSStyleSheet: class { constructor() { this.css = ''; } replaceSync(c) { this.css = c; } },
        matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
        addEventListener() {},
        removeEventListener() {},
      };
      doc.defaultView = win;
      return { doc, win };
    };

    const origMO = globalThis.MutationObserver;
    globalThis.MutationObserver = class { observe() {} disconnect() {} };
    try {
      // Cold pass compiles & populates sessionStorage
      const env1 = makeEnv();
      const eng1 = new DarkLiteEngine({ doc: env1.doc, win: env1.win });
      eng1.applyConfig({ ...DEFAULT_CONFIG, autoDetectDark: false }, true);
      await Promise.resolve(); // flush queued sessionStorage microtask
      const e1 = eng1.orderedEntries[0];
      assert.equal(e1.cached, false, 'Cold pass should compile from CSSOM');
      assert.ok(storageMap.size > 0, 'Cold pass should persist same-origin delta cache in sessionStorage');

      // Warm reload pass hits sessionStorage cache without walking CSSOM rules
      const env2 = makeEnv();
      const eng2 = new DarkLiteEngine({ doc: env2.doc, win: env2.win });
      eng2.applyConfig({ ...DEFAULT_CONFIG, autoDetectDark: false }, true);
      const e2 = eng2.orderedEntries[0];
      assert.equal(e2.cached, true, 'Warm reload pass must hit same-origin sessionStorage delta cache');
      assert.equal(e2.cssBytes, e1.cssBytes, 'Cached delta byte size must match cold compilation');
      assert.ok(eng2._lastVarCss && eng2._lastVarCss.includes('--_dl-b-tok'), 'Imported VarGraph defs must emit shadow vars identically');
    } finally {
      globalThis.MutationObserver = origMO;
    }
  });

  it('shares invClassCache across auto-generated Radix/ARIA IDs and non-color utility variants (0 extra withoutOwnSheets on dropdown hover)', () => {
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

    const listbox = { tagName: 'DIV', nodeType: 1, isConnected: true, className: '', parentElement: null, getAttribute: () => null };
    const baseCls = '[&_svg]:size-4 relative select-none outline-none data-[selected=true]:bg-neutral-50 data-[selected=true]:text-accent-foreground flex items-baseline gap-2 py-1 px-2 rounded text-sm cursor-pointer';
    const makeOption = (id, extraCls = '', hasCmdk = true) => {
      const cls = extraCls ? `${baseCls} ${extraCls}` : baseCls;
      const attrs = new Map([
        ['role', 'option'],
        ['aria-selected', 'true'],
        ['data-selected', 'true'],
        ['class', cls],
      ]);
      if (hasCmdk) attrs.set('cmdk-item', '');
      return {
        tagName: 'DIV',
        nodeType: 1,
        isConnected: true,
        id,
        className: cls,
        textContent: 'Claude Fable 5.2',
        childElementCount: 2,
        parentElement: listbox,
        getAttribute(k) { return attrs.get(k) ?? null; },
        hasAttribute(k) { return attrs.has(k); },
        setAttribute(k, v) { attrs.set(k, String(v)); },
        removeAttribute(k) { attrs.delete(k); },
        matches(sel) { return sel.includes('[role="option"]'); },
        closest() { return null; },
        querySelector() { return null; },
        querySelectorAll() { return []; },
        getBoundingClientRect() { return { width: 320, height: 32 }; },
      };
    };

    const optSelected = makeOption('radix-_r_ic_', 'font-medium');
    const optUnselected = makeOption('radix-_r_id_', '');
    const optNested = makeOption('radix-_r_ie_', 'pl-8 before:absolute before:-top-1 before:bottom-0 before:left-4 before:w-px before:bg-neutral-100');
    const optHeadless = makeOption('headlessui-listbox-option-9', '');
    const optCustomId = makeOption('custom-promo-option', '', false);

    const origWin = globalThis.window;
    globalThis.window = {
      innerWidth: 1440,
      getComputedStyle(el) {
        if (el === listbox) return { backgroundColor: darkSheetsActive ? 'rgb(24, 26, 27)' : 'rgb(255, 255, 255)' };
        return {
          visibility: 'visible',
          backgroundColor: darkSheetsActive ? 'rgb(28, 29, 30)' : 'rgb(250, 250, 250)',
          backgroundImage: 'none',
          color: darkSheetsActive ? 'rgb(210, 208, 205)' : 'rgb(23, 23, 23)',
          transitionDuration: '0s',
          borderTopStyle: 'none',
        };
      },
    };
    try {
      inline.scanInvertedControls([optSelected]);
      assert.equal(withoutOwnCalls, 1, 'First hovered Radix option verifies once via withoutOwnSheets');
      inline.scanInvertedControls([optUnselected]);
      inline.scanInvertedControls([optNested]);
      inline.scanInvertedControls([optHeadless]);
      assert.equal(withoutOwnCalls, 1, 'Subsequent Radix/HeadlessUI options with font-medium/pl-8/before:* diffs must hit invClassCache with 0 extra withoutOwnSheets');
      inline.scanInvertedControls([optCustomId]);
      assert.equal(withoutOwnCalls, 2, 'Hand-authored custom #id outside ARIA/cmdk patterns must still verify independently');
    } finally {
      globalThis.window = origWin;
    }
  });

  it('scopes role=option and large-parent selection mutations to target element with skipBackdrops=true', async () => {
    const { DarkLiteEngine } = await import('../../src/core/engine.js');
    let capturedCb = null;
    const origMO = globalThis.MutationObserver;
    globalThis.MutationObserver = class {
      constructor(cb) { capturedCb = cb; }
      observe() {}
      disconnect() {}
    };
    try {
      const body = { tagName: 'BODY', nodeType: 1, isConnected: true, childElementCount: 5, getAttribute: () => null };
      const html = { tagName: 'HTML', nodeType: 1, isConnected: true, getAttribute: () => null, hasAttribute: () => false };
      const doc = {
        documentElement: html,
        body,
        styleSheets: [],
        adoptedStyleSheets: [],
        getElementById: () => null,
        querySelectorAll: () => [],
      };
      const win = {
        location: { href: 'https://artificialanalysis.ai/', origin: 'https://artificialanalysis.ai', hostname: 'artificialanalysis.ai' },
        matchMedia: () => ({ matches: false }),
      };
      const eng = new DarkLiteEngine({ doc, win });
      eng.active = true;
      eng.mode = 'dynamic';
      eng.status = 'active';
      const scheduled = [];
      eng.inlineEngine = {
        isSelfStyleMutation: () => false,
        markExternalStyleMutation: () => {},
        scheduleUiIconScan: (root, skipBackdrops) => { scheduled.push({ root, skipBackdrops: !!skipBackdrops }); },
      };
      eng._ensureDomObserver(false);

      const bigList = { tagName: 'DIV', nodeType: 1, isConnected: true, childElementCount: 937, parentElement: body, getAttribute: () => null };
      const optionEl = { tagName: 'DIV', nodeType: 1, isConnected: true, childElementCount: 2, parentElement: bigList, getAttribute: (k) => (k === 'role' ? 'option' : null) };
      capturedCb([{ type: 'attributes', attributeName: 'aria-selected', target: optionEl }]);
      assert.equal(scheduled.length, 1);
      assert.equal(scheduled[0].root, optionEl, 'role=option hover must stay scoped to the single option, not the 937-item listbox');
      assert.equal(scheduled[0].skipBackdrops, true, 'Selection attribute toggle must skip scanBrightBackdrops');

      scheduled.length = 0;
      const smallTabs = { tagName: 'DIV', nodeType: 1, isConnected: true, childElementCount: 4, parentElement: body, getAttribute: () => 'tablist' };
      const tabEl = { tagName: 'BUTTON', nodeType: 1, isConnected: true, childElementCount: 0, parentElement: smallTabs, getAttribute: (k) => (k === 'role' ? 'tab' : null) };
      capturedCb([{ type: 'attributes', attributeName: 'aria-selected', target: tabEl }]);
      assert.equal(scheduled.length, 1);
      assert.equal(scheduled[0].root, smallTabs, 'Compact tablist (<= 16 siblings) should still scan sibling tabs');
      assert.equal(scheduled[0].skipBackdrops, true, 'Tab selection attribute toggle should still skip scanBrightBackdrops');
    } finally {
      globalThis.MutationObserver = origMO;
    }
  });

  it('skips lazy incomplete tiny <img> in scanBrightBackdrops and applies cached logo verdicts before load', () => {
    const inline = new InlineEngine(tr, null, { smartIcons: true });
    inline._ensurePostPaintMixins();
    inline._ensureLogoMixin();
    inline.hasCssBgUrl = false;
    inline._isOnDarkSurface = () => true;

    let loadListeners = 0;
    let layoutCalls = 0;
    const attrs = new Map([
      ['width', '16'],
      ['height', '16'],
      ['src', 'https://artificialanalysis.ai/img/logos/anthropic.svg'],
    ]);
    const lazyIcon = {
      tagName: 'IMG',
      nodeType: 1,
      isConnected: true,
      complete: false,
      naturalWidth: 0,
      naturalHeight: 0,
      currentSrc: 'https://artificialanalysis.ai/img/logos/anthropic.svg',
      getAttribute(k) { return attrs.get(k) ?? null; },
      setAttribute(k, v) { attrs.set(k, String(v)); },
      addEventListener() { loadListeners++; },
      getBoundingClientRect() { layoutCalls++; return { width: 16, height: 16 }; },
    };
    const scope = { nodeType: 1, isConnected: true, tagName: 'DIV', querySelectorAll: () => [lazyIcon] };

    const origWin = globalThis.window;
    globalThis.window = { getComputedStyle: () => ({}), innerWidth: 1440, innerHeight: 900 };
    try {
      inline.scanBrightBackdrops(scope);
      assert.equal(loadListeners, 0, 'Incomplete lazy 16x16 icon must NOT attach backdrop load listener');
      assert.equal(layoutCalls, 0, 'Incomplete lazy 16x16 icon must NOT call getBoundingClientRect');
      assert.equal(inline.checkedBackdropSig.get(lazyIcon), lazyIcon.currentSrc);

      inline._setCachedLogoVerdict(lazyIcon.currentSrc, true, true, true);
      inline._probeLogoNow(lazyIcon);
      assert.equal(loadListeners, 0, 'Cached lazy 16x16 logo URL must invert immediately without attaching load listener');
      assert.equal(lazyIcon.getAttribute('data-dl-inv'), '1');
    } finally {
      globalThis.window = origWin;
    }
  });

  it('does not mark 1px vertical tree-indent ::before lines on text-bearing role=option rows as pseudo-bars', () => {
    const inline = new InlineEngine(tr, null, { smartIcons: true });
    inline._ensurePostPaintMixins();
    inline._isOnDarkSurface = () => true;

    const attrs = new Map([['role', 'option'], ['aria-selected', 'true']]);
    const optEl = {
      tagName: 'DIV',
      nodeType: 1,
      isConnected: true,
      textContent: 'GPT-6.2 Sol (Max)',
      childElementCount: 2,
      getAttribute(k) { return attrs.get(k) ?? null; },
      setAttribute(k, v) { attrs.set(k, String(v)); },
      getBoundingClientRect() { return { width: 220, height: 32 }; },
    };
    const origWin = globalThis.window;
    globalThis.window = {
      getComputedStyle(_el, pseudo) {
        if (pseudo === '::before') {
          return { content: '""', width: '1px', height: '32px', backgroundColor: 'rgb(30, 32, 33)', borderRadius: '0px', maskImage: 'none' };
        }
        return { content: 'none' };
      },
    };
    try {
      const writes = [];
      inline._inspectUiChromeElement(optEl, true, new Map(), writes);
      assert.equal(writes.length, 0, '1px vertical tree-indent divider on a text-bearing option must not be marked with data-dl-pseudo-bar');
    } finally {
      globalThis.window = origWin;
    }
  });

  it('preserves visibility of translucent chromatic legend swatches (alpha 0.25 bg, 0.4 border)', () => {
    const [br, bg, bb, ba] = tr.transformRgba(34, 197, 94, 0.25, 1 /* ROLE.BG */);
    assert.ok(bg >= 150, `0.25-alpha chromatic green tint must stay lifted for dark-surface visibility, got rgba(${br},${bg},${bb},${ba})`);
    assert.ok(Math.abs(ba - 0.25) < 0.01, `alpha should be preserved (~0.25), got ${ba}`);

    const [er, eg, eb, ea] = tr.transformRgba(34, 197, 94, 0.4, 4 /* ROLE.BORDER */);
    assert.ok(eg >= 150, `0.4-alpha chromatic green border must stay lifted for visibility, got rgba(${er},${eg},${eb},${ea})`);
    assert.ok(Math.abs(ea - 0.4) < 0.01, `border alpha should be preserved (~0.4), got ${ea}`);
  });

  it('skips non-color Radix/Floating UI inline custom properties and deduplicates unchanged inline shadow vars', () => {
    const vg = new VarGraph();
    vg.roles.set('--brand-surface', 1 /* ROLE.BG */);
    const inline = new InlineEngine(tr, vg, { smartIcons: false });

    let tooltipWrites = 0;
    const tooltipStyle = makeMockStyle({
      '--radix-tooltip-content-transform-origin': 'var(--radix-popper-transform-origin)',
      '--radix-tooltip-content-available-width': 'var(--radix-popper-available-width)',
      '--radix-tooltip-content-available-height': 'var(--radix-popper-available-height)',
      '--radix-tooltip-trigger-width': 'var(--radix-popper-anchor-width)',
      '--radix-tooltip-trigger-height': 'var(--radix-popper-anchor-height)',
    });
    const origTooltipSet = tooltipStyle.setProperty.bind(tooltipStyle);
    tooltipStyle.setProperty = (...args) => { tooltipWrites++; return origTooltipSet(...args); };

    const tooltipEl = {
      tagName: 'DIV',
      nodeType: 1,
      namespaceURI: 'http://www.w3.org/1999/xhtml',
      isConnected: true,
      childElementCount: 1,
      firstChild: { nodeType: 3, data: 'Download data' },
      style: tooltipStyle,
      getAttribute(k) { return k === 'style' ? tooltipStyle.toCssText() : null; },
    };

    inline._processInlineStyle(tooltipEl);
    assert.equal(tooltipWrites, 0, 'Radix tooltip geometry custom properties must trigger 0 inline shadow-var writes');
    assert.ok(!tooltipStyle.toCssText().includes('--_dl-'), 'No --_dl-* shadow vars should be injected on Radix tooltip');

    // Legitimate color custom property IS transformed once, and not re-written on subsequent external style updates
    let cardWrites = 0;
    const cardStyle = makeMockStyle({ '--brand-surface': '#ffffff', transform: 'translate(10px, 20px)' });
    const origCardSet = cardStyle.setProperty.bind(cardStyle);
    cardStyle.setProperty = (...args) => { cardWrites++; return origCardSet(...args); };
    const cardEl = {
      tagName: 'DIV',
      nodeType: 1,
      namespaceURI: 'http://www.w3.org/1999/xhtml',
      isConnected: true,
      childElementCount: 0,
      firstChild: { nodeType: 3, data: 'Card' },
      style: cardStyle,
      getAttribute(k) { return k === 'style' ? cardStyle.toCssText() : null; },
    };

    inline._processInlineStyle(cardEl);
    assert.equal(cardWrites, 1, 'Known color custom property should write its single role shadow var');
    assert.ok(cardStyle.getPropertyValue('--_dl-b-brand-surface'), 'Shadow var for --brand-surface should be present');

    cardWrites = 0;
    origCardSet('transform', 'translate(50px, 20px)');
    inline._processInlineStyle(cardEl);
    assert.equal(cardWrites, 0, 'Unchanged inline shadow var must not be re-written when unrelated style properties update');
  });

  it('keeps small inline legend swatches (solid, striped, crosshatch) readable instead of crushing them to dark grey', () => {
    const inline = new InlineEngine(tr, null, { smartIcons: false });

    // 1. Solid mid-grey swatch ("Successes": rgb(125,125,125))
    const solidStyle = makeMockStyle({ 'background-color': 'rgb(125, 125, 125)' });
    const solidEl = {
      tagName: 'DIV',
      nodeType: 1,
      namespaceURI: 'http://www.w3.org/1999/xhtml',
      className: 'mt-1 flex-shrink-0 w-4 h-3 rounded-sm bg-neutral-100',
      isConnected: true,
      childElementCount: 0,
      firstChild: null,
      textContent: '',
      style: solidStyle,
      getAttribute(k) { return k === 'style' ? solidStyle.toCssText() : null; },
    };
    inline._processInlineStyle(solidEl);
    const solidOut = parseColor(solidStyle.getPropertyValue('background-color'));
    assert.ok(solidOut && relativeLuminance(solidOut[0], solidOut[1], solidOut[2]) > 0.25,
      `Solid legend swatch should stay clearly visible on dark bg, got ${solidStyle.getPropertyValue('background-color')}`);

    // 2. Crosshatch swatch ("Trusted-access model": bg rgb(125,125,125) + repeating-linear-gradient rgb(195,195,195))
    const hatchStyle = makeMockStyle({
      'background-color': 'rgb(125, 125, 125)',
      'background-image': 'repeating-linear-gradient(45deg, rgb(195, 195, 195) 0 1px, transparent 1px 4px)',
    });
    const hatchEl = {
      tagName: 'DIV',
      nodeType: 1,
      namespaceURI: 'http://www.w3.org/1999/xhtml',
      className: 'mt-1 flex-shrink-0 w-4 h-3 rounded-sm bg-neutral-100',
      isConnected: true,
      childElementCount: 0,
      firstChild: null,
      textContent: '',
      style: hatchStyle,
      getAttribute(k) { return k === 'style' ? hatchStyle.toCssText() : null; },
    };
    inline._processInlineStyle(hatchEl);
    const hatchImg = hatchStyle.getPropertyValue('background-image');
    const m = hatchImg.match(/(#[0-9a-f]{3,6}|rgb\([^)]+\))/i);
    const hatchRgb = m ? parseColor(m[1]) : null;
    assert.ok(hatchRgb && relativeLuminance(hatchRgb[0], hatchRgb[1], hatchRgb[2]) > 0.5,
      `Crosshatch lines should stay light & legible, got ${hatchImg}`);

    // 3. Background-image-only checkerboard swatch ("No publicly available API": no inline background-color!)
    const checkerStyle = makeMockStyle({
      'background-image': 'repeating-conic-gradient(#a0a0a0 0% 25%, transparent 0% 50%)',
      'background-size': '6px 6px',
    });
    const checkerEl = {
      tagName: 'DIV',
      nodeType: 1,
      namespaceURI: 'http://www.w3.org/1999/xhtml',
      className: 'mt-1 flex-shrink-0 w-4 h-3 rounded-sm bg-neutral-100',
      isConnected: true,
      childElementCount: 0,
      firstChild: null,
      textContent: '',
      style: checkerStyle,
      getAttribute(k) { return k === 'style' ? checkerStyle.toCssText() : null; },
    };
    inline._processInlineStyle(checkerEl);
    const checkerImg = checkerStyle.getPropertyValue('background-image');
    const cm = checkerImg.match(/(#[0-9a-f]{3,6}|rgb\([^)]+\))/i);
    const checkerRgb = cm ? parseColor(cm[1]) : null;
    assert.ok(checkerRgb && relativeLuminance(checkerRgb[0], checkerRgb[1], checkerRgb[2]) > 0.35,
      `Background-image-only checkerboard swatch must stay light & legible via ROLE.TEXT, got ${checkerImg}`);
  });

  it('runs scanInvertedControls() inside removeEarlyCurtain() AFTER dropping curtainSheet so !isVeilActive() is true', async () => {
    const { DarkLiteEngine } = await import('../../src/core/engine.js');
    const curtainSheet = { replaceSync() {} };
    let scanCalls = 0;
    let veilActiveDuringScan = null;
    const doc = {
      body: { tagName: 'BODY', nodeType: 1, isConnected: true },
      adoptedStyleSheets: [curtainSheet],
      getElementById: () => null,
    };
    const eng = Object.create(DarkLiteEngine.prototype);
    eng.doc = doc;
    eng.win = {};
    eng.active = true;
    eng.mode = 'dynamic';
    eng.curtainSheet = curtainSheet;
    eng.curtainEl = null;
    eng.curtainRemoved = false;
    eng.curtainTimer = 0;
    eng.pendingUiIconScan = false;
    eng._claimBootCurtain = () => null;
    eng._removeAdoptedSheet = (s) => { doc.adoptedStyleSheets = doc.adoptedStyleSheets.filter(x => x !== s); };
    eng._hasActiveVeil = () => !!(eng.curtainSheet || eng.curtainEl);
    eng.inlineEngine = {
      scanInvertedControls() {
        scanCalls++;
        veilActiveDuringScan = eng._hasActiveVeil();
      },
    };
    eng.removeEarlyCurtain();
    assert.equal(scanCalls, 1, 'removeEarlyCurtain must run scanInvertedControls synchronously');
    assert.equal(veilActiveDuringScan, false, 'curtainSheet must already be removed when scanInvertedControls runs');
  });
});
