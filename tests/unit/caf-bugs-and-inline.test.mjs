import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_CONFIG } from '../../src/core/constants.js';
import { parseColor } from '../../src/core/color-parse.js';
import { ThemeTransformer, relativeLuminance } from '../../src/core/color-math.js';
import { VarGraph } from '../../src/core/var-graph.js';
import { InlineEngine } from '../../src/core/inline-engine.js';
import { buildOverlayCss } from '../../src/core/sheet-base-css.js';

function lumOf(css) {
  const c = parseColor(css);
  assert.ok(c, `Unparseable color: ${css}`);
  return relativeLuminance(c[0], c[1], c[2]);
}

function simpleMatch(el, sel) {
  if (!sel || !el) return false;
  const parts = sel.split(',');
  const tag = (el.tagName || '').toLowerCase();
  const cls = typeof el.className === 'string' ? el.className : '';
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i].trim();
    if (!p) continue;
    if (p === tag) return true;
    const cm = p.match(/^\[class\*=["']([^"']+)["'](?:\s+i)?\]$/i);
    if (cm && cls.toLowerCase().includes(cm[1].toLowerCase())) return true;
    const am = p.match(/^\[([a-z0-9_-]+)=["']([^"']+)["']\]$/i);
    if (am && el.getAttribute(am[1]) === am[2]) return true;
  }
  return false;
}

function makeMockEl(tag = 'DIV', attrs = {}) {
  const attrMap = new Map(Object.entries(attrs));
  const styleMap = new Map();
  const children = [];
  const el = {
    nodeType: 1,
    tagName: tag.toUpperCase(),
    className: attrs.class || '',
    id: attrs.id || '',
    isConnected: true,
    textContent: '',
    parentElement: null,
    children,
    childNodes: children,
    style: {
      setProperty(k, v) { styleMap.set(k, v); },
      getPropertyValue(k) { return styleMap.get(k) || ''; },
      getPropertyPriority() { return ''; },
      removeProperty(k) { styleMap.delete(k); },
      _map: styleMap,
    },
    getAttribute(k) { return attrMap.has(k) ? attrMap.get(k) : null; },
    setAttribute(k, v) { attrMap.set(k, String(v)); },
    removeAttribute(k) { attrMap.delete(k); },
    hasAttribute(k) { return attrMap.has(k); },
    matches(sel) { return simpleMatch(el, sel); },
    closest(sel) {
      let cur = el;
      while (cur) { if (simpleMatch(cur, sel)) return cur; cur = cur.parentElement; }
      return null;
    },
    querySelectorAll(sel) {
      const out = [];
      const walk = (n) => {
        for (let i = 0; i < n.children.length; i++) {
          const ch = n.children[i];
          if (simpleMatch(ch, sel)) out.push(ch);
          walk(ch);
        }
      };
      walk(el);
      return out;
    },
    getBoundingClientRect() { return { width: 20, height: 20, top: 0, left: 0, right: 20, bottom: 20 }; },
    ownerDocument: null,
  };
  Object.defineProperty(el, 'childElementCount', { get() { return children.length; } });
  Object.defineProperty(el, 'firstChild', { get() { return children[0] || null; } });
  Object.defineProperty(el, 'firstElementChild', { get() { return children[0] || null; } });
  return el;
}

function makeMockDoc(win) {
  return { defaultView: win };
}

function setupGlobals() {
  const win = {
    getComputedStyle: (el, pseudo) => {
      if (pseudo) return (el._pseudo && el._pseudo[pseudo]) || {};
      return el._cs || {};
    },
  };
  const doc = makeMockDoc(win);
  const prevWin = globalThis.window;
  const prevDoc = globalThis.document;
  globalThis.window = win;
  globalThis.document = doc;
  return { win, doc, prevWin, prevDoc };
}

function teardownGlobals(prevWin, prevDoc) {
  if (prevWin === undefined) delete globalThis.window; else globalThis.window = prevWin;
  if (prevDoc === undefined) delete globalThis.document; else globalThis.document = prevDoc;
}

