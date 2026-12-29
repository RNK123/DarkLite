// Regression tests for _scanOverlaysOverLightMedia opaque-surface occlusion & stale-attr cleanup
// (covers Enfold/WordPress .header_bg sibling backdrop & opaque <header><nav> false data-dl-on-light).
import test from 'node:test';
import assert from 'node:assert/strict';

import { DEFAULT_CONFIG } from '../../src/core/constants.js';
import { ThemeTransformer } from '../../src/core/color-math.js';
import { InlineEngine } from '../../src/core/inline-engine.js';

function makeEl(tag, opts = {}) {
  const attrs = new Map(Object.entries(opts.attrs || {}));
  const rect = opts.rect || { left: 0, top: 0, width: 1200, height: 90, right: 1200, bottom: 90 };
  const el = {
    nodeType: 1,
    tagName: tag.toUpperCase(),
    parentElement: null,
    children: [],
    isConnected: true,
    ownerDocument: null,
    complete: true,
    _style: { backgroundColor: 'rgba(0, 0, 0, 0)', backgroundImage: 'none', opacity: '1', color: 'rgb(232, 230, 227)', ...opts.style },
    get childElementCount() { return this.children.length; },
    getAttribute(n) { return attrs.has(n) ? attrs.get(n) : null; },
    setAttribute(n, v) { attrs.set(n, String(v)); },
    removeAttribute(n) { attrs.delete(n); },
    contains(o) { return o === this || this.children.some((c) => c === o || (c.contains && c.contains(o))); },
    closest(sel) {
      for (let cur = this; cur; cur = cur.parentElement) {
        if (sel === '[data-dl-media-under="1"]' && cur.getAttribute('data-dl-media-under') === '1') return cur;
        if (sel === cur.tagName.toLowerCase()) return cur;
      }
      return null;
    },
    getBoundingClientRect() { return rect; },
    querySelectorAll(sel) {
      const out = [];
      const walk = (node) => {
        for (const ch of node.children) {
          if (matches(ch, sel)) out.push(ch);
          walk(ch);
        }
      };
      walk(this);
      return out;
    },
  };
  return el;
}

function matches(el, sel) {
  return sel.split(',').some((part) => {
    const s = part.trim();
    if (s === '[data-dl-on-light="1"]') return el.getAttribute('data-dl-on-light') === '1';
    if (s.startsWith('[')) return false;
    return el.tagName.toLowerCase() === s.toLowerCase();
  });
}

function attach(parent, child, doc) {
  child.parentElement = parent;
  child.ownerDocument = doc;
  parent.children.push(child);
}

function buildFixture({ headerBgColor = 'rgba(0, 0, 0, 0)', siblingBg = null, elementsFromPoint = null } = {}) {
  const doc = {
    documentElement: makeEl('html'),
    body: null,
    elementsFromPoint: elementsFromPoint || undefined,
  };
  const body = makeEl('body', { rect: { left: 0, top: 0, width: 1280, height: 800, right: 1280, bottom: 800 } });
  body.ownerDocument = doc;
  doc.body = body;

  const header = makeEl('header', {
    style: { backgroundColor: headerBgColor, opacity: '1' },
    rect: { left: 0, top: 0, width: 1280, height: 90, right: 1280, bottom: 90 },
  });
  const nav = makeEl('nav', {
    style: { backgroundColor: 'rgba(0, 0, 0, 0)', opacity: '1' },
    rect: { left: 200, top: 0, width: 900, height: 90, right: 1100, bottom: 90 },
  });
  const link = makeEl('a', {
    style: { backgroundColor: 'rgba(0, 0, 0, 0)', color: 'rgb(232, 230, 227)' },
    rect: { left: 260, top: 0, width: 100, height: 90, right: 360, bottom: 90 },
  });
  const hero = makeEl('img', {
    rect: { left: 0, top: 0, width: 1280, height: 500, right: 1280, bottom: 500 },
  });

  attach(nav, link, doc);
  attach(header, nav, doc);
  if (siblingBg) attach(header, siblingBg, doc);
  attach(body, header, doc);
  attach(body, hero, doc);

  return { doc, body, header, nav, link, hero };
}

