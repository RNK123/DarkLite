// Background MV3 telemetry store wrapper: lazy hydration + debounced storage.local persistence.
import {
  TELEMETRY_STORE_KEY,
  createEmptyTelemetry,
  hydrateTelemetry,
  recordSample,
  recordPostLoadUpdate,
  recordUserSignal,
  buildTelemetryReport,
} from '../core/telemetry.js';
import { api, getExtVersion, storageGetKeys, storageSetObj } from './storage.js';

const FLUSH_DELAY_MS = 5000;
const FLUSH_BATCH_SIZE = 8;

let state = null;
let loadPromise = null;
let flushTimer = 0;
let dirty = false;
const URGENT_FLUSH_DELAY_MS = 750;
let pendingNormalWrites = 0;
let urgentFlushPending = false;
let inFlightFlush = null;

function isUrgentSample(sample) {
  if (!sample || typeof sample !== 'object') return false;
  if (sample.status === 'error') return true;
  if (Array.isArray(sample.errors) && sample.errors.length > 0) return true;
  const m = sample.metrics;
  if (m && (m.curtainTimedOut || m.sheetsFailed > 0 || m.initMs >= 120 || m.maxUpdateMs >= 50 || m.totalUpdateMs >= 250)) {
    return true;
  }
  return false;
}

async function ensureLoaded() {
  if (state) return state;
  if (!loadPromise) {
    loadPromise = storageGetKeys(TELEMETRY_STORE_KEY).then((d) => {
      state = hydrateTelemetry(d ? d[TELEMETRY_STORE_KEY] : null);
      return state;
    });
  }
  return loadPromise;
}

async function flushNow() {
  clearTimeout(flushTimer);
  flushTimer = 0;
  urgentFlushPending = false;
  if (inFlightFlush) {
    await inFlightFlush;
  }
  if (!state || !dirty) return;
  const batchNormalWrites = pendingNormalWrites;
  dirty = false;
  pendingNormalWrites = 0;
  const p = storageSetObj({ [TELEMETRY_STORE_KEY]: state })
    .then(
      (ok) => {
        if (!ok) {
          dirty = true;
          pendingNormalWrites += batchNormalWrites;
        }
        return Boolean(ok);
      },
      () => {
        dirty = true;
        pendingNormalWrites += batchNormalWrites;
        return false;
      },
    )
    .finally(() => {
      if (inFlightFlush === p) inFlightFlush = null;
      if (dirty && !flushTimer) {
        flushTimer = setTimeout(() => {
          flushTimer = 0;
          urgentFlushPending = false;
          flushNow();
        }, URGENT_FLUSH_DELAY_MS);
        urgentFlushPending = true;
      }
    });
  inFlightFlush = p;
  await p;
}

function scheduleFlush(urgent = false) {
  dirty = true;
  if (urgent) {
    if (!inFlightFlush) {
      flushNow();
      return;
    }
    if (flushTimer && urgentFlushPending) return;
    if (flushTimer) {
      clearTimeout(flushTimer);
      flushTimer = 0;
    }
    urgentFlushPending = true;
    flushTimer = setTimeout(() => {
      flushTimer = 0;
      urgentFlushPending = false;
      flushNow();
    }, Math.min(URGENT_FLUSH_DELAY_MS, 100));
    return;
  }
  pendingNormalWrites++;
  if (pendingNormalWrites >= FLUSH_BATCH_SIZE) {
    flushNow();
    return;
  }
  if (flushTimer) return;
  flushTimer = setTimeout(() => {
    flushTimer = 0;
    flushNow();
  }, FLUSH_DELAY_MS);
}

export async function ingestTelemetryEvent(rawSample) {
  const st = await ensureLoaded();
  const sampleWithVer = (rawSample && typeof rawSample === 'object' && !rawSample.v)
    ? { ...rawSample, v: getExtVersion() }
    : rawSample;
  const recorded = recordSample(st, sampleWithVer);
  if (recorded) scheduleFlush(isUrgentSample(sampleWithVer));
  return Boolean(recorded);
}

export async function ingestTelemetryUpdate(rawUpdate) {
  const st = await ensureLoaded();
  const updateWithVer = (rawUpdate && typeof rawUpdate === 'object' && !rawUpdate.v)
    ? { ...rawUpdate, v: getExtVersion() }
    : rawUpdate;
  const recorded = recordPostLoadUpdate(st, updateWithVer);
  if (recorded) scheduleFlush(isUrgentSample(updateWithVer));
  return Boolean(recorded);
}

async function recordUserTelemetrySignal(host, action) {
  const st = await ensureLoaded();
  const ok = recordUserSignal(st, host, action, getExtVersion());
  if (ok) scheduleFlush(true);
  return ok;
}

export function trackConfigUserSignals(prev, next) {
  if (!prev || !next) return;
  try {
    const prevExcl = new Set(Array.isArray(prev.excludedSites) ? prev.excludedSites : []);
    const nextExcl = Array.isArray(next.excludedSites) ? next.excludedSites : [];
    for (let i = 0; i < nextExcl.length; i++) {
      const h = nextExcl[i];
      if (h && !prevExcl.has(h)) recordUserTelemetrySignal(h, 'user-disabled').catch(() => {});
    }
    const prevOv = prev.siteOverrides || {};
    const nextOv = next.siteOverrides || {};
    for (const [h, ov] of Object.entries(nextOv)) {
      if (!h || !ov) continue;
      const p = prevOv[h];
      if (ov.enabled === false && (!p || p.enabled !== false)) {
        recordUserTelemetrySignal(h, 'user-disabled').catch(() => {});
      }
      if (ov.mode === 'filter' && (!p || p.mode !== 'filter')) {
        recordUserTelemetrySignal(h, 'user-filter').catch(() => {});
      }
    }
  } catch {}
}

export async function recordBackgroundError(phase, err) {
  const msg = String((err && err.message) || err || 'Unknown background error').slice(0, 160);
  const ok = await ingestTelemetryEvent({
    host: '_background',
    v: getExtVersion(),
    status: 'error',
    reason: String(phase || 'bg-error').slice(0, 48),
    errors: [{ phase: String(phase || 'background').slice(0, 32), msg }],
  });
  if (ok) await flushNow();
  return ok;
}

export async function getTelemetryReport() {
  const st = await ensureLoaded();
  if (inFlightFlush) await inFlightFlush;
  if (dirty) await flushNow();
  return buildTelemetryReport(st);
}

export async function flushTelemetryNow() {
  if (inFlightFlush) await inFlightFlush;
  if (!state || !dirty) return;
  await flushNow();
}

export async function clearTelemetry() {
  clearTimeout(flushTimer);
  flushTimer = 0;
  if (inFlightFlush) await inFlightFlush;
  dirty = false;
  pendingNormalWrites = 0;
  state = createEmptyTelemetry();
  loadPromise = Promise.resolve(state);
  await storageSetObj({ [TELEMETRY_STORE_KEY]: state });
  return buildTelemetryReport(state);
}
