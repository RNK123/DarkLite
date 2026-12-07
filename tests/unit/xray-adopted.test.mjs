import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { DEFAULT_CONFIG } from '../../src/core/constants.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '../..');

class FakeCSSStyleSheet {
  constructor() {
    this.cssText = '';
    this.cssRules = [];
  }
  replaceSync(text) {
    this.cssText = String(text);
  }
}

// Install Constructable Stylesheets globals BEFORE dynamically importing engine.js so SUPPORTS_ADOPTED === true!
globalThis.CSSStyleSheet = FakeCSSStyleSheet;
globalThis.MutationObserver = class { observe() {} disconnect() {} };
globalThis.NodeFilter = { SHOW_ELEMENT: 1 };
globalThis.Document = class FakeDocument {
  get adoptedStyleSheets() { return []; }
};
const { DarkLiteEngine } = await import('../../src/core/engine.js');

/**
 * Simulates Firefox WebExtensions / Violentmonkey `@inject-into content` Xray-wrapped
 * `ObservableArray` on `document.adoptedStyleSheets`:
 * - Reading `.length` and numeric indices `[0..n-1]` succeeds.
 * - Calling Array prototype methods (`.concat`, `.filter`, `.includes`, `.map`, `.slice`, `.push`, `.indexOf`)
 *   throws `Error: Permission denied to access object`, exactly like Gecko's Xray wrapper!
 */
function makeXrayAdoptedArray(backing) {
  const FORBIDDEN = new Set(['concat', 'filter', 'includes', 'map', 'slice', 'push', 'pop', 'splice', 'indexOf', 'forEach']);
  return new Proxy(backing, {
    get(target, prop) {
      if (typeof prop === 'string' && FORBIDDEN.has(prop)) {
        throw new Error(`Permission denied to access property "${prop}" on Xray-wrapped adoptedStyleSheets`);
      }
      if (prop === 'length') return target.length;
      if (typeof prop === 'string' && /^\d+$/.test(prop)) return target[Number(prop)];
      return undefined;
    },
  });
}

function makeXrayEnv({ rootAttrs = {}, bodyBg = 'rgb(255, 255, 255)', readyState = 'complete' } = {}) {
  let backing = [];
  const makeEl = (tag, attrs = {}) => ({
    nodeType: 1,
    tagName: tag.toUpperCase(),
    className: attrs.class || '',
    children: [],
    childElementCount: 0,
    style: { setProperty() {}, removeProperty() {}, getPropertyValue: () => '' },
    hasAttribute: (k) => Object.prototype.hasOwnProperty.call(attrs, k),
    getAttribute: (k) => (Object.prototype.hasOwnProperty.call(attrs, k) ? attrs[k] : null),
    setAttribute: (k, v) => { attrs[k] = String(v); },
    removeAttribute: (k) => { delete attrs[k]; },
    querySelectorAll: () => [],
    closest: () => null,
    getBoundingClientRect: () => ({ width: 0, height: 0 }),
  });

  const root = makeEl('html', rootAttrs);
  const body = makeEl('body', {});

  const doc = {
    contentType: 'text/html',
    readyState,
    documentElement: root,
    head: makeEl('head', {}),
    body,
    styleSheets: [],
    get adoptedStyleSheets() {
      return makeXrayAdoptedArray(backing);
    },
    set adoptedStyleSheets(val) {
      assert.ok(val && typeof val.length === 'number', 'adoptedStyleSheets setter expects array-like');
      const copy = [];
      for (let i = 0; i < val.length; i++) copy.push(val[i]);
      backing = copy;
    },
    getElementById: () => null,
    querySelectorAll: () => [],
    createTreeWalker: () => ({ nextNode: () => null }),
    createElement: (tag) => makeEl(tag),
    addEventListener() {},
    removeEventListener() {},
  };

  const win = {
    document: doc,
    location: { hostname: 'example.com', href: 'https://example.com/', origin: 'https://example.com' },
    CSSStyleSheet: FakeCSSStyleSheet,
    MutationObserver: class { observe() {} disconnect() {} },
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
    getComputedStyle: (el) => ({
      backgroundColor: el === body ? bodyBg : 'rgba(0, 0, 0, 0)',
      backgroundImage: 'none',
      color: 'rgb(17, 17, 17)',
      colorScheme: 'normal',
      display: 'block',
      visibility: 'visible',
      opacity: '1',
    }),
    addEventListener() {},
    removeEventListener() {},
    requestAnimationFrame: (cb) => setTimeout(cb, 0),
    cancelAnimationFrame: (id) => clearTimeout(id),
    setTimeout,
    clearTimeout,
  };
  win.self = win;
  win.top = win;

  return { doc, win, getBacking: () => backing };
}

