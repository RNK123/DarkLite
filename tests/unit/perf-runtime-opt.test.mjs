import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

import { isPageNativelyDark } from '../../src/core/dark-detect.js';
import { pickLang as pickLangI18n } from '../../src/extension/i18n.js';
import { sheetMethods } from '../../src/core/engine-sheets.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const PAGE_HOOK_SRC = fs.readFileSync(path.join(ROOT, 'src/extension/page-hook.js'), 'utf8');
const BUILD_SRC = fs.readFileSync(path.join(ROOT, 'scripts/build.mjs'), 'utf8');
const BG_SRC = fs.readFileSync(path.join(ROOT, 'src/extension/background.js'), 'utf8');

function createHookSandbox(initialSkip = false) {
  const attrs = new Map();
  if (initialSkip) attrs.set('data-dl-skip', 'native-dark');
  const listeners = new Map();
  const dispatched = [];
  const docEl = {
    nodeType: 1,
    hasAttribute: (k) => attrs.has(k),
    getAttribute: (k) => (attrs.has(k) ? attrs.get(k) : null),
    setAttribute: (k, v) => attrs.set(k, String(v)),
    removeAttribute: (k) => attrs.delete(k),
  };
  const doc = { documentElement: docEl, body: null };
  function FakeElement() {}
  const origAttachShadow = function origAS() { return { mode: 'open' }; };
  FakeElement.prototype.attachShadow = origAttachShadow;
  function FakeCSSStyleSheet() { this.cssRules = []; }
  const origInsertRule = function origIR(r) { this.cssRules.push(r); return 0; };
  FakeCSSStyleSheet.prototype.insertRule = origInsertRule;
  FakeCSSStyleSheet.prototype.deleteRule = function () {};
  FakeCSSStyleSheet.prototype.replaceSync = function () {};
  FakeCSSStyleSheet.prototype.replace = function () { return Promise.resolve(this); };
  function FakeDocument() {}
  function FakeShadowRoot() {}
  class FakeCustomEvent {
    constructor(type, init) {
      this.type = type;
      this.detail = init && init.detail;
      this.bubbles = !!(init && init.bubbles);
      this.composed = !!(init && init.composed);
    }
  }
  const win = {
    document: doc,
    addEventListener(type, fn, opts) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push({ fn, once: !!(opts && opts.once) });
    },
    dispatchEvent(ev) {
      dispatched.push({ type: ev.type, detail: ev.detail });
      const list = listeners.get(ev.type);
      if (!list) return true;
      const copy = list.slice();
      for (const entry of copy) {
        if (entry.once) {
          const idx = list.indexOf(entry);
          if (idx >= 0) list.splice(idx, 1);
        }
        entry.fn(ev);
      }
      return true;
    },
  };
  const sandbox = {
    window: win,
    document: doc,
    Element: FakeElement,
    CSSStyleSheet: FakeCSSStyleSheet,
    Document: FakeDocument,
    ShadowRoot: FakeShadowRoot,
    CustomEvent: FakeCustomEvent,
    queueMicrotask,
    setTimeout,
    clearTimeout,
  };
  return { sandbox, win, docEl, FakeElement, FakeCSSStyleSheet, origAttachShadow, origInsertRule, dispatched, FakeCustomEvent };
}

describe('page-hook.js cross-world data-dl-skip guard', () => {
  it('skips patching when data-dl-skip is set, and installs on dynamic re-enable', () => {
    const env = createHookSandbox(true);
    vm.runInNewContext(PAGE_HOOK_SRC, env.sandbox);
    assert.equal(env.win.__darkliteHooked, undefined);
    assert.equal(env.FakeElement.prototype.attachShadow, env.origAttachShadow);
    assert.equal(env.FakeCSSStyleSheet.prototype.insertRule, env.origInsertRule);

    env.docEl.removeAttribute('data-dl-skip');
    env.win.dispatchEvent(new env.FakeCustomEvent('__dl_hook_install__'));
    assert.equal(env.win.__darkliteHooked, true);
    assert.notEqual(env.FakeElement.prototype.attachShadow, env.origAttachShadow);
    assert.notEqual(env.FakeCSSStyleSheet.prototype.insertRule, env.origInsertRule);
  });

  it('installs immediately when not skipped and suppresses events if skipped later', async () => {
    const env = createHookSandbox(false);
    vm.runInNewContext(PAGE_HOOK_SRC, env.sandbox);
    assert.equal(env.win.__darkliteHooked, true);
    assert.notEqual(env.FakeCSSStyleSheet.prototype.insertRule, env.origInsertRule);

    env.docEl.setAttribute('data-dl-skip', 'native-dark');
    const sheet = new env.FakeCSSStyleSheet();
    sheet.insertRule('body { color: red; }', 0);
    await new Promise((r) => queueMicrotask(r));
    assert.equal(env.dispatched.filter((e) => e.type === '__dl_hook__').length, 0);
  });
});

