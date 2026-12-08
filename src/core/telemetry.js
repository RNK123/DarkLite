// Pure, zero-dependency local telemetry aggregator & anomaly detector for DarkLite.
// Runs in the background worker with tightly bounded RAM/storage (ring buffers + LRU host map).

export const TELEMETRY_VERSION = 1;
export const TELEMETRY_STORE_KEY = 'darklite_telemetry_v1';

export const MAX_RECENT_VISITS = 120;
export const MAX_RECENT_ERRORS = 50;
export const MAX_SITES = 150;

export const ANOMALY_THRESHOLDS = Object.freeze({
  slowInitMs: 50,
  slowInlineMs: 30,
  heavyInlineCount: 1500,
  largeDeltaBytes: 250 * 1024,
});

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
      sheetsTotal: 0,
      sheetsCached: 0,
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
  if (raw.totals && typeof raw.totals === 'object') {
    for (const k of Object.keys(base.totals)) {
      const v = raw.totals[k];
      if (Number.isFinite(v) && v >= 0) base.totals[k] = v;
    }
  }
  if (raw.sites && typeof raw.sites === 'object') {
    const entries = Object.entries(raw.sites).slice(0, MAX_SITES);
    for (const [host, st] of entries) {
      if (host && st && typeof st === 'object') base.sites[host] = st;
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
    host,
    status: shortStr(String(raw.status || 'unknown'), 32),
    reason: shortStr(String(raw.reason || ''), 48),
    mode: shortStr(String(raw.mode || 'dynamic'), 16),
    initMs: posNum(m.initMs),
    lastUpdateMs: posNum(m.lastUpdateMs),
    sheetsMs: posNum(m.sheetsMs),
    inlineMs: posNum(m.inlineMs),
    remoteMs: posNum(m.remoteMs),
    sheetsTotal: posInt(m.sheetsTotal),
    sheetsCached: posInt(m.sheetsCached),
    sheetsCrossOrigin: posInt(m.sheetsCrossOrigin),
    sheetsFailed: posInt(m.sheetsFailed),
    rulesScanned: posInt(m.rulesScanned),
    rulesRewritten: posInt(m.rulesRewritten),
    rulesSkipped: posInt(m.rulesSkipped),
    varsMapped: posInt(m.varsMapped),
    shadowRoots: posInt(m.shadowRoots),
    inlineTouched: posInt(m.inlineTouched),
    iconsInverted: posInt(m.iconsInverted),
    deltaBytes: posInt(m.deltaBytes),
    curtainTimedOut: Boolean(m.curtainTimedOut),
    errors,
  };
  sample.anomalies = detectAnomalies(sample);
  return sample;
}

/**
 * Record one normalized visit sample into the telemetry state (in-place, O(1) amortized).
 */
