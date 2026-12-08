import test from 'node:test';
import assert from 'node:assert/strict';
import {
  TELEMETRY_VERSION,
  MAX_RECENT_VISITS,
  MAX_RECENT_ERRORS,
  MAX_SITES,
  createEmptyTelemetry,
  hydrateTelemetry,
  detectAnomalies,
  normalizeSample,
  recordSample,
  buildTelemetryReport,
} from '../../src/core/telemetry.js';

test('createEmptyTelemetry and hydrateTelemetry handle invalid/stale data safely', () => {
  const empty = createEmptyTelemetry(1000);
  assert.equal(empty.version, TELEMETRY_VERSION);
  assert.equal(empty.totals.visits, 0);

  const stale = hydrateTelemetry({ version: 999, totals: { visits: 42 } }, 2000);
  assert.equal(stale.totals.visits, 0);
  assert.equal(stale.startedAt, 2000);

  const ok = hydrateTelemetry({
    version: TELEMETRY_VERSION,
    startedAt: 500,
    updatedAt: 900,
    totals: { visits: 3, active: 2, sumInitMs: 30, maxInitMs: 15 },
    sites: { 'example.com': { visits: 3 } },
    recent: [{ host: 'example.com' }],
    recentErrors: [{ host: 'example.com', phase: 'start', msg: 'boom' }],
  }, 2000);
  assert.equal(ok.startedAt, 500);
  assert.equal(ok.totals.visits, 3);
  assert.equal(ok.recent.length, 1);
  assert.equal(ok.recentErrors.length, 1);
});

test('normalizeSample rejects missing host and detectAnomalies flags all thresholds', () => {
  assert.equal(normalizeSample(null), null);
  assert.equal(normalizeSample({ host: '' }), null);

  const sample = normalizeSample({
    host: 'Slow.Example.COM',
    status: 'active',
    mode: 'dynamic',
    metrics: {
      initMs: 75.4,
      sheetsMs: 22.1,
      inlineMs: 38.2,
      inlineTouched: 1800,
      deltaBytes: 300 * 1024,
      sheetsFailed: 2,
      curtainTimedOut: true,
      errors: [{ phase: 'start', msg: 'oops' }],
    },
  }, 5000);

  assert.equal(sample.host, 'slow.example.com');
  assert.deepEqual(detectAnomalies(sample), [
    'slow-init',
    'slow-inline',
    'heavy-inline',
    'large-delta',
    'cors-fail',
    'curtain-timeout',
    'runtime-error',
  ]);
});

test('recordSample aggregates totals, per-site metrics, and ranks problem sites first', () => {
  const st = createEmptyTelemetry(1000);

  recordSample(st, {
    host: 'fast.org',
    status: 'active',
    mode: 'dynamic',
    metrics: { initMs: 8, sheetsMs: 4, inlineMs: 2, sheetsTotal: 4, sheetsCached: 3, deltaBytes: 12000 },
  }, 1001);

  recordSample(st, {
    host: 'dark.dev',
    status: 'paused-native-dark',
    reason: 'native-dark',
    metrics: { initMs: 2, sheetsTotal: 0, sheetsCached: 0 },
  }, 1002);

  recordSample(st, {
    host: 'heavy.site',
    status: 'active',
    mode: 'dynamic',
    metrics: {
      initMs: 64,
      sheetsMs: 30,
      inlineMs: 25,
      sheetsTotal: 6,
      sheetsCached: 3,
      sheetsFailed: 1,
      inlineTouched: 2100,
      deltaBytes: 180000,
      errors: [{ phase: 'remote', msg: 'network error' }],
    },
  }, 1003);

  const report = buildTelemetryReport(st);
  assert.equal(report.summary.visits, 3);
  assert.equal(report.summary.uniqueSites, 3);
  assert.equal(report.summary.active, 2);
  assert.equal(report.summary.nativeDark, 1);
  assert.equal(report.summary.anomalies, 1);
  assert.equal(report.summary.errors, 1);
  assert.equal(report.summary.remoteFailed, 1);
  assert.equal(report.summary.cacheHitPct, 60);
  assert.equal(report.slowestSites[0].host, 'heavy.site');
  assert.equal(report.recentErrors.length, 1);
  assert.equal(report.recentErrors[0].host, 'heavy.site');
});

test('ring buffers and LRU host map stay strictly bounded', () => {
  const st = createEmptyTelemetry(1000);
  const total = MAX_SITES + 35;
  for (let i = 0; i < total; i++) {
    recordSample(st, {
      host: `site-${i}.test`,
      status: 'active',
      metrics: {
        initMs: 5,
        errors: i % 2 === 0 ? [{ phase: 'test', msg: `err-${i}` }] : [],
      },
    }, 1000 + i);
  }
  assert.equal(Object.keys(st.sites).length, MAX_SITES);
  assert.equal(st.sites['site-0.test'], undefined);
  assert.ok(st.sites[`site-${total - 1}.test`]);
  assert.equal(st.recent.length, MAX_RECENT_VISITS);
  assert.equal(st.recentErrors.length, MAX_RECENT_ERRORS);
});
