import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { ThemeTransformer } from '../../src/core/color-math.js';
import { VarGraph } from '../../src/core/var-graph.js';
import { InlineEngine } from '../../src/core/inline-engine.js';
import { curtainMethods } from '../../src/core/engine-curtain.js';
import { buildBaseCss } from '../../src/core/sheet-base-css.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

function makeMockEl(tag, opts = {}) {
  const attrs = new Map(Object.entries(opts.attrs || {}));
  const el = {
    nodeType: 1,
    tagName: tag.toUpperCase(),
    id: opts.id || '',
    className: opts.className || '',
    isConnected: true,
    parentElement: opts.parentElement || null,
    textContent: opts.textContent || '',
    _cs: opts.cs || {},
    _rect: opts.rect || { width: 220, height: 48 },
    style: {
      getPropertyValue: () => '',
      getPropertyPriority: () => '',
      setProperty: () => {},
      removeProperty: () => {},
    },
    getAttribute(k) { return attrs.has(k) ? attrs.get(k) : null; },
    setAttribute(k, v) { attrs.set(k, String(v)); },
    removeAttribute(k) { attrs.delete(k); },
    getBoundingClientRect() { return this._rect; },
    closest() { return null; },
    matches() { return opts.matches !== false; },
    querySelector() { return null; },
    querySelectorAll() { return opts.children || []; },
  };
  return el;
}

describe('Gmail Account Switcher & dark-surface inverted controls guard', () => {
  it('never marks dark buttons inside a dark container (e.g. ogs.google.com) as data-dl-inv-ctrl="1", while still flipping black-on-white pills', () => {
    const prevWin = globalThis.window;
    try {
      const darkPopover = makeMockEl('div', {
        cs: { backgroundColor: 'rgb(40, 42, 44)', color: 'rgb(227, 227, 227)' },
      });
      const gmailBtn = makeMockEl('button', {
        parentElement: darkPopover,
        textContent: 'Ajouter un compte',
        rect: { width: 320, height: 52 },
        cs: { backgroundColor: 'rgb(27, 27, 27)', color: 'rgb(227, 227, 227)', backgroundImage: 'none', visibility: 'visible', opacity: '1' },
      });

      const lightPage = makeMockEl('div', {
        cs: { backgroundColor: 'rgb(255, 255, 255)', color: 'rgb(17, 17, 17)' },
      });
      const lightSelectedPill = makeMockEl('button', {
        parentElement: lightPage,
        textContent: 'Selected Option',
        rect: { width: 160, height: 38 },
        cs: { backgroundColor: 'rgb(17, 17, 17)', color: 'rgb(255, 255, 255)', backgroundImage: 'none', visibility: 'visible', opacity: '1' },
      });

      const body = makeMockEl('body', {
        matches: false,
        children: [gmailBtn, lightSelectedPill],
        cs: { backgroundColor: 'rgb(255, 255, 255)', colorScheme: 'light' },
      });

      globalThis.window = {
        innerWidth: 1280,
        getComputedStyle: (el) => el._cs || {},
        matchMedia: () => ({ matches: false }),
      };

      const transformer = new ThemeTransformer({ bgColor: '#181a1b', textColor: '#e8e6e3' });
      const engine = new InlineEngine(transformer, new VarGraph(), {
        withoutOwnSheets: (fn) => fn(),
        onNeedOverlay: () => {},
      });

      engine.scanInvertedControls(body);

      assert.equal(gmailBtn.getAttribute('data-dl-inv-ctrl'), null,
        'Dark button on dark surface (#282a2c) must NOT be flipped to bright #d6d8da pill');
      assert.equal(lightSelectedPill.getAttribute('data-dl-inv-ctrl'), '1',
        'Black selected pill on light surface (#ffffff) must still be flipped to data-dl-inv-ctrl="1"');
    } finally {
      if (prevWin === undefined) delete globalThis.window;
      else globalThis.window = prevWin;
    }
  });
});

describe('Anti-flash curtain timeout & separate early-curtain registration', () => {
  it('resolves probing state BEFORE removing early curtain when curtain timer expires', () => {
    const events = [];
    const origSetTimeout = globalThis.setTimeout;
    const origClearTimeout = globalThis.clearTimeout;
    let scheduledFn = null;
    globalThis.setTimeout = (fn) => { scheduledFn = fn; return 42; };
    globalThis.clearTimeout = () => {};
    try {
      const fakeEngine = {
        status: 'probing',
        curtainRemoved: false,
        curtainTimer: 0,
        metrics: { curtainTimedOut: false },
        _tryResolveProbe(force) { events.push(['resolve', force]); },
        removeEarlyCurtain() { events.push(['remove']); },
      };
      curtainMethods._armCurtainTimer.call(fakeEngine);
      assert.equal(typeof scheduledFn, 'function');
      scheduledFn();
      assert.equal(fakeEngine.metrics.curtainTimedOut, true);
      assert.deepEqual(events, [['resolve', true], ['remove']],
        'Curtain timeout must resolve probe synchronously before dropping the curtain');
    } finally {
      globalThis.setTimeout = origSetTimeout;
      globalThis.clearTimeout = origClearTimeout;
    }
  });

  it('registers early-curtain.js as its own dedicated content script separate from content.js', () => {
    const bgSrc = fs.readFileSync(path.join(ROOT, 'src', 'extension', 'background.js'), 'utf8');
    assert.ok(bgSrc.includes("SCRIPT_ID_EARLY = 'dl-early-curtain'"), 'background.js must define SCRIPT_ID_EARLY');
    assert.ok(bgSrc.includes("js: ['early-curtain.js']"), 'early-curtain.js must be registered in its own entry');
    assert.ok(bgSrc.includes("js: ['content.js']"), 'content.js must be registered separately from early-curtain.js');
  });
});

describe('Transparent subframe & ARIA dialog wrapper preservation', () => {
  it('omits opaque :root/html/body background in subframes and never paints opaque bg on ARIA [role="dialog"] wrappers', () => {
    const tr = new ThemeTransformer({ bgColor: '#181a1b', textColor: '#e8e6e3' });
    const topCss = buildBaseCss(tr, { imageDim: 100, smartIcons: true }, '', '', false, false);
    const subCss = buildBaseCss(tr, { imageDim: 100, smartIcons: true }, '', '', false, true);

    assert.ok(topCss.includes(`:root{color-scheme:dark!important;background-color:${tr.bgCss};`),
      'Top-level document must still set dark :root background');
    assert.ok(!subCss.includes(`:root{color-scheme:dark!important;background-color:`),
      'Subframe :root must NOT paint an opaque background over transparent popover iframes');
    assert.ok(!subCss.includes(`:where(html,body){color-scheme:dark;background-color:`),
      'Subframe html,body must NOT paint an opaque background over transparent popover iframes');
    assert.ok(subCss.includes(':where(dialog,[popover]){background-color:'),
      'Native <dialog>/[popover] should still receive elevated dark background');
    assert.ok(!subCss.includes('[role="dialog"]){background-color:'),
      'ARIA [role="dialog"]/[role="menu"] wrappers must NOT receive an opaque background-color');
  });
});
