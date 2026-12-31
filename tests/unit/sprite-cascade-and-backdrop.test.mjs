import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { DarkLiteEngine } from '../../src/core/engine.js';
import { inlineBackdropMethods } from '../../src/core/inline-backdrops.js';

function makeFakeRule(selectorText, props) {
  const keys = Object.keys(props);
  return {
    type: 1,
    selectorText,
    style: {
      length: keys.length,
      ...Object.fromEntries(keys.map((k, i) => [i, k])),
      getPropertyValue(p) { return props[p] || ''; },
      getPropertyPriority() { return ''; },
    },
  };
}

function makeFakeSheet(href, rules) {
  return {
    href,
    media: { mediaText: '' },
    ownerNode: { tagName: 'LINK', __dlOwned: false },
    cssRules: rules,
  };
}

function makeFakeEnv(initialSheets) {
  const adopted = [];
  const storage = new Map();
  const doc = {
    readyState: 'complete',
    documentElement: { tagName: 'HTML', attributes: [], style: {}, setAttribute() {}, removeAttribute() {}, getAttribute() { return null; } },
    head: { appendChild() {}, querySelectorAll() { return []; } },
    body: { tagName: 'BODY', nodeType: 1, isConnected: true, querySelectorAll() { return []; } },
    styleSheets: initialSheets,
    get adoptedStyleSheets() { return adopted; },
    set adoptedStyleSheets(v) { adopted.length = 0; adopted.push(...v); },
    querySelectorAll() { return []; },
    createElement() { return { setAttribute() {}, style: {}, textContent: '', remove() {} }; },
  };
  class FakeCSSStyleSheet {
    constructor() { this.cssText = ''; this.cssRules = []; }
    replaceSync(text) { this.cssText = text; }
  }
  const win = {
    document: doc,
    location: { href: 'http://192.168.1.1/', hostname: '192.168.1.1' },
    CSSStyleSheet: FakeCSSStyleSheet,
    sessionStorage: {
      getItem(k) { return storage.has(k) ? storage.get(k) : null; },
      setItem(k, v) { storage.set(k, String(v)); },
      removeItem(k) { storage.delete(k); },
    },
    getComputedStyle() { return null; },
  };
  return { doc, win, adopted };
}

describe('Sprite cascade seen-mask invalidation & sprite backdrop sampling', () => {
  it('recompiles a later sprite stylesheet when an earlier stylesheet loads late and emits background-image:none', async () => {
    const spriteSheet = makeFakeSheet('http://192.168.1.1/assets/sprites/sprite.css', [
      makeFakeRule('.tile.favorites', {
        'background-image': 'url("http://192.168.1.1/assets/sprites/sprite_0.png")',
        'background-color': 'rgba(0, 0, 0, 0)',
        'background-position': '-304px -202px',
        'background-repeat': 'no-repeat',
      }),
    ]);
    const wmSheet = makeFakeSheet('http://192.168.1.1/assets/mhs/css/windowmngr.css', [
      makeFakeRule('body', {
        'background-image': 'linear-gradient(rgb(238, 238, 238), rgb(255, 255, 255))',
      }),
      makeFakeRule('.sah_ui_page .tile', {
        'background-color': 'rgb(241, 241, 241)',
        'background-image': 'none',
      }),
    ]);

    // Step 1: sprite.css finishes loading BEFORE windowmngr.css
    const { doc, win } = makeFakeEnv([spriteSheet]);
    const engine = new DarkLiteEngine({ doc, win });
    engine.themeHash = 'test-hash';
    const { ThemeTransformer } = await import('../../src/core/color-math.js');
    const { VarGraph } = await import('../../src/core/var-graph.js');
    engine.transformer = new ThemeTransformer({ brightness: 100, contrast: 100, sepia: 0, grayscale: 0, smartIcons: true });
    engine.varGraph = new VarGraph();
    engine.active = true;
    engine.mode = 'dynamic';

    engine._syncAllDocumentSheets();
    const spriteEntry = engine.sheetEntries.get(spriteSheet);
    assert.ok(spriteEntry, 'spriteSheet entry created');
    assert.ok(
      !(spriteEntry.css || '').includes('sprite_0.png'),
      'before windowmngr.css loads, sprite.css has no reason to re-emit background-image:url(...)'
    );

    // Step 2: windowmngr.css finishes loading at an EARLIER DOM index than sprite.css
    doc.styleSheets = [wmSheet, spriteSheet];
    engine._syncAllDocumentSheets();

    const wmEntry = engine.sheetEntries.get(wmSheet);
    assert.ok(wmEntry && wmEntry.emittedBgImgNone, 'windowmngr.css emitted background-image:none');
    assert.ok(
      (spriteEntry.css || '').includes('sprite_0.png'),
      'sprite.css MUST recompile when earlier sheet introduces bgImgNone so sprite url() overrides background-image:none'
    );
  });

  it('rejects sessionStorage local delta cached with priorSeenMask=0 when bgImgNone is now active', () => {
    const { doc, win } = makeFakeEnv([]);
    const engine = new DarkLiteEngine({ doc, win });
    engine.active = true;
    engine._writeSessionLocalDelta(
      'http://192.168.1.1/assets/sprites/sprite.css',
      'h1',
      191,
      '',
      0,
      '.tile.favorites{background-color:transparent;}',
      null,
      '',
      128,
      { totalRules: 191, rewrittenRules: 1, skippedRules: 190 }
    );

    // Valid when priorSeenMask is still 0
    assert.ok(
      engine._readSessionLocalDelta('http://192.168.1.1/assets/sprites/sprite.css', 'h1', 191, '', 0),
      'cache hit when priorSeenMask matches'
    );
    // Rejected when an earlier sheet has now set bgImgNone (bit 8 = 256)
    assert.equal(
      engine._readSessionLocalDelta('http://192.168.1.1/assets/sprites/sprite.css', 'h1', 191, '', 256),
      null,
      'cache miss when priorSeenMask gained bgImgNone'
    );
  });

  it('_buildOverlapRegion computes pixel sprite offsets for background-size:auto with negative pixel background-position', () => {
    const bRect = { left: 100, top: 200, right: 252, bottom: 352, width: 152, height: 152 };
    const textRects = [{ left: 110, top: 318, right: 230, bottom: 338, width: 120, height: 20 }];

    const spriteRegion = inlineBackdropMethods._buildOverlapRegion(bRect, textRects, {
      backgroundSize: 'auto',
      backgroundPosition: '-304px -202px',
    });
    assert.deepEqual(spriteRegion, { px: true, rx: 314, ry: 320, rw: 120, rh: 20 });

    const coverRegion = inlineBackdropMethods._buildOverlapRegion(bRect, textRects, {
      backgroundSize: 'cover',
      backgroundPosition: '-304px -202px',
    });
    assert.equal(coverRegion.px, undefined);
    assert.ok(coverRegion.rx >= 0 && coverRegion.rx <= 1);
    assert.ok(coverRegion.ry >= 0.7 && coverRegion.ry <= 0.85);
  });
});