function withFakeWindow(fn) {
  const prevWin = globalThis.window;
  const prevDoc = globalThis.document;
  globalThis.window = {
    innerWidth: 1280,
    innerHeight: 800,
    getComputedStyle: (el) => el._style || { backgroundColor: 'rgba(0, 0, 0, 0)', backgroundImage: 'none', opacity: '1' },
  };
  try {
    return fn();
  } finally {
    globalThis.window = prevWin;
    globalThis.document = prevDoc;
  }
}

test('transparent <nav> inside opaque dark <header> over bright hero does not get data-dl-on-light', () => {
  withFakeWindow(() => {
    const { body, nav, link } = buildFixture({ headerBgColor: 'rgb(6, 7, 10)' });
    const ie = new InlineEngine(new ThemeTransformer(DEFAULT_CONFIG));
    ie._sampleMediaLuminance = () => 0.8;
    ie.scanBrightBackdrops(body);
    assert.equal(nav.getAttribute('data-dl-media-under'), null);
    assert.equal(link.getAttribute('data-dl-on-light'), null);
  });
});

test('transparent <nav> over opaque sibling .header_bg (Enfold / evwsports.com) does not get data-dl-on-light', () => {
  withFakeWindow(() => {
    const headerBg = makeEl('div', {
      style: { backgroundColor: 'rgb(6, 7, 10)', opacity: '1' },
      rect: { left: 0, top: 0, width: 1280, height: 90, right: 1280, bottom: 90 },
    });
    let refs = null;
    refs = buildFixture({
      siblingBg: headerBg,
      elementsFromPoint: () => [refs.link, refs.nav, headerBg, refs.header, refs.hero, refs.body],
    });
    const ie = new InlineEngine(new ThemeTransformer(DEFAULT_CONFIG));
    ie._sampleMediaLuminance = () => 0.8;
    ie.scanBrightBackdrops(refs.body);
    assert.equal(refs.nav.getAttribute('data-dl-media-under'), null);
    assert.equal(refs.link.getAttribute('data-dl-on-light'), null);
  });
});

test('sticky <nav> clears stale data-dl-media-under and data-dl-on-light when .header_bg becomes opaque on scroll', () => {
  withFakeWindow(() => {
    const headerBg = makeEl('div', {
      style: { backgroundColor: 'rgba(0, 0, 0, 0)', opacity: '0' },
      rect: { left: 0, top: 0, width: 1280, height: 90, right: 1280, bottom: 90 },
    });
    let refs = null;
    refs = buildFixture({
      siblingBg: headerBg,
      elementsFromPoint: () => [refs.link, refs.nav, headerBg, refs.header, refs.hero, refs.body],
    });
    const ie = new InlineEngine(new ThemeTransformer(DEFAULT_CONFIG));
    ie._sampleMediaLuminance = () => 0.8;

    // Top of page: .header_bg is opacity 0 -> bright hero is genuinely visible behind <nav>
    ie.scanBrightBackdrops(refs.body);
    assert.equal(refs.nav.getAttribute('data-dl-media-under'), '1');
    assert.equal(refs.link.getAttribute('data-dl-on-light'), '1');

    // After scroll: .header_bg fades in to opaque dark -> stale markers must be cleared
    headerBg._style.opacity = '1';
    headerBg._style.backgroundColor = 'rgb(6, 7, 10)';
    ie.scanBrightBackdrops(refs.body);
    assert.equal(refs.nav.getAttribute('data-dl-media-under'), null);
    assert.equal(refs.link.getAttribute('data-dl-on-light'), null);
  });
});

test('_hasOpaqueAncestorSurface stops before stopEl own backgroundColor', () => {
  withFakeWindow(() => {
    const container = makeEl('div', { style: { backgroundColor: 'rgb(255, 255, 255)', opacity: '1' } });
    const child = makeEl('span', { style: { backgroundColor: 'rgba(0, 0, 0, 0)' } });
    child.parentElement = container;
    container.children.push(child);
    const ie = new InlineEngine(new ThemeTransformer(DEFAULT_CONFIG));
    assert.equal(ie._hasOpaqueAncestorSurface(child, container), false);
  });
});
