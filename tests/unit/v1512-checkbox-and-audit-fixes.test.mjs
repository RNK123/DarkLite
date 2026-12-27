import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  isThinGradientBar,
  isTextClipGradient,
} from '../../src/core/visual-audit-extra.js';
import { runVisualAudit } from '../../src/core/visual-audit.js';
import { DEFAULT_CONFIG } from '../../src/core/constants.js';
import { parseColor } from '../../src/core/color-parse.js';
import { ThemeTransformer, relativeLuminance } from '../../src/core/color-math.js';
import { InlineEngine } from '../../src/core/inline-engine.js';

function lumOf(css) {
  const c = parseColor(css);
  assert.ok(c, `Unparseable color: ${css}`);
  return relativeLuminance(c[0], c[1], c[2]);
}

describe('visual-audit-extra — thin gradient bars & text-clip gradients', () => {
  it('isThinGradientBar accepts DSFR underline and Frandroid has-link-border gradients', () => {
    assert.equal(
      isThinGradientBar('0px 2px, 100% 1px', 'no-repeat, no-repeat'),
      true,
      'DSFR underline gradient (0px 2px, 100% 1px) should be a thin gradient bar',
    );
    assert.equal(
      isThinGradientBar('32px 2.4px', 'no-repeat'),
      true,
      'Frandroid has-link-border gradient (32px 2.4px) should be a thin gradient bar',
    );
  });

  it('isThinGradientBar rejects full gradient backgrounds', () => {
    assert.equal(isThinGradientBar('auto', 'no-repeat'), false, 'background-size auto is a full gradient');
    assert.equal(isThinGradientBar('cover', 'no-repeat'), false, 'background-size cover is a full gradient');
    assert.equal(isThinGradientBar('100% 100%', 'no-repeat'), false, 'background-size 100% 100% is a full gradient');
    assert.equal(isThinGradientBar('100% 50%', 'no-repeat'), false, 'background-size 100% 50% is a full gradient');
  });

  it('isTextClipGradient detects background-clip:text headings via either vendor prefix', () => {
    assert.equal(
      isTextClipGradient({
        backgroundClip: 'text',
        webkitTextFillColor: 'rgba(0, 0, 0, 0)',
      }),
      true,
      'background-clip:text + transparent webkitTextFillColor should be a text-clip gradient',
    );
    assert.equal(
      isTextClipGradient({
        webkitBackgroundClip: 'text',
        webkitTextFillColor: 'transparent',
      }),
      true,
      '-webkit-background-clip:text + transparent webkitTextFillColor should be a text-clip gradient',
    );
    assert.equal(
      isTextClipGradient({
        backgroundClip: 'border-box',
        webkitTextFillColor: 'rgb(20, 20, 20)',
      }),
      false,
      'Normal color without text clip should not be a text-clip gradient',
    );
    assert.equal(
      isTextClipGradient({
        backgroundClip: 'text',
        webkitTextFillColor: 'rgb(30, 30, 30)',
      }),
      false,
      'background-clip:text with an opaque webkitTextFillColor is not a clipped-text gradient',
    );
  });
});

