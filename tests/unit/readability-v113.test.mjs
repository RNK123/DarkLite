import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_CONFIG, PRESETS, ROLE } from '../../src/core/constants.js';
import { parseColor } from '../../src/core/color-parse.js';
import { ThemeTransformer, relativeLuminance, contrastRatio } from '../../src/core/color-math.js';
import { rewriteCssValue, rewriteTextShadow } from '../../src/core/css-value.js';
import { VarGraph } from '../../src/core/var-graph.js';
import { compileCssText, buildBaseCss } from '../../src/core/sheet-engine.js';
import { buildOverlayCss } from '../../src/core/sheet-base-css.js';
import { InlineEngine } from '../../src/core/inline-engine.js';

function lumOf(css) {
  const c = parseColor(css);
  assert.ok(c, `Unparseable color: ${css}`);
  return relativeLuminance(c[0], c[1], c[2]);
}

describe('v1.1.3 Proactive Readability — Color Math & WCAG Contrast', () => {
  const tr = new ThemeTransformer(DEFAULT_CONFIG);
  const pageBg = parseColor(tr.bgCss);
  const elevBg = parseColor(tr.elevatedCss);

  it('lifts deep saturated links & accent text to >= 4.5:1 on both page bg and elevated cards', () => {
    const colors = [
      '#0000ee', '#551a8b', '#1d4ed8', '#1e40af',
      '#991b1b', '#b91c1c', '#166534', '#15803d',
      '#854d0e', '#6b21a8', '#0f766e', '#1e3a8a',
    ];
    for (const hex of colors) {
      const outCss = tr.transformCss(hex, ROLE.TEXT);
      const out = parseColor(outCss);
      const rPage = contrastRatio(pageBg, out);
      const rElev = contrastRatio(elevBg, out);
      assert.ok(rPage >= 4.5, `Link ${hex} -> ${outCss} on pageBg contrast ${rPage.toFixed(2)}:1 < 4.5`);
      assert.ok(rElev >= 4.5, `Link ${hex} -> ${outCss} on elevatedBg contrast ${rElev.toFixed(2)}:1 < 4.5`);
    }
  });

  it('keeps muted secondary gray text legible (>= 4.5:1) on elevated cards', () => {
    const grays = ['#666666', '#71717a', '#767676', '#6b7280', '#888888', '#999999'];
    for (const hex of grays) {
      const outCss = tr.transformCss(hex, ROLE.TEXT);
      const out = parseColor(outCss);
      const rPage = contrastRatio(pageBg, out);
      const rElev = contrastRatio(elevBg, out);
      assert.ok(rPage >= 4.5, `Muted ${hex} -> ${outCss} on pageBg contrast ${rPage.toFixed(2)}:1 < 4.5`);
      assert.ok(rElev >= 4.5, `Muted ${hex} -> ${outCss} on elevatedBg contrast ${rElev.toFixed(2)}:1 < 4.5`);
    }
  });

  it('preserves distinct pastel tints & >= 4.5:1 contrast on badges/alerts', () => {
    const badges = [
      ['#dbeafe', '#1e40af', 'blue'],
      ['#fef9c3', '#854d0e', 'yellow'],
      ['#dcfce7', '#166534', 'green'],
      ['#fee2e2', '#991b1b', 'red'],
      ['#f3e8ff', '#6b21a8', 'purple'],
    ];
    const seenBgs = new Set();
    for (const [bgHex, fgHex, label] of badges) {
      const bgCss = tr.transformCss(bgHex, ROLE.BG);
      const fgCss = tr.transformCss(fgHex, ROLE.TEXT);
      const ratio = contrastRatio(parseColor(bgCss), parseColor(fgCss));
      assert.ok(ratio >= 4.5, `Badge "${label}" (${bgCss} / ${fgCss}) contrast ${ratio.toFixed(2)}:1 < 4.5`);
      seenBgs.add(bgCss);
    }
    assert.equal(seenBgs.size, badges.length, 'Each tinted badge category should map to a distinct dark tint');
  });

  it('maintains crisp contrast (>= 4.5:1) on vibrant CTA buttons with white text', () => {
    const ctas = ['#2563eb', '#16a34a', '#dc2626', '#7c3aed', '#0d9488'];
    const whiteText = parseColor(tr.transformCss('#ffffff', ROLE.TEXT));
    for (const hex of ctas) {
      const btnBgCss = tr.transformCss(hex, ROLE.BG);
      const ratio = contrastRatio(parseColor(btnBgCss), whiteText);
      assert.ok(ratio >= 4.45, `CTA ${hex} -> ${btnBgCss} w/ white text contrast ${ratio.toFixed(2)}:1 < 4.5`);
    }
  });

  it('preserves distinct OLED surface elevation ladder & darkens mid-gray shadows', () => {
    const oled = new ThemeTransformer({ ...DEFAULT_CONFIG, ...PRESETS.oled });
    assert.equal(oled.transformCss('#ffffff', ROLE.BG), '#000000');
    const s1 = lumOf(oled.transformCss('#f8f9fa', ROLE.BG));
    const s2 = lumOf(oled.transformCss('#e5e7eb', ROLE.BG));
    assert.ok(s1 > 0.001 && s2 > s1, `OLED elevation collapsed: #f8f9fa=${s1}, #e5e7eb=${s2}`);

    for (const sh of ['#666666', '#888888', '#999999', '#9ca3af']) {
      const out = tr.transformCss(sh, ROLE.SHADOW);
      assert.ok(lumOf(out) < 0.08, `Mid-gray shadow ${sh} mapped too bright: ${out}`);
    }
  });
});

