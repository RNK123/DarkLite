// Extension content script glue (works identically on Chromium MV3 & Firefox MV3).
import { DEFAULT_CONFIG, mergeConfig, normalizeHost } from '../core/config.js';
import { resolveSiteState } from '../core/site-rules.js';
import /*@lazy*/ { DarkLiteEngine } from '../core/engine.js';
import { api, STORAGE_KEY, ND_STORE_KEY, storageGet, storageGetKeys, storageSet, storageSetObj, sendRuntimeMessage } from './storage.js';
import { SUPPORTS_ADOPTED, acquireAdoptedLock, releaseAdoptedLock, sameSheet } from '../core/engine-sheet-utils.js';

const ND_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const ND_MAX_ENTRIES = 250;
const SESSION_CACHE_KEY = '__dl_cfg_v1__';
const IS_TOP = window.self === window.top;
let ndCache = {};
let lastContextTarget = null;
let lastSyncCacheRaw = '';
let storageWriteChain = Promise.resolve();

function queueStorageWrite(fn) {
  const next = storageWriteChain.then(fn, fn);
  storageWriteChain = next.catch(() => {});
  return next;
}

async function loadConfig() {
  const data = await storageGetKeys(IS_TOP ? [STORAGE_KEY, ND_STORE_KEY] : [STORAGE_KEY]);
  if (IS_TOP && data && data[ND_STORE_KEY] && typeof data[ND_STORE_KEY] === 'object') ndCache = data[ND_STORE_KEY];
  return mergeConfig(data && data[STORAGE_KEY]);
}

function getHostDarkHint(key) {
  const rec = ndCache[key];
  if (!Array.isArray(rec) || rec.length < 2) return null;
  if (Date.now() - rec[1] > ND_TTL_MS) return null;
  return rec[0] === 'e' || rec[0] === 'd' || rec[0] === 'l' ? rec[0] : null;
}

const pendingNdUpdates = new Map();
let ndFlushTimer = 0;

function flushPendingNdHints() {
  if (ndFlushTimer) ndFlushTimer = 0;
  if (pendingNdUpdates.size === 0) return;
  const pending = [...pendingNdUpdates.entries()];
  pendingNdUpdates.clear();
  queueStorageWrite(() =>
    storageGetKeys(ND_STORE_KEY)
      .then((data) => {
        const fresh = (data && data[ND_STORE_KEY] && typeof data[ND_STORE_KEY] === 'object')
          ? { ...data[ND_STORE_KEY] }
          : { ...ndCache };
        for (const [pKey, pVal] of pending) {
          delete fresh[pKey];
          fresh[pKey] = pVal;
        }
        const freshKeys = Object.keys(fresh);
        if (freshKeys.length > ND_MAX_ENTRIES) {
          for (let i = 0; i < freshKeys.length - ND_MAX_ENTRIES; i++) delete fresh[freshKeys[i]];
        }
        ndCache = fresh;
        return storageSetObj({ [ND_STORE_KEY]: fresh });
      })
  ).catch(() => {});
}

window.addEventListener('pagehide', () => { flushPendingNdHints(); }, { passive: true });
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') flushPendingNdHints(); }, { passive: true });

