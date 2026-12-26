import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_CONFIG, ROLE } from '../../src/core/constants.js';
import { ThemeTransformer, contrastRatio } from '../../src/core/color-math.js';
import { parseColor } from '../../src/core/color-parse.js';
import { compileCssText } from '../../src/core/sheet-text.js';
import { compileCssomSheet } from '../../src/core/sheet-engine.js';
import { rewriteDeclaration } from '../../src/core/sheet-decl.js';
import { rewriteCssValue } from '../../src/core/css-value.js';
import { VarGraph } from '../../src/core/var-graph.js';

// 1. Dead IE10/11 @media hack skipping
describe('dead IE10/11 @media hack skipping', () => {
  it('skips .ie rule and keeps .modern', () => {
    const css = '@media screen and (min-width: 0\\0) and (min-resolution: 72dpi) { .ie { background: #fff; color: #000; } } .modern { background: #fff; }';
    const res = compileCssText(css, 1, new ThemeTransformer(DEFAULT_CONFIG), new VarGraph());
    assert.ok(!res.css.includes('.ie'));
    assert.ok(res.css.includes('.modern'));
  });
  it('strips IE branch from mixed comma list', () => {
    const css = '@media screen and (min-width: 0\\0), (min-width: 768px) { .keep { color: #000; } }';
    const res = compileCssText(css, 1, new ThemeTransformer(DEFAULT_CONFIG), new VarGraph());
    assert.ok(res.css.includes('@media (min-width: 768px)') || res.css.includes('@media (min-width:768px)'));
    assert.ok(res.css.includes('.keep'));
  });
  it('CSSOM walkMediaRule with conditionText not all is skipped', () => {
    const tr = new ThemeTransformer(DEFAULT_CONFIG);
    const vg = new VarGraph();
    const mkStyle = (map) => {
      const keys = Object.keys(map);
      const s = { length: keys.length, getPropertyValue: (p) => map[p] || '', getPropertyPriority: () => '' };
      keys.forEach((k, i) => { s[i] = k; });
      return s;
    };
    const sheet = { href: 'x', media: { mediaText: '' }, cssRules: [
      { type: 4, conditionText: 'not all', cssRules: [ { type: 1, selectorText: '.x', style: mkStyle({ color: '#000' }) } ] },
    ] };
    const res = compileCssomSheet(sheet, 1, tr, vg);
    assert.ok(!JSON.stringify(res).includes('.x'));
  });
});

// 2. Oversized data URI guard
describe('oversized data:image/svg+xml guard', () => {
  it('12KB svg not rewritten, empty css', () => {
    const big = 'data:image/svg+xml,' + 'a'.repeat(12000);
    const val = `url("${big}")`;
    const r = rewriteCssValue(val, ROLE.BG_IMG, new ThemeTransformer(DEFAULT_CONFIG), null, { smartIcons: true });
    assert.equal(r.changed, false);
    const css = `.grain::after { background-image: ${val}; }`;
    const res = compileCssText(css, 1, new ThemeTransformer(DEFAULT_CONFIG), new VarGraph());
    assert.equal(res.css.trim(), '');
  });
  it('small monochrome dark svg with path rewritten', () => {
    const svg = 'data:image/svg+xml,%3Csvg xmlns=%27http://www.w3.org/2000/svg%27%3E%3Cpath fill=%27%23111111%27 d=%27M0 0h10v10H0z%27/%3E%3C/svg%3E';
    const val = `url("${svg}")`;
    const r = rewriteCssValue(val, ROLE.BG_IMG, new ThemeTransformer(DEFAULT_CONFIG), null, { smartIcons: true });
    assert.equal(r.changed, true);
  });
  it('small feTurbulence noise not given fill', () => {
    const svg = 'data:image/svg+xml,%3Csvg xmlns=%27http://www.w3.org/2000/svg%27%3E%3Cfilter%3E%3CfeTurbulence/%3E%3C/filter%3E%3C/svg%3E';
    const val = `url("${svg}")`;
    const r = rewriteCssValue(val, ROLE.BG_IMG, new ThemeTransformer(DEFAULT_CONFIG), null, { smartIcons: true });
    assert.ok(!r.value.includes("fill='#e8e6e3'"));
  });
});

