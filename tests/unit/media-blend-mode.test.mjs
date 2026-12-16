import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ThemeTransformer } from '../../src/core/color-math.js';
import { compileCssText } from '../../src/core/sheet-text.js';
import { compileCssomSheet } from '../../src/core/sheet-engine.js';
import { InlineEngine } from '../../src/core/inline-engine.js';
import { isDarkDestructiveBlend, isDirectMediaSelector } from '../../src/core/sheet-blend.js';

function makeMockStyle(entries) {
  const map = new Map();
  const keys = [];
  for (const [prop, val, prio = ''] of entries) {
    keys.push(prop);
    map.set(prop, { val, prio });
  }
  const st = {
    length: keys.length,
    getPropertyValue: (p) => (map.has(p) ? map.get(p).val : ''),
    getPropertyPriority: (p) => (map.has(p) ? map.get(p).prio : ''),
    setProperty: (p, v, pr = '') => {
      if (!map.has(p)) {
        st[keys.length] = p;
        keys.push(p);
        st.length = keys.length;
      }
      map.set(p, { val: String(v), prio: pr || '' });
    },
    removeProperty: (p) => {
      if (!map.has(p)) return;
      map.delete(p);
      const idx = keys.indexOf(p);
      if (idx !== -1) keys.splice(idx, 1);
      st.length = keys.length;
    },
    _dump: () => Object.fromEntries([...map.entries()].map(([k, v]) => [k, v.val])),
  };
  keys.forEach((k, i) => { st[i] = k; });
  return st;
}

