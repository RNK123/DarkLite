import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { DarkLiteEngine } from '../../src/core/engine.js';
import { remoteMethods } from '../../src/core/engine-remote.js';
import { ThemeTransformer } from '../../src/core/color-math.js';
import { VarGraph } from '../../src/core/var-graph.js';
import { compileCssText } from '../../src/core/sheet-text.js';
import { DEFAULT_CONFIG } from '../../src/core/config.js';

function makeMockStorage(failUntilSize = Infinity) {
  const data = new Map();
  return {
    data,
    getItem(k) { return data.has(k) ? data.get(k) : null; },
    setItem(k, v) {
      if (v.length > failUntilSize) throw new Error('QuotaExceededError');
      data.set(k, v);
    },
    removeItem(k) { data.delete(k); },
  };
}

function makeEng(ss = makeMockStorage()) {
  const eng = Object.create(DarkLiteEngine.prototype);
  Object.assign(eng, remoteMethods);
  eng.active = true;
  eng.mode = 'dynamic';
  eng.win = { sessionStorage: ss, location: { href: 'https://example.com/', origin: 'https://example.com' } };
  eng.remoteRawCache = new Map();
  eng.remoteInFlight = new Map();
  eng.prefetchedVeilUrls = new Set();
  eng.orderedEntries = [];
  eng.metrics = { sheetsTotal: 0, sheetsCached: 0, sheetsCacheable: 0, sheetsCrossOrigin: 0, rulesScanned: 0, rulesRewritten: 0, rulesSkipped: 0 };
  eng._shadowCount = 0;
  return eng;
}

describe('opt-dom cache & telemetry regressions', () => {
  it('stores var-bearing L1 compiled records and preserves non-var _takeRemoteCompiled', () => {
    const eng = makeEng();
    eng._setRemoteCompiledCache('https://cdn.a.org/t.css', 'h1', '.a{color:#eee}', true, 127, '--_dl-b-x:#111;');
    assert.equal(eng._takeRemoteCompiled('https://cdn.a.org/t.css', 'h1', true), null);
    const rec = eng._takeRemoteCompiledRec('https://cdn.a.org/t.css', 'h1', true);
    assert.ok(rec);
    assert.equal(rec.hasVars, true);
    assert.equal(rec.varCss, '--_dl-b-x:#111;');
  });

  it('ignores priorSeenMask in local session cache key', () => {
    const eng = makeEng();
    eng._writeSessionLocalDelta('https://example.com/app.css', 'h1', 120, '', 0, '.x{color:#fff}', null, '', 127, { totalRules: 120, rewrittenRules: 10, skippedRules: 110 });
    const hit = eng._readSessionLocalDelta('https://example.com/app.css', 'h1', 120, '', 63);
    assert.ok(hit);
    assert.equal(hit.css, '.x{color:#fff}');
    assert.equal(hit.sm, 127);
  });

  it('evicts oldest session entries one-by-one on quota error instead of wiping to 1 key', () => {
    const store = {
      'h1|https://cdn.a.org/1.css': { css: 'a'.repeat(50), v: '', hv: false },
      'h1|https://cdn.a.org/2.css': { css: 'b'.repeat(20), v: '', hv: false },
      'h1|https://cdn.a.org/3.css': { css: 'c'.repeat(20), v: '', hv: false },
    };
    const ss = makeMockStorage(200);
    const eng = makeEng(ss);
    eng._sessionDeltaStore = store;
    eng._flushSessionDeltaStore();
    const saved = JSON.parse(ss.getItem('__dl_xc_v2__'));
    assert.equal(saved['h1|https://cdn.a.org/1.css'], undefined);
    assert.ok(saved['h1|https://cdn.a.org/2.css']);
    assert.ok(saved['h1|https://cdn.a.org/3.css']);
  });

  it('reports sheetsCacheable separately from sheetsTotal and sheetsCached', () => {
    const eng = makeEng();
    eng.orderedEntries = [
      { cached: false, cacheable: false, crossOrigin: false, stats: { totalRules: 5, rewrittenRules: 1, skippedRules: 4 }, importSheets: [], css: '' },
      { cached: true, cacheable: true, crossOrigin: true, stats: { totalRules: 100, rewrittenRules: 20, skippedRules: 80 }, importSheets: [], css: '.a{}' },
      { cached: false, cacheable: true, crossOrigin: false, stats: { totalRules: 90, rewrittenRules: 15, skippedRules: 75 }, importSheets: [], css: '.b{}' },
    ];
    eng._recomputeDeltaMetrics();
    assert.equal(eng.metrics.sheetsTotal, 3);
    assert.equal(eng.metrics.sheetsCacheable, 2);
    assert.equal(eng.metrics.sheetsCached, 1);
  });

  it('re-emits identical delta CSS and varGraph output from flatPlan on retheme', () => {
    const rules = [':root { --bg: #ffffff; --fg: #111827; }'];
    for (let i = 0; i < 900; i++) {
      rules.push(`.r-${i} { background-color: var(--bg); color: var(--fg); border: 1px solid #e5e7eb; padding: 8px; }`);
    }
    const raw = rules.join('\n');
    const tr1 = new ThemeTransformer(DEFAULT_CONFIG);
    const vg1 = new VarGraph();
    const res1 = compileCssText(raw, 1, tr1, vg1, { smartIcons: true, recordFlatPlan: true }, '', null);
    assert.ok(res1.flatPlan && res1.flatPlan._flatPlan);
    res1.flatPlan.varDefs = vg1.exportSheetDefs(1);

    const cfg2 = { ...DEFAULT_CONFIG, brightness: 108, contrast: 106, sepia: 10 };
    const trFull = new ThemeTransformer(cfg2);
    const vgFull = new VarGraph();
    const resFull = compileCssText(raw, 1, trFull, vgFull, { smartIcons: true }, '', null);

    const trPlan = new ThemeTransformer(cfg2);
    const vgPlan = new VarGraph();
    vgPlan.importSheetDefs(1, res1.flatPlan.varDefs);
    const resPlan = compileCssText('', 1, trPlan, vgPlan, { smartIcons: true }, '', res1.flatPlan);

    assert.equal(resPlan.css, resFull.css);
    assert.equal(vgPlan.emitCss(trPlan, { smartIcons: true }), vgFull.emitCss(trFull, { smartIcons: true }));
    assert.equal(resPlan.stats.rewrittenRules, resFull.stats.rewrittenRules);
  });
});
