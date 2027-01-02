import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '../..');

function readSrc(rel) {
  return fs.readFileSync(path.join(ROOT, rel), 'utf8');
}

function deferred() {
  let resolve, reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

let currentSetHandler = null;
const sharedStore = {};
const sharedChrome = {
  runtime: {
    lastError: null,
    getManifest: () => ({ version: '1.3.0' }),
  },
  storage: {
    local: {
      get(keys, cb) {
        const out = {};
        const list = Array.isArray(keys) ? keys : [keys];
        for (const k of list) if (k in sharedStore) out[k] = structuredClone(sharedStore[k]);
        if (typeof cb === 'function') cb(out);
        return Promise.resolve(out);
      },
      set(obj, cb) {
        return currentSetHandler(obj, cb, sharedStore, sharedChrome);
      },
    },
  },
};

function clearStore(st) {
  for (const k of Object.keys(st)) delete st[k];
}

function urgentSample(host = 'err.example') {
  return {
    ts: Date.now(),
    host,
    status: 'error',
    reason: 'test-error',
    errors: [{ phase: 'start', msg: 'boom' }],
  };
}

describe('bg-telemetry.js — inFlightFlush & retry on failure', () => {
  it('flushTelemetryNow() awaits an in-flight storage.local.set', async () => {
    const gate = deferred();
    let setCalls = 0;
    globalThis.chrome = sharedChrome;
    currentSetHandler = (obj, cb, store) => {
      setCalls++;
      return gate.promise.then(() => {
        for (const [k, v] of Object.entries(obj)) store[k] = structuredClone(v);
        if (typeof cb === 'function') cb();
      });
    };
    clearStore(sharedStore);
    const mod = await import('../../src/extension/bg-telemetry.js');

    await mod.ingestTelemetryEvent(urgentSample('slow.example'));
    assert.equal(setCalls, 1, 'urgent sample should start flush immediately');

    let flushDone = false;
    const waiting = mod.flushTelemetryNow().then(() => { flushDone = true; });
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(flushDone, false, 'flushTelemetryNow must wait for in-flight write');

    gate.resolve();
    await waiting;
    assert.equal(flushDone, true);
  });

  it('restores dirty=true on storage.local.set failure and retries on next flush', async () => {
    const mod = await import('../../src/extension/bg-telemetry.js');
    currentSetHandler = (obj, cb) => {
      if (typeof cb === 'function') cb();
      return Promise.resolve();
    };
    await mod.clearTelemetry();
    clearStore(sharedStore);

    let failNext = true;
    let setCalls = 0;
    currentSetHandler = (obj, cb, st, m) => {
      setCalls++;
      if (failNext) {
        failNext = false;
        m.runtime.lastError = { message: 'QUOTA_BYTES exceeded' };
        if (typeof cb === 'function') cb();
        m.runtime.lastError = null;
        return Promise.resolve();
      }
      m.runtime.lastError = null;
      for (const [k, v] of Object.entries(obj)) st[k] = structuredClone(v);
      if (typeof cb === 'function') cb();
      return Promise.resolve();
    };

    await mod.ingestTelemetryEvent(urgentSample('retry.example'));
    assert.equal(setCalls, 1);
    assert.equal(Object.keys(sharedStore).length, 0, 'failed write must not populate store');

    await mod.flushTelemetryNow();
    assert.equal(setCalls, 2, 'flushTelemetryNow must retry failed batch');
    assert.ok(Object.keys(sharedStore).length > 0, 'retry write must persist telemetry');
  });

  it('getTelemetryReport() awaits an in-flight flush before returning', async () => {
    const mod = await import('../../src/extension/bg-telemetry.js');
    currentSetHandler = (obj, cb) => {
      if (typeof cb === 'function') cb();
      return Promise.resolve();
    };
    await mod.clearTelemetry();
    clearStore(sharedStore);

    const gate = deferred();
    currentSetHandler = (obj, cb, store) => {
      return gate.promise.then(() => {
        for (const [k, v] of Object.entries(obj)) store[k] = structuredClone(v);
        if (typeof cb === 'function') cb();
      });
    };

    await mod.ingestTelemetryEvent(urgentSample('report.example'));
    let reportDone = false;
    const reportPromise = mod.getTelemetryReport().then((r) => {
      reportDone = true;
      return r;
    });
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(reportDone, false, 'getTelemetryReport must wait for in-flight flush');

    gate.resolve();
    const report = await reportPromise;
    assert.equal(reportDone, true);
    assert.equal(report.summary.visits, 1);
  });
});

describe('background.js / bg-cache.js — cache clear, parallel L2 reads, replyAsync', () => {
  const src = readSrc('src/extension/bg-message-router.js');
  const cacheSrc = readSrc('src/extension/bg-cache.js');

  it('persistClear() resets split bucket promises before caches.delete and in finally, including legacy cache', () => {
    const m = cacheSrc.match(/async function persistClear\(\)\s*\{[\s\S]*?\n\}/);
    assert.ok(m, 'persistClear must exist');
    const body = m[0];
    assert.match(body, /persistCachePromises\.css\s*=\s*persistCachePromises\.img\s*=\s*null;/);
    assert.match(body, /PERSIST_CSS_CACHE_NAME,\s*PERSIST_IMG_CACHE_NAME,\s*PERSIST_LEGACY_CACHE_NAME/);
    assert.match(body, /caches\.delete\(n\)/);
    assert.match(body, /finally\s*\{\s*persistCachePromises\.css\s*=\s*persistCachePromises\.img\s*=\s*null;\s*\}/);
  });

  it('resolveCssRequest() checks compiledL2 before reading rawL2', () => {
    const m = cacheSrc.match(/async function resolveCssRequest\([^)]*\)\s*\{[\s\S]*?\n\}/);
    assert.ok(m, 'resolveCssRequest must exist');
    const body = m[0];
    const compiledIdx = body.indexOf("await persistGet('compiled', key)");
    const rawIdx = body.indexOf("persistGet('raw', url)");
    assert.ok(compiledIdx !== -1, 'must check compiledL2');
    assert.ok(rawIdx === -1 || compiledIdx < rawIdx, 'must check compiledL2 before rawL2');
  });

  it('wraps async runtime.onMessage handlers with replyAsync', () => {
    assert.match(src, /function replyAsync\(promise,\s*sendResponse,\s*fallback\)/);
    assert.match(src, /\(\)\s*=>\s*sendResponse\(fallback\)/);
    const wrappedTypes = [
      'FETCH_CSS',
      'PROBE_IMAGE',
      'INJECT_TAB',
      'RUN_VISUAL_AUDIT',
      'SAVE_BUG_CAPTURE',
      'GET_BUG_INBOX',
      'DELETE_BUG_CAPTURE',
      'CLEAR_BUG_INBOX',
      'GET_CACHE_STATS',
      'CLEAR_CACHE',
      'TELEMETRY_EVENT',
      'TELEMETRY_UPDATE',
      'GET_TELEMETRY',
      'CLEAR_TELEMETRY',
      'GET_UPDATE_STATE',
      'CHECK_UPDATES',
      'DISMISS_UPDATE',
    ];
    for (const type of wrappedTypes) {
      const re = new RegExp(`msg\\.type === '${type}'[\\s\\S]{0,260}replyAsync\\(`);
      assert.match(src, re, `${type} must use replyAsync`);
    }
  });
});

