import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { curtainMethods } from '../../src/core/engine-curtain.js';

const ROOT = new URL('../../', import.meta.url);

function runEarlyCurtain(hostname, ndVal) {
  const code = fs.readFileSync(new URL('dist/chromium/early-curtain.js', ROOT), 'utf8');
  const store = { __dl_nd_v2__: ndVal };
  const ss = { getItem: (k) => store[k] ?? null, setItem: (k, v) => { store[k] = String(v); } };
  class FakeSheet { replaceSync(css) { this.css = css; } }
  const doc = {
    readyState: 'loading',
    contentType: 'text/html',
    adoptedStyleSheets: [],
    documentElement: { nodeType: 1, hasAttribute: () => false, getAttribute: () => null, className: '', appendChild() {} },
    body: null,
    head: { appendChild() {} },
    querySelectorAll: () => [],
    getElementById: () => null,
    createElement: () => ({ style: {}, setAttribute() {} }),
  };
  const win = {
    matchMedia: () => ({ matches: true }),
    sessionStorage: ss,
    CSSStyleSheet: FakeSheet,
    Array,
    setTimeout: () => 1,
    clearTimeout: () => {},
  };
  doc.defaultView = win;
  const ctx = {
    window: win,
    document: doc,
    location: { hostname },
    sessionStorage: ss,
    CSSStyleSheet: FakeSheet,
    setTimeout: win.setTimeout,
    clearTimeout: win.clearTimeout,
  };
  vm.runInNewContext(code, ctx);
  return { doc, win };
}

test('early-curtain delayed native-dark keeps curtain', () => {
  const { doc, win } = runEarlyCurtain('payment.ggsel.com', '1:payment.ggsel.com|d|12345');
  assert.equal(doc.adoptedStyleSheets.length, 1);
  assert.equal(win.__dlBootState?.skip, undefined);
});

test('early-curtain early SSR native-dark skips', () => {
  const { doc, win } = runEarlyCurtain('github.com', '1:github.com|e|12345');
  assert.equal(doc.adoptedStyleSheets.length, 0);
  assert.equal(win.__dlBootState?.skip, true);
  assert.equal(win.__dlBootState?.reason, 'native-dark-cache');
});

test('curtainMethods host hint roundtrip', () => {
  const sess = {};
  const ctx = {
    ...curtainMethods,
    host: 'payment.ggsel.com',
    isSubframe: false,
    win: {
      matchMedia: () => ({ matches: true }),
      sessionStorage: { getItem: (k) => sess[k] ?? null, setItem: (k, v) => { sess[k] = String(v); } },
    },
  };
  for (const v of ['e', 'd', 'l']) {
    ctx._writeHostHint(v);
    assert.equal(ctx._readHostHint(), v);
  }
  ctx._writeHostHint('x');
  assert.equal(ctx._readHostHint(), 'l');
});

test('curtainMethods _tryResolveProbe native-dark', () => {
  function makeEngine(pending, hasBody) {
    const calls = { disable: [], writes: [] };
    const rootEl = {
      nodeType: 1,
      getAttribute: (n) => (n === 'data-theme' ? 'dark' : null),
      hasAttribute: () => false,
      className: '',
    };
    const eng = {
      ...curtainMethods,
      status: 'probing',
      curtainSheet: {},
      probeTimer: 0,
      _withoutOwnSheets: (fn) => fn(),
      _hasPendingHeadStylesheets: () => pending,
      disable: (...a) => calls.disable.push(a),
      _writeHostHint: (v) => calls.writes.push(v),
      doc: {
        documentElement: rootEl,
        body: hasBody ? { nodeType: 1, getAttribute: () => null, hasAttribute: () => false, className: '' } : null,
        querySelectorAll: () => [],
        getElementById: () => null,
      },
      win: { matchMedia: () => ({ matches: true }) },
    };
    return { eng, calls };
  }

  // Holds curtain while external head stylesheets are still loading
  {
    const { eng, calls } = makeEngine(true, true);
    eng._tryResolveProbe(false);
    assert.equal(calls.disable.length, 0);
    assert.equal(calls.writes.length, 0);
  }
  // Body already exists -> delayed native-dark ('d')
  {
    const { eng, calls } = makeEngine(false, true);
    eng._tryResolveProbe(false);
    assert.deepEqual(calls.disable[0], ['paused-native-dark', 'early-dark-attr', true]);
    assert.equal(calls.writes[0], 'd');
  }
  // Before body exists & no pending head CSS -> early SSR native-dark ('e')
  {
    const { eng, calls } = makeEngine(false, false);
    eng._tryResolveProbe(false);
    assert.deepEqual(calls.disable[0], ['paused-native-dark', 'early-dark-attr', true]);
    assert.equal(calls.writes[0], 'e');
  }
});

test('background script ids', () => {
  const code = fs.readFileSync(new URL('src/extension/bg-content-scripts.js', ROOT), 'utf8');
  const mEarly = code.match(/SCRIPT_ID_EARLY\s*=\s*['"]([^'"]+)['"]/);
  const mContent = code.match(/SCRIPT_ID_CONTENT\s*=\s*['"]([^'"]+)['"]/);
  assert.ok(mEarly && mContent);
  const earlyId = mEarly[1], contentId = mContent[1];
  assert.ok(earlyId < contentId);
  assert.match(code, /LEGACY_SCRIPT_ID_CONTENT\s*=\s*['"]dl-content['"]/);
});
