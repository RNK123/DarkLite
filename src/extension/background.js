// DarkLite MV3 background worker / event page (Chromium & Firefox compatible).
// Responsibilities:
// 1. Cross-origin stylesheet fetcher with L1 RAM LRU + L2 persistent Cache API (`darklite-cache-v1`).
// 2. Compiled delta CSS cache keyed by (url, themeHash) surviving Service Worker restarts.
// 3. Cross-origin image/logo & backdrop pixel probing via OffscreenCanvas + createImageBitmap (zero tainted canvas).
// 4. Dynamic MV3 `scripting.registerContentScripts` (0 bytes parsed on excluded sites / when OFF) + hot-injection.
// 5. Right-click context menus (toggle site, invert/restore element).
// 6. Toolbar icon & subtle status badge per tab, keyboard shortcuts, schedule alarm, optional `storage.sync`.

import { mergeConfig, normalizeHost, hostMatchesPattern, isScheduleActive } from '../core/config.js';
import { buildDynamicScriptRules, resolveSiteState } from '../core/site-rules.js';
import /*@lazy*/ { isDarkMonochromeRasterData } from '../core/raster-logo.js';
import { api, STORAGE_KEY, storageGet, storageSet, storageSetLocalOnly, pickLang } from './storage.js';
import /*@lazy*/ { ingestTelemetryEvent, ingestTelemetryUpdate, trackConfigUserSignals, recordBackgroundError, getTelemetryReport, clearTelemetry, flushTelemetryNow } from './bg-telemetry.js';
import /*@lazy*/ { getUpdateState, checkForUpdates, dismissUpdate, syncUpdateAlarm } from './bg-updater.js';
import /*@lazy*/ { saveBugCapture, getBugInbox, deleteBugCapture, clearBugInbox, pruneBugInboxOnUpdate } from './bg-bugs.js';

try {
  if (typeof globalThis.addEventListener === 'function') {
    globalThis.addEventListener('error', (ev) => {
      recordBackgroundError('sw-error', ev?.error || ev?.message || 'Unknown error').catch(() => {});
    });
    globalThis.addEventListener('unhandledrejection', (ev) => {
      recordBackgroundError('sw-rejection', ev?.reason || 'Unhandled rejection').catch(() => {});
    });
  }
} catch {}

const ALARM_NAME = 'darklite_schedule_tick';
const UPDATE_ALARM_NAME = 'darklite_update_check';
const PERSIST_CSS_CACHE_NAME = 'darklite-css-v1';
const PERSIST_IMG_CACHE_NAME = 'darklite-img-v1';
const PERSIST_LEGACY_CACHE_NAME = 'darklite-cache-v1';
const PERSIST_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const PERSIST_CSS_MAX_ENTRIES = 260;
const PERSIST_IMG_MAX_ENTRIES = 200;

const SCRIPT_ID_EARLY = 'dl-early-curtain';
const SCRIPT_ID_HOOK = 'dl-page-hook';
const SCRIPT_ID_CONTENT = 'dl-z-content';
const LEGACY_SCRIPT_ID_CONTENT = 'dl-content';
const MENU_TOGGLE_SITE = 'darklite-toggle-site';
const MENU_TOGGLE_ELEMENT = 'darklite-toggle-element';
const MENU_CAPTURE_BUG = 'darklite-capture-bug';

// Tightly capped L1 RAM LRU caches (< 12 MB worst case)
const MAX_RAW_ENTRIES = 80;
const MAX_RAW_BYTES = 16 * 1024 * 1024;
const MAX_SINGLE_SHEET_BYTES = 4 * 1024 * 1024;
const MAX_COMPILED_ENTRIES = 120;
const MAX_IMG_ENTRIES = 160;
const MAX_IMG_BYTES = 2 * 1024 * 1024;

const rawCache = new Map(); // url -> { css: string, bytes: number, ts: number }
let rawCacheBytes = 0;
const compiledCache = new Map(); // (url + '\0' + themeHash) -> string
const imgProbeCache = new Map(); // probeKey -> object | null
const inFlightFetches = new Map(); // url -> Promise<string|null>
const inFlightImgProbes = new Map(); // probeKey -> Promise<object|null>

let lastScriptSpecJson = '';
let scriptSyncChain = Promise.resolve();
let lastMenuLang = '';
let lastScheduleActive = null;

function isValidTabId(tabId) { return typeof tabId === 'number' && Number.isInteger(tabId) && tabId > 0; }

function safeSwallowPromise(p) { if (p && typeof p.then === 'function') p.then(undefined, () => {}); }

function scriptRulesInputChanged(prev, next) {
  if (!prev || !next) return true;
  if (prev.enabled !== next.enabled) return true;
  if (prev.listMode !== next.listMode) return true;
  return JSON.stringify(prev.includedSites) !== JSON.stringify(next.includedSites)
    || JSON.stringify(prev.excludedSites) !== JSON.stringify(next.excludedSites)
    || JSON.stringify(prev.siteOverrides) !== JSON.stringify(next.siteOverrides);
}
let logoCanvas = null;
let logoCtx = null;
let backdropCanvas = null;
let backdropCtx = null;

