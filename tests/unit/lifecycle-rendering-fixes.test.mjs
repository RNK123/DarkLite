import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

import { updateStyleSheet, CURTAIN_ID } from '../../src/core/engine-sheet-utils.js';
import { curtainMethods } from '../../src/core/engine-curtain.js';
import { domMethods } from '../../src/core/engine-dom.js';
import { shadowMethods } from '../../src/core/engine-shadow.js';
import { sheetMethods } from '../../src/core/engine-sheets.js';
import { remoteMethods } from '../../src/core/engine-remote.js';
import { isPageNativelyDark } from '../../src/core/dark-detect.js';
import { DarkLiteEngine } from '../../src/core/engine.js';

const ROOT = new URL('../../', import.meta.url);

describe('engine-sheet-utils.js — updateStyleSheet resilience & fallback mirroring', () => {
  test('swallows replaceSync errors and mirrors CSS into __dlFallbackEl', () => {
    const fb = { textContent: 'old' };
    const sheet = {
      __dlFallbackEl: fb,
      replaceSync() { throw new Error('NotAllowedError'); },
    };
    assert.doesNotThrow(() => updateStyleSheet(sheet, 'body{color:#fff}'));
    assert.equal(fb.textContent, 'body{color:#fff}');

    const styleEl = { textContent: '' };
    updateStyleSheet(styleEl, 'a{color:red}');
    assert.equal(styleEl.textContent, 'a{color:red}');
  });
});

describe('engine-curtain.js — TTL, win.performance, bgcolor, and pre-existing curtain', () => {
  test('_readHostHint enforces 7-day TTL and accepts fresh entries', () => {
    const store = {};
    const ctx = Object.assign({
      isSubframe: false,
      host: 'example.com',
      win: {
        matchMedia: () => ({ matches: false }),
        sessionStorage: { getItem: (k) => store[k] ?? null },
      },
    }, curtainMethods);

    const staleTs = Date.now() - (8 * 24 * 60 * 60 * 1000);
    store.__dl_nd_v2__ = `0:example.com|e|${staleTs}`;
    assert.equal(ctx._readHostHint(), null);

    const freshTs = Date.now() - 60_000;
    store.__dl_nd_v2__ = `0:example.com|e|${freshTs}`;
    assert.equal(ctx._readHostHint(), 'e');
  });

  test('_hasPendingHeadStylesheets uses win.performance and ignores responseEnd > 0 alone', () => {
    const okLink = {
      disabled: false,
      sheet: null,
      href: 'https://cdn.example.com/ok.css',
      getAttribute: () => null,
    };
    const errLink = {
      disabled: false,
      sheet: null,
      href: 'https://cdn.example.com/404.css',
      getAttribute: () => null,
    };
    const watched = [];
    const ctx = Object.assign({
      doc: { querySelectorAll: () => [okLink, errLink] },
      win: {
        performance: {
          getEntriesByName(href) {
            if (href === okLink.href) return [{ responseEnd: 120, responseStatus: 200 }];
            if (href === errLink.href) return [{ responseEnd: 140, responseStatus: 404 }];
            return [];
          },
        },
      },
      failedLinks: new WeakSet(),
      _isActiveStyleLink: () => true,
      _watchStylesheetLink: (l) => watched.push(l),
    }, curtainMethods);

    assert.equal(ctx._hasPendingHeadStylesheets(), true);
    assert.equal(ctx.failedLinks.has(okLink), false);
    assert.equal(ctx.failedLinks.has(errLink), false); // stopped after okLink returned true
    assert.deepEqual(watched, [okLink]);

    ctx.doc.querySelectorAll = () => [errLink];
    assert.equal(ctx._hasPendingHeadStylesheets(), false);
    assert.equal(ctx.failedLinks.has(errLink), true);
  });

  test('_tryResolveProbe recognizes body bgcolor as hasAnyStyles', () => {
    let activated = false;
    const body = {
      nodeType: 1,
      tagName: 'BODY',
      childElementCount: 1,
      getAttribute: (a) => (a === 'bgcolor' ? '#ffffff' : null),
      hasAttribute: (a) => a === 'bgcolor',
    };
    const root = {
      nodeType: 1,
      tagName: 'HTML',
      getAttribute: () => null,
      hasAttribute: () => false,
    };
    const ctx = Object.assign({}, curtainMethods, {
      status: 'probing',
      doc: {
        body,
        documentElement: root,
        styleSheets: [],
        getElementById: () => null,
        querySelector: () => null,
        querySelectorAll: () => [],
      },
      win: {
        matchMedia: () => ({ matches: false }),
        getComputedStyle: () => ({ backgroundColor: 'rgb(255, 255, 255)', backgroundImage: 'none', color: 'rgb(0, 0, 0)' }),
      },
      _withoutOwnSheets: (fn) => fn(),
      _hasPendingHeadStylesheets: () => false,
      _activate: () => { activated = true; },
      applyConfig: () => { activated = true; },
      _writeHostHint: () => {},
      removeEarlyCurtain: () => {},
      config: {},
      host: 'example.com',
    });

    ctx._tryResolveProbe(false);
    assert.equal(activated, true);
  });

  test('applyEarlyCurtain claims and arms timer on pre-existing CURTAIN_ID element', () => {
    const pre = { id: CURTAIN_ID, nodeType: 1, textContent: '', remove() {} };
    let armed = false;
    const ctx = Object.assign({}, curtainMethods, {
      host: 'example.com',
      win: {
        matchMedia: () => ({ matches: false }),
        __dlBootCurtain: null,
        __dlBootState: null,
      },
      doc: {
        getElementById: (id) => (id === CURTAIN_ID ? pre : null),
        documentElement: { nodeType: 1, hasAttribute: () => false, getAttribute: () => null, className: '' },
        body: null,
        head: null,
        querySelector: () => null,
        querySelectorAll: () => [],
      },
      useAdopted: false,
      _armCurtainTimer() { armed = true; },
      _probeEarlyDarkHint: () => ({ isDark: false }),
    });

    ctx.applyEarlyCurtain({ enabled: true, autoDetectDark: false });
    assert.equal(ctx.curtainEl, pre);
    assert.equal(armed, true);
  });
});

