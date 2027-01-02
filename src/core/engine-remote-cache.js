// Extracted remote/local stylesheet delta cache (in-memory LRU + sessionStorage)
// and cached shadow-var usage replay attached to DarkLiteEngine.prototype via engine-remote.js.

import { ROLE } from './constants.js';
import { isNonCssMarkup } from './css-fetch-guard.js';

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
const SESSION_XCSS_MAX_ITEM = 650000;
const SESSION_XCSS_MAX_TOTAL = 1400000;
const SESSION_XCSS_MAX_REMOTE = 12;
const SESSION_XCSS_MAX_LOCAL = 12;
const REMOTE_RAW_CACHE_MAX_BYTES = 2 * 1024 * 1024;
const REMOTE_COMPILED_CACHE_MAX_BYTES = 2 * 1024 * 1024;

export const remoteCacheMethods = {
  _setRemoteRawCache(url, css) {
    if (!url || typeof css !== 'string' || isNonCssMarkup(css)) return;
    if (this.remoteRawCache.size === 0) this._remoteRawBytes = 0;
    else if (this._remoteRawBytes === undefined) {
      let sum = 0;
      for (const v of this.remoteRawCache.values()) sum += typeof v === 'string' ? v.length : 0;
      this._remoteRawBytes = sum;
    }
    const prev = this.remoteRawCache.get(url);
    if (prev !== undefined) {
      this._remoteRawBytes = Math.max(0, this._remoteRawBytes - prev.length);
      this.remoteRawCache.delete(url);
    }
    while (this.remoteRawCache.size > 0 && this._remoteRawBytes + css.length > REMOTE_RAW_CACHE_MAX_BYTES) {
      const oldestKey = this.remoteRawCache.keys().next().value;
      const oldestVal = this.remoteRawCache.get(oldestKey);
      this.remoteRawCache.delete(oldestKey);
      if (typeof oldestVal === 'string') {
        this._remoteRawBytes = Math.max(0, this._remoteRawBytes - oldestVal.length);
      }
    }
    this.remoteRawCache.set(url, css);
    this._remoteRawBytes += css.length;
  },

  _getRemoteRawCache(url) {
    const css = this.remoteRawCache.get(url);
    if (css !== undefined && this.remoteRawCache.size > 1) {
      this.remoteRawCache.delete(url);
      this.remoteRawCache.set(url, css);
    }
    return css;
  },

  _setRemoteCompiledCache(url, themeHash, compiledCss, hasVars, seenMask = null, varCss = '') {
    if (!url || typeof compiledCss !== 'string') return;
    if (!this._remoteCompiledCache) {
      this._remoteCompiledCache = new Map();
      this._remoteCompiledBytes = 0;
    }
    const isAllSeen = compiledCss.length > 0 && compiledCss.charCodeAt(0) === 1;
    const cleanCss = isAllSeen ? compiledCss.slice(1) : compiledCss;
    const vCss = varCss || '';
    const entryBytes = cleanCss.length + vCss.length;
    const prev = this._remoteCompiledCache.get(url);
    if (prev !== undefined) {
      const prevBytes = (prev.compiledCss ? prev.compiledCss.length : 0) + (prev.varCss ? prev.varCss.length : 0);
      this._remoteCompiledBytes = Math.max(0, this._remoteCompiledBytes - prevBytes);
      this._remoteCompiledCache.delete(url);
    }
    while (this._remoteCompiledCache.size > 0 && this._remoteCompiledBytes + entryBytes > REMOTE_COMPILED_CACHE_MAX_BYTES) {
      const oldestKey = this._remoteCompiledCache.keys().next().value;
      const oldestVal = this._remoteCompiledCache.get(oldestKey);
      this._remoteCompiledCache.delete(oldestKey);
      if (oldestVal) {
        const ob = (oldestVal.compiledCss ? oldestVal.compiledCss.length : 0) + (oldestVal.varCss ? oldestVal.varCss.length : 0);
        this._remoteCompiledBytes = Math.max(0, this._remoteCompiledBytes - ob);
      }
    }
    this._remoteCompiledCache.set(url, {
      themeHash,
      compiledCss: cleanCss,
      hasVars: !!hasVars,
      isAllSeen: isAllSeen || (seenMask !== null && (seenMask & 127) === 127),
      seenMask: seenMask !== null ? seenMask : (isAllSeen ? 127 : null),
      varCss: vCss,
    });
    this._remoteCompiledBytes += entryBytes;
  },

  _takeRemoteCompiled(url, themeHash, hasPriorDelta) {
    const rec = this._takeRemoteCompiledRec(url, themeHash, hasPriorDelta);
    return rec && !rec.hasVars ? rec.compiledCss : null;
  },

  _takeRemoteCompiledRec(url, themeHash, hasPriorDelta) {
    const cache = this._remoteCompiledCache;
    if (!cache || this._forcedColors || this.isSubframe) return null;
    const rec = cache.get(url);
    if (!rec || rec.themeHash !== themeHash) return null;
    if (typeof rec.compiledCss !== 'string') return null;
    if (rec.hasVars && !rec.varCss) return null;
    if (!rec.isAllSeen && hasPriorDelta) return null;
    if (cache.size > 1) {
      cache.delete(url);
      cache.set(url, rec);
    }
    return rec;
  },

  _readStorageDeltaStore(storage) {
    if (!storage) return null;
    if (storage === this.win.sessionStorage && this.active && this._sessionDeltaRaw !== undefined) {
      return this._sessionDeltaStore;
    }
    try {
      const raw = storage.getItem(SESSION_XCSS_KEY);
      if (!raw) {
        if (storage === this.win.sessionStorage) {
          this._sessionDeltaRaw = true;
          this._sessionDeltaStore = null;
        }
        return null;
      }
      const parsed = JSON.parse(raw);
      const valid = parsed && typeof parsed === 'object' ? parsed : null;
      if (storage === this.win.sessionStorage) {
        this._sessionDeltaRaw = true;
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
      this.win.sessionStorage.setItem(SESSION_XCSS_KEY, JSON.stringify(this._sessionDeltaStore));
      this._sessionDeltaRaw = true;
    } catch {
      const store = this._sessionDeltaStore;
      const keys = Object.keys(store);
      for (let i = 0; i < keys.length; i++) {
        delete store[keys[i]];
        try {
          this.win.sessionStorage.setItem(SESSION_XCSS_KEY, JSON.stringify(store));
          this._sessionDeltaRaw = true;
          return;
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
      const isLocalKey = (k) => k.length > 2 && k.charCodeAt(0) === 76 && k.charCodeAt(1) === 124; // 'L|'
      let sum = 0;
      let remoteCount = 0;
      let localCount = 0;
      for (let i = keys.length - 1; i >= 0; i--) {
        const k = keys[i];
        const it = store[k];
        const sz = it && typeof it.css === 'string' ? (it.css.length + (it.v ? it.v.length : 0) + (it.dsz || 0)) : 0;
        const isLoc = isLocalKey(k);
        const nextCount = isLoc ? localCount + 1 : remoteCount + 1;
        const cap = maxEntries || (isLoc ? SESSION_XCSS_MAX_LOCAL : SESSION_XCSS_MAX_REMOTE);
        if (sum + sz > maxTotal || nextCount > cap) {
          delete store[k];
        } else {
          sum += sz;
          if (isLoc) localCount++;
          else remoteCount++;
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
        if (typeof rec.t === 'number' && rec.t > 0 && (Date.now() - rec.t) > 6 * 60 * 60 * 1000) {
          return null;
        }
        if (!rec.css && rec.hv && !rec.v) return null;
        return { css: rec.css, v: rec.v || '', hv: !!rec.hv, stale: false };
      }
    } catch {}
    return null;
  },

  _refreshCachedRemoteVars() {
    if (!this._lastVarGraphCss || !this.themeHash) return;
    const vgLen = this._lastVarGraphCss.length;
    for (let i = 0; i < this.orderedEntries.length; i++) {
      const e = this.orderedEntries[i];
      if (e.crossOrigin && e.hasVars && e.href && !e.cached && e._persistedVarLen !== vgLen) {
        e._persistedVarLen = vgLen;
        this._writeSessionRemoteDelta(e.href, this.themeHash, e.css || '', this._lastVarGraphCss, true);
      }
    }
  },

  _writeSessionRemoteDelta(url, themeHash, css, varCss, hasVars) {
    const totalItem = (css ? css.length : 0) + (varCss ? varCss.length : 0);
    if (totalItem <= SESSION_XCSS_MAX_ITEM) {
      const key = themeHash + '|' + url;
      const rec = { css: css || '', v: varCss || '', hv: !!hasVars, t: Date.now() };
      this._writeStorageDeltaStore(this.win.sessionStorage, key, rec, SESSION_XCSS_MAX_TOTAL, SESSION_XCSS_MAX_REMOTE);
    }
  },

  _readSessionLocalDelta(url, themeHash, ruleCount, media, priorSeenMask = 0) {
    if (!url || !themeHash) return null;
    const key = 'L|' + themeHash + '|' + (media || '') + '|' + url;
    try {
      const ssStore = this._readStorageDeltaStore(this.win.sessionStorage);
      const rec = ssStore && ssStore[key];
      if (rec && rec.rc === ruleCount && typeof rec.css === 'string') {
        if ((priorSeenMask & 256) !== 0 && !(rec.im & 256) && (rec.sm & 128) !== 0) return null;
        return rec;
      }
    } catch {}
    return null;
  },

  _writeSessionLocalDelta(url, themeHash, ruleCount, media, priorSeenMask, css, defs, firstLayer, seenMask, stats) {
    if (!url || !themeHash) return;
    let defSize = 0;
    if (defs && defs.length > 0) {
      for (let i = 0; i < defs.length; i++) {
        const d = defs[i];
        defSize += (d[0] ? d[0].length : 0) + (d[1] ? d[1].length : 0) + (d[2] ? d[2].length : 0) + (d[3] ? d[3].length : 0) + 12;
      }
    }
    const totalItem = (css ? css.length : 0) + defSize;
    if (totalItem > SESSION_XCSS_MAX_ITEM) return;
    const key = 'L|' + themeHash + '|' + (media || '') + '|' + url;
    const rec = {
      rc: ruleCount,
      css: css || '',
      d: defs || null,
      dsz: defSize,
      fl: firstLayer || '',
      im: priorSeenMask || 0,
      sm: seenMask || 0,
      st: stats ? [stats.totalRules || 0, stats.rewrittenRules || 0, stats.skippedRules || 0] : [0, 0, 0],
      t: Date.now(),
    };
    this._writeStorageDeltaStore(this.win.sessionStorage, key, rec, SESSION_XCSS_MAX_TOTAL, SESSION_XCSS_MAX_LOCAL);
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
};
