// Unit tests for Extension Shell, SW, Cache, Telemetry & Diagnostics overhaul.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '../..');

describe('bg-cache.js — composite resolveCssRequest in-flight dedup', () => {
  it('dedups concurrent resolveCssRequest calls with identical (url, themeHash) to 1 fetch & 1 L2 read', async () => {
    const stores = new Map();
    let matchCount = 0;
    globalThis.caches = {
      async open(name) {
        if (!stores.has(name)) stores.set(name, new Map());
        const map = stores.get(name);
        return {
          async match(req) {
            matchCount++;
            return map.get(String(req));
          },
          async put(req, resp) { map.set(String(req), resp); },
          async delete(req) { return map.delete(String(req)); },
          async keys() { return [...map.keys()]; },
        };
      },
      async delete(name) { return stores.delete(name); },
    };

    const origFetch = globalThis.fetch;
    let fetchCalls = 0;
    let releaseFetch;
    const fetchGate = new Promise((r) => { releaseFetch = r; });
    globalThis.fetch = async () => {
      fetchCalls++;
      await fetchGate;
      return new Response('body{color:black}', {
        status: 200,
        headers: { 'content-type': 'text/css' },
      });
    };

    try {
      const cacheMod = await import(`../../src/extension/bg-cache.js?dedup=${Date.now()}`);
      const url = 'https://cdn.example/app.css';
      const p1 = cacheMod.resolveCssRequest(url, 'hashA');
      const p2 = cacheMod.resolveCssRequest(url, 'hashA');
      const p3 = cacheMod.resolveCssRequest(url, 'hashA');

      // Release network fetch after all 3 concurrent requests have joined
      await new Promise((r) => setTimeout(r, 10));
      releaseFetch();

      const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
      assert.equal(fetchCalls, 1, 'concurrent identical (url, themeHash) must perform exactly 1 network fetch');
      assert.equal(matchCount, 2, 'should perform only 1 compiled L2 match + 1 raw L2 match across all 3 callers');
      assert.equal(r1.css, 'body{color:black}');
      assert.equal(r2.css, 'body{color:black}');
      assert.equal(r3.css, 'body{color:black}');
    } finally {
      globalThis.fetch = origFetch;
      delete globalThis.caches;
    }
  });
});

describe('storage.js — shallow equality helpers', () => {
  it('compares arrays, objects, schedules, and siteOverrides without JSON.stringify', async () => {
    const {
      shallowEqualArray,
      shallowEqualObject,
      shallowEqualSchedule,
      shallowEqualSiteOverrides,
    } = await import('../../src/extension/storage.js');

    assert.equal(shallowEqualArray(['a', 'b'], ['a', 'b']), true);
    assert.equal(shallowEqualArray(['a', 'b'], ['a', 'c']), false);
    assert.equal(shallowEqualArray(['a'], ['a', 'b']), false);
    assert.equal(shallowEqualArray(null, []), false);

    assert.equal(shallowEqualObject({ a: 1, b: 'x' }, { b: 'x', a: 1 }), true);
    assert.equal(shallowEqualObject({ a: 1 }, { a: 2 }), false);
    assert.equal(shallowEqualObject({ a: 1 }, { a: 1, b: 2 }), false);
    assert.equal(shallowEqualObject(null, {}), false);

    assert.equal(
      shallowEqualSchedule({ mode: 'time', start: '20:00', end: '07:00' }, { mode: 'time', start: '20:00', end: '07:00' }),
      true,
    );
    assert.equal(
      shallowEqualSchedule({ mode: 'time', start: '20:00', end: '07:00' }, { mode: 'off', start: '20:00', end: '07:00' }),
      false,
    );

    assert.equal(
      shallowEqualSiteOverrides({ 'a.com': { enabled: true } }, { 'a.com': { enabled: true } }),
      true,
    );
    assert.equal(
      shallowEqualSiteOverrides({ 'a.com': { enabled: true } }, { 'a.com': { enabled: false } }),
      false,
    );
    assert.equal(
      shallowEqualSiteOverrides({ 'a.com': { enabled: true } }, { 'b.com': { enabled: true } }),
      false,
    );
  });
});

