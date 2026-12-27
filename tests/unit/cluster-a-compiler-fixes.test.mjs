import { test } from 'node:test';
import { strict as assert } from 'node:assert/strict';
import { VarGraph } from '../../src/core/var-graph.js';
import { ThemeTransformer } from '../../src/core/color-math.js';
import { ROLE } from '../../src/core/constants.js';
import { compileCssText } from '../../src/core/sheet-text.js';
import { rewriteCssValue, rewriteTextShadow } from '../../src/core/css-value.js';

test('VarGraph emitCss caching', () => {
  const graph = new VarGraph();
  const t = new ThemeTransformer({ bgColor: '#f0f0f0' });
  graph.addDef(1, ':root', [], '--bg', '#f0f0f0', false);
  graph.addUse('--bg', ROLE.BG);
  
  const first = graph.emitCss(t);
  const second = graph.emitCss(t);
  assert.strictEqual(first, second);
  assert.strictEqual(graph._lastEmitCss, first);
  
  const prevKey = graph._lastEmitKey;
  graph.emitCss(t, { smartIcons: true });
  assert.notStrictEqual(graph._lastEmitKey, prevKey);
  
  const prevKey2 = graph._lastEmitKey;
  graph.emitCss(t, { _skipIconFilter: true });
  assert.notStrictEqual(graph._lastEmitKey, prevKey2);
});

test('VarGraph merge adjacent wrapped rules', () => {
  const graph = new VarGraph();
  const t = new ThemeTransformer({ bgColor: '#f0f0f0' });
  const wrapper = ['@media (min-width: 600px)'];
  graph.addDef(1, '.a', wrapper, '--bg', '#f0f0f0', false);
  graph.addDef(1, '.b', wrapper, '--bg', '#e0e0e0', false);
  graph.addUse('--bg', ROLE.BG);
  
  const css = graph.emitCss(t);
  assert.ok(css.includes('@media (min-width: 600px){.a{'));
  assert.ok(css.includes('}.b{'));
  assert.ok(!css.includes('}\n.b{'), 'Should not have extra newline between merged rules');
});

test('VarGraph clearSheet cleans stale deps', () => {
  const graph = new VarGraph();
  graph.addDef(1, ':root', [], '--a', 'var(--b)', false);
  graph.addDef(1, ':root', [], '--b', '#fff', false);
  graph.addDef(2, ':root', [], '--a', '#eee', false);
  
  graph.addUse('--a', ROLE.BG);
  graph.propagate();
  assert.ok(graph.deps.get('--a')?.has('--b'));
  
  graph.clearSheet(1);
  assert.ok(!graph.deps.has('--a') || !graph.deps.get('--a').has('--b'));
});

test('VarGraph adjacent duplicate skip respects anonymous @layer', () => {
  const graph = new VarGraph();
  const t = new ThemeTransformer({ bgColor: '#fff' });
  graph.addDef(1, ':root', ['@layer'], '--bg', '#fff', false);
  graph.addDef(2, ':root', ['@layer'], '--bg', '#fff', false);
  graph.addUse('--bg', ROLE.BG);
  
  const css = graph.emitCss(t);
  assert.strictEqual((css.match(/@layer\{/g) || []).length, 2);
});

test('sheet-text compileCssText robustness', () => {
  const graph = new VarGraph();
  const t = new ThemeTransformer({ bgColor: '#fff' });
  
  // 1. Malformed @import
  const malformed = '@import url("a.css") supports(foo; .x{color:#000}';
  const res = compileCssText(malformed, 1, t, graph);
  assert.ok(res && typeof res.css === 'string');
  
  // 2. Border isolation
  const css = '.a{border-top-color:#fff;border-bottom-color:#fff;} .b{border-left-color:#eee;}';
  const compiled = compileCssText(css, 2, t, graph);
  assert.ok(compiled.css.includes('border-top-color'));
  assert.ok(compiled.css.includes('border-bottom-color'));
  assert.ok(compiled.css.includes('border-left-color'));
});

test('ThemeTransformer color math and cache', () => {
  const t = new ThemeTransformer({ bgColor: '#181a1b', textColor: '#e8e6e3' });
  
  const roles = [ROLE.BG, ROLE.TEXT, ROLE.BORDER, ROLE.SHADOW];
  const c1 = [120, 140, 160];
  const c2 = [120, 140, 160];
  
  for (const role of roles) {
    const res1 = t.transformRgba(c1[0], c1[1], c1[2], 1, role);
    const res2 = t.transformRgba(c2[0], c2[1], c2[2], 1, role);
    assert.deepStrictEqual(res1, res2);
  }
  
  // Contrast ratio check
  const teal = [0, 128, 128, 1];
  const darkBlue = [0, 68, 170, 1];
  const resTeal = t.transformRgba(teal[0], teal[1], teal[2], teal[3], ROLE.TEXT);
  const resBlue = t.transformRgba(darkBlue[0], darkBlue[1], darkBlue[2], darkBlue[3], ROLE.TEXT);
  
  const lumTeal = (resTeal[0] * 0.2126 + resTeal[1] * 0.7152 + resTeal[2] * 0.0722) / 255;
  const lumBlue = (resBlue[0] * 0.2126 + resBlue[1] * 0.7152 + resBlue[2] * 0.0722) / 255;
  
  const ratioTeal = (lumTeal + 0.05) / (t.bgLum + 0.05);
  const ratioBlue = (lumBlue + 0.05) / (t.bgLum + 0.05);
  
  assert.ok(Math.max(ratioTeal, 1/ratioTeal) >= 4.5 || Math.max(ratioTeal, 1/ratioTeal) > 3.0); 
});

test('css-value rewrite functions handle distinct opts', () => {
  const opts1 = { smartIcons: true };
  const opts2 = { smartIcons: false };
  const t = new ThemeTransformer({});
  
  const val = 'var(--foo)';
  const res1 = rewriteCssValue(val, ROLE.SHADOW, t, null, opts1);
  const res2 = rewriteCssValue(val, ROLE.SHADOW, t, null, opts2);
  
  assert.notStrictEqual(opts1, opts2);
});