export function recordSample(state, rawSample, now = Date.now()) {
  const sample = normalizeSample(rawSample, now);
  if (!sample) return null;

  state.updatedAt = now;
  const t = state.totals;
  t.visits += 1;
  if (sample.status === 'active') {
    t.active += 1;
    if (sample.mode === 'filter') t.filter += 1;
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
  t.sheetsTotal += sample.sheetsTotal;
  t.sheetsCached += sample.sheetsCached;

  // Update per-site aggregate (LRU by lastSeen)
  let site = state.sites[sample.host];
  if (!site) {
    site = {
      visits: 0,
      lastSeen: 0,
      lastStatus: '',
      lastReason: '',
      lastMode: '',
      sumInitMs: 0,
      maxInitMs: 0,
      sumSheetsMs: 0,
      sumInlineMs: 0,
      sumDeltaBytes: 0,
      maxInlineTouched: 0,
      sheetsTotal: 0,
      sheetsCached: 0,
      sheetsFailed: 0,
      curtainTimeouts: 0,
      anomalies: 0,
      lastAnomalies: [],
      errors: 0,
    };
  } else {
    // Refresh insertion order for O(1) LRU eviction
    delete state.sites[sample.host];
  }
  site.visits += 1;
  site.lastSeen = sample.ts;
  site.lastStatus = sample.status;
  site.lastReason = sample.reason;
  site.lastMode = sample.mode;
  site.sumInitMs = round2(site.sumInitMs + sample.initMs);
  if (sample.initMs > site.maxInitMs) site.maxInitMs = sample.initMs;
  site.sumSheetsMs = round2(site.sumSheetsMs + sample.sheetsMs);
  site.sumInlineMs = round2(site.sumInlineMs + sample.inlineMs);
  site.sumDeltaBytes += sample.deltaBytes;
  if (sample.inlineTouched > site.maxInlineTouched) site.maxInlineTouched = sample.inlineTouched;
  site.sheetsTotal += sample.sheetsTotal;
  site.sheetsCached += sample.sheetsCached;
  site.sheetsFailed += sample.sheetsFailed;
  if (sample.curtainTimedOut) site.curtainTimeouts += 1;
  if (sample.anomalies.length > 0) {
    site.anomalies += 1;
    site.lastAnomalies = sample.anomalies.slice(0, 5);
  }
  site.errors += sample.errors.length;
  state.sites[sample.host] = site;

  // Evict oldest host if over cap
  const hostKeys = Object.keys(state.sites);
  if (hostKeys.length > MAX_SITES) {
    for (let i = 0; i < hostKeys.length - MAX_SITES; i++) {
      delete state.sites[hostKeys[i]];
    }
  }

  // Push compact recent visit
  state.recent.push({
    ts: sample.ts,
    host: sample.host,
    status: sample.status,
    reason: sample.reason,
    mode: sample.mode,
    initMs: sample.initMs,
    sheetsMs: sample.sheetsMs,
    inlineMs: sample.inlineMs,
    remoteMs: sample.remoteMs,
    sheetsTotal: sample.sheetsTotal,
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
 * Build a human- and LLM-friendly diagnostic summary report for the Options UI & JSON export.
 */
export function buildTelemetryReport(state, topN = 12) {
  const t = state.totals;
  const avgInitMs = t.visits > 0 ? round2(t.sumInitMs / t.visits) : 0;
  const cacheHitPct = t.sheetsTotal > 0 ? round2((t.sheetsCached / t.sheetsTotal) * 100) : 0;

  const siteList = Object.entries(state.sites).map(([host, s]) => ({
    host,
    visits: s.visits,
    lastSeen: s.lastSeen,
    lastStatus: s.lastStatus,
    lastReason: s.lastReason,
    avgInitMs: s.visits > 0 ? round2(s.sumInitMs / s.visits) : 0,
    maxInitMs: s.maxInitMs,
    avgSheetsMs: s.visits > 0 ? round2(s.sumSheetsMs / s.visits) : 0,
    avgInlineMs: s.visits > 0 ? round2(s.sumInlineMs / s.visits) : 0,
    avgDeltaBytes: s.visits > 0 ? Math.round(s.sumDeltaBytes / s.visits) : 0,
    maxInlineTouched: s.maxInlineTouched,
    cacheHitPct: s.sheetsTotal > 0 ? round2((s.sheetsCached / s.sheetsTotal) * 100) : 0,
    sheetsFailed: s.sheetsFailed,
    curtainTimeouts: s.curtainTimeouts,
    anomalies: s.anomalies,
    lastAnomalies: s.lastAnomalies || [],
    errors: s.errors,
  }));

  // Rank problem/slow sites first: anomalies/errors first, then maxInitMs desc
  const slowestSites = siteList
    .slice()
    .sort((a, b) => {
      const scoreA = (a.anomalies > 0 || a.errors > 0 ? 1000 : 0) + a.maxInitMs;
      const scoreB = (b.anomalies > 0 || b.errors > 0 ? 1000 : 0) + b.maxInitMs;
      return scoreB - scoreA;
    })
    .slice(0, topN);

  return {
    version: state.version,
    startedAt: state.startedAt,
    updatedAt: state.updatedAt,
    summary: {
      visits: t.visits,
      uniqueSites: siteList.length,
      active: t.active,
      nativeDark: t.nativeDark,
      disabled: t.disabled,
      filter: t.filter,
      avgInitMs,
      maxInitMs: t.maxInitMs,
      cacheHitPct,
      anomalies: t.anomalies,
      errors: t.errors,
      remoteFailed: t.remoteFailed,
      curtainTimeouts: t.curtainTimeouts,
    },
    slowestSites,
    recentErrors: state.recentErrors.slice(-20).reverse(),
    recentVisits: state.recent.slice(-25).reverse(),
  };
}