const LUM_LUT = new Float64Array(256);
for (let i = 0; i < 256; i++) {
  const v = i / 255;
  LUM_LUT[i] = v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
}

// ---- L2 Persistent Web Cache API (survives MV3 Service Worker idle shutdowns) ----

const persistCachePromises = { css: null, img: null };
const persistWriteCounters = { css: 0, img: 0 };

function persistBucketForKind(kind) {
  return kind === 'img' ? 'img' : 'css';
}

function openPersistCache(bucket) {
  if (typeof caches === 'undefined' || !caches || typeof caches.open !== 'function') return Promise.resolve(null);
  const name = bucket === 'img' ? PERSIST_IMG_CACHE_NAME : PERSIST_CSS_CACHE_NAME;
  if (!persistCachePromises[bucket]) {
    persistCachePromises[bucket] = caches.open(name).catch(() => {
      persistCachePromises[bucket] = null;
      return null;
    });
  }
  return persistCachePromises[bucket];
}

function makePersistKey(kind, key) {
  return `https://darklite.cache/${kind}?k=${encodeURIComponent(key)}`;
}

async function persistGet(kind, key) {
  const cache = await openPersistCache(persistBucketForKind(kind));
  if (!cache) return null;
  try {
    const reqUrl = makePersistKey(kind, key);
    const res = await cache.match(reqUrl);
    if (!res) return null;
    const ts = Number(res.headers.get('x-dl-ts') || 0);
    if (ts > 0 && Date.now() - ts > PERSIST_TTL_MS) {
      cache.delete(reqUrl).catch(() => {});
      return null;
    }
    return await res.text();
  } catch {
    return null;
  }
}

async function persistPut(kind, key, text) {
  if (typeof text !== 'string' || text.length * 2 > MAX_SINGLE_SHEET_BYTES) return;
  const bucket = persistBucketForKind(kind);
  const cache = await openPersistCache(bucket);
  if (!cache) return;
  try {
    const reqUrl = makePersistKey(kind, key);
    const resp = new Response(text, {
      headers: {
        'content-type': 'text/plain; charset=utf-8',
        'x-dl-ts': String(Date.now()),
      },
    });
    await cache.put(reqUrl, resp);
    persistWriteCounters[bucket]++;
    // Lazy bounded eviction every 16 writes per bucket so img probes never evict CSS entries
    if (persistWriteCounters[bucket] % 16 === 0) {
      const cap = bucket === 'img' ? PERSIST_IMG_MAX_ENTRIES : PERSIST_CSS_MAX_ENTRIES;
      const keys = await cache.keys();
      if (keys.length > cap) {
        const dropCount = keys.length - cap;
        for (let i = 0; i < dropCount; i++) {
          cache.delete(keys[i]).catch(() => {});
        }
      }
    }
  } catch {}
}

async function persistCount() {
  const [cssCache, imgCache] = await Promise.all([openPersistCache('css'), openPersistCache('img')]);
  let total = 0;
  try { if (cssCache) total += (await cssCache.keys()).length; } catch {}
  try { if (imgCache) total += (await imgCache.keys()).length; } catch {}
  return total;
}

async function persistClear() {
  persistCachePromises.css = persistCachePromises.img = null;
  if (typeof caches === 'undefined' || !caches || typeof caches.delete !== 'function') return;
  try {
    await Promise.all([PERSIST_CSS_CACHE_NAME, PERSIST_IMG_CACHE_NAME, PERSIST_LEGACY_CACHE_NAME].map((n) => caches.delete(n).catch(() => {})));
  } catch {} finally { persistCachePromises.css = persistCachePromises.img = null; }
}

// ---- L1 RAM LRU helpers ----

function putRawCache(url, css, writePersist = true) {
  const bytes = css.length * 2;
  if (bytes > MAX_SINGLE_SHEET_BYTES) return;
  if (rawCache.has(url)) {
    rawCacheBytes -= rawCache.get(url).bytes;
    rawCache.delete(url);
  }
  while ((rawCache.size >= MAX_RAW_ENTRIES || rawCacheBytes + bytes > MAX_RAW_BYTES) && rawCache.size > 0) {
    const oldestKey = rawCache.keys().next().value;
    rawCacheBytes -= rawCache.get(oldestKey).bytes;
    rawCache.delete(oldestKey);
  }
  rawCache.set(url, { css, bytes, ts: Date.now() });
  rawCacheBytes += bytes;
  if (writePersist) persistPut('raw', url, css);
}

function lruGet(map, key) {
  if (!map.has(key)) return undefined;
  const hit = map.get(key);
  map.delete(key);
  map.set(key, hit);
  return hit;
}