function clearDlSkipAndInstallHook() {
  try {
    const rt = document.documentElement;
    if (rt && rt.hasAttribute && rt.hasAttribute('data-dl-skip')) {
      rt.removeAttribute('data-dl-skip');
      if (engine && typeof engine.markAllSheetsDirty === 'function') {
        engine.markAllSheetsDirty();
      }
      window.dispatchEvent(new CustomEvent('__dl_hook_install__'));
    }
  } catch {}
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
  pendingNdUpdates.set(key, [val, now]);
  if (!ndFlushTimer) {
    ndFlushTimer = 1;
    Promise.resolve().then(() => {
      ndFlushTimer = 0;
      if (pendingNdUpdates.size === 0) return;
      const pending = [...pendingNdUpdates.entries()];
      pendingNdUpdates.clear();
      queueStorageWrite(() =>
        storageGetKeys(ND_STORE_KEY)
          .then((data) => {
            const fresh = (data && data[ND_STORE_KEY] && typeof data[ND_STORE_KEY] === 'object')
              ? { ...data[ND_STORE_KEY] }
              : { ...ndCache };
            for (const [pKey, pVal] of pending) {
              delete fresh[pKey];
              fresh[pKey] = pVal;
            }
            const freshKeys = Object.keys(fresh);
            if (freshKeys.length > ND_MAX_ENTRIES) {
              for (let i = 0; i < freshKeys.length - ND_MAX_ENTRIES; i++) delete fresh[freshKeys[i]];
            }
            ndCache = fresh;
            return storageSetObj({ [ND_STORE_KEY]: fresh });
          })
      ).catch(() => {});
    });
  }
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
  const { customCss: _c, ...rest } = cfg;
  return JSON.stringify({ ...rest, customCss: hostCss });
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

  return queueStorageWrite(async () => {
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
  });
}

// Guard against running on non-HTML XML/SVG documents (e.g. raw RSS feeds or standalone SVG files)
const isHtmlDoc = !document.contentType || /html|xhtml/i.test(document.contentType);

function clearBootCurtain() {
  if (window.__dlBootTimer) {
    clearTimeout(window.__dlBootTimer);
    window.__dlBootTimer = 0;
  }
  const b = window.__dlBootCurtain;
  if (!b) return;
  window.__dlBootCurtain = null;
  if (typeof b.replaceSync === 'function' && 'adoptedStyleSheets' in document) {
    try {
      window.__dlSettingAdopted = true;
      acquireAdoptedLock(document);
      const cur = document.adoptedStyleSheets;
      const next = [];
      if (cur) for (let i = 0; i < cur.length; i++) if (!sameSheet(cur[i], b)) next.push(cur[i]);
      try {
        document.adoptedStyleSheets = next;
      } catch {
        const uw = document.defaultView || window.wrappedJSObject || null;
        if (uw && typeof uw.Array === 'function') {
          const pa = new uw.Array();
          for (let i = 0; i < next.length; i++) pa.push(next[i]);
          document.adoptedStyleSheets = pa;
        }
      }
    } catch {} finally {
      releaseAdoptedLock(document);
      window.__dlSettingAdopted = false;
    }
  } else if (b.parentNode) {
    try { b.parentNode.removeChild(b); } catch {}
  }
}