describe('engine-dom.js — reused iframe document.open()/write() detection', () => {
  test('_isIframeDocWiped detects replaced documentElement and wiped adoptedStyleSheets', () => {
    const oldEl = {};
    const newEl = {};
    const child = {
      active: true,
      mode: 'dynamic',
      useAdopted: true,
      _lastDocEl: oldEl,
      baseSheet: { replaceSync() {} },
    };
    assert.equal(domMethods._isIframeDocWiped(child, { documentElement: newEl, adoptedStyleSheets: [child.baseSheet] }), true);
    assert.equal(domMethods._isIframeDocWiped(child, { documentElement: oldEl, adoptedStyleSheets: [] }), true);
    assert.equal(domMethods._isIframeDocWiped(child, { documentElement: oldEl, adoptedStyleSheets: [child.baseSheet] }), false);
  });
});

describe('engine-shadow.js — empty <style> CSSOM cache & __dlVer key', () => {
  test('_prepareShadowSource hashes cssRules instead of caching empty rawText and keys on __dlVer', () => {
    const ctx = Object.assign({
      _lastShadowRaw: '',
      _lastShadowHash: 'empty-poison',
      _shadowSheetKeyCache: new WeakMap(),
    }, shadowMethods);

    const styleSheetA = {
      ownerNode: { tagName: 'STYLE', textContent: '' },
      cssRules: [{ cssText: '.a{color:red}' }],
      __dlVer: 1,
    };
    const styleSheetB = {
      ownerNode: { tagName: 'STYLE', textContent: '' },
      cssRules: [{ cssText: '.b{color:blue}' }],
      __dlVer: 1,
    };
    const pA = ctx._prepareShadowSource(styleSheetA, null, null, false);
    const pB = ctx._prepareShadowSource(styleSheetB, null, null, false);
    assert.notEqual(pA.rawKey, pB.rawKey);
    assert.equal(pA.rawText, null);

    const adopted = {
      ownerNode: null,
      cssRules: [{ cssText: '.c{color:green}' }],
      __dlVer: 1,
    };
    const k1 = ctx._prepareShadowSource(adopted, null, null, false).rawKey;
    adopted.__dlVer = 2;
    adopted.cssRules = [{ cssText: '.c{color:yellow}' }];
    const k2 = ctx._prepareShadowSource(adopted, null, null, false).rawKey;
    assert.notEqual(k1, k2);
  });
});

