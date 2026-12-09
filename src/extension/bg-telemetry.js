// Background MV3 telemetry store wrapper: lazy hydration + debounced storage.local persistence.
import {
  TELEMETRY_STORE_KEY,
  createEmptyTelemetry,
  hydrateTelemetry,
  recordSample,
  buildTelemetryReport,
} from '../core/telemetry.js';
import { storageGetKeys, storageSetObj } from './storage.js';

const FLUSH_DELAY_MS = 8000;

let state = null;
let loadPromise = null;
let flushTimer = 0;
let dirty = false;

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
  if (!state || !dirty) return;
  dirty = false;
  await storageSetObj({ [TELEMETRY_STORE_KEY]: state });
}

function scheduleFlush() {
  dirty = true;
  if (flushTimer) return;
  flushTimer = setTimeout(() => {
    flushTimer = 0;
    flushNow();
  }, FLUSH_DELAY_MS);
}

export async function ingestTelemetryEvent(rawSample) {
  const st = await ensureLoaded();
  const recorded = recordSample(st, rawSample);
  if (recorded) scheduleFlush();
  return Boolean(recorded);
}

export async function recordBackgroundError(phase, err) {
  const msg = String((err && err.message) || err || 'Unknown background error').slice(0, 160);
  return ingestTelemetryEvent({
    host: '_background',
    status: 'error',
    reason: String(phase || 'bg-error').slice(0, 48),
    errors: [{ phase: String(phase || 'background').slice(0, 32), msg }],
  });
}

export async function getTelemetryReport() {
  const st = await ensureLoaded();
  if (dirty) await flushNow();
  return buildTelemetryReport(st);
}

export async function clearTelemetry() {
  clearTimeout(flushTimer);
  flushTimer = 0;
  dirty = false;
  state = createEmptyTelemetry();
  loadPromise = Promise.resolve(state);
  await storageSetObj({ [TELEMETRY_STORE_KEY]: state });
  return buildTelemetryReport(state);
}