describe('content.js — ND hint merge & TOGGLE_CONTEXT_ELEMENT rejection handling', () => {
  const src = readSrc('src/extension/content.js');

  it('setHostDarkHint batches updates and flushPendingNdHints reads fresh ND_STORE_KEY, merges, persists with storageSetObj, and catches rejections', () => {
    const mSet = src.match(/function setHostDarkHint\([^)]*\)\s*\{[\s\S]*?\n\}/);
    assert.ok(mSet, 'setHostDarkHint must exist');
    assert.match(mSet[0], /pendingNdUpdates\.set\(key,\s*\[val,\s*now\]\)/);
    assert.match(mSet[0], /Promise\.resolve\(\)\.then\(flushPendingNdHints\)/);

    const mFlush = src.match(/function flushPendingNdHints\([^)]*\)\s*\{[\s\S]*?\n\}/);
    assert.ok(mFlush, 'flushPendingNdHints must exist');
    const body = mFlush[0];
    assert.match(body, /storageGetKeys\(ND_STORE_KEY\)/);
    assert.match(body, /storageSetObj\(\{\s*\[ND_STORE_KEY\]:\s*fresh\s*\}\)/);
    assert.match(body, /\.catch\(\(\)\s*=>\s*\{\s*\}\)/);
  });

  it('TOGGLE_CONTEXT_ELEMENT catches rejections and replies { ok: false }', () => {
    const m = src.match(/if \(msg\.type === 'TOGGLE_CONTEXT_ELEMENT'\)\s*\{[\s\S]*?return true;\s*\}/);
    assert.ok(m, 'TOGGLE_CONTEXT_ELEMENT handler must exist');
    assert.match(m[0], /sendResponse\(\{\s*ok\s*\}\)/);
    assert.match(m[0], /sendResponse\(\{\s*ok:\s*false\s*\}\)/);
  });
});

