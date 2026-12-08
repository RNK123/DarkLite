// Cross-origin stylesheet prefetching, sessionStorage delta cache, anti-flash remote veil,
// remote CSS fetching, and cross-origin @import recursion attached to DarkLiteEngine.prototype.

import { ROLE } from './constants.js';
import /*@lazy*/ { compileCssText } from './sheet-text.js';
import /*@lazy*/ { hashString } from './sheet-base-css.js';
import {
  FONT_ONLY_CSS_RE,
  SKIP_PROBE_WAIT_RE,
  buildVeilCss,
  updateStyleSheet,
} from './engine-sheet-utils.js';

const SHADOW_PREFIX_TO_ROLE = Object.freeze({
  b: ROLE.BG,
  t: ROLE.TEXT,
  r: ROLE.BORDER,
  i: ROLE.BG_IMG,
  s: ROLE.SHADOW,
  rb: ROLE.RGB_BG,
  rt: ROLE.RGB_TEXT,
  rr: ROLE.RGB_BORDER,
  rs: ROLE.RGB_SHADOW,
  hb: ROLE.HSL_BG,
  ht: ROLE.HSL_TEXT,
  hr: ROLE.HSL_BORDER,
  hs: ROLE.HSL_SHADOW,
  ob: ROLE.OKLCH_BG,
  ot: ROLE.OKLCH_TEXT,
  or: ROLE.OKLCH_BORDER,
  os: ROLE.OKLCH_SHADOW,
});
const CACHED_SHADOW_USE_RE = /var\(\s*--_dl-(rb|rt|rr|rs|hb|ht|hr|hs|ob|ot|or|os|[btris])-([a-zA-Z0-9_-]+)/g;

const SESSION_XCSS_KEY = '__dl_xc_v2__';
const SESSION_XCSS_MAX_ITEM = 300000;
const SESSION_XCSS_MAX_TOTAL = 1200000;
const SESSION_XCSS_MAX_ENTRIES = 16;
const SHEET_CACHE_IDX_KEY = '__dl_xc_i3__';
const SHEET_CACHE_PREFIX = '__dl_x3_';
const SHEET_CACHE_MAX_ITEM = 1500000;
const SHEET_CACHE_MAX_TOTAL = 3500000;
const SHEET_CACHE_MAX_ENTRIES = 28;
const VEIL_TIMEOUT_MS = 2000;

export const remoteMethods = {
  _isCrossOriginHref(href) {
    if (!href) return false;
    try {
      const u = new URL(href, this.win.location && this.win.location.href ? this.win.location.href : undefined);
      if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
      const curOrigin = this.win.location && this.win.location.origin;
      return !!curOrigin && u.origin !== curOrigin;
    } catch {
      return false;
    }
  },

  _prefetchRemoteUrl(href, link = null) {
    if (!href || !this.active || this.mode !== 'dynamic') return;
    if (FONT_ONLY_CSS_RE.test(href) || SKIP_PROBE_WAIT_RE.test(href)) return;
    if (!this._isCrossOriginHref(href)) return;
    if (this.remoteRawCache.has(href) || this.remoteInFlight.has(href)) return;
    const cachedRec = this._readSessionRemoteDelta(href, this.themeHash);
    if (cachedRec && !cachedRec.hv && !cachedRec.stale) return;
    // Engage anti-flash veil immediately when an uncached cross-origin <link> is discovered
    // so Gecko/Blink cannot paint a bright white frame between stylesheet download & link.onload!
    const engageVeil = !cachedRec && !this.prefetchedVeilUrls.has(href);
    const gen = this._teardownGen;
    if (engageVeil) {
      this.prefetchedVeilUrls.add(href);
      this.pendingRemoteCount++;
      this._engageRemoteVeil();
      this._commitAdoptedOrder();
    }
    const p = this._fetchRemoteRaw(href);
    if (engageVeil) {
      const releaseSlot = () => {
        this.prefetchedVeilUrls.delete(href);
        if (this._teardownGen !== gen) return;
        this.pendingRemoteCount = Math.max(0, this.pendingRemoteCount - 1);
        if (this.pendingRemoteCount === 0) this._releaseRemoteVeil();
      };
      p.finally(() => {
        if (this._teardownGen !== gen) {
          this.prefetchedVeilUrls.delete(href);
          return;
        }
        // If prefetch finished BEFORE the browser's <link> finished loading, keep the veil alive
        // until <link> fires load/error (so it cannot paint white in the gap before link.onload compiles it!).
        if (link && !link.sheet && !this.failedLinks.has(link) && link.isConnected) {
          let settled = false;
          const finishLink = () => {
            if (settled) return;
            settled = true;
            if (this._teardownGen === gen && this.active && this.mode === 'dynamic' && link.sheet) {
              this._syncAllDocumentSheets();
              this._flushVarSheet();
              this._commitAdoptedOrder();
            }
            releaseSlot();
          };
          link.addEventListener('load', finishLink, { once: true });
          link.addEventListener('error', finishLink, { once: true });
          return;
        }
        if (link && link.sheet && this.active && this.mode === 'dynamic') {
          this._syncAllDocumentSheets();
          this._flushVarSheet();
          this._commitAdoptedOrder();
        }
        releaseSlot();
      });
    }
  },

  _prefetchPendingLinks() {
    if (!this.active || this.mode !== 'dynamic') return false;
    if (!this.doc || typeof this.doc.querySelectorAll !== 'function') return false;
    const links = this.doc.querySelectorAll('link[rel~="stylesheet" i]');
    let hasPendingBlocking = false;
    for (let i = 0; i < links.length; i++) {
      const link = links[i];
      if (link.disabled || this.failedLinks.has(link)) continue;
      const media = (link.getAttribute('media') || '').trim().toLowerCase();
      if (media && /^(?:only\s+)?print\b/.test(media) && !media.includes(',')) continue;
      if (media && media !== 'all' && media !== 'screen' && this.win.matchMedia) {
        try { if (!this.win.matchMedia(media).matches) continue; } catch {}
      }
      const href = link.href || link.getAttribute('href') || '';
      if (!link.sheet) {
        this._watchStylesheetLink(link);
        if (href) {
          this._prefetchRemoteUrl(href, link);
          if (!SKIP_PROBE_WAIT_RE.test(href)) hasPendingBlocking = true;
        } else {
          hasPendingBlocking = true;
        }
      }
    }
    return hasPendingBlocking;
  },

  _watchStylesheetLink(link) {
    if (!link || this.watchedLinks.has(link)) return;
    this.watchedLinks.add(link);
    link.addEventListener('load', () => {
      if (this.status === 'probing') {
        // Resolve synchronously right inside load event BEFORE browser paints the first frame!
        this._tryResolveProbe(false);
      } else if (this.active && this.mode === 'dynamic') {
        // Compile immediately (zero 16ms rAF white flash between stylesheet load and first paint!)
        this._syncAllDocumentSheets();
        this._flushVarSheet();
        this._commitAdoptedOrder();
        if (this.curtainSheet && this.doc.readyState !== 'loading' && this.doc.body && !this._hasPendingHeadStylesheets()) {
          this.removeEarlyCurtain();
        }
        this._scheduleUiIconScan(this.doc.body);
        if (this.config.autoDetectDark && this.reason !== 'site-forced' && this.doc.body) {
          this._queueThemeRecheck(false);
        }
      } else if (this.status === 'paused-native-dark' && this.doc.body) {
        this._queueThemeRecheck(false);
      }
    }, { once: true });
    link.addEventListener('error', () => {
      this.failedLinks.add(link);
      if (this.status === 'probing') {
        this._tryResolveProbe(false);
      } else if (this.active && this.curtainSheet && this.doc.readyState !== 'loading' && this.doc.body && !this._hasPendingHeadStylesheets()) {
        this.removeEarlyCurtain();
      }
    }, { once: true });
  },

  _readStorageDeltaStore(storage) {
    if (!storage) return null;
    try {
      const raw = storage.getItem(SESSION_XCSS_KEY);
      if (!raw) {
        if (storage === this.win.sessionStorage) {
          this._sessionDeltaRaw = '';
          this._sessionDeltaStore = null;
        }
        return null;
      }
      if (storage === this.win.sessionStorage && this._sessionDeltaStore && raw === this._sessionDeltaRaw) {
        return this._sessionDeltaStore;
      }
      const parsed = JSON.parse(raw);
      const valid = parsed && typeof parsed === 'object' ? parsed : null;
      if (storage === this.win.sessionStorage) {
        this._sessionDeltaRaw = raw;
        this._sessionDeltaStore = valid;
      }
      return valid;
    } catch {
      return null;
    }
  },

  _flushSessionDeltaStore() {
    this._sessionFlushQueued = false;
    if (!this._sessionDeltaStore || !this.win.sessionStorage) return;
    try {
      const json = JSON.stringify(this._sessionDeltaStore);
      this.win.sessionStorage.setItem(SESSION_XCSS_KEY, json);
      this._sessionDeltaRaw = json;
    } catch {
      const keys = Object.keys(this._sessionDeltaStore);
      if (keys.length > 0) {
        const lastKey = keys[keys.length - 1];
        const compact = { [lastKey]: this._sessionDeltaStore[lastKey] };
        this._sessionDeltaStore = compact;
        try {
          const json = JSON.stringify(compact);
          this.win.sessionStorage.setItem(SESSION_XCSS_KEY, json);
          this._sessionDeltaRaw = json;
        } catch {}
      }
    }
  },

  _writeStorageDeltaStore(storage, key, rec, maxTotal, maxEntries) {
    if (!storage) return;
    try {
      const store = this._readStorageDeltaStore(storage) || {};
      delete store[key];
      store[key] = rec;
      const keys = Object.keys(store);
      let sum = 0;
      for (let i = keys.length - 1; i >= 0; i--) {
        const it = store[keys[i]];
        const sz = it && typeof it.css === 'string' ? (it.css.length + (it.v ? it.v.length : 0)) : 0;
        if (sum + sz > maxTotal || (keys.length - i) > maxEntries) {
          delete store[keys[i]];
        } else {
          sum += sz;
        }
      }
      if (storage === this.win.sessionStorage) {
        this._sessionDeltaStore = store;
        if (!this._sessionFlushQueued) {
          this._sessionFlushQueued = true;
          queueMicrotask(() => this._flushSessionDeltaStore());
        }
        return;
      }
      try {
        storage.setItem(SESSION_XCSS_KEY, JSON.stringify(store));
      } catch {
        try { storage.setItem(SESSION_XCSS_KEY, JSON.stringify({ [key]: rec })); } catch {}
      }
    } catch {}
  },

  _readSessionRemoteDelta(url, themeHash) {
    const key = themeHash + '|' + url;
    try {
      const ssStore = this._readStorageDeltaStore(this.win.sessionStorage);
      const rec = ssStore && ssStore[key];
      if (rec && typeof rec.css === 'string') {
        // NEVER discard non-empty cached `rec.css`! Only treat an empty token-only variable
        // sheet with missing `v` as a cache miss so `remoteVeilSheet` stays engaged.
        if (!rec.css && rec.hv && !rec.v) return null;
        return { css: rec.css, v: rec.v || '', hv: !!rec.hv, stale: false };
      }
      // Fallback for oversized (> 300 KB) cross-origin sheets stored in per-key raw v3 cache
      const ss = this.win.sessionStorage;
      if (ss) {
        const raw = ss.getItem(SHEET_CACHE_PREFIX + hashString('R|' + key));
        if (raw) {
          const nl = raw.indexOf('\n');
          if (nl > 0) {
            const meta = JSON.parse(raw.slice(0, nl));
            if (meta && meta.k === 'R|' + key) {
              const css = raw.slice(nl + 1);
              if (!css && meta.hv && !meta.v) return null;
              return { css, v: meta.v || '', hv: !!meta.hv, stale: false };
            }
          }
        }
      }
    } catch {}
    return null;
  },

  _refreshCachedRemoteVars() {
    if (!this._lastVarCss || !this.themeHash) return;
    for (let i = 0; i < this.orderedEntries.length; i++) {
      const e = this.orderedEntries[i];
      if (e.crossOrigin && e.hasVars && e.href && !e.cached) {
        this._writeSessionRemoteDelta(e.href, this.themeHash, e.css || '', this._lastVarCss, true);
      }
    }
  },

  _writeSessionRemoteDelta(url, themeHash, css, varCss, hasVars) {
    const totalItem = (css ? css.length : 0) + (varCss ? varCss.length : 0);
    if (totalItem <= SESSION_XCSS_MAX_ITEM) {
      const key = themeHash + '|' + url;
      const rec = { css: css || '', v: varCss || '', hv: !!hasVars, t: Date.now() };
      this._writeStorageDeltaStore(this.win.sessionStorage, key, rec, SESSION_XCSS_MAX_TOTAL, SESSION_XCSS_MAX_ENTRIES);
      return;
    }
    if (totalItem <= SHEET_CACHE_MAX_ITEM) {
      this._writeSessionSheetDelta('R|' + themeHash + '|' + url, css || '', { hv: hasVars ? 1 : 0, v: varCss || '' });
    }
  },

  hydrateSheetCache(entries) {
    if (!Array.isArray(entries) || entries.length === 0) return;
    if (!this.memSheetCache) this.memSheetCache = new Map();
    for (let i = 0; i < entries.length; i++) {
      const it = entries[i];
      if (Array.isArray(it) && it.length >= 3 && typeof it[0] === 'string' && typeof it[1] === 'string' && it[2]) {
        this.memSheetCache.set(it[0], { css: it[1], meta: it[2] });
      }
    }
  },

  // Fast in-memory + per-key raw-string sessionStorage delta cache (zero JSON escaping of CSS payloads!).
  // Used for same-origin <link>, large inline <style>, and oversized (> 300 KB) remote sheets.
  _readSessionSheetDelta(cacheKey, expectedRc, curSeenMask, sheetMedia) {
    const matchMeta = (meta, css) => {
      if (!meta) return null;
      if (expectedRc >= 0 && meta.rc !== expectedRc) return null;
      if ((meta.m || '') !== (sheetMedia || '')) return null;
      if ((curSeenMask & ~(meta.sm || 0)) !== 0) return null;
      return {
        css,
        om: meta.om || 0,
        b: !!meta.b,
        d: meta.d || null,
        u: meta.u || null,
        imp: meta.imp || null,
        tr: meta.tr || 0,
        rr: meta.rr || 0,
        sr: meta.sr || 0,
      };
    };
    const memHit = this.memSheetCache && this.memSheetCache.get(cacheKey);
    if (memHit) {
      const matched = matchMeta(memHit.meta, memHit.css);
      if (matched) return matched;
    }
    const ss = this.win && this.win.sessionStorage;
    if (!ss) return null;
    try {
      const raw = ss.getItem(SHEET_CACHE_PREFIX + hashString(cacheKey));
      if (!raw) return null;
      const nl = raw.indexOf('\n');
      if (nl <= 0) return null;
      const meta = JSON.parse(raw.slice(0, nl));
      if (!meta || meta.k !== cacheKey) return null;
      return matchMeta(meta, raw.slice(nl + 1));
    } catch {
      return null;
    }
  },

  _writeSessionSheetDelta(cacheKey, css, meta) {
    const payloadLen = (css ? css.length : 0) + (meta && meta.v ? meta.v.length : 0);
    if (payloadLen > SHEET_CACHE_MAX_ITEM) return;
    if (this.memSheetCache) {
      if (this.memSheetCache.size >= SHEET_CACHE_MAX_ENTRIES) {
        this.memSheetCache.delete(this.memSheetCache.keys().next().value);
      }
      this.memSheetCache.set(cacheKey, { css: css || '', meta });
    }
    if (!this._pendingSheetCacheWrites) this._pendingSheetCacheWrites = new Map();
    const slot = SHEET_CACHE_PREFIX + hashString(cacheKey);
    this._pendingSheetCacheWrites.set(slot, { key: cacheKey, css: css || '', meta });
    if (!this._sheetCacheFlushQueued) {
      this._sheetCacheFlushQueued = true;
      queueMicrotask(() => this._flushSheetCacheWrites());
    }
  },

  _flushSheetCacheWrites() {
    this._sheetCacheFlushQueued = false;
    const pending = this._pendingSheetCacheWrites;
    if (!pending || pending.size === 0) return;
    this._pendingSheetCacheWrites = null;
    const ss = this.win && this.win.sessionStorage;
    try {
      let idx = [];
      if (ss) {
        try {
          const rawIdx = ss.getItem(SHEET_CACHE_IDX_KEY);
          if (rawIdx) {
            const parsed = JSON.parse(rawIdx);
            if (Array.isArray(parsed)) idx = parsed;
          }
        } catch {}
      }

      let total = 0;
      for (let i = 0; i < idx.length; i++) total += idx[i][1] || 0;

      for (const [slot, rec] of pending) {
        const hdrObj = { ...rec.meta, k: rec.key };
        if (hdrObj.u === undefined && rec.css && rec.css.indexOf('--_dl-') !== -1) {
          const uses = this._extractShadowUses(rec.css);
          if (uses) hdrObj.u = uses;
        }
        if (this.memSheetCache && this.memSheetCache.has(rec.key)) {
          this.memSheetCache.set(rec.key, { css: rec.css, meta: hdrObj });
        }
        // Mirror to cross-tab background host delta cache for instant new-tab startup!
        if (this.putHostDelta && this.host && !rec.key.startsWith('R|')) {
          try { this.putHostDelta(this.host, rec.key, rec.css, hdrObj); } catch {}
        }
        if (!ss) continue;
        const value = JSON.stringify(hdrObj) + '\n' + rec.css;
        const sz = value.length;
        if (sz > SHEET_CACHE_MAX_ITEM + 65536) continue;
        // Remove existing entry for slot
        for (let i = idx.length - 1; i >= 0; i--) {
          if (idx[i][0] === slot) {
            total -= idx[i][1] || 0;
            idx.splice(i, 1);
            break;
          }
        }
        // Evict oldest until within budget
        while (idx.length > 0 && (total + sz > SHEET_CACHE_MAX_TOTAL || idx.length >= SHEET_CACHE_MAX_ENTRIES)) {
          const [oldSlot, oldSz] = idx.shift();
          total -= oldSz || 0;
          try { ss.removeItem(oldSlot); } catch {}
        }
        let stored = false;
        for (let attempt = 0; attempt < 4; attempt++) {
          try {
            ss.setItem(slot, value);
            stored = true;
            break;
          } catch {
            if (idx.length === 0) break;
            const [oldSlot, oldSz] = idx.shift();
            total -= oldSz || 0;
            try { ss.removeItem(oldSlot); } catch {}
          }
        }
        if (stored) {
          idx.push([slot, sz]);
          total += sz;
        }
      }
      try { ss.setItem(SHEET_CACHE_IDX_KEY, JSON.stringify(idx)); } catch {}
    } catch {}
  },

  _engageRemoteVeil() {
    if (!this.transformer) return;
    if (!this.remoteVeilSheet) {
      const css = buildVeilCss(this.transformer.bgCss, this.transformer.textCss, this.transformer.borderCss);
      this.remoteVeilSheet = this._makeSheet(css, 'veil');
    }
    clearTimeout(this.remoteVeilTimer);
    this.remoteVeilTimer = setTimeout(() => this._releaseRemoteVeil(), VEIL_TIMEOUT_MS);
  },

  _hasActiveVeil() {
    return !!(this.remoteVeilSheet || ((this.curtainSheet || this.curtainEl) && !this.curtainRemoved));
  },

  _releaseRemoteVeil() {
    clearTimeout(this.remoteVeilTimer);
    this.remoteVeilTimer = 0;
    if (!this.remoteVeilSheet) return;
    const old = this.remoteVeilSheet;
    this.remoteVeilSheet = null;
    if (old.parentNode) {
      try { old.parentNode.removeChild(old); } catch {}
    }
    if (this.active && this.mode === 'dynamic') {
      this._commitAdoptedOrder();
      if (this.pendingUiIconScan && !this._hasActiveVeil()) {
        this._scheduleUiIconScan(this.doc.body);
      }
      this._refreshCachedRemoteVars();
    }
  },

  _queueCrossOriginImports(entry, imports, depth = 0) {
    if (depth >= 3) return;
    const gen = this._teardownGen;
    for (let i = 0; i < imports.length; i++) {
      const imp = imports[i];
      if (!imp.url || FONT_ONLY_CSS_RE.test(imp.url)) continue;
      if (entry.importSheets.some(x => x.url === imp.url)) continue;
      const slot = { url: imp.url, css: '', sheet: this._makeSheet('', 'imp'), wrappers: imp.wrappers || [] };
      entry.importSheets.push(slot);
      const needsVeil = !this.remoteRawCache.has(imp.url);
      if (needsVeil) {
        this.pendingRemoteCount++;
        this._engageRemoteVeil();
        this._commitAdoptedOrder();
      }
      this._fetchRemoteRaw(imp.url).then((raw) => {
        if (!raw || !this.active || this.mode !== 'dynamic' || this._teardownGen !== gen) return;
        const hasPriorDelta = this.orderedEntries.some(e => e !== entry && !!(e.css || e.cssBytes > 0));
        const opts = {
          smartIcons: this.transformer.theme.smartIcons,
          isSubframe: this.isSubframe,
          forcedColors: this._forcedColors,
          seen: {
            bg: hasPriorDelta, bgImg: hasPriorDelta, shadow: hasPriorDelta,
            textShadow: hasPriorDelta, border: hasPriorDelta, fill: hasPriorDelta, stroke: hasPriorDelta,
          },
        };
        const res = compileCssText(raw, entry.id, this.transformer, this.varGraph, opts, imp.url);
        let css = res.css;
        for (let w = slot.wrappers.length - 1; w >= 0; w--) {
          if (css) css = `${slot.wrappers[w]}{\n${css}\n}`;
        }
        slot.css = css;
        updateStyleSheet(slot.sheet, css);
        entry.stats.totalRules += res.stats.totalRules;
        entry.stats.rewrittenRules += res.stats.rewrittenRules;
        entry.stats.skippedRules += res.stats.skippedRules;
        if (res.crossOriginImports.length > 0) {
          this._queueCrossOriginImports(entry, res.crossOriginImports, depth + 1);
        }
        this._flushVarSheet();
        this._commitAdoptedOrder();
        this._scheduleUiIconScan(this.doc.body);
        this._recomputeDeltaMetrics();
        this._emitState();
      }).finally(() => {
        if (!needsVeil || this._teardownGen !== gen) return;
        this.pendingRemoteCount = Math.max(0, this.pendingRemoteCount - 1);
        if (this.pendingRemoteCount === 0) this._releaseRemoteVeil();
      });
    }
  },

  _extractShadowUses(css) {
    if (!css || css.indexOf('--_dl-') === -1) return null;
    CACHED_SHADOW_USE_RE.lastIndex = 0;
    const seen = new Map();
    let m;
    while ((m = CACHED_SHADOW_USE_RE.exec(css)) !== null) {
      const role = SHADOW_PREFIX_TO_ROLE[m[1]];
      if (role) {
        const vn = '--' + m[2];
        seen.set(vn, (seen.get(vn) || 0) | role);
      }
    }
    if (seen.size === 0) return null;
    const out = [];
    for (const [vn, mask] of seen) out.push(vn, mask);
    return out;
  },

  _registerCachedShadowUses(css) {
    if (!css || !css.includes('--_dl-')) return;
    CACHED_SHADOW_USE_RE.lastIndex = 0;
    let m;
    while ((m = CACHED_SHADOW_USE_RE.exec(css)) !== null) {
      const role = SHADOW_PREFIX_TO_ROLE[m[1]];
      if (role) this.varGraph.addUse('--' + m[2], role);
    }
  },

  _compileRemoteRawIntoEntry(entry, url, raw, expectedHash) {
    const hasPriorDelta = this.orderedEntries.some(e => e !== entry && !!(e.css || e.cssBytes > 0));
    const opts = {
      smartIcons: this.transformer.theme.smartIcons,
      isSubframe: this.isSubframe,
      forcedColors: this._forcedColors,
      seen: {
        bg: hasPriorDelta, bgImg: hasPriorDelta, shadow: hasPriorDelta,
        textShadow: hasPriorDelta, border: hasPriorDelta, fill: hasPriorDelta, stroke: hasPriorDelta,
      },
    };
    const rKey = 'r:' + hashString(raw);
    const cachedScan = this.scannedCache.get(rKey) || null;
    const prevVarSeq = this.varGraph._seq;
    const res = compileCssText(raw, entry.id, this.transformer, this.varGraph, opts, url, cachedScan);
    if (!cachedScan && res.scanned && raw.length >= 2048) {
      if (this.scannedCache.size >= 24) this.scannedCache.delete(this.scannedCache.keys().next().value);
      this.scannedCache.set(rKey, res.scanned);
    }
    if (this.inlineEngine && (raw.indexOf('url(') !== -1 || raw.indexOf('URL(') !== -1)) {
      this.inlineEngine.hasCssBgUrl = true;
    }
    const sheetMedia = entry.src.media ? entry.src.media.mediaText : '';
    let css = res.css;
    if (css && sheetMedia && sheetMedia !== 'all' && sheetMedia !== 'screen') {
      css = `@media ${sheetMedia}{\n${css}\n}`;
    }
    // Only mark `hasVars` when this sheet ACTUALLY defined color custom properties in `varGraph`
    // (NEVER `raw.includes('--')`, which falsely matched CSS comments `/* ---- */` and `--spacing-*`!)
    const hasVars = this.varGraph._seq > prevVarSeq;
    entry.hasVars = hasVars;
    entry.cached = false;
    entry.stats = res.stats;
    if (hasVars && this.varGraph.dirty) {
      const varCss = this.varGraph.emitCss(this.transformer, { smartIcons: this.transformer.theme.smartIcons });
      if (varCss || !entry.cachedVarFallback) {
        this._lastVarCss = varCss;
        if (this.varSheet) updateStyleSheet(this.varSheet, varCss);
        this.metrics.varsMapped = this.varGraph.varCount;
        if (varCss) entry.cachedVarFallback = '';
      }
    }
    const effectiveCss = (!css && hasVars && !this._lastVarCss && entry.cachedVarFallback)
      ? entry.cachedVarFallback
      : css;
    entry.css = effectiveCss;
    if (effectiveCss) {
      if (!entry.deltaSheet) entry.deltaSheet = this._makeSheet(effectiveCss, 'r' + entry.id);
      else updateStyleSheet(entry.deltaSheet, effectiveCss);
    } else if (entry.deltaSheet) {
      updateStyleSheet(entry.deltaSheet, '');
    }
    // Cache compiled delta CSS in background worker when sheet declares no cross-sheet vars.
    // Prefix with '\x01' when compiled with `hasPriorDelta === true` (all seen.* = true) so
    // cached CSS is 100% sound to reuse on Sheet #2+ across tabs and reloads!
    if (this.cacheCompiledCss && !hasVars && !this._forcedColors && !this.isSubframe) {
      try { this.cacheCompiledCss(url, expectedHash, hasPriorDelta ? '\x01' + css : css); } catch {}
    }
    if (res.crossOriginImports.length > 0) {
      this._queueCrossOriginImports(entry, res.crossOriginImports, 1);
    }
    const persistVarCss = hasVars ? (this._lastVarCss || entry.cachedVarFallback || '') : '';
    this._writeSessionRemoteDelta(url, expectedHash, css, persistVarCss, hasVars);
  },

  async _fetchAndCompileRemote(entry, url, useVeil = false) {
    const expectedHash = this.themeHash;
    const trackVeil = !!useVeil;
    if (trackVeil) {
      this.pendingRemoteCount++;
      this._engageRemoteVeil();
    }
    try {
      // Check per-tab raw CSS cache or join already in-flight prefetch!
      let raw = this.remoteRawCache.get(url);
      let precompiled = null;

      if (raw === undefined && this.remoteInFlight.has(url)) {
        try {
          const awaited = await this.remoteInFlight.get(url);
          if (typeof awaited === 'string') raw = awaited;
        } catch {}
      }

      if (raw === undefined && this.fetchCss) {
        try {
          const hasPriorDelta = this.orderedEntries.some(e => e !== entry && !!(e.css || e.cssBytes > 0));
          const resp = await this.fetchCss(url, expectedHash);
          if (resp) {
            if (resp.compiledCss !== undefined && resp.hasVars === false && !this._forcedColors && !this.isSubframe) {
              const rawC = resp.compiledCss;
              const isAllSeen = typeof rawC === 'string' && rawC.length > 0 && rawC.charCodeAt(0) === 1;
              if (isAllSeen || !hasPriorDelta) {
                precompiled = isAllSeen ? rawC.slice(1) : rawC;
              }
            }
            if (typeof resp.css === 'string') {
              raw = resp.css;
              this.remoteRawCache.set(url, raw);
            }
          }
        } catch {}
      }

      if (raw === undefined && precompiled === null) {
        // Fallback: try direct CORS fetch (succeeds if server supports CORS)
        try {
          const r = await fetch(url, { mode: 'cors', credentials: 'omit' });
          if (r.ok) {
            raw = await r.text();
            this.remoteRawCache.set(url, raw);
          }
        } catch {}
      }

      if (!this.active || this.mode !== 'dynamic' || this.themeHash !== expectedHash) return;
      if (!this.sheetEntries.has(entry.src)) return;

      const t0 = performance.now();
      if (precompiled !== null) {
        if (precompiled) this._registerCachedShadowUses(precompiled);
        entry.css = precompiled;
        entry.cached = true;
        if (precompiled) {
          if (!entry.deltaSheet) entry.deltaSheet = this._makeSheet(precompiled, 'r' + entry.id);
          else updateStyleSheet(entry.deltaSheet, precompiled);
        }
        this._writeSessionRemoteDelta(url, expectedHash, precompiled, '', false);
      } else if (typeof raw === 'string' && raw.length > 0) {
        this._compileRemoteRawIntoEntry(entry, url, raw, expectedHash);
      } else {
        this.metrics.sheetsFailed += 1;
      }

      this._flushVarSheet();
      this._commitAdoptedOrder();
      if (this.inlineEngine && typeof this.inlineEngine.bumpSheetGen === 'function') {
        this.inlineEngine.bumpSheetGen();
      }
      this._scheduleUiIconScan(this.doc.body);
      const remoteElapsed = Math.round((performance.now() - t0) * 100) / 100;
      this.metrics.lastUpdateMs = remoteElapsed;
      this.metrics.remoteMs = Math.round((this.metrics.remoteMs + remoteElapsed) * 100) / 100;
      this._recomputeDeltaMetrics();
      this._emitState();
    } finally {
      if (trackVeil) {
        this.pendingRemoteCount = Math.max(0, this.pendingRemoteCount - 1);
        if (this.pendingRemoteCount === 0) this._releaseRemoteVeil();
      }
    }
  },

  async _fetchRemoteRaw(url) {
    if (this.remoteRawCache.has(url)) return this.remoteRawCache.get(url);
    if (this.remoteInFlight.has(url)) return this.remoteInFlight.get(url);

    const p = (async () => {
      try {
        if (this.fetchCss) {
          const resp = await this.fetchCss(url, this.themeHash);
          if (resp && typeof resp.css === 'string') {
            this.remoteRawCache.set(url, resp.css);
            return resp.css;
          }
        }
        const r = await fetch(url, { mode: 'cors', credentials: 'omit' });
        if (r.ok) {
          const txt = await r.text();
          this.remoteRawCache.set(url, txt);
          return txt;
        }
      } catch {}
      return null;
    })();

    this.remoteInFlight.set(url, p);
    const out = await p;
    this.remoteInFlight.delete(url);
    return out;
  },
};
