// Shared Chromium/Firefox MV3 storage helper with optional `storage.sync` mirroring.
import { mergeConfig } from '../core/config.js';

export const api = typeof browser !== 'undefined' ? browser : (typeof chrome !== 'undefined' ? chrome : null);
export const STORAGE_KEY = 'darklite_config';
export const ND_STORE_KEY = 'darklite_nd_v2';
const SYNC_MAX_JSON_BYTES = 7600; // Safe margin below 8192-byte QUOTA_BYTES_PER_ITEM

export function callWebExt(fn, ctx, fallback, ...args) {
  return new Promise((resolve) => {
    if (!fn || !ctx) return resolve(fallback);
    let settled = false;
    const done = (v) => { if (!settled) { settled = true; resolve(v); } };
    try {
      const res = fn.call(ctx, ...args, (data) => {
        done(api.runtime && api.runtime.lastError ? fallback : (data ?? fallback));
      });
      if (res && typeof res.then === 'function') res.then((d) => done(d ?? fallback), () => done(fallback));
    } catch {
      done(fallback);
    }
  });
}

export function storageGetKeys(keys, area = 'local') {
  const store = api && api.storage && api.storage[area];
  return callWebExt(store && store.get, store, null, keys);
}

export function storageSetObj(obj, area = 'local') {
  const store = api && api.storage && api.storage[area];
  if (!store || typeof store.set !== 'function') return Promise.resolve(false);
  return new Promise((resolve) => {
    let settled = false;
    const done = (ok) => { if (!settled) { settled = true; resolve(Boolean(ok)); } };
    try {
      const res = store.set(obj, () => {
        done(!(api.runtime && api.runtime.lastError));
      });
      if (res && typeof res.then === 'function') res.then(() => done(true), () => done(false));
    } catch {
      done(false);
    }
  });
}

export async function storageGet(area = 'local') {
  const data = await storageGetKeys(STORAGE_KEY, area);
  return mergeConfig(data && data[STORAGE_KEY]);
}

export async function storageGetRaw(area = 'local') {
  const data = await storageGetKeys(STORAGE_KEY, area);
  return (data && data[STORAGE_KEY]) || null;
}

export function storageSetLocalOnly(cfg) {
  return storageSetObj({ [STORAGE_KEY]: cfg }, 'local');
}

function storageSetSyncMirror(cfg) {
  if (!cfg || !cfg.syncSettings) return Promise.resolve(false);
  try {
    if (JSON.stringify(cfg).length > SYNC_MAX_JSON_BYTES) return Promise.resolve(false);
    return storageSetObj({ [STORAGE_KEY]: cfg }, 'sync');
  } catch {
    return Promise.resolve(false);
  }
}

export async function storageSet(cfg) {
  const clean = mergeConfig(cfg);
  await storageSetLocalOnly(clean);
  if (clean.syncSettings) await storageSetSyncMirror(clean);
}

export function sendRuntimeMessage(msg) {
  return callWebExt(api && api.runtime && api.runtime.sendMessage, api && api.runtime, null, msg);
}

export function getExtVersion() {
  try {
    return (api && api.runtime && typeof api.runtime.getManifest === 'function')
      ? String(api.runtime.getManifest().version || '')
      : '';
  } catch {
    return '';
  }
}

export function canonicalJson(val) {
  if (val === null || typeof val !== 'object') return JSON.stringify(val);
  if (Array.isArray(val)) return '[' + val.map(canonicalJson).join(',') + ']';
  const keys = Object.keys(val).sort();
  return '{' + keys.filter((k) => val[k] !== undefined).map((k) => JSON.stringify(k) + ':' + canonicalJson(val[k])).join(',') + '}';
}

export function shallowEqualArray(a, b) {
  if (a === b) return true;
  if (!Array.isArray(a) || !Array.isArray(b)) return false;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

export function shallowEqualObject(a, b) {
  if (a === b) return true;
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false;
  const ka = Object.keys(a);
  const kb = Object.keys(b);
  if (ka.length !== kb.length) return false;
  for (let i = 0; i < ka.length; i++) {
    const k = ka[i];
    if (!Object.prototype.hasOwnProperty.call(b, k) || a[k] !== b[k]) return false;
  }
  return true;
}

export function shallowEqualSchedule(a, b) {
  if (a === b) return true;
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false;
  return a.mode === b.mode && a.start === b.start && a.end === b.end;
}

export function shallowEqualSiteOverrides(a, b) {
  if (a === b) return true;
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false;
  const ka = Object.keys(a);
  const kb = Object.keys(b);
  if (ka.length !== kb.length) return false;
  for (let i = 0; i < ka.length; i++) {
    const k = ka[i];
    if (!Object.prototype.hasOwnProperty.call(b, k)) return false;
    if (!shallowEqualObject(a[k], b[k])) return false;
  }
  return true;
}

export function pickLang(cfgLang) {
  if (cfgLang === 'fr' || cfgLang === 'en') return cfgLang;
  const nav = (typeof navigator !== 'undefined' && navigator.language) || 'en';
  return nav.toLowerCase().startsWith('fr') ? 'fr' : 'en';
}
