// Pure, zero-dependency local telemetry aggregator & anomaly detector for DarkLite.
// Runs in the background worker with tightly bounded RAM/storage (ring buffers + LRU host map).

export const TELEMETRY_VERSION = 1;
export const TELEMETRY_STORE_KEY = 'darklite_telemetry_v1';

export const MAX_RECENT_VISITS = 120;
export const MAX_RECENT_ERRORS = 50;
export const MAX_SITES = 150;

const siteCounts = new WeakMap();

const ANOMALY_THRESHOLDS = Object.freeze({
  slowInitMs: 50,
  slowInlineMs: 30,
  slowUpdateMs: 50,
  heavyMutationsMs: 250,
  heavyInlineCount: 1500,
  largeDeltaBytes: 250 * 1024,
});

// Fixed histogram upper bounds (ms) for active-visit initMs p50/p95 estimation
const INIT_BUCKET_EDGES = Object.freeze([5, 15, 30, 50, 100, 200, Infinity]);

function bucketIndex(ms) {
  for (let i = 0; i < INIT_BUCKET_EDGES.length; i++) {
    if (ms < INIT_BUCKET_EDGES[i]) return i;
  }
  return INIT_BUCKET_EDGES.length - 1;
}

function estimatePercentile(buckets, q) {
  if (!Array.isArray(buckets) || buckets.length !== INIT_BUCKET_EDGES.length) return 0;
  let total = 0;
  for (let i = 0; i < buckets.length; i++) total += posInt(buckets[i]);
  if (total === 0) return 0;
  const target = Math.ceil(total * q);
  let cum = 0;
  for (let i = 0; i < buckets.length; i++) {
    cum += posInt(buckets[i]);
    if (cum >= target) {
      const hi = INIT_BUCKET_EDGES[i];
      if (!Number.isFinite(hi)) return 200;
      const lo = i === 0 ? 0 : INIT_BUCKET_EDGES[i - 1];
      return round2((lo + hi) / 2);
    }
  }
  return 200;
}

function round2(n) {
  return Number.isFinite(n) ? Math.round(n * 100) / 100 : 0;
}