function createMockDom(nodes) {
  const styleMap = new WeakMap();
  const makeEl = (spec, parent = null) => {
    const el = {
      nodeType: 1,
      tagName: (spec.tag || 'div').toUpperCase(),
      id: spec.id || '',
      className: spec.className || '',
      attributes: Object.entries(spec.attrs || {}).map(([name, value]) => ({ name, value })),
      parentElement: parent,
      children: [],
      firstChild: null,
      nextSibling: null,
      currentSrc: spec.src || '',
      alt: spec.alt || '',
      getAttribute(name) {
        if (name === 'style') return spec.inlineStyle || null;
        if (name === 'src') return spec.src || null;
        return (spec.attrs && spec.attrs[name]) ?? null;
      },
      hasAttribute(name) {
        return !!(spec.attrs && Object.prototype.hasOwnProperty.call(spec.attrs, name));
      },
      getBoundingClientRect() {
        const r = spec.rect || { left: 10, top: 10, width: 200, height: 40 };
        return {
          left: r.left,
          top: r.top,
          width: r.width,
          height: r.height,
          right: r.left + r.width,
          bottom: r.top + r.height,
        };
      },
      getRootNode() { return doc; },
      contains(other) {
        let cur = other;
        while (cur) {
          if (cur === el) return true;
          cur = cur.parentElement;
        }
        return false;
      },
      querySelectorAll(sel) {
        const out = [];
        const tags = sel === '*' ? null : new Set(sel.toLowerCase().split(',').map((s) => s.trim()));
        const walk = (n) => {
          for (const c of n.children) {
            if (!tags || tags.has(c.tagName.toLowerCase())) out.push(c);
            walk(c);
          }
        };
        walk(el);
        return out;
      },
    };
    const cs = {
      display: 'block',
      visibility: 'visible',
      opacity: '1',
      overflow: 'visible',
      clip: 'auto',
      clipPath: 'none',
      textIndent: '0px',
      colorScheme: 'dark',
      backgroundColor: 'rgba(0, 0, 0, 0)',
      backgroundImage: 'none',
      backgroundSize: 'auto',
      backgroundRepeat: 'repeat',
      backgroundClip: 'border-box',
      webkitBackgroundClip: 'border-box',
      webkitTextFillColor: 'rgb(232, 230, 227)',
      color: 'rgb(232, 230, 227)',
      fontSize: '16px',
      fontWeight: '400',
      textShadow: 'none',
      filter: 'none',
      fill: 'none',
      stroke: 'none',
      strokeWidth: '1',
      ...(spec.style || {}),
    };
    styleMap.set(el, cs);

    if (spec.text) {
      el.firstChild = { nodeType: 3, nodeValue: spec.text, nextSibling: null };
    }
    if (Array.isArray(spec.children)) {
      for (const childSpec of spec.children) {
        el.children.push(makeEl(childSpec, el));
      }
    }
    return el;
  };

  const doc = {
    location: { href: 'https://example.test/', hostname: 'example.test' },
    defaultView: null,
    documentElement: null,
    body: null,
  };
  doc.defaultView = {
    innerWidth: 1280,
    innerHeight: 820,
    location: doc.location,
    getComputedStyle(el) { return styleMap.get(el); },
  };
  const html = makeEl({
    tag: 'html',
    style: { backgroundColor: 'rgb(24, 26, 27)', colorScheme: 'dark' },
    rect: { left: 0, top: 0, width: 1280, height: 820 },
  });
  const body = makeEl({
    tag: 'body',
    style: { backgroundColor: 'rgb(24, 26, 27)', color: 'rgb(232, 230, 227)' },
    rect: { left: 0, top: 0, width: 1280, height: 820 },
    children: nodes,
  }, html);
  html.children.push(body);
  doc.documentElement = html;
  doc.body = body;
  return doc;
}

