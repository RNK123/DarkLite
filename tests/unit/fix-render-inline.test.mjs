import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_CONFIG } from '../../src/core/constants.js';
import { ThemeTransformer } from '../../src/core/color-math.js';
import { InlineEngine } from '../../src/core/inline-engine.js';
import { runVisualAudit } from '../../src/core/visual-audit.js';
import { isTextClipGradient } from '../../src/core/visual-audit-extra.js';

function makeFakeStyle(initial = {}) {
  const store = { ...initial };
  const prios = {};
  const obj = {
    get length() { return Object.keys(store).length; },
    getPropertyValue(k) { return store[k] ?? ''; },
    getPropertyPriority(k) { return prios[k] ?? ''; },
    setProperty(k, v, p = '') {
      store[k] = String(v);
      prios[k] = p || '';
      obj[k] = String(v);
      const keys = Object.keys(store);
      for (let i = 0; i < keys.length; i++) obj[i] = keys[i];
    },
    removeProperty(k) {
      delete store[k];
      delete prios[k];
      delete obj[k];
    },
  };
  const keys = Object.keys(store);
  for (let i = 0; i < keys.length; i++) {
    obj[keys[i]] = store[keys[i]];
    obj[i] = keys[i];
  }
  return obj;
}

function makeMockWin({
  innerWidth = 1280,
  innerHeight = 820,
  locationHref = 'https://example.test/',
} = {}) {
  return {
    innerWidth,
    innerHeight,
    location: { href: locationHref, hostname: new URL(locationHref).hostname },
    getComputedStyle(el) {
      return (el && (el._cs || el.cs)) || makeFakeStyle();
    },
  };
}

function makeMockEl({
  tag = 'DIV',
  attrs = {},
  className = '',
  rect = { width: 200, height: 40, left: 10, top: 10 },
  style = null,
  cs = null,
  children = [],
  parentElement = null,
  textContent = '',
  src = '',
  complete = true,
  naturalWidth = 0,
  naturalHeight = 0,
  alt = '',
  nodeType = 1,
  closest = () => null,
  getAttributeStyleReturn = '',
} = {}) {
  const el = {
    nodeType,
    tagName: String(tag).toUpperCase(),
    id: attrs.id || '',
    className: className || attrs.class || '',
    attributes: Object.entries(attrs).map(([name, value]) => ({ name, value })),
    parentElement,
    ownerDocument: null,
    isConnected: true,
    children: Array.isArray(children) ? children : [],
    firstChild: children.length ? { nodeType: 3, nodeValue: textContent, data: textContent } : null,
    firstElementChild: children.length ? children[0] : null,
    childElementCount: children.length,
    currentSrc: src,
    complete,
    naturalWidth,
    naturalHeight,
    alt,
    rect: rect || { width: 200, height: 40, left: 10, top: 10 },
    cs: cs || null,
    getAttribute(name) {
      if (name === 'style') return getAttributeStyleReturn || null;
      if (name === 'src') return src || attrs.src || null;
      if (name === 'class') return className || attrs.class || null;
      if (name === 'data-dl-inv') return this.attributes.find((a) => a.name === 'data-dl-inv')?.value ?? null;
      return attrs && Object.prototype.hasOwnProperty.call(attrs, name) ? String(attrs[name]) : null;
    },
    setAttribute(name, value) {
      if (!attrs) attrs = {};
      attrs[name] = String(value);
      const idx = el.attributes.findIndex((a) => a.name === name);
      if (idx >= 0) el.attributes[idx].value = String(value);
      else el.attributes.push({ name, value: String(value) });
    },
    removeAttribute(name) {
      if (attrs) delete attrs[name];
      const idx = el.attributes.findIndex((a) => a.name === name);
      if (idx >= 0) el.attributes.splice(idx, 1);
    },
    hasAttribute(name) {
      return !!(attrs && Object.prototype.hasOwnProperty.call(attrs, name));
    },
    getBoundingClientRect() {
      const r = el.rect || rect;
      return {
        left: r.left,
        top: r.top,
        width: r.width,
        height: r.height,
        right: r.left + r.width,
        bottom: r.top + r.height,
      };
    },
    getRootNode() {
      return el.ownerDocument || null;
    },
    contains(other) {
      let cur = other;
      while (cur) {
        if (cur === el) return true;
        cur = cur.parentElement;
      }
      return false;
    },
    closest(selector) {
      if (typeof closest === 'function') return closest(selector);
      return null;
    },
    querySelectorAll(sel) {
      if (el._querySelectorAll) return el._querySelectorAll(sel);
      void sel;
      return [];
    },
  };

  if (style) {
    el.style = { ...style };
    if (typeof style.getPropertyValue === 'function') {
      el.style.getPropertyValue = style.getPropertyValue.bind(style);
    }
    if (style._p) el.style._p = style._p;
  } else {
    el.style = null;
  }

  // Make children backlink.
  if (Array.isArray(el.children)) {
    el.children.forEach((c) => {
      if (c && typeof c === 'object') {
        if (!c.parentElement) c.parentElement = el;
      }
    });
  }

  return el;
}