describe('popup.js — dirtyConfig flush & non-blocking listener wiring', () => {
  const src = readSrc('src/extension/popup.js');

  it('tracks dirtyConfig and flushes on pagehide and visibilitychange(hidden)', () => {
    assert.match(src, /let dirtyConfig = false;/);
    assert.match(src, /function flushPendingSave\(\)/);
    assert.match(src, /addEventListener\('pagehide',\s*flushPendingSave\)/);
    assert.match(src, /visibilitychange[\s\S]{0,90}document\.visibilityState === 'hidden'[\s\S]{0,40}flushPendingSave\(\)/);
  });

  it('starts refreshTabState() before wiring listeners and awaits tabStatePromise after', () => {
    const startIdx = src.indexOf('const tabStatePromise = refreshTabState();');
    const listenerIdx = src.indexOf("addEventListener('click'", startIdx);
    const awaitIdx = src.indexOf('await tabStatePromise;', listenerIdx);
    assert.ok(startIdx > 0 && listenerIdx > startIdx && awaitIdx > listenerIdx);
  });
});

describe('options.js — host normalization, debounced color saves & shortcut init', () => {
  const src = readSrc('src/extension/options.js');

  it('normalizes inpCssHost via normalizeCssKey in render(), change, and writes normalized key on save', () => {
    assert.match(src, /function normalizeCssKey\(raw\)/);
    assert.match(src, /const cssHost = normalizeCssKey\(\$\('inpCssHost'\)\.value\)/);
    assert.match(src, /\$\('inpCssHost'\)\.addEventListener\('change',[\s\S]{0,100}normalizeCssKey\(/);
    assert.match(src, /\$\('btnSaveCss'\)\.addEventListener\('click',[\s\S]{0,200}\$\('inpCssHost'\)\.value = key;/);
  });

  it('debounces colBg/colText input saves with scheduleSave() and flushes on hide', () => {
    assert.match(src, /\$\('colBg'\)\.addEventListener\('input',[\s\S]{0,160}scheduleSave\(\)/);
    assert.match(src, /\$\('colText'\)\.addEventListener\('input',[\s\S]{0,160}scheduleSave\(\)/);
    assert.match(src, /addEventListener\('pagehide',\s*flushPendingSave\)/);
    assert.match(src, /visibilitychange[\s\S]{0,90}document\.visibilityState === 'hidden'[\s\S]{0,40}flushPendingSave\(\)/);
  });

  it('calls refreshShortcuts() in init() rather than render()', () => {
    const renderMatch = src.match(/function render\(\)\s*\{[\s\S]*?\n\}/);
    const initMatch = src.match(/async function init\(\)\s*\{[\s\S]*?\n\}/);
    assert.ok(renderMatch && initMatch);
    assert.doesNotMatch(renderMatch[0], /refreshShortcuts\(\)/);
    assert.match(initMatch[0], /refreshShortcuts\(\)/);
  });
});

describe('storage.js — storageSetObj callback-mode boolean contract', () => {
  it('returns true on cb() with undefined result and no lastError, false on lastError or rejection', async () => {
    globalThis.chrome = sharedChrome;
    const { storageSetObj } = await import('../../src/extension/storage.js');

    currentSetHandler = (_obj, cb) => {
      sharedChrome.runtime.lastError = null;
      if (typeof cb === 'function') cb();
    };
    assert.equal(await storageSetObj({ k: 1 }), true);

    currentSetHandler = (_obj, cb) => {
      sharedChrome.runtime.lastError = { message: 'QUOTA' };
      if (typeof cb === 'function') cb();
      sharedChrome.runtime.lastError = null;
    };
    assert.equal(await storageSetObj({ k: 2 }), false);

    currentSetHandler = () => Promise.reject(new Error('disk full'));
    assert.equal(await storageSetObj({ k: 3 }), false);
  });
});
