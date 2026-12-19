import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_CONFIG, ROLE } from '../../src/core/constants.js';
import { ThemeTransformer } from '../../src/core/color-math.js';
import { isPageNativelyDark } from '../../src/core/dark-detect.js';
import { isNonCardShadowSelector, isPrintOnlyMedia, trimImpEnd } from '../../src/core/sheet-decl.js';
import { parseColor } from '../../src/core/color-parse.js';
import { compileCssomSheet } from '../../src/core/sheet-engine.js';
import { isDirectMediaSelector } from '../../src/core/sheet-blend.js';
import { rewriteCssValue } from '../../src/core/css-value.js';
import { scanCssText } from '../../src/core/css-text-parser.js';
import { VarGraph } from '../../src/core/var-graph.js';

function makeEl(tagName, textContent = '', parentElement = null) {
  return {
    nodeType: 1,
    tagName,
    className: '',
    textContent,
    childElementCount: 0,
    firstElementChild: null,
    parentElement,
    hasAttribute: () => false,
    getAttribute: () => null,
  };
}

describe('sheets-fixes regressions', () => {
  it('dark-detect: sampleVisibleTextLum checks el own opaque bg before bgCache', () => {
    const prevNF = globalThis.NodeFilter;
    globalThis.NodeFilter = { SHOW_ELEMENT: 1 };
    try {
      const root = makeEl('HTML');
      const body = makeEl('BODY');
      const container = makeEl('DIV', '', body);
      const p1 = makeEl('P', 'transparent dark-surface text', container);
      const p2 = makeEl('P', 'black text on yellow pill', container);
      const p3 = makeEl('P', 'black text on another yellow pill', container);
      const p4 = makeEl('P', 'black text on third yellow pill', container);
      const nodes = [p1, p2, p3, p4];
      const styles = new Map([
        [root, { display: 'block', visibility: 'visible', opacity: '1', backgroundColor: 'rgb(255, 255, 255)', backgroundImage: 'none', color: 'rgb(255, 255, 255)', colorScheme: 'normal' }],
        [body, { display: 'block', visibility: 'visible', opacity: '1', backgroundColor: 'rgb(18, 18, 18)', backgroundImage: 'none', color: 'rgb(240, 240, 240)', colorScheme: 'normal' }],
        [container, { display: 'block', visibility: 'visible', opacity: '1', backgroundColor: 'rgba(0, 0, 0, 0)', backgroundImage: 'none', color: 'rgb(240, 240, 240)', colorScheme: 'normal' }],
        [p1, { display: 'block', visibility: 'visible', opacity: '1', backgroundColor: 'rgba(0, 0, 0, 0)', backgroundImage: 'none', color: 'rgb(240, 240, 240)', colorScheme: 'normal' }],
        // Opaque yellow pill badges with black text — must NOT inherit dark container bgCache from p1
        [p2, { display: 'block', visibility: 'visible', opacity: '1', backgroundColor: 'rgb(255, 230, 0)', backgroundImage: 'none', color: 'rgb(0, 0, 0)', colorScheme: 'normal' }],
        [p3, { display: 'block', visibility: 'visible', opacity: '1', backgroundColor: 'rgb(255, 230, 0)', backgroundImage: 'none', color: 'rgb(0, 0, 0)', colorScheme: 'normal' }],
        [p4, { display: 'block', visibility: 'visible', opacity: '1', backgroundColor: 'rgb(255, 230, 0)', backgroundImage: 'none', color: 'rgb(0, 0, 0)', colorScheme: 'normal' }],
      ]);
      const doc = {
        documentElement: root,
        body,
        styleSheets: [],
        querySelector: () => null,
        querySelectorAll: () => [],
        createTreeWalker: () => {
          let i = 0;
          return { nextNode: () => (i < nodes.length ? nodes[i++] : null) };
        },
      };
      const win = {
        matchMedia: () => ({ matches: false }),
        getComputedStyle: (el) => styles.get(el) || { display: 'block', visibility: 'visible', opacity: '1', backgroundColor: 'rgba(0, 0, 0, 0)', backgroundImage: 'none', color: 'rgb(0, 0, 0)', colorScheme: 'normal' },
      };
      // If p2..p4 were misclassified as dark-bg text (via p1's cached dark parent bg),
      // median text luminance would be 0 (black), contradicting dark mode.
      // Because p2..p4 are skipped (their own bg is light), only p1 (white text on dark bg) counts -> dark!
      assert.equal(isPageNativelyDark(doc, win).isDark, true);
    } finally {
      globalThis.NodeFilter = prevNF;
    }
  });

  it('sheet-decl: isNonCardShadowSelector uses top-level comma splitting', () => {
    assert.equal(isNonCardShadowSelector('button, a'), true);
    assert.equal(isNonCardShadowSelector('button, .card'), false);
    assert.equal(isNonCardShadowSelector(':is(button, a)'), false);
    assert.equal(isNonCardShadowSelector(':where(button, input)'), false);
    assert.equal(isNonCardShadowSelector('.wrap :is(button, .card)'), false);
    assert.equal(isNonCardShadowSelector(':not(input, button)'), false);
    assert.equal(isNonCardShadowSelector(':is(button, .card), button'), false);
    assert.equal(isNonCardShadowSelector('a:is(.x, .y), button:not(.z, .w)'), true);
  });

  it('css-value: memoization isolates smartIcons and never skips mixed-case Var() onVarUse replay', () => {
    const tr = new ThemeTransformer(DEFAULT_CONFIG);
    const svgUri = 'url("data:image/svg+xml,%3Csvg xmlns=\'http://www.w3.org/2000/svg\'%3E%3Cpath fill=\'%23111111\' d=\'M0 0h10v10H0z\'/%3E%3C/svg%3E")';

    const on1 = rewriteCssValue(svgUri, ROLE.BG_IMG, tr, null, { smartIcons: true });
    const off1 = rewriteCssValue(svgUri, ROLE.BG_IMG, tr, null, { smartIcons: false });
    assert.equal(on1.changed, true);
    assert.equal(off1.changed, false);
    assert.notEqual(on1.value, off1.value);

    const tr2 = new ThemeTransformer(DEFAULT_CONFIG);
    const off2 = rewriteCssValue(svgUri, ROLE.BG_IMG, tr2, null, { smartIcons: false });
    const on2 = rewriteCssValue(svgUri, ROLE.BG_IMG, tr2, null, { smartIcons: true });
    assert.equal(off2.changed, false);
    assert.equal(on2.changed, true);

    const uses1 = [];
    const uses2 = [];
    const val = 'linear-gradient(Var(--fg), #ffffff)';
    const r1 = rewriteCssValue(val, ROLE.BG_IMG, tr, (n, role) => uses1.push([n, role]));
    const r2 = rewriteCssValue(val, ROLE.BG_IMG, tr, (n, role) => uses2.push([n, role]));
    assert.equal(r1.changed, true);
    assert.equal(r2.changed, true);
    assert.deepEqual(uses1, [['--fg', ROLE.BG]]);
    assert.deepEqual(uses2, [['--fg', ROLE.BG]]);
  });

  it('css-text-parser: skipStrOrComment clamps comment end to slice limit', () => {
    const cases = [
      'a { /* unclosed comment',
      'a { color: #111; /* comment } b { color: #222; } */ color: #333; }',
      'a { color: #111; } /* trailing unclosed',
    ];
    for (const css of cases) {
      const res = scanCssText(css);
      assert.ok(Array.isArray(res.nodes));
    }
    const r = scanCssText('a { color: #111; /* } b { color: #222; } */ background: #333; }');
    assert.equal(r.nodes.length, 1);
    assert.equal(r.nodes[0].s, 'a');
    assert.equal(r.nodes[0].d.length, 2);
  });

  it('css-value: rewriteVarCall single-pass comma scanner handles complex fallbacks', () => {
    const tr = new ThemeTransformer(DEFAULT_CONFIG);
    const seen = [];
    const onUse = (n) => seen.push(n);

    const c1 = rewriteCssValue('var(--a, rgb(10, 20, 30))', ROLE.BG, tr, onUse);
    assert.equal(c1.changed, true);
    assert.ok(c1.value.startsWith('var(--_dl-b-a, var(--a, '));

    const c2 = rewriteCssValue('var(--a, "foo, bar")', ROLE.BG, tr, onUse);
    assert.equal(c2.changed, true);
    assert.ok(c2.value.includes('"foo, bar"'));

    const c3 = rewriteCssValue('var(--a, var(--b, #ffffff))', ROLE.BG, tr, onUse);
    assert.equal(c3.changed, true);
    assert.ok(c3.value.includes('--_dl-b-b'));
    assert.ok(seen.includes('--a') && seen.includes('--b'));

    const c4 = rewriteCssValue('var(--a, #111111, #222222)', ROLE.BG, tr, onUse);
    assert.equal(c4.changed, true);
    assert.ok(c4.value.startsWith('var(--_dl-b-a, var(--a, '));
  });

  it('var-graph: propagate skips Set for <= 8 wrappedDeps and promotes cleanly for > 8', () => {
    const vgSmall = new VarGraph();
    vgSmall.addDef(1, ':root', [], '--small', 'rgb(var(--s1)) rgb(var(--s2)) var(--plain)', false);
    vgSmall.addUse('--small', ROLE.BG);
    vgSmall.propagate();
    assert.ok((vgSmall.roles.get('--s1') || 0) & ROLE.RGB_BG);
    assert.equal((vgSmall.roles.get('--s1') || 0) & ROLE.BG, 0);
    assert.ok((vgSmall.roles.get('--s2') || 0) & ROLE.RGB_BG);
    assert.equal((vgSmall.roles.get('--s2') || 0) & ROLE.BG, 0);
    assert.ok((vgSmall.roles.get('--plain') || 0) & ROLE.BG);

    const vgLarge = new VarGraph();
    const parts = [];
    for (let i = 0; i < 10; i++) parts.push(`rgb(var(--x${i}))`);
    parts.push('var(--plain)');
    vgLarge.addDef(1, ':root', [], '--big', parts.join(' '), false);
    vgLarge.addUse('--big', ROLE.BG);
    vgLarge.propagate();
    for (let i = 0; i < 10; i++) {
      const m = vgLarge.roles.get(`--x${i}`) || 0;
      assert.ok(m & ROLE.RGB_BG, `--x${i} should have RGB_BG`);
      assert.equal(m & ROLE.BG, 0, `--x${i} should NOT have plain BG`);
    }
    assert.ok((vgLarge.roles.get('--plain') || 0) & ROLE.BG);

    const vgMixed = new VarGraph();
    vgMixed.addDef(1, ':root', [], '--alias', 'Var(--base)', false);
    vgMixed.addUse('--alias', ROLE.TEXT);
    vgMixed.propagate();
    assert.ok((vgMixed.roles.get('--base') || 0) & ROLE.TEXT);
  });

  it('sheet-decl & color-parse: trimImpEnd, PRINT_MEDIA_RE /i, parseAngleDeg mixed-case, frozen fast tuples', () => {
    assert.equal(isPrintOnlyMedia('PRINT'), true);
    assert.equal(isPrintOnlyMedia('Only Print'), true);
    assert.equal(isPrintOnlyMedia('screen, print'), false);

    assert.equal(trimImpEnd('red !important', 0, 14), 3);
    assert.equal(trimImpEnd('red !  IMPORTANT', 0, 16), 3);
    assert.equal(trimImpEnd('!important', 0, 10), 0);
    assert.equal(trimImpEnd('rgb(1,2,3)!important', 0, 20), 10);
    assert.equal(trimImpEnd('red !impor', 0, 10), -1);
    assert.equal(trimImpEnd('important', 0, 9), -1);

    assert.deepEqual(parseColor('hsl(120DEG 100% 50%)'), parseColor('hsl(120deg 100% 50%)'));
    assert.deepEqual(parseColor('hsl(0.5Turn 100% 50%)'), parseColor('hsl(180deg 100% 50%)'));
    assert.deepEqual(parseColor('hsl(200GRAD 100% 50%)'), parseColor('hsl(180deg 100% 50%)'));
    assert.deepEqual(parseColor('hsl(3.14159265RAD 100% 50%)'), parseColor('hsl(3.14159265rad 100% 50%)'));
    assert.ok(Object.isFrozen(parseColor('transparent')));
    assert.ok(Object.isFrozen(parseColor('white')));
    assert.ok(Object.isFrozen(parseColor('black')));

    assert.equal(isDirectMediaSelector('.card .title'), false);
    assert.equal(isDirectMediaSelector('DIV.hero IMG.photo'), true);
    assert.equal(isDirectMediaSelector('PICTURE.hero'), true);
  });

  it('sheet-engine & var-graph: wrapper snapshots stay isolated across sibling @media & multi-def emitCss', () => {
    const tr = new ThemeTransformer(DEFAULT_CONFIG);
    const vg = new VarGraph();
    const mkStyle = (map) => {
      const keys = Object.keys(map);
      const s = {
        length: keys.length,
        getPropertyValue: (p) => map[p] || '',
        getPropertyPriority: () => '',
      };
      keys.forEach((k, i) => { s[i] = k; });
      return s;
    };
    const sheet = {
      href: 'https://example.com/a.css',
      media: { mediaText: '' },
      cssRules: [
        {
          type: 4, conditionText: '(min-width: 600px)',
          cssRules: [
            { type: 1, selectorText: ':root', style: mkStyle({ '--panel': '#ffffff', '--sh': '0 2px 6px rgba(0,0,0,0.2)' }) },
            { type: 3, href: 'https://cdn.example.net/x.css', media: { mediaText: '' } },
          ],
        },
        {
          type: 4, conditionText: '(min-width: 900px)',
          cssRules: [
            { type: 1, selectorText: ':root', style: mkStyle({ '--panel': '#f0f0f0', '--sh': 'none' }) },
          ],
        },
        { type: 1, selectorText: '.card', style: mkStyle({ 'background-color': 'var(--panel)', 'box-shadow': 'var(--sh)' }) },
      ],
    };
    const res = compileCssomSheet(sheet, 1, tr, vg);
    assert.equal(res.crossOriginImports.length, 1);
    assert.deepEqual(res.crossOriginImports[0].wrappers, ['@media (min-width: 600px)']);
    const varCss = vg.emitCss(tr);
    assert.match(varCss, /@media \(min-width: 600px\)\{:root\{[^}]*--_dl-b-panel:/);
    assert.match(varCss, /@media \(min-width: 900px\)\{:root\{[^}]*--_dl-b-panel:[^}]*--_dl-s-sh:none;/);
  });
});
