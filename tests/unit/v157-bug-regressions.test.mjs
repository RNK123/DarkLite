import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ThemeTransformer } from '../../src/core/color-math.js';
import { DEFAULT_CONFIG } from '../../src/core/config.js';
import { InlineEngine } from '../../src/core/inline-engine.js';
import { inlineLogoMethods } from '../../src/core/inline-logos.js';
import {
  CANVAS_DARK_FILTER,
  classifyChartCanvasPixels,
  isChartCanvas,
  isExcludedCanvasBackdrop,
} from '../../src/core/inline-canvas-backdrop.js';
import {
  appendBugCapture,
  pruneBugInboxForVersion,
} from '../../src/core/bug-capture-model.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '../..');

const GOOGLE_SYMBOL_CHECK_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" height="24" viewBox="0 -960 960 960" width="24"><path d="M382-240 154-468l57-57 171 171 367-367 57 57-424 424Z"/></svg>';
const GOOGLE_SYMBOL_SIGNATURE_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" height="24" viewBox="0 -960 960 960" width="24"><path d="M563-491q73-54 114-118.5T718-738q0-32-10.5-47T679-800q-47 0-83 79.5T560-541q0 14 .5 26.5T563-491Z"/></svg>';

function fillPixels(paintFn) {
  const data = new Uint8ClampedArray(16 * 16 * 4);
  for (let y = 0; y < 16; y++) {
    for (let x = 0; x < 16; x++) {
      const i = (y * 16 + x) * 4;
      const px = paintFn(x, y);
      data[i] = px[0];
      data[i + 1] = px[1];
      data[i + 2] = px[2];
      data[i + 3] = px[3];
    }
  }
  return data;
}

function makeCanvasEl(opts = {}) {
  const attrs = new Map(Object.entries(opts.attrs || {}));
  const el = {
    nodeType: 1,
    tagName: 'CANVAS',
    id: opts.id || '',
    className: opts.className || '',
    isConnected: true,
    width: opts.width ?? 800,
    height: opts.height ?? 500,
    parentElement: opts.parentElement || null,
    style: {
      getPropertyValue: () => '',
      setProperty() {},
      removeProperty() {},
    },
    getAttribute: (k) => attrs.get(k) ?? null,
    setAttribute: (k, v) => attrs.set(k, String(v)),
    removeAttribute: (k) => attrs.delete(k),
    hasAttribute: (k) => attrs.has(k),
    getBoundingClientRect: () => opts.rect || { left: 0, top: 0, width: 800, height: 500, right: 800, bottom: 500 },
  };
  return el;
}

describe('v1.5.7 Google Symbols <img> SVG icons and hydration stripping', () => {
  it('classifies default-black Google Symbols SVGs as dark monochrome icons', () => {
    assert.equal(inlineLogoMethods._isDarkMonochromeSvgText(GOOGLE_SYMBOL_CHECK_SVG), true);
    assert.equal(inlineLogoMethods._isDarkMonochromeSvgText(GOOGLE_SYMBOL_SIGNATURE_SVG), true);
    const colorful =
      '<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24"><circle cx="12" cy="12" r="10" fill="#ea4335"/></svg>';
    assert.equal(inlineLogoMethods._isDarkMonochromeSvgText(colorful), false);
  });

  it('re-applies data-dl-inv after page hydration strips the marker', () => {
    const engine = new InlineEngine(new ThemeTransformer(DEFAULT_CONFIG), null, { smartIcons: true });
    engine._ensureLogoMixin();
    const img = {
      tagName: 'IMG',
      isConnected: true,
      attrs: new Map([['src', 'https://fonts.gstatic.com/s/i/short-term/release/googlesymbols/check/default/24px.svg']]),
      getAttribute(k) { return this.attrs.has(k) ? this.attrs.get(k) : null; },
      setAttribute(k, v) { this.attrs.set(k, String(v)); },
      removeAttribute(k) { this.attrs.delete(k); },
    };
    engine._markInverted(img);
    assert.equal(img.getAttribute('data-dl-inv'), '1');

    img.removeAttribute('data-dl-inv');
    engine.reapplyStrippedDlMarker(img, 'data-dl-inv');
    assert.equal(img.getAttribute('data-dl-inv'), '1', 'hydration strip must restore invert marker');
  });

  it('does not restore data-dl-inv after DarkLite intentionally unmarks the icon', () => {
    const engine = new InlineEngine(new ThemeTransformer(DEFAULT_CONFIG), null, { smartIcons: true });
    engine._ensureLogoMixin();
    const img = {
      tagName: 'IMG',
      isConnected: true,
      attrs: new Map([['src', 'https://example.test/icon.svg']]),
      getAttribute(k) { return this.attrs.has(k) ? this.attrs.get(k) : null; },
      setAttribute(k, v) { this.attrs.set(k, String(v)); },
      removeAttribute(k) { this.attrs.delete(k); },
    };
    engine._markInverted(img);
    img.removeAttribute('data-dl-inv');
    engine._dropInvertedRef(img);
    engine.reapplyStrippedDlMarker(img, 'data-dl-inv');
    assert.equal(img.getAttribute('data-dl-inv'), null, 'intentional unmark must stay unmarked');
  });

  it('observes data-dl-inv / data-dl-dim mutations so stripped markers can be restored', () => {
    const src = fs.readFileSync(path.join(ROOT, 'src/core/engine-dom.js'), 'utf8');
    const constSrc = fs.readFileSync(path.join(ROOT, 'src/core/engine-dom-constants.js'), 'utf8');
    assert.match(constSrc, /'data-dl-inv',\s*'data-dl-dim'/);
    assert.match(src, /SUBTREE_OBSERVE_ATTRS/);
    assert.match(src, /reapplyStrippedDlMarker/);
  });
});