function makeEngine(doc, opts = {}) {
  const tr = new ThemeTransformer(DEFAULT_CONFIG);
  const eng = new InlineEngine(tr, null, { smartIcons: true, ...opts });
  eng._ensureStyleMixin();
  eng._ensurePostPaintMixins();
  return { eng, tr };
}

function makeScope({ window, elsBySel = new Map(), root = null } = {}) {
  const doc = { defaultView: window, documentElement: root, body: root };
  const scope = {
    nodeType: 1,
    isConnected: true,
    ownerDocument: doc,
    querySelectorAll(sel) {
      const sels = String(sel);
      if (elsBySel.has(sels)) return elsBySel.get(sels);
      // Some tests use includes-based logic; emulate the behavior there.
      const u = sels.toLowerCase();
      const out = [];
      for (const [k, v] of elsBySel.entries()) {
        if (u.includes(String(k).toLowerCase())) out.push(...v);
      }
      return out;
    },
  };
  return scope;
}

describe('fix-render-inline.test.mjs', () => {
  it('1) Starvation-proof unchecked BUTTON[role="checkbox"]', () => {
    const win = makeMockWin({
      innerWidth: 1280,
      innerHeight: 820,
    });

    const checkbox = makeMockEl({
      tag: 'BUTTON',
      attrs: { role: 'checkbox', 'aria-checked': 'false' },
      rect: { width: 16, height: 16, left: 10, top: 10 },
      style: makeFakeStyle(),
      cs: makeFakeStyle({
        backgroundColor: 'rgb(24, 26, 27)',
        borderTopWidth: '1px',
        borderTopColor: 'rgb(39, 41, 41)',
        visibility: 'visible',
        opacity: '1',
      }),
    });

    const dummyButtons = Array.from({ length: 700 }, () =>
      makeMockEl({
        tag: 'BUTTON',
        attrs: {},
        rect: { width: 16, height: 16, left: 0, top: 0 },
        style: makeFakeStyle({
          backgroundColor: 'rgb(24, 26, 27)',
          borderTopWidth: '1px',
          borderTopColor: 'rgb(39, 41, 41)',
          visibility: 'visible',
          opacity: '1',
        }),
      })
    );

    const scope = makeScope({
      window: win,
      elsBySel: new Map([
        ["role=\"checkbox\"", [checkbox]],
        ['UI_CHROME_SELECTOR', [...dummyButtons, checkbox]],
      ]),
      root: null,
    });
    checkbox.ownerDocument = scope.ownerDocument;

    // Provide the exact behavior required by the test description:
    // - When sel includes 'role="checkbox"' and NOT 'summary' => [checkbox]
    // - When sel includes 'summary' (UI_CHROME_SELECTOR) => [...dummyButtons, checkbox]
    const originalQSA = scope.querySelectorAll.bind(scope);
    scope.querySelectorAll = (sel) => {
      const s = String(sel);
      if (s.includes('role="checkbox"') && !s.includes('summary')) return [checkbox];
      if (s.includes('summary')) return [...dummyButtons, checkbox];
      return originalQSA(sel);
    };

    const { eng } = makeEngine({ defaultView: win, documentElement: null, body: null });

    eng.scanUiIcons(scope);

    assert.equal(checkbox.style.getPropertyValue('border-color'), 'rgba(232,230,227,0.55)');
  });

  it('2) Checked BUTTON[role="checkbox"] chromatic fill/border preserved', () => {
    const win = makeMockWin({
      innerWidth: 1280,
      innerHeight: 820,
    });

    const checkbox = makeMockEl({
      tag: 'BUTTON',
      attrs: { role: 'checkbox', 'aria-checked': 'true' },
      rect: { width: 16, height: 16, left: 10, top: 10 },
      style: makeFakeStyle({
        backgroundColor: 'rgb(99, 5, 73)',
        borderTopWidth: '1px',
        borderTopColor: 'rgb(99, 5, 73)',
        color: 'rgb(232, 230, 227)',
        visibility: 'visible',
        opacity: '1',
      }),
    });

    const scope = makeScope({
      window: win,
      elsBySel: new Map([
        ['role="checkbox"', [checkbox]],
      ]),
      root: null,
    });

    const { eng } = makeEngine({ defaultView: win, documentElement: null, body: null });

    eng.scanUiIcons(scope);

    assert.equal(checkbox.style.getPropertyValue('border-color'), '');
  });

  it('3) Unchecked INPUT[type="checkbox"] with appearance:none', () => {
    const win = makeMockWin({
      innerWidth: 1280,
      innerHeight: 820,
    });

    const input = makeMockEl({
      tag: 'INPUT',
      attrs: { type: 'checkbox' },
      rect: { width: 16, height: 16, left: 10, top: 10 },
      style: makeFakeStyle(),
      cs: makeFakeStyle({
        appearance: 'none',
        backgroundColor: 'rgb(24, 26, 27)',
        borderTopWidth: '1px',
        borderTopColor: 'rgb(55, 56, 57)',
        visibility: 'visible',
        opacity: '1',
      }),
    });

    const scope = makeScope({
      window: win,
      elsBySel: new Map([
        ["role=\"checkbox\"", []],
        ['input[type="checkbox"]', [input]],
      ]),
      root: null,
    });
    input.ownerDocument = scope.ownerDocument;

    // Make scan find the input regardless of selector exact ordering.
    scope.querySelectorAll = (sel) => {
      const s = String(sel);
      if (s.includes('checkbox') && s.includes('type="checkbox"')) return [input];
      if (s.includes('appearance:none')) return [input];
      return [];
    };

    const { eng } = makeEngine({ defaultView: win, documentElement: null, body: null });

    eng.scanUiIcons(scope);

    assert.equal(input.style.getPropertyValue('border-color'), 'rgba(232,230,227,0.55)');
  });

  it('4) isTextClipGradient(cs) from src/core/visual-audit-extra.js', () => {
    assert.equal(
      isTextClipGradient({
        backgroundClip: 'text',
        color: 'rgba(0, 0, 0, 0)',
        webkitTextFillColor: '',
      }),
      true
    );
    assert.equal(
      isTextClipGradient({
        backgroundClip: 'border-box',
        webkitBackgroundClip: 'text',
        color: 'rgba(0, 0, 0, 0)',
        webkitTextFillColor: '',
      }),
      true
    );
    assert.equal(
      isTextClipGradient({
        backgroundClip: 'text',
        color: 'rgb(200, 200, 200)',
        webkitTextFillColor: '',
      }),
      false
    );
  });

  it('5) runVisualAudit from src/core/visual-audit.js does not throw if getBoundingClientRect is undefined', () => {
    const doc = {
      documentElement: {
        tagName: 'HTML',
        children: [
          {
            tagName: 'DIV',
            getBoundingClientRect: undefined,
          },
        ],
      },
      body: {
        tagName: 'BODY',
        children: [
          {
            tagName: 'DIV',
            getBoundingClientRect: undefined,
          },
        ],
      },
    };

    assert.doesNotThrow(() => runVisualAudit(doc, { maxElements: 10, maxMs: 50 }));
  });

  it('6) inline-style.js shared-cache detachment (origStyles never mutated by writes)', () => {
    const win = makeMockWin();
    const doc = { defaultView: win, documentElement: null, body: null };
    const { eng } = makeEngine(doc);

    const style1 = makeFakeStyle({ color: 'rgb(25, 25, 25)' });
    const style2 = makeFakeStyle({ color: 'rgb(25, 25, 25)' });

    const el1 = makeMockEl({
      tag: 'SPAN',
      textContent: '€9.99',
      children: [{ nodeType: 3, nodeValue: '€9.99' }],
      style: {
        ...style1,
      },
      getAttributeStyleReturn: 'color: rgb(25, 25, 25)',
    });

    const el2 = makeMockEl({
      tag: 'SPAN',
      textContent: '€9.99',
      children: [{ nodeType: 3, nodeValue: '€9.99' }],
      style: {
        ...style2,
      },
      getAttributeStyleReturn: 'color: rgb(25, 25, 25)',
    });

    eng.processElement(el1);
    eng.processElement(el2);

    assert.equal(eng.origStyles.get(el1), eng.origStyles.get(el2), 'shared cache hit required');

    eng._writeInlineProp(el1, 'color', 'rgb(200, 200, 200)', '', 'rgb(10, 10, 10)', '');

    assert.equal(eng.origStyles.get(el2).get('color').value, 'rgb(25, 25, 25)');
  });

  it('7) inline-logos.js _probeLogoNow behavior', () => {
    const win = makeMockWin();
    const doc = { defaultView: win, documentElement: null, body: null };
    const { eng } = makeEngine(doc);

    eng._ensureLogoMixin();

    let drawCalls = 0;
    const probeCanvas = {
      getContext() {
        return {
          drawImage() {
            drawCalls++;
          },
        };
      },
      width: 0,
      height: 0,
    };

    const oldCreateCanvas = eng._createProbeCanvas;
    eng._createProbeCanvas = () => probeCanvas;
    try {
      // (a) Patreon footer ad should NOT be inverted.
      {
        const img = makeMockEl({
          tag: 'IMG',
          attrs: { src: 'https://example.com/patreon.png' },
          className: 'patreon-footer-ad',
          complete: true,
          naturalWidth: 180,
          naturalHeight: 31,
        });
        const parent = makeMockEl({
          tag: 'DIV',
          className: 'patreon-footer-ad',
          cs: makeFakeStyle({ backgroundColor: 'rgb(40, 43, 46)' }),
          children: [img],
        });
        img.parentElement = parent;

        drawCalls = 0;
        eng._probeLogoNow(img);
        assert.equal(drawCalls, 0);
        assert.notEqual(img.getAttribute('data-dl-inv'), '1');
      }

      // (b) Semantic UI icon should NOT be inverted.
      {
        const img = makeMockEl({
          tag: 'IMG',
          attrs: { src: 'https://semantic-ui.com/images/icons/paint.png' },
          className: 'ui icon',
          complete: true,
          naturalWidth: 69,
          naturalHeight: 65,
          closest: () => null,
        });
        const parent = makeMockEl({
          tag: 'DIV',
          cs: makeFakeStyle({ backgroundColor: 'rgb(40, 43, 46)' }),
          children: [img],
        });
        img.parentElement = parent;

        drawCalls = 0;
        eng._probeLogoNow(img);
        assert.equal(drawCalls, 0);
        assert.notEqual(img.getAttribute('data-dl-inv'), '1');
      }

      // (c) HubSpot-style data:image/svg+xml should invert on dark parent.
      {
        const svgData = '<svg viewBox="0 0 100 28"><style>.cls-1{fill:#2e475d}.cls-2{fill:#ff7a59}</style><path class="cls-1" d="M0 0"/></svg>';
        const img = makeMockEl({
          tag: 'IMG',
          attrs: {
            src: `data:image/svg+xml;base64,${Buffer.from(svgData, 'utf8').toString('base64')}`,
          },
          complete: true,
          naturalWidth: 100,
          naturalHeight: 28,
        });
        const parent = makeMockEl({
          tag: 'DIV',
          cs: makeFakeStyle({ backgroundColor: 'rgb(40, 43, 46)' }),
          children: [img],
        });
        img.parentElement = parent;

        drawCalls = 0;
        eng._probeLogoNow(img);
        assert.equal(img.getAttribute('data-dl-inv'), '1');
      }

      // (d) >8KB dark-navy should invert on dark parent.
      {
        const darkSvgLarge = (() => {
          const padded = `<!--${'x'.repeat(9500)}--><svg viewBox="0 0 120 30"><path fill="#00387b" d="M0 0h10v10z"/></svg>`;
          return padded;
        })();
        const img = makeMockEl({
          tag: 'IMG',
          attrs: {
            src: `data:image/svg+xml;base64,${Buffer.from(darkSvgLarge, 'utf8').toString('base64')}`,
          },
          complete: true,
          naturalWidth: 120,
          naturalHeight: 30,
        });
        const parent = makeMockEl({
          tag: 'DIV',
          cs: makeFakeStyle({ backgroundColor: 'rgb(40, 43, 46)' }),
          children: [img],
        });
        img.parentElement = parent;

        drawCalls = 0;
        eng._probeLogoNow(img);
        assert.equal(img.getAttribute('data-dl-inv'), '1');
      }
    } finally {
      eng._createProbeCanvas = oldCreateCanvas;
    }
  });

  it('8) inline-ui-icons.js _scanDarkIndicatorDots', () => {
    const win = makeMockWin();
    const doc = { defaultView: win, documentElement: null, body: null };
    const scopeParent = makeMockEl({
      tag: 'DIV',
      className: 'parent',
      cs: makeFakeStyle({ backgroundColor: 'rgb(40, 43, 46)' }),
    });
    scopeParent.ownerDocument = doc;

    const scope = makeMockEl({
      tag: 'DIV',
      className: 'z-20 rounded-full',
      rect: { width: 16, height: 16, left: 1, top: 1 },
      cs: makeFakeStyle({
        backgroundColor: 'rgba(68, 72, 78, 0.48)',
        borderRadius: '9999px',
        backgroundImage: 'none',
        visibility: 'visible',
        opacity: '1',
      }),
      parentElement: scopeParent,
    });
    scope.ownerDocument = doc;

    const { eng } = makeEngine(doc);

    const writes = [];
    eng._scanDarkIndicatorDots({ querySelectorAll: () => [scope] }, new Map(), writes, 0);

    assert.equal(writes.length, 1);
    assert.equal(writes[0][2], 'background-color');
    assert.equal(writes[0][3], eng.transformer.textCss);
  });
});
