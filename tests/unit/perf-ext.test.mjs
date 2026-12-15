import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '../..');

describe('Extension Shell & Background Performance Optimizations (perf-ext)', () => {
  it('page-hook.js coalesces insertRule append storms into 1 microtask', async () => {
    const src = fs.readFileSync(path.join(ROOT, 'src/extension/page-hook.js'), 'utf8');
    const microtasks = [];
    const events = [];

    class FakeCSSStyleSheet {
      constructor() {
        this.cssRules = [];
      }
      insertRule(rule, index = 0) {
        this.cssRules.splice(index, 0, rule);
        return index;
      }
      deleteRule(index) {
        this.cssRules.splice(index, 1);
      }
      replaceSync() {}
      async replace() { return this; }
    }

    class FakeElement {
      attachShadow() { return {}; }
    }

    class FakeCustomEvent {
      constructor(type, init = {}) {
        this.type = type;
        this.detail = init.detail;
      }
    }

    const win = {
      __darkliteHooked: false,
      dispatchEvent(ev) { events.push(ev); },
    };

    const ctx = vm.createContext({
      window: win,
      Element: FakeElement,
      CSSStyleSheet: FakeCSSStyleSheet,
      CustomEvent: FakeCustomEvent,
      WeakSet,
      Object,
      queueMicrotask(fn) { microtasks.push(fn); },
      setTimeout,
      clearTimeout,
    });

    vm.runInContext(src, ctx);

    const sheet = new FakeCSSStyleSheet();
    for (let i = 0; i < 200; i++) {
      sheet.insertRule(`.c${i}{color:red}`, i);
    }

    assert.equal(microtasks.length, 1, '200 sequential insertRule appends must enqueue only 1 microtask');
    assert.equal(sheet.cssRules.length, 200);

    // Flush the single microtask
    microtasks.shift()();
    assert.equal(events.length, 1);
    assert.equal(events[0].detail, 'cssom');

    // A second batch in a new tick should also enqueue only 1 microtask
    for (let i = 200; i < 210; i++) {
      sheet.insertRule(`.c${i}{color:blue}`, i);
    }
    assert.equal(microtasks.length, 1);
    microtasks.shift()();
    assert.equal(events.length, 2);
    assert.equal(events[1].detail, 'cssom');
  });

  it('bg-telemetry.js batches normal visits, flushes on GET_TELEMETRY, batch threshold, and errors', async () => {
    const store = {};
    let setCalls = 0;

    globalThis.chrome = {
      runtime: { lastError: null },
      storage: {
        local: {
          get(keys, cb) {
            const out = {};
            const list = Array.isArray(keys) ? keys : [keys];
            for (const k of list) if (k in store) out[k] = structuredClone(store[k]);
            if (typeof cb === 'function') cb(out);
            return Promise.resolve(out);
          },
          set(obj, cb) {
            setCalls++;
            for (const [k, v] of Object.entries(obj)) store[k] = structuredClone(v);
            if (typeof cb === 'function') cb();
            return Promise.resolve();
          },
        },
      },
    };

    const mod = await import(`../../src/extension/bg-telemetry.js?t=${Date.now()}`);
    await mod.clearTelemetry();
    setCalls = 0;

    // 3 normal visits -> buffered in memory, 0 storage.local.set calls
    for (let i = 0; i < 3; i++) {
      const ok = await mod.ingestTelemetryEvent({
        ts: Date.now(),
        host: `site${i}.example`,
        status: 'active',
        reason: 'active',
        mode: 'dynamic',
        metrics: { initMs: 5, sheets: 2, rules: 50, deltaBytes: 1000 },
      });
      assert.equal(ok, true);
    }
    assert.equal(setCalls, 0, 'normal visits below batch threshold should not write immediately');

    // GET_TELEMETRY returns up-to-date state and flushes dirty buffer
    const report = await mod.getTelemetryReport();
    assert.equal(report.summary.visits, 3);
    assert.equal(setCalls, 1, 'getTelemetryReport must flush dirty state');

    // 8 normal visits -> triggers batch flush at 8th visit
    for (let i = 0; i < 8; i++) {
      await mod.ingestTelemetryEvent({
        ts: Date.now(),
        host: 'batch.example',
        status: 'active',
        reason: 'active',
        mode: 'dynamic',
        metrics: { initMs: 4, sheets: 1, rules: 10, deltaBytes: 200 },
      });
    }
    assert.equal(setCalls, 2, '8 normal visits must trigger a single batch flush');

    // Urgent error -> flushes immediately
    await mod.recordBackgroundError('test-phase', new Error('boom'));
    assert.equal(setCalls, 3, 'background errors must flush immediately');

    await mod.clearTelemetry();
  });

  it('content.js skips ND_STORE_KEY in subframes, defers DarkLiteEngine for disabled sites, and still instantiates engine on native-dark', () => {
    const contentSrc = fs.readFileSync(path.join(ROOT, 'src/extension/content.js'), 'utf8');
    assert.match(contentSrc, /IS_TOP\s*\?\s*\[STORAGE_KEY,\s*ND_STORE_KEY\]\s*:\s*\[STORAGE_KEY\]/);
    assert.match(contentSrc, /const getEngine\s*=\s*\(\)\s*=>/);
    assert.match(contentSrc, /ensureContextMenu\(\)/);
    assert.match(contentSrc, /getLightweightState\(\)/);
    // Regression: native-dark / native-dark-cache must NOT skip DarkLiteEngine instantiation
    assert.match(contentSrc, /const bootNativeDark = bootSkipReason\.startsWith\('native-dark'\)/);
    assert.doesNotMatch(contentSrc, /status:\s*'native-dark'/);
  });

  it('background.js short-circuits L2 raw read on compiled hit, syncContentScripts, and lazy-imports submodules', () => {
    const bgSrc = fs.readFileSync(path.join(ROOT, 'src/extension/background.js'), 'utf8');
    assert.match(bgSrc, /import\s+\/\*@lazy\*\/\s+\{\s*isDarkMonochromeRasterData\s*\}\s+from\s+'\.\.\/core\/raster-logo\.js'/);
    assert.match(bgSrc, /import\s+\/\*@lazy\*\/\s+\{[^}]*ingestTelemetryEvent[^}]*\}\s+from\s+'\.\/bg-telemetry\.js'/);
    assert.match(bgSrc, /import\s+\/\*@lazy\*\/\s+\{[^}]*syncUpdateAlarm[^}]*\}\s+from\s+'\.\/bg-updater\.js'/);
    assert.match(bgSrc, /if\s*\(!force\s*&&\s*lastScriptSpecJson\s*&&\s*specJson\s*===\s*lastScriptSpecJson\)\s*return;/);
    assert.match(bgSrc, /const compiledL2 = await persistGet\('compiled', key\);/);
    assert.doesNotMatch(bgSrc, /Promise\.all\(\[\s*persistGet\('compiled'/);
  });

  it('early-curtain.js records skip-signal on window.__dlBootState for disabled and native-dark sites', () => {
    const buildSrc = fs.readFileSync(path.join(ROOT, 'scripts/build.mjs'), 'utf8');
    assert.match(buildSrc, /window\.__dlBootState=\{skip:true,reason,rawCfg,cfg\}/);
    assert.match(buildSrc, /skip\('global-off'\)/);
    assert.match(buildSrc, /skip\('native-dark-cache'\)/);
    assert.match(buildSrc, /skip\('native-dark'\)/);
  });
});
