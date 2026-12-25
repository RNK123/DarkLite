// General regressions: author invert() on light monochrome header logos/icons (no hostname rules)
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { DEFAULT_CONFIG } from '../../src/core/constants.js';
import { ThemeTransformer } from '../../src/core/color-math.js';
import { InlineEngine } from '../../src/core/inline-engine.js';
import { isDarkMonochromeRasterData, isLightMonochromeRasterData } from '../../src/core/raster-logo.js';

const tr = new ThemeTransformer(DEFAULT_CONFIG);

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

function makeStyle() {
  const props = new Map();
  return {
    getPropertyValue: (p) => (props.has(p) ? props.get(p).v : ''),
    getPropertyPriority: (p) => (props.has(p) ? props.get(p).p : ''),
    setProperty: (p, v, prio = '') => { props.set(p, { v: String(v), p: prio || '' }); },
    removeProperty: (p) => { props.delete(p); },
  };
}

function makeEl(tag, opts = {}) {
  const attrs = new Map(Object.entries(opts.attrs || {}));
  const el = {
    nodeType: 1,
    tagName: tag.toUpperCase(),
    isConnected: true,
    parentElement: opts.parentElement || null,
    children: opts.children || [],
    className: opts.className || '',
    style: makeStyle(),
    getAttribute: (k) => (attrs.has(k) ? attrs.get(k) : null),
    setAttribute: (k, v) => { attrs.set(k, String(v)); },
    hasAttribute: (k) => attrs.has(k),
    removeAttribute: (k) => { attrs.delete(k); },
    getBoundingClientRect: () => opts.rect || { left: 0, top: 0, right: 24, bottom: 24, width: 24, height: 24 },
    closest(sel) {
      let cur = this;
      while (cur) {
        if (sel === '[data-dl-media-under="1"]' && cur.getAttribute('data-dl-media-under') === '1') return cur;
        if (sel === '[data-dl-inv-ctrl="1"],[data-dl-on-light="1"]') {
          if (cur.getAttribute('data-dl-inv-ctrl') === '1' || cur.getAttribute('data-dl-on-light') === '1') return cur;
        }
        cur = cur.parentElement;
      }
      return null;
    },
    querySelectorAll: (sel) => opts.querySelectorAll ? opts.querySelectorAll(sel) : [],
    contains(o) { for (let c = o; c; c = c.parentElement) if (c === this) return true; return false; },
  };
  for (const c of el.children) c.parentElement = el;
  return el;
}

