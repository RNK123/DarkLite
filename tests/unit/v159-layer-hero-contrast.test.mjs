// General regressions: @layer transparent buttons + light photo overlays (no hostname rules)
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { DEFAULT_CONFIG } from '../../src/core/constants.js';
import { ThemeTransformer } from '../../src/core/color-math.js';
import { buildBaseCss, buildOverlayCss } from '../../src/core/sheet-base-css.js';
import { resolveEarliestLayerName } from '../../src/core/engine-sheets.js';
import { InlineEngine } from '../../src/core/inline-engine.js';
import { VarGraph } from '../../src/core/var-graph.js';

const tr = new ThemeTransformer(DEFAULT_CONFIG);

function makeEl(tag, opts = {}) {
  const attrs = new Map(Object.entries(opts.attrs || {}));
  const el = {
    nodeType: 1,
    tagName: tag.toUpperCase(),
    isConnected: true,
    parentElement: opts.parentElement || null,
    children: opts.children || [],
    childNodes: opts.childNodes || [],
    className: opts.className || '',
    id: opts.id || '',
    complete: opts.complete ?? true,
    naturalWidth: opts.naturalWidth ?? 0,
    naturalHeight: opts.naturalHeight ?? 0,
    readyState: opts.readyState ?? 4,
    videoWidth: opts.videoWidth ?? 0,
    videoHeight: opts.videoHeight ?? 0,
    textContent: opts.textContent || '',
    get childElementCount() { return this.children.length; },
    getAttribute: (k) => (attrs.has(k) ? attrs.get(k) : null),
    setAttribute: (k, v) => { attrs.set(k, String(v)); },
    hasAttribute: (k) => attrs.has(k),
    removeAttribute: (k) => { attrs.delete(k); },
    getBoundingClientRect: () => opts.rect || { left: 0, top: 0, right: 20, bottom: 20, width: 20, height: 20 },
    contains(o) { for (let c = o; c; c = c.parentElement) if (c === this) return true; return false; },
    closest(sel) {
      let cur = this;
      while (cur) {
        if (sel === '[data-dl-media-under="1"]' && cur.getAttribute('data-dl-media-under') === '1') return cur;
        cur = cur.parentElement;
      }
      return null;
    },
    querySelectorAll: () => [],
    matches: () => false,
    style: { getPropertyValue: () => '', getPropertyPriority: () => '', setProperty() {}, removeProperty() {} },
  };
  for (const c of el.children) c.parentElement = el;
  return el;
}

