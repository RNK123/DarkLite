import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_CONFIG } from '../../src/core/constants.js';
import { parseColor } from '../../src/core/color-parse.js';
import { ThemeTransformer, relativeLuminance } from '../../src/core/color-math.js';
import { VarGraph } from '../../src/core/var-graph.js';
import { InlineEngine } from '../../src/core/inline-engine.js';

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

  it('uses ROLE.BG (--_dl-hb-*) for fill inside decorative backdrop <svg> (Optima mint-wave card)', () => {
    const vg = new VarGraph();
    const inline = new InlineEngine(tr, vg, { smartIcons: true });
    inline._ensureSvgMixin();
    const svgRoot = {
      tagName: 'svg',
      namespaceURI: 'http://www.w3.org/2000/svg',
      childElementCount: 1,
      getAttribute(n) {
        if (n === 'preserveAspectRatio') return 'xMaxYMax slice';
        if (n === 'class') return 'pointer-events-none absolute inset-0 -z-10 h-full w-full';
        return null;
      },
      querySelector() { return null; },
      querySelectorAll() { return []; },
    };
    const gStyle = makeMockStyle({
      fill: 'color-mix(in oklab, hsl(var(--brand-mint)), hsl(var(--brand-green-dark)) 100%)',
    });
    const gEl = {
      tagName: 'g',
      namespaceURI: 'http://www.w3.org/2000/svg',
      ownerSVGElement: svgRoot,
      style: gStyle,
      closest() { return null; },
      getAttribute(n) { return n === 'style' ? gStyle.toCssText() : null; },
    };

    inline._processInlineStyle(gEl, false, undefined, true);
    const outFill = gStyle.getPropertyValue('fill');
    assert.ok(outFill.includes('--_dl-hb-brand-green-dark'), `Backdrop SVG fill must use BG role (--_dl-hb-*), got: ${outFill}`);
    assert.ok(!outFill.includes('--_dl-ht-brand-green-dark'), `Backdrop SVG fill must NOT use TEXT role (--_dl-ht-*), got: ${outFill}`);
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
});