describe('bg-lifecycle.js — toolbar badge memoization', () => {
  it('skips redundant setBadgeText/setBadgeBackgroundColor calls when state is unchanged', async () => {
    globalThis.chrome = {
      runtime: { lastError: null, onInstalled: { addListener() {} }, onStartup: { addListener() {} }, onMessage: { addListener() {} } },
      storage: { onChanged: { addListener() {} } },
      action: { setBadgeText() {}, setBadgeBackgroundColor() {} },
    };
    const { updateTabBadge, clearTabBadgeCache } = await import(`../../src/extension/bg-lifecycle.js?badge=${Date.now()}`);
    clearTabBadgeCache();

    const calls = [];
    const mockAction = {
      setBadgeText(arg) { calls.push(['text', arg.tabId, arg.text]); },
      setBadgeBackgroundColor(arg) { calls.push(['bg', arg.tabId, arg.color]); },
    };

    assert.equal(updateTabBadge(7, { reason: 'canvas-app' }, mockAction), true);
    assert.equal(calls.length, 2);
    // Repeat identical state -> zero API calls
    assert.equal(updateTabBadge(7, { reason: 'canvas-app' }, mockAction), false);
    assert.equal(calls.length, 2);
    // Switch to cleared badge -> 1 call (text: '')
    assert.equal(updateTabBadge(7, { reason: 'active' }, mockAction), true);
    assert.equal(calls.length, 3);
    assert.deepEqual(calls[2], ['text', 7, '']);
    // Repeat cleared badge -> zero API calls
    assert.equal(updateTabBadge(7, { reason: 'active' }, mockAction), false);
    assert.equal(calls.length, 3);
    // Clear cache -> next call runs again
    clearTabBadgeCache(7);
    assert.equal(updateTabBadge(7, { reason: 'active' }, mockAction), true);
    assert.equal(calls.length, 4);
  });

  it('clears tabBadgeCache on tabs.onUpdated when loading or url changes', async () => {
    const { execFileSync } = await import('node:child_process');
    const modUrl = new URL('../../src/extension/bg-lifecycle.js', import.meta.url).href;
    const script = `
      const assert = (await import('node:assert/strict')).default;
      const updatedListeners = [];
      globalThis.chrome = {
        runtime: { lastError: null, onInstalled: { addListener() {} }, onStartup: { addListener() {} }, onMessage: { addListener() {} } },
        storage: { onChanged: { addListener() {} } },
        action: { setBadgeText() {}, setBadgeBackgroundColor() {} },
        tabs: {
          onRemoved: { addListener() {} },
          onUpdated: { addListener(fn) { updatedListeners.push(fn); } },
        },
      };
      const { updateTabBadge, clearTabBadgeCache, registerLifecycleListeners } = await import(${JSON.stringify(modUrl)});
      clearTabBadgeCache();
      registerLifecycleListeners();
      assert.equal(updatedListeners.length, 1);

      const calls = [];
      const mockAction = {
        setBadgeText(arg) { calls.push(['text', arg.tabId, arg.text]); },
        setBadgeBackgroundColor(arg) { calls.push(['bg', arg.tabId, arg.color]); },
      };

      assert.equal(updateTabBadge(9, { reason: 'canvas-app' }, mockAction), true);
      assert.equal(calls.length, 2);
      updatedListeners[0](9, { status: 'loading' });
      assert.equal(updateTabBadge(9, { reason: 'canvas-app' }, mockAction), true);
      assert.equal(calls.length, 4);
      updatedListeners[0](9, { url: 'https://other.canvas.example/' });
      assert.equal(updateTabBadge(9, { reason: 'canvas-app' }, mockAction), true);
      assert.equal(calls.length, 6);
      updatedListeners[0](9, { title: 'New Title' });
      assert.equal(updateTabBadge(9, { reason: 'canvas-app' }, mockAction), false);
      assert.equal(calls.length, 6);
    `;
    execFileSync(process.execPath, ['--input-type=module', '-e', script], { stdio: 'inherit' });
  });
});

