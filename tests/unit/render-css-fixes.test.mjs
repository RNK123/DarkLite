import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { ROLE } from '../../src/core/constants.js';
import { ThemeTransformer } from '../../src/core/color-math.js';
import { VarGraph } from '../../src/core/var-graph.js';
import { parseColor } from '../../src/core/color-parse.js';
import { rewriteCssValue } from '../../src/core/css-value.js';
import {
  compileCssText,
  compileCssomSheet,
} from '../../src/core/sheet-engine.js';
import { isNonCardShadowSelector } from '../../src/core/sheet-decl.js';
import { trimImpEnd, rewriteDeclaration } from '../../src/core/sheet-decl.js';

describe('Phase 2 — New CSS compiler rendering & RETHEME_MS fixes', () => {
  const tr = new ThemeTransformer({ bgColor: '#181a1b', textColor: '#e8e6e3' });

  it('css-value.js: ultra-faint drop shadow rgba(37,38,94,0.06) skips synthetic 0 0 0 1px rim, while alpha 0.08 still gets synthetic rim', () => {
    const ultra = rewriteCssValue(
      '0 4px 12px rgba(37,38,94,0.06)',
      ROLE.SHADOW,
      tr,
    );
    assert.ok(!ultra.value.includes('0 0 0 1px'), `Ultra-faint shadow should skip rim, got: ${ultra.value}`);

    const a008 = rewriteCssValue(
      '0 4px 12px rgba(0,0,0,0.08)',
      ROLE.SHADOW,
      tr,
    );
    assert.ok(a008.value.includes('0 0 0 1px'), `Alpha 0.08 shadow should get rim, got: ${a008.value}`);

    // sanity: ensure parseColor reads the ultra faint alpha as <= 0.07
    const ultraRgba = parseColor('rgba(37,38,94,0.06)');
    assert.ok(ultraRgba[3] <= 0.07, `Expected ultra faint alpha ~0.06, got ${ultraRgba[3]}`);
  });

  it('sheet-decl.js: isNonCardShadowSelector matches landmark class/id selectors but not card-like selectors', () => {
    const yes = [
      '.main-nav--fixed',
      '.site-header',
      '.styles_header__ksTYs',
      '#banner',
      '.navbar',
      '.topbar',
    ];
    for (const sel of yes) {
      assert.equal(
        isNonCardShadowSelector(sel),
        true,
        `Expected true for selector ${sel}`,
      );
    }

    const no = [
      '.card',
      '.modal',
      '.header-card',
      '.banner-dialog',
    ];
    for (const sel of no) {
      assert.equal(
        isNonCardShadowSelector(sel),
        false,
        `Expected false for selector ${sel}`,
      );
    }
  });

  it('sheet-text.js & sheet-engine.js: cross-rule border+shadow skips synthetic 0 0 0 1px rim in both compileCssText and compileCssomSheet', () => {
    const cssText = `
      .ui.segment { border: 1px solid rgba(34,36,38,0.15); }
      .ui.raised.segment { box-shadow: 0 2px 4px 0 rgba(34,36,38,0.12), 0 2px 10px 0 rgba(34,36,38,0.15); }
      #content { border: 1px solid #ccc; }
      .sidebar_card, #content, #banner { box-shadow: 0 0 3px 1px rgba(0,0,0,0.2); }
    `;
    const vg1 = new VarGraph();
    const resText = compileCssText(cssText, 1, tr, vg1, { smartIcons: true });
    assert.ok(!resText.css.includes('0 0 0 1px'), `Expected compileCssText to skip synthetic rim, got: ${resText.css}`);

    const makeStyle = (entries) => {
      const map = new Map(entries.map((e) => [e[0], e]));
      const st = { length: entries.length, getPropertyValue: (p) => map.get(p)?.[1] ?? '', getPropertyPriority: (p) => map.get(p)?.[2] ?? '' };
      entries.forEach((e, i) => { st[i] = e[0]; });
      return st;
    };
    const sheet = {
      cssRules: [
        { type: 1, selectorText: '.ui.segment', style: makeStyle([['border-top-style', 'solid'], ['border-top-width', '1px'], ['border-top-color', 'rgba(34,36,38,0.15)']]) },
        { type: 1, selectorText: '.ui.raised.segment', style: makeStyle([['box-shadow', '0 2px 4px 0 rgba(34,36,38,0.12), 0 2px 10px 0 rgba(34,36,38,0.15)']]) },
        { type: 1, selectorText: '#content', style: makeStyle([['border-top-style', 'solid'], ['border-top-width', '1px'], ['border-top-color', '#ccc']]) },
        { type: 1, selectorText: '.sidebar_card, #content, #banner', style: makeStyle([['box-shadow', '0 0 3px 1px rgba(0,0,0,0.2)']]) },
      ],
    };
    const resOm = compileCssomSheet(sheet, 1, tr, new VarGraph(), { smartIcons: true });
    assert.ok(!resOm.css.includes('0 0 0 1px'), `Expected compileCssomSheet to skip synthetic rim, got: ${resOm.css}`);
  });

  it('sheet-engine.js: CSSOM rule with partial solid border (border-top-style solid, border-top-width 4px, border-left-style none) + box-shadow skips synthetic rim', () => {
    const entries = [['border-top-style', 'solid'], ['border-top-width', '4px'], ['border-left-style', 'none'], ['box-shadow', '0 2px 8px rgba(0,0,0,0.15)']];
    const map = new Map(entries.map((e) => [e[0], e]));
    const st = { length: entries.length, getPropertyValue: (p) => map.get(p)?.[1] ?? '', getPropertyPriority: () => '' };
    entries.forEach((e, i) => { st[i] = e[0]; });
    const res = compileCssomSheet({ cssRules: [{ type: 1, selectorText: '.partial-border', style: st }] }, 1, tr, new VarGraph(), { smartIcons: true });
    assert.ok(!res.css.includes('0 0 0 1px'), `Expected partial-border + shadow to skip synthetic rim, got: ${res.css}`);
  });

  it('sheet-text.js & sheet-engine.js: Tailwind .bg-gradient-to-r + .bg-clip-text split emits --_dl-b-tw-gradient-stops:var(--_dl-t-tw-gradient-stops, var(--tw-gradient-stops)) on .bg-clip-text and lifts dark gradient text stops via VarGraph role registration', () => {
    const vg = new VarGraph();
    const css = `
      .from-indigo-500 { --tw-gradient-from: #373fbc; --tw-gradient-stops: var(--tw-gradient-from), #1c4f7a; }
      .bg-gradient-to-r { background-image: linear-gradient(to right, var(--tw-gradient-stops)); }
      .bg-clip-text { -webkit-background-clip: text; background-clip: text; color: transparent; }
    `;
    const res = compileCssText(css, 1, tr, vg, { smartIcons: true });
    assert.match(res.css, /--_dl-b-tw-gradient-stops:var\(--_dl-t-tw-gradient-stops,\s*var\(--tw-gradient-stops\)\)/);
    const emitted = vg.emitCss(tr);
    assert.match(emitted, /--_dl-t-tw-gradient-stops\s*:/, `Expected VarGraph to emit --_dl-t-tw-gradient-stops, got: ${emitted}`);
    assert.match(emitted, /--_dl-t-tw-gradient-from\s*:/, `Expected VarGraph to lift --tw-gradient-from for text role, got: ${emitted}`);
  });

  it('sheet-decl.js: trimImpEnd handles trailing whitespace after !important; rewriteDeclaration suppresses border-image-source:none when seen.bgImg is false', () => {
    const raw = 'rgb(255, 255, 255) !important   ';
    const nve = trimImpEnd(raw, 0, raw.length);
    assert.equal(raw.slice(0, nve), 'rgb(255, 255, 255)');
    const suppressed = rewriteDeclaration('border-image-source', 'none', false, tr, null, null, 0, { bgImg: false });
    assert.equal(suppressed, '', `Expected border-image-source:none to be suppressed when seen.bgImg is false, got: ${suppressed}`);
  });

  it('color-math.js: ThemeTransformer with sepia:10, brightness:108, contrast:106 (hasPostFilter=true) enforces WCAG AA contrast (>=4.5) on dark chromatic text via analytical OKLab jump', () => {
    const strictTr = new ThemeTransformer({
      bgColor: '#0f1112',
      textColor: '#e8e6e3',
      // The following keys are expected by the engine; if the constructor ignores them, the contrast assertion will still catch regressions.
      sepia: 10,
      brightness: 108,
      contrast: 106,
      hasPostFilter: true,
    });

    const samples = ['#1c4f7a', '#373fbc', '#0066cc'];
    for (const fg of samples) {
      const out = strictTr.transformCss(fg, ROLE.TEXT);

      // Compute output contrast against background luminance used by ThemeTransformer.
      const rgb = strictTr.parseCssRgba?.(out) ?? parseColor(out);
      const r = rgb[0], g = rgb[1], b = rgb[2];
      const lumFg = (r * 0.2126 + g * 0.7152 + b * 0.0722) / 255;
      const ratio = (Math.max(lumFg, strictTr.bgLum) + 0.05) / (Math.min(lumFg, strictTr.bgLum) + 0.05);

      assert.ok(
        ratio >= 4.5,
        `Expected WCAG AA contrast >= 4.5 for ${fg} -> ${out}, got ratio ${ratio}`,
      );
    }
  });
});