describe('dark-detect.js fast-exit & light-on-dark safety', () => {
  function makeMockDom({ rootBg, bodyBg, mainBg = null, articleBg = null, rootTheme = '', colorScheme = '' }) {
    let layoutCalls = 0;
    const mkEl = (tag, bg, extraAttrs = {}) => ({
      nodeType: 1,
      tagName: tag,
      className: '',
      children: [],
      parentElement: null,
      _bg: bg,
      hasAttribute: (k) => k in extraAttrs,
      getAttribute: (k) => (k in extraAttrs ? extraAttrs[k] : null),
      getBoundingClientRect: () => { layoutCalls++; return { width: 1200, height: 900 }; },
      querySelector: () => null,
      querySelectorAll: () => [],
    });
    const root = mkEl('HTML', rootBg, rootTheme ? { 'data-theme': rootTheme } : {});
    const body = mkEl('BODY', bodyBg);
    const main = mainBg ? mkEl('MAIN', mainBg) : null;
    const article = articleBg ? mkEl('ARTICLE', articleBg) : null;
    if (main) main.parentElement = body;
    if (article) article.parentElement = body;
    const doc = {
      documentElement: root,
      body,
      querySelector(sel) {
        if (sel.includes('main') && main) return main;
        if (sel === 'article' && article) return article;
        return null;
      },
      querySelectorAll: () => [],
      elementFromPoint: () => { layoutCalls++; return body; },
    };
    const win = {
      innerWidth: 1280,
      innerHeight: 800,
      matchMedia: () => ({ matches: false }),
      getComputedStyle: (el) => ({
        backgroundColor: el._bg || 'rgba(0, 0, 0, 0)',
        backgroundImage: 'none',
        color: 'rgb(230, 230, 230)',
        colorScheme: el === root ? colorScheme : 'normal',
      }),
    };
    return { doc, win, getLayoutCalls: () => layoutCalls };
  }

  it('fast-exits unambiguous native-dark pages without layout calls', () => {
    const { doc, win, getLayoutCalls } = makeMockDom({
      rootBg: 'rgb(18, 18, 18)',
      bodyBg: 'rgb(18, 18, 18)',
      mainBg: 'rgb(24, 24, 24)',
      colorScheme: 'dark',
    });
    const res = isPageNativelyDark(doc, win);
    assert.equal(res.isDark, true);
    assert.equal(getLayoutCalls(), 0);
  });

  it('still rejects light <main> inside dark <body>', () => {
    const { doc, win } = makeMockDom({
      rootBg: 'rgb(18, 18, 18)',
      bodyBg: 'rgb(18, 18, 18)',
      mainBg: 'rgb(255, 255, 255)',
    });
    const res = isPageNativelyDark(doc, win);
    assert.equal(res.isDark, false);
    assert.equal(res.reason, 'light-main-in-dark-body');
  });

  it('does not blindly fast-exit dark body + data-theme=dark when <article> is light', () => {
    const { doc, win } = makeMockDom({
      rootBg: 'rgb(18, 18, 18)',
      bodyBg: 'rgb(18, 18, 18)',
      articleBg: 'rgb(255, 255, 255)',
      rootTheme: 'dark',
    });
    const res = isPageNativelyDark(doc, win);
    assert.equal(res.isDark, false);
  });
});

describe('pickLang parity (i18n.js vs storage.js)', () => {
  it('defaults non-fr locales to en identically in both modules', async () => {
    globalThis.chrome = globalThis.chrome || {};
    const { pickLang: pickLangStorage } = await import('../../src/extension/storage.js');
    const origNav = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
    try {
      for (const [loc, expected] of [['de-DE', 'en'], ['es-ES', 'en'], ['en-US', 'en'], ['fr-FR', 'fr']]) {
        Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { language: loc } });
        assert.equal(pickLangI18n('auto'), expected, `i18n ${loc}`);
        assert.equal(pickLangStorage('auto'), expected, `storage ${loc}`);
      }
    } finally {
      if (origNav) Object.defineProperty(globalThis, 'navigator', origNav);
    }
  });
});

