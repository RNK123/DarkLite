// Shared Chromium/Firefox MV3 storage helper with optional `storage.sync` mirroring.
import { DEFAULT_CONFIG, mergeConfig } from '../core/config.js';

export const api = typeof browser !== 'undefined' ? browser : chrome;
export const STORAGE_KEY = 'darklite_config';
export const ND_STORE_KEY = 'darklite_nd_v2';
const SYNC_MAX_JSON_BYTES = 7600; // Safe margin below 8192-byte QUOTA_BYTES_PER_ITEM

export function storageGet(area = 'local') {
  return new Promise((resolve) => {
    const store = api && api.storage && api.storage[area];
    if (!store) return resolve(mergeConfig(DEFAULT_CONFIG));
    try {
      const res = store.get(STORAGE_KEY, (data) => {
        if (api.runtime && api.runtime.lastError) resolve(mergeConfig(DEFAULT_CONFIG));
        else resolve(mergeConfig(data && data[STORAGE_KEY]));
      });
      if (res && typeof res.then === 'function') {
        res.then(
          (data) => resolve(mergeConfig(data && data[STORAGE_KEY])),
          () => resolve(mergeConfig(DEFAULT_CONFIG))
        );
      }
    } catch {
      resolve(mergeConfig(DEFAULT_CONFIG));
    }
  });
}

export function storageGetRaw(area = 'local') {
  return new Promise((resolve) => {
    const store = api && api.storage && api.storage[area];
    if (!store) return resolve(null);
    try {
      const res = store.get(STORAGE_KEY, (data) => {
        if (api.runtime && api.runtime.lastError) resolve(null);
        else resolve((data && data[STORAGE_KEY]) || null);
      });
      if (res && typeof res.then === 'function') {
        res.then((data) => resolve((data && data[STORAGE_KEY]) || null), () => resolve(null));
      }
    } catch {
      resolve(null);
    }
  });
}

export function storageSetLocalOnly(cfg) {
  return new Promise((resolve) => {
    const store = api && api.storage && api.storage.local;
    if (!store) return resolve();
    try {
      const res = store.set({ [STORAGE_KEY]: cfg }, () => resolve());
      if (res && typeof res.then === 'function') res.then(resolve, resolve);
    } catch {
      resolve();
    }
  });
}

function storageSetSyncMirror(cfg) {
  return new Promise((resolve) => {
    const store = api && api.storage && api.storage.sync;
    if (!store || !cfg || !cfg.syncSettings) return resolve(false);
    try {
      const json = JSON.stringify(cfg);
      if (json.length > SYNC_MAX_JSON_BYTES) return resolve(false);
      const res = store.set({ [STORAGE_KEY]: cfg }, () => resolve(!(api.runtime && api.runtime.lastError)));
      if (res && typeof res.then === 'function') res.then(() => resolve(true), () => resolve(false));
    } catch {
      resolve(false);
    }
  });
}

export async function storageSet(cfg) {
  const clean = mergeConfig(cfg);
  await storageSetLocalOnly(clean);
  if (clean.syncSettings) {
    await storageSetSyncMirror(clean);
  }
}

export function sendRuntimeMessage(msg) {
  return new Promise((resolve) => {
    try {
      const p = api.runtime.sendMessage(msg, (resp) => {
        if (api.runtime && api.runtime.lastError) resolve(null);
        else resolve(resp ?? null);
      });
      if (p && typeof p.then === 'function') p.then((r) => resolve(r ?? null), () => resolve(null));
    } catch {
      resolve(null);
    }
  });
}