function posInt(n) {
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

function posNum(n) {
  return Number.isFinite(n) && n > 0 ? round2(n) : 0;
}

function shortStr(v, max = 120) {
  if (typeof v !== 'string') return '';
  return v.length > max ? v.slice(0, max) : v;
}

/**
 * Create a fresh, empty telemetry state.
 */
export function createEmptyTelemetry(now = Date.now()) {
  return {
    version: TELEMETRY_VERSION,
    startedAt: now,
    updatedAt: now,
    lastVersion: '',
    totals: {
      visits: 0,
      active: 0,
      nativeDark: 0,
      disabled: 0,
      filter: 0,
      anomalies: 0,
      errors: 0,
      remoteFailed: 0,
      curtainTimeouts: 0,
      sumInitMs: 0,
      maxInitMs: 0,
      activeSumInitMs: 0,
      activeMaxInitMs: 0,
      initBuckets: [0, 0, 0, 0, 0, 0, 0],
      postLoadUpdates: 0,
      maxUpdateMs: 0,
      userDisabled: 0,
      userFilter: 0,
      sheetsTotal: 0,
      sheetsCacheable: 0,
      sheetsCached: 0,
      sheetsCrossOrigin: 0,
      sumRemoteMs: 0,
      rulesScanned: 0,
      rulesRewritten: 0,
      rulesSkipped: 0,
      varsMapped: 0,
      shadowRoots: 0,
      shadowSheetsReused: 0,
      iconsInverted: 0,
    },
    sites: {},
    recent: [],
    recentErrors: [],
  };
}

/**
 * Sanitize/hydrate persisted telemetry state safely.
 */
export function hydrateTelemetry(raw, now = Date.now()) {
  const base = createEmptyTelemetry(now);
  if (!raw || typeof raw !== 'object' || raw.version !== TELEMETRY_VERSION) return base;
  base.startedAt = posInt(raw.startedAt) || now;
  base.updatedAt = posInt(raw.updatedAt) || now;
  base.lastVersion = shortStr(String(raw.lastVersion || ''), 24);
  if (raw.totals && typeof raw.totals === 'object') {
    for (const k of Object.keys(base.totals)) {
      const v = raw.totals[k];
      if (k === 'initBuckets') {
        if (Array.isArray(v) && v.length === INIT_BUCKET_EDGES.length) {
          base.totals.initBuckets = v.map((n) => posInt(n));
        }
      } else if (Number.isFinite(v) && v >= 0) {
        base.totals[k] = v;
      }
    }
  }
  if (raw.sites && typeof raw.sites === 'object') {
    const entries = Object.entries(raw.sites)
      .sort((a, b) => (Number(b[1]?.lastSeen) || 0) - (Number(a[1]?.lastSeen) || 0))
      .slice(0, MAX_SITES);
    for (const [host, st] of entries) {
      if (host && st && typeof st === 'object') {
        base.sites[host] = {
          visits: posInt(st.visits),
          activeVisits: posInt(st.activeVisits),
          lastSeen: posInt(st.lastSeen),
          lastVersion: shortStr(String(st.lastVersion || ''), 24),
          lastStatus: shortStr(String(st.lastStatus || ''), 32),
          lastReason: shortStr(String(st.lastReason || ''), 48),
          lastMode: shortStr(String(st.lastMode || ''), 16),
          sumInitMs: posNum(st.sumInitMs),
          maxInitMs: posNum(st.maxInitMs),
          activeSumInitMs: posNum(st.activeSumInitMs),
          activeMaxInitMs: posNum(st.activeMaxInitMs),
          sumSheetsMs: posNum(st.sumSheetsMs),
          sumInlineMs: posNum(st.sumInlineMs),
          sumRemoteMs: posNum(st.sumRemoteMs),
          sumDeltaBytes: posInt(st.sumDeltaBytes),
          maxInlineTouched: posInt(st.maxInlineTouched),
          maxUpdateMs: posNum(st.maxUpdateMs),
          totalUpdateMs: posNum(st.totalUpdateMs),
          mutationPasses: posInt(st.mutationPasses),
          sheetsTotal: posInt(st.sheetsTotal),
          sheetsCacheable: posInt(st.sheetsCacheable),
          sheetsCached: posInt(st.sheetsCached),
          sheetsCrossOrigin: posInt(st.sheetsCrossOrigin),
          sheetsFailed: posInt(st.sheetsFailed),
          shadowRoots: posInt(st.shadowRoots),
          iconsInverted: posInt(st.iconsInverted),
          curtainTimeouts: posInt(st.curtainTimeouts),
          anomalies: posInt(st.anomalies),
          lastAnomalies: Array.isArray(st.lastAnomalies) ? st.lastAnomalies.slice(0, 6) : [],
          errors: posInt(st.errors),
          userDisabled: posInt(st.userDisabled),
          userFilter: posInt(st.userFilter),
        };
      }
    }
  }
  if (Array.isArray(raw.recent)) {
    base.recent = raw.recent.slice(-MAX_RECENT_VISITS);
  }
  if (Array.isArray(raw.recentErrors)) {
    base.recentErrors = raw.recentErrors.slice(-MAX_RECENT_ERRORS);
  }
  return base;
}

/**
 * Automatically tag performance or functional anomalies on a visit sample.
 */
export function detectAnomalies(sample) {
  const tags = [];
  if (sample.initMs >= ANOMALY_THRESHOLDS.slowInitMs) tags.push('slow-init');
  if (sample.inlineMs >= ANOMALY_THRESHOLDS.slowInlineMs) tags.push('slow-inline');
  if (sample.maxUpdateMs >= ANOMALY_THRESHOLDS.slowUpdateMs) tags.push('slow-update');
  if (sample.totalUpdateMs >= ANOMALY_THRESHOLDS.heavyMutationsMs) tags.push('heavy-mutations');
  if (sample.inlineTouched >= ANOMALY_THRESHOLDS.heavyInlineCount) tags.push('heavy-inline');
  if (sample.deltaBytes >= ANOMALY_THRESHOLDS.largeDeltaBytes) tags.push('large-delta');
  if (sample.sheetsFailed > 0) tags.push('cors-fail');
  if (sample.curtainTimedOut) tags.push('curtain-timeout');
  if (sample.errors.length > 0) tags.push('runtime-error');
  return tags;
}

/**
 * Normalize a raw telemetry sample sent from a content script.
 */
export function normalizeSample(raw, now = Date.now()) {
  if (!raw || typeof raw !== 'object') return null;
  const host = shortStr(String(raw.host || '').toLowerCase().trim(), 120);
  if (!host) return null;

  const m = (raw.metrics && typeof raw.metrics === 'object') ? raw.metrics : raw;
  const rawErrors = Array.isArray(raw.errors) ? raw.errors : (Array.isArray(m.errors) ? m.errors : []);
  const errors = [];
  for (let i = 0; i < rawErrors.length && errors.length < 5; i++) {
    const e = rawErrors[i];
    if (typeof e === 'string' && e) {
      errors.push({ phase: 'engine', msg: shortStr(e, 160) });
    } else if (e && typeof e === 'object' && e.msg) {
      errors.push({
        phase: shortStr(String(e.phase || 'engine'), 32),
        msg: shortStr(String(e.msg), 160),
      });
    }
  }

  const sample = {
    ts: posInt(raw.ts) || now,
    v: shortStr(String(raw.v || raw.extVersion || ''), 24),
    host,
    status: shortStr(String(raw.status || 'unknown'), 32),
    reason: shortStr(String(raw.reason || ''), 48),
    mode: shortStr(String(raw.mode || 'dynamic'), 16),
    initMs: posNum(m.initMs),
    lastUpdateMs: posNum(m.lastUpdateMs),
    maxUpdateMs: posNum(m.maxUpdateMs),
    totalUpdateMs: posNum(m.totalUpdateMs),
    mutationPasses: posInt(m.mutationPasses),
    sheetsMs: posNum(m.sheetsMs),
    inlineMs: posNum(m.inlineMs),
    remoteMs: posNum(m.remoteMs),
    sheetsTotal: posInt(m.sheetsTotal),
    sheetsCacheable: posInt(m.sheetsCacheable),
    sheetsCached: posInt(m.sheetsCached),
    sheetsCrossOrigin: posInt(m.sheetsCrossOrigin),
    sheetsFailed: posInt(m.sheetsFailed),
    rulesScanned: posInt(m.rulesScanned),
    rulesRewritten: posInt(m.rulesRewritten),
    rulesSkipped: posInt(m.rulesSkipped),
    varsMapped: posInt(m.varsMapped),
    shadowRoots: posInt(m.shadowRoots),
    shadowSheetsReused: posInt(m.shadowSheetsReused),
    inlineTouched: posInt(m.inlineTouched),
    iconsInverted: posInt(m.iconsInverted),
    deltaBytes: posInt(m.deltaBytes),
    curtainTimedOut: Boolean(m.curtainTimedOut),
    errors,
  };
  sample.anomalies = detectAnomalies(sample);
  return sample;
}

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
