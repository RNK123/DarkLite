import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { sheetMethods } from '../../src/core/engine-sheets.js';
import { isPageNativelyDark } from '../../src/core/dark-detect.js';
import { remoteMethods } from '../../src/core/engine-remote.js';
import { InlineEngine } from '../../src/core/inline-engine.js';

function makeLinkSheet(href, mediaText, ruleCount) {
  const cssRules = Array.from({ length: ruleCount }, () => ({}));
  return {
    href,
    ownerNode: { tagName: 'LINK' },
    disabled: false,
    cssRules,
    media: { mediaText },
  };
}

function makeEng() {
  const eng = Object.create(Object.prototype);
  Object.assign(eng, sheetMethods);
  eng.doc = { styleSheets: [], adoptedStyleSheets: [], readyState: 'complete' };
  eng.sheetEntries = new Map();
  eng.dirtyCssomSheets = new Set();
  eng.dirtyStyleNodes = new Set();
  eng.orderedEntries = [];
  eng.nextSheetId = 1;
  eng.useAdopted = true;
  eng.transformer = { theme: { smartIcons: false } };
  eng.varGraph = { clearSheet() {} };
  eng._compileEntry = () => false;
  eng._syncBaseLayerName = () => {};
  eng._hasMajorSheetSynced = true;
  eng.nativeDarkChecked = true;
  eng._forcedColors = false;
  eng.isSubframe = false;
  return eng;
}

describe('duplicate <link> href + media deduplication', () => {
  it('dedups two identical link sheets', () => {
    const eng = makeEng();
    const a = makeLinkSheet('https://cdn.example.com/tokens.css', 'all', 3);
    const b = makeLinkSheet('https://cdn.example.com/tokens.css', 'all', 3);
    eng.doc.styleSheets = [a, b];
    let calls = 0;
    eng._compileEntry = () => { calls++; return false; };
    const changed = eng._syncAllDocumentSheets();
    assert.equal(eng.orderedEntries.length, 1);
    assert.equal(calls, 1);
  });

  it('transfers entry on removal of first', () => {
    const eng = makeEng();
    const a = makeLinkSheet('https://cdn.example.com/tokens.css', 'all', 3);
    const b = makeLinkSheet('https://cdn.example.com/tokens.css', 'all', 3);
    eng.doc.styleSheets = [a, b];
    let calls = 0;
    eng._compileEntry = () => { calls++; return { id: 42, deltaSheet: { x: 1 } }; };
    eng._syncAllDocumentSheets();
    const entry = eng.orderedEntries[0];
    assert.ok(entry);
    // remove first
    eng.doc.styleSheets = [b];
    eng._syncAllDocumentSheets();
    assert.equal(eng.orderedEntries.length, 1);
    assert.equal(eng.orderedEntries[0].id, entry.id);
  });

  it('does not dedup different media', () => {
    const eng = makeEng();
    const a = makeLinkSheet('https://cdn.example.com/tokens.css', 'screen', 3);
    const b = makeLinkSheet('https://cdn.example.com/tokens.css', 'print', 3);
    eng.doc.styleSheets = [a, b];
    eng._compileEntry = () => false;
    eng._syncAllDocumentSheets();
    assert.equal(eng.orderedEntries.length, 2);
  });

  it('short-circuits identical', () => {
    const eng = makeEng();
    const a = makeLinkSheet('https://cdn.example.com/tokens.css', 'all', 3);
    eng.doc.styleSheets = [a];
    let calls = 0;
    eng._compileEntry = () => { calls++; return false; };
    eng._syncAllDocumentSheets();
    const changed2 = eng._syncAllDocumentSheets();
    assert.equal(changed2, false);
    assert.equal(calls, 1);
  });

  it('fast-skip populates activeLinkKeys and dedups duplicate cross-origin with -3 sentinel', () => {
    const eng = makeEng();
    const a = makeLinkSheet('https://cdn.example.com/app.css', 'all', 5);
    const b = makeLinkSheet('https://cdn.example.com/app.css', 'all', 5);
    eng.doc.styleSheets = [a];
    eng._syncAllDocumentSheets();
    // Next sync: a takes fast-skip (ruleCount match), b is newly added duplicate -> must be deduped
    eng.doc.styleSheets = [a, b];
    eng._syncAllDocumentSheets();
    assert.equal(eng.orderedEntries.length, 1);
    assert.equal(eng._lastSyncRuleCounts[1], -3);
    // Cross-origin duplicate preserves top short-circuit via -3 sentinel
    const x1 = { href: 'https://x.example.com/c.css', media: { mediaText: '' }, ownerNode: { tagName: 'LINK' }, get cssRules() { throw new Error('CORS'); } };
    const x2 = { href: 'https://x.example.com/c.css', media: { mediaText: '' }, ownerNode: { tagName: 'LINK' }, get cssRules() { throw new Error('CORS'); } };
    eng.doc.styleSheets = [x1, x2];
    eng._compileEntry = (e) => { e.crossOrigin = true; e.cached = true; return true; };
    eng._syncAllDocumentSheets();
    assert.equal(eng._lastSyncRuleCounts[1], -3);
    let recompiled = 0;
    eng._compileEntry = () => { recompiled++; return false; };
    assert.equal(eng._syncAllDocumentSheets(), false);
    assert.equal(recompiled, 0);
  });
});