describe('v1.5.9 @layer transparent buttons and light-hero overlay contrast', () => {
  it('keeps DarkLite button defaults inside the earliest author layer so @layer base transparent resets win', () => {
    const raw = '@layer properties{*{--tw-translate-x:0}}@layer base{button,input{background-color:transparent;color:inherit}a{color:inherit}}@layer components;@layer utilities{.bg-black{background:#000}}';
    const layer = resolveEarliestLayerName({ rawCss: raw });
    assert.equal(layer, 'properties');

    const layered = buildBaseCss(tr, DEFAULT_CONFIG, '', '', false, false, layer, { usePaletteVars: true });
    assert.ok(layered.includes('@layer properties{'), 'base defaults must enter the earliest author layer');
    assert.ok(layered.includes(':where(input:not([type="range"])'), 'form/button surface defaults remain present');
    assert.ok(!/^:where\(input:not\(\[type="range"\]\)/m.test(layered.split('@layer properties{')[0] || ''),
      'button surface defaults must not remain unlayered on @layer pages');

    const unlayered = buildBaseCss(tr, DEFAULT_CONFIG, '', '', false, false, '');
    assert.ok(unlayered.includes(':where(input:not([type="range"]):not([type="file"]):not([type="image"]):not([type="checkbox"]):not([type="radio"]):not([type="color"]),textarea,select,button){background-color:'));
    assert.ok(!unlayered.includes('@layer '), 'unstyled native pages keep unlayered dark button defaults');
  });

  it('restores dark ink on transparent header links and keeps dark CTAs unflipped over a light photo', () => {
    const prevWin = globalThis.window;
    const ie = new InlineEngine(tr, new VarGraph(), {
      smartIcons: true,
      withoutOwnSheets: (fn) => fn(),
    });
    ie._ensurePostPaintMixins();

    const body = makeEl('body', { rect: { left: 0, top: 0, right: 1280, bottom: 800, width: 1280, height: 800 } });
    const nav = makeEl('nav', {
      parentElement: body,
      rect: { left: 0, top: 0, right: 1280, bottom: 72, width: 1280, height: 72 },
    });
    const link = makeEl('a', {
      parentElement: nav,
      textContent: 'Why Ledger',
      rect: { left: 24, top: 22, right: 120, bottom: 48, width: 96, height: 26 },
      childNodes: [{ nodeType: 3, nodeValue: 'Why Ledger' }],
    });
    const cta = makeEl('a', {
      parentElement: nav,
      textContent: 'Shop',
      rect: { left: 1100, top: 18, right: 1170, bottom: 54, width: 70, height: 36 },
      childNodes: [{ nodeType: 3, nodeValue: 'Shop' }],
      attrs: { 'data-dl-inv-ctrl': '1' },
    });
    const hero = makeEl('img', {
      parentElement: body,
      complete: true,
      naturalWidth: 1280,
      naturalHeight: 640,
      rect: { left: 0, top: 0, right: 1280, bottom: 640, width: 1280, height: 640 },
    });
    nav.children = [link, cta];
    body.children = [nav, hero];
    body.querySelectorAll = (sel) => {
      if (sel.includes('img')) return [hero];
      if (sel.includes('header') || sel.includes('nav')) return [nav];
      if (sel.includes('div,section')) return [];
      return [];
    };
    nav.querySelectorAll = (sel) => {
      if (sel === '*' ) return [link, cta];
      return [link, cta];
    };

    const styles = new Map();
    styles.set(nav, { backgroundColor: 'rgba(0, 0, 0, 0)', position: 'sticky', zIndex: '20', color: 'rgb(232, 230, 227)' });
    styles.set(link, { backgroundColor: 'rgba(0, 0, 0, 0)', color: 'rgb(232, 230, 227)', visibility: 'visible', opacity: '1' });
    styles.set(cta, { backgroundColor: 'rgb(214, 215, 215)', color: 'rgb(18, 19, 19)', visibility: 'visible', opacity: '1' });
    styles.set(hero, { position: 'absolute', backgroundColor: 'rgba(0, 0, 0, 0)' });
    styles.set(body, { backgroundColor: 'rgb(24, 26, 27)' });

    globalThis.window = {
      innerWidth: 1280,
      innerHeight: 800,
      getComputedStyle: (el) => styles.get(el) || { backgroundColor: 'rgba(0, 0, 0, 0)', color: 'rgb(232, 230, 227)', visibility: 'visible', opacity: '1' },
    };

    try {
      ie._sampleMediaLuminance = () => 0.78;
      ie._findOverlaidLightText = (backdropEl, bRect, container) => {
        if (container === nav) {
          return { textEls: [link], textRects: [link.getBoundingClientRect()] };
        }
        return null;
      };
      ie.invCtrlEls.add(new WeakRef(cta));
      ie.scanBrightBackdrops(body);

      assert.equal(nav.getAttribute('data-dl-media-under'), '1',
        'transparent nav over a light photo must be marked as sitting on media');
      assert.equal(link.getAttribute('data-dl-on-light'), '1',
        'header links over a light uninverted photo must keep dark contrast');
      assert.equal(cta.getAttribute('data-dl-inv-ctrl'), null,
        'dark CTA over a light photo must not stay flipped to a light grey pill');
      assert.equal(ie._ctrlSitsOnLightMedia(cta), true);

      const overlay = buildOverlayCss(tr, true);
      assert.match(overlay, /\[data-dl-on-light="1"\]\{color:/);
    } finally {
      if (prevWin === undefined) delete globalThis.window;
      else globalThis.window = prevWin;
    }
  });
});