function getRawCache(url) {
  const hit = lruGet(rawCache, url);
  return hit ? hit.css : null;
}

function lruPut(map, max, key, val) {
  if (map.has(key)) map.delete(key);
  while (map.size >= max) map.delete(map.keys().next().value);
  map.set(key, val);
}

function putCompiledCache(key, css, writePersist = true) {
  if (css.length > 2 * 1024 * 1024) return;
  lruPut(compiledCache, MAX_COMPILED_ENTRIES, key, css);
  if (writePersist) persistPut('compiled', key, css);
}

function putImgCache(key, verdict, writePersist = true) {
  lruPut(imgProbeCache, MAX_IMG_ENTRIES, key, verdict);
  if (writePersist && verdict !== undefined) {
    try { persistPut('img', key, JSON.stringify(verdict)); } catch {}
  }
}

// ---- Remote CSS fetch (L1 -> L2 -> Network) ----

async function fetchRemoteCss(url, skipPersist = false) {
  if (typeof url !== 'string' || !/^https?:\/\//i.test(url)) return null;
  const cached = getRawCache(url);
  if (cached !== null) return cached;
  if (inFlightFetches.has(url)) return inFlightFetches.get(url);

  const p = (async () => {
    try {
      if (!skipPersist) {
        const persisted = await persistGet('raw', url);
        if (persisted !== null) {
          putRawCache(url, persisted, false);
          return persisted;
        }
      }
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 6000);
      const res = await fetch(url, {
        credentials: 'omit',
        cache: 'default',
        signal: controller.signal,
      });
      clearTimeout(timer);
      if (!res.ok) return null;
      const cl = Number(res.headers.get('content-length') || 0);
      if (cl > MAX_SINGLE_SHEET_BYTES) return null;
      const ct = (res.headers.get('content-type') || '').toLowerCase();
      if (ct && !ct.includes('css') && !ct.includes('text/') && !ct.includes('octet-stream') && !ct.includes('svg') && !ct.includes('xml')) {
        return null;
      }
      const text = await res.text();
      if (text.length * 2 > MAX_SINGLE_SHEET_BYTES) return null;
      putRawCache(url, text, true);
      return text;
    } catch {
      return null;
    }
  })();

  inFlightFetches.set(url, p);
  const out = await p;
  inFlightFetches.delete(url);
  return out;
}

async function resolveCssRequest(url, themeHash) {
  const key = url + '\0' + (themeHash || '');
  const compiledL1 = lruGet(compiledCache, key);
  if (compiledL1 !== undefined) {
    return { compiledCss: compiledL1, hasVars: compiledL1.charCodeAt(0) === 2 };
  }
  const compiledL2 = await persistGet('compiled', key);
  if (compiledL2 !== null) {
    putCompiledCache(key, compiledL2, false);
    return { compiledCss: compiledL2, hasVars: compiledL2.charCodeAt(0) === 2 };
  }
  const rawL1Entry = lruGet(rawCache, url);
  const rawL1 = rawL1Entry ? rawL1Entry.css : undefined;
  const rawL2 = rawL1 !== undefined ? rawL1 : await persistGet('raw', url);
  if (rawL2 !== null) {
    if (rawL1 === undefined) putRawCache(url, rawL2, false);
    return { css: rawL2 };
  }
  const css = await fetchRemoteCss(url, true);
  return css !== null ? { css } : null;
}

// ---- Cross-origin Image / Logo & Backdrop Probing via OffscreenCanvas ----

function relLum(r, g, b) {
  return 0.2126 * LUM_LUT[r] + 0.7152 * LUM_LUT[g] + 0.0722 * LUM_LUT[b];
}

