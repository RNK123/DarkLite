// Background MV3 telemetry store wrapper: lazy hydration + debounced storage.local persistence.
import {
  TELEMETRY_STORE_KEY,
  createEmptyTelemetry,
  hydrateTelemetry,
  recordSample,
  buildTelemetryReport,
} from '../core/telemetry.js';
import { api } from './storage.js';

const FLUSH_DELAY_MS = 8000;

let state = null;
let loadPromise = null;
let flushTimer = 0;
let dirty = false;

function readLocalRaw() {
  return new Promise((resolve) => {
    const store = api && api.storage && api.storage.local;
    if (!store) return resolve(null);
    try {
      const p = store.get(TELEMETRY_STORE_KEY, (data) => {
        if (api.runtime && api.runtime.lastError) resolve(null);
        else resolve(data ? data[TELEMETRY_STORE_KEY] : null);
      });
      if (p && typeof p.then === 'function') {
        p.then((data) => resolve(data ? data[TELEMETRY_STORE_KEY] : null), () => resolve(null));
      }
    } catch {
      resolve(null);
    }
  });
}

function writeLocalRaw(payload) {
  return new Promise((resolve) => {
    const store = api && api.storage && api.storage.local;
    if (!store) return resolve();
    try {
      const p = store.set({ [TELEMETRY_STORE_KEY]: payload }, () => resolve());
      if (p && typeof p.then === 'function') p.then(resolve, resolve);
    } catch {
      resolve();
    }
  });
}

async function ensureLoaded() {
  if (state) return state;
  if (!loadPromise) {
    loadPromise = readLocalRaw().then((raw) => {
      state = hydrateTelemetry(raw);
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
  await writeLocalRaw(state);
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
  await writeLocalRaw(state);
  return buildTelemetryReport(state);
}
