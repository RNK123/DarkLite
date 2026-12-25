import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { ThemeTransformer } from '../../src/core/color-math.js';
import { parseColor, relativeLuminance } from '../../src/core/color-parse.js';
import { ROLE } from '../../src/core/constants.js';
import { rewriteCssValue } from '../../src/core/css-value.js';
import { compileCssText } from '../../src/core/sheet-text.js';
import { compileCssomSheet } from '../../src/core/sheet-engine.js';
import { buildBaseCss, buildBasePaletteVarsCss } from '../../src/core/sheet-base-css.js';
import { VarGraph } from '../../src/core/var-graph.js';

const THEME = { mode: 'dynamic', brightness: 100, contrast: 100, sepia: 0, grayscale: 0, smartIcons: true };
const tr = new ThemeTransformer(THEME);

function makeStyleDecl(entries) {
  const map = new Map(entries.map(([k, v, imp]) => [k, { v, imp: !!imp }]));
  const keys = [...map.keys()];
  const decl = {
    length: keys.length,
    getPropertyValue: (k) => (map.has(k) ? map.get(k).v : ''),
    getPropertyPriority: (k) => (map.has(k) && map.get(k).imp ? 'important' : ''),
    cssText: entries.map(([k, v, imp]) => `${k}:${v}${imp ? '!important' : ''}`).join(';'),
  };
  keys.forEach((k, i) => { decl[i] = k; });
  return decl;
}

function makeStyleRule(selectorText, entries) {
  return { type: 1, selectorText, style: makeStyleDecl(entries), cssRules: [] };
}

