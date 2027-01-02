import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ThemeTransformer } from '../../src/core/color-math.js';
import { DEFAULT_CONFIG } from '../../src/core/config.js';
import { VarGraph } from '../../src/core/var-graph.js';
import { buildBaseCss } from '../../src/core/sheet-base-css.js';
import { rewriteDeclaration } from '../../src/core/sheet-decl.js';
import {
  parseCssTextDeclsMap,
  classifyCssRule,
  canReuseCachedBody,
} from '../../src/core/sheet-rule-core.js';

describe('css-core overhaul invariants', () => {
  it('parseCssTextDeclsMap parses multiple shorthands, quoted semicolons, !important, and last-wins', () => {
    const cssText =
      'background: url("a;b") no-repeat #fff !important; ' +
      'border: 1px solid #ccc; ' +
      'border: 2px dashed #222 !important; ' +
      'color: rgb(1, 2, 3);';
    const map = parseCssTextDeclsMap(cssText);
    assert.deepEqual(map.get('background'), { val: 'url("a;b") no-repeat #fff', imp: true });
    assert.deepEqual(map.get('border'), { val: '2px dashed #222', imp: true });
    assert.deepEqual(map.get('color'), { val: 'rgb(1, 2, 3)', imp: false });
    assert.equal(map.get('missing'), undefined);
  });

  it('classifyCssRule dispatches via numeric rule.type and duck typing without constructor.name', () => {
    const opaque = (obj) => Object.assign(Object.create(null), obj);
    assert.equal(classifyCssRule(opaque({ type: 4, conditionText: '(min-width: 1px)', cssRules: [] })), 'media');
    assert.equal(classifyCssRule(opaque({ type: 12, conditionText: '(display: grid)', cssRules: [] })), 'supports');
    assert.equal(classifyCssRule(opaque({ type: 3, href: 'a.css' })), 'import');
    assert.equal(classifyCssRule(opaque({ type: 7, name: 'fade', cssRules: [] })), 'keyframes');
    assert.equal(classifyCssRule(opaque({ type: 5 })), 'skip');
    assert.equal(classifyCssRule(opaque({ type: 0, nameList: ['base', 'utils'] })), 'layer-stmt');
    assert.equal(classifyCssRule(opaque({ type: 0, name: '--c', initialValue: '#fff' })), 'property');
    assert.equal(classifyCssRule(opaque({ type: 0, containerName: 'card', conditionText: '(min-width: 10px)', cssRules: [] })), 'container');
    assert.equal(classifyCssRule(opaque({ type: 0, start: '.a', cssRules: [] })), 'scope');
    assert.equal(classifyCssRule(opaque({ type: 0, name: 'theme', cssRules: [] })), 'layer-block');
    assert.equal(classifyCssRule(opaque({ type: 0, style: { length: 1 } })), 'nested');
  });

  it('canReuseCachedBody isolates swatch, text-gradient, SVG, thin-bar, and non-card shadow selectors', () => {
    const emptySeen = { _all: false };
    const bordered = new Set(['.btn']);
    assert.equal(canReuseCachedBody({ as: true, sv: false, gf: 0, bg: false, nc: false }, '.plain', emptySeen, bordered), false);
    assert.equal(canReuseCachedBody({ as: false, sv: false, gf: 0, bg: true, nc: false }, '.text-gradient', emptySeen, bordered), false);
    assert.equal(canReuseCachedBody({ as: false, sv: false, gf: 0, bg: true, nc: false }, '.color-swatch', emptySeen, bordered), false);
    assert.equal(canReuseCachedBody({ as: false, sv: false, gf: 0, bg: true, nc: false }, '.card', emptySeen, bordered), true);
    assert.equal(canReuseCachedBody({ as: false, sv: true, gf: 0, bg: false, nc: false }, 'svg text', emptySeen, bordered), false);
    assert.equal(canReuseCachedBody({ as: false, sv: true, gf: 0, bg: false, nc: false }, '.plain', emptySeen, bordered), true);
    assert.equal(canReuseCachedBody({ as: false, sv: false, gf: 0, bg: false, nc: true }, 'header', emptySeen, bordered), false);
    assert.equal(canReuseCachedBody({ as: false, sv: false, gf: 0, bg: false, nc: true }, '.btn', emptySeen, bordered), false);
    assert.equal(canReuseCachedBody({ as: false, sv: false, gf: 0, bg: false, nc: true }, '.card', emptySeen, bordered), true);
  });

  it('VarGraph invariant memo invalidates when conflicting def is added or cleared', () => {
    const t = new ThemeTransformer(DEFAULT_CONFIG);
    const g = new VarGraph();
    g.addDef(1, ':root', [], '--base', '#ffffff', false);
    g.addDef(1, '.theme-light', [], '--base', '#ffffff', false);
    g.addDef(1, ':root', [], '--alias', 'var(--base)', false);
    g.addDef(1, '.theme-light', [], '--alias', 'var(--base)', false);
    g.addUse('--alias', 1);
    const out1 = g.emitCss(t);
    assert.match(out1, /--_dl-b-alias:/);
    // Add conflicting def on sheet 2 — invariant memo must invalidate
    g.addDef(2, '.alt', [], '--base', '#eeeeee', false);
    const out2 = g.emitCss(t);
    assert.match(out2, /\.alt\{/);
    // Clearing sheet 2 restores invariant state cleanly
    g.clearSheet(2);
    const out3 = g.emitCss(t);
    assert.doesNotMatch(out3, /\.alt\{/);
    assert.equal(out3, out1);
  });

  it('buildBaseCss memoizes identical inputs and reacts to theme/option changes', () => {
    const t1 = new ThemeTransformer(DEFAULT_CONFIG);
    const t2 = new ThemeTransformer({ ...DEFAULT_CONFIG, bgColor: '#000000' });
    const a1 = buildBaseCss(t1, DEFAULT_CONFIG, '', '', true, false, '', { usePaletteVars: false });
    const a2 = buildBaseCss(t1, DEFAULT_CONFIG, '', '', true, false, '', { usePaletteVars: false });
    assert.equal(a1, a2);
    const b = buildBaseCss(t2, { ...DEFAULT_CONFIG, bgColor: '#000000' }, '', '', true, false, '', { usePaletteVars: false });
    assert.notEqual(a1, b);
    const c = buildBaseCss(t1, { ...DEFAULT_CONFIG, imageDim: 80 }, '', '', true, false, '', { usePaletteVars: false });
    assert.notEqual(a1, c);
    const d = buildBaseCss(t1, DEFAULT_CONFIG, '', '.x{color:red}', true, false, '', { usePaletteVars: false });
    assert.notEqual(a1, d);
  });

  it('rewriteDeclaration var capture is reentrancy-safe', () => {
    const t = new ThemeTransformer(DEFAULT_CONFIG);
    const outerUses = [];
    const innerUses = [];
    const outerDecl = rewriteDeclaration(
      'background',
      'linear-gradient(var(--outer-a, #fff), var(--outer-b, #eee))',
      false,
      t,
      (name, role) => {
        outerUses.push(name);
        if (name === '--outer-a') {
          rewriteDeclaration(
            'color',
            'linear-gradient(var(--inner-x, #111), #222)',
            false,
            t,
            (inName) => innerUses.push(inName),
            null
          );
        }
      },
      null
    );
    assert.ok(outerDecl.includes('--_dl-b-outer-a'));
    assert.ok(outerDecl.includes('--_dl-b-outer-b'));
    assert.deepEqual(outerUses, ['--outer-a', '--outer-b']);
    assert.deepEqual(innerUses, ['--inner-x']);

    // Replay from cache must emit ONLY outer uses (never polluted by innerUses)
    const replayUses = [];
    rewriteDeclaration(
      'background',
      'linear-gradient(var(--outer-a, #fff), var(--outer-b, #eee))',
      false,
      t,
      (name) => replayUses.push(name),
      null
    );
    assert.deepEqual(replayUses, ['--outer-a', '--outer-b']);
  });
});
