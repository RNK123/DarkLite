import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { mangleModuleBody, manglePrivateProps } from '../../scripts/minify-mangle.mjs';
import { compactJs } from '../../scripts/build.mjs';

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

  it('background.js checks compiledL2 before rawL2, syncContentScripts, and lazy-imports submodules', () => {
    const imgSrc = fs.readFileSync(path.join(ROOT, 'src/extension/bg-image-probe.js'), 'utf8');
    const lifeSrc = fs.readFileSync(path.join(ROOT, 'src/extension/bg-lifecycle.js'), 'utf8');
    const csSrc = fs.readFileSync(path.join(ROOT, 'src/extension/bg-content-scripts.js'), 'utf8');
    const routerSrc = fs.readFileSync(path.join(ROOT, 'src/extension/bg-message-router.js'), 'utf8');
    assert.match(imgSrc, /import\s+\/\*@lazy\*\/\s+\{\s*isDarkMonochromeRasterData(?:\s*,\s*isLightMonochromeRasterData)?\s*\}\s+from\s+'\.\.\/core\/raster-logo\.js'/);
    assert.match(routerSrc, /import\s+\/\*@lazy\*\/\s+\{[^}]*ingestTelemetryEvent[^}]*\}\s+from\s+'\.\/bg-telemetry\.js'/);
    assert.match(lifeSrc, /import\s+\/\*@lazy\*\/\s+\{[^}]*syncUpdateAlarm[^}]*\}\s+from\s+'\.\/bg-updater\.js'/);
    assert.match(csSrc, /if\s*\(!force\s*&&\s*lastScriptSpecJson\s*&&\s*specJson\s*===\s*lastScriptSpecJson\)\s*return;/);
    const cacheSrc = fs.readFileSync(path.join(ROOT, 'src/extension/bg-cache.js'), 'utf8');
    const m = cacheSrc.match(/(?:export\s+)?async function resolveCssRequest\([^)]*\)\s*\{[\s\S]*?\n\}/);
    assert.ok(m, 'resolveCssRequest must exist');
    const compiledIdx = m[0].indexOf("await persistGet('compiled', key)");
    const rawIdx = m[0].indexOf("persistGet('raw', url)");
    assert.ok(compiledIdx !== -1 && (rawIdx === -1 || compiledIdx < rawIdx));
  });

  it('early-curtain.js records skip-signal on window.__dlBootState for disabled and native-dark sites', () => {
    const curtainSrc = fs.readFileSync(path.join(ROOT, 'src/extension/early-curtain.js'), 'utf8');
    assert.match(curtainSrc, /window\.__dlBootState\s*=\s*\{\s*skip:\s*true,\s*reason,\s*rawCfg,\s*cfg\s*\}/);
    assert.match(curtainSrc, /skip\('global-off'\)/);
    assert.match(curtainSrc, /skip\('native-dark-cache'\)/);
    assert.match(curtainSrc, /skip\('native-dark'\)/);
  });

  it('content.js defers writeSyncCache after eng.start(cfg) via queueMicrotask on cold load', () => {
    const contentSrc = fs.readFileSync(path.join(ROOT, 'src/extension/content.js'), 'utf8');
    const loadIdx = contentSrc.indexOf('loadConfig().then((cfg) => {');
    assert.ok(loadIdx !== -1);
    const block = contentSrc.slice(loadIdx, loadIdx + 700);
    const startIdx = block.indexOf('eng.start(cfg);');
    const deferIdx = block.indexOf('queueMicrotask(() => writeSyncCache(cfg, pageHost));', startIdx);
    assert.ok(startIdx !== -1 && deferIdx > startIdx, 'writeSyncCache must run in queueMicrotask after eng.start(cfg)');
    assert.ok(block.indexOf('const changed = writeSyncCache') === -1, 'writeSyncCache must not run synchronously before eng.start(cfg)');
  });
});