describe('Firefox Xray adoptedStyleSheets safety (v1.1.7 regression test)', () => {
  it('never calls .concat/.filter/.includes on Xray-wrapped adoptedStyleSheets during curtain, activate & disable', () => {
    const { doc, win, getBacking } = makeXrayEnv({ readyState: 'loading' });
    const engine = new DarkLiteEngine({ doc, win, isTopFrame: true });

    engine.applyEarlyCurtain(DEFAULT_CONFIG);
    assert.equal(getBacking().length, 1, 'Early curtain sheet must attach through Xray Proxy');
    assert.equal(getBacking()[0].__dlCurtain, true);

    engine.applyConfig({ ...DEFAULT_CONFIG, autoDetectDark: false });
    assert.ok(getBacking().length >= 2, 'Active sheets + curtain must attach through Xray Proxy');

    engine.removeEarlyCurtain();
    engine.disable('disabled', 'test');
    assert.equal(getBacking().length, 0, 'disable() must cleanly detach all owned sheets through Xray Proxy');
    engine.destroy();
  });

  it('claims pre-boot window.__dlBootCurtain seamlessly and drops it on native-dark sites without Xray errors', () => {
    // 1. Light site: claims boot curtain in-place (no duplicate sheets!)
    const env1 = makeXrayEnv({ readyState: 'loading' });
    const bootSheet = new FakeCSSStyleSheet();
    bootSheet.replaceSync('html,body{background-color:#181a1b!important;}');
    bootSheet.__dlOwned = true;
    bootSheet.__dlCurtain = true;
    env1.doc.adoptedStyleSheets = [bootSheet];
    env1.win.__dlBootCurtain = bootSheet;
    env1.win.__dlBootTimer = setTimeout(() => {}, 1100);

    const e1 = new DarkLiteEngine({ doc: env1.doc, win: env1.win, isTopFrame: true });
    e1.applyEarlyCurtain(DEFAULT_CONFIG);
    assert.equal(env1.win.__dlBootCurtain, null, 'Engine must claim window.__dlBootCurtain');
    assert.equal(env1.getBacking().length, 1, 'Claimed boot curtain must not duplicate sheets');
    assert.equal(env1.getBacking()[0], bootSheet, 'Engine must reuse exact claimed boot sheet');
    e1.disable('disabled', 'cleanup');
    assert.equal(env1.getBacking().length, 0);
    e1.destroy();

    // 2. Native-dark site (<html dark>): drops boot curtain cleanly with 0 leftover sheets
    const env2 = makeXrayEnv({ rootAttrs: { dark: '' }, readyState: 'loading' });
    const boot2 = new FakeCSSStyleSheet();
    boot2.__dlOwned = true;
    boot2.__dlCurtain = true;
    env2.doc.adoptedStyleSheets = [boot2];
    env2.win.__dlBootCurtain = boot2;

    const e2 = new DarkLiteEngine({ doc: env2.doc, win: env2.win, isTopFrame: true });
    e2.applyEarlyCurtain(DEFAULT_CONFIG);
    assert.equal(env2.getBacking().length, 0, 'Boot curtain must be dropped immediately on native-dark site');
    e2.destroy();
  });

  it('built early-curtain.js attaches cleanly through Xray Proxy and aborts on YouTube/GitHub native-dark', () => {
    const ecPath = path.join(ROOT, 'dist', 'firefox', 'early-curtain.js');
    assert.ok(fs.existsSync(ecPath), 'dist/firefox/early-curtain.js must exist');
    const code = fs.readFileSync(ecPath, 'utf8');

    // Light site -> attaches boot curtain via Xray-safe for loop
    const light = makeXrayEnv({ readyState: 'loading' });
    const ctxLight = vm.createContext({
      window: light.win,
      document: light.doc,
      location: light.win.location,
      CSSStyleSheet: FakeCSSStyleSheet,
      setTimeout,
      clearTimeout,
    });
    vm.runInContext(code, ctxLight);
    assert.equal(light.getBacking().length, 1, 'early-curtain.js must attach 1 curtain sheet on light site');
    assert.equal(light.win.__dlBootCurtain, light.getBacking()[0]);
    clearTimeout(light.win.__dlBootTimer);

    // YouTube <html dark> -> 0 sheets attached (maxTotal === 0)
    const yt = makeXrayEnv({ rootAttrs: { dark: '' }, readyState: 'loading' });
    vm.runInContext(code, vm.createContext({
      window: yt.win,
      document: yt.doc,
      location: yt.win.location,
      CSSStyleSheet: FakeCSSStyleSheet,
      setTimeout,
      clearTimeout,
    }));
    assert.equal(yt.getBacking().length, 0, 'early-curtain.js must NOT attach curtain on <html dark>');

    // GitHub <html data-color-mode="dark"> -> 0 sheets attached (maxTotal === 0)
    const gh = makeXrayEnv({ rootAttrs: { 'data-color-mode': 'dark' }, readyState: 'loading' });
    vm.runInContext(code, vm.createContext({
      window: gh.win,
      document: gh.doc,
      location: gh.win.location,
      CSSStyleSheet: FakeCSSStyleSheet,
      setTimeout,
      clearTimeout,
    }));
    assert.equal(gh.getBacking().length, 0, 'early-curtain.js must NOT attach curtain on GitHub dark');
  });

  it('tracks GM_addStyle <style> boot curtain without id, disables it in _withoutOwnSheets(), and rejects incomplete hv-empty sessionStorage cache', () => {
    // 1. GM_addStyle <style> element (no id) claimed, given id='__darklite_curtain__', disabled inside _withoutOwnSheets()!
    const env = makeXrayEnv({ readyState: 'loading' });
    let removedFromParent = false;
    const gmStyleEl = {
      nodeType: 1,
      id: '',
      disabled: false,
      textContent: 'html,body{background-color:#181a1b!important;}',
      sheet: { disabled: false },
      parentNode: { removeChild() { removedFromParent = true; } },
      remove() { removedFromParent = true; },
    };
    env.win.__dlBootCurtain = gmStyleEl;
    env.win.sessionStorage = (() => {
      const store = new Map();
      return {
        getItem: (k) => (store.has(k) ? store.get(k) : null),
        setItem: (k, v) => store.set(k, String(v)),
        removeItem: (k) => store.delete(k),
      };
    })();

    const eng = new DarkLiteEngine({ doc: env.doc, win: env.win, isTopFrame: true });
    eng.applyEarlyCurtain(DEFAULT_CONFIG);
    assert.equal(gmStyleEl.id, '__darklite_curtain__', 'Claimed GM_addStyle element must receive CURTAIN_ID');
    let sawDisabledInside = false;
    let sawSheetDisabledInside = false;
    eng._withoutOwnSheets(() => {
      sawDisabledInside = gmStyleEl.disabled === true;
      sawSheetDisabledInside = gmStyleEl.sheet.disabled === true;
    });
    assert.equal(sawDisabledInside, true, 'GM_addStyle curtain element must be disabled during _withoutOwnSheets()');
    assert.equal(sawSheetDisabledInside, true, 'GM_addStyle curtain .sheet must be disabled during _withoutOwnSheets()');
    assert.equal(gmStyleEl.disabled, false, 'GM_addStyle curtain must be re-enabled after _withoutOwnSheets()');
    eng.removeEarlyCurtain();
    assert.equal(removedFromParent, true, 'removeEarlyCurtain() must remove claimed GM_addStyle element');

    // 2. Empty token-only cache entry `{ css: "", v: "", hv: true }` MUST be rejected (return null)
    const themeHash = 'testhash';
    const url = 'https://cdn.example.com/tokens.css';
    env.win.sessionStorage.setItem('__dl_xc_v2__', JSON.stringify({
      [`${themeHash}|${url}`]: { css: '', v: '', hv: true, ts: Date.now() },
    }));
    const hit = eng._readSessionRemoteDelta(url, themeHash);
    assert.equal(hit, null, 'Empty token-only { css: "", v: "", hv: true } cache hit must be rejected so remoteVeilSheet engages');

    // Non-empty cached `rec.css` MUST NEVER be discarded even when `hv: true` and `v: ""`!
    const url2 = 'https://cdn.example.com/app.css';
    env.win.sessionStorage.setItem('__dl_xc_v2__', JSON.stringify({
      [`${themeHash}|${url2}`]: { css: 'body{background:#181a1b}', v: '', hv: true, ts: Date.now() },
    }));
    const nonEmptyHit = eng._readSessionRemoteDelta(url2, themeHash);
    assert.ok(nonEmptyHit && nonEmptyHit.css.includes('#181a1b'), 'Non-empty cached rec.css must NEVER be discarded');

    // Complete variable cache entry `{ css: "", v: ":root{--_dl-b-bg:#181a1b}", hv: true }` IS accepted!
    env.win.sessionStorage.setItem('__dl_xc_v2__', JSON.stringify({
      [`${themeHash}|${url}`]: { css: '', v: ':root{--_dl-b-bg:#181a1b}', hv: true, ts: Date.now() },
    }));
    const validHit = eng._readSessionRemoteDelta(url, themeHash);
    assert.ok(validHit && validHit.v.includes('--_dl-b-bg'), 'Complete variable cache hit should be accepted');

    eng.destroy();
  });

  it('prefers target-document doc.defaultView.CSSStyleSheet and falls back to <style> if adoptedStyleSheets throws NotAllowedError', () => {
    // 1. Target-realm CSSStyleSheet preference
    const env = makeXrayEnv({ readyState: 'loading' });
    let targetCtorUsed = 0;
    class TargetRealmCSSStyleSheet extends FakeCSSStyleSheet {
      constructor() { super(); targetCtorUsed++; }
    }
    env.doc.defaultView = { CSSStyleSheet: TargetRealmCSSStyleSheet };
    const eng = new DarkLiteEngine({ doc: env.doc, win: env.win, isTopFrame: true });
    eng.applyEarlyCurtain(DEFAULT_CONFIG);
    assert.ok(targetCtorUsed >= 1, 'Engine must prefer doc.defaultView.CSSStyleSheet over sandbox CSSStyleSheet');
    eng.disable('disabled', 'cleanup');
    eng.destroy();

    // 2. Runtime fallback to <style> when adoptedStyleSheets setter throws NotAllowedError
    const appended = [];
    const env2 = makeXrayEnv({ readyState: 'loading' });
    Object.defineProperty(env2.doc, 'adoptedStyleSheets', {
      get: () => [],
      set: () => {
        const err = new Error('Cross-realm CSSStyleSheet rejected');
        err.name = 'NotAllowedError';
        throw err;
      },
      configurable: true,
    });
    env2.doc.head.appendChild = (el) => { el.parentNode = env2.doc.head; appended.push(el); return el; };
    const eng2 = new DarkLiteEngine({ doc: env2.doc, win: env2.win, isTopFrame: true });
    eng2.applyEarlyCurtain(DEFAULT_CONFIG);
    assert.ok(appended.length >= 1 && appended[0].id === '__darklite_curtain__',
      'Engine must fall back cleanly to <style id="__darklite_curtain__"> when adoptedStyleSheets rejects assignment');
    eng2.destroy();
  });
});