describe('Phase 2 CSS Compiler & Rendering antifragile regressions', () => {
  it('1. Tailwind v4 / Supabase @layer + separate-channel oklch(var(--surface) ...)', () => {
    const css = [
      '@layer properties, theme, base, utilities;',
      '@layer theme { :root { --surface: .995; --chroma: 0; --surface-hue: 337.5; --background: oklch(var(--surface) calc(var(--chroma) * .5) var(--surface-hue)); } .dark { --surface: .17; } }',
      '@layer base { body { background-color: var(--background); } }',
    ].join('\n');
    const vg = new VarGraph();
    const { css: out } = compileCssText(css, 1, tr, vg);
    const vcss = vg.emitCss(tr);
    assert.ok(out.includes('var(--_dl-b-background, var(--background))'), `body bg rewrite: ${out}`);
    assert.ok(vcss.includes('--_dl-b-background:oklch(var(--_dl-ob-surface, var(--surface))'), `var rewrite: ${vcss}`);
    const matches = [...vcss.matchAll(/--_dl-ob-surface:([0-9.]+)/g)].map((m) => parseFloat(m[1]));
    assert.ok(matches.length >= 1, `expected --_dl-ob-surface in: ${vcss}`);
    assert.ok(matches[0] < 0.35, `light .995 surface must darken (<0.35), got ${matches[0]}`);
  });

  it('2. Bulma v1 separate-channel HSL rewrites ONLY -l lightness vars without polluting -h/-s', () => {
    const css = [
      ':root { --bulma-scheme-h: 221deg; --bulma-scheme-s: 14%; --bulma-scheme-main-l: 100%; --bulma-text-l: 21%;',
      '--bulma-scheme-main: hsl(var(--bulma-scheme-h), var(--bulma-scheme-s), var(--bulma-scheme-main-l));',
      '--bulma-text: hsla(var(--bulma-scheme-h), var(--bulma-scheme-s), var(--bulma-text-l), 1); }',
      'html { background-color: var(--bulma-scheme-main); }',
      '.bd-nav-item { color: var(--bulma-text); }',
    ].join('\n');
    const vg = new VarGraph();
    compileCssText(css, 1, tr, vg);
    const vcss = vg.emitCss(tr);
    assert.ok(vcss.includes('--_dl-hb-bulma-scheme-main-l:'), `missing dark bg L var: ${vcss}`);
    assert.ok(vcss.includes('--_dl-ht-bulma-text-l:'), `missing light text L var: ${vcss}`);
    assert.ok(!/--_dl-[a-z]+-bulma-scheme-h\b/.test(vcss), `must not emit bogus -h shadow var: ${vcss}`);
    assert.ok(!/--_dl-[a-z]+-bulma-scheme-s\b/.test(vcss), `must not emit bogus -s shadow var: ${vcss}`);
    const bgL = parseFloat(vcss.match(/--_dl-hb-bulma-scheme-main-l:([0-9.]+)%/)[1]);
    const txtL = parseFloat(vcss.match(/--_dl-ht-bulma-text-l:([0-9.]+)%/)[1]);
    assert.ok(bgL < 20, `100% bg L must darken (<20%), got ${bgL}%`);
    assert.ok(txtL > 65, `21% text L must lift (>65%), got ${txtL}%`);
  });

  it('3. Anonymous @layer { ... } blocks are NEVER merged (text, CSSOM, VarGraph)', () => {
    const css = '@layer { .a { color: #111111; } } @layer { .b { color: #222222; } } @layer utils { .c { color: #111111; } } @layer utils { .d { color: #222222; } }';
    const { css: out } = compileCssText(css, 1, tr, new VarGraph());
    assert.equal((out.match(/@layer\{/g) || []).length, 2, `two anonymous @layer blocks must stay separate: ${out}`);
    assert.equal((out.match(/@layer utils\{/g) || []).length, 1, `adjacent named @layer utils should merge: ${out}`);

    const anon1 = Object.assign(Object.create({ constructor: { name: 'CSSLayerBlockRule' } }), { type: 0, name: '', cssRules: [makeStyleRule('.a', [['color', '#111111']])] });
    const anon2 = Object.assign(Object.create({ constructor: { name: 'CSSLayerBlockRule' } }), { type: 0, name: '', cssRules: [makeStyleRule('.b', [['color', '#222222']])] });
    const sheetRes = compileCssomSheet({ cssRules: [anon1, anon2], media: { mediaText: '' } }, 1, tr, new VarGraph());
    assert.equal((sheetRes.css.match(/@layer\{/g) || []).length, 2, `CSSOM anonymous @layer blocks must stay separate: ${sheetRes.css}`);

    const vg = new VarGraph();
    vg.addDef(1, '.a', ['@layer'], '--c1', '#111111', false);
    vg.addDef(1, '.b', ['@layer'], '--c2', '#222222', false);
    vg.addUse('--c1', ROLE.TEXT);
    vg.addUse('--c2', ROLE.TEXT);
    const vcss = vg.emitCss(tr);
    assert.equal((vcss.match(/@layer\{/g) || []).length, 2, `VarGraph anonymous @layer blocks must stay separate: ${vcss}`);
  });

  it('4. Prelude-less implicit @scope stamps data-dl-scope when ownerNode.parentElement exists and drops on HEAD', () => {
    const attrs = new Map();
    const cardParent = { tagName: 'DIV', getAttribute: (k) => attrs.get(k) || null, setAttribute: (k, v) => attrs.set(k, v) };
    const scopeRule = Object.assign(Object.create({ constructor: { name: 'CSSScopeRule' } }), {
      type: 0, start: '', end: '', cssRules: [makeStyleRule('.card', [['background-color', '#ffffff']])],
    });
    const resScoped = compileCssomSheet({ cssRules: [scopeRule], ownerNode: { parentElement: cardParent }, media: { mediaText: '' } }, 7, tr, new VarGraph());
    assert.equal(attrs.get('data-dl-scope'), 's7');
    assert.ok(resScoped.css.includes('@scope ([data-dl-scope="s7"]){'), `expected stamped @scope: ${resScoped.css}`);

    const headRes = compileCssomSheet({ cssRules: [scopeRule], ownerNode: { parentElement: { tagName: 'HEAD' } }, media: { mediaText: '' } }, 8, tr, new VarGraph());
    assert.equal(headRes.css, '', 'prelude-less @scope in <head> must be skipped to prevent global leak');

    const textRes = compileCssText('@scope { .card { background-color: #ffffff; } }', 1, tr, new VarGraph(), { scopeAttr: 'data-dl-scope="s1"' });
    assert.ok(textRes.css.includes('@scope ([data-dl-scope="s1"]){'), `expected text scopeAttr: ${textRes.css}`);
  });

  it('5. Print media filtering (@media print, @media screen, print, nested, and arbitrary @import order)', () => {
    const css = [
      '@import url("a.css") supports(display: grid) layer(base) screen, print;',
      '@media print { .p { background-color: #ffffff; } }',
      '@media screen, print { .sp { background-color: #ffffff; } }',
      '.wrap { @media print { color: #000000; } @media screen, print { background-color: #ffffff; } }',
    ].join('\n');
    const res = compileCssText(css, 'https://example.com/', tr, new VarGraph());
    assert.ok(!res.css.includes('print'), `print must never leak into delta CSS: ${res.css}`);
    assert.ok(!res.css.includes('.p{'), `print-only rule must be dropped: ${res.css}`);
    assert.ok(res.css.includes('@media screen{.sp{'), `screen branch must remain: ${res.css}`);
    assert.equal(res.crossOriginImports.length, 1);
    assert.deepEqual(res.crossOriginImports[0].wrappers, ['@supports (display: grid)', '@layer base', '@media screen']);

    const printRule = { type: 4, conditionText: 'print', cssRules: [makeStyleRule('.p', [['background-color', '#ffffff']])] };
    const spRule = { type: 4, conditionText: 'screen, print', cssRules: [makeStyleRule('.sp', [['background-color', '#ffffff']])] };
    const cssomRes = compileCssomSheet({ cssRules: [printRule, spRule], media: { mediaText: '' } }, 1, tr, new VarGraph());
    assert.ok(!cssomRes.css.includes('print'), `CSSOM print must be stripped: ${cssomRes.css}`);
    assert.ok(cssomRes.css.includes('@media screen{.sp{'), `CSSOM screen branch kept: ${cssomRes.css}`);
  });

  it('6. light-dark() preserves vivid identical CTA surface while darkening neutrals and rewriting vars', () => {
    const yellowCta = rewriteCssValue('light-dark(#fde047, #fde047)', ROLE.BG, tr);
    assert.equal(yellowCta.value, '#fde047');

    const whiteBg = rewriteCssValue('light-dark(#ffffff, #ffffff)', ROLE.BG, tr);
    const pW = parseColor(whiteBg.value);
    assert.ok(pW && relativeLuminance(pW[0], pW[1], pW[2]) < 0.2, `neutral white must darken: ${whiteBg.value}`);

    const lightGrayBg = rewriteCssValue('light-dark(#ffffff, #eeeeee)', ROLE.BG, tr);
    const pG = parseColor(lightGrayBg.value);
    assert.ok(pG && relativeLuminance(pG[0], pG[1], pG[2]) < 0.2, `light gray dark branch must darken: ${lightGrayBg.value}`);

    const blackText = rewriteCssValue('light-dark(#000000, #000000)', ROLE.TEXT, tr);
    const pT = parseColor(blackText.value);
    assert.ok(pT && relativeLuminance(pT[0], pT[1], pT[2]) > 0.4, `black text must lighten: ${blackText.value}`);

    const uses = [];
    const dyn = rewriteCssValue('light-dark(var(--a), var(--b))', ROLE.TEXT, tr, (n, r) => uses.push([n, r]));
    assert.ok(dyn.value.includes('--_dl-t-b'), `dark-branch var must rewrite: ${dyn.value}`);
    assert.deepEqual(uses, [['--b', ROLE.TEXT]]);
  });

  it('7. ::selection foreground contrast works when usePaletteVars: true', () => {
    const brightSelTr = new ThemeTransformer(THEME);
    brightSelTr.selBgCss = '#fde047';
    const varsCss = buildBasePaletteVarsCss(brightSelTr);
    assert.ok(varsCss.includes('--_dl-sel-fg:#111315;'), `bright selBg must emit dark selFg var: ${varsCss}`);
    const baseCss = buildBaseCss(brightSelTr, THEME, '', '', false, false, '', { usePaletteVars: true });
    assert.ok(baseCss.includes(':where(::selection){background-color:var(--_dl-sel);color:var(--_dl-sel-fg, #111315);}'), `selection contrast: ${baseCss}`);
  });

  it('8. background-blend-mode: multiply resets in CSSOM compileStyleSheet', () => {
    const sheet = { cssRules: [makeStyleRule('.hero', [['background-blend-mode', 'multiply']])], media: { mediaText: '' } };
    const { css } = compileCssomSheet(sheet, 1, tr, new VarGraph());
    assert.ok(css.includes('background-blend-mode:normal;'), `expected blend reset in CSSOM: ${css}`);
  });

  it('9. image-set() and -webkit-image-set() recurse into gradients and SVG data URIs', () => {
    const r1 = rewriteCssValue('image-set(linear-gradient(#ffffff, #eeeeee) 1x, linear-gradient(#f5f5f5, #dddddd) 2x)', ROLE.BG_IMG, tr);
    assert.equal(r1.changed, true);
    assert.ok(!r1.value.includes('#ffffff') && r1.value.startsWith('image-set('), `rewritten image-set: ${r1.value}`);

    const r2 = rewriteCssValue('-webkit-image-set(linear-gradient(#ffffff, #eeeeee) 1x)', ROLE.BG_IMG, tr);
    assert.equal(r2.changed, true);
    assert.ok(r2.value.startsWith('-webkit-image-set(') && !r2.value.includes('#ffffff'));
  });

  it('10. Modern CSS Color 5: relative colors (oklch/lch/lab/hsl/rgb from ...) and constant calc()', () => {
    const rOklch = rewriteCssValue('oklch(from #ffffff 0.95 c h)', ROLE.BG, tr);
    assert.equal(rOklch.changed, true);
    assert.ok(!rOklch.value.includes('0.95'), `oklch literal L should darken: ${rOklch.value}`);

    const rCalcRel = rewriteCssValue('oklch(from currentColor calc(l * 0.9) c h)', ROLE.BG, tr);
    assert.equal(rCalcRel.changed, true);
    assert.ok(rCalcRel.value.includes('min(0.42, calc(l * 0.9))'), `calc L should clamp: ${rCalcRel.value}`);

    const rLch = rewriteCssValue('lch(from #ffffff 95 c h)', ROLE.BG, tr);
    assert.equal(rLch.changed, true);
    assert.ok(!rLch.value.includes(' 95 '), `lch L should darken: ${rLch.value}`);

    const rHsl = rewriteCssValue('hsl(from #ffffff h s 95%)', ROLE.BG, tr);
    assert.equal(rHsl.changed, true);
    assert.ok(!rHsl.value.includes('95%'), `hsl L should darken: ${rHsl.value}`);

    const rRgb = rewriteCssValue('rgb(from var(--card-bg) r g b / 0.5)', ROLE.BG, tr);
    assert.equal(rRgb.changed, true);
    assert.ok(rRgb.value.includes('--_dl-b-card-bg'), `rgb(from var()) origin should rewrite: ${rRgb.value}`);

    const c1 = parseColor('rgb(calc(255 - 10) 0 0)');
    assert.ok(c1 && Math.abs(c1[0] - 245) < 0.5 && c1[1] === 0 && c1[2] === 0, `calc rgb: ${c1}`);
    const c2 = parseColor('hsl(calc(120 + 60) 50% calc(100% - 20%))');
    assert.ok(c2 && c2[0] > 150 && c2[1] > 200 && c2[2] > 200, `calc hsl: ${c2}`);
    const c3 = parseColor('oklch(calc(0.5 + 0.4) 0.1 180)');
    assert.ok(c3 && c3[1] > 200, `calc oklch: ${c3}`);
  });

  it('11. _applyPostFilter does not mutate frozen/cached RGB tuples', () => {
    const sepiaTr = new ThemeTransformer({ ...THEME, sepia: 50, grayscale: 25 });
    const frozen = Object.freeze([255, 255, 255]);
    const out = sepiaTr._applyPostFilter(frozen);
    assert.notEqual(out, frozen);
    assert.deepEqual(frozen, [255, 255, 255]);
    assert.equal(out.length, 3);
  });

  it('12. VarGraph supports escaped/unicode custom property names and deduplicates unchanged single-def vars', () => {
    const vg = new VarGraph();
    vg.addDef(1, ':root', [], '--foo\\/bar', '#ffffff', false);
    vg.addDef(1, ':root', [], '--背景', 'var(--foo\\/bar)', false);
    vg.addUse('--背景', ROLE.BG);
    const vcss = vg.emitCss(tr);
    assert.ok(vcss.includes('--_dl-b-foo\\/bar:'), `escaped var missing: ${vcss}`);
    assert.ok(vcss.includes('--_dl-b-背景:var(--_dl-b-foo\\/bar, var(--foo\\/bar))'), `unicode var missing: ${vcss}`);
  });

  it('13. parseColorFunction accepts calc() channels/slash and rejects relative color(from ...)', () => {
    const c = parseColor('color(srgb calc(1 / 2) calc(0.2 + 0.3) 0.5 / 0.8)');
    assert.ok(c && Math.abs(c[0] - 127.5) < 0.6 && Math.abs(c[1] - 127.5) < 0.6 && Math.abs(c[2] - 127.5) < 0.6 && Math.abs(c[3] - 0.8) < 0.01, `color(srgb calc): ${c}`);
    const rw = rewriteCssValue('color(srgb calc(0.5 + 0.5) 1 1)', ROLE.BG, tr);
    assert.equal(rw.changed, true, `expected white color(srgb calc) to darken: ${rw.value}`);
    assert.equal(parseColor('color(from #ffffff srgb r g b)'), null, 'relative color(from ...) must not parse as static color');
  });

  it('14. CSS Color 4 space-separated hsl(var(--h) var(--s) var(--l) / a) rewrites ONLY lightness var', () => {
    const css = [
      ':root { --h: 220deg; --s: 15%; --bg-l: 98%; --fg-l: 18%;',
      '--surf: hsl(var(--h) var(--s) var(--bg-l));',
      '--ink: hsla(var(--h) var(--s) var(--fg-l) / 0.9); }',
      '.card { background-color: var(--surf); color: var(--ink); }',
    ].join('\n');
    const vg = new VarGraph();
    compileCssText(css, 1, tr, vg);
    const vcss = vg.emitCss(tr);
    assert.ok(vcss.includes('--_dl-b-surf:hsl(var(--h) var(--s) var(--_dl-hb-bg-l, var(--bg-l)))'), `space hsl bg: ${vcss}`);
    assert.ok(vcss.includes('--_dl-t-ink:hsla(var(--h) var(--s) var(--_dl-ht-fg-l, var(--fg-l)) / 0.9)'), `space hsla text: ${vcss}`);
    assert.ok(vcss.includes('--_dl-hb-bg-l:') && vcss.includes('--_dl-ht-fg-l:'), `missing scalar L vars: ${vcss}`);
    assert.ok(!/--_dl-[a-z]+-(?:h|s)\b/.test(vcss), `must not emit shadow vars for --h/--s: ${vcss}`);
  });

  it('15. Dynamic calc() lightness in oklch()/hsl() lifts dark text without darkening light .dark text', () => {
    const css = [
      ':root { --surface: .995; --tone-span: -.895; --contrast-text: 1; --foreground-chroma: 0; --surface-hue: 220;',
      '--foreground: oklch(calc(var(--surface) + var(--tone-span) * var(--contrast-text)) var(--foreground-chroma) var(--surface-hue)); }',
      'body { color: var(--foreground); }',
      '.btn { color: hsl(var(--h), var(--s), calc(var(--l) + var(--delta))); }',
    ].join('\n');
    const vg = new VarGraph();
    const { css: out } = compileCssText(css, 1, tr, vg);
    const vcss = vg.emitCss(tr);
    assert.ok(vcss.includes('--_dl-t-foreground:oklch(clamp(0.68, max(calc(var(--surface) + var(--tone-span) * var(--contrast-text)), calc(1 - (var(--surface) + var(--tone-span) * var(--contrast-text)))), 0.94)'), `oklch calc text rewrite: ${vcss}`);
    assert.ok(out.includes('clamp(68%, max(calc(var(--l) + var(--delta)), calc(100% - (var(--l) + var(--delta)))), 94%)'), `hsl calc text rewrite: ${out}`);
    assert.ok(!/--_dl-[a-z]+-(?:surface-hue|foreground-chroma|tone-span)\b/.test(vcss), `must not pollute oklch calc helper vars: ${vcss}`);
  });

  it('16. VarGraph prunes redundant same-gKey, @media/@supports wrapped, and invariant .theme-light dupes', () => {
    const css = [
      ':root { --p-h: 221; --p-s: 14%; --p-l: 90%; --p-l: 96%; --p-c: hsla(var(--p-h), var(--p-s), var(--p-l), 1); --bd: hsl(var(--p-h), var(--p-s), calc(var(--p-l) - 5%)); }',
      '@media (prefers-color-scheme: light) { :root { --p-l: 90%; --p-l: 96%; --p-c: hsla(var(--p-h), var(--p-s), var(--p-l), 1); } }',
      '.theme-light, [data-theme=light] { --p-l: 90%; --p-l: 96%; --p-c: hsla(var(--p-h), var(--p-s), var(--p-l), 1); }',
      ':root, .light { --gray-11: #646464; }',
      '@supports (color: color(display-p3 1 1 1)) { :root, .light { --gray-11: color(display-p3 .392 .392 .392); } }',
      '.box { background-color: var(--p-c); border-color: var(--bd); color: var(--gray-11); }',
    ].join('\n');
    const vg = new VarGraph();
    compileCssText(css, 1, tr, vg);
    const vcss = vg.emitCss(tr);
    assert.equal((vcss.match(/--_dl-hb-p-l:/g) || []).length, 1, `expected single deduplicated --_dl-hb-p-l: ${vcss}`);
    assert.equal((vcss.match(/--_dl-b-p-c:/g) || []).length, 1, `expected single deduplicated --_dl-b-p-c: ${vcss}`);
    assert.equal((vcss.match(/--_dl-t-gray-11:/g) || []).length, 1, `expected @supports p3 dupe pruned: ${vcss}`);
    assert.ok(!vcss.includes('theme-light') && !vcss.includes('prefers-color-scheme') && !vcss.includes('@supports'), `redundant blocks should be omitted: ${vcss}`);
    assert.ok(!/--_dl-[a-z]+-p-[hs]\b/.test(vcss), `hsl calc must not pollute --p-h/--p-s: ${vcss}`);
  });

  it('17. buildBaseCss resets ::placeholder opacity to 1 with accessible placeholder color', () => {
    const base = buildBaseCss(tr, THEME);
    assert.ok(base.includes(':where(input::placeholder,textarea::placeholder){color:') && base.includes(';opacity:1;}'), `placeholder rule: ${base}`);
  });

  it('18. VarGraph Rule #3 never lets body/:host delete :root and never prunes :host', () => {
    const css1 = ':root { --bg: #ffffff; }\nbody { --bg: #ffffff; }\n:host { --bg: #ffffff; }\n.card { background-color: var(--bg); }';
    const vg1 = new VarGraph();
    compileCssText(css1, 1, tr, vg1);
    const vcss1 = vg1.emitCss(tr);
    assert.ok(/:root\{[^}]*--_dl-b-bg:/.test(vcss1), `:root missing --_dl-b-bg: ${vcss1}`);
    assert.ok(/:host\{[^}]*--_dl-b-bg:/.test(vcss1), `:host missing --_dl-b-bg: ${vcss1}`);
    assert.ok(!/body\{[^}]*--_dl-b-bg:/.test(vcss1), `body must not have --_dl-b-bg: ${vcss1}`);

    const css2 = ':host { --bg2: #ffffff; }\n:root { --bg2: #ffffff; }\n.card { background-color: var(--bg2); }';
    const vg2 = new VarGraph();
    compileCssText(css2, 1, tr, vg2);
    const vcss2 = vg2.emitCss(tr);
    assert.ok(/:root\{[^}]*--_dl-b-bg2:/.test(vcss2), `:root missing --_dl-b-bg2: ${vcss2}`);
    assert.ok(/:host\{[^}]*--_dl-b-bg2:/.test(vcss2), `:host missing --_dl-b-bg2: ${vcss2}`);
  });

  it('19. VarGraph isInvariantVar treats unknown, scoped, and wrapped vars as non-invariant', () => {
    const css = ':root { --bg: var(--unknown-inline, #ffffff); --sc-bg: var(--scoped, #ffffff); --wr-bg: var(--wrapped, #ffffff); }\n.card { --scoped: #111111; }\n@media (min-width: 1px) { :root { --wrapped: #222222; } }\n.theme-light { --bg: var(--unknown-inline, #ffffff); --sc-bg: var(--scoped, #ffffff); --wr-bg: var(--wrapped, #ffffff); }\n.box { background-color: var(--bg); color: var(--sc-bg); border-color: var(--wr-bg); }';
    const vg = new VarGraph();
    compileCssText(css, 1, tr, vg);
    const vcss = vg.emitCss(tr);
    assert.ok(/\.theme-light[^{]*\{[^}]*--_dl-b-bg:/.test(vcss), `.theme-light missing --_dl-b-bg: ${vcss}`);
    assert.ok(/\.theme-light[^{]*\{[^}]*--_dl-t-sc-bg:/.test(vcss), `.theme-light missing --_dl-t-sc-bg: ${vcss}`);
    assert.ok(/\.theme-light[^{]*\{[^}]*--_dl-r-wr-bg:/.test(vcss), `.theme-light missing --_dl-r-wr-bg: ${vcss}`);
  });

  it('20. rewriteTripletVarInsideFn bails on relative hsl(from ...) colors without corrupting hue channel', () => {
    const css = '.a { background-color: hsl(from var(--brand) calc(h + 10deg) s l); }\n.b { color: hsl(from var(--brand) var(--h-shift) s l); }';
    const vg = new VarGraph();
    const { css: out } = compileCssText(css, 1, tr, vg);
    const vcss = vg.emitCss(tr);
    const combined = out + '\n' + vcss;
    assert.ok(combined.includes('calc(h + 10deg)'), `missing calc(h + 10deg): ${combined}`);
    assert.ok(combined.includes('var(--h-shift)'), `missing var(--h-shift): ${combined}`);
    assert.ok(!combined.includes('--_dl-hb-h-shift'), `must not include --_dl-hb-h-shift: ${combined}`);
    assert.ok(!combined.includes('--_dl-ht-h-shift'), `must not include --_dl-ht-h-shift: ${combined}`);
  });
});