describe('Minifier & Build Compaction Transforms (r2-minifier)', () => {
  it('mangleModuleBody expands object/destructuring shorthand and preserves all JS edge cases at runtime', () => {
    const src = `
      function runTests(inputObj) {
        const longAlpha = 10;
        const longBeta = 20;
        const computedKey = 'dynKey';
        const explicitVal = 30;
        const spreadSource = { s1: 1, s2: 2 };
        let blockTarget = 1;
        { blockTarget = 99; }

        // Object literal shorthand, explicit key, computed key, spread, methods, getter/setter
        const lit = {
          longAlpha,
          longBeta,
          explicitKey: explicitVal,
          [computedKey]: 40,
          ...spreadSource,
          myMethod() { return longAlpha + longBeta + this.explicitKey; },
          get myGetter() { return longAlpha * 2; },
        };

        // Destructuring with defaults, nested destructuring, rest
        const {
          firstField,
          secondField = 5,
          nested: { deepField, deepDefault = 7 },
          ...restFields
        } = inputObj;

        // Function and arrow parameter destructuring
        function fnParam({ paramAlpha, paramBeta = 3 }) {
          return paramAlpha + paramBeta + paramAlpha;
        }
        const arrowParam = ({ arrowAlpha, arrowBeta = 4 }) => arrowAlpha * arrowBeta + arrowAlpha;

        return {
          litSum: lit.longAlpha + lit.longBeta + lit.explicitKey + lit.dynKey + lit.s1 + lit.s2 + lit.myMethod() + lit.myGetter,
          destrSum: firstField + secondField + deepField + deepDefault + restFields.extra,
          fnRes: fnParam({ paramAlpha: 6 }),
          arrowRes: arrowParam({ arrowAlpha: 5 }),
          blockTarget,
          tplRes: \`\${({ longAlpha, longBeta }).longAlpha}-\${longAlpha}\`,
        };
      }
      return runTests({ firstField: 1, nested: { deepField: 2 }, extra: 8 });
    `;

    const mangled = mangleModuleBody(src);
    // Must actually shrink significantly by mangling shorthand vars
    assert.ok(mangled.length < src.length * 0.75, `expected substantial compaction, got ${mangled.length} vs ${src.length}`);
    // Must expand shorthand `longAlpha` -> `longAlpha:<short>`
    assert.match(mangled, /longAlpha:[a-zA-Z_$]/);
    // Must preserve method/getter names and explicit keys
    assert.match(mangled, /myMethod\(\)/);
    assert.match(mangled, /get myGetter\(\)/);
    assert.match(mangled, /explicitKey:/);
    // Must NOT corrupt spread/rest into `...x:y`
    assert.doesNotMatch(mangled, /\.\.\.[a-zA-Z0-9_$]+:/);

    const ctx = vm.createContext({});
    const expected = vm.runInContext(`(() => { ${src} })()`, ctx);
    const actual = vm.runInContext(`(() => { ${mangled} })()`, ctx);
    assert.deepEqual(actual, expected);
  });

  it('mangleModuleBody does not expand unmangled shorthand identifiers', () => {
    const src = `const longValue = 1; const x = 2; return { longValue, x, sum: longValue + longValue + x };`;
    const mangled = mangleModuleBody(src);
    assert.match(mangled, /longValue:[a-zA-Z_$],x,/);
    const ctx = vm.createContext({});
    assert.deepEqual(
      vm.runInContext(`(() => { ${mangled} })()`, ctx),
      vm.runInContext(`(() => { ${src} })()`, ctx),
    );
  });

  it('manglePrivateProps safely mangles _* members while excluding strings, templates, __*, and local vars', () => {
    const src = `
      (() => {
        'use strict';
        const stubNames = ['_keepViaString'];
        const tplMsg = \`preserved _keepViaTemplate and \${1}\`;
        const _localOnlyVar = 7;
        const MIXIN = {
          _computeSecret(v) { return this._internalCounter + v; },
          _keepViaString() { return 11; },
          _keepViaTemplate() { return 13; },
        };
        class Engine {
          constructor() {
            this._internalCounter = 5;
            this.__dlOwned = true;
          }
          _bumpInternal(n) {
            this._internalCounter += n;
            return this._computeSecret(this._internalCounter);
          }
          run() {
            const o = { _internalCounter: 100 };
            return {
              bumped: this._bumpInternal(3),
              opt: this?._internalCounter,
              objKey: o._internalCounter,
              strMethod: this['_keepViaString'](),
              tplMethod: this._keepViaTemplate(),
              dunder: this.__dlOwned,
              localVar: _localOnlyVar,
              tplMsg,
            };
          }
        }
        Object.assign(Engine.prototype, MIXIN);
        return new Engine().run();
      })();
    `;

    const mangled = manglePrivateProps(src);
    assert.doesNotThrow(() => new vm.Script(mangled));
    // Private props/methods not in strings must be mangled
    assert.doesNotMatch(mangled, /_internalCounter/);
    assert.doesNotMatch(mangled, /_computeSecret/);
    assert.doesNotMatch(mangled, /_bumpInternal/);
    // String/template-referenced, __*, and bare local vars must be preserved
    assert.match(mangled, /_keepViaString/);
    assert.match(mangled, /_keepViaTemplate/);
    assert.match(mangled, /__dlOwned/);
    assert.match(mangled, /_localOnlyVar/);

    const ctx = vm.createContext({});
    const expected = vm.runInContext(src, ctx);
    const actual = vm.runInContext(mangled, ctx);
    assert.deepEqual(actual, expected);
  });

  it('compactJs safely compacts booleans to !0/!1 without corrupting properties, keys, or operators', () => {
    const src = `
      (() => {
        const obj = { true: 10, false: 20, trueMethod() { return 30; } };
        const t = true;
        const f = false;
        const tern = t ? true : false;
        const str = true.toString() + ':' + false.toString();
        const pow = true ** 2;
        const sw = (v) => { switch (v) { case true: return true; case false: return false; default: return null; } };
        const unary = [typeof true, void false, !true, !false];
        return {
          prop: obj.true + obj?.false + obj.trueMethod(),
          t, f, tern, str, pow,
          swT: sw(true), swF: sw(false),
          unary,
        };
      })();
    `;

    const compacted = compactJs(src);
    assert.doesNotThrow(() => new vm.Script(compacted));
    // Must compact standalone booleans
    assert.match(compacted, /!0/);
    assert.match(compacted, /!1/);
    // Must preserve object keys, property accesses, .toString(), and **
    assert.match(compacted, /\{true:10,false:20/);
    assert.match(compacted, /obj\.true/);
    assert.match(compacted, /obj\?\.false/);
    assert.match(compacted, /true\.toString\(\)/);
    assert.match(compacted, /true\*\*2/);

    const ctx = vm.createContext({});
    const expected = vm.runInContext(src, ctx);
    const actual = vm.runInContext(compacted, ctx);
    assert.deepEqual(actual, expected);
  });
});