describe('runVisualAudit — DSFR links & gradient-clipped headings', () => {
  it('does not flag a DSFR-style link whose only background gradient is a thin underline bar', () => {
    const doc = createMockDom([
      {
        tag: 'p',
        children: [
          {
            tag: 'a',
            attrs: { href: '#next' },
            text: 'Read the documentation',
            className: 'fr-link',
            style: {
              display: 'inline',
              color: 'rgb(172, 199, 255)',
              backgroundColor: 'rgba(0, 0, 0, 0)',
              backgroundImage:
                'linear-gradient(0deg, rgb(172, 199, 255), rgb(172, 199, 255)), linear-gradient(0deg, rgb(172, 199, 255), rgb(172, 199, 255))',
              backgroundSize: '0px 2px, 100% 1px',
              backgroundRepeat: 'no-repeat, no-repeat',
              backgroundPosition: '0% calc(100% + 2px), 0% calc(100% + 1px)',
            },
          },
        ],
        style: { color: 'rgb(232, 230, 227)' },
      },
    ]);

    const res = runVisualAudit(doc);
    const linkIssues = res.issues.filter((i) => /link/i.test(`${i.pattern || ''} ${i.code || ''} ${i.kind || ''}`));
    assert.equal(
      linkIssues.length,
      0,
      `Thin DSFR underline gradient link must not be flagged as low-contrast link: ${JSON.stringify(res.issues)}`,
    );
  });

  it('does not flag a gradient-clipped heading (background-clip:text) as low-contrast-on-gradient', () => {
    const doc = createMockDom([
      {
        tag: 'h2',
        text: 'Gradient headline text',
        className: 'grad-head',
        style: {
          display: 'block',
          color: 'rgb(20, 20, 20)',
          backgroundColor: 'rgba(0, 0, 0, 0)',
          backgroundImage: 'linear-gradient(-45deg, rgb(160, 180, 255), rgb(210, 160, 255))',
          backgroundClip: 'text',
          webkitBackgroundClip: 'text',
          webkitTextFillColor: 'rgba(0, 0, 0, 0)',
          fontSize: '28px',
          fontWeight: '700',
        },
        rect: { left: 20, top: 40, width: 400, height: 48 },
      },
    ]);

    const res = runVisualAudit(doc);
    const gradientIssues = res.issues.filter((i) => /gradient/i.test(`${i.pattern || ''} ${i.code || ''} ${i.kind || ''}`));
    assert.equal(
      gradientIssues.length,
      0,
      `Gradient-clipped text must not be flagged as low-contrast-on-gradient: ${JSON.stringify(res.issues)}`,
    );
  });

  it('still flags a truly low-contrast heading with a dark full-box gradient background', () => {
    const doc = createMockDom([
      {
        tag: 'h2',
        text: 'Invisible dark heading on dark gradient',
        className: 'bad-grad-head',
        style: {
          display: 'block',
          color: 'rgb(20, 20, 20)',
          backgroundColor: 'rgba(0, 0, 0, 0)',
          backgroundImage: 'linear-gradient(180deg, rgb(28, 30, 32), rgb(35, 38, 40))',
          backgroundSize: 'cover',
          backgroundRepeat: 'no-repeat',
          fontSize: '28px',
          fontWeight: '700',
        },
        rect: { left: 20, top: 40, width: 400, height: 48 },
      },
    ]);

    const res = runVisualAudit(doc);
    const gradientIssues = res.issues.filter((i) => i.type === 'low-contrast-text' && (i.pattern === 'dark-on-dark-text' || i.pattern === 'low-contrast-on-gradient'));
    assert.ok(
      gradientIssues.length >= 1,
      `Dark-on-dark full-box gradient heading must be flagged: ${JSON.stringify(res.issues)}`,
    );
  });
});

