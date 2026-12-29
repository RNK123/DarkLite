import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { compileCssText } from '../../src/core/sheet-text.js';
import { ThemeTransformer } from '../../src/core/color-math.js';
import { VarGraph } from '../../src/core/var-graph.js';
import { readSeenMask, applySeenMask } from '../../src/core/sheet-decl.js';
import { DEFAULT_CONFIG, ROLE } from '../../src/core/constants.js';

describe('border-image-source seen tracking & VarGraph cross-sheet optimization', () => {
  const tr = new ThemeTransformer(DEFAULT_CONFIG);

  it('suppresses border-image-source:none when only background-image was seen, preserves it after border-image', () => {
    const r1 = compileCssText(
      '.a { background-image: linear-gradient(#fff, #000); } .b { border-image-source: none; }',
      1, tr, new VarGraph()
    );
    assert.equal(r1.css.includes('border-image-source'), false, `unexpected border-image-source: ${r1.css}`);

    const r2 = compileCssText(
      '.a { border-image-source: linear-gradient(#fff, #000); } .b { border-image-source: none; }',
      1, tr, new VarGraph()
    );
    assert.ok(r2.css.includes('border-image-source:none'), `expected border-image-source:none: ${r2.css}`);
  });

  it('readSeenMask/applySeenMask round-trip borderImg bit 512', () => {
    assert.equal(readSeenMask({ borderImg: true }), 512);
    const s = {};
    applySeenMask(s, 512);
    assert.equal(s.borderImg, true);
  });

  it('VarGraph prunes cross-sheet same-selector overrides, preserves anon @layer, prunes static unchanged multi-defs, and merges adjacent selectors', () => {
    const vg1 = new VarGraph();
    vg1.addDef(1, '.t', [], '--x', '#ffffff', false);
    vg1.addDef(2, '.t', [], '--x', '#e5e7eb', false);
    vg1.addUse('--x', ROLE.BG);
    const out1 = vg1.emitCss(tr);
    assert.equal((out1.match(/--_dl-b-x:/g) || []).length, 1);
    assert.ok(out1.includes(tr.transformCss('#e5e7eb', ROLE.BG)));

    const vg2 = new VarGraph();
    vg2.addDef(1, '.t', ['@layer'], '--x', '#ffffff', false);
    vg2.addDef(2, '.t', ['@layer'], '--x', '#e5e7eb', false);
    vg2.addUse('--x', ROLE.BG);
    assert.equal((vg2.emitCss(tr).match(/@layer\{/g) || []).length, 2);

    const vg3 = new VarGraph();
    vg3.addDef(1, '.a', [], '--x', 'transparent', false);
    vg3.addDef(1, '.b', [], '--x', 'transparent', false);
    vg3.addUse('--x', ROLE.BG);
    assert.equal(vg3.emitCss(tr), '');

    const vg4 = new VarGraph();
    vg4.addDef(1, '.t', [], '--a', '#ffffff', false);
    vg4.addDef(2, '.t', [], '--b', '#eeeeee', false);
    vg4.addUse('--a', ROLE.BG);
    vg4.addUse('--b', ROLE.BG);
    const out4 = vg4.emitCss(tr);
    assert.equal((out4.match(/\.t\{/g) || []).length, 1);
    assert.ok(out4.includes('--_dl-b-a:') && out4.includes('--_dl-b-b:'));
  });
});
