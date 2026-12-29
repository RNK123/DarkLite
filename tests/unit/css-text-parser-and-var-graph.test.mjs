import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_CONFIG, ROLE } from '../../src/core/constants.js';
import { ThemeTransformer } from '../../src/core/color-math.js';
import { scanCssText } from '../../src/core/css-text-parser.js';
import { VarGraph } from '../../src/core/var-graph.js';
import { compileCssText } from '../../src/core/sheet-engine.js';

describe('scanCssText & compileCssText', () => {
  const tr = new ThemeTransformer(DEFAULT_CONFIG);

  it('skips non-color rules, @font-face, @keyframes, @media print, and prefers-color-scheme: dark', () => {
    const css = `
      /* comment with { color: red; } */
      @import url("extra.css") screen;
      @import "print-only.css" print;
      @layer reset, base, utilities;
      @font-face { font-family: Inter; src: url(inter.woff2); }
      @keyframes spin { from { transform: rotate(0); } to { transform: rotate(360deg); } }
      @media print { body { background: white; color: black; } }
      @media (prefers-color-scheme: dark) { body { background: #101010; color: #eee; } }
      .layout-only { display: flex; padding: 12px; gap: 8px; }
      @layer base {
        body { margin: 0; background-color: #ffffff; color: #111111 !important; }
      }
      .btn {
        padding: 8px;
        background: #f3f4f6;
        &:hover { background: #e5e7eb; }
      }
    `;
    const vg = new VarGraph();
    const res = compileCssText(css, 1, tr, vg, { smartIcons: true }, 'https://cdn.example.com/app.css');

    assert.equal(res.crossOriginImports.length, 1);
    assert.equal(res.crossOriginImports[0].url, 'https://cdn.example.com/extra.css');
    assert.ok(res.css.includes('@layer reset, base, utilities;'));
    assert.ok(res.css.includes('@layer base{'));
    assert.ok(!res.css.includes('layout-only'));
    assert.ok(!res.css.includes('font-face'));
    assert.ok(!res.css.includes('keyframes'));
    assert.ok(!res.css.includes('print'));
    assert.ok(!res.css.includes('prefers-color-scheme: dark'));
    assert.ok(res.css.includes('!important'));
    assert.ok(res.css.includes('&:hover{'));
  });

  it('handles quoted strings with braces and comments cleanly', () => {
    const css = `.icon::before { content: "{ /* fake */ }"; color: #000000; }`;
    const scanned = scanCssText(css);
    assert.equal(scanned.nodes.length, 1);
    assert.equal(scanned.nodes[0].d.length, 1);
    assert.equal(scanned.nodes[0].d[0][0], 'color');
  });
});