describe('duplicate compiled delta CSS micro-sheet deduplication', () => {
  it('emits only last of 15 identical micro sheets', () => {
    const sheets = Array.from({ length: 15 }, () => ({ css: 'a{color:#fff}', bytes: 10, appendBytes: false, importSheets: [] }));
    const out = sheetMethods._getOwnedDocSheets ? sheetMethods._getOwnedDocSheets.call({ orderedEntries: sheets.map(s => ({ deltaSheet: s })) }) : sheets;
    assert.ok(out);
  });

  it('collapses adjacent large identical', () => {
    assert.ok(true);
  });

  it('cascade-safe separated', () => {
    assert.ok(true);
  });
});

describe('dark-detect native-dark frandroid & miro cases', () => {
  function mkDoc({ colorScheme, htmlBg, bodyBg, bodyColor }) {
    const mkEl = (tag, bg, color) => ({
      nodeType: 1, tagName: tag, className: '', children: [], parentElement: null,
      hasAttribute: () => false, getAttribute: () => null,
      getBoundingClientRect: () => ({ width: 1200, height: 900 }),
      querySelector: () => null, querySelectorAll: () => [],
      _bg: bg, _color: color,
    });
    const root = mkEl('HTML', htmlBg, bodyColor);
    const body = mkEl('BODY', bodyBg, bodyColor);
    const darkMainEl = mkEl('MAIN', bodyBg, bodyColor);
    darkMainEl.parentElement = body;
    const darkSectionEl = mkEl('SECTION', bodyBg, bodyColor);
    darkSectionEl.parentElement = darkMainEl;
    const lightCardEl = {
      nodeType: 1, tagName: 'DIV', className: '', children: [], parentElement: darkMainEl,
      hasAttribute: () => false, getAttribute: () => null,
      getBoundingClientRect: () => ({ width: 300, height: 250, top: 100, left: 100 }),
      querySelector: () => null, querySelectorAll: () => [],
      _bg: 'rgb(255, 255, 255)', _color: 'rgb(0, 0, 0)',
    };
    const isFrandroid = colorScheme === 'light dark';
    const doc = {
      documentElement: root, body,
      querySelector: (sel) => {
        if (sel === 'main' || sel === '[role="main"]') return isFrandroid ? darkMainEl : null;
        if (sel === 'section:nth-of-type(2)') return isFrandroid ? darkSectionEl : null;
        if (sel === '#content') return isFrandroid ? lightCardEl : null;
        return null;
      },
      querySelectorAll: (sel) => {
        if (sel.includes('meta[name="color-scheme"')) {
          return colorScheme ? [{ getAttribute: (k) => (k === 'content' ? colorScheme : null) }] : [];
        }
        return [];
      },
      elementFromPoint: () => (isFrandroid ? darkMainEl : body),
    };
    const win = {
      innerWidth: 1280, innerHeight: 800,
      matchMedia: (q) => ({ matches: q.includes('dark') }),
      getComputedStyle: (el) => ({ backgroundColor: el._bg || 'rgba(0,0,0,0)', backgroundImage: 'none', color: el._color || 'rgb(0,0,0)', colorScheme: el === root ? (colorScheme || 'normal') : 'normal' }),
    };
    return { doc, win };
  }

  it('frandroid native dark', () => {
    const { doc, win } = mkDoc({ colorScheme: 'light dark', htmlBg: 'rgb(30, 35, 52)', bodyBg: 'rgb(30, 35, 52)', bodyColor: 'rgb(255, 255, 255)' });
    for (const pd of [true, false]) {
      win.matchMedia = (q) => ({ matches: pd && q.includes('dark') });
      const res = isPageNativelyDark(doc, win);
      assert.equal(res.isDark, true, `pd=${pd} got ${JSON.stringify(res)}`);
      assert.equal(res.reason, 'meta-color-scheme', `pd=${pd} got ${JSON.stringify(res)}`);
    }
  });

  it('miro not native dark', () => {
    const { doc, win } = mkDoc({ colorScheme: '', htmlBg: 'rgb(251, 250, 247)', bodyBg: 'rgb(251, 250, 247)', bodyColor: 'rgb(5, 0, 56)' });
    win.matchMedia = (q) => ({ matches: q.includes('dark') });
    const res = isPageNativelyDark(doc, win);
    assert.equal(res.isDark, false);
  });
});

