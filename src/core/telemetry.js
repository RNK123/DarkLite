// Pure, zero-dependency local telemetry aggregator & anomaly detector for DarkLite.
// Decomposed into telemetry-model.js (model/constants/hydration) and telemetry-report.js (reporting).
import {
  TELEMETRY_VERSION,
  TELEMETRY_STORE_KEY,
  MAX_RECENT_VISITS,
  MAX_RECENT_ERRORS,
  MAX_SITES,
  ANOMALY_THRESHOLDS,
  INIT_BUCKET_EDGES,
  round2,
  shortStr,
  bucketIndex,
  createEmptyTelemetry,
  hydrateTelemetry,
  detectAnomalies,
  normalizeSample,
} from './telemetry-model.js';
import { buildTelemetryReport } from './telemetry-report.js';

export {
  TELEMETRY_VERSION,
  TELEMETRY_STORE_KEY,
  MAX_RECENT_VISITS,
  MAX_RECENT_ERRORS,
  MAX_SITES,
  createEmptyTelemetry,
  hydrateTelemetry,
  detectAnomalies,
  normalizeSample,
  buildTelemetryReport,
};

const siteCounts = new WeakMap();

function getOrCreateSite(state, host) {
  let site = state.sites[host];
  const isNewHost = !site;
  if (!site) {
    site = {
      visits: 0,
      activeVisits: 0,
      lastSeen: 0,
      lastVersion: '',
      lastStatus: '',
      lastReason: '',
      lastMode: '',
      sumInitMs: 0,
      maxInitMs: 0,
      activeSumInitMs: 0,
      activeMaxInitMs: 0,
      sumSheetsMs: 0,
      sumInlineMs: 0,
      sumRemoteMs: 0,
      sumDeltaBytes: 0,
      maxInlineTouched: 0,
      maxUpdateMs: 0,
      totalUpdateMs: 0,
      mutationPasses: 0,
      sheetsTotal: 0,
      sheetsCacheable: 0,
      sheetsCached: 0,
      sheetsCrossOrigin: 0,
      sheetsFailed: 0,
      shadowRoots: 0,
      iconsInverted: 0,
      curtainTimeouts: 0,
      anomalies: 0,
      lastAnomalies: [],
      errors: 0,
      userDisabled: 0,
      userFilter: 0,
    };
  } else {
    // Refresh insertion order for O(1) LRU eviction
    delete state.sites[host];
  }
  state.sites[host] = site;
  if (isNewHost) {
    let count = siteCounts.get(state);
    if (count === undefined) {
      count = Object.keys(state.sites).length;
    } else {
      count += 1;
    }
    if (count > MAX_SITES) {
      const hostKeys = Object.keys(state.sites);
      const excess = Math.min(count - MAX_SITES, hostKeys.length);
      for (let i = 0; i < excess; i++) {
        delete state.sites[hostKeys[i]];
      }
      count = hostKeys.length - excess;
    }
    siteCounts.set(state, count);
  }
  return site;
}

function mergeTags(existing, incoming, cap = 6) {
  const out = Array.isArray(existing) ? existing.slice() : [];
  for (let i = 0; i < incoming.length; i++) {
    const tag = incoming[i];
    if (tag && !out.includes(tag)) out.push(tag);
  }
  return out.slice(-cap);
}

/**
 * Record one normalized visit sample into the telemetry state (in-place, O(1) amortized).
 */