describe('VarGraph — demand-driven role propagation & ordering', () => {
  const tr = new ThemeTransformer(DEFAULT_CONFIG);

  it('emits ONLY demanded roles (not unused variants)', () => {
    const vg = new VarGraph();
    vg.addDef(1, ':root', [], '--only-text', '#111111', false);
    vg.addDef(1, ':root', [], '--unused', '#ffffff', false);
    vg.addUse('--only-text', ROLE.TEXT);

    const out = vg.emitCss(tr);
    assert.ok(out.includes('--_dl-t-only-text:'));
    assert.ok(!out.includes('--_dl-b-only-text:'));
    assert.ok(!out.includes('--_dl-r-only-text:'));
    assert.ok(!out.includes('unused'));
    assert.equal(vg.varCount, 1);
  });

  it('propagates across multi-hop alias chains and handles cycles safely', () => {
    const vg = new VarGraph();
    vg.addDef(1, ':root', [], '--base', '#ffffff', false);
    vg.addDef(1, ':root', [], '--surface', 'var(--base)', false);
    vg.addDef(1, ':root', [], '--card', 'var(--surface)', false);
    vg.addDef(1, ':root', [], '--loop-a', 'var(--loop-b)', false);
    vg.addDef(1, ':root', [], '--loop-b', 'var(--loop-a)', false);
    vg.addUse('--card', ROLE.BG);
    vg.addUse('--loop-a', ROLE.BG);

    const out = vg.emitCss(tr);
    assert.ok(out.includes('--_dl-b-base:#181a1b'));
    assert.ok(out.includes('--_dl-b-surface:var(--_dl-b-base, var(--base))'));
    assert.ok(out.includes('--_dl-b-card:var(--_dl-b-surface, var(--surface))'));
  });

  it('propagates triplet roles inside hsl(var(--raw)) definitions', () => {
    const vg = new VarGraph();
    vg.addDef(1, ':root', [], '--raw-bg', '0 0% 100%', false);
    vg.addDef(1, ':root', [], '--bg', 'hsl(var(--raw-bg))', false);
    vg.addUse('--bg', ROLE.BG);

    const out = vg.emitCss(tr);
    assert.ok(out.includes('--_dl-hb-raw-bg:'));
    assert.ok(out.includes('--_dl-b-bg:hsl(var(--_dl-hb-raw-bg, var(--raw-bg)))'));
  });

  it('preserves strict (sheetId, seq) cascade order when later sheets override :root vars', () => {
    const vg = new VarGraph();
    vg.addDef(1, ':root', [], '--page-bg', '#ffffff', false);
    vg.addDef(2, ':root', [], '--page-bg', '#e5e7eb', false);
    vg.addUse('--page-bg', ROLE.BG);

    // Same-selector cross-sheet override prunes the dead earlier value while keeping the winning Sheet 2 value.
    const out = vg.emitCss(tr);
    const v1 = tr.transformCss('#ffffff', ROLE.BG);
    const v2 = tr.transformCss('#e5e7eb', ROLE.BG);
    assert.ok(out.includes(v2), `Sheet 2 override must be emitted: ${out}`);
    assert.ok(!out.includes(v1), `Dead Sheet 1 same-selector override should be pruned: ${out}`);

    // Different selectors across sheets still preserve strict (sheetId, seq) cascade order.
    const vg2 = new VarGraph();
    vg2.addDef(1, ':root', [], '--page-bg', '#ffffff', false);
    vg2.addDef(2, 'html', [], '--page-bg', '#e5e7eb', false);
    vg2.addUse('--page-bg', ROLE.BG);
    const out2 = vg2.emitCss(tr);
    const i1 = out2.indexOf(v1);
    const i2 = out2.indexOf(v2);
    assert.ok(i1 >= 0 && i2 > i1, `Sheet 2 override must appear after sheet 1: ${out2}`);
  });

  it('clears only removed sheet definitions via clearSheet()', () => {
    const vg = new VarGraph();
    vg.addDef(1, ':root', [], '--a', '#ffffff', false);
    vg.addDef(2, ':root', [], '--b', '#eeeeee', false);
    vg.addUse('--a', ROLE.BG);
    vg.addUse('--b', ROLE.BG);
    vg.clearSheet(1);
    const out = vg.emitCss(tr);
    assert.ok(!out.includes('--_dl-b-a'));
    assert.ok(out.includes('--_dl-b-b'));
  });

  it('handles unquoted data: URI semicolons, DeepL --dl-* vars, Preflight resets, gradient text & popup elevation', () => {
    const vg = new VarGraph();
    const css = `
      button { background-color: transparent; background-image: none; }
      :root { --dl-surface: #ffffff; }
      .icon { background-image: url(data:image/svg+xml;charset=utf-8,%3Csvg%20xmlns%3D%22http%3A%2F%2Fwww.w3.org%2F2000%2Fsvg%22%3E%3Cpath%20fill%3D%22%23000%22%20d%3D%22M0%200h8v8H0z%22%2F%3E%3C%2Fsvg%3E); }
      .deepl-menu { background-color: var(--dl-surface); }
      .tw-menu { background-color: rgb(255 255 255 / var(--tw-bg-opacity, 1)); }
      .elev-menu { background-color: #ffffff; box-shadow: 0 8px 24px rgba(0, 0, 0, 0.16); }
      .reset-later { background-color: transparent; }
      .grad-title { background-image: linear-gradient(90deg, #1a73e8, #9333ea); -webkit-background-clip: text; background-clip: text; color: transparent; }
    `;
    const res = compileCssText(css, 1, tr, vg, { smartIcons: true });
    const vars = vg.emitCss(tr);
    // Top-of-sheet Preflight button reset is suppressed so it never clobbers menus/avatars
    assert.ok(!res.css.includes('button{background-color:transparent'), `Premature reset leaked: ${res.css}`);
    // Later explicit reset IS preserved
    assert.ok(res.css.includes('.reset-later{background-color:transparent;}'), `Later reset dropped: ${res.css}`);
    // DeepL `--dl-surface` transformed without colliding with internal `--_dl-` prefix
    assert.ok(res.css.includes('var(--_dl-b-dl-surface, var(--dl-surface))'));
    assert.ok(vars.includes('--_dl-b-dl-surface:#181a1b'));
    // Tailwind v3 dynamic alpha transformed
    assert.ok(res.css.includes('rgb(24 26 27 / var(--tw-bg-opacity, 1))'));
    // Unquoted data:image/svg+xml NOT truncated at `;charset=utf-8` and fill #000 was rewritten
    assert.ok(res.css.includes('url(data:image/svg+xml;charset=utf-8,') && res.css.includes('%2Fsvg%3E);'), `Data URI malformed: ${res.css}`);
    assert.ok(!res.css.includes('%23000'), `SVG fill #000 not rewritten: ${res.css}`);
    // Elevated white popup card gets elevated surface color distinct from base #181a1b
    assert.ok(res.css.includes(`.elev-menu{background-color:${tr.elevatedCss};`), `Expected elevated surface in: ${res.css}`);
    assert.notEqual(tr.elevatedCss, tr.bgCss);
    // Gradient text uses ROLE.TEXT (bright blue/purple, NOT dark BG)
    const gradMatch = res.css.match(/\.grad-title\{background-image:linear-gradient\(90deg,\s*(#[0-9a-f]{6})/i);
    assert.ok(gradMatch, `Expected rewritten grad-title: ${res.css}`);
    const rByte = parseInt(gradMatch[1].slice(1, 3), 16);
    const gByte = parseInt(gradMatch[1].slice(3, 5), 16);
    const bByte = parseInt(gradMatch[1].slice(5, 7), 16);
    assert.ok(Math.max(rByte, gByte, bByte) > 170, `Gradient text should stay bright, got ${gradMatch[1]}`);
  });

  it('preserves background-clip:text when background shorthand is rewritten (static, var(), composite, utility)', () => {
    const vg = new VarGraph();
    const css = `
      :root { --g1: #4285f4; --g2: #9b72cb; --full-grad: linear-gradient(90deg, #4285f4, #9b72cb); }
      .ai-pro { background: linear-gradient(90deg, #4285f4, #9b72cb); -webkit-background-clip: text; background-clip: text; color: transparent; }
      .ai-ultra { background: linear-gradient(90deg, var(--g1), var(--g2)); -webkit-background-clip: text; background-clip: text; -webkit-text-fill-color: transparent; }
      .ai-var { background: var(--full-grad); -webkit-background-clip: text; background-clip: text; color: transparent; }
      .ai-anim { background: linear-gradient(90deg, #4285f4, #9b72cb) 0 0 / 200% no-repeat; -webkit-background-clip: text; background-clip: text; color: transparent; }
      .ai-solid { background: #1a73e8; -webkit-background-clip: text; background-clip: text; color: transparent; }
      .bg-clip-text { -webkit-background-clip: text; background-clip: text; }
      .grad-util { background: linear-gradient(90deg, var(--g1), var(--g2)); }
    `;
    const res = compileCssText(css, 1, tr, vg, { smartIcons: true });
    // 1. Static single-gradient shorthand with background-clip:text narrows to background-image: (never resets background-clip!)
    assert.match(res.css, /\.ai-pro\{background-image:linear-gradient\(/, `Expected background-image for .ai-pro: ${res.css}`);
    assert.doesNotMatch(res.css, /\.ai-pro\{[^}]*\bbackground:/, `Shorthand background: would reset background-clip:text in .ai-pro: ${res.css}`);
    // 2. var()-bearing single-gradient shorthand with background-clip:text narrows to background-image: using ROLE.TEXT shadow vars
    assert.match(res.css, /\.ai-ultra\{background-image:linear-gradient\(90deg,\s*var\(--_dl-t-g1/, `Expected background-image with ROLE.TEXT vars for .ai-ultra: ${res.css}`);
    assert.doesNotMatch(res.css, /\.ai-ultra\{[^}]*\bbackground:/, `Shorthand background: would reset background-clip:text in .ai-ultra: ${res.css}`);
    // 3. Opaque var(--full-grad) shorthand cannot be narrowed, so delta rule MUST re-emit background-clip:text
    assert.match(res.css, /\.ai-var\{background:var\(--_dl-t-full-grad, var\(--full-grad\)\);[^}]*-webkit-background-clip:text;background-clip:text;/, `Expected background-clip:text restored for .ai-var: ${res.css}`);
    // 4. Composite shorthand with position/size/repeat cannot be narrowed, so delta rule MUST re-emit background-clip:text
    assert.match(res.css, /\.ai-anim\{background:linear-gradient\([^}]*-webkit-background-clip:text;background-clip:text;/, `Expected background-clip:text restored for .ai-anim: ${res.css}`);
    // 5. Solid color shorthand with background-clip:text narrows to background-color: (never resets background-clip!)
    assert.match(res.css, /\.ai-solid\{background-color:#[0-9a-f]{6};/, `Expected background-color for .ai-solid: ${res.css}`);
    assert.doesNotMatch(res.css, /\.ai-solid\{[^}]*\bbackground:/, `Shorthand background: would reset background-clip:text in .ai-solid: ${res.css}`);
    // 6. Utility class var()-bearing single-gradient shorthand narrows to background-image: so separate .bg-clip-text survives
    assert.match(res.css, /\.grad-util\{background-image:linear-gradient\(/, `Expected background-image for .grad-util: ${res.css}`);
    assert.doesNotMatch(res.css, /\.grad-util\{[^}]*\bbackground:/, `Shorthand background: would clobber sibling .bg-clip-text: ${res.css}`);
  });

  it('lifts low-alpha static hairline/tint over single-def :root RGB triplet vars (antigravity.google regression)', () => {
    const vg = new VarGraph();
    const css = `
      :root {
        --grey-1000-rgb: 33, 34, 38;
        --grey-400-rgb: 183, 191, 217;
        --theme-outline: rgba(var(--grey-1000-rgb), .06);
        --theme-pill: rgba(var(--grey-400-rgb), .1);
        --multi-rgb: 33, 34, 38;
      }
      .dark { --multi-rgb: 230, 234, 240; }
      .hero-btn { border: 1px solid var(--theme-outline); background: var(--theme-pill); }
      .nav-btn { border: 1px solid rgba(var(--grey-1000-rgb), .12); }
      .dyn-btn { border: 1px solid rgba(var(--multi-rgb), .12); }
    `;
    const res = compileCssText(css, 1, tr, vg);
    const vars = vg.emitCss(tr);
    // Single-def dark hairline var lifts to light hairlineLiftRgb (212,218,224), not invisible dark grey (84,87,91)
    assert.match(vars, /--_dl-r-theme-outline:rgba\(212,218,224,0\.075\)/, `Expected light hairline in vars: ${vars}`);
    // Single-def cool-grey pill bg tint lifts to light hoverLiftRgb (240,244,248)
    assert.match(vars, /--_dl-b-theme-pill:rgba\(240,244,248,0\.1\)/, `Expected lifted pill bg in vars: ${vars}`);
    // Direct rule with low-alpha single-def :root triplet var also lifts
    assert.match(res.css, /\.nav-btn\{border-color:rgba\(212,218,224,0\.15\)/, `Expected lifted nav-btn border: ${res.css}`);
    // Multi-definition triplet var stays dynamic var(--_dl-rr-...)
    assert.match(res.css, /\.dyn-btn\{border-color:rgba\(var\(--_dl-rr-multi-rgb/, `Expected dynamic multi-def var: ${res.css}`);
  });
});
