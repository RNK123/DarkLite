// Extension content script glue (works identically on Chromium MV3 & Firefox MV3).
import { DEFAULT_CONFIG, mergeConfig, normalizeHost } from '../core/config.js';
import /*@lazy*/ { DarkLiteEngine } from '../core/engine.js';
import { api, STORAGE_KEY, ND_STORE_KEY, storageGet, storageSet, sendRuntimeMessage } from './storage.js';

const ND_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const ND_MAX_ENTRIES = 250;
const SESSION_CACHE_KEY = '__dl_cfg_v1__';
const IS_TOP = window.self === window.top;
let ndCache = {};
let lastContextTarget = null;
let lastSyncCacheRaw = '';

function loadConfig() {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (val) => {
      if (settled) return;
      settled = true;
      resolve(val);
    };
    const parse = (data) => {
      if (data && data[ND_STORE_KEY] && typeof data[ND_STORE_KEY] === 'object') {
        ndCache = data[ND_STORE_KEY];
      }
      return mergeConfig(data && data[STORAGE_KEY]);
    };
    try {
      const maybePromise = api.storage.local.get([STORAGE_KEY, ND_STORE_KEY], (data) => {
        if (api.runtime.lastError) finish(mergeConfig(DEFAULT_CONFIG));
        else finish(parse(data));
      });
      if (maybePromise && typeof maybePromise.then === 'function') {
        maybePromise.then(
          (data) => finish(parse(data)),
          () => finish(mergeConfig(DEFAULT_CONFIG))
        );
      }
    } catch {
      finish(mergeConfig(DEFAULT_CONFIG));
    }
  });
}

function getHostDarkHint(key) {
  const rec = ndCache[key];
  if (!Array.isArray(rec) || rec.length < 2) return null;
  if (Date.now() - rec[1] > ND_TTL_MS) return null;
  return rec[0] === 'd' || rec[0] === 'l' ? rec[0] : null;
}

function setHostDarkHint(key, val) {
  const now = Date.now();
  const prev = ndCache[key];
  if (Array.isArray(prev) && prev[0] === val && now - prev[1] < 86400000) return;
  delete ndCache[key];
  ndCache[key] = [val, now];
  const keys = Object.keys(ndCache);
  if (keys.length > ND_MAX_ENTRIES) {
    for (let i = 0; i < keys.length - ND_MAX_ENTRIES; i++) delete ndCache[keys[i]];
  }
  try { api.storage.local.set({ [ND_STORE_KEY]: ndCache }); } catch {}
}

// Lightweight same-tab sessionStorage hint ONLY (zero writes to page localStorage!)
function readSyncCache() {
  const bs = window.__dlBootState;
  if (bs && bs.cfg && typeof bs.cfg === 'object') {
    lastSyncCacheRaw = bs.rawCfg || '';
    return bs.cfg;
  }
  try {
    const raw = sessionStorage.getItem(SESSION_CACHE_KEY);
    if (raw) {
      lastSyncCacheRaw = raw;
      return JSON.parse(raw);
    }
  } catch {}
  return null;
}

function serializeSyncCache(cfg, host) {
  const hostCss = {};
  if (cfg.customCss && typeof cfg.customCss === 'object') {
    if (cfg.customCss['*']) hostCss['*'] = cfg.customCss['*'];
    if (host && cfg.customCss[host]) hostCss[host] = cfg.customCss[host];
  }
  return JSON.stringify({
    enabled: cfg.enabled,
    mode: cfg.mode,
    preset: cfg.preset,
    bgColor: cfg.bgColor,
    textColor: cfg.textColor,
    brightness: cfg.brightness,
    contrast: cfg.contrast,
    sepia: cfg.sepia,
    grayscale: cfg.grayscale,
    imageDim: cfg.imageDim,
    smartIcons: cfg.smartIcons,
    listMode: cfg.listMode,
    excludedSites: cfg.excludedSites,
    includedSites: cfg.includedSites,
    siteOverrides: cfg.siteOverrides,
    customCss: hostCss,
    autoDetectDark: cfg.autoDetectDark,
    skipCanvasApps: cfg.skipCanvasApps,
    schedule: cfg.schedule,
  });
}

