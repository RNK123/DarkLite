import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ROLE } from '../../src/core/constants.js';
import { parseColor } from '../../src/core/color-parse.js';
import { ThemeTransformer } from '../../src/core/color-math.js';
import { VarGraph } from '../../src/core/var-graph.js';
import { rewriteCssValue } from '../../src/core/css-value.js';
import { compileCssText, buildBaseCss } from '../../src/core/sheet-engine.js';

describe('Phase 1 — Eliminate phantom borders, extra frames & clobbered resets', () => {
  const tr = new ThemeTransformer({ bgColor: '#181a1b', textColor: '#e8e6e3' });

  it('keeps invisible white borders and ultra-faint dark hairlines from sprouting stark frames', () => {
    // Pure white border on white canvas (1.0:1 invisible) must match canvas bg (#181a1b)
    assert.equal(tr.transformCss('#ffffff', ROLE.BORDER), '#181a1b');
    // Ultra-faint rgba(0,0,0,0.02) must NOT jump to 0.13 alpha
    const faint = parseColor(tr.transformCss('rgba(0, 0, 0, 0.02)', ROLE.BORDER));
    assert.ok(faint[3] <= 0.04, `Expected ultra-faint hairline alpha <= 0.04, got ${faint[3]}`);
    // Real divider rgba(0,0,0,0.12) stays cleanly visible
    const div = parseColor(tr.transformCss('rgba(0, 0, 0, 0.12)', ROLE.BORDER));
    assert.ok(div[3] >= 0.12 && div[3] <= 0.22, `Expected divider alpha in [0.12,0.22], got ${div[3]}`);
  });

  it('prevents synthetic 1px white rim on tiny shadows, directional negative-spread shadows, var() shadows, and header/nav/button/img rules', () => {
    const tinyBtn = rewriteCssValue('0 1px 2px rgba(0, 0, 0, 0.06)', ROLE.SHADOW, tr);
    assert.ok(!tinyBtn.value.includes('0 0 0 1px'), `Tiny 1px-2px shadow should not get 1px rim: ${tinyBtn.value}`);

    const stickyNav = rewriteCssValue('0 4px 12px -4px rgba(0, 0, 0, 0.10)', ROLE.SHADOW, tr);
    assert.ok(!stickyNav.value.includes('0 0 0 1px'), `Negative-spread directional shadow should not get 1px rim: ${stickyNav.value}`);

    const varShadow = rewriteCssValue('0 4px 12px var(--card-shadow)', ROLE.SHADOW, tr);
    assert.ok(!varShadow.value.includes('0 0 0 1px'), `Unresolved var() shadow should not blindly inject 1px rim: ${varShadow.value}`);

    const css = `
      header.sticky { box-shadow: 0 4px 20px rgba(0, 0, 0, 0.08); }
      button.cta { box-shadow: 0 4px 16px rgba(0, 0, 0, 0.12); }
      img.hero { box-shadow: 0 8px 24px rgba(0, 0, 0, 0.15); }
      .bordered-card { border-bottom: 1px solid #e5e7eb; box-shadow: 0 4px 20px rgba(0, 0, 0, 0.08); }
      .pure-card { background: #ffffff; box-shadow: 0 4px 20px rgba(0, 0, 0, 0.08); }
    `;
    const res = compileCssText(css, 1, tr, new VarGraph(), { smartIcons: true });
    assert.ok(!res.css.match(/header\.sticky\{[^}]*0 0 0 1px/), `Sticky header should skip synthetic rim: ${res.css}`);
    assert.ok(!res.css.match(/button\.cta\{[^}]*0 0 0 1px/), `Button should skip synthetic rim: ${res.css}`);
    assert.ok(!res.css.match(/img\.hero\{[^}]*0 0 0 1px/), `Image should skip synthetic rim: ${res.css}`);
    assert.ok(!res.css.match(/\.bordered-card\{[^}]*0 0 0 1px/), `Bordered card should skip duplicate rim: ${res.css}`);
    assert.match(res.css, new RegExp(`\\.pure-card\\{background-color:${tr.elevatedCss};box-shadow:0 0 0 1px rgba\\(255,255,255,0\\.07\\),`));

    // Reusable --shadow-* custom property tokens must NOT bake a 1px synthetic rim into the token
    const vg = new VarGraph();
    const tokCss = `
      :root { --card-shadow: 0 15px 35px rgba(50, 50, 93, 0.1); }
      .bordered-card { border: 1px solid #cbd5e1; box-shadow: var(--card-shadow); }
    `;
    compileCssText(tokCss, 1, tr, vg, { smartIcons: true });
    const varCss = vg.emitCss(tr);
    assert.ok(!varCss.includes('0 0 0 1px'), `Reusable --card-shadow token must not bake 1px rim: ${varCss}`);
  });

  it('narrows var()/calc() border, outline, text-decoration, and color-fn background shorthands to *-color longhands', () => {
    const vg = new VarGraph();
    const css = `
      .card { border: calc(1px * 1) solid var(--bd); outline: 2px solid var(--ring, #2563eb); }
      .link { text-decoration: underline var(--link-col, #0066cc); }
      .panel { background: rgb(var(--bg-rgb) / 0.95); }
      .full-sh { border: var(--full-border); }
      .grad { background: linear-gradient(90deg, #fff, #eee); }
      .grad-clear { background: none; }
    `;
    const res = compileCssText(css, 1, tr, vg, { smartIcons: true });
    assert.match(res.css, /\.card\{border-color:var\(--_dl-r-bd, var\(--bd\)\);outline-color:var\(--_dl-r-ring, var\(--ring, #[0-9a-f]{6}\)\);\}/);
    assert.match(res.css, /\.link\{text-decoration-color:var\(--_dl-t-link-col, var\(--link-col, #[0-9a-f]{6}\)\);\}/);
    assert.match(res.css, /\.panel\{background-color:rgb\(var\(--_dl-rb-bg-rgb, var\(--bg-rgb\)\) \/ 0\.95\);\}/);
    assert.match(res.css, /\.full-sh\{border:var\(--_dl-r-full-border, var\(--full-border\)\);\}/);
    assert.match(res.css, /\.grad-clear\{background:none;\}/, 'background:none must be preserved when seen.bgImg is true');
  });

  it('maps same-color bg === border declarations with ROLE.BG in stylesheets (no two-tone pill outlines)', () => {
    const vg = new VarGraph();
    const css = `
      .btn { background-color: #0066cc; border: 1px solid #0066cc; }
      .chip { background: var(--accent); border: 1px solid var(--accent); }
      .elev { background: #ffffff; border: 1px solid #ffffff; box-shadow: 0 4px 20px rgba(0, 0, 0, 0.1); }
    `;
    const res = compileCssText(css, 1, tr, vg, { smartIcons: true });
    const bgBlue = tr.transformCss('#0066cc', ROLE.BG);
    assert.ok(res.css.includes(`.btn{background-color:${bgBlue};border-color:${bgBlue};}`),
      `Expected matching border-color:${bgBlue}, got: ${res.css}`);
    assert.ok(res.css.includes(`.chip{background:var(--_dl-b-accent, var(--accent));border-color:var(--_dl-b-accent, var(--accent));}`),
      `Expected var() matching border to use --_dl-b-accent, got: ${res.css}`);
    assert.ok(res.css.includes(`.elev{background-color:${tr.elevatedCss};border-color:${tr.elevatedCss};`),
      `Expected elevated white card border to match elevatedCss, got: ${res.css}`);
  });

  it('keeps dark rgb(var(--shadow-rgb) / alpha) triplets dark via ROLE.RGB_SHADOW instead of gray halos', () => {
    const vg = new VarGraph();
    const css = `
      :root { --tw-shadow-rgb: 0 0 0; }
      .modal { box-shadow: 0 10px 25px rgb(var(--tw-shadow-rgb) / 0.25); }
    `;
    const res = compileCssText(css, 1, tr, vg, { smartIcons: true });
    const varCss = vg.emitCss(tr);
    assert.ok(res.css.includes('--_dl-rs-tw-shadow-rgb'), `Expected --_dl-rs-* shadow triplet ref: ${res.css}`);
    assert.ok(varCss.includes('--_dl-rs-tw-shadow-rgb:0 0 0;'), `Expected black shadow triplet 0 0 0, got: ${varCss}`);
  });

  it('does not force opaque backgrounds on inline code/pre or range/checkbox/radio inputs or transparent borders on inv-ctrl', () => {
    const base = buildBaseCss(tr, { imageDim: 100, smartIcons: true });
    assert.ok(!base.includes('code,pre,kbd,samp){background-color:'), 'Base CSS must not force background-color on code/pre/kbd/samp');
    assert.ok(base.includes('input:not([type="range"]):not([type="file"]):not([type="image"]):not([type="checkbox"]):not([type="radio"]):not([type="color"])'),
      'Base CSS must exclude range/file/image/checkbox/radio/color inputs from forced bg/border');
    assert.ok(!base.includes('[data-dl-inv-ctrl="1"]{background-color:' + tr.invertedBgCss + '!important;color:' + tr.invertedTextCss + '!important;border-color:'),
      'inv-ctrl must only force border-color when data-dl-inv-bd="1" is set');
    assert.ok(base.includes('[data-dl-inv-ctrl="1"][data-dl-inv-bd="1"]{border-color:'),
      'inv-ctrl with opaque dark border should still match inverted background');
  });
});
