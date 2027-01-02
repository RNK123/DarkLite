// Telemetry diagnostic summary aggregation & impact-ranked reporting.
import { round2, posInt, posNum, bucketIndex, estimatePercentile } from './telemetry-model.js';

function siteImpactScore(a) {
  const visits = Math.max(1, a.visits);
  const anomRate = a.anomalies / visits;
  const userPain = (a.userDisabled || 0) * 400 + (a.userFilter || 0) * 250;
  const errScore = Math.min(a.errors || 0, 5) * 300;
  const anomScore = a.anomalies > 0
    ? 200 + anomRate * 500 + Math.min(a.anomalies, 20) * 15
    : 0;
  const perfScore = a.avgInitMs * 3 + Math.min(a.maxInitMs, 400) * 0.4 + Math.min(a.maxUpdateMs || 0, 300) * 1.5;
  return userPain + errScore + anomScore + perfScore;
}

/**
 * Build a human- and LLM-friendly diagnostic summary report for the Options UI & JSON export.
 * Accepts either a numeric `topN` (backwards-compatible) or `{ topN, version, since }`.
 */
export function buildTelemetryReport(state, opts = 12) {
  const topN = typeof opts === 'number' ? opts : (posInt(opts && opts.topN) || 12);
  const filterVersion = typeof opts === 'object' && opts && opts.version ? String(opts.version).trim() : '';
  const filterSince = typeof opts === 'object' && opts && Number.isFinite(opts.since) ? opts.since : 0;

  const t = state.totals;
  const avgInitMs = t.visits > 0 ? round2(t.sumInitMs / t.visits) : 0;
  const activeAvgInitMs = t.active > 0 && t.activeSumInitMs > 0 ? round2(t.activeSumInitMs / t.active) : 0;
  const p50InitMs = estimatePercentile(t.initBuckets, 0.5);
  const p95InitMs = estimatePercentile(t.initBuckets, 0.95);
  const cacheDenom = t.sheetsCacheable > 0 ? t.sheetsCacheable : t.sheetsTotal;
  const cacheHitPct = cacheDenom > 0 ? round2((t.sheetsCached / cacheDenom) * 100) : 0;

  let siteList = Object.entries(state.sites).map(([host, s]) => {
    const vAvg = s.visits > 0 ? round2(s.sumInitMs / s.visits) : 0;
    const activeAvg = s.activeVisits > 0 ? round2((s.activeSumInitMs || 0) / s.activeVisits) : 0;
    return {
      host,
      visits: s.visits,
      activeVisits: s.activeVisits || 0,
      lastSeen: s.lastSeen,
      lastVersion: s.lastVersion || '',
      lastStatus: s.lastStatus,
      lastReason: s.lastReason,
      avgInitMs: vAvg,
      maxInitMs: s.maxInitMs,
      activeAvgInitMs: activeAvg,
      activeMaxInitMs: s.activeMaxInitMs || 0,
      avgSheetsMs: s.visits > 0 ? round2(s.sumSheetsMs / s.visits) : 0,
      avgInlineMs: s.visits > 0 ? round2(s.sumInlineMs / s.visits) : 0,
      avgRemoteMs: s.visits > 0 ? round2((s.sumRemoteMs || 0) / s.visits) : 0,
      avgDeltaBytes: s.visits > 0 ? Math.round(s.sumDeltaBytes / s.visits) : 0,
      maxInlineTouched: s.maxInlineTouched,
      maxUpdateMs: s.maxUpdateMs || 0,
      totalUpdateMs: s.totalUpdateMs || 0,
      mutationPasses: s.mutationPasses || 0,
      cacheHitPct: (s.sheetsCacheable > 0 ? s.sheetsCacheable : s.sheetsTotal) > 0 ? round2((s.sheetsCached / (s.sheetsCacheable > 0 ? s.sheetsCacheable : s.sheetsTotal)) * 100) : 0,
      sheetsTotal: s.sheetsTotal || 0,
      sheetsCacheable: s.sheetsCacheable || 0,
      sheetsCached: s.sheetsCached || 0,
      sheetsCrossOrigin: s.sheetsCrossOrigin || 0,
      sheetsFailed: s.sheetsFailed,
      shadowRoots: s.shadowRoots || 0,
      iconsInverted: s.iconsInverted || 0,
      curtainTimeouts: s.curtainTimeouts,
      anomalies: s.anomalies,
      lastAnomalies: s.lastAnomalies || [],
      errors: s.errors,
      userDisabled: s.userDisabled || 0,
      userFilter: s.userFilter || 0,
    };
  });

  if (filterVersion) {
    siteList = siteList.filter((s) => s.lastVersion === filterVersion);
  }
  if (filterSince > 0) {
    siteList = siteList.filter((s) => s.lastSeen >= filterSince);
  }

  // Rank problem/slow sites by real user & perf impact (user overrides, errors, anomaly rate, active avg init, update spikes)
  const slowestSites = siteList
    .slice()
    .sort((a, b) => siteImpactScore(b) - siteImpactScore(a))
    .slice(0, topN);

  let recentErrors = state.recentErrors.slice();
  let recentVisits = state.recent.slice();
  if (filterVersion) {
    recentErrors = recentErrors.filter((e) => e.v === filterVersion);
    recentVisits = recentVisits.filter((r) => r.v === filterVersion);
  }
  if (filterSince > 0) {
    recentErrors = recentErrors.filter((e) => (e.ts || 0) >= filterSince);
    recentVisits = recentVisits.filter((r) => (r.ts || 0) >= filterSince);
  }

  const hasFilter = Boolean(filterVersion || filterSince > 0);
  let summary;
  if (hasFilter) {
    let fVisits = 0, fActive = 0, fNativeDark = 0, fDisabled = 0, fFilter = 0;
    let fSumInit = 0, fMaxInit = 0, fActiveSumInit = 0, fActiveMaxInit = 0;
    let fMaxUpdate = 0, fUserDisabled = 0, fUserFilter = 0;
    let fSheetsTotal = 0, fSheetsCacheable = 0, fSheetsCached = 0, fSheetsXOrigin = 0;
    let fAnomalies = 0, fErrors = 0, fRemoteFailed = 0, fCurtainTimeouts = 0;
    let fShadowRoots = 0, fIconsInverted = 0, fSumRemote = 0;
    const fBuckets = [0, 0, 0, 0, 0, 0, 0];
    for (const s of siteList) {
      fVisits += s.visits;
      fActive += s.activeVisits;
      if (s.lastStatus === 'paused-native-dark') fNativeDark += Math.max(0, s.visits - s.activeVisits);
      else fDisabled += Math.max(0, s.visits - s.activeVisits);
      fSumInit += s.avgInitMs * s.visits;
      if (s.maxInitMs > fMaxInit) fMaxInit = s.maxInitMs;
      fActiveSumInit += s.activeAvgInitMs * s.activeVisits;
      if (s.activeMaxInitMs > fActiveMaxInit) fActiveMaxInit = s.activeMaxInitMs;
      if (s.maxUpdateMs > fMaxUpdate) fMaxUpdate = s.maxUpdateMs;
      fUserDisabled += s.userDisabled;
      fUserFilter += s.userFilter;
      fSheetsTotal += s.sheetsTotal;
      fSheetsCacheable += s.sheetsCacheable || 0;
      fSheetsCached += s.sheetsCached;
      fSheetsXOrigin += s.sheetsCrossOrigin;
      fAnomalies += s.anomalies;
      fErrors += s.errors;
      fRemoteFailed += s.sheetsFailed;
      fCurtainTimeouts += s.curtainTimeouts;
      fShadowRoots += s.shadowRoots;
      fIconsInverted += s.iconsInverted;
      fSumRemote += s.avgRemoteMs * s.visits;
    }
    for (const r of recentVisits) {
      if (r.status === 'active') {
        if (r.mode === 'filter') fFilter += 1;
        fBuckets[bucketIndex(posNum(r.initMs))] += 1;
      }
    }
    summary = {
      filtered: true,
      visits: fVisits,
      uniqueSites: siteList.length,
      active: fActive,
      nativeDark: fNativeDark,
      disabled: fDisabled,
      filter: fFilter,
      avgInitMs: fVisits > 0 ? round2(fSumInit / fVisits) : 0,
      maxInitMs: fMaxInit,
      activeAvgInitMs: fActive > 0 ? round2(fActiveSumInit / fActive) : 0,
      activeMaxInitMs: fActiveMaxInit,
      p50InitMs: estimatePercentile(fBuckets, 0.5),
      p95InitMs: estimatePercentile(fBuckets, 0.95),
      avgRemoteMs: fVisits > 0 ? round2(fSumRemote / fVisits) : 0,
      postLoadUpdates: 0,
      maxUpdateMs: fMaxUpdate,
      userDisabled: fUserDisabled,
      userFilter: fUserFilter,
      cacheHitPct: (fSheetsCacheable > 0 ? fSheetsCacheable : fSheetsTotal) > 0 ? round2((fSheetsCached / (fSheetsCacheable > 0 ? fSheetsCacheable : fSheetsTotal)) * 100) : 0,
      anomalies: fAnomalies,
      errors: fErrors,
      remoteFailed: fRemoteFailed,
      curtainTimeouts: fCurtainTimeouts,
      sheetsCrossOrigin: fSheetsXOrigin,
      rulesScanned: 0,
      rulesRewritten: 0,
      rulesSkipped: 0,
      varsMapped: 0,
      shadowRoots: fShadowRoots,
      shadowSheetsReused: 0,
      iconsInverted: fIconsInverted,
    };
  } else {
    summary = {
      visits: t.visits,
      uniqueSites: siteList.length,
      active: t.active,
      nativeDark: t.nativeDark,
      disabled: t.disabled,
      filter: t.filter,
      avgInitMs,
      maxInitMs: t.maxInitMs,
      activeAvgInitMs,
      activeMaxInitMs: t.activeMaxInitMs || 0,
      p50InitMs,
      p95InitMs,
      avgRemoteMs: t.visits > 0 ? round2((t.sumRemoteMs || 0) / t.visits) : 0,
      postLoadUpdates: t.postLoadUpdates || 0,
      maxUpdateMs: t.maxUpdateMs || 0,
      userDisabled: t.userDisabled || 0,
      userFilter: t.userFilter || 0,
      cacheHitPct,
      anomalies: t.anomalies,
      errors: t.errors,
      remoteFailed: t.remoteFailed,
      curtainTimeouts: t.curtainTimeouts,
      sheetsCrossOrigin: t.sheetsCrossOrigin || 0,
      rulesScanned: t.rulesScanned || 0,
      rulesRewritten: t.rulesRewritten || 0,
      rulesSkipped: t.rulesSkipped || 0,
      varsMapped: t.varsMapped || 0,
      shadowRoots: t.shadowRoots || 0,
      shadowSheetsReused: t.shadowSheetsReused || 0,
      iconsInverted: t.iconsInverted || 0,
    };
  }

  return {
    version: state.version,
    lastVersion: state.lastVersion || '',
    startedAt: state.startedAt,
    updatedAt: state.updatedAt,
    summary,
    slowestSites,
    recentErrors: recentErrors.slice(-20).reverse(),
    recentVisits: recentVisits.slice(-25).reverse(),
  };
}