describe('bg-sync.js — hotInjectMatchingTabs concurrency cap & discarded skip', () => {
  it('caps concurrent tab injections at 4 and skips discarded tabs', async () => {
    const { hotInjectMatchingTabs } = await import('../../src/extension/bg-sync.js');
    const tabs = [];
    for (let i = 1; i <= 10; i++) {
      tabs.push({ id: i, url: `https://site${i}.example/`, discarded: i === 2 || i === 5 });
    }
    let inFlight = 0;
    let maxInFlight = 0;
    const injected = [];

    const count = await hotInjectMatchingTabs(
      { enabled: true, listMode: 'exclude', excludedSites: [], includedSites: [], siteOverrides: {} },
      {
        queryTabs: async () => tabs,
        injectTab: async (tabId) => {
          inFlight++;
          if (inFlight > maxInFlight) maxInFlight = inFlight;
          injected.push(tabId);
          await new Promise((r) => setTimeout(r, 15));
          inFlight--;
          return true;
        },
      },
    );

    assert.equal(count, 8, 'should inject 8 active tabs (skipping 2 discarded)');
    assert.ok(!injected.includes(2) && !injected.includes(5), 'discarded tabs must be skipped');
    assert.ok(maxInFlight <= 4, `concurrency exceeded 4 (got ${maxInFlight})`);
    assert.ok(maxInFlight > 1, 'should run injections concurrently up to the cap');
  });
});

describe('content.js — lazy telemetry gating', () => {
  it('imports content-telemetry.js with /*@lazy*/ and gates startup behind ensureTelemetry()', () => {
    const contentSrc = fs.readFileSync(path.join(ROOT, 'src/extension/content.js'), 'utf8');
    assert.match(contentSrc, /import\s+\/\*@lazy\*\/\s+\{\s*startContentTelemetry\s*\}\s+from\s+'\.\/content-telemetry\.js';/);
    assert.ok(!contentSrc.includes("type: 'TELEMETRY_EVENT'"), 'TELEMETRY_EVENT must live in content-telemetry.js');
    assert.ok(!contentSrc.includes("type: 'TELEMETRY_UPDATE'"), 'TELEMETRY_UPDATE must live in content-telemetry.js');
    assert.match(contentSrc, /if \(skip\) \{[\s\S]{0,220}return;/, 'skipped sites must return before ensureTelemetry');
    assert.match(contentSrc, /const reportTabState = \(state\) => \{[\s\S]{0,120}if \(state\.active\) ensureTelemetry\(\);/, 'reportTabState must call ensureTelemetry() when transitioning to active');
    const telSrc = fs.readFileSync(path.join(ROOT, 'src/extension/content-telemetry.js'), 'utf8');
    assert.match(telSrc, /export function startContentTelemetry\(/);
    assert.match(telSrc, /type: 'TELEMETRY_EVENT'/);
    assert.match(telSrc, /type: 'TELEMETRY_UPDATE'/);
  });
});

describe('overlays & core decomposition line budgets', () => {
  it('keeps bug-capture rAF-gated, audit-overlay idle-scheduled, and all split files under 750 lines', () => {
    const bc = fs.readFileSync(path.join(ROOT, 'src/extension/bug-capture.js'), 'utf8');
    assert.match(bc, /requestAnimationFrame\(flushMouseMove\)/);
    assert.match(bc, /if \(el === hovered\) return;/);

    const ao = fs.readFileSync(path.join(ROOT, 'src/extension/audit-overlay.js'), 'utf8');
    assert.match(ao, /requestIdleCallback\(/);

    const files = [
      'src/extension/background.js',
      'src/extension/bg-image-probe.js',
      'src/extension/bg-content-scripts.js',
      'src/extension/bg-lifecycle.js',
      'src/extension/bg-message-router.js',
      'src/extension/content.js',
      'src/extension/content-telemetry.js',
      'src/core/visual-audit.js',
      'src/core/visual-audit-utils.js',
      'src/core/telemetry.js',
      'src/core/telemetry-model.js',
      'src/core/telemetry-report.js',
    ];
    for (const rel of files) {
      const lines = fs.readFileSync(path.join(ROOT, rel), 'utf8').split('\n').length;
      assert.ok(lines < 750, `${rel} must be under 750 lines (got ${lines})`);
    }
  });
});