async function probeRemoteImage(msg) {
  const url = msg && msg.url;
  const kind = msg && msg.kind === 'backdrop' ? 'backdrop' : 'logo';
  if (typeof url !== 'string' || !/^https?:\/\//i.test(url)) return null;

  const isSmallIcon = !!msg.isSmallIcon;
  const isSvgImg = !!msg.isSvgImg;
  const region = msg.region && typeof msg.region === 'object' ? msg.region : null;
  const regKey = region ? `${region.rx},${region.ry},${region.rw},${region.rh}` : '';
  const probeKey = `v3|${kind}|${isSmallIcon ? 1 : 0}|${isSvgImg ? 1 : 0}|${regKey}|${url}`;

  const l1 = lruGet(imgProbeCache, probeKey);
  if (l1 !== undefined) return l1;
  if (inFlightImgProbes.has(probeKey)) return inFlightImgProbes.get(probeKey);

  const task = (async () => {
    try {
      const persisted = await persistGet('img', probeKey);
      if (persisted !== null) {
        try {
          const parsed = JSON.parse(persisted);
          putImgCache(probeKey, parsed, false);
          return parsed;
        } catch {}
      }

      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 4500);
      const res = await fetch(url, {
        credentials: 'omit',
        cache: 'default',
        signal: controller.signal,
      });
      clearTimeout(timer);
      if (!res.ok) {
        putImgCache(probeKey, null, false);
        return null;
      }
      const cl = Number(res.headers.get('content-length') || 0);
      if (cl > MAX_IMG_BYTES) {
        putImgCache(probeKey, null, false);
        return null;
      }
      const ct = (res.headers.get('content-type') || '').toLowerCase();
      if (kind === 'logo' && (ct.includes('svg') || (/\.svg(?:[?#]|$)/i.test(url) && (!ct || ct.includes('xml') || ct.includes('text/'))))) {
        const text = await res.text();
        if (text && text.length < 262144 && /<(?:svg|symbol)\b/i.test(text)) {
          const verdict = { kind: 'svg-text', text };
          putImgCache(probeKey, verdict, text.length < 65536);
          return verdict;
        }
        putImgCache(probeKey, null, false);
        return null;
      }

      if (typeof createImageBitmap !== 'function' || typeof OffscreenCanvas !== 'function') {
        return null;
      }

      const blob = await res.blob();
      if (!blob || blob.size === 0 || blob.size > MAX_IMG_BYTES) {
        putImgCache(probeKey, null, false);
        return null;
      }

      let bitmap = null;
      try {
        bitmap = await createImageBitmap(blob);
        if (!bitmap || !bitmap.width || !bitmap.height) {
          putImgCache(probeKey, null, false);
          return null;
        }

        if (kind === 'logo') {
          const sz = 16;
          if (!logoCanvas) {
            logoCanvas = new OffscreenCanvas(sz, sz);
            logoCtx = logoCanvas.getContext('2d', { willReadFrequently: true });
          }
          const ctx = logoCtx;
          if (!ctx) return null;
          ctx.clearRect(0, 0, sz, sz);
          ctx.drawImage(bitmap, 0, 0, sz, sz);
          const data = ctx.getImageData(0, 0, sz, sz).data;
          const isWideWordmark = !isSmallIcon && bitmap.height > 0 && bitmap.width >= bitmap.height * 2.2;
          const invert = isDarkMonochromeRasterData(data, isSmallIcon, isSvgImg, isWideWordmark);
          const verdict = { kind: 'logo', invert };
          putImgCache(probeKey, verdict, true);
          return verdict;
        } else {
          const sz = 12;
          if (!backdropCanvas) {
            backdropCanvas = new OffscreenCanvas(sz, sz);
            backdropCtx = backdropCanvas.getContext('2d', { willReadFrequently: true });
          }
          const ctx = backdropCtx;
          if (!ctx) return null;
          const sample = (sx, sy, sw, sh) => {
            ctx.clearRect(0, 0, sz, sz);
            ctx.drawImage(bitmap, sx, sy, sw, sh, 0, 0, sz, sz);
            const data = ctx.getImageData(0, 0, sz, sz).data;
            let sum = 0, count = 0;
            for (let i = 0; i < data.length; i += 4) {
              if (data[i + 3] < 128) continue;
              sum += relLum(data[i], data[i + 1], data[i + 2]);
              count++;
            }
            return { mean: count > 0 ? sum / count : 0, count };
          };
          const bw = bitmap.width, bh = bitmap.height;
          const totalPx = sz * sz;
          let sampled = { mean: 0, count: 0 };
          if (region && region.rw > 0 && region.rh > 0) {
            const sx = Math.max(0, Math.min(bw - 1, region.rx * bw));
            const sy = Math.max(0, Math.min(bh - 1, region.ry * bh));
            const sw = Math.max(1, Math.min(bw - sx, region.rw * bw));
            const sh = Math.max(1, Math.min(bh - sy, region.rh * bh));
            sampled = sample(sx, sy, sw, sh);
          } else {
            sampled = sample(0, 0, bw, bh);
          }
          const opaqueRatio = +(sampled.count / totalPx).toFixed(3);
          const verdict = {
            kind: 'backdrop',
            meanLum: sampled.count >= 4 ? +sampled.mean.toFixed(4) : 0,
            opaqueRatio,
          };
          putImgCache(probeKey, verdict, true);
          return verdict;
        }
      } finally {
        if (bitmap && typeof bitmap.close === 'function') {
          try { bitmap.close(); } catch {}
        }
      }
    } catch {
      putImgCache(probeKey, null, false);
      return null;
    }
  })();

  inFlightImgProbes.set(probeKey, task);
  const out = await task;
  inFlightImgProbes.delete(probeKey);
  return out;
}

// ---- Dynamic MV3 Content Script Registration & Hot-Injection ----

function isInjectableTabUrl(url) {
  if (!url || typeof url !== 'string') return false;
  if (!/^https?:\/\//i.test(url)) return false;
  // Never attempt injection on browser extension stores
  if (/^https?:\/\/(?:chrome\.google\.com\/webstore|chromewebstore\.google\.com|addons\.mozilla\.org|microsoftedge\.microsoft\.com\/addons)\b/i.test(url)) {
    return false;
  }
  return true;
}

async function injectTab(tabId) {
  if (!isValidTabId(tabId) || !api.scripting || typeof api.scripting.executeScript !== 'function') return false;
  try {
    await api.scripting.executeScript({
      target: { tabId, allFrames: true },
      files: ['page-hook.js'],
      world: 'MAIN',
    }).catch(() => {});
    await api.scripting.executeScript({
      target: { tabId, allFrames: true },
      files: ['content.js'],
      world: 'ISOLATED',
    });
    return true;
  } catch {
    return false;
  }
}

async function hotInjectMatchingTabs(cfg) {
  if (!cfg || !cfg.enabled || !api.tabs || !api.scripting) return;
  try {
    const tabs = await api.tabs.query({});
    const tasks = [];
    for (const tab of tabs) {
      if (!tab || !tab.id || !isInjectableTabUrl(tab.url)) continue;
      const host = normalizeHost(tab.url);
      if (!host) continue;
      const st = resolveSiteState(cfg, host);
      if (st.active) tasks.push(injectTab(tab.id));
    }
    if (tasks.length > 0) await Promise.all(tasks);
  } catch {}
}

function syncContentScripts(cfg, force = false) {
  if (!api.scripting || typeof api.scripting.registerContentScripts !== 'function') {
    return Promise.resolve();
  }
  scriptSyncChain = scriptSyncChain.then(async () => {
    const spec = buildDynamicScriptRules(cfg);
    const specJson = JSON.stringify(spec);
    if (!force && lastScriptSpecJson && specJson === lastScriptSpecJson) return;

    let existing = [];
    try {
      existing = await api.scripting.getRegisteredContentScripts({
        ids: [SCRIPT_ID_EARLY, SCRIPT_ID_HOOK, SCRIPT_ID_CONTENT, LEGACY_SCRIPT_ID_CONTENT],
      });
    } catch {
      existing = [];
    }

    const existingIds = new Set(existing.map((s) => s.id));
    const hasExactScripts = existing.length === 3
      && existingIds.has(SCRIPT_ID_EARLY)
      && existingIds.has(SCRIPT_ID_HOOK)
      && existingIds.has(SCRIPT_ID_CONTENT);

    if (!force && specJson === lastScriptSpecJson) {
      if (!spec.register && existing.length === 0) return;
      if (spec.register && hasExactScripts) return;
    }

    if (!spec.register) {
      if (existing.length > 0) {
        try {
          await api.scripting.unregisterContentScripts({ ids: existing.map((s) => s.id) });
        } catch {}
      }
      lastScriptSpecJson = specJson;
      return;
    }

    const baseOpts = {
      matches: spec.matches,
      runAt: 'document_start',
      allFrames: true,
      persistAcrossSessions: true,
      matchOriginAsFallback: true,
    };
    if (spec.excludeMatches.length > 0) {
      baseOpts.excludeMatches = spec.excludeMatches;
    } else if (hasExactScripts) {
      // Explicitly clear any previous excludeMatches when updating atomically
      baseOpts.excludeMatches = [];
    }

    // Register the tiny ~4 KB early-curtain.js separately from the 314 KB content.js bundle
    // with IDs sorted alphabetically (`dl-early-curtain` < `dl-page-hook` < `dl-z-content`)
    // so Chromium & Firefox always execute the anti-flash curtain before content.js at document_start.
    const scripts = [
      { id: SCRIPT_ID_EARLY, js: ['early-curtain.js'], world: 'ISOLATED', ...baseOpts },
      { id: SCRIPT_ID_HOOK, js: ['page-hook.js'], world: 'MAIN', ...baseOpts },
      { id: SCRIPT_ID_CONTENT, js: ['content.js'], world: 'ISOLATED', ...baseOpts },
    ];

    const applyScripts = async (list) => {
      if (hasExactScripts && typeof api.scripting.updateContentScripts === 'function') {
        await api.scripting.updateContentScripts(list);
      } else {
        if (existing.length > 0) {
          await api.scripting.unregisterContentScripts({ ids: existing.map((s) => s.id) }).catch(() => {});
        }
        const regList = list.map((s) => {
          if (Array.isArray(s.excludeMatches) && s.excludeMatches.length === 0) {
            const copy = { ...s };
            delete copy.excludeMatches;
            return copy;
          }
          return s;
        });
        await api.scripting.registerContentScripts(regList);
      }
    };

    try {
      await applyScripts(scripts);
      lastScriptSpecJson = specJson;
    } catch {
      // Fallback without `matchOriginAsFallback` if an older engine rejects it
      const fallbackScripts = scripts.map((s) => {
        const copy = { ...s };
        delete copy.matchOriginAsFallback;
        return copy;
      });
      try {
        await applyScripts(fallbackScripts);
        lastScriptSpecJson = specJson;
      } catch {}
    }
  }).catch(() => {});
  return scriptSyncChain;
}

// ---- Toolbar Badge & Icon ----

function updateTabBadge(tabId, state) {
  if (!isValidTabId(tabId) || !api.action) return;
  try {
    if (state && state.reason === 'canvas-app') {
      safeSwallowPromise(api.action.setBadgeText({ tabId, text: 'CAN' }));
      safeSwallowPromise(api.action.setBadgeBackgroundColor({ tabId, color: '#475569' }));
    } else {
      safeSwallowPromise(api.action.setBadgeText({ tabId, text: '' }));
    }
  } catch {}
}

// ---- Schedule Alarm ----

async function syncScheduleAlarm(cfg) {
  if (!api.alarms) return;
  lastScheduleActive = cfg.schedule && cfg.schedule.mode === 'time' ? isScheduleActive(cfg.schedule) : null;
  if (cfg.schedule && cfg.schedule.mode === 'time') {
    api.alarms.create(ALARM_NAME, { periodInMinutes: 1 });
  } else {
    try { await api.alarms.clear(ALARM_NAME); } catch {}
  }
}

// ---- Context Menus ----

function execTabScript(tabId, file) {
  if (!isValidTabId(tabId) || !api.scripting || typeof api.scripting.executeScript !== 'function') {
    return Promise.resolve(false);
  }
  try {
    return Promise.resolve(api.scripting.executeScript({ target: { tabId }, files: [file] })).then(() => true, () => false);
  } catch {
    return Promise.resolve(false);
  }
}

function syncContextMenus(cfg) {
  if (!api.contextMenus || typeof api.contextMenus.create !== 'function') return;
  const lang = pickLang(cfg && cfg.language);
  if (lang === lastMenuLang) return;
  lastMenuLang = lang;
  const isEn = lang === 'en';
  try {
    api.contextMenus.removeAll(() => {
      if (api.runtime && api.runtime.lastError) { /* ignore */ }
      try {
        api.contextMenus.create({
          id: MENU_TOGGLE_SITE,
          title: isEn ? 'DarkLite: Toggle on this site' : 'DarkLite : Activer / désactiver sur ce site',
          contexts: ['page', 'frame'],
          documentUrlPatterns: ['http://*/*', 'https://*/*'],
        });
        api.contextMenus.create({
          id: MENU_TOGGLE_ELEMENT,
          title: isEn ? 'DarkLite: Invert / restore this element' : 'DarkLite : Inverser / restaurer cet élément',
          contexts: ['image', 'page'],
          documentUrlPatterns: ['http://*/*', 'https://*/*'],
        });
        api.contextMenus.create({
          id: MENU_CAPTURE_BUG,
          title: isEn ? 'DarkLite: Capture visual bug' : 'DarkLite : Signaler un bug visuel',
          contexts: ['page', 'image', 'selection', 'link'],
          documentUrlPatterns: ['http://*/*', 'https://*/*'],
        });
      } catch {}
    });
  } catch {}
}

async function toggleSiteForTab(tab) {
  const host = tab && tab.url ? normalizeHost(tab.url) : '';
  if (!host) return;
  const cfg = await storageGet();
  let becameEnabled = false;
  const ov = cfg.siteOverrides[host];
  if (ov && typeof ov.enabled === 'boolean') {
    ov.enabled = !ov.enabled;
    becameEnabled = ov.enabled;
  } else if (cfg.listMode === 'include') {
    const exists = cfg.includedSites.some((p) => hostMatchesPattern(host, p));
    cfg.includedSites = exists
      ? cfg.includedSites.filter((p) => !hostMatchesPattern(host, p))
      : [...cfg.includedSites, host];
    becameEnabled = !exists;
  } else {
    const exists = cfg.excludedSites.some((p) => hostMatchesPattern(host, p));
    cfg.excludedSites = exists
      ? cfg.excludedSites.filter((p) => !hostMatchesPattern(host, p))
      : [...cfg.excludedSites, host];
    becameEnabled = exists;
  }
  await storageSet(cfg);
  if (becameEnabled && cfg.enabled && tab && tab.id) {
    await injectTab(tab.id);
  }
}

if (api.contextMenus && api.contextMenus.onClicked) {
  api.contextMenus.onClicked.addListener(async (info, tab) => {
    if (!tab || !isValidTabId(tab.id)) return;
    if (info.menuItemId === MENU_TOGGLE_SITE) {
      await toggleSiteForTab(tab);
      return;
    }
    if (info.menuItemId === MENU_CAPTURE_BUG) {
      execTabScript(tab.id, 'bug-capture.js');
      return;
    }
    if (info.menuItemId === MENU_TOGGLE_ELEMENT) {
      const opts = typeof info.frameId === 'number' ? { frameId: info.frameId } : undefined;
      try {
        await api.tabs.sendMessage(tab.id, { type: 'TOGGLE_CONTEXT_ELEMENT', srcUrl: info.srcUrl || '' }, opts);
      } catch {
        // Content script wasn't injected yet -> inject and notify
        if (isInjectableTabUrl(tab.url)) {
          await injectTab(tab.id);
          try {
            await api.tabs.sendMessage(tab.id, { type: 'TOGGLE_CONTEXT_ELEMENT', srcUrl: info.srcUrl || '' }, opts);
          } catch {}
        }
      }
    }
  });
}

// ---- Lifecycle & Sync Listeners ----

async function initBackground(hotInject = false) {
  const cfg = await storageGet();
  await syncScheduleAlarm(cfg);
  await syncUpdateAlarm(cfg);
  await syncContentScripts(cfg);
  syncContextMenus(cfg);
  if (hotInject) {
    await hotInjectMatchingTabs(cfg);
  }
}

api.runtime.onInstalled.addListener(async (details) => {
  if (details && details.reason === 'update') {
    await pruneBugInboxOnUpdate();
  }
  const cfg = await storageGet();
  await storageSetLocalOnly(cfg);
  await syncScheduleAlarm(cfg);
  await syncUpdateAlarm(cfg);
  await syncContentScripts(cfg, false);
  syncContextMenus(cfg);
  await hotInjectMatchingTabs(cfg);
});

if (api.runtime.onStartup) {
  api.runtime.onStartup.addListener(() => {
    initBackground(false);
  });
}

if (api.permissions && api.permissions.onAdded) {
  api.permissions.onAdded.addListener(async () => {
    const cfg = await storageGet();
    await syncContentScripts(cfg, true);
    await hotInjectMatchingTabs(cfg);
  });
}

// On Service Worker wakeups, avoid redundant updateContentScripts / contextMenus.removeAll churn:
// only run full init if our 3 dynamic scripts aren't already registered.
(async () => {
  try {
    if (api.scripting && typeof api.scripting.getRegisteredContentScripts === 'function') {
      const cur = await api.scripting.getRegisteredContentScripts({ ids: [SCRIPT_ID_EARLY, SCRIPT_ID_HOOK, SCRIPT_ID_CONTENT] });
      if (cur && cur.length === 3) return;
    }
  } catch {}
  initBackground(false);
})();

api.storage.onChanged.addListener(async (changes, area) => {
  if (!changes[STORAGE_KEY]) return;

  if (area === 'sync') {
    const localCfg = await storageGet('local');
    if (!localCfg.syncSettings) return;
    const remoteCfg = mergeConfig(changes[STORAGE_KEY].newValue);
    remoteCfg.syncSettings = true;
    if (JSON.stringify(remoteCfg) !== JSON.stringify(localCfg)) {
      await storageSetLocalOnly(remoteCfg);
    }
    return;
  }

  if (area === 'local') {
    const prev = mergeConfig(changes[STORAGE_KEY].oldValue);
    const next = mergeConfig(changes[STORAGE_KEY].newValue);
    if (JSON.stringify(prev.schedule) !== JSON.stringify(next.schedule)) {
      syncScheduleAlarm(next);
    }
    if ((prev.autoCheckUpdates !== false) !== (next.autoCheckUpdates !== false)) {
      syncUpdateAlarm(next);
    }
    if (scriptRulesInputChanged(prev, next)) {
      await syncContentScripts(next);
    }
    if (pickLang(prev.language) !== pickLang(next.language)) {
      syncContextMenus(next);
    }
    trackConfigUserSignals(prev, next);
    // If DarkLite was just turned ON globally, hot-inject open matching tabs immediately
    if (!prev.enabled && next.enabled) {
      await hotInjectMatchingTabs(next);
    }
  }
});

if (api.alarms) {
  api.alarms.onAlarm.addListener(async (alarm) => {
    if (alarm.name === UPDATE_ALARM_NAME) {
      const cfg = await storageGet();
      if (cfg.autoCheckUpdates !== false) {
        await checkForUpdates({ force: false });
      }
      return;
    }
    if (alarm.name !== ALARM_NAME) return;
    try {
      const cfg = await storageGet();
      if (!cfg.schedule || cfg.schedule.mode !== 'time') { lastScheduleActive = null; return; }
      const active = isScheduleActive(cfg.schedule);
      if (lastScheduleActive !== null && active === lastScheduleActive) return;
      lastScheduleActive = active;
      const tabs = await api.tabs.query({});
      for (const tab of tabs) {
        if (isValidTabId(tab.id) && tab.url && /^https?:|^file:/i.test(tab.url)) {
          try { safeSwallowPromise(api.tabs.sendMessage(tab.id, { type: 'RECHECK_SCHEDULE' })); } catch {}
        }
      }
    } catch {}
  });
}

if (api.commands) {
  api.commands.onCommand.addListener(async (command) => {
    const cfg = await storageGet();
    if (command === 'toggle-global') {
      cfg.enabled = !cfg.enabled;
      await storageSet(cfg);
      return;
    }
    if (command === 'toggle-site' || command === 'capture-bug') {
      try {
        const tabs = await api.tabs.query({ active: true, currentWindow: true });
        const tab = tabs && tabs[0];
        if (!tab) return;
        if (command === 'toggle-site') await toggleSiteForTab(tab);
        else execTabScript(tab.id, 'bug-capture.js');
      } catch {}
    }
  });
}

function replyAsync(promise, sendResponse, fallback) {
  Promise.resolve(promise).then((res) => sendResponse(res), () => sendResponse(fallback));
  return true;
}

api.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || typeof msg !== 'object') return false;

  if (msg.type === 'FETCH_CSS') {
    return replyAsync(resolveCssRequest(msg.url, msg.themeHash), sendResponse, null);
  }

  if (msg.type === 'CACHE_CSS') {
    if (typeof msg.url === 'string' && typeof msg.compiledCss === 'string') {
      putCompiledCache(msg.url + '\0' + (msg.themeHash || ''), msg.compiledCss, true);
    }
    sendResponse({ ok: true });
    return false;
  }

  if (msg.type === 'PROBE_IMAGE') {
    return replyAsync(probeRemoteImage(msg), sendResponse, null);
  }

  if (msg.type === 'INJECT_TAB') {
    const tabId = msg.tabId || (sender && sender.tab && sender.tab.id);
    return replyAsync(injectTab(tabId).then((ok) => ({ ok })), sendResponse, { ok: false });
  }

  if (msg.type === 'RUN_VISUAL_AUDIT' || msg.type === 'START_BUG_CAPTURE') {
    const tabId = msg.tabId || (sender && sender.tab && sender.tab.id);
    const file = msg.type === 'START_BUG_CAPTURE' ? 'bug-capture.js' : 'audit-overlay.js';
    return replyAsync(execTabScript(tabId, file).then((ok) => ({ ok })), sendResponse, { ok: false });
  }

  if (msg.type === 'SAVE_BUG_CAPTURE') return replyAsync(saveBugCapture(msg.capture), sendResponse, null);
  if (msg.type === 'GET_BUG_INBOX') return replyAsync(getBugInbox(), sendResponse, null);
  if (msg.type === 'DELETE_BUG_CAPTURE') return replyAsync(deleteBugCapture(msg.id), sendResponse, null);
  if (msg.type === 'CLEAR_BUG_INBOX') return replyAsync(clearBugInbox(), sendResponse, null);

  if (msg.type === 'TAB_STATE') {
    if (sender && sender.tab && isValidTabId(sender.tab.id)) {
      updateTabBadge(sender.tab.id, msg.state);
    }
    sendResponse({ ok: true });
    return false;
  }

  if (msg.type === 'GET_CACHE_STATS') {
    const base = { rawEntries: rawCache.size, rawBytes: rawCacheBytes, compiledEntries: compiledCache.size, imgEntries: imgProbeCache.size };
    return replyAsync(persistCount().then((persistEntries) => ({ ...base, persistEntries })), sendResponse, { ...base, persistEntries: 0 });
  }

  if (msg.type === 'CLEAR_CACHE') {
    rawCache.clear();
    rawCacheBytes = 0;
    compiledCache.clear();
    imgProbeCache.clear();
    return replyAsync(persistClear().then(() => ({ ok: true })), sendResponse, { ok: false });
  }

  if (msg.type === 'TELEMETRY_EVENT') return replyAsync(ingestTelemetryEvent(msg.sample).then((ok) => ({ ok })), sendResponse, { ok: false });
  if (msg.type === 'TELEMETRY_UPDATE') return replyAsync(ingestTelemetryUpdate(msg.sample).then((ok) => ({ ok })), sendResponse, { ok: false });
  if (msg.type === 'GET_TELEMETRY') return replyAsync(getTelemetryReport(), sendResponse, null);
  if (msg.type === 'CLEAR_TELEMETRY') return replyAsync(clearTelemetry(), sendResponse, null);
  if (msg.type === 'GET_UPDATE_STATE') return replyAsync(getUpdateState(), sendResponse, null);
  if (msg.type === 'CHECK_UPDATES') return replyAsync(checkForUpdates({ force: !!msg.force }), sendResponse, null);
  if (msg.type === 'DISMISS_UPDATE') return replyAsync(dismissUpdate(msg.version), sendResponse, null);

  return false;
});
api.runtime?.onSuspend?.addListener?.(() => { flushTelemetryNow().catch(() => {}); });