describe('engine-sheets.js unchanged non-STYLE sheet skip', () => {
  it('skips _compileEntry when adopted/link sheet ruleCount is unchanged', () => {
    const src = { href: 'https://example.com/a.css', ownerNode: null, disabled: false, cssRules: [{}, {}] };
    let compileCalls = 0;
    const ctx = {
      ...sheetMethods,
      doc: { styleSheets: [src], adoptedStyleSheets: [], readyState: 'complete' },
      sheetEntries: new Map([[src, { id: 1, src, ruleCount: 2, css: '.a{}', crossOrigin: false, _rethemePlan: null }]]),
      dirtyCssomSheets: new Set(),
      dirtyStyleNodes: new Set(),
      orderedEntries: [],
      nextSheetId: 2,
      useAdopted: true,
      transformer: { theme: { smartIcons: false } },
      varGraph: { clearSheet() {} },
      _compileEntry() { compileCalls++; return false; },
      _syncBaseLayerName() {},
      _hasMajorSheetSynced: true,
      nativeDarkChecked: true,
    };
    const changed = ctx._syncAllDocumentSheets();
    assert.equal(changed, false);
    assert.equal(compileCalls, 0);
  });
});

describe('build.mjs & background.js runtime contracts', () => {
  it('early-curtain sets data-dl-skip attribute on skip()', () => {
    const curtainSrc = fs.readFileSync(path.join(ROOT, 'src/extension/early-curtain.js'), 'utf8');
    assert.match(curtainSrc, /setAttribute\('data-dl-skip'/);
  });

  it('background.js guards tab IDs, script sync inputs, and schedule flips', () => {
    const syncSrc = fs.readFileSync(path.join(ROOT, 'src/extension/bg-sync.js'), 'utf8');
    const csSrc = fs.readFileSync(path.join(ROOT, 'src/extension/bg-content-scripts.js'), 'utf8');
    const lifeSrc = fs.readFileSync(path.join(ROOT, 'src/extension/bg-lifecycle.js'), 'utf8');
    assert.match(syncSrc, /function isValidTabIdLocal\(/);
    assert.match(csSrc, /function scriptRulesInputChanged\(/);
    assert.match(lifeSrc, /lastScheduleActive/);
    assert.match(lifeSrc, /isScheduleActive\(/);
    assert.ok(BG_SRC.includes('registerLifecycleListeners'));
  });

  it('page-hook.js removes __dl_hook_install__ listener only after install runs', () => {
    const phSrc = fs.readFileSync(path.join(ROOT, 'src/extension/page-hook.js'), 'utf8');
    assert.doesNotMatch(phSrc, /addEventListener\('__dl_hook_install__'[^;]+\{ once: true \}/);
    assert.match(phSrc, /removeEventListener\('__dl_hook_install__', onInstall\)/);
  });

  it('dark-detect.js guards fast-exit with dark shell and light wrapper checks', () => {
    const ddSrc = fs.readFileSync(path.join(ROOT, 'src/core/dark-detect.js'), 'utf8');
    assert.match(ddSrc, /if \(hasUnambiguousDarkCanvas && shell && sLum < 0\.13\)/);
    assert.match(ddSrc, /body\.firstElementChild/);
    assert.match(ddSrc, /\.app/);
  });

  it('engine-sheets.js exposes markAllSheetsDirty and content.js calls it before late hook install', () => {
    const esSrc = fs.readFileSync(path.join(ROOT, 'src/core/engine-sheets.js'), 'utf8');
    const cSrc = fs.readFileSync(path.join(ROOT, 'src/extension/content.js'), 'utf8');
    assert.match(esSrc, /markAllSheetsDirty\(\)/);
    assert.match(cSrc, /engine\.markAllSheetsDirty\(\)/);
  });

  it('bg-telemetry.js flushes urgently immediately when no flush is in flight', () => {
    const btSrc = fs.readFileSync(path.join(ROOT, 'src/extension/bg-telemetry.js'), 'utf8');
    assert.match(btSrc, /if \(!inFlightFlush\)\s*\{\s*flushNow\(\);\s*return;\s*\}/);
  });

  it('engine-dom.js class fast-skip checks role=tab/option/radio on ancestors and children', () => {
    const edSrc = fs.readFileSync(path.join(ROOT, 'src/core/engine-dom.js'), 'utf8');
    assert.match(edSrc, /aRole === 'tab' \|\| aRole === 'option' \|\| aRole === 'radio'/);
    assert.match(edSrc, /cRole === 'tab' \|\| cRole === 'option' \|\| cRole === 'radio'/);
  });
});