describe('v1.5.7 transparent ECharts / chart canvases', () => {
  it('detects ZRender/ECharts and Cherry markdown chart canvases without treating maps as charts', () => {
    const zr = makeCanvasEl({ attrs: { 'data-zr-dom-id': 'zr_0.0' } });
    assert.equal(isChartCanvas(zr), true);
    assert.equal(isExcludedCanvasBackdrop(zr), true, 'chart canvases stay excluded from decorative backdrop inversion');

    const wrap = { nodeType: 1, tagName: 'DIV', className: 'cherry-echarts-codeblock-wra', id: '', parentElement: null, getAttribute: () => null, hasAttribute: () => false };
    const cherry = makeCanvasEl({ parentElement: wrap });
    wrap.parentElement = null;
    assert.equal(isChartCanvas(cherry), true);

    const hero = makeCanvasEl({ className: 'hero-sky-backdrop' });
    assert.equal(isChartCanvas(hero), false);

    const map = makeCanvasEl({ className: 'mapboxgl-canvas' });
    assert.equal(isChartCanvas(map), false);

    const chartJsParent = {
      nodeType: 1,
      tagName: 'DIV',
      className: '',
      id: '',
      parentElement: null,
      getAttribute: () => null,
      hasAttribute: () => false,
      querySelector: (sel) => (String(sel).includes('chartjs-size-monitor') ? { className: 'chartjs-size-monitor' } : null),
    };
    const chartJs = makeCanvasEl({ parentElement: chartJsParent });
    assert.equal(isChartCanvas(chartJs), true);
  });

  it('inverts transparent dark-ink charts and opaque light charts, but keeps already-dark charts', () => {
    const transparentDarkInk = fillPixels((x, y) => {
      if (x === 2 || y === 13 || (x === y && x > 4 && x < 12)) return [40, 40, 40, 255];
      return [0, 0, 0, 0];
    });
    assert.equal(classifyChartCanvasPixels(transparentDarkInk), 'invert');

    const opaqueLight = fillPixels(() => [248, 249, 250, 255]);
    assert.equal(classifyChartCanvasPixels(opaqueLight), 'invert');

    const alreadyDark = fillPixels((x) => (x < 3 ? [220, 220, 220, 255] : [24, 26, 27, 255]));
    assert.equal(classifyChartCanvasPixels(alreadyDark), 'keep');

    const transparentColorSeries = fillPixels((x, y) => {
      if (x > 4 && x < 12 && y > 4 && y < 11) return [84, 112, 198, 255];
      if (y === 14 || x === 1) return [51, 51, 51, 255];
      return [0, 0, 0, 0];
    });
    assert.equal(classifyChartCanvasPixels(transparentColorSeries), 'invert');

    const transparentLightInk = fillPixels((x, y) => {
      if (x === 2 || y === 13) return [230, 230, 230, 255];
      return [0, 0, 0, 0];
    });
    assert.equal(classifyChartCanvasPixels(transparentLightInk), 'keep');

    const unpainted = fillPixels(() => [0, 0, 0, 0]);
    assert.equal(classifyChartCanvasPixels(unpainted), 'unpainted');
  });

  it('applies the chart invert filter to a sampled ECharts canvas', () => {
    const prevDoc = globalThis.document;
    const pixels = fillPixels((x, y) => {
      if (y === 14 || x === 1) return [33, 37, 41, 255];
      if (x > 4 && x < 12 && y > 4 && y < 10) return [26, 115, 232, 255];
      return [0, 0, 0, 0];
    });
    globalThis.document = {
      createElement: () => ({
        width: 16,
        height: 16,
        getContext: () => ({
          clearRect() {},
          drawImage() {},
          getImageData: () => ({ data: pixels }),
        }),
      }),
    };
    try {
      const engine = new InlineEngine(new ThemeTransformer(DEFAULT_CONFIG), null, { smartIcons: true });
      engine._ensurePostPaintMixins();
      const wrap = {
        nodeType: 1,
        tagName: 'DIV',
        className: 'cherry-echarts-codeblock-wra',
        id: '',
        parentElement: null,
        getAttribute: () => null,
        hasAttribute: () => false,
      };
      const canvas = makeCanvasEl({
        attrs: { 'data-zr-dom-id': 'zr_0.0' },
        parentElement: wrap,
      });
      const written = [];
      canvas.style.setProperty = (k, v) => written.push([k, v]);
      engine._writeInlineProp = (el, prop, val) => {
        el.style.setProperty(prop, val, 'important');
      };
      engine.scanChartCanvases({
        tagName: 'DIV',
        querySelectorAll: (sel) => (sel === 'canvas' ? [canvas] : []),
      });
      assert.equal(canvas.getAttribute('data-dl-dim'), '1');
      assert.equal(written.some(([k, v]) => k === 'filter' && v === CANVAS_DARK_FILTER), true);
    } finally {
      if (prevDoc === undefined) delete globalThis.document;
      else globalThis.document = prevDoc;
    }
  });
});

