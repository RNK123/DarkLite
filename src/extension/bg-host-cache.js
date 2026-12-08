// Bounded cross-tab host delta CSS cache (L1 RAM LRU + debounced L2 persistent Cache API).
// Allows brand-new tabs on large sites (Gmail, Apple, DeepL) to hydrate precompiled delta CSS
// in parallel with config loading before stylesheets even finish downloading.

const MAX_HOSTS = 16;
const MAX_SHEETS_PER_HOST = 20;
const MAX_SHEET_CHARS = 1500000;
const MAX_TOTAL_CHARS = 8 * 1024 * 1024;
const MAX_HOST_PERSIST_CHARS = 1800000;

const hostMap = new Map(); // host -> { entries: Map<key, { css, meta, chars }>, chars: number }
let totalChars = 0;
const persistTimers = new Map();

function touchHost(host, bucket) {
  hostMap.delete(host);
  hostMap.set(host, bucket);
}

function evictOverflow(neededChars) {
  while (hostMap.size > 0 && (hostMap.size > MAX_HOSTS || totalChars + neededChars > MAX_TOTAL_CHARS)) {
    const oldestHost = hostMap.keys().next().value;
    const oldBucket = hostMap.get(oldestHost);
    totalChars -= oldBucket ? oldBucket.chars : 0;
    hostMap.delete(oldestHost);
    const t = persistTimers.get(oldestHost);
    if (t) { clearTimeout(t); persistTimers.delete(oldestHost); }
  }
}

function serializeBucket(bucket) {
  const out = [];
  for (const [k, v] of bucket.entries) {
    out.push([k, v.css, v.meta]);
  }
  return out;
}

export async function getHostDeltas(host, persistGet) {
  if (!host || typeof host !== 'string') return null;
  const hit = hostMap.get(host);
  if (hit) {
    touchHost(host, hit);
    return serializeBucket(hit);
  }
  if (!persistGet) return null;
  try {
    const raw = await persistGet('hdelta', host);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed) || parsed.length === 0) return null;
    const entries = new Map();
    let chars = 0;
    for (let i = 0; i < parsed.length && entries.size < MAX_SHEETS_PER_HOST; i++) {
      const item = parsed[i];
      if (!Array.isArray(item) || item.length < 3 || typeof item[0] !== 'string' || typeof item[1] !== 'string') continue;
      const sz = item[1].length;
      if (sz > MAX_SHEET_CHARS) continue;
      entries.set(item[0], { css: item[1], meta: item[2], chars: sz });
      chars += sz;
    }
    if (entries.size === 0) return null;
    evictOverflow(chars);
    const bucket = { entries, chars };
    hostMap.set(host, bucket);
    totalChars += chars;
    return serializeBucket(bucket);
  } catch {
    return null;
  }
}

export function putHostDelta(host, key, css, meta, persistPut) {
  if (!host || typeof host !== 'string' || typeof key !== 'string' || typeof css !== 'string') return;
  const sz = css.length;
  if (sz > MAX_SHEET_CHARS) return;

  let bucket = hostMap.get(host);
  if (!bucket) {
    evictOverflow(sz);
    bucket = { entries: new Map(), chars: 0 };
    hostMap.set(host, bucket);
  } else {
    touchHost(host, bucket);
  }

  const prev = bucket.entries.get(key);
  if (prev) {
    bucket.chars -= prev.chars;
    totalChars -= prev.chars;
    bucket.entries.delete(key);
  }
  while (bucket.entries.size >= MAX_SHEETS_PER_HOST) {
    const oldK = bucket.entries.keys().next().value;
    const oldV = bucket.entries.get(oldK);
    bucket.chars -= oldV ? oldV.chars : 0;
    totalChars -= oldV ? oldV.chars : 0;
    bucket.entries.delete(oldK);
  }
  evictOverflow(sz);
  // Ensure our bucket wasn't evicted
  if (!hostMap.has(host)) {
    hostMap.set(host, bucket);
    totalChars += bucket.chars;
  }
  bucket.entries.set(key, { css, meta, chars: sz });
  bucket.chars += sz;
  totalChars += sz;

  if (persistPut && bucket.chars <= MAX_HOST_PERSIST_CHARS) {
    const prevTimer = persistTimers.get(host);
    if (prevTimer) clearTimeout(prevTimer);
    persistTimers.set(host, setTimeout(() => {
      persistTimers.delete(host);
      const cur = hostMap.get(host);
      if (!cur || cur.chars > MAX_HOST_PERSIST_CHARS) return;
      try {
        persistPut('hdelta', host, JSON.stringify(serializeBucket(cur)));
      } catch {}
    }, 150));
  }
}

export function clearHostDeltas() {
  for (const t of persistTimers.values()) clearTimeout(t);
  persistTimers.clear();
  hostMap.clear();
  totalChars = 0;
}

export function hostDeltaCount() {
  let n = 0;
  for (const b of hostMap.values()) n += b.entries.size;
  return n;
}
