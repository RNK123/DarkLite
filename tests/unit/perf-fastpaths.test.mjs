import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ROLE } from '../../src/core/constants.js';
import { ThemeTransformer } from '../../src/core/color-math.js';
import { VarGraph } from '../../src/core/var-graph.js';
import { compileCssText, compileCssomSheet, compileDeferredCssomMedia } from '../../src/core/sheet-engine.js';
import { isForcedColorsOnlyMedia } from '../../src/core/sheet-decl.js';
import { scanCssText } from '../../src/core/css-text-parser.js';
import { InlineEngine } from '../../src/core/inline-engine.js';
import { remoteMethods } from '../../src/core/engine-remote.js';
import { getHostDeltas, putHostDelta, clearHostDeltas, hostDeltaCount } from '../../src/extension/bg-host-cache.js';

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

  it('single-pass streaming compiler matches AST compiler byte-for-byte across @media, nesting, comments, quotes, data: URIs, and sharedBodyCache', () => {
    const css = [
      '@layer base, components;',
      '@property --accent { syntax: "<color>"; inherits: true; initial-value: #2563eb; }',
      ':root { --bg: #ffffff; --fg: #202124; --bd: #dadce0; }',
      // Long stretch of layout-only rules to trigger O(1) multi-rule fast-forward
      ...Array.from({ length: 20 }, (_, i) => `.lay-${i} { display: flex; align-items: center; gap: ${i}px; padding: 8px 12px; }`),
      '/* comment before rule */ .commented { /* inline comment */ color: #111111; background-color: #ffffff; }',
      '.quoted::before { content: "} not a brace { color: red;"; display: inline-block; }',
      '.quoted-color::after { content: "x"; color: #222222; }',
      '.data-uri { background-image: url(data:image/svg+xml;charset=utf-8,%3Csvg%20xmlns=%22http://www.w3.org/2000/svg%22%3E%3Cpath%20fill=%22%23000%22%20d=%22M0%200h10v10H0z%22/%3E%3C/svg%3E); }',
      '.card-a { box-shadow: 0 2px 6px rgba(0,0,0,0.18); }',
      '.card-b { box-shadow: 0 2px 6px rgba(0,0,0,0.18); }',
      'button.flat-btn { box-shadow: 0 2px 6px rgba(0,0,0,0.18); }',
      '.dup-1 { color: var(--fg, #202124); border-color: #dadce0; }',
      '.dup-2 { color: var(--fg, #202124); border-color: #dadce0; }',
      '.reset-1 { background-color: transparent; border-color: transparent; }',
      '.reset-2 { background-color: transparent; border-color: transparent; }',
      '.nested { background: #ffffff; .child { color: #111111; } }',
      '@media (min-width: 600px) { .mq-lay { margin: 0; padding: 4px; } }',
      '@media (min-width: 600px) { .mq-a { color: #111111; } }',
      '@media (min-width: 600px) { .mq-b { background: #fafafa; } }',
      '@keyframes pulse { from { color: #000000; } to { color: #333333; } }',
    ].join('\n');

    const trS = new ThemeTransformer({ bgColor: '#181a1b', textColor: '#e8e6e3' });
    const vgS = new VarGraph();
    const resStream = compileCssText(css, 1, trS, vgS, { smartIcons: true });

    const trA = new ThemeTransformer({ bgColor: '#181a1b', textColor: '#e8e6e3' });
    const vgA = new VarGraph();
    const resAst = compileCssText(css, 1, trA, vgA, { smartIcons: true }, '', scanCssText(css));

    assert.equal(resStream.css, resAst.css, 'Streaming compiler must match AST compiler byte-for-byte');
    assert.equal(vgS.emitCss(trS), vgA.emitCss(trA), 'Streaming VarGraph output must match AST VarGraph byte-for-byte');
    assert.ok(trS._rawBodyCache.size > 0, 'Cross-sheet _rawBodyCache must populate on repeated flat bodies');
    // Card gets elevation rim while button.flat-btn skips synthetic rim even when sharing rawBodyCache!
    assert.match(resStream.css, /\.card-a\{box-shadow:0 0 0 1px rgba\(/);
    assert.match(resStream.css, /\.card-b\{box-shadow:0 0 0 1px rgba\(/);
    assert.doesNotMatch(resStream.css, /button\.flat-btn\{box-shadow:0 0 0 1px/);
  });

  it('skips dead forced-colors / -ms-high-contrast @media blocks unless forcedColors is active', () => {
    assert.equal(isForcedColorsOnlyMedia('(forced-colors: active)'), true);
    assert.equal(isForcedColorsOnlyMedia('(-ms-high-contrast:active),screen and (forced-colors:active)'), true);
    assert.equal(isForcedColorsOnlyMedia('(-ms-high-contrast:active),(-ms-high-contrast:none)'), true);
    assert.equal(isForcedColorsOnlyMedia('screen, (forced-colors: active)'), false);
    assert.equal(isForcedColorsOnlyMedia('(min-width: 800px)'), false);

    const css = `
      .keep { color: #111111; }
      @media (-ms-high-contrast:active),screen and (forced-colors:active) { .hc { color: #000000; background: #ffffff; } }
      @media screen, (forced-colors:active) { .mixed { color: #111111; } }
    `;
    const tr = new ThemeTransformer({ bgColor: '#181a1b', textColor: '#e8e6e3' });
    const offRes = compileCssText(css, 1, tr, new VarGraph(), { smartIcons: true, forcedColors: false });
    assert.ok(!offRes.css.includes('.hc{'), 'forced-colors-only block should be skipped when forcedColors=false');
    assert.ok(offRes.css.includes('.mixed{'), 'mixed screen,(forced-colors:active) block must be kept');

    const onRes = compileCssText(css, 1, tr, new VarGraph(), { smartIcons: true, forcedColors: true });
    assert.ok(onRes.css.includes('.hc{'), 'forced-colors block must be compiled when forcedColors=true');
  });

  it('VarGraph.exportSheetDefs / importSheetDefs round-trips exact cascade ordering and !important', () => {
    const tr = new ThemeTransformer({ bgColor: '#181a1b', textColor: '#e8e6e3' });
    const vg1 = new VarGraph();
    vg1.addDef(1, ':root', [], '--bg', '#ffffff', false);
    vg1.addDef(1, '.dark-card', ['@media (min-width: 600px)'], '--bg', '#f5f5f5', true);
    vg1.addDef(1, ':root', [], '--fg', '#202124', false);
    vg1.addUse('--bg', ROLE.BG);
    vg1.addUse('--fg', ROLE.TEXT);

    const packed = vg1.exportSheetDefs(1);
    assert.equal(packed.length, 3);

    const vg2 = new VarGraph();
    vg2.importSheetDefs(1, packed);
    vg2.addUse('--bg', ROLE.BG);
    vg2.addUse('--fg', ROLE.TEXT);

    assert.equal(vg2.emitCss(tr), vg1.emitCss(tr), 'Imported defs must reproduce exact VarGraph CSS');
  });

  it('per-key sessionStorage + memSheetCache validates seen mask, ruleCount, media, and pre-extracted uses', async () => {
    const ssMap = new Map();
    const ss = {
      getItem: (k) => (ssMap.has(k) ? ssMap.get(k) : null),
      setItem: (k, v) => ssMap.set(k, String(v)),
      removeItem: (k) => ssMap.delete(k),
    };
    const fakeEng = {
      win: { sessionStorage: ss },
      host: 'www.apple.com',
      memSheetCache: new Map(),
      _pendingSheetCacheWrites: null,
      _sheetCacheFlushQueued: false,
      putHostDelta: null,
      ...remoteMethods,
    };

    const key = 'L|th1|https://www.apple.com/main.css|0|0';
    const css = '.hero{color:var(--_dl-t-ink, var(--ink));background-color:#181a1b;}';
    fakeEng._writeSessionSheetDelta(key, css, { rc: 120, sm: 3, om: 15, m: '', d: [[':root', '', '--ink', '#1d1d1f']] });
    await new Promise((r) => queueMicrotask(r));

    // Read back from fresh engine (sessionStorage only, empty memSheetCache)
    const freshEng = { ...fakeEng, memSheetCache: new Map() };
    const hit = freshEng._readSessionSheetDelta(key, 120, 1, ''); // curSeen=1 is subset of sm=3 -> HIT!
    assert.ok(hit, 'Subset seenMask must hit sessionStorage delta cache');
    assert.equal(hit.css, css);
    assert.deepEqual(hit.u, ['--ink', ROLE.TEXT], 'Should pre-extract shadow var uses without runtime regex scan');
    assert.equal(hit.d.length, 1);

    // Reject if curSeenMask has a bit not present in meta.sm (e.g. bit 4 = shadow)
    assert.equal(freshEng._readSessionSheetDelta(key, 120, 4, ''), null, 'Superset seenMask must miss');
    // Reject if ruleCount changed
    assert.equal(freshEng._readSessionSheetDelta(key, 121, 1, ''), null, 'Mismatched ruleCount must miss');
    // Reject if media changed
    assert.equal(freshEng._readSessionSheetDelta(key, 120, 1, 'screen'), null, 'Mismatched media must miss');
  });

  it('bg-host-cache stores, retrieves, and clears cross-tab host deltas with L2 persistence', async () => {
    clearHostDeltas();
    const l2 = new Map();
    const persistGet = async (kind, k) => l2.get(`${kind}:${k}`) || null;
    const persistPut = async (kind, k, v) => l2.set(`${kind}:${k}`, v);

    putHostDelta('mail.google.com', 'S|h1|abc', '.a{color:#eee;}', { rc: 50, sm: 0, om: 1 }, persistPut);
    assert.equal(hostDeltaCount(), 1);
    const l1Hit = await getHostDeltas('mail.google.com', persistGet);
    assert.equal(l1Hit.length, 1);
    assert.equal(l1Hit[0][1], '.a{color:#eee;}');

    // Wait for debounced L2 persist, clear L1, and verify L2 rehydration
    await new Promise((r) => setTimeout(r, 180));
    clearHostDeltas();
    assert.equal(hostDeltaCount(), 0);
    const l2Hit = await getHostDeltas('mail.google.com', persistGet);
    assert.equal(l2Hit.length, 1);
    assert.equal(l2Hit[0][0], 'S|h1|abc');
    clearHostDeltas();
  });

  it('deferred non-matching @media rules skip on initial compile and compile accurately on flush', () => {
    const tr = new ThemeTransformer({ bgColor: '#181a1b', textColor: '#e8e6e3' });
    const vg = new VarGraph();
    const css = `
      .desktop { color: #111111; }
      @media (max-width: 734px) {
        :root { --mobile-bg: #ffffff; }
        .mobile { background-color: var(--mobile-bg); color: #222222; }
      }
    `;
    const res = compileCssText(css, 1, tr, vg, {
      smartIcons: true,
      shouldDeferMedia: (cond) => cond.includes('734px'),
    });
    assert.ok(res.css.includes('.desktop{'), 'Matching rules must compile immediately');
    assert.ok(!res.css.includes('.mobile{'), 'Non-matching @media must be deferred off critical path');
    assert.equal(res.deferredMedia.length, 1);

    // Flush deferred media block
    const it = res.deferredMedia[0];
    const defRes = compileCssText(`${it.h}{${it.css}}`, 1, tr, vg, { smartIcons: true });
    assert.ok(defRes.css.includes('@media (max-width: 734px)'), 'Flushed deferred @media must keep its wrapper');
    assert.ok(defRes.css.includes('.mobile{'), 'Flushed deferred @media must emit inner rules');
    const varCss = vg.emitCss(tr);
    assert.ok(varCss.includes('@media (max-width: 734px)') && varCss.includes('--_dl-b-mobile-bg'),
      'Deferred @media custom property defs must preserve @media wrapper in VarGraph');
  });
});