describe('inlineUiIconMethods — checkbox button styling', () => {
  const tr = new ThemeTransformer(DEFAULT_CONFIG);

  const makeBtn = ({ checked, bg, color, border }) => {
    const attrs = new Map([
      ['role', 'checkbox'],
      ['aria-checked', String(checked)],
      ['data-state', checked ? 'checked' : 'unchecked'],
      ['type', 'button'],
    ]);
    const style = {
      display: 'inline-block',
      width: '16px',
      height: '16px',
      borderRadius: '4px',
      backgroundColor: bg,
      color,
      backgroundImage: 'none',
      fontSize: '14px',
      visibility: 'visible',
      opacity: '1',
      getPropertyPriority() { return ''; },
      getPropertyValue(k) { return this[k] || this[k.replace(/-([a-z])/g, (_, c) => c.toUpperCase())] || ''; },
      setProperty(k, v) {
        const camel = k.replace(/-([a-z])/g, (_, c) => c.toUpperCase());
        this[k] = v;
        this[camel] = v;
        if (k === 'border-color') {
          this.borderTopColor = v; this.borderRightColor = v;
          this.borderBottomColor = v; this.borderLeftColor = v;
        }
      },
      removeProperty(k) { delete this[k]; delete this[k.replace(/-([a-z])/g, (_, c) => c.toUpperCase())]; },
    };
    if (border) {
      style.border = `1px solid ${border}`;
      style.borderTopStyle = 'solid';
      style.borderTopWidth = '1px';
      style.borderTopColor = border;
      style.borderRightStyle = 'solid';
      style.borderRightWidth = '1px';
      style.borderRightColor = border;
      style.borderBottomStyle = 'solid';
      style.borderBottomWidth = '1px';
      style.borderBottomColor = border;
      style.borderLeftStyle = 'solid';
      style.borderLeftWidth = '1px';
      style.borderLeftColor = border;
    }
    const el = {
      nodeType: 1,
      tagName: 'BUTTON',
      isConnected: true,
      id: '',
      className: '',
      childElementCount: 0,
      textContent: '',
      style,
      getAttribute: (k) => attrs.get(k) ?? null,
      setAttribute: (k, v) => attrs.set(k, String(v)),
      removeAttribute: (k) => attrs.delete(k),
      hasAttribute: (k) => attrs.has(k),
      closest: () => null,
      getBoundingClientRect: () => ({ left: 10, top: 10, width: 16, height: 16, right: 26, bottom: 26 }),
      querySelector: () => null,
      querySelectorAll: () => [],
    };
    return el;
  };

  const withWindow = (fn) => {
    const prevWin = globalThis.window;
    try {
      globalThis.window = {
        getComputedStyle: (el) => el.style,
      };
      fn();
    } finally {
      if (prevWin === undefined) delete globalThis.window;
      else globalThis.window = prevWin;
    }
  };

  it('unchecked empty rounded checkbox keeps its dark background and lifts only the faint border', () => {
    withWindow(() => {
      const btn = makeBtn({
        checked: false,
        bg: 'rgb(24, 26, 27)',
        color: 'rgb(232, 230, 227)',
        border: 'rgb(39, 41, 41)',
      });
      const eng = new InlineEngine(tr, null, { smartIcons: true });
      eng._ensurePostPaintMixins();
      eng._inspectUiChromeElement(btn, true, new Map(), null, null);

      assert.equal(
        btn.style.backgroundColor,
        'rgb(24, 26, 27)',
        `Unchecked checkbox background must NOT be overwritten with textCss, got ${btn.style.backgroundColor}`,
      );

      const borderColors = [
        btn.style.borderTopColor,
        btn.style.borderRightColor,
        btn.style.borderBottomColor,
        btn.style.borderLeftColor,
      ].filter(Boolean);
      assert.ok(borderColors.length >= 1, `Expected at least one border color to be set: ${JSON.stringify(btn.style)}`);
      for (const c of borderColors) {
        assert.notEqual(c, 'rgb(39, 41, 41)', `Faint border must be lifted, got ${c}`);
        assert.ok(lumOf(c) > 0.15, `Lifted border color must be visible against dark surface, got ${c}`);
      }
    });
  });

  it('checked checkbox with light-on-light text gets its color flipped to invertedTextCss', () => {
    withWindow(() => {
      const btn = makeBtn({
        checked: true,
        bg: 'rgb(210, 210, 210)',
        color: 'rgb(255, 255, 255)',
        border: null,
      });
      const eng = new InlineEngine(tr, null, { smartIcons: true });
      eng._ensurePostPaintMixins();
      eng._inspectUiChromeElement(btn, true, new Map(), null, null);
      assert.equal(
        btn.style.color,
        tr.invertedTextCss,
        `Light-on-light checked checkbox color should flip to invertedTextCss, got ${btn.style.color}`,
      );
    });
  });

  it('checked checkbox with dark-on-dark text gets its color lifted to textCss', () => {
    withWindow(() => {
      const btn = makeBtn({
        checked: true,
        bg: 'rgb(24, 26, 27)',
        color: 'rgb(20, 20, 20)',
        border: null,
      });
      const eng = new InlineEngine(tr, null, { smartIcons: true });
      eng._ensurePostPaintMixins();
      eng._inspectUiChromeElement(btn, true, new Map(), null, null);
      assert.equal(
        btn.style.color,
        tr.textCss,
        `Dark-on-dark checked checkbox color should be lifted to textCss, got ${btn.style.color}`,
      );
    });
  });

  it('normal checked chromatic checkbox is left untouched', () => {
    withWindow(() => {
      const btn = makeBtn({
        checked: true,
        bg: 'rgb(100, 60, 220)',
        color: 'rgb(255, 255, 255)',
        border: null,
      });
      const eng = new InlineEngine(tr, null, { smartIcons: true });
      eng._ensurePostPaintMixins();
      eng._inspectUiChromeElement(btn, true, new Map(), null, null);
      assert.equal(
        btn.style.color,
        'rgb(255, 255, 255)',
        `Chromatic checkbox color must not be overwritten, got ${btn.style.color}`,
      );
      assert.equal(
        btn.style.backgroundColor,
        'rgb(100, 60, 220)',
        `Chromatic checkbox background-color must not be overwritten, got ${btn.style.backgroundColor}`,
      );
    });
  });
});