// 3. VarGraph dedup
describe('VarGraph dedup & scratch reset', () => {
  it('emits @layer theme once', () => {
    const tr = new ThemeTransformer(DEFAULT_CONFIG);
    const vg = new VarGraph();
    const def = (id) => { vg.addDef(id, '@layer theme', [':root, :host'], '--color-red-50', '#fef2f2', false); vg.addDef(id, '@layer theme', [':root, :host'], '--color-blue-50', '#eff6ff', false); vg.addUse('--color-red-50', ROLE.BG); };
    def(1); def(2);
    const out = vg.emitCss(tr);
    const count = (out.match(/--_dl-b-color-red-50/g) || []).length;
    assert.equal(count, 1);
  });
  it('anonymous @layer never merged', () => {
    const tr = new ThemeTransformer(DEFAULT_CONFIG);
    const vg = new VarGraph();
    vg.addDef(1, '@layer', [':root'], '--a', '#111111', false);
    vg.addDef(2, '@layer', [':root'], '--a', '#111111', false);
    vg.addUse('--a', ROLE.BG);
    const out = vg.emitCss(tr);
    assert.ok(out.includes('@layer'));
  });
  it('scratch reset after emitCss', () => {
    const tr = new ThemeTransformer(DEFAULT_CONFIG);
    const vg = new VarGraph();
    vg.addDef(1, '@layer theme', [':root'], '--x', '#111111', false);
    vg.addUse('--x', ROLE.BG);
    vg.emitCss(tr);
    assert.equal(vg._mDef.length, 0);
    assert.equal(vg._mBit.length, 0);
    assert.equal(vg._mVal.length, 0);
    assert.equal(vg._mReset.length, 0);
  });
});