function writeSyncCache(cfg, host) {
  const payload = serializeSyncCache(cfg, host);
  if (payload === lastSyncCacheRaw) return false;
  lastSyncCacheRaw = payload;
  try { sessionStorage.setItem(SESSION_CACHE_KEY, payload); } catch {}
  return true;
}

function cssEscIdent(s) {
  if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') return CSS.escape(s);
  return String(s).replace(/([^\w-])/g, '\\$1');
}

function buildElementSelector(el, srcUrl = '') {
  if (!el || el.nodeType !== 1) return '';
  const tag = (el.tagName || '').toLowerCase();
  if (!tag || tag === 'html' || tag === 'body') return '';

  // 1. Clean non-random element ID
  if (el.id && el.id.length <= 64 && !/^\d/.test(el.id)) {
    return `#${cssEscIdent(el.id)}`;
  }

  // 2. Image element matched by its stable filename/path tail
  if (tag === 'img') {
    const raw = srcUrl || el.currentSrc || el.getAttribute('src') || '';
    if (raw && !raw.startsWith('data:')) {
      try {
        const u = new URL(raw, location.href);
        const tail = (u.pathname.split('/').filter(Boolean).slice(-2).join('/') || u.pathname).slice(0, 80);
        if (tail && tail.length >= 3) {
          const safe = tail.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
          return `img[src*="${safe}"]`;
        }
      } catch {}
    }
  }

  // 3. Compact path with stable classes (up to 3 levels)
  const parts = [];
  let cur = el;
  for (let depth = 0; depth < 3 && cur && cur.nodeType === 1 && cur.tagName !== 'BODY' && cur.tagName !== 'HTML'; depth++) {
    const t = cur.tagName.toLowerCase();
    if (cur.id && cur.id.length <= 64 && !/^\d/.test(cur.id)) {
      parts.unshift(`#${cssEscIdent(cur.id)}`);
      break;
    }
    const clsList = typeof cur.className === 'string'
      ? cur.className.trim().split(/\s+/).filter((c) => c.length >= 2 && c.length <= 36 && !/[[\]:!/]/.test(c)).slice(0, 2)
      : [];
    if (clsList.length > 0) {
      parts.unshift(t + clsList.map((c) => `.${cssEscIdent(c)}`).join(''));
    } else if (cur.parentElement) {
      let idx = 1;
      let sib = cur.previousElementSibling;
      while (sib) {
        if (sib.tagName === cur.tagName) idx++;
        sib = sib.previousElementSibling;
      }
      parts.unshift(`${t}:nth-of-type(${idx})`);
    } else {
      parts.unshift(t);
    }
    cur = cur.parentElement;
  }
  return parts.join(' > ');
}