describe('v1.5.7 bug inbox cleanup on extension update', () => {
  it('drops captures from older versions and keeps reports tagged with the current version', () => {
    let inbox = null;
    inbox = appendBugCapture(inbox, { id: 'old-1', url: 'https://a.test/', version: '1.5.0', tag: 'auto' });
    inbox = appendBugCapture(inbox, { id: 'old-2', url: 'https://b.test/', version: '1.5.3', tag: 'icon' });
    inbox = appendBugCapture(inbox, { id: 'cur-1', url: 'https://c.test/', version: '1.5.7', tag: 'auto' });
    const pruned = pruneBugInboxForVersion(inbox, '1.5.7');
    assert.deepEqual(pruned.items.map((it) => it.id), ['cur-1']);
  });

  it('clears the whole inbox when the current version is unknown', () => {
    let inbox = appendBugCapture(null, { id: 'x', url: 'https://a.test/', version: '1.5.7' });
    const pruned = pruneBugInboxForVersion(inbox, '');
    assert.equal(pruned.items.length, 0);
  });

  it('prunes dlBugInbox on runtime.onInstalled update without touching fresh-install reports later', () => {
    const bg = fs.readFileSync(path.join(ROOT, 'src/extension/bg-lifecycle.js'), 'utf8');
    const bugs = fs.readFileSync(path.join(ROOT, 'src/extension/bg-bugs.js'), 'utf8');
    assert.match(bg, /details\.reason === 'update'/);
    assert.match(bg, /pruneBugInboxOnUpdate/);
    assert.match(bugs, /pruneBugInboxForVersion/);
    const readBugs = fs.readFileSync(path.join(ROOT, 'scripts/read-bugs.mjs'), 'utf8');
    assert.match(readBugs, /prunes captures from older versions/);
  });
});
