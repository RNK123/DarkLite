import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_CONFIG, ROLE } from '../../src/core/constants.js';
import { ThemeTransformer } from '../../src/core/color-math.js';
import { rewriteCssValue, transformCustomPropValue, rewriteScrollbarColor } from '../../src/core/css-value.js';
import { VarGraph } from '../../src/core/var-graph.js';

describe('rewriteCssValue', () => {
  const tr = new ThemeTransformer(DEFAULT_CONFIG);

  it('rewrites linear, radial, and conic gradients preserving directions and stops', () => {
    const r = rewriteCssValue('linear-gradient(135deg, #ffffff 0%, #e5e7eb 100%)', ROLE.BG_IMG, tr);
    assert.equal(r.changed, true);
    assert.ok(r.value.startsWith('linear-gradient(135deg, #'));
    assert.ok(!r.value.includes('#ffffff'));
    assert.ok(r.value.includes('0%') && r.value.includes('100%'));

    const r2 = rewriteCssValue('radial-gradient(circle at top left, white, transparent 70%)', ROLE.BG_IMG, tr);
    assert.equal(r2.changed, true);
    assert.ok(r2.value.includes('circle at top left'));
    assert.ok(r2.value.includes('transparent 70%'));
  });

  it('rewrites vendor-prefixed -moz-/-webkit-/-o-/-ms- gradients (incl. Firefox legacy 3-column layouts like blog.adafruit.com)', () => {
    const adafruit = rewriteCssValue(
      '-moz-linear-gradient(left, rgb(255, 255, 255) 0%, rgb(255, 255, 255) 66.6667%, rgb(0, 0, 0) 66.6667%, rgb(0, 0, 0) 95%, rgb(0, 98, 199) 95%, rgb(0, 98, 199) 100%)',
      ROLE.BG_IMG,
      tr,
    );
    assert.equal(adafruit.changed, true);
    assert.ok(adafruit.value.startsWith('-moz-linear-gradient(left, #'), `Expected darkened -moz-linear-gradient, got: ${adafruit.value}`);
    assert.ok(!adafruit.value.includes('255, 255, 255'), `Pure white stop leaked: ${adafruit.value}`);
    assert.ok(adafruit.value.includes('66.6667%') && adafruit.value.includes('95%'));

    for (const fn of [
      '-moz-radial-gradient',
      '-moz-repeating-linear-gradient',
      '-moz-repeating-radial-gradient',
      '-webkit-repeating-radial-gradient',
      '-o-linear-gradient',
      '-ms-linear-gradient',
    ]) {
      const r = rewriteCssValue(`${fn}(left, #ffffff 0%, #f0f0f0 100%)`, ROLE.BG_IMG, tr);
      assert.equal(r.changed, true, `${fn} must be rewritten`);
      assert.ok(r.value.startsWith(`${fn}(left, #`), `Unexpected ${fn} output: ${r.value}`);
      assert.ok(!r.value.includes('#ffffff'), `White stop leaked in ${fn}: ${r.value}`);
    }
  });

  it('deepens dark drop shadows and tones white highlight ring shadows', () => {
    const r = rewriteCssValue('0 4px 12px rgba(0, 0, 0, 0.15), inset 0 1px 0 #ffffff', ROLE.SHADOW, tr);
    assert.equal(r.changed, true);
    assert.ok(r.value.includes('rgba(0,0,0,'), 'Dark shadow stays black');
    assert.ok(!r.value.includes('#ffffff'), 'White inset highlight darkened');
  });

  it('tracks var() role usage and transforms fallbacks while preserving var(--orig)', () => {
    const uses = [];
    const onUse = (n, role) => uses.push([n, role]);
    const r = rewriteCssValue('1px solid var(--card-border, #e5e7eb)', ROLE.BORDER, tr, onUse);
    assert.equal(r.changed, true);
    assert.deepEqual(uses, [['--card-border', ROLE.BORDER]]);
    assert.ok(r.value.includes('var(--_dl-r-card-border, var(--card-border, #'));
    assert.ok(!r.value.includes('#e5e7eb'));

    // Never collapse `var(--menu-bg, transparent)` directly to `transparent`!
    const pop = rewriteCssValue('var(--menu-bg, transparent)', ROLE.BG, tr, onUse);
    assert.equal(pop.value, 'var(--_dl-b-menu-bg, var(--menu-bg, transparent))');
  });

  it('never collides with site CSS variables prefixed with --dl- (e.g. DeepL)', () => {
    const uses = [];
    const r = rewriteCssValue('var(--dl-color-surface)', ROLE.BG, tr, (n, role) => uses.push([n, role]));
    assert.equal(r.changed, true);
    assert.equal(r.value, 'var(--_dl-b-dl-color-surface, var(--dl-color-surface))');
    assert.deepEqual(uses, [['--dl-color-surface', ROLE.BG]]);
  });

  it('rewrites Tailwind v3 / Bootstrap 5 static channels with dynamic var()/calc() alpha', () => {
    const twBg = rewriteCssValue('rgb(255 255 255 / var(--tw-bg-opacity, 1))', ROLE.BG, tr);
    assert.equal(twBg.changed, true);
    assert.equal(twBg.value, 'rgb(24 26 27 / var(--tw-bg-opacity, 1))');

    const bsBg = rewriteCssValue('rgba(255, 255, 255, var(--bs-bg-opacity))', ROLE.BG, tr);
    assert.equal(bsBg.changed, true);
    assert.equal(bsBg.value, 'rgba(24, 26, 27, var(--bs-bg-opacity))');

    const twText = rewriteCssValue('rgb(17 24 39 / var(--tw-text-opacity, 1))', ROLE.TEXT, tr);
    assert.equal(twText.changed, true);
    assert.ok(twText.value.endsWith('/ var(--tw-text-opacity, 1))'));
    assert.ok(!twText.value.startsWith('rgb(17 24 39'));

    const hslDyn = rewriteCssValue('hsl(210 40% 98% / var(--tw-bg-opacity))', ROLE.BG, tr);
    assert.equal(hslDyn.changed, true);
    assert.ok(hslDyn.value.includes('/ var(--tw-bg-opacity))'));

    const okDyn = rewriteCssValue('oklch(0.985 0.002 247.8 / var(--alpha))', ROLE.BG, tr);
    assert.equal(okDyn.changed, true);
    assert.ok(okDyn.value.includes('/ var(--alpha))'));
  });

  it('keeps dark photo-scrim gradient stops dark instead of milky white', () => {
    const g = rewriteCssValue('linear-gradient(to top, rgba(0, 0, 0, 0.85), rgba(0, 0, 0, 0.22), transparent)', ROLE.BG_IMG, tr);
    assert.ok(!g.value.includes('240,244,248'), `Photo scrim stop turned milky white: ${g.value}`);
  });

  it('handles Tailwind v3 rgb(var(--x) / a) and shadcn hsl(var(--x)) triplets', () => {
    const uses = [];
    const onUse = (n, role) => uses.push([n, role]);

    const tw = rewriteCssValue('rgb(var(--bg-rgb) / 0.85)', ROLE.BG, tr, onUse);
    assert.equal(tw.changed, true);
    assert.equal(tw.value, 'rgb(var(--_dl-rb-bg-rgb, var(--bg-rgb)) / 0.85)');

    const twFb = rewriteCssValue('rgb(var(--bg-rgb, 255 255 255) / 0.9)', ROLE.BG, tr, onUse);
    assert.equal(twFb.changed, true);
    assert.equal(twFb.value, 'rgb(var(--_dl-rb-bg-rgb, var(--bg-rgb, 24 26 27)) / 0.9)');

    const sh = rewriteCssValue('hsl(var(--foreground))', ROLE.TEXT, tr, onUse);
    assert.equal(sh.changed, true);
    assert.equal(sh.value, 'hsl(var(--_dl-ht-foreground, var(--foreground)))');

    const ok = rewriteCssValue('oklch(var(--surface) / 90%)', ROLE.BG, tr, onUse);
    assert.equal(ok.changed, true);
    assert.equal(ok.value, 'oklch(var(--_dl-ob-surface, var(--surface)) / 90%)');

    assert.deepEqual(uses, [
      ['--bg-rgb', ROLE.RGB_BG],
      ['--bg-rgb', ROLE.RGB_BG],
      ['--foreground', ROLE.HSL_TEXT],
      ['--surface', ROLE.OKLCH_BG],
    ]);

    const darkTriplet = transformCustomPropValue('255 255 255', ROLE.RGB_BG, tr);
    assert.equal(darkTriplet, '24 26 27');

    const darkComma = transformCustomPropValue('255, 255, 255', ROLE.RGB_BG, tr);
    assert.equal(darkComma, '24, 26, 27');

    const lightHsl = transformCustomPropValue('222.2 84% 4.9%', ROLE.HSL_TEXT, tr);
    assert.ok(lightHsl && lightHsl.endsWith('%'));
  });

  it('selects dark branch of light-dark() and transforms dynamic color-mix()', () => {
    const ld = rewriteCssValue('light-dark(#ffffff, #121417)', ROLE.BG, tr);
    assert.equal(ld.changed, true);
    assert.equal(ld.value, '#121417');

    const uses = [];
    const cm = rewriteCssValue('color-mix(in oklab, var(--ink) 25%, transparent)', ROLE.TEXT, tr, (n, r) => uses.push([n, r]));
    assert.equal(cm.changed, true);
    assert.ok(cm.value.includes('--_dl-t-ink'));
    assert.deepEqual(uses, [['--ink', ROLE.TEXT]]);

    // color-mix with currentColor (no var()) must still transform the static color side
    const cmCur = rewriteCssValue('color-mix(in srgb, #ffffff 85%, currentColor)', ROLE.BG, tr);
    assert.equal(cmCur.changed, true);
    assert.ok(!cmCur.value.includes('#ffffff'));
  });

  it('rewrites small monochrome SVG data URIs while preserving photo URLs', () => {
    const svg = encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><path fill="#000" d="M2 4l6 6 6-6"/></svg>');
    const res = rewriteCssValue(`url("data:image/svg+xml,${svg}")`, ROLE.BG_IMG, tr, null, { smartIcons: true });
    assert.equal(res.changed, true);
    assert.ok(!decodeURIComponent(res.value).includes('fill="#000"'));

    const photo = rewriteCssValue('url("https://cdn.example.com/white-snow.jpg")', ROLE.BG_IMG, tr);
    assert.equal(photo.changed, false);
  });

  it('marks explicit cascade resets without changing them', () => {
    for (const kw of ['transparent', 'none', 'inherit', 'currentColor']) {
      const r = rewriteCssValue(kw, ROLE.BG, tr);
      assert.equal(r.changed, false);
      assert.equal(r.isReset, true);
    }
  });

  it('rewrites scrollbar-color pairs', () => {
    const r = rewriteScrollbarColor('#cccccc #ffffff', tr, null, null);
    assert.equal(r.changed, true);
    assert.equal(r.value.split(' ').length, 2);
  });

  it('adds a crisp outer dark-mode elevation rim to borderless drop-shadow cards (incl. MUI elevation 1/2 & slate shadows) but skips bordered/chromatic/ringed shadows', () => {
    const card = rewriteCssValue('0 4px 20px rgba(0, 0, 0, 0.08)', ROLE.SHADOW, tr);
    assert.equal(card.changed, true);
    assert.ok(card.value.startsWith('0 0 0 1px rgba(255,255,255,'), `Expected leading outer rim in: ${card.value}`);

    // MUI Paper elevation 1 (blur=3px) & elevation 2 (y=1px, blur=5px) & slate shadow rgba(34,60,80,0.12)
    const mui1 = rewriteCssValue('0px 2px 1px -1px rgba(0,0,0,0.2), 0px 1px 1px 0px rgba(0,0,0,0.14), 0px 1px 3px 0px rgba(0,0,0,0.12)', ROLE.SHADOW, tr);
    assert.ok(mui1.value.startsWith('0 0 0 1px rgba(255,255,255,'), `Expected rim on MUI elevation 1: ${mui1.value}`);

    const slate = rewriteCssValue('0px 5px 10px 2px rgba(34, 60, 80, 0.12)', ROLE.SHADOW, tr);
    assert.ok(slate.value.startsWith('0 0 0 1px rgba(255,255,255,'), `Expected rim on slate shadow: ${slate.value}`);

    const bordered = rewriteCssValue('0 4px 20px rgba(0, 0, 0, 0.08)', ROLE.SHADOW, tr, null, { _hasSolidBorder: true });
    assert.ok(!bordered.value.includes('0 0 0 1px'), `Bordered rule should skip duplicate rim: ${bordered.value}`);

    const chromatic = rewriteCssValue('0 4px 14px rgba(22, 163, 74, 0.35)', ROLE.SHADOW, tr);
    assert.ok(!chromatic.value.includes('0 0 0 1px'), `Chromatic button glow should not get white rim: ${chromatic.value}`);

    const ringed = rewriteCssValue('0 0 0 1px #e5e7eb, 0 4px 12px rgba(0, 0, 0, 0.08)', ROLE.SHADOW, tr);
    assert.ok(!ringed.value.startsWith('0 0 0 1px rgba(255,255,255,'), `Already-ringed shadow should skip duplicate rim: ${ringed.value}`);
  });

  it('keeps ROLE.BG_IMG gradient var() chains aligned on --_dl-b-* (Tailwind v3/v4 --tw-gradient-stops)', () => {
    const vg = new VarGraph();
    const bgImg = rewriteCssValue(
      'linear-gradient(to bottom right, var(--tw-gradient-stops))',
      ROLE.BG_IMG,
      tr,
      (name, role) => vg.addUse(name, role)
    );
    assert.equal(bgImg.changed, true);
    assert.match(bgImg.value, /var\(--_dl-b-tw-gradient-stops,\s*var\(--tw-gradient-stops\)\)/);
    assert.doesNotMatch(bgImg.value, /--_dl-i-/);

    vg.addDef(1, '.from-white', [], '--tw-gradient-from', '#fff var(--tw-gradient-from-position)', false);
    vg.addDef(1, '.from-white', [], '--tw-gradient-to', 'rgb(255 255 255 / 0) var(--tw-gradient-to-position)', false);
    vg.addDef(1, '.from-white', [], '--tw-gradient-stops', 'var(--tw-gradient-from), var(--tw-gradient-to)', false);
    vg.addDef(1, '.via-slate-50', [], '--tw-gradient-stops', 'var(--tw-gradient-from), #f8fafc var(--tw-gradient-via-position), var(--tw-gradient-to)', false);
    vg.addDef(1, '.to-white', [], '--tw-gradient-to', '#fff var(--tw-gradient-to-position)', false);

    const css = vg.emitCss(tr);
    assert.match(css, /--_dl-b-tw-gradient-stops:var\(--_dl-b-tw-gradient-from,/);
    assert.match(css, /\.from-white\{[^}]*--_dl-b-tw-gradient-from:#/);
    assert.match(css, /\.to-white\{[^}]*--_dl-b-tw-gradient-to:#/);
    assert.doesNotMatch(css, /--_dl-i-tw-gradient-/);

    // Even if a legacy cached BG_IMG role is added directly, VarGraph.propagate() still emits --_dl-b-* for dependencies
    const vgLegacy = new VarGraph();
    vgLegacy.addUse('--tw-gradient-stops', ROLE.BG_IMG);
    vgLegacy.addDef(1, '.from-white', [], '--tw-gradient-from', '#fff', false);
    vgLegacy.addDef(1, '.from-white', [], '--tw-gradient-stops', 'var(--tw-gradient-from), #f8fafc', false);
    const legacyCss = vgLegacy.emitCss(tr);
    assert.match(legacyCss, /--_dl-i-tw-gradient-stops:var\(--_dl-b-tw-gradient-from,/);
    assert.match(legacyCss, /--_dl-b-tw-gradient-from:#/);
  });
});