describe('author invert() light monochrome header logos and icons', () => {
  it('classifies flat white monochrome rasters without treating dark or colorful marks as light', () => {
    const white = fillPixels((x, y) => (x >= 3 && x <= 12 && y >= 6 && y <= 9 ? [255, 255, 255, 255] : [0, 0, 0, 0]));
    const black = fillPixels((x, y) => (x >= 3 && x <= 12 && y >= 6 && y <= 9 ? [12, 12, 12, 255] : [0, 0, 0, 0]));
    const color = fillPixels((x, y) => (x >= 3 && x <= 12 && y >= 6 && y <= 9 ? [220, 40, 40, 255] : [0, 0, 0, 0]));
    assert.equal(isLightMonochromeRasterData(white, false, true), true);
    assert.equal(isDarkMonochromeRasterData(black, false, true, true), true);
    assert.equal(isLightMonochromeRasterData(black, false, true), false);
    assert.equal(isLightMonochromeRasterData(color, false, true), false);
  });

  it('detects light monochrome SVG text and ignores default-black or dark wordmarks', () => {
    const ie = new InlineEngine(tr, null, { smartIcons: true });
    ie._ensureLogoMixin();
    assert.equal(ie._isLightMonochromeSvgText('<svg><path fill="#ffffff" d="M0 0h10v10H0z"/></svg>'), true);
    assert.equal(ie._isLightMonochromeSvgText('<svg><path stroke="white" fill="none" d="M0 0h10"/></svg>'), true);
    assert.equal(ie._isLightMonochromeSvgText('<svg><path d="M0 0h10v10H0z"/></svg>'), false);
    assert.equal(ie._isLightMonochromeSvgText('<svg><path fill="#111111" d="M0 0h10v10H0z"/></svg>'), false);
    assert.equal(ie._isDarkMonochromeSvgText('<svg><path fill="#111111" d="M0 0h10v10H0z"/></svg>'), true);
  });

  it('neutralizes author invert() on a light logo img sitting on a dark header', () => {
    const prevWin = globalThis.window;
    const ie = new InlineEngine(tr, null, { smartIcons: true });
    ie._ensureLogoMixin();
    ie._ensurePostPaintMixins();

    const header = makeEl('header', { attrs: {} });
    const link = makeEl('a', { parentElement: header });
    const img = makeEl('img', {
      parentElement: link,
      className: 'invert',
      rect: { left: 16, top: 12, right: 112, bottom: 44, width: 96, height: 32 },
    });
    header.parentElement = makeEl('body');

    const styles = new Map();
    styles.set(img, { filter: 'invert(1)', webkitFilter: 'invert(1)', backgroundColor: 'rgba(0,0,0,0)' });
    styles.set(link, { filter: 'none', backgroundColor: 'rgba(0,0,0,0)' });
    styles.set(header, { filter: 'none', backgroundColor: 'rgb(24, 26, 27)' });
    styles.set(header.parentElement, { filter: 'none', backgroundColor: 'rgb(24, 26, 27)' });
    globalThis.window = { getComputedStyle: (el) => styles.get(el) || { filter: 'none', backgroundColor: 'rgba(0,0,0,0)' } };

    try {
      assert.equal(ie._findAuthorInvertHost(img), img);
      assert.equal(ie._isOnDarkSurface(img), true);
      ie._maybeNeutralizeLightAuthorInvert(img);
      assert.equal(img.style.getPropertyValue('filter'), 'none');
      assert.equal(img.style.getPropertyPriority('filter'), 'important');
    } finally {
      if (prevWin === undefined) delete globalThis.window;
      else globalThis.window = prevWin;
    }
  });

  it('neutralizes a wrapper invert() around a light stroke cart svg on a dark header', () => {
    const prevWin = globalThis.window;
    const ie = new InlineEngine(tr, null, { smartIcons: true });
    ie._ensureLogoMixin();
    ie._ensurePostPaintMixins();

    const header = makeEl('nav');
    const button = makeEl('button', { parentElement: header });
    const wrap = makeEl('div', { parentElement: button, className: 'invert' });
    const path = makeEl('path', { parentElement: null });
    const svg = makeEl('svg', {
      parentElement: wrap,
      rect: { left: 0, top: 0, right: 24, bottom: 24, width: 24, height: 24 },
      querySelectorAll: (sel) => (String(sel).includes('path') ? [path] : []),
    });
    path.parentElement = svg;
    path.closest = () => null;
    wrap.children = [svg];
    header.parentElement = makeEl('body');

    const styles = new Map();
    styles.set(path, { fill: 'none', stroke: 'rgb(255, 255, 255)', strokeWidth: '1.8' });
    styles.set(svg, { filter: 'none', backgroundColor: 'rgba(0,0,0,0)' });
    styles.set(wrap, { filter: 'invert(1)', webkitFilter: 'invert(1)', backgroundColor: 'rgba(0,0,0,0)' });
    styles.set(button, { filter: 'none', backgroundColor: 'rgba(0,0,0,0)' });
    styles.set(header, { filter: 'none', backgroundColor: 'rgb(18, 19, 19)' });
    styles.set(header.parentElement, { filter: 'none', backgroundColor: 'rgb(18, 19, 19)' });
    globalThis.window = { getComputedStyle: (el) => styles.get(el) || { filter: 'none', fill: 'none', stroke: 'none', backgroundColor: 'rgba(0,0,0,0)' } };

    try {
      assert.equal(ie._svgComputedPaintIsLightMono(svg), true);
      ie._inspectUiSvgIcon(svg, new Map(), []);
      assert.equal(wrap.style.getPropertyValue('filter'), 'none');
      assert.equal(svg.style.getPropertyValue('filter'), '');
    } finally {
      if (prevWin === undefined) delete globalThis.window;
      else globalThis.window = prevWin;
    }
  });

  it('keeps author invert() when the header sits over an uninverted light hero photo', () => {
    const prevWin = globalThis.window;
    const ie = new InlineEngine(tr, null, { smartIcons: true });
    ie._ensureLogoMixin();
    ie._ensurePostPaintMixins();

    const header = makeEl('header', { attrs: { 'data-dl-media-under': '1' } });
    const img = makeEl('img', { parentElement: header, className: 'invert' });
    header.parentElement = makeEl('body');
    ie._hasLiveLightZones = () => true;

    const styles = new Map();
    styles.set(img, { filter: 'invert(1)', backgroundColor: 'rgba(0,0,0,0)' });
    styles.set(header, { filter: 'none', backgroundColor: 'rgba(0,0,0,0)' });
    styles.set(header.parentElement, { filter: 'none', backgroundColor: 'rgb(24, 26, 27)' });
    globalThis.window = { getComputedStyle: (el) => styles.get(el) || { filter: 'none', backgroundColor: 'rgba(0,0,0,0)' } };

    try {
      assert.equal(ie._isOnDarkSurface(img), false);
      ie._maybeNeutralizeLightAuthorInvert(img);
      assert.equal(img.style.getPropertyValue('filter'), '');

      // Logo probes can run before overlay detection; restore invert once the header is known to sit on light media.
      header.removeAttribute('data-dl-media-under');
      styles.set(header, { filter: 'none', backgroundColor: 'rgba(0,0,0,0)' });
      ie._maybeNeutralizeLightAuthorInvert(img);
      assert.equal(img.style.getPropertyValue('filter'), 'none');
      header.setAttribute('data-dl-media-under', '1');
      ie._restoreAuthorInvertOnLightMedia();
      assert.equal(img.style.getPropertyValue('filter'), '');
    } finally {
      if (prevWin === undefined) delete globalThis.window;
      else globalThis.window = prevWin;
    }
  });

  it('does not neutralize invert() on a dark glyph that is already light after the author invert', () => {
    const ie = new InlineEngine(tr, null, { smartIcons: true });
    ie._ensureLogoMixin();
    assert.equal(ie._isLightMonochromeSvgText('<svg><path fill="#000000" d="M0 0h8v8H0z"/></svg>'), false);
    const black = fillPixels((x, y) => (x >= 4 && x <= 11 && y >= 4 && y <= 11 ? [0, 0, 0, 255] : [0, 0, 0, 0]));
    assert.equal(isLightMonochromeRasterData(black, true, true), false);
  });

  it('pins group-hover invert on a light dropdown chevron before header hover applies the filter', () => {
    const prevWin = globalThis.window;
    const ie = new InlineEngine(tr, null, { smartIcons: true });
    ie._ensureLogoMixin();
    ie._ensurePostPaintMixins();

    const header = makeEl('nav');
    const button = makeEl('button', { parentElement: header });
    const wrap = makeEl('span', { parentElement: button, className: 'lg:group-hover:invert text-black group-hover:text-white' });
    const path = makeEl('path', { parentElement: null });
    const svg = makeEl('svg', {
      parentElement: wrap,
      rect: { left: 0, top: 0, right: 20, bottom: 20, width: 20, height: 20 },
      querySelectorAll: (sel) => (String(sel).includes('path') ? [path] : []),
    });
    path.parentElement = svg;
    path.closest = () => null;
    wrap.children = [svg];
    header.parentElement = makeEl('body');
    header.querySelectorAll = (sel) => (String(sel) === 'svg' ? [svg] : []);

    const styles = new Map();
    styles.set(path, { fill: 'none', stroke: 'rgb(232, 230, 227)', strokeWidth: '1.6' });
    styles.set(svg, { filter: 'none', backgroundColor: 'rgba(0,0,0,0)' });
    styles.set(wrap, { filter: 'none', webkitFilter: 'none', backgroundColor: 'rgba(0,0,0,0)' });
    styles.set(button, { filter: 'none', backgroundColor: 'rgba(0,0,0,0)' });
    styles.set(header, { filter: 'none', backgroundColor: 'rgb(18, 19, 19)' });
    styles.set(header.parentElement, { filter: 'none', backgroundColor: 'rgb(18, 19, 19)' });
    globalThis.window = { getComputedStyle: (el) => styles.get(el) || { filter: 'none', fill: 'none', stroke: 'none', backgroundColor: 'rgba(0,0,0,0)' } };

    try {
      assert.equal(ie._classHasInvertUtility(wrap), true);
      assert.equal(ie._findAuthorInvertHost(svg), null);
      assert.equal(ie._findAuthorInvertClassHost(svg), wrap);
      ie._inspectUiSvgIcon(svg, new Map(), []);
      assert.equal(wrap.style.getPropertyValue('filter'), 'none');
      assert.equal(wrap.style.getPropertyPriority('filter'), 'important');

      // Hover then applies invert(); the pinned host must stay uninverted on the dark header.
      styles.set(wrap, { filter: 'invert(1)', webkitFilter: 'invert(1)', backgroundColor: 'rgba(0,0,0,0)' });
      ie._refreshHeaderGlyphContrast(header);
      assert.equal(wrap.style.getPropertyValue('filter'), 'none');
    } finally {
      if (prevWin === undefined) delete globalThis.window;
      else globalThis.window = prevWin;
    }
  });

  it('neutralizes hover invert() on a light header logo after the darkened header hover state', () => {
    const prevWin = globalThis.window;
    const ie = new InlineEngine(tr, null, { smartIcons: true });
    ie._ensureLogoMixin();
    ie._ensurePostPaintMixins();

    const header = makeEl('header');
    const img = makeEl('img', {
      parentElement: header,
      className: 'hover:invert',
      rect: { left: 16, top: 12, right: 112, bottom: 44, width: 96, height: 32 },
    });
    header.parentElement = makeEl('body');
    img.currentSrc = 'https://cdn.example/logo-white.svg';
    ie._setCachedLightMonoLogo(img.currentSrc, false, true, true);

    const styles = new Map();
    styles.set(img, { filter: 'none', webkitFilter: 'none', backgroundColor: 'rgba(0,0,0,0)' });
    styles.set(header, { filter: 'none', backgroundColor: 'rgb(24, 26, 27)' });
    styles.set(header.parentElement, { filter: 'none', backgroundColor: 'rgb(24, 26, 27)' });
    globalThis.window = { getComputedStyle: (el) => styles.get(el) || { filter: 'none', backgroundColor: 'rgba(0,0,0,0)' } };

    header.querySelectorAll = (sel) => (String(sel) === 'img' ? [img] : (String(sel) === 'svg' ? [] : []));

    try {
      ie._maybeNeutralizeLightAuthorInvert(img);
      assert.equal(img.style.getPropertyValue('filter'), 'none');
      styles.set(img, { filter: 'invert(1)', webkitFilter: 'invert(1)', backgroundColor: 'rgba(0,0,0,0)' });
      ie._refreshHeaderGlyphContrast(header);
      assert.equal(img.style.getPropertyValue('filter'), 'none');
      assert.equal(img.style.getPropertyPriority('filter'), 'important');
    } finally {
      if (prevWin === undefined) delete globalThis.window;
      else globalThis.window = prevWin;
    }
  });

  it('lifts a dark dropdown chevron stroke on a darkened header', () => {
    const prevWin = globalThis.window;
    const ie = new InlineEngine(tr, null, { smartIcons: true });
    ie._ensureLogoMixin();
    ie._ensurePostPaintMixins();

    const header = makeEl('nav');
    const path = makeEl('path');
    const svg = makeEl('svg', {
      parentElement: header,
      rect: { left: 0, top: 0, right: 20, bottom: 20, width: 20, height: 20 },
      querySelectorAll: (sel) => (String(sel).includes('path') ? [path] : []),
    });
    path.parentElement = svg;
    path.closest = () => null;
    header.parentElement = makeEl('body');

    const styles = new Map();
    styles.set(path, { fill: 'none', stroke: 'rgb(0, 0, 0)', strokeWidth: '1.6' });
    styles.set(svg, { filter: 'none', backgroundColor: 'rgba(0,0,0,0)' });
    styles.set(header, { filter: 'none', backgroundColor: 'rgb(18, 19, 19)' });
    styles.set(header.parentElement, { filter: 'none', backgroundColor: 'rgb(18, 19, 19)' });
    globalThis.window = { getComputedStyle: (el) => styles.get(el) || { filter: 'none', fill: 'none', stroke: 'none', strokeWidth: '0', backgroundColor: 'rgba(0,0,0,0)' } };

    try {
      ie._inspectUiSvgIcon(svg, new Map(), null);
      assert.equal(path.style.getPropertyValue('stroke'), tr.textCss);
      assert.equal(path.style.getPropertyPriority('stroke'), 'important');
    } finally {
      if (prevWin === undefined) delete globalThis.window;
      else globalThis.window = prevWin;
    }
  });

  it('keeps group-hover invert on a light chevron over an uninverted light hero photo', () => {
    const prevWin = globalThis.window;
    const ie = new InlineEngine(tr, null, { smartIcons: true });
    ie._ensureLogoMixin();
    ie._ensurePostPaintMixins();

    const header = makeEl('header', { attrs: { 'data-dl-media-under': '1' } });
    const wrap = makeEl('span', { parentElement: header, className: 'group-hover:invert' });
    const path = makeEl('path');
    const svg = makeEl('svg', {
      parentElement: wrap,
      rect: { left: 0, top: 0, right: 20, bottom: 20, width: 20, height: 20 },
      querySelectorAll: (sel) => (String(sel).includes('path') ? [path] : []),
    });
    path.parentElement = svg;
    path.closest = () => null;
    header.parentElement = makeEl('body');
    ie._hasLiveLightZones = () => true;

    const styles = new Map();
    styles.set(path, { fill: 'none', stroke: 'rgb(255, 255, 255)', strokeWidth: '1.6' });
    styles.set(svg, { filter: 'none', backgroundColor: 'rgba(0,0,0,0)' });
    styles.set(wrap, { filter: 'none', backgroundColor: 'rgba(0,0,0,0)' });
    styles.set(header, { filter: 'none', backgroundColor: 'rgba(0,0,0,0)' });
    styles.set(header.parentElement, { filter: 'none', backgroundColor: 'rgb(24, 26, 27)' });
    globalThis.window = { getComputedStyle: (el) => styles.get(el) || { filter: 'none', fill: 'none', stroke: 'none', backgroundColor: 'rgba(0,0,0,0)' } };

    try {
      ie._inspectUiSvgIcon(svg, new Map(), []);
      assert.equal(wrap.style.getPropertyValue('filter'), '');
    } finally {
      if (prevWin === undefined) delete globalThis.window;
      else globalThis.window = prevWin;
    }
  });
});
