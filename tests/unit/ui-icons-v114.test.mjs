import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_CONFIG, ROLE } from '../../src/core/constants.js';
import { parseColor } from '../../src/core/color-parse.js';
import { ThemeTransformer, relativeLuminance } from '../../src/core/color-math.js';
import { rewriteCssValue } from '../../src/core/css-value.js';
import { VarGraph } from '../../src/core/var-graph.js';
import { compileCssText, buildBaseCss } from '../../src/core/sheet-engine.js';
import { InlineEngine } from '../../src/core/inline-engine.js';
import { domMethods } from '../../src/core/engine-dom.js';
import { getSiteFixCss } from '../../src/core/sheet-base-css.js';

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

    const wkMatch = res.css.match(/\.mask-wk\{[^}]*background(?:-color)?:\s*(#[0-9a-f]{6}|rgba?\([^)]+\))/i);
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

    const shBgMatch = res.css.match(/\.burger-sh\{[^}]*background(?:-color)?:\s*(#[0-9a-f]{6}|rgba?\([^)]+\))/i);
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

  it('darkens strokeless white chart knockout circles and inverts monochrome SVG <image> icons', async () => {
    const SVG_NS = 'http://www.w3.org/2000/svg';
    const makeSvgNode = (tag, attrs = {}, children = [], rect = null) => {
      const attrMap = new Map(Object.entries(attrs));
      const el = {
        nodeType: 1,
        tagName: tag,
        namespaceURI: SVG_NS,
        isConnected: true,
        style: {},
        children,
        get childElementCount() { return children.length; },
        ownerSVGElement: null,
        parentElement: null,
        getAttribute(k) { return attrMap.has(k) ? attrMap.get(k) : null; },
        setAttribute(k, v) { attrMap.set(k, String(v)); },
        removeAttribute(k) { attrMap.delete(k); },
        hasAttribute(k) { return attrMap.has(k); },
        closest() { return null; },
        getBoundingClientRect() { return rect || { width: 430, height: 130 }; },
        querySelector(sel) { return this.querySelectorAll(sel)[0] || null; },
        querySelectorAll(sel) {
          const tags = sel.split(',').map((s) => s.trim().toLowerCase());
          const out = [];
          const walk = (n) => {
            for (const c of n.children) {
              if (tags.includes(c.tagName.toLowerCase())) out.push(c);
              walk(c);
            }
          };
          walk(this);
          return out;
        },
      };
      for (const c of children) c.parentElement = el;
      return el;
    };

    const line = makeSvgNode('path', { d: 'M0,100 L400,20', stroke: '#333', fill: 'none' });
    const knockout = makeSvgNode('circle', { r: '10', fill: 'white' });
    const strokedDot = makeSvgNode('circle', { r: '4', fill: 'white', stroke: '#2563eb' });
    const monoDataUri = 'data:image/svg+xml,' + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg"><path d="M1 1 L9 9" fill="#000"/></svg>');
    const svgImg = makeSvgNode('image', { href: monoDataUri, width: '14', height: '14' });
    const photoImg = makeSvgNode('image', { href: '/photo.jpg', width: '100', height: '100' });
    const svgRoot = makeSvgNode('svg', {}, [line, knockout, strokedDot, svgImg, photoImg], { width: 430, height: 130 });
    for (const c of [line, knockout, strokedDot, svgImg, photoImg]) c.ownerSVGElement = svgRoot;

    const eng = new InlineEngine(tr, null, { smartIcons: true });
    eng.processElement(knockout);
    eng.processElement(strokedDot);
    eng.processElement(svgImg);
    eng.processElement(photoImg);

    assert.equal(knockout.getAttribute('fill'), tr.bgCss, 'Strokeless white knockout circle should darken to bgCss');
    assert.equal(strokedDot.getAttribute('fill'), 'white', 'Stroked circle should not be treated as a strokeless knockout');
    assert.equal(svgImg.getAttribute('data-dl-inv'), '1', 'Monochrome dark SVG <image> should be inverted');
    assert.equal(photoImg.getAttribute('data-dl-inv'), null, 'Raster photo <image> should not be inverted');
  });

  it('allows compact solid monochrome badges (12x12 bg-black) in _isEligibleInvControl while rejecting thin rules', () => {
    const makeBox = (w, h, hasSvg = false) => ({
      nodeType: 1,
      tagName: 'DIV',
      isConnected: true,
      className: 'w-[12px] h-[12px] rounded-sm bg-black',
      id: '',
      textContent: '',
      childElementCount: hasSvg ? 1 : 0,
      getAttribute() { return null; },
      closest() { return null; },
      getBoundingClientRect() { return { width: w, height: h }; },
      querySelector(sel) { return sel === 'svg' && hasSvg ? {} : null; },
      querySelectorAll() { return []; },
    });

    const eng = new InlineEngine(tr, null, { smartIcons: true });
    eng._ensurePostPaintMixins();

    const emptySquare = eng._isEligibleInvControl(makeBox(12, 12, false), 1440);
    assert.ok(emptySquare && emptySquare.isSolidBadge, '12x12 empty bg-black badge should be eligible as isSolidBadge');

    const iconSquare = eng._isEligibleInvControl(makeBox(12, 12, true), 1440);
    assert.ok(iconSquare && iconSquare.hasSvgIcon && !iconSquare.isSolidBadge, '12x12 bg-black icon badge should be eligible as hasSvgIcon');

    const thinRule = eng._isEligibleInvControl(makeBox(120, 2, false), 1440);
    assert.equal(thinRule, null, '120x2 thin divider rule must NOT be eligible');

    const wideEmptyBar = eng._isEligibleInvControl(makeBox(80, 12, false), 1440);
    assert.equal(wideEmptyBar, null, 'Wide 80x12 empty bar must NOT be eligible as isSolidBadge');
  });

  it('rescues dark pseudo-element carousel pagination dots & active pills on dark surfaces (Apple dotnav regression)', () => {
    const prevWin = globalThis.window;
    try {
      const makeDot = (role, w, h, beforeCs, afterCs) => {
        const attrs = new Map([['role', role]]);
        return {
          nodeType: 1,
          tagName: 'A',
          isConnected: true,
          childElementCount: 1,
          textContent: 'Slide',
          parentElement: null,
          getAttribute: (k) => attrs.get(k) ?? null,
          setAttribute: (k, v) => attrs.set(k, String(v)),
          removeAttribute: (k) => attrs.delete(k),
          closest: () => null,
          matches: () => true,
          querySelectorAll: () => [],
          getBoundingClientRect: () => ({ width: w, height: h }),
          _cs: { backgroundColor: 'rgba(0, 0, 0, 0)', visibility: 'visible', opacity: '1' },
          _before: beforeCs,
          _after: afterCs,
        };
      };

      const activeDot = makeDot(
        'tab', 48, 24,
        { content: '""', width: '32px', height: '8px', borderRadius: '999px', backgroundColor: 'rgba(4, 5, 5, 0.48)', maskImage: 'none' },
        { content: '""', width: '16px', height: '8px', borderRadius: '999px', backgroundColor: 'rgb(4, 5, 5)', maskImage: 'none' },
      );
      const inactiveDot = makeDot(
        'tab', 24, 24,
        { content: '""', width: '8px', height: '8px', borderRadius: '999px', backgroundColor: 'rgba(4, 5, 5, 0.48)', maskImage: 'none' },
        { content: '""', width: '8px', height: '8px', borderRadius: '999px', backgroundColor: 'rgba(0, 0, 0, 0)', maskImage: 'none' },
      );
      const root = {
        nodeType: 1,
        tagName: 'DIV',
        isConnected: true,
        matches: () => false,
        closest: () => null,
        querySelectorAll: () => [activeDot, inactiveDot],
        _cs: { backgroundColor: 'rgb(20, 21, 22)' },
      };
      activeDot.parentElement = root;
      inactiveDot.parentElement = root;

      globalThis.window = {
        getComputedStyle: (el, pseudo) => {
          if (pseudo === '::before') return el._before || { content: 'none' };
          if (pseudo === '::after') return el._after || { content: 'none' };
          return el._cs || {};
        },
      };

      const eng = new InlineEngine(tr, null, { smartIcons: true });
      eng.scanUiIcons(root);

      const activeToks = new Set((activeDot.getAttribute('data-dl-pseudo-bar') || '').split(/\s+/).filter(Boolean));
      assert.ok(activeToks.has('before-muted'), 'Active pill translucent dark track ::before should receive before-muted');
      assert.ok(activeToks.has('after'), 'Active pill opaque dark progress ::after should receive solid after');

      const inactiveToks = new Set((inactiveDot.getAttribute('data-dl-pseudo-bar') || '').split(/\s+/).filter(Boolean));
      assert.ok(inactiveToks.has('before-muted'), 'Inactive translucent dark 8x8 dot ::before should receive before-muted');
      assert.ok(!inactiveToks.has('after') && !inactiveToks.has('after-muted'), 'Transparent inactive ::after should not be marked');
    } finally {
      if (prevWin === undefined) delete globalThis.window;
      else globalThis.window = prevWin;
    }
  });

  it('scans SSR/initial SVG <image>, <text>, and <marker> in _scanInitialDom and backs ai-2027.com transparent tooltip', () => {
    let queriedSel = '';
    const processed = [];
    const svgImage = { tagName: 'image', hasAttribute: () => false };
    const body = {
      tagName: 'BODY',
      hasAttribute: () => false,
      querySelectorAll: (sel) => { queriedSel = sel; return [svgImage]; },
      getElementsByTagName: () => [],
    };
    const fakeEngine = {
      ...domMethods,
      active: true,
      mode: 'dynamic',
      doc: { documentElement: { hasAttribute: () => false } },
      inlineEngine: {
        smartIcons: true,
        processElement: (el, tag) => processed.push(tag || el.tagName),
        enqueue: () => {},
        checkImage: () => {},
      },
      _checkIframe: () => {},
      _processShadowRoot: () => {},
    };
    fakeEngine._scanInitialDom(body);
    assert.ok(queriedSel.includes(',image,'), `_scanInitialDom selector must include SVG image: ${queriedSel}`);
    assert.ok(queriedSel.includes(',text,'), `_scanInitialDom selector must include SVG text: ${queriedSel}`);
    assert.ok(queriedSel.includes(',marker,'), `_scanInitialDom selector must include SVG marker: ${queriedSel}`);
    assert.ok(processed.includes('image'), '_scanInitialDom must process pre-existing SVG <image> elements');

    const fixCss = getSiteFixCss('ai-2027.com');
    assert.ok(fixCss.includes('max-w-\\[300px\\]') && fixCss.includes('background-color:'),
      `ai-2027.com site fix must give its borderless-bg Floating UI tooltip an opaque surface: ${fixCss}`);
  });
});
