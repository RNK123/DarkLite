import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ROLE } from '../../src/core/constants.js';
import { parseColor } from '../../src/core/color-parse.js';
import { ThemeTransformer, relativeLuminance } from '../../src/core/color-math.js';
import { InlineEngine } from '../../src/core/inline-engine.js';
import { UI_CHROME_SELECTOR } from '../../src/core/inline-ui-icons.js';

function lumContrast(l1, l2) {
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

function compositedContrast(fgRgba, bgRgb) {
  const a = fgRgba[3];
  const inv = 1 - a;
  const r = fgRgba[0] * a + bgRgb[0] * inv;
  const g = fgRgba[1] * a + bgRgb[1] * inv;
  const b = fgRgba[2] * a + bgRgb[2] * inv;
  return lumContrast(relativeLuminance(r, g, b), relativeLuminance(bgRgb[0], bgRgb[1], bgRgb[2]));
}

describe('Phase 2 — Fix text contrast, pixel-verified backdrops & dark chromatic SVG/UI icons', () => {
  const tr = new ThemeTransformer({ bgColor: '#181a1b', textColor: '#e8e6e3' });

  it('enforces alpha-composited WCAG AA contrast for translucent text (W3C rgba(0,0,0,0.40) regression)', () => {
    const bgRgb = [24, 26, 27];
    for (const raw of ['rgba(0, 0, 0, 0.40)', 'rgba(0, 0, 0, 0.50)', 'rgba(55, 65, 81, 0.60)', 'rgba(100, 100, 100, 0.65)']) {
      const out = parseColor(tr.transformCss(raw, ROLE.TEXT));
      assert.ok(out, `Failed to transform ${raw}`);
      const cr = compositedContrast(out, bgRgb);
      assert.ok(cr >= 4.5, `Expected alpha-composited contrast >= 4.5 for ${raw}, got ${cr.toFixed(2)} (${JSON.stringify(out)})`);
    }
    // Ultra-faint decorative/hidden text (a < 0.25) remains untouched
    const faint = parseColor(tr.transformCss('rgba(0, 0, 0, 0.10)', ROLE.TEXT));
    assert.ok(faint[3] <= 0.15, `Ultra-faint alpha 0.10 should stay subtle, got ${faint[3]}`);
  });

  it('caps high-luminance chromatic backgrounds so body/header text keeps >= 4.5:1 contrast (Hacker News #ff6600/#222222 regression)', () => {
    for (const bgHex of ['#ff6600', '#f59e0b', '#eab308', '#06b6d4']) {
      const bg = parseColor(tr.transformCss(bgHex, ROLE.BG));
      const fg = parseColor(tr.transformCss('#222222', ROLE.TEXT));
      const bgLum = relativeLuminance(bg[0], bg[1], bg[2]);
      const fgLum = relativeLuminance(fg[0], fg[1], fg[2]);
      const cr = lumContrast(fgLum, bgLum);
      assert.ok(bgLum <= 0.095, `Chromatic bg ${bgHex} lum should be capped <= 0.095, got ${bgLum.toFixed(4)}`);
      assert.ok(cr >= 4.5, `Expected #222222 text on ${bgHex} header >= 4.5:1, got ${cr.toFixed(2)}:1`);
    }
  });

  it('pixel-verifies CSS background-image backdrops before stamping data-dl-on-light (Stripe Docs 1.1:1 regression)', async () => {
    const prevWin = globalThis.window;
    let sheetsDetached = false;
    const makeEl = (tag, attrsInit = {}, rect = { left: 0, top: 0, right: 320, bottom: 180, width: 320, height: 180 }) => {
      const attrs = new Map(Object.entries(attrsInit));
      return {
        nodeType: 1,
        tagName: tag,
        isConnected: true,
        childElementCount: 0,
        childNodes: [],
        textContent: '',
        style: {
          getPropertyValue: () => '',
          getPropertyPriority: () => '',
          setProperty: () => {},
          removeProperty: () => {},
        },
        getAttribute: (k) => attrs.get(k) ?? null,
        setAttribute: (k, v) => attrs.set(k, String(v)),
        removeAttribute: (k) => attrs.delete(k),
        hasAttribute: (k) => attrs.has(k),
        matches: (sel) => sel.toLowerCase().includes(tag.toLowerCase()),
        closest: () => null,
        getBoundingClientRect: () => rect,
        querySelectorAll: () => [],
      };
    };

    try {
      const makeCardAndHeading = (bgUrl) => {
        const heading = makeEl('H3', {}, { left: 20, top: 20, right: 260, bottom: 50, width: 240, height: 30 });
        heading.textContent = 'Test Cards 4242';
        heading.childNodes = [{ nodeType: 3, nodeValue: 'Test Cards 4242' }];
        const card = makeEl('DIV');
        card.childElementCount = 1;
        card.textContent = 'Test Cards 4242';
        heading.parentElement = card;
        card.querySelectorAll = (sel) => (sel.includes('h3') || sel === '*' ? [heading] : []);
        card._bgUrl = bgUrl;
        return { card, heading };
      };

      const transparentCard = makeCardAndHeading('https://cdn.example.com/transparent-flourish.png');
      const brightCard = makeCardAndHeading('https://cdn.example.com/bright-pastel-bg.png');

      globalThis.window = {
        innerWidth: 1280,
        innerHeight: 900,
        getComputedStyle: (el) => {
          if (el === transparentCard.card || el === brightCard.card) {
            return {
              position: 'relative', visibility: 'visible', opacity: '1',
              backgroundColor: 'rgb(27, 29, 30)',
              backgroundImage: `url("${el._bgUrl}")`,
              backgroundSize: 'cover',
              backgroundRepeat: 'no-repeat',
              color: sheetsDetached ? 'rgb(17, 17, 17)' : 'rgb(232, 230, 227)',
            };
          }
          return {
            position: 'relative', visibility: 'visible', opacity: '1',
            backgroundColor: 'rgba(0, 0, 0, 0)',
            backgroundImage: 'none',
            color: sheetsDetached ? 'rgb(17, 17, 17)' : 'rgb(232, 230, 227)',
          };
        },
      };

      const ie = new InlineEngine(tr, null, {
        smartIcons: true,
        withoutOwnSheets: (fn) => { sheetsDetached = true; try { fn(); } finally { sheetsDetached = false; } },
        probeImage: async ({ url }) => {
          if (url.includes('transparent-flourish')) {
            return { kind: 'backdrop', meanLum: 0.95, opaqueRatio: 0.08 }; // Mostly transparent!
          }
          return { kind: 'backdrop', meanLum: 0.86, opaqueRatio: 0.98 }; // Truly opaque bright pastel!
        },
      });
      ie.hasCssBgUrl = true;

      ie.scanBrightBackdrops(transparentCard.card);
      ie.scanBrightBackdrops(brightCard.card);
      await new Promise((r) => setTimeout(r, 10));

      assert.equal(transparentCard.heading.getAttribute('data-dl-on-light'), null,
        'Transparent decorative CSS background-image must NEVER stamp data-dl-on-light="1"');
      assert.equal(brightCard.heading.getAttribute('data-dl-on-light'), '1',
        'Opaque bright pastel CSS background-image MUST still receive data-dl-on-light="1"');
    } finally {
      if (prevWin === undefined) delete globalThis.window;
      else globalThis.window = prevWin;
    }
  });

  it('rescues dark chromatic SVG icons and default-black <text> inside icon SVGs, and broadens UI_CHROME_SELECTOR', () => {
    const ie = new InlineEngine(tr, null, { smartIcons: true });
    const makeSvgNode = (tag, attrsObj = {}, owner = null) => {
      const attrs = new Map(Object.entries(attrsObj));
      const node = {
        nodeType: 1,
        tagName: tag,
        namespaceURI: 'http://www.w3.org/2000/svg',
        ownerSVGElement: owner,
        childElementCount: 0,
        style: {},
        getAttribute: (k) => attrs.get(k) ?? null,
        setAttribute: (k, v) => attrs.set(k, String(v)),
        removeAttribute: (k) => attrs.delete(k),
        hasAttribute: (k) => attrs.has(k),
        closest: () => null,
        querySelector: () => null,
        querySelectorAll: () => [],
      };
      return node;
    };

    const svgRoot = makeSvgNode('svg', { width: '24', height: '24', viewBox: '0 0 24 24' });
    const darkNavyPath = makeSvgNode('path', { fill: '#1d4ed8', d: 'M0 0h24v24H0z' }, svgRoot);
    const defaultText = makeSvgNode('text', {}, svgRoot);
    svgRoot.childElementCount = 2;
    svgRoot.querySelectorAll = () => [darkNavyPath, defaultText];

    ie.processElement(darkNavyPath);
    const lifted = parseColor(darkNavyPath.getAttribute('fill'));
    assert.ok(lifted && relativeLuminance(lifted[0], lifted[1], lifted[2]) > 0.25,
      `Dark chromatic #1d4ed8 icon path must be lifted for visibility, got ${darkNavyPath.getAttribute('fill')}`);

    ie.processElement(defaultText);
    assert.equal(defaultText.getAttribute('fill'), tr.textCss,
      'Default-black <text> inside an icon SVG must be rescued to light textCss');

    assert.ok(UI_CHROME_SELECTOR.includes('[role="menuitem"]'), 'UI_CHROME_SELECTOR must cover menuitem');
    assert.ok(UI_CHROME_SELECTOR.includes('[role="switch"]'), 'UI_CHROME_SELECTOR must cover switch');
    assert.ok(UI_CHROME_SELECTOR.includes('aside'), 'UI_CHROME_SELECTOR must cover aside');
  });
});
