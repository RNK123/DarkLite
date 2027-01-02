import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { ThemeTransformer } from '../../src/core/color-math.js';
import { ROLE } from '../../src/core/constants.js';
import { VarGraph } from '../../src/core/var-graph.js';
import { InlineEngine } from '../../src/core/inline-engine.js';
import { curtainMethods } from '../../src/core/engine-curtain.js';
import { buildBaseCss, buildOverlayCss } from '../../src/core/sheet-base-css.js';
import { compileCssText, compileCssomSheet } from '../../src/core/sheet-engine.js';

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

  it('detects class-styled HTML email <td><p><a> dark pill CTA buttons consistently with inline-styled <a> buttons', () => {
    const prevWin = globalThis.window;
    try {
      const emailBg = makeMockEl('div', {
        cs: { backgroundColor: 'rgb(255, 250, 246)', color: 'rgb(60, 50, 40)' },
      });
      const tdBtn = makeMockEl('td', {
        parentElement: emailBg,
        className: 'cta-cell',
        textContent: 'En savoir plus',
        rect: { width: 170, height: 42 },
        cs: { backgroundColor: 'rgb(60, 50, 40)', color: 'rgb(255, 255, 255)', backgroundImage: 'none', visibility: 'visible', opacity: '1' },
      });
      tdBtn.childElementCount = 1;
      const pWrap = makeMockEl('p', {
        parentElement: tdBtn,
        textContent: 'En savoir plus',
        rect: { width: 150, height: 22 },
        cs: { backgroundColor: 'rgba(0, 0, 0, 0)', color: 'rgb(255, 255, 255)', backgroundImage: 'none', visibility: 'visible', opacity: '1' },
      });
      pWrap.childElementCount = 1;
      const innerLink = makeMockEl('a', {
        parentElement: pWrap,
        textContent: 'En savoir plus',
        rect: { width: 130, height: 20 },
        cs: { backgroundColor: 'rgba(0, 0, 0, 0)', color: 'rgb(255, 255, 255)', backgroundImage: 'none', visibility: 'visible', opacity: '1' },
      });
      const body = makeMockEl('body', {
        matches: false,
        children: [innerLink],
        cs: { backgroundColor: 'rgb(255, 250, 246)', colorScheme: 'light' },
      });

      globalThis.window = {
        innerWidth: 658,
        getComputedStyle: (el) => el._cs || {},
        matchMedia: () => ({ matches: false }),
      };

      const transformer = new ThemeTransformer({ bgColor: '#181a1b', textColor: '#e8e6e3' });
      const engine = new InlineEngine(transformer, new VarGraph(), {
        withoutOwnSheets: (fn) => fn(),
        onNeedOverlay: () => {},
      });

      engine.scanInvertedControls(body);

      assert.equal(tdBtn.getAttribute('data-dl-inv-ctrl'), '1',
        'Class-styled <td><p><a> dark email CTA button on light surface must be flipped consistently');
      assert.equal(innerLink.getAttribute('data-dl-inv-ctrl'), null,
        'Transparent inner <a> should not be marked separately');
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
    const bgSrc = fs.readFileSync(path.join(ROOT, 'src', 'extension', 'bg-content-scripts.js'), 'utf8');
    assert.ok(bgSrc.includes("SCRIPT_ID_EARLY = 'dl-early-curtain'"), 'background.js must define SCRIPT_ID_EARLY');
    assert.ok(bgSrc.includes("js: ['early-curtain.js']"), 'early-curtain.js must be registered in its own entry');
    assert.ok(bgSrc.includes("js: ['content.js']"), 'content.js must be registered separately from early-curtain.js');
  });
});

describe('Transparent subframe & ARIA dialog wrapper preservation', () => {
  it('omits opaque :root/html/body background and color-scheme in subframes, skips th bg, and skips subframe color-scheme rewrite', () => {
    const tr = new ThemeTransformer({ bgColor: '#181a1b', textColor: '#e8e6e3' });
    const topCss = buildBaseCss(tr, { imageDim: 100, smartIcons: true }, '', '', false, false);
    const subCss = buildBaseCss(tr, { imageDim: 100, smartIcons: true }, '', '', false, true);

    assert.ok(topCss.includes(`:root{color-scheme:dark!important;background-color:${tr.bgCss};`),
      'Top-level document must still set dark :root background and color-scheme');
    assert.ok(!subCss.includes(`:root{color-scheme:`),
      'Subframe :root must NOT set color-scheme:dark (prevents Blink/Gecko opaque iframe backdrop mismatch)');
    assert.ok(!subCss.includes(`:where(html,body){color-scheme:`),
      'Subframe html,body must NOT set color-scheme:dark or opaque background');
    assert.ok(!topCss.includes(':where(th){background-color:'),
      'Base CSS must NOT paint an opaque background on transparent <th> cells');
    assert.ok(subCss.includes(':where(dialog,[popover]){background-color:'),
      'Native <dialog>/[popover] should still receive elevated dark background');
    assert.ok(!subCss.includes('[role="dialog"]){background-color:'),
      'ARIA [role="dialog"]/[role="menu"] wrappers must NOT receive an opaque background-color');

    const subCompiled = compileCssText(':root{color-scheme:light;background:#fff}', 1, tr, new VarGraph(), { smartIcons: true, isSubframe: true });
    assert.ok(!subCompiled.css.includes('color-scheme:dark'),
      'Subframe sheet compilation must NOT rewrite color-scheme:light to dark');
  });
});