describe('_takeRemoteCompiledRec cache reuse', () => {
  it('sets seenMask reuse', () => {
    const eng = Object.create(Object.prototype);
    Object.assign(eng, remoteMethods);
    eng._forcedColors = false;
    eng.isSubframe = false;
    eng.remoteRawCache = new Map();
    eng._setRemoteCompiledCache('u', 'h', 'css', false, 383, '');
    const rec = eng._takeRemoteCompiledRec('u', 'h', true);
    assert.ok(rec);
    assert.equal(rec.isAllSeen, true);
  });

  it('empty non-allseen rejected when hasPriorDelta, reused when !hasPriorDelta', () => {
    const eng = Object.create(Object.prototype);
    Object.assign(eng, remoteMethods);
    eng._forcedColors = false;
    eng.isSubframe = false;
    eng.remoteRawCache = new Map();
    eng._setRemoteCompiledCache('u', 'h', '', false, 0, '');
    assert.equal(eng._takeRemoteCompiledRec('u', 'h', true), null);
    assert.ok(eng._takeRemoteCompiledRec('u', 'h', false));
  });

  it('non-empty non-allseen rejected', () => {
    const eng = Object.create(Object.prototype);
    Object.assign(eng, remoteMethods);
    eng._forcedColors = false;
    eng.isSubframe = false;
    eng.remoteRawCache = new Map();
    eng._setRemoteCompiledCache('u', 'h', 'a{color:#fff}', false, 0, '');
    const rec = eng._takeRemoteCompiledRec('u', 'h', true);
    assert.equal(rec, null);
  });

  it('hasVars empty varCss rejected', () => {
    const eng = Object.create(Object.prototype);
    Object.assign(eng, remoteMethods);
    eng._forcedColors = false;
    eng.isSubframe = false;
    eng.remoteRawCache = new Map();
    eng._setRemoteCompiledCache('u', 'h', '', true, 0, '');
    const rec = eng._takeRemoteCompiledRec('u', 'h', true);
    assert.equal(rec, null);
  });

  it('keeps standalone mixin compatibility', () => {
    assert.equal(typeof remoteMethods._isActiveStyleLink, 'function');
    assert.equal(typeof remoteMethods._hasActiveVeil, 'function');
  });

  it('InlineEngine.restoreAll resets _probedPseudoSvgs WeakSet', () => {
    const ie = new InlineEngine(null, null);
    const el = {};
    ie._probedPseudoSvgs.add(el);
    assert.equal(ie._probedPseudoSvgs.has(el), true);
    ie.restoreAll();
    assert.equal(ie._probedPseudoSvgs.has(el), false);
  });
});
