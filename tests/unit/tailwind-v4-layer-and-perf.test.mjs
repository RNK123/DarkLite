// Regression tests for Tailwind v4 @layer cascade, low-alpha color-mix, accent dot rescue & UI scan coalescing
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { ROLE, DEFAULT_CONFIG } from '../../src/core/constants.js';
import { ThemeTransformer, relativeLuminance } from '../../src/core/color-math.js';
import { parseColor } from '../../src/core/color-parse.js';
import { rewriteCssValue } from '../../src/core/css-value.js';
import { buildBaseCss } from '../../src/core/sheet-base-css.js';
import { extractFirstLayerFromCss, resolveEarliestLayerName } from '../../src/core/engine-sheets.js';
import { InlineEngine } from '../../src/core/inline-engine.js';
import { VarGraph } from '../../src/core/var-graph.js';

const tr = new ThemeTransformer(DEFAULT_CONFIG);

describe('Tailwind v4 @layer cascade, low-alpha color-mix, accent dot rescue & UI scan coalescing', () => {
  it('wraps zero-specificity :where(...) base rules in earliest @layer when baseLayerName is provided', () => {
    const unlayered = buildBaseCss(tr, DEFAULT_CONFIG, '', '', false, false, '');
    assert.ok(!unlayered.includes('@layer '), 'non-layered pages keep unlayered baseSheet');
    assert.ok(unlayered.startsWith(':root{color-scheme:dark!important;'));

    const layered = buildBaseCss(tr, DEFAULT_CONFIG, '', '', false, false, 'properties');
    assert.ok(layered.startsWith(':root{color-scheme:dark!important;}@layer properties{'));
    assert.ok(layered.includes('@layer properties{:where(:root){'));
    assert.ok(layered.includes(':where(a:any-link){'));
    assert.ok(layered.includes(':where(input:not([type="range"])'));
    // Unlayered high-priority rules remain outside @layer
    const layerEnd = layered.indexOf('}\n[data-dl-inv="1"]');
    assert.ok(layerEnd > 0, '[data-dl-inv="1"] must remain unlayered after @layer block');

    // Invalid layer name is ignored safely
    const unsafe = buildBaseCss(tr, DEFAULT_CONFIG, '', '', false, false, 'bad{layer}');
    assert.ok(!unsafe.includes('@layer bad'));

    // First-layer extraction handles @layer statements, lists, and blocks
    assert.equal(extractFirstLayerFromCss('@layer properties;\n@layer theme, base, utilities;'), 'properties');
    assert.equal(extractFirstLayerFromCss('@layer theme, base, components, utilities;'), 'theme');
    assert.equal(extractFirstLayerFromCss('@layer base { body { color: #111; } }'), 'base');
    assert.equal(extractFirstLayerFromCss('body { color: #111; }'), '');

    // Later `@layer components;` statements must NOT outrank an earlier `@layer properties` block
    const twLike = '@layer properties{*{--tw-x:0}}@layer theme{:root{--a:1}}@layer base{button{background-color:transparent}}@layer components;@layer utilities{.flex{display:flex}}';
    assert.equal(extractFirstLayerFromCss(twLike), 'properties');
    assert.equal(resolveEarliestLayerName({ rawCss: twLike }), 'properties');
    const hoistedCompiled = '@layer components;@layer base{button{background-color:transparent}}@layer utilities{.flex{display:flex}}';
    assert.equal(resolveEarliestLayerName({ compiledCss: hoistedCompiled }), 'base',
      'compiled CSS fallback must prefer the first layer BLOCK over a hoisted later statement');
    const LayerBlock = function CSSLayerBlockRule() {};
    const LayerStmt = function CSSLayerStatementRule() {};
    const rules = [
      Object.assign(new LayerBlock(), { type: 0, name: 'properties' }),
      Object.assign(new LayerBlock(), { type: 0, name: 'base' }),
      Object.assign(new LayerStmt(), { type: 0, nameList: ['components'] }),
    ];
    assert.equal(resolveEarliestLayerName({ rules, compiledCss: hoistedCompiled }), 'properties');
  });

  it('lifts low-alpha color-mix(..., transparent) background tints and borders via ROLE.TEXT while preserving high-alpha surfaces', () => {
    const uses = [];
    const onUse = (n, r) => uses.push([n, r]);

    // bg-foreground/5 -> ROLE.TEXT + gentle lift (5% -> 8%)
    const bg5 = rewriteCssValue('color-mix(in oklab, var(--color-foreground) 5%, transparent)', ROLE.BG, tr, onUse);
    assert.equal(bg5.changed, true);
    assert.ok(bg5.value.includes('--_dl-t-color-foreground'), `Expected ROLE.TEXT shadow var, got: ${bg5.value}`);
    assert.ok(bg5.value.includes('8%'), `Expected faint 5% lifted to 8%, got: ${bg5.value}`);

    // border-foreground/10 -> ROLE.TEXT + gentle lift (10% -> 14%)
    const bd10 = rewriteCssValue('color-mix(in oklab, var(--color-foreground) 10%, transparent)', ROLE.BORDER, tr, onUse);
    assert.equal(bd10.changed, true);
    assert.ok(bd10.value.includes('--_dl-t-color-foreground'), `Expected ROLE.TEXT shadow var, got: ${bd10.value}`);
    assert.ok(bd10.value.includes('14%'), `Expected faint 10% border lifted to 14%, got: ${bd10.value}`);

    // bg-primary/10 (active category pill) -> ROLE.TEXT + lift (10% -> 16%)
    const bgPri10 = rewriteCssValue('color-mix(in oklab, var(--color-primary) 10%, transparent)', ROLE.BG, tr, onUse);
    assert.equal(bgPri10.changed, true);
    assert.ok(bgPri10.value.includes('--_dl-t-color-primary'), `Expected ROLE.TEXT shadow var, got: ${bgPri10.value}`);
    assert.ok(bgPri10.value.includes('16%'), `Expected 10% primary tint lifted to 16%, got: ${bgPri10.value}`);

    // Reversed operand order with implicit percentage: color-mix(in oklab, transparent 90%, var(--accent))
    const rev = rewriteCssValue('color-mix(in oklab, transparent 90%, var(--accent))', ROLE.BG, tr, onUse);
    assert.equal(rev.changed, true);
    assert.ok(rev.value.includes('--_dl-t-accent'), `Expected ROLE.TEXT shadow var, got: ${rev.value}`);
    assert.ok(rev.value.includes('transparent 84%'), `Expected transparent 90% adjusted to 84%, got: ${rev.value}`);

    // High-alpha translucent surface bg-background/90 must stay ROLE.BG untouched
    const bg90 = rewriteCssValue('color-mix(in oklab, var(--background) 90%, transparent)', ROLE.BG, tr, onUse);
    assert.equal(bg90.changed, true);
    assert.ok(bg90.value.includes('--_dl-b-background'), `Expected ROLE.BG for 90% surface, got: ${bg90.value}`);
    assert.ok(bg90.value.includes('90%'));
  });

  it('coalesces 200+ sibling pendingUiRoots into 1 shared parent container', () => {
    const ie = new InlineEngine(tr, new VarGraph());
    const docBody = { nodeType: 1, tagName: 'BODY', isConnected: true, parentElement: null };
    const grid = { nodeType: 1, tagName: 'DIV', isConnected: true, parentElement: docBody, ownerDocument: { body: docBody } };
    const cards = [];
    for (let i = 0; i < 248; i++) {
      cards.push({ nodeType: 1, tagName: 'DIV', isConnected: true, parentElement: grid, ownerDocument: { body: docBody } });
    }
    const collapsed = ie._coalesceUiRoots(cards);
    assert.equal(collapsed.length, 1);
    assert.equal(collapsed[0], grid);

    // Body subsumes all descendants immediately
    const withBody = ie._coalesceUiRoots([...cards.slice(0, 10), docBody]);
    assert.equal(withBody.length, 1);
    assert.equal(withBody[0], docBody);

    // Disconnected nodes are pruned
    const disconnected = { nodeType: 1, tagName: 'DIV', isConnected: false, parentElement: grid };
    assert.equal(ie._coalesceUiRoots([disconnected]).length, 0);
  });

  it('rescues darkened chromatic small rounded indicator dots (e.g. bg-gold 6x6 span) on dark surfaces only', () => {
    const prevWin = globalThis.window;
    try {
      const styleMap = new WeakMap();
      const makeEl = (tag, { w = 6, h = 6, bg = 'rgb(81, 55, 0)', br = '9999px', parent = null, text = '' } = {}) => {
        const inlineProps = new Map();
        const el = {
          nodeType: 1,
          tagName: tag.toUpperCase(),
          isConnected: true,
          parentElement: parent,
          firstElementChild: null,
          firstChild: text ? { nodeType: 3, nodeValue: text, nextSibling: null } : null,
          childElementCount: 0,
          textContent: text,
          style: {
            setProperty(p, v, prio) { inlineProps.set(p, { v, prio }); },
            getPropertyValue(p) { return inlineProps.get(p)?.v || ''; },
            getPropertyPriority(p) { return inlineProps.get(p)?.prio || ''; },
            removeProperty(p) { inlineProps.delete(p); },
          },
          _inlineProps: inlineProps,
          getAttribute() { return ''; },
          setAttribute() {},
          matches() { return false; },
          closest() { return null; },
          querySelectorAll() { return []; },
          getBoundingClientRect() { return { width: w, height: h }; },
        };
        styleMap.set(el, {
          backgroundColor: bg,
          backgroundImage: 'none',
          borderRadius: br,
          visibility: 'visible',
          opacity: '1',
        });
        return el;
      };

      const darkPill = makeEl('div', { w: 220, h: 28, bg: 'rgb(39, 65, 40)', br: '9999px' });
      const goldDotOnDark = makeEl('span', { w: 6, h: 6, bg: 'rgb(81, 55, 0)', br: '9999px', parent: darkPill });
      const textSpanOnDark = makeEl('span', { w: 8, h: 8, bg: 'rgb(81, 55, 0)', br: '9999px', parent: darkPill, text: 'A' });
      const lightCard = makeEl('div', { w: 220, h: 28, bg: 'rgb(245, 245, 242)', br: '9999px' });
      const goldDotOnLight = makeEl('span', { w: 6, h: 6, bg: 'rgb(81, 55, 0)', br: '9999px', parent: lightCard });

      const scope = makeEl('section', { w: 800, h: 400, bg: 'rgb(29, 29, 28)', br: '0px' });
      scope.getElementsByTagName = (t) => (t === 'span' ? [goldDotOnDark, textSpanOnDark, goldDotOnLight] : []);

      globalThis.window = {
        getComputedStyle(el) { return styleMap.get(el) || { backgroundColor: 'rgba(0, 0, 0, 0)' }; },
      };

      const ie = new InlineEngine(tr, new VarGraph(), { smartIcons: true });
      ie.scanUiIcons(scope);

      const liftedBg = goldDotOnDark._inlineProps.get('background-color')?.v || '';
      assert.ok(liftedBg, 'Expected darkened gold dot on dark pill to receive lifted background-color');
      const parsed = parseColor(liftedBg);
      assert.ok(parsed && relativeLuminance(parsed[0], parsed[1], parsed[2]) > 0.35, `Expected bright warm gold, got ${liftedBg}`);

      assert.equal(textSpanOnDark._inlineProps.has('background-color'), false, 'Text-bearing span must not be treated as empty dot');
      assert.equal(goldDotOnLight._inlineProps.has('background-color'), false, 'Dot on light surface must not be rewritten');
    } finally {
      globalThis.window = prevWin;
    }
  });
});