describe('Gmail Material black icons & HTML email bulletproof buttons', () => {
  it('inverts dark Material icons (_black_, _nv700_, _p900_, _gm_grey_) and emits filter:none on white/colored overrides so inherited invert is cancelled', () => {
    const tr = new ThemeTransformer({ bgColor: '#181a1b', textColor: '#e8e6e3' });
    const css = `
      .T-KT::before { background-image: url(https://www.gstatic.com/images/icons/material/system_gm/1x/star_border_black_20dp.png); }
      .ajz { background-image: url(https://www.gstatic.com/images/icons/material/system_gm/1x/arrow_drop_down_black_20dp.png); }
      .aHS-bnu .qj { background-image: image-set(url(https://ssl.gstatic.com/ui/v1/icons/mail/gm3/1x/send_baseline_nv700_20dp.png) 1x, url(https://ssl.gstatic.com/ui/v1/icons/mail/gm3/2x/send_baseline_nv700_20dp.png) 2x); }
      .aHS-bnv .qj { background-image: url(https://ssl.gstatic.com/ui/v1/icons/mail/gm3/1x/report_baseline_nv700_20dp.png); }
      .aHS-bnx .qj { background-image: url(https://ssl.gstatic.com/ui/v1/icons/mail/gm3/1x/delete_baseline_nv700_20dp.png); }
      .nZ .aHS-bnu .qj { background-image: url(https://ssl.gstatic.com/ui/v1/icons/mail/gm3/2x/send_fill_baseline_p900_20dp.png); }
      .T-KT-Jp::before { background-image: url(https://www.gstatic.com/images/icons/material/system_gm/1x/star_googyellow500_20dp.png); }
      .bkL .aHS-bnu .qj { background-image: url("https://ssl.gstatic.com/ui/v1/icons/mail/gm3/2x/send_white_20dp.png"); }
      .hero-banner { background-image: url("https://example.com/photos/bg_light.png"); }
    `;
    const res = compileCssText(css, 1, tr, new VarGraph(), { smartIcons: true });
    assert.match(res.css, /\.T-KT::before(?:,[^{]*)?\{filter:invert\(0\.9\) hue-rotate\(180deg\) brightness\(1\.08\);/,
      'Unstarred black Material star icon must be inverted');
    assert.match(res.css, /\.ajz(?:,[^{]*)?\{filter:invert\(0\.9\) hue-rotate\(180deg\) brightness\(1\.08\);/,
      'Black Material dropdown triangle icon must be inverted');
    assert.match(res.css, /\.aHS-bnu \.qj(?:,[^{]*)?\{filter:invert\(0\.9\) hue-rotate\(180deg\) brightness\(1\.08\);/,
      'Gmail GM3 send_baseline_nv700_20dp.png (image-set) must be inverted');
    assert.match(res.css, /\.aHS-bnv \.qj(?:,[^{]*)?\{filter:invert\(0\.9\) hue-rotate\(180deg\) brightness\(1\.08\);/,
      'Gmail GM3 report_baseline_nv700_20dp.png must be inverted');
    assert.match(res.css, /\.aHS-bnx \.qj(?:,[^{]*)?\{filter:invert\(0\.9\) hue-rotate\(180deg\) brightness\(1\.08\);/,
      'Gmail GM3 delete_baseline_nv700_20dp.png must be inverted');
    assert.match(res.css, /\.nZ \.aHS-bnu \.qj(?:,[^{]*)?\{filter:invert\(0\.9\) hue-rotate\(180deg\) brightness\(1\.08\);/,
      'Gmail GM3 active dark-navy send_fill_baseline_p900_20dp.png must be inverted');
    assert.match(res.css, /\.T-KT-Jp::before(?:,[^{]*)?\{filter:none;\}/,
      'Colored yellow star override must emit filter:none to cancel inherited .T-KT::before invert');
    assert.match(res.css, /\.bkL \.aHS-bnu \.qj(?:,[^{]*)?\{filter:none;\}/,
      'White Material icon override (send_white_20dp.png) must emit filter:none to cancel inherited .aHS-bnu .qj invert');
    assert.ok(!res.css.includes('.hero-banner'),
      'Ordinary non-Material background images must NOT receive any filter rule');

    // Also verify inline style Material white-icon reset (cancels inherited invert filter cleanly)
    const inlineEngine = new InlineEngine(tr, new VarGraph(), { smartIcons: true });
    const iProps = { 'background-image': 'url("https://ssl.gstatic.com/ui/v1/icons/mail/gm3/2x/send_white_20dp.png")' };
    const iStyle = {
      length: 1,
      0: 'background-image',
      getPropertyValue: (p) => iProps[p] || '',
      getPropertyPriority: () => '',
      setProperty: (p, v) => { iProps[p] = v; },
      removeProperty: (p) => { delete iProps[p]; },
    };
    const iEl = {
      nodeType: 1,
      tagName: 'DIV',
      isConnected: true,
      parentNode: { nodeType: 1 },
      firstChild: null,
      childElementCount: 0,
      style: iStyle,
      hasAttribute: (k) => k === 'style',
      getAttribute: (k) => k === 'style' ? `background-image:${iProps['background-image']}` : null,
      setAttribute: () => {},
      closest: () => null,
    };
    inlineEngine.processElement(iEl);
    assert.equal(iProps.filter, 'none',
      'Inline white Material icon background-image must set filter:none to cancel inherited invert');
  });

  it('transforms same-color inline border with ROLE.BG so HTML email CTA buttons stay seamless single-color', () => {
    const tr = new ThemeTransformer({ bgColor: '#181a1b', textColor: '#e8e6e3' });
    const engine = new InlineEngine(tr, new VarGraph(), {});
    const props = { 'background-color': '#008090', 'border-top-color': '#008090', color: '#ffffff' };
    const propList = Object.keys(props);
    const styleObj = {
      length: propList.length,
      getPropertyValue: (p) => props[p] || '',
      getPropertyPriority: () => '',
      setProperty: (p, v) => { props[p] = v; },
      removeProperty: (p) => { delete props[p]; },
    };
    propList.forEach((p, idx) => { styleObj[idx] = p; });
    const el = {
      nodeType: 1,
      tagName: 'A',
      isConnected: true,
      parentNode: { nodeType: 1 },
      firstChild: { nodeType: 3, data: 'Reset Password' },
      childElementCount: 0,
      style: styleObj,
      hasAttribute: (k) => k === 'style',
      getAttribute: (k) => k === 'style' ? 'background-color:#008090;border-top-color:#008090;color:#ffffff' : null,
      setAttribute: () => {},
      closest: () => null,
    };
    engine.processElement(el);
    assert.equal(props['background-color'], props['border-top-color'],
      'Border with the same color as background-color must transform identically (ROLE.BG)');
  });

  it('preserves Gmail .T-ays transparent 10px spacer border and rewrites .Di>.amH.J-JN-I-Kq:before & rules after @external', () => {
    const tr = new ThemeTransformer({ bgColor: '#181a1b', textColor: '#e8e6e3' });
    const css = `
      .T-ays{border-radius:0;box-shadow:none;background-color:rgb(60,64,67);border:1px solid #666;color:#fff;padding:7px 9px}
      @supports (opacity:0){@starting-style{:is(.UTNHae:where([data-gm3-ripple-activated])):after{opacity:0}}}
      .T-ays{background:transparent;border:solid transparent;border-width:10px 0;opacity:.9;padding:0}
      @media (forced-colors:active){.T-ays{border:none;margin-top:10px;margin-bottom:10px}}
      .T-ays-iP{background:rgb(60,64,67);border-radius:4px;padding:4px 8px}
      .Di>.amH.J-JN-I-Je:before,.Di>.amH.J-JN-I-Kq:before{background-color:rgba(255,255,255,0.149);border:none;box-shadow:inset 0 0 0 1px rgba(255,255,255,0.7);opacity:1;outline:1px solid transparent;transform:scale(1)}
      @external hljs, hljs-comment, hljs-quote;
      .after-ext{background-color:#ffffff;color:#000000}
    `;
    const res = compileCssText(css, 1, tr, new VarGraph(), { smartIcons: true });
    assert.ok(res.css.includes('.T-ays{background:transparent;border-color:transparent;}'),
      `Gmail Material .T-ays override must emit border-color:transparent so 10px spacer borders stay invisible, got: ${res.css}`);
    assert.ok(res.css.includes(`.T-ays-iP{background-color:${tr.transformCss('rgb(60,64,67)', ROLE.BG)};}`),
      `Gmail .T-ays-iP inner tooltip pill must compile cleanly, got: ${res.css}`);
    assert.ok(res.css.includes('background-color:rgba(240,244,248,0.149);'),
      `Gmail dark-surface hover tint rgba(255,255,255,0.149) must stay a visible light lift, got: ${res.css}`);
    assert.ok(res.css.includes('box-shadow:inset 0 0 0 1px rgba(24,26,27,0.7);'),
      `Gmail .Di>.amH.J-JN-I-Kq:before inset ring must be darkened, got: ${res.css}`);
    assert.ok(res.css.includes('.after-ext{background-color:#181a1b;color:#e8e6e3;}'),
      `Rules after Closure @external directive must still compile, got: ${res.css}`);
  });

  it('preserves Closure GSS background:0 0, initial, multi-token, and url() shorthand resets on Gmail .T-I-ax7 toolbar buttons (CSS text + CSSOM)', () => {
    const tr = new ThemeTransformer({ bgColor: '#181a1b', textColor: '#e8e6e3' });
    const css = `
      .T-I-ax7.T-I-JW{background-color:#f8f8f8;background-image:linear-gradient(to bottom,#f8f8f8,#f1f1f1);border:1px solid #c6c6c6;box-shadow:0 1px 1px rgba(0,0,0,0.1)}
      .T-I-ax7.T-I-JW.mat-00{background:0 0;box-shadow:initial;border-color:initial}
      .T-I-ax7.T-I-JW.mat-none00{background:none 0 0}
      .T-I-ax7.T-I-JW.mat-init{background:initial}
      .T-I-ax7.T-I-JW.mat-url{background:url(https://www.gstatic.com/images/icons/material/system_gm/1x/chevron_right_black_20dp.png) no-repeat center}
      }
      .after-stray-brace{background-color:#ffffff;color:#000000}
    `;
    const res = compileCssText(css, 1, tr, new VarGraph(), { smartIcons: true });
    assert.ok(res.css.includes('.T-I-ax7.T-I-JW.mat-00{background-color:transparent;background-image:none;box-shadow:initial;border-color:initial;}'),
      `Closure background:0 0 + initial resets must clear legacy gradient/bg/shadow/border, got: ${res.css}`);
    assert.match(res.css, /\.T-I-ax7\.T-I-JW\.mat-none00(?:,[^{]*)?\{background-color:transparent;background-image:none;\}/,
      `background:none 0 0 must emit transparent/none resets, got: ${res.css}`);
    assert.match(res.css, /\.T-I-ax7\.T-I-JW\.mat-init(?:,[^{]*)?\{background-color:transparent;background-image:none;\}/,
      `background:initial must emit transparent/none resets, got: ${res.css}`);
    assert.ok(res.css.includes('.T-I-ax7.T-I-JW.mat-url{background-color:transparent;filter:invert(0.9) hue-rotate(180deg) brightness(1.08);background-image:url(https://www.gstatic.com/images/icons/material/system_gm/1x/chevron_right_black_20dp.png);}'),
      `background:url(...) without color must reset background-color:transparent, apply icon filter, and preserve background-image after prior background-image:none, got: ${res.css}`);
    assert.ok(res.css.includes('.after-stray-brace{background-color:#181a1b;color:#e8e6e3;}'),
      `Stray closing brace at top level must be ignored instead of aborting the rest of the stylesheet, got: ${res.css}`);

    // CSSOM parity for `background: 0 0 no-repeat`, `background: initial`, `background: #fafafa` after gradient, `box-shadow: initial`
    const makeRule = (sel, props, shorthands = {}) => {
      const keys = Object.keys(props);
      const style = {
        length: keys.length,
        getPropertyValue: (p) => props[p] || shorthands[p] || '',
        getPropertyPriority: () => '',
      };
      keys.forEach((k, i) => { style[i] = k; });
      return { type: 1, selectorText: sel, style };
    };
    const mockSheet = {
      media: { mediaText: '' },
      cssRules: [
        makeRule('.T-I-ax7.T-I-JW', {
          'background-color': 'rgb(248, 248, 248)',
          'background-image': 'linear-gradient(rgb(248, 248, 248), rgb(241, 241, 241))',
          'box-shadow': 'rgba(0, 0, 0, 0.1) 0px 1px 1px 0px',
        }),
        makeRule('.T-I-ax7.T-I-JW.cssom-reset', {
          'background-color': 'initial',
          'background-image': 'initial',
          'box-shadow': 'initial',
        }, { background: '0px 0px no-repeat' }),
        makeRule('.T-I-ax7.T-I-JW.cssom-flat', {
          'background-color': 'rgb(250, 250, 250)',
          'background-image': 'initial',
        }),
      ],
    };
    const cssomRes = compileCssomSheet(mockSheet, 2, tr, new VarGraph(), { smartIcons: true });
    assert.ok(cssomRes.css.includes('.T-I-ax7.T-I-JW.cssom-reset{box-shadow:none;background-color:transparent;background-image:none;}'),
      `CSSOM background-color/image/box-shadow initial resets must be emitted, got: ${cssomRes.css}`);
    assert.match(cssomRes.css, /\.T-I-ax7\.T-I-JW\.cssom-flat\{background-color:#[0-9a-f]{6};background-image:none;\}/,
      `CSSOM background:#fafafa shorthand after gradient must emit background-image:none, got: ${cssomRes.css}`);
  });

  it('percent-encodes quotes and parens in rewritten SVG data URIs so Gmail .bmJ never truncates the rest of the stylesheet', () => {
    const tr = new ThemeTransformer({ bgColor: '#181a1b', textColor: '#e8e6e3' });
    const css = `
      .bmJ{background-size:10px 4px;background-repeat:repeat-x;background-image:url(data:image/svg+xml;charset=UTF-8,%3Csvg%20version%3D%271.1%27%20xmlns%3D%27http%3A%2F%2Fwww.w3.org%2F2000%2Fsvg%27%20viewBox%3D%270%200%205%202%27%3E%3Ccircle%20cx%3D%271%27%20cy%3D%271%27%20r%3D%271%27%20fill%3D%27%23var(--quantum-wiz-progress-buffer,e6e6e6)%27%2F%3E%3C%2Fsvg%3E)}
      .single-q{background-image:url('data:image/svg+xml;charset=UTF-8,%3Csvg%20version%3D%271.1%27%3E%3Cpath%20fill%3D%27%23000%27%20transform%3D%27translate(1,2)%27%2F%3E%3C%2Fsvg%3E')}
      .T-ays{background:transparent;border:solid transparent;border-width:10px 0}
      .T-I-ax7.T-I-JW:active{background:transparent}
    `;
    const res = compileCssText(css, 1, tr, new VarGraph(), {
      smartIcons: true,
      seen: { bg: true, bgImg: true, border: true, shadow: true, textShadow: true, fill: true, stroke: true },
    });
    const bmjDecl = res.css.match(/\.bmJ\{[^}]+\}/)?.[0] || '';
    const sqDecl = res.css.match(/\.single-q\{[^}]+\}/)?.[0] || '';
    assert.ok(bmjDecl.includes('url(data:image/svg+xml;') || bmjDecl.includes('url("data:image/svg+xml;'), `Rewritten SVG data URI missing, got: ${bmjDecl}`);
    assert.ok(!bmjDecl.includes("'"), `Rewritten SVG data URI must percent-encode single quotes (%27), got: ${bmjDecl}`);
    assert.ok(!bmjDecl.includes('var('), `Rewritten SVG data URI must percent-encode parentheses (%28/%29), got: ${bmjDecl}`);
    assert.ok(sqDecl.includes("url('data:image/svg+xml;") && !sqDecl.slice(sqDecl.indexOf('data:'), sqDecl.lastIndexOf("'")).includes("'"),
      `Single-quoted SVG data URI must not contain unescaped single quotes inside payload, got: ${sqDecl}`);
    assert.ok(res.css.includes('.T-ays{background:transparent;border-color:transparent;}'),
      `Rules after .bmJ must compile intact, got: ${res.css}`);
    assert.ok(res.css.includes('.T-I-ax7.T-I-JW:active{background:transparent;}'),
      `Button hover/active reset after .bmJ must compile intact, got: ${res.css}`);
  });

  it('rescues darkened active tab indicator bars (::before and child leaf) reversibly via active-state CSS selectors', () => {
    const tr = new ThemeTransformer({ bgColor: '#181a1b', textColor: '#e8e6e3' });
    const overlayCss = buildOverlayCss(tr, true);
    assert.ok(overlayCss.includes('[data-dl-pseudo-bar~="before-tab"]:is([aria-selected="true"]'),
      'Overlay CSS must gate before-tab rescue on active/selected state for instant tab-switch reversibility');
    assert.ok(overlayCss.includes('[data-dl-pseudo-bar~="self-tab"]{background-color:#e8e6e3!important;}'),
      'Overlay CSS must include reversible self-tab child indicator rescue');

    const tabBar = makeMockEl('div', { cs: { backgroundColor: 'rgb(34, 36, 39)' } });
    const activeTab = makeMockEl('div', {
      attrs: { role: 'tab', 'aria-selected': 'true' },
      parentElement: tabBar,
      rect: { width: 251, height: 56 },
      cs: { backgroundColor: 'rgba(0, 0, 0, 0)', visibility: 'visible', opacity: '1' },
    });
    const inactiveTab = makeMockEl('div', {
      attrs: { role: 'tab', 'aria-selected': 'false' },
      parentElement: tabBar,
      rect: { width: 251, height: 56 },
      cs: { backgroundColor: 'rgba(0, 0, 0, 0)', visibility: 'visible', opacity: '1' },
    });
    const childBar = makeMockEl('span', {
      parentElement: activeTab,
      rect: { width: 220, height: 3 },
      cs: { backgroundColor: 'rgb(24, 26, 27)', visibility: 'visible', opacity: '1', borderTopLeftRadius: '3px', borderTopRightRadius: '3px' },
    });
    childBar.closest = (sel) => (sel.includes('aria-selected') ? activeTab : null);
    activeTab.querySelectorAll = (sel) => (sel.includes('span') ? [childBar] : []);
    inactiveTab.querySelectorAll = () => [];
    const root = {
      nodeType: 1,
      isConnected: true,
      matches: () => false,
      closest: () => null,
      querySelectorAll: () => [activeTab, inactiveTab],
    };

    const prevWin = globalThis.window;
    globalThis.window = {
      getComputedStyle: (el, pseudo) => {
        if (pseudo === '::before' && (el === activeTab || el === inactiveTab)) {
          return {
            content: '""',
            width: '235px',
            height: '3px',
            backgroundColor: 'rgb(24, 26, 27)',
            borderTopLeftRadius: '3px',
            borderTopRightRadius: '3px',
            borderRadius: '3px 3px 0px 0px',
          };
        }
        if (pseudo) return { content: 'none' };
        return el._cs || {};
      },
    };
    try {
      const engine = new InlineEngine(tr, new VarGraph(), { smartIcons: true });
      engine.scanUiIcons(root);
      assert.equal(activeTab.getAttribute('data-dl-pseudo-bar'), 'before-tab',
        'Active [role="tab"][aria-selected="true"] with darkened 3px ::before indicator must get before-tab');
      assert.equal(inactiveTab.getAttribute('data-dl-pseudo-bar'), null,
        'Inactive tab must NOT be marked');
      assert.equal(childBar.getAttribute('data-dl-pseudo-bar'), 'self-tab',
        'Darkened 3px child leaf indicator inside active tab must get self-tab');
    } finally {
      globalThis.window = prevWin;
    }
  });
});

describe('Proton Mail document.open()/write() iframe observer survival', () => {
  it('observes Document (not documentElement) and rebinds/resyncs when <html> is replaced', async () => {
    const { domMethods } = await import('../../src/core/engine-dom.js');
    const prevMO = globalThis.MutationObserver;
    const observers = [];
    globalThis.MutationObserver = class FakeMO {
      constructor(cb) {
        this.cb = cb;
        this.calls = [];
        this.disconnected = false;
        observers.push(this);
      }
      observe(target, opts) {
        this.calls.push({ target, opts });
      }
      disconnect() {
        this.disconnected = true;
        this.calls.length = 0;
      }
    };

    try {
      const oldHtml = { nodeType: 1, tagName: 'HTML', getAttribute: () => null };
      const oldBody = { nodeType: 1, tagName: 'BODY', getAttribute: () => null };
      const newHtml = {
        nodeType: 1,
        tagName: 'HTML',
        childElementCount: 2,
        getAttribute: () => null,
        querySelector: () => null,
      };
      const newBody = { nodeType: 1, tagName: 'BODY', getAttribute: () => null };
      const doc = { nodeType: 9, documentElement: oldHtml, body: oldBody };

      let urgentCount = 0;
      let recheckCount = 0;
      const ctx = {
        ...domMethods,
        doc,
        active: true,
        status: 'active',
        mode: 'dynamic',
        reason: 'active',
        config: { autoDetectDark: true },
        domObserver: null,
        rootThemeObserver: null,
        styleTextObserver: null,
        pendingSheetSync: false,
        pendingInlineNodes: [],
        pendingShadowRoots: [],
        _initialDomScanned: true,
        _scheduleUrgentSync: () => { urgentCount++; },
        _scheduleUiIconScan: () => {},
        _queueThemeRecheck: () => { recheckCount++; },
      };

      ctx._ensureDomObserver(false);

      // domObserver MUST observe Document itself, not documentElement
      assert.equal(ctx.domObserver.calls.length, 1);
      assert.equal(ctx.domObserver.calls[0].target, doc,
        'domObserver must observe Document so mutations survive document.open()/write() replacing <html>');

      // rootThemeObserver MUST observe Document (shallow childList), oldHtml, and oldBody
      assert.ok(ctx.rootThemeObserver.calls.some((c) => c.target === doc && c.opts.childList && !c.opts.subtree),
        'rootThemeObserver must observe Document with shallow childList');
      assert.ok(ctx.rootThemeObserver.calls.some((c) => c.target === oldHtml));
      assert.ok(ctx.rootThemeObserver.calls.some((c) => c.target === oldBody));

      // Simulate document.open() + document.write() replacing document.documentElement and body
      doc.documentElement = newHtml;
      doc.body = newBody;
      ctx.domObserver.cb([{ type: 'childList', target: doc, addedNodes: [newHtml], removedNodes: [oldHtml] }]);

      assert.equal(ctx.pendingSheetSync, true, 'Replacing <html> must trigger stylesheet resync');
      assert.equal(ctx._initialDomScanned, false, 'Replacing <html> must reset _initialDomScanned');
      assert.ok(ctx.pendingInlineNodes.includes(newHtml), 'Replacing <html> must enqueue new <html> for inline/image scan');
      assert.ok(urgentCount >= 1, 'Replacing <html> must schedule urgent sync');
      assert.ok(ctx.rootThemeObserver.calls.some((c) => c.target === newHtml),
        'rootThemeObserver must rebind to the new <html> element');
      assert.ok(ctx.rootThemeObserver.calls.some((c) => c.target === newBody),
        'rootThemeObserver must rebind to the new <body> element');

      // Even when paused-native-dark (domObserver disconnected), rootThemeObserver wakes up on <html> replacement
      ctx.active = false;
      ctx.status = 'paused-native-dark';
      ctx._ensureDomObserver(true);
      assert.equal(ctx.domObserver, null);
      const thirdHtml = { nodeType: 1, tagName: 'HTML', getAttribute: () => null };
      doc.documentElement = thirdHtml;
      ctx.rootThemeObserver.cb([{ type: 'childList', target: doc, addedNodes: [thirdHtml], removedNodes: [newHtml] }]);
      assert.ok(recheckCount >= 1, 'rootThemeObserver must trigger theme recheck when <html> is replaced while paused');
      assert.ok(ctx.rootThemeObserver.calls.some((c) => c.target === thirdHtml),
        'rootThemeObserver must rebind to third <html> element');
    } finally {
      globalThis.MutationObserver = prevMO;
    }
  });

  it('never reads or writes host dark hints for subframes or empty-host about:blank iframes', async () => {
    const { curtainMethods } = await import('../../src/core/engine-curtain.js');
    let readCalled = 0;
    let writeCalled = 0;
    const makeCtx = (host, isSubframe) => ({
      ...curtainMethods,
      host,
      isSubframe,
      win: {
        matchMedia: () => ({ matches: true }),
        sessionStorage: {
          getItem: () => '1:|d|1',
          setItem: () => { writeCalled++; },
        },
      },
      getHostDarkHint: () => { readCalled++; return 'd'; },
      setHostDarkHint: () => { writeCalled++; },
    });

    const blankSub = makeCtx('', true);
    assert.equal(blankSub._readHostHint(), null, 'about:blank subframe must never read cached dark hint');
    blankSub._writeHostHint('d');
    assert.equal(readCalled, 0);
    assert.equal(writeCalled, 0);

    const sameHostSub = makeCtx('mail.proton.me', true);
    assert.equal(sameHostSub._readHostHint(), null, 'same-host subframe must never inherit top-level dark hint');
    sameHostSub._writeHostHint('d');
    assert.equal(readCalled, 0);
    assert.equal(writeCalled, 0);

    const topPage = makeCtx('mail.proton.me', false);
    assert.equal(topPage._readHostHint(), 'd', 'top-level page still reads host dark hint');
    assert.equal(readCalled, 1);
  });

  it('attaches child engine to about:blank iframe even after doc.open() rewrites location.href to parent URL or lazy DOM injection', async () => {
    const { domMethods } = await import('../../src/core/engine-dom.js');
    const prevMO = globalThis.MutationObserver;
    const observers = [];
    class FakeMO {
      constructor(cb) { this.cb = cb; this.disconnected = false; this.target = null; observers.push(this); }
      observe(target) { this.target = target; }
      disconnect() { this.disconnected = true; }
    }
    globalThis.MutationObserver = FakeMO;

    try {
      const created = [];
      class FakeChildEngine {
        constructor(opts) {
          this.opts = opts;
          this.started = false;
          this.curtained = false;
          created.push(this);
        }
        applyEarlyCurtain(cfg) { this.curtained = !!cfg; }
        start(cfg) { this.started = !!cfg; }
      }

      const probeFn = () => null;
      const parent = {
        ...domMethods,
        constructor: FakeChildEngine,
        active: true,
        mode: 'dynamic',
        host: 'mail.proton.me',
        win: {},
        config: { enabled: true },
        fetchCss: () => null,
        cacheCompiledCss: () => {},
        probeImage: probeFn,
        watchedIframes: new WeakSet(),
        childEngines: new Map(),
        pendingIframeObservers: new Map(),
      };

      // Case 1: about:blank iframe starts empty, then doc.open()/write()/close() changes href to parent URL
      const listeners = {};
      const idoc1 = { documentElement: {}, body: { childElementCount: 0, textContent: '' }, styleSheets: [] };
      const iwin1 = { location: { href: 'about:blank' } };
      const iframe1 = {
        tagName: 'IFRAME',
        isConnected: true,
        contentWindow: iwin1,
        contentDocument: idoc1,
        hasAttribute: () => false,
        getAttribute: (a) => (a === 'src' ? 'about:blank' : null),
        addEventListener: (ev, fn) => { listeners[ev] = fn; },
      };

      parent._checkIframe(iframe1);
      assert.equal(parent.childEngines.size, 0, 'empty about:blank iframe defers attachment');
      assert.equal(parent.pendingIframeObservers.size, 1, 'empty about:blank iframe gets one-shot content observer');

      // Simulate doc.open()/write()/close(): location.href becomes parent URL, body gets content, load fires
      iwin1.location.href = 'https://mail.proton.me/u/0/inbox/abc';
      idoc1.body.childElementCount = 2;
      idoc1.body.textContent = 'Dear TeamViewer User';
      listeners.load();

      assert.equal(parent.childEngines.size, 1, 'child engine must attach when src="about:blank" even if location.href changed to parent URL');
      assert.equal(created[0].opts.host, 'mail.proton.me', 'child engine inherits parent host');
      assert.equal(created[0].opts.probeImage, probeFn, 'child engine inherits probeImage');
      assert.equal(observers[0].disconnected, true, 'one-shot empty-iframe observer disconnects once attached');

      // Case 2: about:blank iframe populated via body.innerHTML (no load event) triggers via MutationObserver
      const idoc2 = { documentElement: {}, body: { childElementCount: 0, textContent: '' }, styleSheets: [] };
      const iwin2 = { location: { href: 'about:blank' } };
      const iframe2 = {
        tagName: 'IFRAME',
        isConnected: true,
        contentWindow: iwin2,
        contentDocument: idoc2,
        hasAttribute: () => false,
        getAttribute: () => null,
        addEventListener: () => {},
      };

      parent._checkIframe(iframe2);
      assert.equal(parent.childEngines.size, 1);
      const mo2 = observers[observers.length - 1];
      assert.equal(mo2.target, idoc2);

      idoc2.body.childElementCount = 1;
      idoc2.body.textContent = 'Hello from React portal';
      mo2.cb([]);

      assert.equal(parent.childEngines.size, 2, 'child engine attaches via empty-doc observer when body is populated without load');
      assert.equal(mo2.disconnected, true);

      // Case 3: regular same-origin http(s) iframe (non-blank src attr AND non-blank href) is still skipped
      const iframe3 = {
        tagName: 'IFRAME',
        isConnected: true,
        contentWindow: { location: { href: 'https://mail.proton.me/widget' } },
        contentDocument: { documentElement: {}, body: { childElementCount: 1, textContent: 'x' }, styleSheets: [] },
        hasAttribute: () => false,
        getAttribute: (a) => (a === 'src' ? '/widget' : null),
        addEventListener: () => {},
      };
      parent._checkIframe(iframe3);
      assert.equal(parent.childEngines.size, 2, 'regular same-origin http(s) iframe continues using its own content script');
    } finally {
      globalThis.MutationObserver = prevMO;
    }
  });
});