export function recordSample(state, rawSample, now = Date.now()) {
  const sample = normalizeSample(rawSample, now);
  if (!sample) return null;

  state.updatedAt = now;
  if (sample.v) state.lastVersion = sample.v;
  const t = state.totals;
  if (!Array.isArray(t.initBuckets) || t.initBuckets.length !== INIT_BUCKET_EDGES.length) {
    t.initBuckets = [0, 0, 0, 0, 0, 0, 0];
  }
  t.visits += 1;
  if (sample.status === 'active') {
    t.active += 1;
    if (sample.mode === 'filter') t.filter += 1;
    t.activeSumInitMs = round2((t.activeSumInitMs || 0) + sample.initMs);
    if (sample.initMs > (t.activeMaxInitMs || 0)) t.activeMaxInitMs = sample.initMs;
    t.initBuckets[bucketIndex(sample.initMs)] += 1;
  } else if (sample.status === 'paused-native-dark') {
    t.nativeDark += 1;
  } else {
    t.disabled += 1;
  }
  if (sample.anomalies.length > 0) t.anomalies += 1;
  if (sample.errors.length > 0) t.errors += sample.errors.length;
  if (sample.sheetsFailed > 0) t.remoteFailed += sample.sheetsFailed;
  if (sample.curtainTimedOut) t.curtainTimeouts += 1;
  t.sumInitMs = round2(t.sumInitMs + sample.initMs);
  if (sample.initMs > t.maxInitMs) t.maxInitMs = sample.initMs;
  if (sample.maxUpdateMs > (t.maxUpdateMs || 0)) t.maxUpdateMs = sample.maxUpdateMs;
  t.sheetsTotal += sample.sheetsTotal;
  t.sheetsCacheable = (t.sheetsCacheable || 0) + sample.sheetsCacheable;
  t.sheetsCached += sample.sheetsCached;
  t.sheetsCrossOrigin = (t.sheetsCrossOrigin || 0) + sample.sheetsCrossOrigin;
  t.sumRemoteMs = round2((t.sumRemoteMs || 0) + sample.remoteMs);
  t.rulesScanned = (t.rulesScanned || 0) + sample.rulesScanned;
  t.rulesRewritten = (t.rulesRewritten || 0) + sample.rulesRewritten;
  t.rulesSkipped = (t.rulesSkipped || 0) + sample.rulesSkipped;
  t.varsMapped = (t.varsMapped || 0) + sample.varsMapped;
  t.shadowRoots = (t.shadowRoots || 0) + sample.shadowRoots;
  t.shadowSheetsReused = (t.shadowSheetsReused || 0) + sample.shadowSheetsReused;
  t.iconsInverted = (t.iconsInverted || 0) + sample.iconsInverted;

  // Update per-site aggregate (LRU by lastSeen)
  const site = getOrCreateSite(state, sample.host);
  site.visits += 1;
  site.lastSeen = sample.ts;
  if (sample.v) site.lastVersion = sample.v;
  site.lastStatus = sample.status;
  site.lastReason = sample.reason;
  site.lastMode = sample.mode;
  site.sumInitMs = round2(site.sumInitMs + sample.initMs);
  if (sample.initMs > site.maxInitMs) site.maxInitMs = sample.initMs;
  if (sample.status === 'active') {
    site.activeVisits = (site.activeVisits || 0) + 1;
    site.activeSumInitMs = round2((site.activeSumInitMs || 0) + sample.initMs);
    if (sample.initMs > (site.activeMaxInitMs || 0)) site.activeMaxInitMs = sample.initMs;
  }
  site.sumSheetsMs = round2(site.sumSheetsMs + sample.sheetsMs);
  site.sumInlineMs = round2(site.sumInlineMs + sample.inlineMs);
  site.sumRemoteMs = round2((site.sumRemoteMs || 0) + sample.remoteMs);
  site.sumDeltaBytes += sample.deltaBytes;
  if (sample.inlineTouched > site.maxInlineTouched) site.maxInlineTouched = sample.inlineTouched;
  if (sample.maxUpdateMs > (site.maxUpdateMs || 0)) site.maxUpdateMs = sample.maxUpdateMs;
  site.totalUpdateMs = round2((site.totalUpdateMs || 0) + sample.totalUpdateMs);
  site.mutationPasses = (site.mutationPasses || 0) + sample.mutationPasses;
  site.sheetsTotal += sample.sheetsTotal;
  site.sheetsCacheable = (site.sheetsCacheable || 0) + sample.sheetsCacheable;
  site.sheetsCached += sample.sheetsCached;
  site.sheetsCrossOrigin = (site.sheetsCrossOrigin || 0) + sample.sheetsCrossOrigin;
  site.sheetsFailed += sample.sheetsFailed;
  site.shadowRoots = (site.shadowRoots || 0) + sample.shadowRoots;
  site.iconsInverted = (site.iconsInverted || 0) + sample.iconsInverted;
  if (sample.curtainTimedOut) site.curtainTimeouts += 1;
  if (sample.anomalies.length > 0) {
    site.anomalies += 1;
    site.lastAnomalies = sample.anomalies.slice(0, 6);
  }
  site.errors += sample.errors.length;

  // Push compact recent visit
  state.recent.push({
    ts: sample.ts,
    v: sample.v,
    host: sample.host,
    status: sample.status,
    reason: sample.reason,
    mode: sample.mode,
    initMs: sample.initMs,
    sheetsMs: sample.sheetsMs,
    inlineMs: sample.inlineMs,
    remoteMs: sample.remoteMs,
    maxUpdateMs: sample.maxUpdateMs,
    totalUpdateMs: sample.totalUpdateMs,
    mutationPasses: sample.mutationPasses,
    sheetsTotal: sample.sheetsTotal,
    sheetsCacheable: sample.sheetsCacheable,
    sheetsCached: sample.sheetsCached,
    sheetsFailed: sample.sheetsFailed,
    inlineTouched: sample.inlineTouched,
    deltaBytes: sample.deltaBytes,
    curtainTimedOut: sample.curtainTimedOut,
    anomalies: sample.anomalies,
  });
  if (state.recent.length > MAX_RECENT_VISITS) {
    state.recent.splice(0, state.recent.length - MAX_RECENT_VISITS);
  }

  // Push recent errors
  for (let i = 0; i < sample.errors.length; i++) {
    const e = sample.errors[i];
    state.recentErrors.push({
      ts: sample.ts,
      v: sample.v,
      host: sample.host,
      phase: e.phase,
      msg: e.msg,
    });
  }
  if (state.recentErrors.length > MAX_RECENT_ERRORS) {
    state.recentErrors.splice(0, state.recentErrors.length - MAX_RECENT_ERRORS);
  }

  return sample;
}