if (isHtmlDoc && !window.__darkliteStarted) {
  window.__darkliteStarted = true;

  const pageHost = normalizeHost(location.hostname);
  let lastSentTabSig = '';
  let engine = null;
  let contextMenuAttached = false;
  let latestConfig = null;
  let skipState = null;

  const reportTabState = (state) => {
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
  };

  const ensureContextMenu = () => {
    if (contextMenuAttached) return;
    contextMenuAttached = true;
    document.addEventListener('contextmenu', (e) => {
      try {
        lastContextTarget = e.target && e.target.nodeType === 1 ? new WeakRef(e.target) : null;
      } catch {
        lastContextTarget = null;
      }
    }, true);
  };

  const getEngine = () => {
    if (engine) return engine;
    ensureContextMenu();
    engine = new DarkLiteEngine({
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
      probeImage: (req) => sendRuntimeMessage({ type: 'PROBE_IMAGE', ...req }),
      getHostDarkHint,
      setHostDarkHint,
      onStateChange: reportTabState,
    });
    return engine;
  };

  const resolveSkipState = (cfg) => {
    const prefersDark = !!(window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches);
    const site = resolveSiteState(cfg, pageHost, { prefersDark });
    if (!site.active) {
      return { status: 'disabled', reason: site.reason, mode: site.theme.mode };
    }
    return null;
  };

  const getLightweightState = () => {
    if (engine) return engine.getState();
    const st = skipState || {
      status: 'disabled',
      reason: 'disabled',
      mode: (latestConfig && latestConfig.mode) || DEFAULT_CONFIG.mode,
    };
    return {
      active: false,
      host: pageHost,
      status: st.status,
      reason: st.reason,
      mode: st.mode,
      metrics: {
        initMs: 0,
        sheets: 0,
        rules: 0,
        deltaBytes: 0,
        cacheHits: 0,
        remoteFailed: 0,
        curtainTimeout: false,
      },
    };
  };

  // 1. Synchronous zero-FOUC curtain + synchronous warm start from sessionStorage (eliminates storage IPC waterfall!)
  const bootState = window.__dlBootState;
  const bootSkipReason = bootState && bootState.skip ? String(bootState.reason || '') : '';
  const bootNativeDark = bootSkipReason.startsWith('native-dark');
  const cached = readSyncCache();
  let startedFromCache = false;
  if (bootSkipReason && !bootNativeDark) {
    skipState = {
      status: 'disabled',
      reason: bootSkipReason,
      mode: (cached && cached.mode) || DEFAULT_CONFIG.mode,
    };
  } else if (bootNativeDark) {
    // Suppress applyEarlyCurtain() on native-dark hints; loadConfig() will instantiate & start DarkLiteEngine.
  } else if (cached) {
    const cachedSkip = resolveSkipState(cached);
    if (cachedSkip) {
      skipState = cachedSkip;
      clearBootCurtain();
    } else {
      const eng = getEngine();
      if (document.readyState !== 'complete') {
        eng.applyEarlyCurtain(cached);
      }
      if (cached.brightness !== undefined) {
        startedFromCache = true;
        try {
          eng.start(cached);
        } catch (err) {
          startedFromCache = false;
          if (typeof eng._recordError === 'function') eng._recordError('start-cache', err);
        }
      }
    }
  } else if (!window.__dlBootCurtain) {
    // Apply lightweight anti-flash curtain on fresh HTTP(S) visits without instantiating
    // full DarkLiteEngine / contextmenu listener until loadConfig() confirms the site is active.
    const isWebProto = location.protocol === 'http:' || location.protocol === 'https:';
    const bootSkip = !!(window.__dlBootState && window.__dlBootState.skip);
    if ((IS_TOP || isWebProto) && !bootSkip && document.readyState !== 'complete' && !resolveSkipState(DEFAULT_CONFIG)) {
      const root = document.documentElement;
      if (root) {
        const bg = DEFAULT_CONFIG.bgColor;
        const fg = DEFAULT_CONFIG.textColor;
        const sel = 'body *:not(img):not(video):not(picture):not(canvas):not(svg *)';
        const veilCss =
          `html,body{background-color:${bg}!important;color:${fg}!important;color-scheme:dark!important;transition:none!important;animation-duration:0s!important;}` +
          `iframe{color-scheme:dark!important;}` +
          `${sel},${sel}::before,${sel}::after{background-color:${bg}!important;background-image:none!important;color:${fg}!important;border-color:rgba(128,128,128,.25)!important;box-shadow:none!important;transition:none!important;animation-duration:0s!important;}`;
        let boot = null;
        const SC = (document.defaultView && typeof document.defaultView.CSSStyleSheet === 'function' && document.defaultView.CSSStyleSheet)
          || (window.wrappedJSObject && typeof window.wrappedJSObject.CSSStyleSheet === 'function' && window.wrappedJSObject.CSSStyleSheet)
          || (typeof CSSStyleSheet === 'function' && CSSStyleSheet);
        if (SC && 'adoptedStyleSheets' in document) {
          try {
            let s;
            try { s = new SC({ media: 'screen' }); } catch { s = new SC(); }
            try { if (s.media && !s.media.mediaText) s.media.mediaText = 'screen'; } catch {}
            s.replaceSync(veilCss);
            try { s.__dlOwned = true; s.__dlCurtain = true; } catch {}
            const cur = document.adoptedStyleSheets;
            const next = [];
            if (cur) for (let i = 0; i < cur.length; i++) next.push(cur[i]);
            next.push(s);
            window.__dlSettingAdopted = true;
            acquireAdoptedLock(document);
            try {
              try {
                document.adoptedStyleSheets = next;
                if (document.adoptedStyleSheets && document.adoptedStyleSheets.length >= next.length) boot = s;
              } catch {
                const uw = document.defaultView || window.wrappedJSObject || null;
                if (uw && typeof uw.Array === 'function') {
                  const pa = new uw.Array();
                  for (let i = 0; i < next.length; i++) pa.push(next[i]);
                  document.adoptedStyleSheets = pa;
                  if (document.adoptedStyleSheets && document.adoptedStyleSheets.length >= next.length) boot = s;
                }
              }
            } finally {
              releaseAdoptedLock(document);
              window.__dlSettingAdopted = false;
            }
          } catch {}
        }
        if (!boot) {
          try {
            const st = document.createElement('style');
            st.id = '__dl-boot-curtain';
            st.media = 'screen';
            st.textContent = veilCss;
            root.appendChild(st);
            boot = st;
          } catch {}
        }
        if (boot) {
          window.__dlBootCurtain = boot;
          window.__dlBootTimer = setTimeout(clearBootCurtain, 2200);
        }
      }
    }
  }

  // 2. Load authoritative config from extension storage
  loadConfig().then((cfg) => {
    latestConfig = cfg;
    if (!engine) {
      const skip = resolveSkipState(cfg);
      if (skip) {
        skipState = skip;
        clearBootCurtain();
        reportTabState({ active: false, status: skip.status, reason: skip.reason });
        queueMicrotask(() => writeSyncCache(cfg, pageHost));
        return;
      }
    }
    skipState = null;
    clearDlSkipAndInstallHook();
    const eng = getEngine();
    try {
      if (!startedFromCache) {
        eng.start(cfg);
        queueMicrotask(() => writeSyncCache(cfg, pageHost));
      } else if (writeSyncCache(cfg, pageHost)) {
        eng.applyConfig(cfg);
      }
    } catch (err) {
      clearBootCurtain();
      if (typeof eng._recordError === 'function') eng._recordError('start', err);
    }
  }).catch(() => {
    clearBootCurtain();
  });

  // 2b. Zero-overhead automatic telemetry reporter (top-level web pages only, strictly off critical path)
  if (IS_TOP && (location.protocol === 'http:' || location.protocol === 'https:')) {
    let telemetrySent = false;
    let postLoadSent = false;
    let telemetryTimer = 0;
    let baseMetrics = null;
    let extVersion = '';
    try {
      if (api.runtime && typeof api.runtime.getManifest === 'function') {
        extVersion = String(api.runtime.getManifest().version || '');
      }
    } catch {}

    const flushTelemetry = () => {
      if (telemetrySent) return;
      const st = engine ? engine.getState() : (skipState ? getLightweightState() : null);
      if (!st || !st.host || st.status === 'probing') return;
      telemetrySent = true;
      clearTimeout(telemetryTimer);
      const m = st.metrics || {};
      baseMetrics = {
        mutationPasses: m.mutationPasses || 0,
        totalUpdateMs: m.totalUpdateMs || 0,
        maxUpdateMs: m.maxUpdateMs || 0,
        sheetsFailed: m.sheetsFailed || 0,
        inlineTouched: m.inlineTouched || 0,
        errorsLen: Array.isArray(m.errors) ? m.errors.length : 0,
      };
      try {
        sendRuntimeMessage({
          type: 'TELEMETRY_EVENT',
          sample: {
            ts: Date.now(),
            v: extVersion,
            host: st.host,
            status: st.status,
            reason: st.reason,
            mode: st.mode,
            metrics: st.metrics,
          },
        });
      } catch {}
    };

    const flushPostLoadDelta = () => {
      if (!telemetrySent || postLoadSent || !engine || !baseMetrics) return;
      const st = engine.getState();
      if (!st || !st.host || !st.metrics) return;
      const m = st.metrics;
      const deltaPasses = Math.max(0, (m.mutationPasses || 0) - baseMetrics.mutationPasses);
      const deltaUpdateMs = Math.max(0, Math.round(((m.totalUpdateMs || 0) - baseMetrics.totalUpdateMs) * 100) / 100);
      const maxUp = m.maxUpdateMs || 0;
      const deltaFailed = Math.max(0, (m.sheetsFailed || 0) - baseMetrics.sheetsFailed);
      const deltaInline = Math.max(0, (m.inlineTouched || 0) - baseMetrics.inlineTouched);
      const errs = Array.isArray(m.errors) ? m.errors.slice(baseMetrics.errorsLen) : [];
      const hasNotableActivity =
        errs.length > 0 ||
        deltaFailed > 0 ||
        maxUp >= 25 ||
        deltaUpdateMs >= 50 ||
        deltaInline >= 200;
      if (!hasNotableActivity) return;
      postLoadSent = true;
      try {
        sendRuntimeMessage({
          type: 'TELEMETRY_UPDATE',
          sample: {
            ts: Date.now(),
            v: extVersion,
            host: st.host,
            status: st.status,
            reason: st.reason,
            mode: st.mode,
            metrics: {
              maxUpdateMs: maxUp,
              totalUpdateMs: deltaUpdateMs,
              mutationPasses: deltaPasses,
              inlineTouched: m.inlineTouched || 0,
              sheetsFailed: deltaFailed,
              errors: errs,
            },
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
        if (!telemetrySent) flushTelemetry();
        else flushPostLoadDelta();
        if (telemetrySent && postLoadSent) document.removeEventListener('visibilitychange', onVisChange);
      }
    };
    document.addEventListener('visibilitychange', onVisChange, { passive: true });
    window.addEventListener('pagehide', () => {
      if (!telemetrySent) flushTelemetry();
      else flushPostLoadDelta();
    }, { once: true, passive: true });
  }

  // 3. Live sync whenever settings change in Popup, Options, or via keyboard shortcut / context menu
  api.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local' || !changes[STORAGE_KEY]) return;
    const next = mergeConfig(changes[STORAGE_KEY].newValue);
    latestConfig = next;
    writeSyncCache(next, pageHost);
    if (engine) {
      engine.applyConfig(next);
    } else {
      const skip = resolveSkipState(next);
      if (skip) {
        skipState = skip;
        reportTabState({ active: false, status: skip.status, reason: skip.reason });
      } else {
        skipState = null;
        clearDlSkipAndInstallHook();
        getEngine().start(next);
      }
    }
  });

  // 4. Respond to popup / background telemetry, schedule & context menu requests
  api.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (!msg || typeof msg !== 'object') return false;
    if (msg.type === 'GET_STATE' && IS_TOP) {
      sendResponse(getLightweightState());
      return false;
    }
    if (msg.type === 'RECHECK_SCHEDULE') {
      if (engine) {
        engine.applyConfig(engine.config);
      } else if (latestConfig) {
        const skip = resolveSkipState(latestConfig);
        if (!skip) {
          skipState = null;
          clearDlSkipAndInstallHook();
          getEngine().start(latestConfig);
        } else {
          skipState = skip;
        }
      }
      if (IS_TOP) sendResponse(getLightweightState());
      return false;
    }
    if (msg.type === 'PREVIEW_CONFIG') {
      const next = mergeConfig(msg.config);
      latestConfig = next;
      const hadEngine = !!engine;
      clearDlSkipAndInstallHook();
      const eng = getEngine();
      if (hadEngine) eng.applyConfig(next);
      else eng.start(next);
      if (IS_TOP) sendResponse(eng.getState());
      return false;
    }
    if (msg.type === 'TOGGLE_CONTEXT_ELEMENT') {
      Promise.resolve(toggleContextElementRule(msg.srcUrl || '')).then(
        (ok) => sendResponse({ ok }),
        () => sendResponse({ ok: false }),
      );
      return true;
    }
    return false;
  });
}
