// DarkLite MV3 background GitHub Releases updater (Chromium & Firefox compatible).
// Uses ETag caching (`If-None-Match`) + `chrome.alarms` for zero-overhead update checks.

import {
  GITHUB_RELEASES_API,
  UPDATE_CHECK_INTERVAL_MIN,
  UPDATE_CHECK_TTL_MS,
  reconcileUpdateState,
  evaluateReleasePayload,
} from '../core/updater.js';
import { api, callWebExt, storageGetKeys, storageSetObj } from './storage.js';

export const UPDATE_ALARM_NAME = 'darklite_update_check';
export const UPDATE_STORAGE_KEY = 'darklite_update_state';
const FETCH_TIMEOUT_MS = 10000;

let inFlightCheck = null;

export function detectPlatform() {
  try {
    if (api && api.runtime && typeof api.runtime.getURL === 'function') {
      if (api.runtime.getURL('').startsWith('moz-extension://')) return 'firefox';
    }
  } catch {}
  return 'chromium';
}

export function getCurrentVersion() {
  try {
    const mf = api && api.runtime && typeof api.runtime.getManifest === 'function' ? api.runtime.getManifest() : null;
    if (mf && mf.version) return String(mf.version);
  } catch {}
  return '0.0.0';
}

export async function getUpdateState() {
  const data = await storageGetKeys(UPDATE_STORAGE_KEY, 'local');
  const raw = data && data[UPDATE_STORAGE_KEY];
  const state = reconcileUpdateState(raw, getCurrentVersion());
  state.platform = detectPlatform();
  return state;
}

async function saveUpdateState(state) {
  const copy = { ...state };
  delete copy.platform;
  await storageSetObj({ [UPDATE_STORAGE_KEY]: copy }, 'local');
  return { ...state, platform: detectPlatform() };
}

export async function dismissUpdate(version) {
  const cur = await getUpdateState();
  const target = typeof version === 'string' && version ? version : cur.latestVersion;
  const next = { ...cur, dismissedVersion: target || cur.dismissedVersion };
  return saveUpdateState(next);
}

export async function syncUpdateAlarm(cfg) {
  if (!api || !api.alarms) return;
  const enabled = !cfg || cfg.autoCheckUpdates !== false;
  if (!enabled) {
    try { await callWebExt(api.alarms.clear, api.alarms, false, UPDATE_ALARM_NAME); } catch {}
    return;
  }
  try {
    const existing = await callWebExt(api.alarms.get, api.alarms, null, UPDATE_ALARM_NAME);
    if (!existing) {
      api.alarms.create(UPDATE_ALARM_NAME, {
        delayInMinutes: 2,
        periodInMinutes: UPDATE_CHECK_INTERVAL_MIN,
      });
    }
  } catch {}
}

export function checkForUpdates({ force = false } = {}) {
  if (inFlightCheck) return inFlightCheck;
  inFlightCheck = (async () => {
    const now = Date.now();
    const prev = await getUpdateState();
    if (!force && prev.checkedAt > 0 && !prev.error && (now - prev.checkedAt) < UPDATE_CHECK_TTL_MS) {
      return prev;
    }

    const headers = { Accept: 'application/vnd.github+json' };
    if (prev.etag && prev.latestVersion) {
      headers['If-None-Match'] = prev.etag;
    }

    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    const timer = controller ? setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS) : 0;

    try {
      const res = await fetch(GITHUB_RELEASES_API, {
        headers,
        cache: 'no-store',
        signal: controller ? controller.signal : undefined,
      });
      if (timer) clearTimeout(timer);

      if (res.status === 304) {
        const refreshed = reconcileUpdateState({ ...prev, checkedAt: now, error: null }, getCurrentVersion());
        return saveUpdateState(refreshed);
      }
      if (res.status === 403 || res.status === 429) {
        return saveUpdateState({ ...prev, checkedAt: now, error: 'rate_limit' });
      }
      if (res.status === 404) {
        return saveUpdateState({ ...prev, checkedAt: now, error: 'no_release' });
      }
      if (!res.ok) {
        return saveUpdateState({ ...prev, checkedAt: now, error: `http_${res.status}` });
      }

      const data = await res.json();
      const etag = res.headers.get('etag') || '';
      const next = evaluateReleasePayload(data, getCurrentVersion(), detectPlatform(), prev, now, etag);
      return saveUpdateState(next);
    } catch {
      if (timer) clearTimeout(timer);
      return saveUpdateState({ ...prev, checkedAt: now, error: 'network' });
    }
  })().finally(() => {
    inFlightCheck = null;
  });
  return inFlightCheck;
}
