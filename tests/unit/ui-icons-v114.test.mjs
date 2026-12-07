import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_CONFIG, ROLE } from '../../src/core/constants.js';
import { parseColor } from '../../src/core/color-parse.js';
import { ThemeTransformer, relativeLuminance } from '../../src/core/color-math.js';
import { rewriteCssValue } from '../../src/core/css-value.js';
import { VarGraph } from '../../src/core/var-graph.js';
import { compileCssText, buildBaseCss } from '../../src/core/sheet-engine.js';

function lumOf(css) {
  const c = parseColor(css);
  assert.ok(c, `Unparseable color: ${css}`);
  return relativeLuminance(c[0], c[1], c[2]);
}

describe('v1.1.4 UI Icons & Hamburger Bars — CSS Renderer', () => {
  const tr = new ThemeTransformer(DEFAULT_CONFIG);

  it('rewrites CSS mask / mask-image / -webkit-mask-image icon backgrounds with ROLE.TEXT', () => {
    const vg = new VarGraph();
    const css = `
      .mask-std { width: 18px; height: 18px; mask-image: url("icon.svg"); background-color: #111111; }
      .mask-wk { width: 18px; height: 18px; -webkit-mask: url("icon.svg") no-repeat center; background: #181818; }
      .normal-dark { width: 200px; height: 120px; background-color: #111111; }
    `;
    const res = compileCssText(css, 1, tr, vg, { smartIcons: true });
    const stdMatch = res.css.match(/\.mask-std\{[^}]*background-color:\s*(#[0-9a-f]{6}|rgba?\([^)]+\))/i);
    assert.ok(stdMatch, `Expected rewritten .mask-std in: ${res.css}`);
    assert.ok(lumOf(stdMatch[1]) > 0.45, `mask-image dark bg should lift to light icon color, got ${stdMatch[1]}`);

    const wkMatch = res.css.match(/\.mask-wk\{[^}]*background:\s*(#[0-9a-f]{6}|rgba?\([^)]+\))/i);
    assert.ok(wkMatch, `Expected rewritten .mask-wk in: ${res.css}`);
    assert.ok(lumOf(wkMatch[1]) > 0.45, `-webkit-mask dark bg should lift to light icon color, got ${wkMatch[1]}`);

    // Non-masked normal dark surface must NOT be turned white!
    const normMatch = res.css.match(/\.normal-dark\{[^}]*background-color:\s*(#[0-9a-f]{6}|rgba?\([^)]+\))/i);
    if (normMatch) {
      assert.ok(lumOf(normMatch[1]) < 0.15, `Normal dark surface must stay dark, got ${normMatch[1]}`);
    }
  });

  it('lifts CSS-drawn thin hamburger bars and stacked box-shadow bars while keeping dark banners dark', () => {
    const vg = new VarGraph();
    const css = `
      .burger span { display: block; width: 18px; height: 2px; background-color: #181818; }
      .burger-sh { width: 18px; height: 2px; background: #111111; box-shadow: 0 -6px 0 #111111, 0 6px 0 #111111; }
      .full-banner { width: 100%; height: 48px; background-color: #181818; }
    `;
    const res = compileCssText(css, 1, tr, vg, { smartIcons: true });

    const barMatch = res.css.match(/\.burger span\{[^}]*background-color:\s*(#[0-9a-f]{6}|rgba?\([^)]+\))/i);
    assert.ok(barMatch, `Expected rewritten .burger span in: ${res.css}`);
    assert.ok(lumOf(barMatch[1]) > 0.45, `Thin hamburger bar should be lifted to light, got ${barMatch[1]}`);

    const shBgMatch = res.css.match(/\.burger-sh\{[^}]*background:\s*(#[0-9a-f]{6}|rgba?\([^)]+\))/i);
    assert.ok(shBgMatch, `Expected rewritten .burger-sh background in: ${res.css}`);
    assert.ok(lumOf(shBgMatch[1]) > 0.45, `Stacked-shadow bar bg should be lifted to light, got ${shBgMatch[1]}`);

    const shShadowMatch = res.css.match(/\.burger-sh\{[^}]*box-shadow:([^;]+);/i);
    assert.ok(shShadowMatch, `Expected rewritten .burger-sh box-shadow in: ${res.css}`);
    const shColors = shShadowMatch[1].match(/#[0-9a-f]{6}|rgba?\([^)]+\)/gi) || [];
    assert.ok(shColors.length >= 2, `Expected 2 shadow bar colors in: ${shShadowMatch[1]}`);
    for (const c of shColors) {
      assert.ok(lumOf(c) > 0.45, `Stacked box-shadow bar color should be light, got ${c}`);
    }

    const bannerMatch = res.css.match(/\.full-banner\{[^}]*background-color:\s*(#[0-9a-f]{6}|rgba?\([^)]+\))/i);
    if (bannerMatch) {
      assert.ok(lumOf(bannerMatch[1]) < 0.15, `Full-width dark banner must stay dark, got ${bannerMatch[1]}`);
    }
  });

  it('lifts CSS SVG fill:#111 / stroke:#181818 and default-black data:image/svg+xml icons', () => {
    const vg = new VarGraph();
    const css = `
      .icon-svg path { fill: #111111; stroke: #181818; }
    `;
    const res = compileCssText(css, 1, tr, vg, { smartIcons: true });
    const fillMatch = res.css.match(/fill:\s*(#[0-9a-f]{6}|rgba?\([^)]+\))/i);
    const strokeMatch = res.css.match(/stroke:\s*(#[0-9a-f]{6}|rgba?\([^)]+\))/i);
    assert.ok(fillMatch && lumOf(fillMatch[1]) > 0.45, `CSS fill:#111111 should lift to light: ${res.css}`);
    assert.ok(strokeMatch && lumOf(strokeMatch[1]) > 0.45, `CSS stroke:#181818 should lift to light: ${res.css}`);

    // Default-black SVG data URI (no explicit fill attribute!)
    const svgNoFill = encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 18 18"><path d="M0 2h18v2H0zm0 6h18v2H0zm0 6h18v2H0z"/></svg>');
    const bgRes = rewriteCssValue(`url("data:image/svg+xml,${svgNoFill}")`, ROLE.BG_IMG, tr, null, { smartIcons: true });
    assert.equal(bgRes.changed, true, `Default-black data:image/svg+xml should be lightened: ${bgRes.value}`);
    const decoded = decodeURIComponent(bgRes.value);
    assert.ok(/fill=['"]?#[0-9a-f]{3,6}/i.test(decoded) || /fill:\s*#[0-9a-f]{3,6}/i.test(decoded),
      `Expected injected light fill in default-black SVG data URI: ${decoded}`);
  });

  it('emits data-dl-pseudo-bar rules in buildBaseCss() and lifts Tailwind .fill-black / .stroke-black', () => {
    const base = buildBaseCss(tr, DEFAULT_CONFIG, '');
    assert.ok(base.includes('[data-dl-pseudo-bar~="before"]::before'), 'Missing before pseudo-bar rule');
    assert.ok(base.includes('[data-dl-pseudo-bar~="after"]::after'), 'Missing after pseudo-bar rule');

    const vg = new VarGraph();
    const res = compileCssText('.fill-black { fill: #000; } .stroke-black { stroke: rgb(0, 0, 0); }', 1, tr, vg, { smartIcons: true });
    const f = res.css.match(/\.fill-black\{fill:\s*(#[0-9a-f]{6}|rgba?\([^)]+\))/i);
    const s = res.css.match(/\.stroke-black\{stroke:\s*(#[0-9a-f]{6}|rgba?\([^)]+\))/i);
    assert.ok(f && lumOf(f[1]) > 0.45, `.fill-black should lift to light: ${res.css}`);
    assert.ok(s && lumOf(s[1]) > 0.45, `.stroke-black should lift to light: ${res.css}`);
  });
});
