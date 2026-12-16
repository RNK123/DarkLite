import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { ROLE } from '../../src/core/constants.js';
import { ThemeTransformer } from '../../src/core/color-math.js';
import { VarGraph } from '../../src/core/var-graph.js';
import { rewriteCssValue } from '../../src/core/css-value.js';
import { compileCssText, compileCssomSheet } from '../../src/core/sheet-engine.js';
import { resolveCssUrls } from '../../src/core/sheet-url.js';
import { sheetMethods } from '../../src/core/engine-sheets.js';
import { shadowMethods } from '../../src/core/engine-shadow.js';

describe('Phase 3 — Shadow DOM, adoptedStyleSheets, insertRule & modern CSS cascade', () => {
  const tr = new ThemeTransformer({ bgColor: '#181a1b', textColor: '#e8e6e3' });

  it('parses @property initial-value into VarGraph so color custom properties resolve', () => {
    const vg = new VarGraph();
    const css = `
      @property --card-bg { syntax: "<color>"; inherits: true; initial-value: #ffffff; }
      @property --card-fg { syntax: "<color>"; inherits: true; initial-value: #111111; }
      .box { background-color: var(--card-bg); color: var(--card-fg); }
    `;
    const res = compileCssText(css, 1, tr, vg, { smartIcons: true });
    const varCss = vg.emitCss(tr);
    assert.ok(res.css.includes('--_dl-b-card-bg'), `Expected shadow bg var ref: ${res.css}`);
    assert.ok(res.css.includes('--_dl-t-card-fg'), `Expected shadow text var ref: ${res.css}`);
    assert.ok(varCss.includes('--_dl-b-card-bg:#181a1b;'), `Expected @property bg initial-value mapped: ${varCss}`);
    assert.ok(varCss.includes('--_dl-t-card-fg:#d7d6d3;'), `Expected @property fg initial-value mapped: ${varCss}`);
  });

  it('parses @import layer() and supports() modifiers cleanly and orders @import sheets before parent deltaSheet', () => {
    const vg = new VarGraph();
    const css = `
      @import url("https://cdn.example.com/tokens.css") layer(base) supports(display: grid) screen;
      @import url("https://cdn.example.com/reset.css") layer;
      .card { background: #ffffff; }
    `;
    const res = compileCssText(css, 1, tr, vg, { smartIcons: true }, 'https://example.com/app.css');
    assert.equal(res.crossOriginImports.length, 2);
    assert.deepEqual(res.crossOriginImports[0].wrappers, ['@layer base', '@supports (display: grid)', '@media screen']);
    assert.deepEqual(res.crossOriginImports[1].wrappers, ['@layer']);

    // Verify _getOwnedDocSheets orders importSheets BEFORE parent deltaSheet!
    const impSheet = { tag: 'imp' };
    const deltaSheet = { tag: 'delta' };
    const fakeEngine = {
      filterSheet: null,
      baseSheet: { tag: 'base' },
      overlaySheet: null,
      varSheet: null,
      remoteVeilSheet: null,
      curtainSheet: null,
      curtainRemoved: true,
      orderedEntries: [{
        deltaSheet,
        css: '.a{color:#fff;}',
        cssBytes: 15,
        appendSheet: null,
        appendBytes: 0,
        importSheets: [{ css: '.imp{color:#eee;}', sheet: impSheet }],
      }],
    };
    const ordered = sheetMethods._getOwnedDocSheets.call(fakeEngine);
    assert.ok(ordered.indexOf(impSheet) < ordered.indexOf(deltaSheet),
      'Imported sheets must precede importing sheet deltaSheet in cascade order');
  });

  it('skips prelude-less implicit @scope while preserving explicit @scope (.card) to (.slot)', () => {
    const css = `
      @scope { div { background: #ffffff; } }
      @scope (.card) to (.slot) { p { color: #000000; } }
    `;
    const res = compileCssText(css, 1, tr, new VarGraph(), { smartIcons: true });
    assert.ok(!res.css.includes('div{background'), `Implicit prelude-less @scope must not leak globally: ${res.css}`);
    assert.ok(res.css.includes('@scope (.card) to (.slot){p{color:#e8e6e3;}}'),
      `Explicit @scope must still compile cleanly: ${res.css}`);
  });

  it('does not double-transform light-dark() nested inside color-mix(), and rewrites var()-bearing light-dark() dark branches (MDN regression)', () => {
    const rw = rewriteCssValue('color-mix(in srgb, light-dark(#ffffff, #1b1d1e) 80%, transparent)', ROLE.BG, tr);
    assert.equal(rw.changed, true);
    assert.ok(rw.value.includes('#1b1d1e'), `Expected dark branch #1b1d1e preserved untouched inside color-mix, got: ${rw.value}`);
    const rwText = rewriteCssValue('color-mix(in srgb, light-dark(#111111, #e8e6e3) 90%, transparent)', ROLE.TEXT, tr);
    assert.ok(rwText.value.includes('#e8e6e3'), `Expected light dark-mode text #e8e6e3 preserved inside color-mix, got: ${rwText.value}`);

    // MDN `light-dark(var(--side-color-light), var(--side-color-dark))` must rewrite dark-branch var() to its shadow var!
    const uses = [];
    const rwVar = rewriteCssValue('light-dark(var(--side-color-light), var(--side-color-dark))', ROLE.TEXT, tr, (n, r) => uses.push([n, r]));
    assert.equal(rwVar.value, 'var(--_dl-t-side-color-dark, var(--side-color-dark))');
    assert.deepEqual(uses, [['--side-color-dark', ROLE.TEXT]]);

    // Identical light/dark literal branches (e.g. light-dark(#000, #000)) must still transform
    const rwSame = rewriteCssValue('light-dark(#000000, #000000)', ROLE.TEXT, tr);
    assert.equal(rwSame.value, '#e8e6e3');

    // Tailwind/Stripe ring-slot multi-layer shadow must NOT inject a duplicate 1px outer rim
    const rwTw = rewriteCssValue('0 0 #0000, 0 0 #0000, 0 4px 12px rgba(0, 0, 0, 0.08)', ROLE.SHADOW, tr);
    assert.ok(!rwTw.value.includes('0 0 0 1px'), `Utility ring-slot shadow must skip synthetic rim: ${rwTw.value}`);
  });

  it('unifies a single VarGraph across multi-sheet ShadowRoots so Sheet 1 tokens resolve in Sheet 2 (MDN regression)', () => {
    const madeSheets = [];
    const sr = {
      nodeType: 11,
      host: { isConnected: true },
      styleSheets: [
        { disabled: false, ownerNode: { tagName: 'STYLE', textContent: ':host { --bg: #ffffff; --fg: #000000; }' } },
        { disabled: false, ownerNode: { tagName: 'STYLE', textContent: '.placement { background-color: var(--bg); color: var(--fg); }' } },
      ],
      adoptedStyleSheets: [],
      querySelectorAll: () => [],
      firstElementChild: null,
    };
    const fakeEngine = {
      ...shadowMethods,
      active: true,
      mode: 'dynamic',
      useAdopted: true,
      themeHash: 'c7|test',
      transformer: tr,
      varGraph: new VarGraph(),
      shadowMap: new WeakMap(),
      shadowRefs: new Set(),
      shadowDeltaCache: new Map(),
      _shadowAttachCache: new Map(),
      _shadowSheetKeyCache: new WeakMap(),
      _shadowCount: 0,
      metrics: { shadowRoots: 0, shadowSheetsReused: 0 },
      _ensureSharedShadowObserver: () => ({ observe: () => {} }),
      _buildShadowBaseCss: () => ':host{color-scheme:dark;}',
      _getShadowBaseSheet: () => ({ __dlOwned: true, css: ':host{color-scheme:dark;}' }),
      _makeSheet: (css) => { const s = { __dlOwned: true, css }; madeSheets.push(s); return s; },
      _setAdopted: (target, sheets) => { target.adoptedStyleSheets = sheets; return true; },
      _flushVarSheet: () => {},
      _scheduleUiIconScan: () => {},
    };

    // Mock CSSStyleSheet so SUPPORTS_ADOPTED behavior works even in Node
    fakeEngine._processShadowRoot(sr, false, true);
    assert.equal(madeSheets.length, 1, 'Multi-sheet ShadowRoot should emit one unified combined delta sheet');
    const combinedCss = madeSheets[0].css;
    assert.ok(combinedCss.includes('--_dl-b-bg:#181a1b;'), `Sheet 1 --bg must emit shadow var in unified VarGraph: ${combinedCss}`);
    assert.ok(combinedCss.includes('--_dl-t-fg:#e8e6e3;'), `Sheet 1 --fg must emit shadow var in unified VarGraph: ${combinedCss}`);
    assert.ok(combinedCss.includes('background-color:var(--_dl-b-bg, var(--bg));'), `Sheet 2 must reference --_dl-b-bg: ${combinedCss}`);
    assert.ok(combinedCss.includes('color:var(--_dl-t-fg, var(--fg));'), `Sheet 2 must reference --_dl-t-fg: ${combinedCss}`);
  });

  it('page-hook treats 1-arg insertRule(rule) on non-empty sheets as force-dirty (index 0) and hooks adoptedStyleSheets', async () => {
    const src = fs.readFileSync(new URL('../../src/extension/page-hook.js', import.meta.url), 'utf8');
    const events = [];
    class FakeSheet {
      constructor(rules = []) { this.cssRules = rules; }
      insertRule(rule, index = 0) { this.cssRules.splice(index, 0, { cssText: rule }); return index; }
      deleteRule(index) { this.cssRules.splice(index, 1); }
      replaceSync() {}
      replace() { return Promise.resolve(this); }
    }
    class FakeDoc {
      constructor() { this._adopted = []; }
      get adoptedStyleSheets() { return this._adopted; }
      set adoptedStyleSheets(v) { this._adopted = v; }
    }
    class FakeShadowRoot {
      constructor(host) { this.host = host; this._adopted = []; }
      get adoptedStyleSheets() { return this._adopted; }
      set adoptedStyleSheets(v) { this._adopted = v; }
    }
    const sandbox = {
      window: {
        dispatchEvent: (e) => events.push({ target: 'window', detail: e.detail }),
      },
      Element: { prototype: { attachShadow: () => ({}) } },
      CSSStyleSheet: FakeSheet,
      Document: FakeDoc,
      ShadowRoot: FakeShadowRoot,
      CustomEvent: class { constructor(type, init) { this.type = type; this.detail = init?.detail; } },
      queueMicrotask,
      setTimeout,
      WeakSet,
    };
    vm.runInNewContext(src, sandbox);

    // 1. 1-arg insertRule on non-empty sheet inserts at index 0 -> MUST emit cssom:force!
    const sheet = new FakeSheet([{ cssText: '.existing { color: red; }' }]);
    sheet.insertRule('.new-at-zero { background: white; }');
    await new Promise((r) => queueMicrotask(r));
    assert.ok(events.some((e) => e.detail === 'cssom:force'),
      `1-arg insertRule on non-empty sheet must fire cssom:force, got: ${JSON.stringify(events)}`);

    // 2. ShadowRoot.adoptedStyleSheets setter fires 'shadow-adopted' on host
    const hostEvents = [];
    const host = { isConnected: true, dispatchEvent: (e) => hostEvents.push(e.detail) };
    const sr = new FakeShadowRoot(host);
    sr.adoptedStyleSheets = [sheet];
    await new Promise((r) => queueMicrotask(r));
    assert.ok(hostEvents.includes('shadow-adopted'),
      `ShadowRoot adoptedStyleSheets assignment must dispatch shadow-adopted, got: ${JSON.stringify(hostEvents)}`);

    // 3. Document.adoptedStyleSheets setter fires 'adopted' on window
    events.length = 0;
    const doc = new FakeDoc();
    doc.adoptedStyleSheets = [sheet];
    await new Promise((r) => queueMicrotask(r));
    assert.ok(events.some((e) => e.detail === 'adopted'),
      `Document adoptedStyleSheets assignment must dispatch adopted, got: ${JSON.stringify(events)}`);
  });

  it('preserves later background-image url() across sheets after an earlier background-image:none (CSS-text & CSSOM)', () => {
    const freshTr = new ThemeTransformer({ bgColor: '#181a1b', textColor: '#e8e6e3' });
    const seen = { bg: false, bgImg: false, bgImgNone: false, bgUrl: false, shadow: false, textShadow: false, border: false, fill: false, stroke: false };

    // Sheet 1 (windowmngr.css): earlier gradient sets seen.bgImg, then `.page .tile { background: #f1f1f1 }` emits background-image:none
    const s1 = compileCssText(
      `body { background: linear-gradient(#eeeeee, #ffffff); }
       .page .tile { background: #f1f1f1; }`,
      1, freshTr, null, { smartIcons: true, seen }, 'http://192.168.1.1/assets/mhs/css/windowmngr.css'
    );
    assert.ok(s1.css.includes('background-image:none'), `Expected sheet 1 to emit background-image:none: ${s1.css}`);
    assert.equal(seen.bgImgNone, true, 'Expected seen.bgImgNone to be set after emitting background-image:none');

    // Sheet 2 (sprite.css): same-specificity rule with relative sprite URL must re-emit resolved background-image
    const s2 = compileCssText(
      `.tile.favorites { width: 152px; height: 152px; background: url("./sprite_0.png?v=1") -304px -202px no-repeat; }
       .tile.other { background-image: url("../img/icon.png"); }`,
      2, freshTr, null, { smartIcons: true, seen }, 'http://192.168.1.1/assets/sprites/sprite.css'
    );
    assert.ok(
      s2.css.includes('background-image:url("http://192.168.1.1/assets/sprites/sprite_0.png?v=1")'),
      `Expected resolved sprite background-image in sheet 2: ${s2.css}`
    );
    assert.ok(
      s2.css.includes('background-image:url("http://192.168.1.1/assets/img/icon.png")'),
      `Expected resolved ../img/icon.png in sheet 2: ${s2.css}`
    );
    assert.ok(!s2.css.includes('background:url('), `Must emit background-image longhand (not background shorthand) to preserve background-position: ${s2.css}`);

    // CSSOM path (compileSheet): mock browser-expanded shorthands
    const makeStyle = (entries) => {
      const map = new Map(entries);
      const keys = [...map.keys()];
      const st = {
        length: keys.length,
        getPropertyValue: (p) => map.get(p) ?? '',
        getPropertyPriority: () => '',
        cssText: '',
      };
      for (let i = 0; i < keys.length; i++) st[i] = keys[i];
      return st;
    };
    const seenCssom = { bg: false, bgImg: false, bgImgNone: false, bgUrl: false, shadow: false, textShadow: false, border: false, fill: false, stroke: false };
    const cssomS1 = compileCssomSheet({
      href: 'http://192.168.1.1/assets/mhs/css/windowmngr.css',
      cssRules: [
        { type: 1, selectorText: 'body', style: makeStyle([['background-image', 'linear-gradient(rgb(238, 238, 238), rgb(255, 255, 255))']]) },
        { type: 1, selectorText: '.page .tile', style: makeStyle([['background-color', 'rgb(241, 241, 241)'], ['background-image', 'initial']]) },
      ],
    }, 10, freshTr, null, { smartIcons: true, seen: seenCssom });
    assert.ok(cssomS1.css.includes('background-image:none'), `CSSOM sheet 1 must emit background-image:none: ${cssomS1.css}`);
    assert.equal(seenCssom.bgImgNone, true);

    const cssomS2 = compileCssomSheet({
      href: 'http://192.168.1.1/assets/sprites/sprite.css',
      cssRules: [
        { type: 1, selectorText: '.tile.favorites', style: makeStyle([['background-image', 'url("./sprite_0.png?v=1")'], ['background-color', 'initial']]) },
      ],
    }, 11, freshTr, null, { smartIcons: true, seen: seenCssom });
    assert.ok(
      cssomS2.css.includes('background-image:url("http://192.168.1.1/assets/sprites/sprite_0.png?v=1")'),
      `CSSOM sheet 2 must re-emit resolved background-image: ${cssomS2.css}`
    );
  });

  it('preserves same-sheet background-image url() and dark gradients after background-image:none, and skips when bgImgNone is false', () => {
    const freshTr = new ThemeTransformer({ bgColor: '#181a1b', textColor: '#e8e6e3' });
    const sameSheet = compileCssText(
      `.hero { background-image: linear-gradient(#fff, #eee); }
       .card { background: #fff; }
       .card.photo { background-image: url("photo.jpg"); }
       .card.dark-grad { background-image: linear-gradient(rgba(0,0,0,0.4), rgba(0,0,0,0.8)); }`,
      1, freshTr, null, { smartIcons: true }, 'https://example.com/css/app.css'
    );
    assert.ok(sameSheet.css.includes('background-image:url("https://example.com/css/photo.jpg")'), `Expected photo.jpg preserved: ${sameSheet.css}`);
    assert.ok(sameSheet.css.includes('linear-gradient(rgba(0,0,0,0.4), rgba(0,0,0,0.8))'), `Expected dark gradient preserved: ${sameSheet.css}`);

    // No prior background-image:none -> untouched url() is NOT needlessly emitted
    const noPriorNone = compileCssText(
      `.tile.favorites { background: url("./sprite_0.png") no-repeat; }`,
      2, freshTr, null, { smartIcons: true }, 'https://example.com/css/sprite.css'
    );
    assert.equal(noPriorNone.css, '', `Should not emit background-image when no prior background-image:none exists, got: ${noPriorNone.css}`);

    // resolveCssUrls preserves non-relative schemes
    const untouched = 'url("data:image/png;base64,AAA"), url("#grad"), url("https://cdn.example.com/a.png"), url("//cdn.example.com/b.png")';
    assert.equal(resolveCssUrls(untouched, 'https://example.com/css/app.css'), untouched);
  });
});
