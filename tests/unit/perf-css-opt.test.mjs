import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createRuleCoalescer, isUnsafeCoalesceSelector } from '../../src/core/sheet-coalesce.js';
import { compileCssText } from '../../src/core/sheet-text.js';
import { ThemeTransformer as ColorTransformer } from '../../src/core/color-math.js';
import { ROLE } from '../../src/core/constants.js';
import { stripInlineComments } from '../../src/core/css-text-parser.js';
import { isNonCardShadowSelector, classifyColorSwatchSelector } from '../../src/core/sheet-decl.js';
import { mightBeColorVarValue } from '../../src/core/css-value.js';
import { VarGraph } from '../../src/core/var-graph.js';

test('coalescer merges safe adjacent identical bodies', () => {
  const out = [];
  const c = createRuleCoalescer(out);
  c.push('a', 'x:1');
  c.push('b', 'x:1');
  c.flush();
  assert.deepEqual(out, ['a,b{x:1}']);
});

test('coalescer preserves non-adjacent cascade order', () => {
  const out = [];
  const c = createRuleCoalescer(out);
  c.push('a', 'x:1');
  c.push('b', 'x:2');
  c.push('c', 'x:1');
  c.flush();
  assert.deepEqual(out, ['a{x:1}', 'b{x:2}', 'c{x:1}']);
});

test('coalescer never merges unsafe selectors', () => {
  const unsafe = ['::-webkit-scrollbar', ':-moz-focusring', ':-ms-input-placeholder', '::part(btn)', '::slotted(span)', ':has(.a)', '::unknown-pseudo'];
  for (const sel of unsafe) {
    const out = [];
    const c = createRuleCoalescer(out);
    c.push('safe', 'x:1');
    c.push(sel, 'x:1');
    c.push('safe2', 'x:1');
    c.flush();
    assert.ok(!out.some((s) => s.includes(',')), sel);
    assert.ok(isUnsafeCoalesceSelector(sel));
  }
});

test('coalescer allows standard safe pseudo-elements', () => {
  const out = [];
  const c = createRuleCoalescer(out);
  c.push('a::before', 'x:1');
  c.push('b::after', 'x:1');
  c.flush();
  assert.deepEqual(out, ['a::before,b::after{x:1}']);
});

test('stripInlineComments', () => {
  assert.equal(stripInlineComments('a/*x*/b'), 'ab');
  assert.equal(stripInlineComments('"/*keep*/"'), '"/*keep*/"');
  assert.equal(stripInlineComments("'it\\'s /*x*/'"), "'it\\'s /*x*/'");
  assert.equal(stripInlineComments("url(https://a.com/*b*/c.png)"), "url(https://a.com/*b*/c.png)");
  assert.equal(stripInlineComments("url('/*keep*/')"), "url('/*keep*/')");
  assert.equal(stripInlineComments("foo-url(/*strip*/)"), "foo-url()");
});

test('isNonCardShadowSelector', () => {
  assert.equal(isNonCardShadowSelector('   '), false);
  assert.equal(isNonCardShadowSelector(' , '), false);
  assert.equal(isNonCardShadowSelector('button.primary'), true);
  assert.equal(isNonCardShadowSelector('.card'), false);
  assert.equal(isNonCardShadowSelector('button, input'), true);
  assert.equal(isNonCardShadowSelector('button, .card'), false);
});

test('classifyColorSwatchSelector', () => {
  assert.equal(classifyColorSwatchSelector('   '), 0);
});

test('mightBeColorVarValue', () => {
  const trueVals = [
    'var(--x)', 'rgb(1,2,3)', 'hsl(0 0% 50%)', 'oklch(0.5 0.1 200)', 'lab(50% 0 0)',
    'lch(50% 0 0)', 'hwb(0 0% 0%)', 'color(srgb 1 0 0)', 'color-mix(in srgb, red, blue)',
    'light-dark(white, black)', 'linear-gradient(red, blue)', "url('data:image/svg+xml,...')"
  ];
  for (const v of trueVals) assert.equal(mightBeColorVarValue(v), true, v);
  for (const v of ['calc(10px + 2px)', 'cubic-bezier(0.4, 0, 0.2, 1)', '16px', '400']) {
    assert.equal(mightBeColorVarValue(v), false, v);
  }
});

test('VarGraph propagate repeated calls', () => {
  const g = new VarGraph();
  g.addDef(1, ':root', [], '--a', 'red', false);
  g.addUse('--a', 1);
  g.propagate();
  const first = new Map(g.roles);
  g.addDef(1, ':root', [], '--b', 'var(--a)', false);
  g.addUse('--b', 2);
  g.propagate();
  assert.ok(g.roles.has('--a'));
  assert.ok(g.roles.has('--b'));
  assert.notDeepEqual(new Map(g.roles), first);
});

test('ColorTransformer cache eviction', () => {
  const t = new ColorTransformer({ bgColor: '#181a1b', textColor: '#e8e6e3' });
  for (let i = 0; i < 3000; i++) {
    t.transformCss(`#${i.toString(16).padStart(6, '0')}`, ROLE.BG);
  }
  for (let i = 0; i < 1096; i++) {
    t.transformCss(`#${(i + 4096).toString(16).padStart(6, '0')}`, ROLE.RGB_BG);
  }
  const beforeBg = t._cBg.size;
  t.transformCss('#123456', ROLE.RGB_BG);
  assert.equal(t._cacheSize, t._cBg.size + t._cText.size + t._cBorder.size + t._cShadow.size + [...t._cOther.values()].reduce((a, m) => a + m.size, 0));
  assert.ok(t._cacheSize <= 4096);
  assert.equal(t._cBg.size, beforeBg, 'hot BG cache should not be evicted before rare _cOther');
});

test('compileCssText retheme parity & flatPlan >512 unique bodies', () => {
  const rules = [];
  for (let i = 0; i < 600; i++) {
    const hex = (0x800000 + i * 17).toString(16).padStart(6, '0');
    rules.push(`.c${i}-a{background-color:#${hex};padding:4px 8px;margin:2px;display:block}.c${i}-b{background-color:#${hex};padding:4px 8px;margin:2px;display:block}`);
  }
  const css = rules.join('\n');
  assert.ok(css.length >= 65536);
  const t1 = new ColorTransformer({ bgColor: '#181a1b', textColor: '#e8e6e3' });
  const res = compileCssText(css, 's1', t1, null, { recordFlatPlan: true });
  assert.ok(res.flatPlan && res.flatPlan._flatPlan, 'flatPlan should remain active for >512 unique bodies');
  assert.ok(res.flatPlan.bodies.length >= 600);
  const t2 = new ColorTransformer({ bgColor: '#000000', textColor: '#ffffff' });
  const rethemed = compileCssText(css, 's1', t2, null, null, '', res.flatPlan);
  assert.ok(rethemed.css.includes('.c0-a,.c0-b{'), 'adjacent identical bodies should coalesce on flatPlan retheme');
});

test('coalescer refuses Firefox-invalid Chromium pseudo-classes', () => {
  for (const sel of [':host-context(.dark) a', 'input:-internal-autofill-selected', 'x-el:state(open)', 'dialog:popover-open', 'details:open']) {
    assert.equal(isUnsafeCoalesceSelector(sel), true, `Expected unsafe selector: ${sel}`);
  }
});

test('stripInlineComments strips unclosed /* comment at EOF', () => {
  assert.equal(stripInlineComments('.a{color:red} /* unclosed'), '.a{color:red} ');
  assert.equal(stripInlineComments('/* only comment'), '');
});