describe('dark-detect.js — multi-child SPA shell & fixed modal overlay immunity', () => {
  test('detects dark main inside multi-child transparent #root over white body', () => {
    const header = {
      nodeType: 1,
      tagName: 'HEADER',
      childElementCount: 0,
      firstElementChild: null,
      nextElementSibling: null,
      getBoundingClientRect: () => ({ width: 1200, height: 60 }),
    };
    const main = {
      nodeType: 1,
      tagName: 'MAIN',
      childElementCount: 0,
      firstElementChild: null,
      nextElementSibling: null,
      getBoundingClientRect: () => ({ width: 1200, height: 800 }),
    };
    header.nextElementSibling = main;
    const rootDiv = {
      nodeType: 1,
      tagName: 'DIV',
      id: 'root',
      childElementCount: 2,
      firstElementChild: header,
      getBoundingClientRect: () => ({ width: 1200, height: 860 }),
    };
    const body = {
      nodeType: 1,
      tagName: 'BODY',
      childElementCount: 1,
      firstElementChild: rootDiv,
      getAttribute: () => null,
      hasAttribute: () => false,
    };
    const html = {
      nodeType: 1,
      tagName: 'HTML',
      getAttribute: () => null,
      hasAttribute: () => false,
      className: '',
    };
    rootDiv.parentElement = body;
    header.parentElement = rootDiv;
    main.parentElement = rootDiv;

    const styles = new Map([
      [html, { backgroundColor: 'rgba(0, 0, 0, 0)', backgroundImage: 'none', colorScheme: 'light' }],
      [body, { backgroundColor: 'rgb(255, 255, 255)', backgroundImage: 'none', colorScheme: 'light' }],
      [rootDiv, { backgroundColor: 'rgba(0, 0, 0, 0)', backgroundImage: 'none', color: 'rgb(240, 240, 240)' }],
      [header, { backgroundColor: 'rgb(255, 255, 255)', backgroundImage: 'none', color: 'rgb(0, 0, 0)' }],
      [main, { backgroundColor: 'rgb(18, 18, 22)', backgroundImage: 'none', color: 'rgb(240, 240, 240)' }],
    ]);
    const doc = {
      documentElement: html,
      body,
      querySelector: (sel) => (sel.includes('#root') ? rootDiv : null),
      querySelectorAll: () => [],
    };
    const win = {
      innerWidth: 1200,
      innerHeight: 860,
      matchMedia: () => ({ matches: false }),
      getComputedStyle: (el) => styles.get(el) || { backgroundColor: 'rgba(0, 0, 0, 0)', backgroundImage: 'none', color: 'rgb(240, 240, 240)' },
    };

    const res = isPageNativelyDark(doc, win);
    assert.equal(res.isDark, true);
  });

  test('ignores position:fixed dark modal overlay during elementFromPoint viewport sampling', () => {
    const html = { nodeType: 1, tagName: 'HTML', getAttribute: () => null, hasAttribute: () => false, className: '' };
    const body = { nodeType: 1, tagName: 'BODY', childElementCount: 1, getAttribute: () => null, hasAttribute: () => false };
    const modal = {
      nodeType: 1,
      tagName: 'DIV',
      parentElement: body,
      getAttribute: (a) => (a === 'role' ? 'dialog' : null),
      getBoundingClientRect: () => ({ width: 1200, height: 800 }),
    };
    const styles = new Map([
      [html, { backgroundColor: 'rgba(0, 0, 0, 0)', backgroundImage: 'none', colorScheme: 'light' }],
      [body, { backgroundColor: 'rgba(0, 0, 0, 0)', backgroundImage: 'none', colorScheme: 'light' }],
      [modal, { backgroundColor: 'rgb(10, 10, 10)', backgroundImage: 'none', position: 'fixed', color: 'rgb(255, 255, 255)' }],
    ]);
    const doc = {
      documentElement: html,
      body,
      querySelector: () => null,
      querySelectorAll: () => [],
      elementFromPoint: () => modal,
    };
    const win = {
      innerWidth: 1200,
      innerHeight: 800,
      matchMedia: () => ({ matches: false }),
      getComputedStyle: (el) => styles.get(el) || { backgroundColor: 'rgba(0, 0, 0, 0)', backgroundImage: 'none' },
    };

    const res = isPageNativelyDark(doc, win);
    assert.equal(res.isDark, false);
  });
});

describe('engine-sheets.js — fallback node pruning', () => {
  test('_syncAllDocumentSheets removes __dlFallbackEl of pruned entries', () => {
    let removed = false;
    const fb = {
      parentNode: { removeChild(node) { if (node === fb) removed = true; } },
    };
    const ctx = Object.assign({}, sheetMethods, {
      sheetEntries: new Map([
        [{}, { id: 1, sheet: { __dlFallbackEl: fb }, isRuntimeStyle: false, crossOrigin: false }],
      ]),
      orderedEntries: [],
      varGraph: { clearSheet() {}, rebuild() {}, emitCss() { return ''; } },
      transformer: { theme: { smartIcons: false } },
      isSubframe: false,
      _forcedColors: false,
      _hasMajorSheetSynced: true,
      doc: { readyState: 'complete' },
      _collectSourceSheets: () => [],
      _flushVarSheet() {},
      _attachDocumentSheets() {},
      _getOwnedDocSheets: () => [],
      _syncBaseLayerName() {},
      metrics: {},
    });

    ctx._syncAllDocumentSheets();
    assert.equal(removed, true);
    assert.equal(ctx.sheetEntries.size, 0);
  });
});