function escapeRegExp(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

async function toggleContextElementRule(srcUrl) {
  const host = normalizeHost(location.hostname);
  if (!host) return false;
  let el = lastContextTarget && typeof lastContextTarget.deref === 'function' ? lastContextTarget.deref() : null;
  if ((!el || !el.isConnected) && srcUrl) {
    try {
      const imgs = document.querySelectorAll('img');
      for (let i = 0; i < imgs.length; i++) {
        if (imgs[i].currentSrc === srcUrl || imgs[i].src === srcUrl) {
          el = imgs[i];
          break;
        }
      }
    } catch {}
  }
  if (!el || !el.isConnected) return false;
  if (el.tagName === 'PATH' || el.tagName === 'G' || el.tagName === 'CIRCLE' || el.tagName === 'RECT') {
    el = el.closest('svg') || el;
  }
  const sel = buildElementSelector(el, srcUrl);
  if (!sel) return false;

  const cfg = await storageGet();
  const prevCss = (cfg.customCss && cfg.customCss[host]) || '';
  const markerStart = `/* dl-el:${sel} */`;
  const blockRe = new RegExp(`(?:^|\\n)${escapeRegExp(markerStart)}\\n[^\\n]*\\n?`, 'g');

  let nextCss;
  if (blockRe.test(prevCss)) {
    // Already customized -> remove rule to restore default behavior
    nextCss = prevCss.replace(blockRe, '\n').trim();
  } else {
    // Determine whether to restore (remove filter) or invert
    let hasFilter = el.getAttribute('data-dl-inv') === '1' || el.getAttribute('data-dl-dim') === '1';
    if (!hasFilter) {
      try {
        const f = getComputedStyle(el).filter;
        if (f && f !== 'none') hasFilter = true;
      } catch {}
    }
    const rule = hasFilter
      ? `${sel}{filter:none!important}`
      : `${sel}{filter:invert(0.9) hue-rotate(180deg)!important}`;
    nextCss = (prevCss ? prevCss.trim() + '\n' : '') + `${markerStart}\n${rule}`;
  }

  if (nextCss) cfg.customCss[host] = nextCss;
  else delete cfg.customCss[host];
  await storageSet(cfg);
  return true;
}

// Guard against running on non-HTML XML/SVG documents (e.g. raw RSS feeds or standalone SVG files)
const isHtmlDoc = !document.contentType || /html|xhtml/i.test(document.contentType);

if (isHtmlDoc && !window.__darkliteStarted) {
  window.__darkliteStarted = true;

  document.addEventListener('contextmenu', (e) => {
    try {
      lastContextTarget = e.target && e.target.nodeType === 1 ? new WeakRef(e.target) : null;
    } catch {
      lastContextTarget = null;
    }
  }, true);

  let lastSentTabSig = '';
  const engine = new DarkLiteEngine({
    fetchCss: async (url, themeHash) => {
      const resp = await sendRuntimeMessage({ type: 'FETCH_CSS', url, themeHash });
      if (resp && (typeof resp.css === 'string' || resp.compiledCss !== undefined)) return resp;
      // Fallback for CORS-enabled SVG/CSS assets if background worker filters content-type
      try {
        const r = await fetch(url, { mode: 'cors', credentials: 'omit' });
        if (r.ok) {
          const css = await r.text();
          if (css && css.length < 2500000) return { css };
        }
      } catch {}
      return null;
    },
    cacheCompiledCss: (url, themeHash, compiledCss) => {
      sendRuntimeMessage({ type: 'CACHE_CSS', url, themeHash, compiledCss });
    },
    putHostDelta: (host, key, css, meta) => {
      if (host) sendRuntimeMessage({ type: 'PUT_HOST_DELTA', host, key, css, meta });
    },
    probeImage: (req) => sendRuntimeMessage({ type: 'PROBE_IMAGE', ...req }),
    getHostDarkHint,
    setHostDarkHint,
    onStateChange: (state) => {
      if (!IS_TOP || !state) return;
      const sig = `${state.active ? 1 : 0}|${state.status}|${state.reason}`;
      if (sig === lastSentTabSig) return;
      // Manifest default icon is already ON with empty badge; skip initial wake-SW IPC when in default active state!
      if (!lastSentTabSig && state.active && state.status === 'active' && state.reason === 'active') {
        lastSentTabSig = sig;
        return;
      }
      lastSentTabSig = sig;
      sendRuntimeMessage({
        type: 'TAB_STATE',
        state: { active: state.active, status: state.status, reason: state.reason },
      });
    },
  });

  // 1. Synchronous zero-FOUC curtain + synchronous warm start from sessionStorage (eliminates storage IPC waterfall!)
  const cached = readSyncCache();
  let startedFromCache = false;
  if (cached) {
    if (document.readyState !== 'complete') {
      engine.applyEarlyCurtain(cached);
    }
    if (cached.brightness !== undefined) {
      startedFromCache = true;
      try {
        engine.start(cached);
      } catch (err) {
        startedFromCache = false;
        if (typeof engine._recordError === 'function') engine._recordError('start-cache', err);
      }
    }
  } else {
    // Apply default curtain on fresh HTTP(S) top-level and embedded frame navigations before load completes
    const isWebProto = location.protocol === 'http:' || location.protocol === 'https:';
    if ((IS_TOP || isWebProto) && document.readyState !== 'complete') {
      engine.applyEarlyCurtain(DEFAULT_CONFIG);
    }
  }

  // 2. Load authoritative config from extension storage (and pre-hydrate cross-tab host delta cache in parallel!)
  const isHttpHost = !!(engine.host && (location.protocol === 'http:' || location.protocol === 'https:'));
  const hostDeltaPromise = (!startedFromCache && isHttpHost)
    ? Promise.race([
        sendRuntimeMessage({ type: 'GET_HOST_DELTAS', host: engine.host }).then((r) => (r && Array.isArray(r.entries) ? r.entries : null)),
        new Promise((r) => setTimeout(() => r(null), document.readyState === 'loading' ? 2 : 4)),
      ])
    : Promise.resolve(null);

  Promise.all([loadConfig(), hostDeltaPromise]).then(([cfg, hostDeltas]) => {
    if (hostDeltas && typeof engine.hydrateSheetCache === 'function') {
      engine.hydrateSheetCache(hostDeltas);
    }
    const changed = writeSyncCache(cfg, engine.host);
    try {
      if (!startedFromCache) {
        engine.start(cfg);
      } else if (changed) {
        engine.applyConfig(cfg);
      }
    } catch (err) {
      if (typeof engine._recordError === 'function') engine._recordError('start', err);
    }
  });

  // 2b. Zero-overhead automatic telemetry reporter (top-level web pages only, strictly off critical path)
  if (IS_TOP && (location.protocol === 'http:' || location.protocol === 'https:')) {
    let telemetrySent = false;
    let telemetryTimer = 0;

    const flushTelemetry = () => {
      if (telemetrySent) return;
      if (!engine.host || engine.status === 'probing') return;
      telemetrySent = true;
      clearTimeout(telemetryTimer);
      try {
        const st = engine.getState();
        sendRuntimeMessage({
          type: 'TELEMETRY_EVENT',
          sample: {
            ts: Date.now(),
            host: st.host,
            status: st.status,
            reason: st.reason,
            mode: st.mode,
            metrics: st.metrics,
          },
        });
      } catch {}
    };

    const scheduleTelemetry = () => {
      if (telemetrySent) return;
      clearTimeout(telemetryTimer);
      telemetryTimer = setTimeout(() => {
        if (typeof requestIdleCallback === 'function') {
          requestIdleCallback(flushTelemetry, { timeout: 2000 });
        } else {
          flushTelemetry();
        }
      }, 2500);
    };

    if (document.readyState === 'complete') scheduleTelemetry();
    else window.addEventListener('load', scheduleTelemetry, { once: true });

    const onVisChange = () => {
      if (document.visibilityState === 'hidden') {
        flushTelemetry();
        if (telemetrySent) document.removeEventListener('visibilitychange', onVisChange);
      }
    };
    document.addEventListener('visibilitychange', onVisChange, { passive: true });
    window.addEventListener('pagehide', flushTelemetry, { once: true, passive: true });
  }

  // 3. Live sync whenever settings change in Popup, Options, or via keyboard shortcut / context menu
  api.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local' || !changes[STORAGE_KEY]) return;
    const next = mergeConfig(changes[STORAGE_KEY].newValue);
    writeSyncCache(next, engine.host);
    engine.applyConfig(next);
  });

  // 4. Respond to popup / background telemetry, schedule & context menu requests
  api.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (!msg || typeof msg !== 'object') return false;
    if (msg.type === 'GET_STATE' && IS_TOP) {
      sendResponse(engine.getState());
      return false;
    }
    if (msg.type === 'RECHECK_SCHEDULE') {
      engine.applyConfig(engine.config);
      if (IS_TOP) sendResponse(engine.getState());
      return false;
    }
    if (msg.type === 'PREVIEW_CONFIG') {
      engine.applyConfig(mergeConfig(msg.config));
      if (IS_TOP) sendResponse(engine.getState());
      return false;
    }
    if (msg.type === 'TOGGLE_CONTEXT_ELEMENT') {
      toggleContextElementRule(msg.srcUrl || '').then((ok) => sendResponse({ ok }));
      return true;
    }
    return false;
  });
}
