import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ROLE } from '../../src/core/constants.js';
import { ThemeTransformer } from '../../src/core/color-math.js';
import { VarGraph } from '../../src/core/var-graph.js';
import { compileCssText } from '../../src/core/sheet-engine.js';
import { scanCssText } from '../../src/core/css-text-parser.js';
import { InlineEngine } from '../../src/core/inline-engine.js';

describe('Performance fast-path parity (zero compromise)', () => {
  it('flat streaming compiler + flatTemplate re-theme match full scanCssText output exactly', () => {
    const rules = [':root { --bg: #ffffff; --fg: #1f2937; --sp: 8px; }'];
    for (let i = 0; i < 120; i++) {
      if (i % 4 === 0) {
        rules.push(`.c-${i} { background-color: var(--bg); color: var(--fg); border: 1px solid #e5e7eb; }`);
      } else if (i % 4 === 1) {
        rules.push(`.c-${i} { background: linear-gradient(90deg, #ffffff, #f3f4f6); color: #0969da; box-shadow: 0 1px 3px rgba(0,0,0,0.08); }`);
      } else if (i % 4 === 2) {
        rules.push(`.c-${i} { background: #fafafa; border-bottom: 1px solid rgba(0,0,0,0.12); }`);
      } else {
        rules.push(`.c-${i} { display: flex; padding: 8px; gap: 4px; margin: 2px; }`);
      }
    }
    const css = rules.join('\n');
    assert.ok(css.length >= 2048, 'Test stylesheet must trigger flat streaming path');

    const tr1 = new ThemeTransformer({ bgColor: '#181a1b', textColor: '#e8e6e3' });
    const vgFlat = new VarGraph();
    const resFlat = compileCssText(css, 1, tr1, vgFlat, { smartIcons: true });
    assert.ok(resFlat.scanned && resFlat.scanned.flat === true, 'Should produce flatTemplate');

    const vgAst = new VarGraph();
    const resAst = compileCssText(css, 1, tr1, vgAst, { smartIcons: true }, '', scanCssText(css));
    assert.equal(resFlat.css, resAst.css, 'Cold flat streaming output must match full AST output byte-for-byte');
    assert.equal(vgFlat.emitCss(tr1), vgAst.emitCss(tr1), 'Cold VarGraph emission must match byte-for-byte');

    // Live theme slider re-theme via flatTemplate
    const tr2 = new ThemeTransformer({ bgColor: '#181a1b', textColor: '#e8e6e3', brightness: 108, contrast: 106, sepia: 10 });
    const vgFlat2 = new VarGraph();
    const resFlat2 = compileCssText('', 1, tr2, vgFlat2, { smartIcons: true }, '', resFlat.scanned);
    const vgAst2 = new VarGraph();
    const resAst2 = compileCssText('', 1, tr2, vgAst2, { smartIcons: true }, '', resAst.scanned);
    assert.equal(resFlat2.css, resAst2.css, 'flatTemplate re-theme CSS must match full AST re-theme byte-for-byte');
    assert.equal(vgFlat2.emitCss(tr2), vgAst2.emitCss(tr2), 'flatTemplate re-theme VarGraph must match byte-for-byte');
  });

  it('narrows static border/background shorthands to minimal color longhands without clobbering var()/resets', () => {
    const tr = new ThemeTransformer({ bgColor: '#181a1b', textColor: '#e8e6e3' });
    const vg = new VarGraph();
    const css = `
      .card { background: #ffffff; border: 1px solid #e5e7eb; border-bottom: 2px dashed rgba(0,0,0,0.15); outline: 1px solid #111111; }
      .grad { background: linear-gradient(90deg, #ffffff, #f3f4f6); }
      .var-border { border: 1px solid var(--bd); }
      .var-shorthand { border: var(--full-bd); }
      .reset-border { border: none; background: transparent; }
    `;
    const res = compileCssText(css, 1, tr, vg, { smartIcons: true });
    assert.match(res.css, /\.card\{background-color:#[0-9a-f]{6};border-color:#[0-9a-f]{6};border-bottom-color:rgba\([^)]+\);outline-color:#[0-9a-f]{6};\}/);
    assert.match(res.css, /\.grad\{background-image:linear-gradient\(90deg, #[0-9a-f]{6}, #[0-9a-f]{6}\);\}/);
    assert.match(res.css, /\.var-border\{border-color:var\(--_dl-r-bd, var\(--bd\)\);\}/);
    assert.match(res.css, /\.var-shorthand\{border:var\(--_dl-r-full-bd, var\(--full-bd\)\);\}/);
    assert.ok(!res.css.includes('border:none'), 'border:none is not a color reset and must be skipped');
  });

  it('preserves border shorthand transparent/currentcolor resets and background shorthand cross-layer resets in cascade', () => {
    const tr = new ThemeTransformer({ bgColor: '#181a1b', textColor: '#e8e6e3' });
    // First rule has transparent border BEFORE any border was seen (populates dCache with \x02 sentinel)
    // Second rule sets opaque border, third/fourth rules override with shorthand & multi-value transparent borders
    const css = `
      .early { border-top: 8px solid transparent; }
      .tip { border: 1px solid #ffffff; }
      .tip-mat { border-top: 8px solid transparent; border-bottom: 8px solid transparent; }
      .tip-all { border: 0 solid transparent; }
      .tip-multi { border-color: transparent transparent; }
      .tip-same { border-top-color: #ffffff; border: 8px solid transparent; }
      .grad-btn { background: linear-gradient(90deg, #ffffff, #f3f4f6); }
      .grad-btn.flat { background: #fafafa; }
      .translucent-grad { background: linear-gradient(rgba(0,0,0,0.4), transparent); }
    `;
    const res = compileCssText(css, 1, tr, new VarGraph(), { smartIcons: true });
    assert.ok(!res.css.includes('.early{'), 'Transparent border before any seen border should be skipped');
    assert.ok(res.css.includes('.tip-mat{border-top-color:transparent;border-bottom-color:transparent;}'),
      `Shorthand transparent border sides must emit *-color:transparent resets, got: ${res.css}`);
    assert.ok(res.css.includes('.tip-all{border-color:transparent;}'),
      `border: 0 solid transparent must emit border-color:transparent, got: ${res.css}`);
    assert.ok(res.css.includes('.tip-multi{border-color:transparent transparent;}'),
      `Multi-token transparent border-color must be preserved, got: ${res.css}`);
    assert.ok(res.css.includes('.tip-same{border-color:transparent;}') && !res.css.includes('.tip-same{border-color:transparent;border-top-color:'),
      `Later border shorthand in same rule must not be overridden by earlier deferred border-top-color, got: ${res.css}`);
    assert.match(res.css, /\.grad-btn\.flat\{background-color:#[0-9a-f]{6};background-image:none;\}/,
      `Narrowed background:<color> after gradient must reset background-image:none, got: ${res.css}`);
    assert.match(res.css, /\.translucent-grad\{background-image:linear-gradient\([^;]+\);background-color:transparent;\}/,
      `Narrowed translucent background gradient after background must reset background-color:transparent, got: ${res.css}`);
  });

  it('default ThemeTransformer fast path matches non-default constructor math exactly', () => {
    const fast = new ThemeTransformer({ bgColor: '#181a1b', textColor: '#e8e6e3', brightness: 100, contrast: 100, sepia: 0, grayscale: 0 });
    // Force full constructor path using uppercase hex (same exact RGB!)
    const full = new ThemeTransformer({ bgColor: '#181A1B', textColor: '#E8E6E3', brightness: 100, contrast: 100, sepia: 0, grayscale: 0 });
    assert.equal(fast.bgCss, full.bgCss);
    assert.equal(fast.textCss, full.textCss);
    assert.equal(fast.surfaceCss, full.surfaceCss);
    assert.equal(fast.elevatedCss, full.elevatedCss);
    assert.equal(fast.borderCss, full.borderCss);
    assert.equal(fast.linkCss, full.linkCss);
    assert.equal(fast.visitedCss, full.visitedCss);
    assert.equal(fast.invertedBgCss, full.invertedBgCss);
    assert.equal(fast.invertedTextCss, full.invertedTextCss);
    assert.equal(fast.mutedCss, full.transformCss('#767676', ROLE.TEXT));
    assert.equal(fast.placeholderCss, full.transformCss('#888888', ROLE.TEXT));
    assert.equal(fast.markBgCss, full.transformCss('#fef08a', ROLE.BG));
    assert.equal(fast.selBgCss, full.transformCss('#1d4ed8', ROLE.BG));
  });

  it('InlineEngine lazily hydrates mixins on demand without breaking public API', () => {
    const tr = new ThemeTransformer({ bgColor: '#181a1b', textColor: '#e8e6e3' });
    const vg = new VarGraph();
    const ie = new InlineEngine(tr, vg, { smartIcons: true });
    assert.equal(typeof ie.processElement, 'function');
    assert.equal(typeof ie.scanUiIcons, 'function');
    assert.equal(typeof ie.scanInvertedControls, 'function');
    assert.equal(typeof ie.scanBrightBackdrops, 'function');
    assert.equal(typeof ie.checkImage, 'function');
    assert.equal(typeof ie.markExternalStyleMutation, 'function');
    // Invoking scanUiIcons in Node (no window) cleanly returns without throwing after hydrating mixins
    ie.scanUiIcons(null);
    ie.restoreAll();
  });

  it('walks past nested position:absolute media-only wrappers and re-checks 1x1 / unloaded lazy hero backdrops', () => {
    const prevWin = globalThis.window;
    try {
      const tr = new ThemeTransformer({ bgColor: '#181a1b', textColor: '#e8e6e3' });
      const ie = new InlineEngine(tr, new VarGraph(), { smartIcons: true });

      const tileWrapper = {
        nodeType: 1, tagName: 'DIV', textContent: 'iPhone', childElementCount: 2,
        parentElement: { nodeType: 1, tagName: 'BODY' },
        querySelector: () => null,
        _cs: { position: 'relative' },
      };
      const imageWrapper = {
        nodeType: 1, tagName: 'DIV', textContent: '', childElementCount: 1,
        parentElement: tileWrapper, offsetParent: tileWrapper,
        querySelector: () => null,
        _cs: { position: 'absolute' },
      };
      const picture = {
        nodeType: 1, tagName: 'PICTURE', textContent: '', childElementCount: 1,
        parentElement: imageWrapper,
        _cs: { position: 'static' },
      };
      const img = {
        nodeType: 1, tagName: 'IMG', isConnected: true,
        parentElement: picture, offsetParent: imageWrapper,
        complete: false, naturalWidth: 0, naturalHeight: 0,
        _cs: { position: 'absolute' },
        _listeners: {},
        getAttribute: () => null,
        getBoundingClientRect: () => ({ width: 0, height: 692, left: 0, top: 0, right: 0, bottom: 692 }),
        addEventListener(ev, fn) { this._listeners[ev] = fn; },
        removeEventListener(ev) { delete this._listeners[ev]; },
      };

      globalThis.window = {
        innerWidth: 1440, innerHeight: 900,
        getComputedStyle: (el) => el._cs || {},
      };

      // Hydrate backdrop mixin
      const scheduled = [];
      ie.scheduleUiIconScan = (target) => scheduled.push(target);
      const container = ie._findBackdropContainer(img, { width: 1440, height: 692 });
      assert.equal(container, tileWrapper,
        '_findBackdropContainer must walk past media-only position:absolute wrapper to tileWrapper');

      // Scan while img is unloaded with width:0 -> must attach load listener without adding to checkedBackdrops
      ie.scanBrightBackdrops(img);
      assert.equal(ie.checkedBackdrops.has(img), false, 'Unloaded img must not be permanently marked checked');
      assert.equal(typeof img._listeners.load, 'function', 'Unloaded width:auto img must attach load listener');

      // 1x1 placeholder load event must keep listener armed and not schedule scan yet
      img.complete = true;
      img.naturalWidth = 1;
      img.naturalHeight = 1;
      img._listeners.load();
      assert.equal(scheduled.length, 0, '1x1 lazy placeholder load must wait for real photo');
      assert.equal(typeof img._listeners.load, 'function', 'Load listener must stay armed after 1x1 placeholder');

      // Real photo load event must schedule backdrop rescan and clean up listener
      img.naturalWidth = 1262;
      img.naturalHeight = 580;
      img._listeners.load();
      assert.equal(scheduled.length, 1, 'Real photo load must trigger backdrop rescan');
      assert.equal(img._listeners.load, undefined, 'Load listener must clean up after real photo loads');
    } finally {
      if (prevWin === undefined) delete globalThis.window;
      else globalThis.window = prevWin;
    }
  });

  it('preserves author-original white hero text over bright-mean same-origin/CORS backdrops (Apple TV+ 12 12 12 regression)', () => {
    const prevWin = globalThis.window;
    let sheetsDetached = false;
    try {
      const tr = new ThemeTransformer({ mode: 'dark', brightness: 100, contrast: 100, sepia: 0, grayscale: 0 });
      const ie = new InlineEngine(tr, null, {
        smartIcons: true,
        withoutOwnSheets: (fn) => {
          sheetsDetached = true;
          try { return fn(); } finally { sheetsDetached = false; }
        },
      });
      ie._ensurePostPaintMixins();

      const attrs = new Map();
      const note = {
        nodeType: 1, tagName: 'P', isConnected: true,
        childNodes: [{ nodeType: 3, nodeValue: 'Crime • 12 mois pour se préparer...' }],
        style: { getPropertyValue: () => '', getPropertyPriority: () => '', setProperty() {}, removeProperty() {} },
        getAttribute: (k) => attrs.get(k) ?? null,
        setAttribute: (k, v) => attrs.set(k, String(v)),
        removeAttribute: (k) => attrs.delete(k),
        getBoundingClientRect: () => ({ left: 160, top: 440, right: 880, bottom: 490, width: 720, height: 50 }),
        closest: () => null,
      };
      const imgAttrs = new Map();
      const img = {
        nodeType: 1, tagName: 'IMG', isConnected: true,
        complete: true, naturalWidth: 980, naturalHeight: 522,
        style: { getPropertyValue: () => '', getPropertyPriority: () => '', setProperty() {}, removeProperty() {} },
        getAttribute: (k) => imgAttrs.get(k) ?? null,
        setAttribute: (k, v) => imgAttrs.set(k, String(v)),
        removeAttribute: (k) => imgAttrs.delete(k),
        getBoundingClientRect: () => ({ left: 0, top: 0, right: 930, bottom: 523, width: 930, height: 523 }),
        compareDocumentPosition: () => 4,
      };
      const card = {
        nodeType: 1, tagName: 'LI', isConnected: true,
        textContent: 'Crime • 12 mois pour se préparer...',
        childElementCount: 2,
        parentElement: { nodeType: 1, tagName: 'BODY' },
        querySelector: () => null,
        querySelectorAll: (sel) => (sel === '*' ? [img, note] : sel.includes('img') ? [img] : []),
        getBoundingClientRect: () => ({ left: 0, top: 0, right: 930, bottom: 523, width: 930, height: 523 }),
      };
      img.parentElement = card;
      note.parentElement = card;

      // Simulate CORS/same-origin photo whose sky region yields meanLum = 0.44 >= 0.32
      ie._sampleMediaLuminance = () => 0.44;
      globalThis.window = {
        innerWidth: 1440, innerHeight: 900,
        getComputedStyle: (el) => {
          if (el === note) {
            return {
              position: 'relative', zIndex: '2', visibility: 'visible', opacity: '1',
              backgroundColor: 'rgba(0, 0, 0, 0)',
              // Original author CSS is bright white (#f5f5f7); DarkLite keeps it off-white (#e2e0df)
              color: sheetsDetached ? 'rgb(245, 245, 247)' : 'rgb(226, 224, 223)',
            };
          }
          if (el === img) return { position: 'absolute', zIndex: '0', filter: 'none' };
          return { position: 'relative', zIndex: 'auto', backgroundColor: 'rgba(0, 0, 0, 0)' };
        },
      };

      ie.scanBrightBackdrops(card);
      assert.equal(note.getAttribute('data-dl-on-light'), null,
        'Author-original white text over mixed hero photo must NOT be forced to dark ink');
      assert.equal(img.getAttribute('data-dl-dim'), null,
        'Hero photo with author-original white text must NOT be dimmed');

      // Now verify a genuinely dark-ink-on-light tile (e.g. Apple iPhone promo card) STILL gets dark ink!
      const lightNoteAttrs = new Map();
      const lightNote = {
        ...note,
        getAttribute: (k) => lightNoteAttrs.get(k) ?? null,
        setAttribute: (k, v) => lightNoteAttrs.set(k, String(v)),
        removeAttribute: (k) => lightNoteAttrs.delete(k),
      };
      const lightImgAttrs = new Map();
      const lightImg = {
        ...img,
        getAttribute: (k) => lightImgAttrs.get(k) ?? null,
        setAttribute: (k, v) => lightImgAttrs.set(k, String(v)),
        removeAttribute: (k) => lightImgAttrs.delete(k),
      };
      const lightCard = {
        ...card,
        querySelectorAll: (sel) => (sel === '*' ? [lightImg, lightNote] : sel.includes('img') ? [lightImg] : []),
      };
      lightImg.parentElement = lightCard;
      lightNote.parentElement = lightCard;
      globalThis.window.getComputedStyle = (el) => {
        if (el === lightNote) {
          return {
            position: 'relative', zIndex: '2', visibility: 'visible', opacity: '1',
            backgroundColor: 'rgba(0, 0, 0, 0)',
            // Author originally wrote dark ink (#1d1d1f); DarkLite inverted it to light (#e8e6e3)
            color: sheetsDetached ? 'rgb(29, 29, 31)' : 'rgb(232, 230, 227)',
          };
        }
        if (el === lightImg) return { position: 'absolute', zIndex: '0', filter: 'none' };
        return { position: 'relative', zIndex: 'auto', backgroundColor: 'rgba(0, 0, 0, 0)' };
      };

      ie.scanBrightBackdrops(lightCard);
      assert.equal(lightNote.getAttribute('data-dl-on-light'), '1',
        'Author-original dark text on light studio backdrop must still receive data-dl-on-light="1"');
      assert.equal(lightImg.getAttribute('data-dl-dim'), '1',
        'Bright studio backdrop behind author-original dark text must still be gently dimmed');
    } finally {
      if (prevWin === undefined) delete globalThis.window;
      else globalThis.window = prevWin;
    }
  });
});
