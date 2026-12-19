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
  recordPostLoadUpdate,
  recordUserSignal,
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

test('active-only init metrics, p50/p95 buckets, version filter, post-load deltas, and UX signals', () => {
  const st = createEmptyTelemetry(1000);

  // 10 native-dark visits at 0ms should NOT drag down activeAvgInitMs
  for (let i = 0; i < 10; i++) {
    recordSample(st, {
      host: 'github.com',
      v: '1.4.8',
      status: 'paused-native-dark',
      reason: 'cached-native-dark',
      metrics: { initMs: 0 },
    }, 2000 + i);
  }

  // 2 active visits on v1.4.9
  recordSample(st, {
    host: 'app.example.com',
    v: '1.4.9',
    status: 'active',
    metrics: { initMs: 20, sheetsMs: 10, inlineMs: 5, deltaBytes: 50_000 },
  }, 3000);
  recordSample(st, {
    host: 'app.example.com',
    v: '1.4.9',
    status: 'active',
    metrics: { initMs: 80, sheetsMs: 50, inlineMs: 15, deltaBytes: 120_000 },
  }, 3100);

  // Post-load hover/SPA mutation spike should NOT inflate visit count
  recordPostLoadUpdate(st, {
    host: 'app.example.com',
    v: '1.4.9',
    status: 'active',
    metrics: { maxUpdateMs: 68, totalUpdateMs: 310, mutationPasses: 42, inlineTouched: 120 },
  }, 3200);

  // UX signal: user manually disabled a visually broken site
  assert.equal(recordUserSignal(st, 'broken.site', 'user-disabled', '1.4.9', 3300), true);
  assert.equal(recordUserSignal(st, 'broken.site', 'user-filter', '1.4.9', 3301), true);

  const report = buildTelemetryReport(st);
  assert.equal(report.summary.visits, 12);
  assert.equal(report.summary.active, 2);
  assert.equal(report.summary.activeAvgInitMs, 50);
  assert.equal(report.summary.activeMaxInitMs, 80);
  assert.ok(report.summary.p50InitMs > 0);
  assert.ok(report.summary.p95InitMs >= report.summary.p50InitMs);
  assert.equal(report.summary.postLoadUpdates, 1);
  assert.equal(report.summary.maxUpdateMs, 68);
  assert.equal(report.summary.userDisabled, 1);
  assert.equal(report.summary.userFilter, 1);

  const appSite = report.slowestSites.find((s) => s.host === 'app.example.com');
  assert.equal(appSite.visits, 2);
  assert.equal(appSite.activeAvgInitMs, 50);
  assert.equal(appSite.maxUpdateMs, 68);
  assert.equal(appSite.mutationPasses, 42);
  assert.ok(appSite.lastAnomalies.includes('slow-update'));
  assert.ok(appSite.lastAnomalies.includes('heavy-mutations'));

  const brokenSite = report.slowestSites.find((s) => s.host === 'broken.site');
  assert.equal(brokenSite.userDisabled, 1);
  assert.equal(brokenSite.userFilter, 1);
  assert.ok(brokenSite.lastAnomalies.includes('user-disabled'));

  // Version & since filtering
  const v149 = buildTelemetryReport(st, { topN: 10, version: '1.4.9', since: 3000 });
  assert.ok(v149.slowestSites.every((s) => s.lastVersion === '1.4.9'));
  assert.equal(v149.slowestSites.find((s) => s.host === 'github.com'), undefined);
  assert.equal(v149.summary.filtered, true);
  assert.equal(v149.summary.visits, 2);
  assert.equal(v149.summary.active, 2);
  assert.equal(v149.summary.nativeDark, 0);
  assert.equal(v149.summary.activeAvgInitMs, 50);
  assert.equal(v149.summary.userDisabled, 1);
  assert.equal(v149.summary.userFilter, 1);
});

test('aggregates engine detail counters (rules, vars, shadow, icons, remoteMs) and preserves them on hydrate', () => {
  const st = createEmptyTelemetry(1000);
  recordSample(st, {
    host: 'complex.app',
    v: '1.4.13',
    status: 'active',
    mode: 'dynamic',
    metrics: {
      initMs: 18,
      sheetsMs: 9,
      inlineMs: 4,
      remoteMs: 12.5,
      sheetsTotal: 5,
      sheetsCached: 2,
      sheetsCrossOrigin: 2,
      rulesScanned: 1200,
      rulesRewritten: 450,
      rulesSkipped: 750,
      varsMapped: 64,
      shadowRoots: 7,
      shadowSheetsReused: 5,
      iconsInverted: 11,
      deltaBytes: 24_000,
    },
  }, 4000);

  const hydrated = hydrateTelemetry(JSON.parse(JSON.stringify(st)), 5000);
  const report = buildTelemetryReport(hydrated);
  assert.equal(report.summary.avgRemoteMs, 12.5);
  assert.equal(report.summary.sheetsCrossOrigin, 2);
  assert.equal(report.summary.rulesScanned, 1200);
  assert.equal(report.summary.rulesRewritten, 450);
  assert.equal(report.summary.rulesSkipped, 750);
  assert.equal(report.summary.varsMapped, 64);
  assert.equal(report.summary.shadowRoots, 7);
  assert.equal(report.summary.shadowSheetsReused, 5);
  assert.equal(report.summary.iconsInverted, 11);
  const site = report.slowestSites[0];
  assert.equal(site.avgRemoteMs, 12.5);
  assert.equal(site.sheetsCrossOrigin, 2);
  assert.equal(site.shadowRoots, 7);
  assert.equal(site.iconsInverted, 11);
});

test('impact ranking puts chronic anomaly sites above mostly-clean sites with one stale spike', () => {
  const st = createEmptyTelemetry(1000);
  // Mostly clean site: 100 visits, 1 stale spike
  recordSample(st, { host: 'clean.tv', status: 'active', metrics: { initMs: 380 } }, 1001);
  for (let i = 0; i < 99; i++) {
    recordSample(st, { host: 'clean.tv', status: 'paused-native-dark', metrics: { initMs: 0 } }, 1002 + i);
  }
  // Chronic problem site: 10/10 visits slow
  for (let i = 0; i < 10; i++) {
    recordSample(st, { host: 'chronic.ai', status: 'active', metrics: { initMs: 90, deltaBytes: 350_000 } }, 2000 + i);
  }
  const report = buildTelemetryReport(st);
  assert.equal(report.slowestSites[0].host, 'chronic.ai');
});

test('cacheHitPct uses sheetsCacheable when > 0 and falls back to sheetsTotal for legacy records', () => {
  const st = createEmptyTelemetry(1000);
  recordSample(st, { host: 'cacheable.dev', status: 'active', metrics: { initMs: 10, sheetsTotal: 20, sheetsCacheable: 4, sheetsCached: 3 } }, 1001);
  const r1 = buildTelemetryReport(st);
  assert.equal(r1.summary.cacheHitPct, 75);
  assert.equal(r1.slowestSites[0].cacheHitPct, 75);

  const legacy = createEmptyTelemetry(2000);
  recordSample(legacy, { host: 'legacy.dev', status: 'active', metrics: { initMs: 10, sheetsTotal: 10, sheetsCached: 2 } }, 2001);
  const r2 = buildTelemetryReport(legacy);
  assert.equal(r2.summary.cacheHitPct, 20);
});
