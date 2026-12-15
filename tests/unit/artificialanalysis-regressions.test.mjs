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
      querySelectorAll(sel) { return sel === 'text' ? [1, 2, 3, 4] : []; },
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
});