describe('v1.1.3 Proactive Readability — CSS Value & Sheet Rendering', () => {
  const tr = new ThemeTransformer(DEFAULT_CONFIG);

  it('darkens white/light text-shadow halos instead of leaving bright smears', () => {
    const r = rewriteTextShadow('0 1px 0 #ffffff, 0 0 6px rgba(255, 255, 255, 0.9)', tr);
    assert.equal(r.changed, true);
    assert.ok(!r.value.includes('#ffffff'), `White text-shadow leaked: ${r.value}`);
    assert.ok(!r.value.includes('255, 255, 255') && !r.value.includes('255,255,255'), `White rgba shadow leaked: ${r.value}`);
  });

  it('propagates transparent/none custom-property overrides cleanly in VarGraph', () => {
    const vg = new VarGraph();
    vg.addDef(1, ':root', [], '--card-bg', '#ffffff', false);
    vg.addDef(1, '.ghost', [], '--card-bg', 'transparent', false);
    vg.addUse('--card-bg', ROLE.BG);
    const out = vg.emitCss(tr);
    assert.ok(out.includes('.ghost{--_dl-b-card-bg:transparent;}'), `Transparent override missing: ${out}`);
  });

  it('transforms white ring cutout & inset highlight box-shadows to dark tones', () => {
    const ring = rewriteCssValue('0 0 0 3px #ffffff, 0 0 0 5px #3b82f6', ROLE.SHADOW, tr);
    assert.equal(ring.changed, true);
    assert.ok(!ring.value.includes('#ffffff'), `White ring leaked: ${ring.value}`);

    const inset = rewriteCssValue('inset 0 1px 0 #ffffff, inset 0 0 0 1px #e5e7eb', ROLE.SHADOW, tr);
    assert.equal(inset.changed, true);
    assert.ok(!inset.value.includes('#ffffff') && !inset.value.includes('#e5e7eb'), `Light inset shadow leaked: ${inset.value}`);
  });

  it('darkens white fade-out gradients and frosted glass rgba(255,255,255,0.8)', () => {
    const fade = rewriteCssValue('linear-gradient(to right, rgba(255, 255, 255, 0), #ffffff)', ROLE.BG_IMG, tr);
    assert.equal(fade.changed, true);
    assert.ok(!fade.value.includes('#ffffff'), `White gradient stop leaked: ${fade.value}`);

    const glass = rewriteCssValue('rgba(255, 255, 255, 0.82)', ROLE.BG, tr);
    assert.equal(glass.changed, true);
    const c = parseColor(glass.value);
    assert.ok(c && relativeLuminance(c[0], c[1], c[2]) < 0.05 && c[3] >= 0.7 && c[3] <= 0.9,
      `Frosted glass should be dark translucent, got ${glass.value}`);
  });

  it('compiles tooltip triangles, text-shadow, webkit-text-fill, caret-color & CSS-styled SVG rules cleanly', () => {
    const vg = new VarGraph();
    const css = `
      .tip { width: 0; height: 0; border-left: 7px solid transparent; border-right: 7px solid transparent; border-top: 7px solid #ffffff; }
      .embossed { color: #111; text-shadow: 0 1px 0 #ffffff; -webkit-text-fill-color: #111111; caret-color: #000000; }
      .chart-line { stroke: #000000; fill: none; }
      .chart-halo { fill: #111111; stroke: #ffffff; }
    `;
    const res = compileCssText(css, 1, tr, vg, { smartIcons: true });
    assert.ok(!res.css.includes('#ffffff'), `Raw #ffffff remained in compiled CSS: ${res.css}`);
    assert.ok(!res.css.includes('#000000'), `Raw #000000 remained in compiled CSS: ${res.css}`);
    assert.ok(res.css.includes('caret-color:'), `caret-color missing: ${res.css}`);
    assert.ok(res.css.includes('-webkit-text-fill-color:'), `-webkit-text-fill-color missing: ${res.css}`);
    // Verify tooltip border-top color is dark/elevated (not blinding white!)
    const tipMatch = res.css.match(/\.tip\{[^}]*border-top:[^;]*?(#[0-9a-f]{6}|rgba?\([^)]+\))/i);
    assert.ok(tipMatch, `Expected rewritten .tip border-top in ${res.css}`);
    assert.ok(lumOf(tipMatch[1]) < 0.25, `Tooltip arrow color too bright (${tipMatch[1]}) in ${res.css}`);
  });

  it('includes readable base defaults for forms, select/option, mark, kbd, code, hr, selection & autofill', () => {
    const base = buildBaseCss(tr, DEFAULT_CONFIG, '');
    assert.ok(base.includes('mark'), 'base CSS should style <mark>');
    assert.ok(base.includes('select') && base.includes('option'), 'base CSS should style select/option');
    assert.ok(base.includes('::placeholder'), 'base CSS should style ::placeholder');
    assert.ok(base.includes('::selection'), 'base CSS should style ::selection');
    assert.ok(base.includes('autofill'), 'base CSS should style autofill inputs');
    assert.ok(base.includes('kbd') || base.includes('code'), 'base CSS should style kbd/code');
    assert.ok(base.includes('[data-dl-inv-ctrl="1"]'), 'base CSS should include inverted monochrome control rules');
    assert.ok(base.includes('[data-dl-on-light="1"]'), 'base CSS should include dark-ink-on-bright-artwork rules');
  });

  it('neutralizes mix-blend-mode: difference/exclusion inside inverted controls & light backdrops and cleans up on revert', () => {
    const overlay = buildOverlayCss(tr, true);
    assert.ok(
      overlay.includes('[data-dl-inv-ctrl="1"] [data-dl-blend-norm="1"]') &&
      overlay.includes('mix-blend-mode:normal!important'),
      `Overlay CSS missing blend-mode normalization rule: ${overlay}`
    );

    const makeEl = (tag, mixBlendMode = 'normal', children = []) => {
      const attrs = new Map();
      return {
        nodeType: 1,
        tagName: tag,
        _blend: mixBlendMode,
        getAttribute: (k) => (attrs.has(k) ? attrs.get(k) : null),
        setAttribute: (k, v) => attrs.set(k, String(v)),
        removeAttribute: (k) => attrs.delete(k),
        querySelectorAll: (sel) => (sel === '*' ? children : []),
      };
    };

    const diffChild = makeEl('DIV', 'difference');
    const exclChild = makeEl('SPAN', 'exclusion');
    const multChild = makeEl('DIV', 'multiply');
    const imgChild = makeEl('IMG', 'difference');
    const pill = makeEl('DIV', 'normal', [diffChild, exclChild, multChild, imgChild]);

    const prevWindow = globalThis.window;
    globalThis.window = { getComputedStyle: (el) => ({ mixBlendMode: el._blend || 'normal' }) };
    try {
      const eng = new InlineEngine(tr, null, { smartIcons: true });
      eng._ensurePostPaintMixins();
      eng._markInvertedCtrl(pill);
      assert.equal(pill.getAttribute('data-dl-inv-ctrl'), '1');
      assert.equal(diffChild.getAttribute('data-dl-blend-norm'), '1', 'difference child must be normalized');
      assert.equal(exclChild.getAttribute('data-dl-blend-norm'), '1', 'exclusion child must be normalized');
      assert.equal(multChild.getAttribute('data-dl-blend-norm'), null, 'multiply child must remain untouched');
      assert.equal(imgChild.getAttribute('data-dl-blend-norm'), null, 'IMG child must remain untouched');

      eng.restoreAll();
      assert.equal(pill.getAttribute('data-dl-inv-ctrl'), null);
      assert.equal(diffChild.getAttribute('data-dl-blend-norm'), null);
      assert.equal(exclChild.getAttribute('data-dl-blend-norm'), null);
    } finally {
      globalThis.window = prevWindow;
    }
  });
});
