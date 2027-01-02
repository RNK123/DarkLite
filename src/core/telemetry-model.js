// Telemetry data model, constants, hydration, normalization, and anomaly detection.

export const TELEMETRY_VERSION = 1;
export const TELEMETRY_STORE_KEY = 'darklite_telemetry_v1';

export const MAX_RECENT_VISITS = 120;
export const MAX_RECENT_ERRORS = 50;
export const MAX_SITES = 150;

export const ANOMALY_THRESHOLDS = Object.freeze({
  slowInitMs: 50,
  slowInlineMs: 30,
  slowUpdateMs: 50,
  heavyMutationsMs: 250,
  heavyInlineCount: 1500,
  largeDeltaBytes: 250 * 1024,
});

// Fixed histogram upper bounds (ms) for active-visit initMs p50/p95 estimation
export const INIT_BUCKET_EDGES = Object.freeze([5, 15, 30, 50, 100, 200, Infinity]);

export function round2(n) {
  return Number.isFinite(n) ? Math.round(n * 100) / 100 : 0;
}

export function posInt(n) {
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

export function posNum(n) {
  return Number.isFinite(n) && n > 0 ? round2(n) : 0;
}

export function shortStr(v, max = 120) {
  if (typeof v !== 'string') return '';
  return v.length > max ? v.slice(0, max) : v;
}

export function bucketIndex(ms) {
  for (let i = 0; i < INIT_BUCKET_EDGES.length; i++) {
    if (ms < INIT_BUCKET_EDGES[i]) return i;
  }
  return INIT_BUCKET_EDGES.length - 1;
}

export function estimatePercentile(buckets, q) {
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