describe('caf bugs and inline', () => {
  const tr = new ThemeTransformer(DEFAULT_CONFIG);

  it('P0 TDZ Crash Fix: scanInvertedControls does not throw and _detectNativeBaseCanvas null ownerDocument safe', () => {
    const { prevWin, prevDoc } = setupGlobals();
    try {
      const eng = new InlineEngine(tr, null, { smartIcons: true });
      const el = makeMockEl('DIV');
      el.ownerDocument = null;
      assert.doesNotThrow(() => eng._detectNativeBaseCanvas && eng._detectNativeBaseCanvas(el));
      const root = makeMockEl('DIV');
      root._cs = { backgroundColor: 'rgb(255,255,255)' };
      assert.doesNotThrow(() => eng.scanInvertedControls && eng.scanInvertedControls(root));
    } finally { teardownGlobals(prevWin, prevDoc); }
  });

  it('CAF Bug #2 outside UI_CHROME: mask span lifted to light chromatic', () => {
    const { prevWin, prevDoc } = setupGlobals();
    try {
      const span = makeMockEl('SPAN');
      span.className = 'icon icon-plus icon-primary icon-sm me-2';
      span._cs = { maskImage: 'url(plus.svg)', backgroundColor: 'rgb(1, 53, 147)' };
      span.style.setProperty('mask-image', 'url(plus.svg)');
      span.style.setProperty('background-color', 'rgb(1, 53, 147)');
      const root = makeMockEl('DIV');
      root.className = 'lire-article';
      root._cs = { backgroundColor: 'rgb(32, 33, 37)' };
      root.children.push(span);
      span.parentElement = root;
      const eng = new InlineEngine(tr, null, { smartIcons: true });
      eng.scanUiIcons(root);
      const bg = span.style.getPropertyValue('background-color') || span._cs.backgroundColor;
      const c = parseColor(bg);
      assert.ok(c, 'parsed');
      assert.ok(relativeLuminance(c[0], c[1], c[2]) > 0.40, 'lum>0.40');
      assert.ok(c[2] > c[0], 'blue>red');
    } finally { teardownGlobals(prevWin, prevDoc); }
  });

  it('CAF Bug #2 inside UI_CHROME: lifted to accessible light blue', () => {
    const { prevWin, prevDoc } = setupGlobals();
    try {
      const btn = makeMockEl('BUTTON');
      const span = makeMockEl('SPAN');
      span.className = 'icon icon-plus';
      span._cs = { maskImage: 'url(plus.svg)', backgroundColor: 'rgb(1, 53, 147)' };
      span.style.setProperty('mask-image', 'url(plus.svg)');
      span.style.setProperty('background-color', 'rgb(1, 53, 147)');
      btn.children.push(span);
      span.parentElement = btn;
      btn._cs = { backgroundColor: 'rgb(32, 33, 37)' };
      const root = makeMockEl('DIV');
      root._cs = { backgroundColor: 'rgb(32, 33, 37)' };
      root.children.push(btn);
      btn.parentElement = root;
      const eng = new InlineEngine(tr, null, { smartIcons: true });
      eng.scanUiIcons(root);
      const bg = span.style.getPropertyValue('background-color') || span._cs.backgroundColor;
      const c = parseColor(bg);
      assert.ok(c);
      assert.ok(relativeLuminance(c[0], c[1], c[2]) > 0.40);
      assert.ok(c[2] > c[0]);
    } finally { teardownGlobals(prevWin, prevDoc); }
  });

  it('CAF Bug #1a pseudo ::after mask-image lifted', () => {
    const { win, prevWin, prevDoc } = setupGlobals();
    try {
      const btn = makeMockEl('BUTTON');
      btn._cs = { backgroundColor: 'rgb(10, 31, 72)' };
      btn._pseudo = { '::after': { content: '""', width: '16px', height: '16px', maskImage: 'url(chevron.svg)', backgroundColor: 'rgb(1, 53, 147)' } };
      const root = makeMockEl('DIV');
      root._cs = { backgroundColor: 'rgb(10, 31, 72)' };
      root.children.push(btn);
      btn.parentElement = root;
      const eng = new InlineEngine(tr, null, { smartIcons: true });
      eng.scanUiIcons(root);
      const toks = (btn.getAttribute('data-dl-pseudo-bar') || '').split(/\s+/).filter(Boolean);
      assert.ok(toks.includes('after-bg'), `tokens: ${toks}`);
      const v = btn.style.getPropertyValue('--_dl-pb-after');
      assert.ok(v, 'var set');
      const c = parseColor(v);
      assert.ok(c);
      assert.ok(relativeLuminance(c[0], c[1], c[2]) > 0.40);
      const css = buildOverlayCss(tr, DEFAULT_CONFIG, '');
      assert.ok(css.includes('[data-dl-pseudo-bar~="after-bg"]::after{background-color:var(--_dl-pb-after,'));
    } finally { teardownGlobals(prevWin, prevDoc); }
  });

  it('CAF Bug #1b pseudo ::after dark data uri arrow', () => {
    const { prevWin, prevDoc } = setupGlobals();
    try {
      function makeBtn(svgFill) {
        const btn = makeMockEl('A');
        btn.id = 'btn-menu-moncompte-caf';
        btn.className = 'btn collapsed';
        btn._cs = { backgroundColor: 'rgb(10, 31, 72)' };
        const svg = `<svg><path fill='${svgFill}' d='M0 0l7 7 7-7z'/></svg>`;
        const url = `url("data:image/svg+xml,${encodeURIComponent(svg)}")`;
        btn._pseudo = { '::after': { content: '""', width: '14px', height: '14px', backgroundImage: url } };
        return btn;
      }
      const root = makeMockEl('DIV');
      root._cs = { backgroundColor: 'rgb(10, 31, 72)' };

      const btnDark = makeBtn('#013593');
      root.children.push(btnDark);
      btnDark.parentElement = root;
      const eng = new InlineEngine(tr, null, { smartIcons: true });
      eng.scanUiIcons(root);
      const toks = (btnDark.getAttribute('data-dl-pseudo-bar') || '').split(/\s+/).filter(Boolean);
      assert.ok(toks.includes('after-inv'), `dark tokens: ${toks}`);
      const css = buildOverlayCss(tr, DEFAULT_CONFIG, '');
      assert.ok(css.includes('[data-dl-pseudo-bar~="after-inv"]::after{filter:invert(1) hue-rotate(180deg)!important;}'));
    } finally { teardownGlobals(prevWin, prevDoc); }

    const { prevWin: pw2, prevDoc: pd2 } = setupGlobals();
    try {
      const root = makeMockEl('DIV');
      root._cs = { backgroundColor: 'rgb(10, 31, 72)' };
      const btnWhite = makeMockEl('A');
      btnWhite.id = 'btn-menu-moncompte-caf';
      btnWhite.className = 'btn collapsed';
      btnWhite._cs = { backgroundColor: 'rgb(10, 31, 72)' };
      const svg = `<svg><path fill='#ffffff' d='M0 0l7 7 7-7z'/></svg>`;
      const url = `url("data:image/svg+xml,${encodeURIComponent(svg)}")`;
      btnWhite._pseudo = { '::after': { content: '""', width: '14px', height: '14px', backgroundImage: url } };
      root.children.push(btnWhite);
      btnWhite.parentElement = root;
      const eng = new InlineEngine(tr, null, { smartIcons: true });
      eng.scanUiIcons(root);
      const toks = (btnWhite.getAttribute('data-dl-pseudo-bar') || '').split(/\s+/).filter(Boolean);
      assert.ok(!toks.includes('after-inv'), `white tokens: ${toks}`);
    } finally { teardownGlobals(pw2, pd2); }
  });

  it('CAF Bug #1c border arrows', () => {
    const { prevWin, prevDoc } = setupGlobals();
    try {
      function run(pcs) {
        const btn = makeMockEl('BUTTON');
        btn._cs = { backgroundColor: 'rgb(10, 31, 72)' };
        btn._pseudo = { '::after': pcs };
        const root = makeMockEl('DIV');
        root._cs = { backgroundColor: 'rgb(10, 31, 72)' };
        root.children.push(btn);
        btn.parentElement = root;
        const eng = new InlineEngine(tr, null, { smartIcons: true });
        eng.scanUiIcons(root);
        return (btn.getAttribute('data-dl-pseudo-bar') || '').split(/\s+/).filter(Boolean);
      }
      const tri = run({
        content: '""', width: '0px', height: '0px',
        borderTopWidth: '5px', borderTopStyle: 'solid', borderTopColor: 'rgb(1, 53, 147)',
        borderRightWidth: '5px', borderRightStyle: 'solid', borderRightColor: 'rgba(0, 0, 0, 0)',
        borderLeftWidth: '5px', borderLeftStyle: 'solid', borderLeftColor: 'rgba(0, 0, 0, 0)',
        borderBottomWidth: '0px', borderBottomStyle: 'none', borderBottomColor: 'rgba(0, 0, 0, 0)',
      });
      assert.ok(tri.includes('after-bt'), `tri: ${tri}`);
      for (const t of ['after-bd','after-br','after-bl','after-bb']) assert.ok(!tri.includes(t), `tri has ${t}`);

      const chev = run({
        content: '""', width: '8px', height: '8px',
        borderTopWidth: '0px', borderTopStyle: 'none', borderTopColor: 'rgba(0, 0, 0, 0)',
        borderRightWidth: '2px', borderRightStyle: 'solid', borderRightColor: 'rgb(1, 53, 147)',
        borderBottomWidth: '2px', borderBottomStyle: 'solid', borderBottomColor: 'rgb(1, 53, 147)',
        borderLeftWidth: '0px', borderLeftStyle: 'none', borderLeftColor: 'rgba(0, 0, 0, 0)',
      });
      assert.ok(chev.includes('after-br') && chev.includes('after-bb'), `chev: ${chev}`);
      for (const t of ['after-bd','after-bt','after-bl']) assert.ok(!chev.includes(t), `chev has ${t}`);
      const css = buildOverlayCss(tr, true);
      assert.ok(css.includes('[data-dl-pseudo-bar~="after-bt"]::after{border-top-color:'));
      assert.ok(css.includes('[data-dl-pseudo-bar~="after-br"]::after{border-right-color:'));
      assert.ok(css.includes('[data-dl-pseudo-bar~="after-bb"]::after{border-bottom-color:'));
      assert.ok(css.includes('[data-dl-pseudo-bar~="after-bl"]::after{border-left-color:'));
    } finally { teardownGlobals(prevWin, prevDoc); }
  });

  it('negative mask-icon tests', () => {
    const { prevWin, prevDoc } = setupGlobals();
    try {
      // bright chromatic on dark surface not modified
      const span1 = makeMockEl('SPAN');
      span1._cs = { maskImage: 'url(x.svg)', backgroundColor: 'rgb(138, 180, 248)' };
      span1.style.setProperty('mask-image', 'url(x.svg)');
      span1.style.setProperty('background-color', 'rgb(138, 180, 248)');
      const root1 = makeMockEl('DIV');
      root1._cs = { backgroundColor: 'rgb(32, 33, 37)' };
      root1.children.push(span1); span1.parentElement = root1;
      const before1 = span1.style.getPropertyValue('background-color');
      const eng1 = new InlineEngine(tr, null, { smartIcons: true });
      eng1.scanUiIcons(root1);
      assert.equal(span1.style.getPropertyValue('background-color'), before1);

      // dark mask on light surface not modified
      const span2 = makeMockEl('SPAN');
      span2._cs = { maskImage: 'url(x.svg)', backgroundColor: 'rgb(1, 53, 147)' };
      span2.style.setProperty('mask-image', 'url(x.svg)');
      span2.style.setProperty('background-color', 'rgb(1, 53, 147)');
      const root2 = makeMockEl('DIV');
      root2._cs = { backgroundColor: 'rgb(255, 255, 255)' };
      root2.children.push(span2); span2.parentElement = root2;
      const before2 = span2.style.getPropertyValue('background-color');
      const eng2 = new InlineEngine(tr, null, { smartIcons: true });
      eng2.scanUiIcons(root2);
      assert.equal(span2.style.getPropertyValue('background-color'), before2);
    } finally { teardownGlobals(prevWin, prevDoc); }
  });

  it('O(1) WeakMap fast path reapplyStrippedDlMarker', () => {
    const { prevWin, prevDoc } = setupGlobals();
    try {
      const eng = new InlineEngine(tr, null, { smartIcons: true });
      const img = makeMockEl('IMG');
      const div = makeMockEl('DIV');
      const doc = makeMockDoc(globalThis.window);
      img.ownerDocument = doc; div.ownerDocument = doc;
      eng._markInverted(img);
      eng._markDimmed(div);
      img.removeAttribute('data-dl-inv');
      div.removeAttribute('data-dl-dim');
      // throw iterator
      const origIter = eng.invertedImgs[Symbol.iterator];
      eng.invertedImgs[Symbol.iterator] = () => { throw new Error('iterated'); };
      eng.reapplyStrippedDlMarker(img, 'data-dl-inv');
      eng.reapplyStrippedDlMarker(div, 'data-dl-dim');
      assert.equal(img.getAttribute('data-dl-inv'), '1');
      assert.equal(div.getAttribute('data-dl-dim'), '1');
      eng.invertedImgs[Symbol.iterator] = origIter;

      // drop ref prevents reapply
      const img2 = makeMockEl('IMG');
      img2.ownerDocument = doc;
      eng._markInverted(img2);
      eng._dropInvertedRef(img2);
      img2.removeAttribute('data-dl-inv');
      eng.reapplyStrippedDlMarker(img2, 'data-dl-inv');
      assert.notEqual(img2.getAttribute('data-dl-inv'), '1');
    } finally { teardownGlobals(prevWin, prevDoc); }
  });
});