describe('media dark-destructive mix-blend-mode neutralization', () => {
  const tr = new ThemeTransformer({});

  it('classifies dark-destructive blend modes and direct media selectors accurately', () => {
    for (const m of ['multiply', 'MULTIPLY', 'darken', 'color-burn', 'plus-darker']) {
      assert.equal(isDarkDestructiveBlend(m), true, `expected ${m} to be destructive`);
    }
    for (const m of ['normal', 'screen', 'lighten', 'overlay', 'difference', '']) {
      assert.equal(isDarkDestructiveBlend(m), false, `expected ${m} not to be destructive`);
    }
    assert.equal(isDirectMediaSelector('.mt-top5 .ph img'), true);
    assert.equal(isDirectMediaSelector('.product-thumb > picture.hero'), true);
    assert.equal(isDirectMediaSelector('img.thumb, .card picture[data-x]'), true);
    assert.equal(isDirectMediaSelector('.mix-blend-multiply'), false);
    assert.equal(isDirectMediaSelector('.hero::after'), false);
    assert.equal(isDirectMediaSelector('.card img::after'), false);
  });

  it('compileCssText neutralizes direct media rules, scopes class utilities, and skips pseudo overlays & screen', () => {
    const css = `
      .mt-top5 .ph img { width: auto; max-height: 100px; display: block; mix-blend-mode: multiply; }
      .product-thumb picture { mix-blend-mode: darken !important; }
      .mix-blend-multiply { mix-blend-mode: multiply; }
      .hero-tint { background-color: #3b82f6; mix-blend-mode: color-burn; }
      .hero::after { mix-blend-mode: multiply; }
      .glow img { mix-blend-mode: screen; }
      .nested-card {
        & img { mix-blend-mode: multiply; }
        &.blend { mix-blend-mode: multiply; }
      }
    `;
    const { css: out } = compileCssText(css, 'mt', tr, null, {});
    assert.match(out, /\.mt-top5 \.ph img\{mix-blend-mode:normal;\}/);
    assert.match(out, /\.product-thumb picture\{mix-blend-mode:normal!important;\}/);
    assert.match(out, /:is\(\.mix-blend-multiply\):is\(img,picture\)\{mix-blend-mode:normal;\}/);
    assert.match(out, /\.hero-tint\{background-color:/);
    assert.match(out, /:is\(\.hero-tint\):is\(img,picture\)\{mix-blend-mode:normal;\}/);
    assert.doesNotMatch(out, /\.hero-tint\{[^}]*mix-blend-mode/, 'div tint overlay must keep its own blend mode');
    assert.doesNotMatch(out, /\.hero::after/, 'pseudo-element overlay must remain untouched');
    assert.doesNotMatch(out, /\.glow/, 'screen blend mode must remain untouched');
    assert.match(out, /& img\{mix-blend-mode:normal;\}/);
    assert.match(out, /&\.blend\{&:is\(img,picture\)\{mix-blend-mode:normal;\}\}/);
  });

  it('compileCssText does not poison sharedBodyCache between direct img and utility selectors', () => {
    const css = `
      .card-a { mix-blend-mode: multiply; }
      .card-b img { mix-blend-mode: multiply; }
      .card-c { mix-blend-mode: multiply; }
    `;
    const { css: out } = compileCssText(css, 'cache-test', tr, null, {});
    assert.match(out, /:is\(\.card-a\):is\(img,picture\)\{mix-blend-mode:normal;\}/);
    assert.match(out, /\.card-b img\{mix-blend-mode:normal;\}/);
    assert.match(out, /:is\(\.card-c\):is\(img,picture\)\{mix-blend-mode:normal;\}/);
  });

  it('compileCssomSheet neutralizes direct media rules and scopes class utilities identically', () => {
    const sheet = {
      media: { mediaText: '' },
      cssRules: [
        { type: 1, selectorText: '.ph img', style: makeMockStyle([['mix-blend-mode', 'multiply']]) },
        { type: 1, selectorText: '.tw-mul', style: makeMockStyle([['mix-blend-mode', 'darken', 'important']]) },
        { type: 1, selectorText: '.tint', style: makeMockStyle([['background-color', '#2563eb'], ['mix-blend-mode', 'multiply']]) },
        { type: 1, selectorText: '.tint::before', style: makeMockStyle([['mix-blend-mode', 'multiply']]) },
        { type: 1, selectorText: '.glow img', style: makeMockStyle([['mix-blend-mode', 'screen']]) },
      ],
    };
    const { css: out } = compileCssomSheet(sheet, 'cssom', tr, null, {});
    assert.match(out, /\.ph img\{mix-blend-mode:normal;\}/);
    assert.match(out, /:is\(\.tw-mul\):is\(img,picture\)\{mix-blend-mode:normal!important;\}/);
    assert.match(out, /\.tint\{background-color:/);
    assert.match(out, /:is\(\.tint\):is\(img,picture\)\{mix-blend-mode:normal;\}/);
    assert.doesNotMatch(out, /\.tint\{[^}]*mix-blend-mode/);
    assert.doesNotMatch(out, /\.tint::before/);
    assert.doesNotMatch(out, /\.glow/);
  });

  it('InlineEngine neutralizes inline mix-blend-mode: multiply on IMG/PICTURE without affecting DIV and restores cleanly', () => {
    const makeEl = (tag, styleEntries) => {
      const st = makeMockStyle(styleEntries);
      const attrStr = styleEntries.map(([k, v, p]) => `${k}:${v}${p ? '!important' : ''}`).join(';');
      return {
        nodeType: 1,
        tagName: tag,
        namespaceURI: 'http://www.w3.org/1999/xhtml',
        style: st,
        getAttribute: (k) => (k === 'style' ? attrStr : null),
        hasAttribute: (k) => k === 'style',
        removeAttribute: () => {},
      };
    };

    const divEl = makeEl('DIV', [['mix-blend-mode', 'multiply']]);
    const imgEl = makeEl('IMG', [['mix-blend-mode', 'multiply']]);
    const picEl = makeEl('PICTURE', [['mix-blend-mode', 'darken']]);
    const screenImg = makeEl('IMG', [['mix-blend-mode', 'screen']]);

    const eng = new InlineEngine(tr, null, { smartIcons: true });
    // Process DIV first to ensure _inlineStyleCache does not poison IMG with identical style attr
    eng._processInlineStyle(divEl);
    eng._processInlineStyle(imgEl);
    eng._processInlineStyle(picEl);
    eng._processInlineStyle(screenImg);

    assert.equal(divEl.style.getPropertyValue('mix-blend-mode'), 'multiply', 'DIV inline multiply must stay untouched');
    assert.equal(imgEl.style.getPropertyValue('mix-blend-mode'), 'normal', 'IMG inline multiply must be normalized');
    assert.equal(picEl.style.getPropertyValue('mix-blend-mode'), 'normal', 'PICTURE inline darken must be normalized');
    assert.equal(screenImg.style.getPropertyValue('mix-blend-mode'), 'screen', 'IMG inline screen must stay untouched');

    eng.restoreAll();
    assert.equal(imgEl.style.getPropertyValue('mix-blend-mode'), 'multiply', 'IMG inline multiply must restore on toggle-OFF');
    assert.equal(picEl.style.getPropertyValue('mix-blend-mode'), 'darken', 'PICTURE inline darken must restore on toggle-OFF');
  });
});
