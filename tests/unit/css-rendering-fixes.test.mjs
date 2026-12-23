import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { ROLE } from '../../src/core/constants.js';
const THEME = { mode: 'dynamic', brightness: 100, contrast: 100, sepia: 0, grayscale: 0, smartIcons: true };
import { parseColor, relativeLuminance } from '../../src/core/color-parse.js';
import { ThemeTransformer, rgb255ToOklab } from '../../src/core/color-math.js';
import { rewriteCssValue } from '../../src/core/css-value.js';
import { stripInlineComments } from '../../src/core/css-text-parser.js';
import { VarGraph } from '../../src/core/var-graph.js';
import { rewriteDeclaration } from '../../src/core/sheet-decl.js';
import { compileCssText } from '../../src/core/sheet-text.js';
import { buildBaseCss, getSiteFixCss } from '../../src/core/sheet-base-css.js';
import { appendMediaBlendReset } from '../../src/core/sheet-blend.js';

const tr = new ThemeTransformer(THEME);

describe('Phase-2 CSS/color rendering fixes', () => {
  it('1. parses CSS Color 4 system colors (Canvas, CanvasText, AccentColor, SelectedItem)', () => {
    assert.deepEqual(parseColor('Canvas'), [255, 255, 255, 1]);
    assert.deepEqual(parseColor('CanvasText'), [0, 0, 0, 1]);
    assert.deepEqual(parseColor('AccentColor'), [0, 120, 215, 1]);
    assert.deepEqual(parseColor('AccentColorText'), [255, 255, 255, 1]);
    assert.deepEqual(parseColor('SelectedItem'), [0, 120, 215, 1]);
    assert.deepEqual(parseColor('SelectedItemText'), [255, 255, 255, 1]);
  });

  it('2. interpolates color-mix() in oklab, oklch (hue arcs), hsl, and display-p3, and handles mixed-case Var()/Light-Dark()', () => {
    const srgbMix = parseColor('color-mix(in srgb, #ff0000, #0000ff)');
    const oklabMix = parseColor('color-mix(in oklab, #ff0000, #0000ff)');
    const oklchShort = parseColor('color-mix(in oklch shorter hue, #ff0000, #0000ff)');
    const oklchLong = parseColor('color-mix(in oklch longer hue, #ff0000, #0000ff)');
    const hslInc = parseColor('color-mix(in hsl increasing hue, #ff0000, #00ff00)');
    const hslDec = parseColor('color-mix(in hsl decreasing hue, #ff0000, #00ff00)');
    const p3Mix = parseColor('color-mix(in display-p3, #ff0000, #00ff00)');
    assert.ok(oklabMix && oklchShort && oklchLong && hslInc && hslDec && p3Mix);
    assert.notDeepEqual(oklabMix.slice(0, 3).map(Math.round), srgbMix.slice(0, 3).map(Math.round));
    assert.notDeepEqual(oklchShort.slice(0, 3).map(Math.round), oklchLong.slice(0, 3).map(Math.round));
    assert.notDeepEqual(hslInc.slice(0, 3).map(Math.round), hslDec.slice(0, 3).map(Math.round));

    // Achromatic + longer hue must keep the chromatic hue (never spin 180°)
    const oklchAchShort = parseColor('color-mix(in oklch shorter hue, #ff0000, #ffffff)');
    const oklchAchLong = parseColor('color-mix(in oklch longer hue, #ff0000, #ffffff)');
    assert.deepEqual(oklchAchLong.slice(0, 3).map(Math.round), oklchAchShort.slice(0, 3).map(Math.round));
    const hslAchShort = parseColor('color-mix(in hsl shorter hue, #ff0000, #808080)');
    const hslAchLong = parseColor('color-mix(in hsl longer hue, #ff0000, #808080)');
    assert.deepEqual(hslAchLong.slice(0, 3).map(Math.round), hslAchShort.slice(0, 3).map(Math.round));

    const used = [];
    const rw = rewriteCssValue('color-mix(in oklab, Var(--bg), Light-Dark(#fff, #eee))', ROLE.BG, tr, (v) => used.push(v));
    assert.equal(rw.changed, true);
    assert.ok(used.includes('--bg'), 'mixed-case Var() inside color-mix() must be tracked');
  });

  it('3. guards relative color syntax lightness-inverting calc(1 - l) / calc(100% - l) from double-inversion', () => {
    const invOklch = rewriteCssValue('oklch(from #ffffff calc(1 - l) c h)', ROLE.BG, tr);
    assert.equal(invOklch.changed, false);
    const invHsl = rewriteCssValue('hsl(from #ffffff h s calc(100% - l))', ROLE.BG, tr);
    assert.equal(invHsl.changed, false);
    const relOklchLit = rewriteCssValue('oklch(from var(--ds-gray-200) 0.94 c h)', ROLE.BG, tr);
    assert.equal(relOklchLit.changed, true);
    assert.ok(!relOklchLit.value.includes('0.94'), `expected literal 0.94 lightness to be darkened, got: ${relOklchLit.value}`);
    const relOklchText = rewriteCssValue('oklch(from var(--ds-gray-900) 0.15 c h)', ROLE.TEXT, tr);
    assert.equal(relOklchText.changed, true);
    assert.ok(!relOklchText.value.includes('0.15'), `expected literal 0.15 text lightness to be lifted, got: ${relOklchText.value}`);
    const normalRel = rewriteCssValue('rgb(from #ffffff r g b / 0.5)', ROLE.BG, tr);
    assert.equal(normalRel.changed, true);
    assert.ok(!normalRel.value.includes('#ffffff'));
  });

  it('4. keeps invisible #fff borders at bgL while keeping visible light borders (#e5e5e5) separated above bgL', () => {
    const w = tr.transformRgba(255, 255, 255, 1, ROLE.BORDER);
    const g = tr.transformRgba(229, 229, 229, 1, ROLE.BORDER);
    const [wL] = rgb255ToOklab(w[0], w[1], w[2]);
    const [gL] = rgb255ToOklab(g[0], g[1], g[2]);
    assert.ok(Math.abs(wL - tr.bgL) < 0.01, `expected invisible #fff border L (${wL}) ~= bgL (${tr.bgL})`);
    assert.ok(gL >= tr.bgL + 0.05, `expected visible #e5e5e5 border L (${gL}) >= bgL + 0.05 (${tr.bgL + 0.05})`);
  });

  it('5. sheet-text.js preserves overriding background-* longhands after rewritten background: shorthand', () => {
    const css = '.hero { background: linear-gradient(#fff, #eee) no-repeat; background-size: cover; background-position: center; background-repeat: repeat-x; }';
    const { css: out } = compileCssText(css, 1, tr, new VarGraph());
    assert.ok(out.includes('background-size:cover;'), `missing background-size in: ${out}`);
    assert.ok(out.includes('background-position:center;'), `missing background-position in: ${out}`);
    assert.ok(out.includes('background-repeat:repeat-x;'), `missing background-repeat in: ${out}`);
  });

  it('6. COLOR_JUMP_RE catches standalone color-scheme: light rules in compileCssText', () => {
    const { css: out } = compileCssText('.box { color-scheme: light; }', 1, tr, new VarGraph());
    assert.ok(out.includes('color-scheme:dark;'), `expected color-scheme:dark in: ${out}`);
  });

  it('7. stripInlineComments() is quote- and url()-aware', () => {
    assert.equal(stripInlineComments('content: "/* keep */" /* drop */'), 'content: "/* keep */" ');
    assert.equal(stripInlineComments("content: '/* keep */'"), "content: '/* keep */'");
    assert.equal(
      stripInlineComments('background-image: url(data:image/svg+xml,/*keep*/) /* drop */'),
      'background-image: url(data:image/svg+xml,/*keep*/) '
    );
    assert.equal(
      stripInlineComments('background-image: url(foo\\)/*keep*/) /* drop */'),
      'background-image: url(foo\\)/*keep*/) '
    );
  });

  it('8. light-dark() rewrites nested light-dark(), system colors, and bright un-darkened dark branches', () => {
    const brightBg = rewriteCssValue('light-dark(#fff, #eeeeee)', ROLE.BG, tr);
    assert.equal(brightBg.changed, true);
    const parsedBright = parseColor(brightBg.value);
    assert.ok(parsedBright && relativeLuminance(parsedBright[0], parsedBright[1], parsedBright[2]) < 0.2);

    const alreadyDark = rewriteCssValue('light-dark(#fff, #111111)', ROLE.BG, tr);
    assert.equal(alreadyDark.value, '#111111');

    const sysText = rewriteCssValue('light-dark(Canvas, CanvasText)', ROLE.TEXT, tr);
    const parsedSysText = parseColor(sysText.value);
    assert.ok(parsedSysText && relativeLuminance(parsedSysText[0], parsedSysText[1], parsedSysText[2]) > 0.35);

    const nested = rewriteCssValue('light-dark(#fff, light-dark(#eee, #1a1a1a))', ROLE.BG, tr);
    assert.equal(nested.value, '#1a1a1a');
  });

  it('9. var-graph.js allows @layer-wrapped :root defs in getSingleRootDef and extends WRAPPED_VAR_RE', () => {
    const vg = new VarGraph();
    vg.addDef(1, ':root', ['@layer theme'], '--tw-bg', '255 255 255', false);
    assert.equal(vg.getSingleRootDef('--tw-bg'), '255 255 255');

    vg.addDef(1, ':root', ['@media (min-width: 640px)'], '--mq-bg', '255 255 255', false);
    assert.equal(vg.getSingleRootDef('--mq-bg'), null);

    vg.addDef(1, ':root', [], '--c', '0.9 0.05 240', false);
    vg.addDef(1, ':root', [], '--derived', 'oklab(var(--c))', false);
    vg.addUse('--derived', ROLE.BG);
    vg.propagate();
    assert.ok((vg.roles.get('--c') || 0) !== 0, 'oklab(var(--c)) dependency should propagate');
  });

  it('10. sheet-decl.js cacheTag=4 alpha gradients, sheet-base-css.js selection/scrollbar/autofill/HN, and sheet-blend.js background-blend-mode', () => {
    const declHex8 = rewriteDeclaration('background', 'linear-gradient(to bottom, #ffffff00, #ffffff)', false, tr, null, null, 0, { bg: true });
    assert.ok(declHex8 && declHex8.includes('background-color:transparent;'), `expected background-color:transparent in: ${declHex8}`);

    const declMix = rewriteDeclaration('background', 'linear-gradient(to bottom, color-mix(in srgb, #fff 50%, transparent), #fff)', false, tr, null, null, 0, { bg: true });
    assert.ok(declMix && declMix.includes('background-color:transparent;'), `expected background-color:transparent in: ${declMix}`);

    const baseCss = buildBaseCss(tr, THEME);
    assert.ok(baseCss.includes(':where(:root){scrollbar-color:'), 'expected :where(:root) scrollbar-color');
    assert.ok(baseCss.includes('accent-color:'), 'expected accent-color');
    assert.ok(baseCss.includes('0 0 0 1000px ' + tr.surfaceCss + ' inset!important'), 'autofill box-shadow must keep !important to prevent unreadable pale-blue autofill bg');

    const hnCss = getSiteFixCss('news.ycombinator.com');
    assert.ok(hnCss && hnCss.includes('.pagetop'), 'HN site fix should include .pagetop for contrast');

    assert.equal(appendMediaBlendReset('multiply', false, '.card', '.card', false, [], 'background-blend-mode'), 'background-blend-mode:normal;');
    const { css: blendOut } = compileCssText('.card { background-blend-mode: multiply; }', 1, tr, new VarGraph());
    assert.ok(blendOut.includes('background-blend-mode:normal;'), `expected background-blend-mode:normal in: ${blendOut}`);
  });
});
