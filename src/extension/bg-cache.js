import { isAcceptableCssContentType, isHtmlPayload } from '../core/css-fetch-guard.js';

const PERSIST_CSS_CACHE_NAME = 'darklite-css-v2';
const PERSIST_IMG_CACHE_NAME = 'darklite-img-v1';
const PERSIST_LEGACY_CACHE_NAME = 'darklite-cache-v1';
const PERSIST_LEGACY_CSS_CACHE_NAME = 'darklite-css-v1';
const PERSIST_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const PERSIST_CSS_MAX_ENTRIES = 260;
const PERSIST_IMG_MAX_ENTRIES = 200;

const MAX_RAW_ENTRIES = 120;
const MAX_RAW_BYTES = 16 * 1024 * 1024;
const MAX_SINGLE_SHEET_BYTES = 4 * 1024 * 1024;
const MAX_COMPILED_ENTRIES = 200;
const MAX_IMG_ENTRIES = 320;

const rawCache = new Map(); // url -> { css: string, bytes: number, ts: number }
let rawCacheBytes = 0;
const compiledCache = new Map(); // (url + '\0' + themeHash) -> string
const imgProbeCache = new Map(); // probeKey -> object | null
const inFlightFetches = new Map(); // url -> Promise<string|null>

const persistCachePromises = { css: null, img: null };
const persistWriteCounters = { css: 0, img: 0 };
let legacyPurgeDone = false;

async function purgeLegacyPersistCaches() {
  if (legacyPurgeDone) return;
  legacyPurgeDone = true;
  if (typeof caches === 'undefined' || !caches || typeof caches.delete !== 'function') return;
  try {
    await Promise.all([PERSIST_LEGACY_CACHE_NAME, PERSIST_LEGACY_CSS_CACHE_NAME].map((n) => caches.delete(n).catch(() => {})));
  } catch {}
}

function persistBucketForKind(kind) {
  return kind === 'img' ? 'img' : 'css';
}

function openPersistCache(bucket) {
  if (typeof caches === 'undefined' || !caches || typeof caches.open !== 'function') return Promise.resolve(null);
  if (bucket !== 'img' && !legacyPurgeDone) purgeLegacyPersistCaches();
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
    if (persistWriteCounters[bucket] % 16 === 0) {
      const cap = bucket === 'img' ? PERSIST_IMG_MAX_ENTRIES : PERSIST_CSS_MAX_ENTRIES;
      const keys = await cache.keys();
      const now = Date.now();
      const liveKeys = [];
      // Sweep TTL-expired entries first so live entries stay cached longer
      for (let i = 0; i < keys.length; i++) {
        let expired = false;
        try {
          const hit = await cache.match(keys[i]);
          const ts = hit ? Number(hit.headers.get('x-dl-ts') || 0) : 0;
          if (ts > 0 && now - ts > PERSIST_TTL_MS) expired = true;
        } catch {}
        if (expired) cache.delete(keys[i]).catch(() => {});
        else liveKeys.push(keys[i]);
      }
      if (liveKeys.length > cap) {
        const dropCount = liveKeys.length - cap;
        for (let i = 0; i < dropCount; i++) {
          cache.delete(liveKeys[i]).catch(() => {});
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
    await Promise.all([PERSIST_CSS_CACHE_NAME, PERSIST_IMG_CACHE_NAME, PERSIST_LEGACY_CACHE_NAME, PERSIST_LEGACY_CSS_CACHE_NAME].map((n) => caches.delete(n).catch(() => {})));
  } catch {} finally { persistCachePromises.css = persistCachePromises.img = null; }
}

function putRawCache(url, css, writePersist = true) {
  if (typeof css !== 'string' || isHtmlPayload(css)) return;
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
  if (typeof css !== 'string' || css.length > 2 * 1024 * 1024 || isHtmlPayload(css)) return;
  lruPut(compiledCache, MAX_COMPILED_ENTRIES, key, css);
  if (writePersist) persistPut('compiled', key, css);
}

function putImgCache(key, verdict, writePersist = true) {
  lruPut(imgProbeCache, MAX_IMG_ENTRIES, key, verdict);
  if (writePersist && verdict !== undefined && verdict !== null) {
    try { persistPut('img', key, JSON.stringify(verdict)); } catch {}
  }
}

async function fetchRemoteCss(url, skipPersist = false) {
  if (typeof url !== 'string' || !/^https?:\/\//i.test(url)) return null;
  const cached = getRawCache(url);
  if (cached !== null) return cached;
  if (inFlightFetches.has(url)) return inFlightFetches.get(url);

  const p = (async () => {
    try {
      if (!skipPersist) {
        const persisted = await persistGet('raw', url);
        if (persisted !== null && !isHtmlPayload(persisted)) {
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
      const ct = res.headers.get('content-type') || '';
      if (!isAcceptableCssContentType(ct)) {
        return null;
      }
      const text = await res.text();
      if (text.length * 2 > MAX_SINGLE_SHEET_BYTES) return null;
      if (isHtmlPayload(text)) return null;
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
  if (compiledL2 !== null && !isHtmlPayload(compiledL2)) {
    putCompiledCache(key, compiledL2, false);
    return { compiledCss: compiledL2, hasVars: compiledL2.charCodeAt(0) === 2 };
  }
  const rawL1Entry = lruGet(rawCache, url);
  const rawL1 = rawL1Entry ? rawL1Entry.css : undefined;
  const rawL2 = rawL1 !== undefined ? rawL1 : await persistGet('raw', url);
  if (rawL2 !== null && !isHtmlPayload(rawL2)) {
    if (rawL1 === undefined) putRawCache(url, rawL2, false);
    return { css: rawL2 };
  }
  const css = await fetchRemoteCss(url, true);
  return css !== null ? { css } : null;
}

export function getCacheStats() {
  return { rawEntries: rawCache.size, rawBytes: rawCacheBytes, compiledEntries: compiledCache.size, imgEntries: imgProbeCache.size };
}

export function clearL1Caches() {
  rawCache.clear();
  rawCacheBytes = 0;
  compiledCache.clear();
  imgProbeCache.clear();
}

export { imgProbeCache, persistGet, persistPut, persistCount, persistClear, purgeLegacyPersistCaches, lruGet, putCompiledCache, putImgCache, fetchRemoteCss, resolveCssRequest };