/**
 * Record post-load mutation/SPA activity delta for an already-counted visit (does NOT inflate visits).
 */
export function recordPostLoadUpdate(state, rawUpdate, now = Date.now()) {
  const sample = normalizeSample(rawUpdate, now);
  if (!sample) return null;

  state.updatedAt = now;
  if (sample.v) state.lastVersion = sample.v;
  const t = state.totals;
  t.postLoadUpdates = (t.postLoadUpdates || 0) + 1;
  if (sample.maxUpdateMs > (t.maxUpdateMs || 0)) t.maxUpdateMs = sample.maxUpdateMs;
  if (sample.errors.length > 0) t.errors += sample.errors.length;
  if (sample.sheetsFailed > 0) t.remoteFailed += sample.sheetsFailed;

  const postAnomalies = [];
  if (sample.maxUpdateMs >= ANOMALY_THRESHOLDS.slowUpdateMs) postAnomalies.push('slow-update');
  if (sample.totalUpdateMs >= ANOMALY_THRESHOLDS.heavyMutationsMs) postAnomalies.push('heavy-mutations');
  if (sample.inlineTouched >= ANOMALY_THRESHOLDS.heavyInlineCount) postAnomalies.push('heavy-inline');
  if (sample.sheetsFailed > 0) postAnomalies.push('cors-fail');
  if (sample.errors.length > 0) postAnomalies.push('runtime-error');
  if (postAnomalies.length > 0) t.anomalies += 1;

  const site = getOrCreateSite(state, sample.host);
  site.lastSeen = sample.ts;
  if (sample.v) site.lastVersion = sample.v;
  if (sample.maxUpdateMs > (site.maxUpdateMs || 0)) site.maxUpdateMs = sample.maxUpdateMs;
  site.totalUpdateMs = round2((site.totalUpdateMs || 0) + sample.totalUpdateMs);
  site.mutationPasses = (site.mutationPasses || 0) + sample.mutationPasses;
  if (sample.inlineTouched > site.maxInlineTouched) site.maxInlineTouched = sample.inlineTouched;
  site.sheetsFailed += sample.sheetsFailed;
  site.errors += sample.errors.length;
  if (postAnomalies.length > 0) {
    site.anomalies += 1;
    site.lastAnomalies = mergeTags(site.lastAnomalies, postAnomalies);
  }

  for (let i = 0; i < sample.errors.length; i++) {
    const e = sample.errors[i];
    state.recentErrors.push({
      ts: sample.ts,
      v: sample.v,
      host: sample.host,
      phase: e.phase,
      msg: e.msg,
    });
  }
  if (state.recentErrors.length > MAX_RECENT_ERRORS) {
    state.recentErrors.splice(0, state.recentErrors.length - MAX_RECENT_ERRORS);
  }

  return { ...sample, anomalies: postAnomalies };
}

/**
 * Record a UX quality signal when the user manually disables a site or switches it to filter mode.
 */
export function recordUserSignal(state, rawHost, action, v = '', now = Date.now()) {
  const host = shortStr(String(rawHost || '').toLowerCase().trim(), 120);
  if (!host || (action !== 'user-disabled' && action !== 'user-filter')) return false;

  state.updatedAt = now;
  const ver = shortStr(String(v || ''), 24);
  if (ver) state.lastVersion = ver;
  const t = state.totals;
  const site = getOrCreateSite(state, host);
  site.lastSeen = now;
  if (ver) site.lastVersion = ver;
  if (action === 'user-disabled') {
    t.userDisabled = (t.userDisabled || 0) + 1;
    site.userDisabled = (site.userDisabled || 0) + 1;
  } else {
    t.userFilter = (t.userFilter || 0) + 1;
    site.userFilter = (site.userFilter || 0) + 1;
  }
  site.lastAnomalies = mergeTags(site.lastAnomalies, [action]);
  return true;
}