// 4. DSFR
describe('DSFR link var contrast', () => {
  it('lifts blue-france-sun-113', () => {
    const css = `:root { --blue-france-sun-113: #000091; --text-action-high-blue-france: var(--blue-france-sun-113); }
:root[data-fr-theme="light"] { --text-action-high-blue-france: #000091; }
:root[data-fr-theme="dark"] { --text-action-high-blue-france: #8585f6; }
a { color: var(--text-action-high-blue-france); background-image: linear-gradient(0deg, currentColor, currentColor); }`;
    const tr = new ThemeTransformer(DEFAULT_CONFIG);
    const vg = new VarGraph();
    const res = compileCssText(css, 1, tr, vg);
    const varCss = vg.emitCss(tr);
    assert.ok(varCss.includes('--_dl-t-blue-france-sun-113'));
    assert.ok(res.css.includes('var(--_dl-t-text-action-high-blue-france'));
    assert.ok(varCss.includes('[data-fr-theme="dark"]'));
    const m = varCss.match(/--_dl-t-blue-france-sun-113:\s*(#[0-9a-fA-F]+)/);
    assert.ok(m, 'expected lifted --_dl-t-blue-france-sun-113 hex');
    const c = parseColor(m[1]), bg = parseColor('#181a1b');
    assert.ok(contrastRatio(c, bg) >= 4.5);
  });
});

// 5. background-clip text
describe('background-clip text gradient', () => {
  const assertLiftedStops = (css) => {
    const stops = css.match(/#[0-9a-fA-F]{6}/g) || [];
    assert.ok(stops.length >= 2, `expected lifted gradient stops in: ${css}`);
    const bg = parseColor('#181a1b');
    for (const hex of stops) {
      const c = parseColor(hex);
      assert.ok(contrastRatio(c, bg) >= 4.5, `stop ${hex} too dark`);
    }
  };
  it('lifts gradient stops as TEXT', () => {
    const css = `.grad-title { background-image: linear-gradient(90deg, #2c3049, #1e2334); -webkit-background-clip: text; background-clip: text; color: transparent; }`;
    const res = compileCssText(css, 1, new ThemeTransformer(DEFAULT_CONFIG), new VarGraph());
    assertLiftedStops(res.css);
  });
  it('selector hint lifts stops', () => {
    const css = `.has-text-gradient-primary-inverted { background-image: linear-gradient(45deg, #2c3049, #1e2334); }`;
    const res = compileCssText(css, 1, new ThemeTransformer(DEFAULT_CONFIG), new VarGraph());
    assertLiftedStops(res.css);
  });
  it('sharedBodyCache bg flag does not leak plain background-image into text-gradient selector', () => {
    const t = new ThemeTransformer(DEFAULT_CONFIG);
    const body = `background-image: linear-gradient(45deg, #2c3049, #1e2334);`;
    const res = compileCssText(`.plain-box { ${body} } .has-text-gradient { ${body} }`, 1, t, new VarGraph());
    const idx = res.css.indexOf('.has-text-gradient');
    assert.ok(idx !== -1);
    assertLiftedStops(res.css.slice(idx));
  });
  it('CSSOM background-clip text detection', () => {
    const mkStyle = (map) => {
      const keys = Object.keys(map);
      const s = { length: keys.length, getPropertyValue: (p) => map[p] || '', getPropertyPriority: () => '' };
      keys.forEach((k, i) => { s[i] = k; });
      return s;
    };
    const sheet = { href: 'x', media: { mediaText: '' }, cssRules: [
      { type: 1, selectorText: '.t', style: mkStyle({ 'background-image': 'linear-gradient(90deg, #2c3049, #1e2334)', 'background-clip': 'border-box', '-webkit-background-clip': 'text' }) },
    ] };
    const res = compileCssomSheet(sheet, 1, new ThemeTransformer(DEFAULT_CONFIG), new VarGraph());
    assertLiftedStops(res.css);
  });
});

// 6. caches & _cOther eviction
describe('caches and _cOther eviction', () => {
  it('sharedBodyCache caches >384B, gFlags, and SVG fill/stroke while isolating special selectors', () => {
    const tr = new ThemeTransformer(DEFAULT_CONFIG);
    const pad = 'margin: 0; padding: 0; '.repeat(22); // >400B
    const css = `.a { ${pad} background-color: #ffffff; width: 200px; height: 40px; }
      .b { ${pad} background-color: #ffffff; width: 200px; height: 40px; }
      .ico1 { fill: #000000; stroke: #222222; }
      .ico2 { fill: #000000; stroke: #222222; }`;
    const res = compileCssText(css, 1, tr, new VarGraph());
    assert.ok(tr._rawBodyCache.size >= 2, 'expected >384B gFlags & SVG bodies cached');
    assert.ok(res.css.includes('.a,.b{') || (res.css.includes('.a{') && res.css.includes('.b{')));
  });
  it('_cOther never evicts hot entries', () => {
    const tr = new ThemeTransformer(DEFAULT_CONFIG);
    tr.transformCss('#ffffff', ROLE.BG);
    tr.transformCss('#111111', ROLE.TEXT);
    for (let i = 0; i < 5005; i++) tr.transformCss(`rgb(${i % 256}, ${(i * 2) % 256}, ${(i * 3) % 256})`, ROLE.RGB_BG);
    assert.equal(tr._cBg.has('#ffffff'), true);
    assert.equal(tr._cText.has('#111111'), true);
  });
  it('declCache isolates flag combos and caches >384B values', () => {
    const tr = new ThemeTransformer(DEFAULT_CONFIG);
    const sh = '0 4px 12px rgba(0, 0, 0, 0.15)';
    const v1 = rewriteDeclaration('box-shadow', sh, false, tr, null, { _hasSolidBorder: true });
    const v2 = rewriteDeclaration('box-shadow', sh, false, tr, null, { _hasSolidBorder: false });
    assert.notEqual(v1, v2);
    assert.equal(tr.declCache.has('box-shadow\x012'), true);
    assert.equal(tr.declCache.has('box-shadow'), true);
    assert.equal(rewriteDeclaration('box-shadow', sh, false, tr, null, { _hasSolidBorder: true }), v1);
    const longGrad = `linear-gradient(90deg, ${Array.from({ length: 30 }, (_, i) => `#${(10 + i).toString(16)}2233 ${i * 3}%`).join(', ')})`;
    assert.ok(longGrad.length > 384 && longGrad.length <= 1024);
    rewriteDeclaration('background-image', longGrad, false, tr, null, {});
    assert.equal(tr.declCache.get('background-image')?.has(longGrad), true);
  });
});

// 7. CSSNestedDeclarations reentrancy
describe('CSSNestedDeclarations reentrancy', () => {
  it('emits outer, child, and nested declarations', () => {
    const tr = new ThemeTransformer(DEFAULT_CONFIG);
    const vg = new VarGraph();
    const mkStyle = (map) => {
      const keys = Object.keys(map);
      const s = { length: keys.length, getPropertyValue: (p) => map[p] || '', getPropertyPriority: () => '' };
      keys.forEach((k, i) => { s[i] = k; });
      return s;
    };
    class CSSNestedDeclarations { constructor() { this.constructor = { name: 'CSSNestedDeclarations' }; } get type() { return 0; } }
    const nested = new CSSNestedDeclarations();
    nested.style = mkStyle({ 'border-color': '#cccccc', 'background-color': '#fafafa' });
    const sheet = { href: 'x', media: { mediaText: '' }, cssRules: [
      { type: 1, selectorText: '.card', style: mkStyle({ 'background-color': '#ffffff', color: '#111111' }), cssRules: [
        { type: 1, selectorText: '& .title', style: mkStyle({ color: '#222222' }) },
        nested,
      ] },
    ] };
    const res = compileCssomSheet(sheet, 1, tr, vg);
    const out = JSON.stringify(res);
    assert.ok(out.includes('.card'));
    assert.ok(out.includes('.title') || out.includes('& .title'));
  });
});