describe('engine-remote.js — async print CSS & quota eviction', () => {
  test('_isActiveStyleLink treats media="print" with onload as active', () => {
    const ctx = Object.assign({ failedLinks: new WeakSet(), win: {} }, remoteMethods);
    const plainPrint = {
      disabled: false,
      getAttribute: (a) => (a === 'media' ? 'print' : null),
      hasAttribute: () => false,
    };
    const asyncPrint = {
      disabled: false,
      getAttribute: (a) => (a === 'media' ? 'print' : null),
      hasAttribute: (a) => a === 'onload',
    };
    assert.equal(ctx._isActiveStyleLink(plainPrint), false);
    assert.equal(ctx._isActiveStyleLink(asyncPrint), true);
  });

  test('_flushSessionDeltaStore evicts through last key and retains _sessionDeltaStore', () => {
    const store = { k1: { css: 'a' }, k2: { css: 'b' } };
    const calls = [];
    const ctx = Object.assign({
      _sessionFlushQueued: true,
      _sessionDeltaStore: store,
      win: {
        sessionStorage: {
          setItem(_k, v) {
            calls.push(v);
            if (v !== '{}') throw new Error('QuotaExceededError');
          },
        },
      },
    }, remoteMethods);

    ctx._flushSessionDeltaStore();
    assert.equal(calls.at(-1), '{}');
    assert.equal(ctx._sessionDeltaStore, store);
  });
});

describe('engine.js — BFCache guard & prerendering suppression', () => {
  test('_onPageShow ignores persisted restore after disable/destroy, _emitState skips prerendering', () => {
    const fakeDoc = { readyState: 'complete', prerendering: true, documentElement: null, head: null, body: null };
    const fakeWin = {
      location: { hostname: 'example.com' },
      self: null,
      top: null,
      matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
      addEventListener() {},
      removeEventListener() {},
    };
    fakeWin.self = fakeWin;
    fakeWin.top = fakeWin;

    let emitted = 0;
    const eng = new DarkLiteEngine({ doc: fakeDoc, win: fakeWin, onStateChange: () => { emitted++; } });
    eng._emitState();
    assert.equal(emitted, 0);

    fakeDoc.prerendering = false;
    eng._emitState();
    assert.equal(emitted, 1);

    let applied = 0;
    eng.applyConfig = () => { applied++; };
    eng.status = 'disabled';
    eng._onPageShow({ persisted: true });
    assert.equal(applied, 0);

    eng.status = 'active';
    eng._destroyed = true;
    eng._onPageShow({ persisted: true });
    assert.equal(applied, 0);
  });
});

describe('page-hook.js — replace() __dlVer & adoptedStyleSheets ObservableArray mutators', () => {
  test('replace() increments __dlVer and adoptedStyleSheets.push() dispatches event', async () => {
    const hookCode = fs.readFileSync(new URL('src/extension/page-hook.js', ROOT), 'utf8');
    const dispatched = [];
    const adoptedArr = [];

    class FakeSheet {
      constructor() { this.cssRules = []; this.__dlVer = 0; }
      insertRule() { return 0; }
      deleteRule() {}
      replaceSync() {}
      replace() { return Promise.resolve(this); }
    }
    function FakeDocument() {}
    Object.defineProperty(FakeDocument.prototype, 'adoptedStyleSheets', {
      configurable: true,
      enumerable: true,
      get() { return adoptedArr; },
      set() {},
    });
    function FakeElement() {}
    FakeElement.prototype.attachShadow = () => ({});
    function FakeCustomEvent(type, init) { this.type = type; this.detail = init?.detail; }

    const doc = new FakeDocument();
    const sandbox = {
      Document: FakeDocument,
      Element: FakeElement,
      CSSStyleSheet: FakeSheet,
      CustomEvent: FakeCustomEvent,
      queueMicrotask,
      setTimeout,
      window: {
        dispatchEvent: (e) => dispatched.push(e.detail),
      },
    };
    vm.runInNewContext(hookCode, sandbox);

    const s = new FakeSheet();
    await s.replace('body{color:#fff}');
    assert.equal(s.__dlVer, 1);

    doc.adoptedStyleSheets.push(s);
    await new Promise((r) => queueMicrotask(r));
    assert.ok(dispatched.includes('adopted'));
  });
});

describe('content.js — static safety checks', () => {
  test('clearBootCurtain uses sameSheet + uw.Array, loadConfig has .catch, writes are serialized', () => {
    const src = fs.readFileSync(new URL('src/extension/content.js', ROOT), 'utf8');
    assert.match(src, /sameSheet\(cur\[i\],\s*b\)/);
    assert.match(src, /new uw\.Array\(\)/);
    assert.match(src, /loadConfig\(\)\.then\([\s\S]*?\}\)\.catch\(\(\)\s*=>\s*\{\s*clearBootCurtain\(\);/);
    assert.match(src, /function queueStorageWrite\(fn\)/);
  });
});
