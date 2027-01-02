// Cross-origin stylesheet prefetching, sessionStorage delta cache, anti-flash remote veil,
// remote CSS fetching, and cross-origin @import recursion attached to DarkLiteEngine.prototype.

import /*@lazy*/ { compileCssText } from './sheet-text.js';
import { resolveEarliestLayerName } from './engine-sheets.js';
import { remoteCacheMethods } from './engine-remote-cache.js';
import { isAcceptableCssContentType, isHtmlPayload, isNonCssMarkup } from './css-fetch-guard.js';
import {
  FONT_ONLY_CSS_RE,
  SKIP_PROBE_WAIT_RE,
  buildVeilCss,
  isActiveStyleLink,
  updateStyleSheet,
  getHeadStyleLinks,
} from './engine-sheet-utils.js';

const VEIL_TIMEOUT_MS = 2000;

export const remoteMethods = {
  ...remoteCacheMethods,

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

  _prefetchRemoteUrl(href, link = null, deferCommit = false) {
    if (!href || !this.active || this.mode !== 'dynamic') return false;
    if (FONT_ONLY_CSS_RE.test(href) || SKIP_PROBE_WAIT_RE.test(href)) return false;
    if (!this._isCrossOriginHref(href)) return false;
    if (this.failedRemoteUrls && this.failedRemoteUrls.has(href)) return false;
    const compiledRec = this._remoteCompiledCache && this._remoteCompiledCache.get(href);
    const hasFreshCompiled = !!(compiledRec && compiledRec.themeHash === this.themeHash);
    if (this.remoteRawCache.has(href) || hasFreshCompiled || this.remoteInFlight.has(href)) return false;
    const cachedRec = this._readSessionRemoteDelta(href, this.themeHash);
    if (cachedRec && !cachedRec.hv && !cachedRec.stale) return false;
    // Engage anti-flash veil ONLY before the initial page reveal so lazy/late cross-origin
    // chunks (modals, route bundles, cookie banners) never re-flatten an already-visible page!
    const engageVeil = !cachedRec && !this.prefetchedVeilUrls.has(href) && this._canEngageRemoteVeil();
    const gen = this._teardownGen;
    if (engageVeil) {
      this.prefetchedVeilUrls.add(href);
      this.pendingRemoteCount++;
      this._engageRemoteVeil();
      if (!deferCommit) this._commitAdoptedOrder();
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
          const signal = this._listenerAbort ? this._listenerAbort.signal : undefined;
          const opts = signal ? { once: true, signal } : { once: true };
          link.addEventListener('load', finishLink, opts);
          link.addEventListener('error', finishLink, opts);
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
    return engageVeil;
  },

  _isActiveStyleLink(link) {
    return isActiveStyleLink(link, this.failedLinks, this.win);
  },

  _prefetchPendingLinks() {
    if (!this.active || this.mode !== 'dynamic') return false;
    if (!this.doc || typeof this.doc.querySelectorAll !== 'function') return false;
    const links = getHeadStyleLinks(this);
    let hasPendingBlocking = false;
    let engagedAnyVeil = false;
    for (let i = 0; i < links.length; i++) {
      const link = links[i];
      if (!this._isActiveStyleLink(link)) continue;
      const href = link.href || link.getAttribute('href') || '';
      if (!link.sheet) {
        this._watchStylesheetLink(link);
        if (href) {
          if (this._prefetchRemoteUrl(href, link, true)) engagedAnyVeil = true;
          if (!SKIP_PROBE_WAIT_RE.test(href)) hasPendingBlocking = true;
        } else {
          hasPendingBlocking = true;
        }
      }
    }
    if (engagedAnyVeil) this._commitAdoptedOrder();
    return hasPendingBlocking;
  },

  _watchStylesheetLink(link) {
    if (!link || this.watchedLinks.has(link)) return;
    this.watchedLinks.add(link);
    const gen = this._teardownGen;
    const signal = this._listenerAbort ? this._listenerAbort.signal : undefined;
    const onLoad = () => {
      if (typeof link.removeEventListener === 'function') {
        try { link.removeEventListener('error', onError); } catch {}
      }
      if (gen !== this._teardownGen) return;
      if (this.status === 'probing') {
        // Resolve synchronously right inside load event BEFORE browser paints the first frame!
        this._tryResolveProbe(false);
      } else if (this.active && this.mode === 'dynamic') {
        // Compile immediately (zero 16ms rAF white flash between stylesheet load and first paint!)
        const changed = this._syncAllDocumentSheets();
        if (changed || this.remoteVeilSheet) {
          if (changed) this._flushVarSheet();
          this._commitAdoptedOrder();
        }
        if (this.curtainSheet && this.doc.readyState !== 'loading' && this.doc.body && !this._hasPendingHeadStylesheets()) {
          this.removeEarlyCurtain();
        }
        if (changed) {
          this._scheduleUiIconScan(this.doc.body);
          if (this.config.autoDetectDark && this.reason !== 'site-forced' && this.doc.body &&
              (!this.nativeDarkChecked || this._probeDirty || !this._pageRevealed || this.doc.readyState !== 'complete')) {
            this._queueThemeRecheck(false);
          }
        }
      } else if (this.status === 'paused-native-dark' && this.doc.body) {
        this._queueThemeRecheck(false);
      }
    };
    const onError = () => {
      if (typeof link.removeEventListener === 'function') {
        try { link.removeEventListener('load', onLoad); } catch {}
      }
      if (gen !== this._teardownGen) return;
      this.failedLinks.add(link);
      if (this.status === 'probing') {
        this._tryResolveProbe(false);
      } else if (this.active && this.curtainSheet && this.doc.readyState !== 'loading' && this.doc.body && !this._hasPendingHeadStylesheets()) {
        this.removeEarlyCurtain();
      }
    };
    const opts = signal ? { once: true, signal } : { once: true };
    link.addEventListener('load', onLoad, opts);
    link.addEventListener('error', onError, opts);
  },

  _canEngageRemoteVeil() {
    if (!this.active || this.mode !== 'dynamic') return false;
    if (this._pageRevealed) return false;
    if (this._hasActiveVeil()) return true;
    return !this.curtainRemoved;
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
      if (!this._hasActiveVeil()) this._pageRevealed = true;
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
    let engagedAnyVeil = false;
    for (let i = 0; i < imports.length; i++) {
      const imp = imports[i];
      if (!imp.url || FONT_ONLY_CSS_RE.test(imp.url)) continue;
      if (entry.importSheets.some(x => x.url === imp.url)) continue;
      const slot = { url: imp.url, css: '', sheet: this._makeSheet('', 'imp'), wrappers: imp.wrappers || [] };
      entry.importSheets.push(slot);
      const needsVeil = !this.remoteRawCache.has(imp.url) && this._canEngageRemoteVeil();
      if (needsVeil) {
        this.pendingRemoteCount++;
        this._engageRemoteVeil();
        engagedAnyVeil = true;
      }
      this._fetchRemoteRaw(imp.url).then((raw) => {
        if (!raw || !this.active || this.mode !== 'dynamic' || this._teardownGen !== gen) return;
        const { opts } = this._makeRemoteCompileOpts(entry);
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
    if (engagedAnyVeil) this._commitAdoptedOrder();
  },

  _makeRemoteCompileOpts(entry) {
    const v = this.orderedEntries.some(e => e !== entry && !!(e.css || e.cssBytes > 0));
    return {
      hasPriorDelta: v,
      opts: {
        smartIcons: this.transformer.theme.smartIcons,
        isSubframe: this.isSubframe,
        forcedColors: this._forcedColors,
        seen: { bg: v, bgImg: v, bgImgNone: v, shadow: v, textShadow: v, border: v, fill: v, stroke: v },
      },
    };
  },

  _compileRemoteRawIntoEntry(entry, url, raw, expectedHash, compileOpts = null) {
    if (typeof raw !== 'string' || !raw || isNonCssMarkup(raw)) return false;
    const preserveExisting = !!(compileOpts && compileOpts.preserveExisting);
    const skipBgCache = !!(compileOpts && compileOpts.skipBgCache);
    if (preserveExisting && (entry.ruleCount || 0) > 0 && raw.indexOf('{') === -1) return false;
    const prevCssBytes = entry.cssBytes || 0;
    const prevVarDefs = (preserveExisting && this.varGraph && typeof this.varGraph.exportSheetDefs === 'function')
      ? this.varGraph.exportSheetDefs(entry.id)
      : null;
    if (preserveExisting && this.varGraph && typeof this.varGraph.clearSheet === 'function') {
      this.varGraph.clearSheet(entry.id);
    }
    const { hasPriorDelta, opts } = this._makeRemoteCompileOpts(entry);
    const prevVarSeq = this.varGraph._seq;
    const res = compileCssText(raw, entry.id, this.transformer, this.varGraph, opts, url, null);
    const sheetMedia = entry.src.media ? entry.src.media.mediaText : '';
    let css = res.css;
    if (css && sheetMedia && sheetMedia !== 'all' && sheetMedia !== 'screen') {
      css = `@media ${sheetMedia}{\n${css}\n}`;
    }
    // Only mark `hasVars` when this sheet ACTUALLY defined color custom properties in `varGraph`
    // (NEVER `raw.includes('--')`, which falsely matched CSS comments `/* ---- */` and `--spacing-*`!)
    const hasVars = this.varGraph._seq > prevVarSeq;
    const preFlushCss = (!css && hasVars && !this._lastVarGraphCss && entry.cachedVarFallback)
      ? entry.cachedVarFallback
      : css;
    if (preserveExisting && prevCssBytes > 0 && !preFlushCss && !hasVars) {
      if (this.varGraph && typeof this.varGraph.clearSheet === 'function') {
        this.varGraph.clearSheet(entry.id);
        if (prevVarDefs && typeof this.varGraph.importSheetDefs === 'function') {
          this.varGraph.importSheetDefs(entry.id, prevVarDefs);
        }
      }
      return false;
    }
    if (this.inlineEngine && (raw.indexOf('url(') !== -1 || raw.indexOf('URL(') !== -1)) {
      this.inlineEngine.hasCssBgUrl = true;
    }
    entry.hasVars = hasVars;
    entry.cached = !!entry._sessionHitRefresh;
    entry._sessionHitRefresh = false;
    entry.cacheable = true;
    entry.stats = res.stats;
    if (hasVars && this.varGraph.dirty) {
      this._flushVarSheet(true, true);
      if (this._lastVarGraphCss) entry.cachedVarFallback = '';
    }
    const effectiveCss = (!css && hasVars && !this._lastVarGraphCss && entry.cachedVarFallback)
      ? entry.cachedVarFallback
      : css;
    entry.cssBytes = effectiveCss.length;
    entry.css = (this.useAdopted && effectiveCss.length > 16384 && !entry.hasVars) ? '' : effectiveCss;
    // Propagate earliest named @layer from remote CSS so baseSheet stays below author layers
    entry.firstLayer = resolveEarliestLayerName({ rawCss: raw, compiledCss: effectiveCss });
    this._setEntryDelta(entry, effectiveCss, 'r');
    this._syncBaseLayerName();
    // Cache compiled delta CSS in background worker when sheet declares no cross-sheet vars.
    // Prefix with '\x01' when compiled with `hasPriorDelta === true` (all seen.* = true) so
    // cached CSS is 100% sound to reuse on Sheet #2+ across tabs and reloads!
    if (this.cacheCompiledCss && !skipBgCache && !hasVars && !this._forcedColors && !this.isSubframe) {
      try { this.cacheCompiledCss(url, expectedHash, hasPriorDelta ? '\x01' + css : css); } catch {}
    }
    if (res.crossOriginImports.length > 0) {
      this._queueCrossOriginImports(entry, res.crossOriginImports, 1);
    }
    const persistVarCss = hasVars ? (this._lastVarGraphCss || entry.cachedVarFallback || '') : '';
    if (hasVars && !this._forcedColors && !this.isSubframe && persistVarCss) {
      this._setRemoteCompiledCache(url, expectedHash, css, true, hasPriorDelta ? 127 : 0, persistVarCss);
    }
    if (hasVars) entry._persistedVarLen = persistVarCss.length;
    this._writeSessionRemoteDelta(url, expectedHash, css, persistVarCss, hasVars);
    return true;
  },

  _recordRemoteFailure(url, cause) {
    if (!url) return;
    if (this.failedRemoteUrls) this.failedRemoteUrls.add(url);
    if (this.remoteFailureReasons && cause) this.remoteFailureReasons.set(url, cause);
  },

  async _fetchDirectCss(url, sameOrigin) {
    try {
      const r = await fetch(url, sameOrigin ? { credentials: 'same-origin', cache: 'force-cache' } : { mode: 'cors', credentials: 'omit' });
      if (r.ok) {
        const ct = r.headers && typeof r.headers.get === 'function' ? r.headers.get('content-type') || '' : '';
        if (isAcceptableCssContentType(ct)) {
          const txt = await r.text();
          if (!isNonCssMarkup(txt)) {
            this._setRemoteRawCache(url, txt);
            return { css: txt, cause: null };
          }
        }
        return { css: null, cause: 'invalid-css' };
      }
      return { css: null, cause: r.status >= 400 && r.status < 500 ? 'http-4xx' : 'fetch-error' };
    } catch {
      return { css: null, cause: 'cors' };
    }
  },

  async _fetchAndCompileRemote(entry, url, useVeil = false, remoteOpts = null) {
    const expectedHash = this.themeHash;
    const preserveExisting = !!(remoteOpts && remoteOpts.preserveExisting);
    const sameOrigin = !!(remoteOpts && remoteOpts.sameOrigin) || (!entry.crossOrigin && !this._isCrossOriginHref(url));
    const opKey = expectedHash + '|' + url;
    if (this.remoteOpInFlight && this.remoteOpInFlight.has(opKey)) {
      await this.remoteOpInFlight.get(opKey);
      if (!entry.css && !entry.cssBytes && this.active && this.mode === 'dynamic' && this.themeHash === expectedHash && this.sheetEntries.has(entry.src)) {
        const hasPriorDelta = this.orderedEntries.some(e => e !== entry && !!(e.css || e.cssBytes > 0));
        const pre = this._takeRemoteCompiled(url, expectedHash, hasPriorDelta);
        if (pre !== null) {
          if (pre) this._registerCachedShadowUses(pre);
          entry.cssBytes = pre.length;
          entry.css = (this.useAdopted && pre.length > 16384) ? '' : pre;
          entry.cached = true;
          entry.cacheable = true;
          if (pre) this._setEntryDelta(entry, pre, 'r');
          this._commitAdoptedOrder();
        }
      }
      return;
    }
    if (this.failedRemoteUrls && this.failedRemoteUrls.has(url)) return;

    const op = (async () => {
      const trackVeil = !!useVeil && this._canEngageRemoteVeil();
      if (trackVeil) {
        const hadVeil = !!this.remoteVeilSheet;
        this.pendingRemoteCount++;
        this._engageRemoteVeil();
        if (!hadVeil && !this._syncingSheets) this._commitAdoptedOrder();
      }
      let failureCause = null;
      try {
        const hasPriorDelta = this.orderedEntries.some(e => e !== entry && !!(e.css || e.cssBytes > 0));
        let precompiled = this._takeRemoteCompiled(url, expectedHash, hasPriorDelta);
        let raw = precompiled === null ? this._getRemoteRawCache(url) : undefined;

        if (precompiled === null && raw === undefined && this.remoteInFlight.has(url)) {
          try {
            const awaited = await this.remoteInFlight.get(url);
            precompiled = this._takeRemoteCompiled(url, expectedHash, hasPriorDelta);
            if (precompiled === null && typeof awaited === 'string' && !isNonCssMarkup(awaited)) raw = awaited;
          } catch {
            failureCause = 'fetch-error';
          }
        }

        if (precompiled === null && raw === undefined && this.fetchCss) {
          try {
            const resp = await this.fetchCss(url, expectedHash, sameOrigin ? { sameOrigin: true } : undefined);
            if (resp) {
              if (typeof resp.compiledCss === 'string' && !isHtmlPayload(resp.compiledCss) && resp.hasVars === false) {
                this._setRemoteCompiledCache(url, expectedHash, resp.compiledCss, false);
                if (!this._forcedColors && !this.isSubframe) {
                  const rawC = resp.compiledCss;
                  const isAllSeen = rawC.length > 0 && rawC.charCodeAt(0) === 1;
                  if (isAllSeen || !hasPriorDelta) {
                    const candidate = isAllSeen ? rawC.slice(1) : rawC;
                    if (!(preserveExisting && entry.cssBytes > 0 && !candidate)) {
                      precompiled = candidate;
                    }
                  }
                }
              }
              if (typeof resp.css === 'string') {
                if (!isNonCssMarkup(resp.css)) {
                  raw = resp.css;
                  this._setRemoteRawCache(url, raw);
                } else {
                  failureCause = 'invalid-css';
                }
              }
            }
          } catch {
            failureCause = 'fetch-error';
          }
        }

        if (raw === undefined && precompiled === null) {
          const direct = await this._fetchDirectCss(url, sameOrigin);
          if (direct.css !== null) raw = direct.css;
          else if (direct.cause) failureCause = direct.cause;
        }

        if (!this.active || this.mode !== 'dynamic' || this.themeHash !== expectedHash) {
          if (this.themeHash !== expectedHash && this.remoteFailureReasons) {
            this.remoteFailureReasons.set(url, 'stale-theme');
          }
          return;
        }
        if (!this.sheetEntries.has(entry.src)) return;

        const t0 = performance.now();
        let applied = false;
        if (precompiled !== null && !(preserveExisting && entry.cssBytes > 0 && !precompiled)) {
          if (precompiled) this._registerCachedShadowUses(precompiled);
          entry.cssBytes = precompiled.length;
          entry.css = (this.useAdopted && precompiled.length > 16384) ? '' : precompiled;
          entry.firstLayer = resolveEarliestLayerName({
            rawCss: (this._getRemoteRawCache ? this._getRemoteRawCache(url) : (this.remoteRawCache && this.remoteRawCache.get(url))) || '',
            compiledCss: precompiled,
          });
          entry.cached = true;
          entry.cacheable = true;
          if (precompiled) this._setEntryDelta(entry, precompiled, 'r');
          this._syncBaseLayerName();
          if (!this._readSessionRemoteDelta(url, expectedHash)) {
            this._writeSessionRemoteDelta(url, expectedHash, precompiled, '', false);
          }
          applied = true;
        } else if (typeof raw === 'string' && raw.length > 0 && !isNonCssMarkup(raw)) {
          applied = this._compileRemoteRawIntoEntry(entry, url, raw, expectedHash, {
            preserveExisting,
            skipBgCache: sameOrigin && preserveExisting,
          });
        }
        if (!applied) {
          if (!preserveExisting) this.metrics.sheetsFailed += 1;
          this._recordRemoteFailure(url, failureCause || 'invalid-css');
          if (preserveExisting) return;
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
    })();

    if (this.remoteOpInFlight) this.remoteOpInFlight.set(opKey, op);
    try {
      await op;
    } finally {
      if (this.remoteOpInFlight && this.remoteOpInFlight.get(opKey) === op) {
        this.remoteOpInFlight.delete(opKey);
      }
    }
  },

  async _fetchRemoteRaw(url) {
    if (this.failedRemoteUrls && this.failedRemoteUrls.has(url)) return null;
    if (this.remoteRawCache.has(url)) return this._getRemoteRawCache(url);
    if (this.remoteInFlight.has(url)) return this.remoteInFlight.get(url);

    const expectedHash = this.themeHash;
    const sameOrigin = !this._isCrossOriginHref(url);
    const p = (async () => {
      let cause = 'fetch-error';
      try {
        if (this.fetchCss) {
          const resp = await this.fetchCss(url, expectedHash, sameOrigin ? { sameOrigin: true } : undefined);
          if (resp) {
            if (typeof resp.compiledCss === 'string' && !isHtmlPayload(resp.compiledCss) && resp.hasVars === false) {
              this._setRemoteCompiledCache(url, expectedHash, resp.compiledCss, false);
            }
            if (typeof resp.css === 'string') {
              if (!isHtmlPayload(resp.css) && !isNonCssMarkup(resp.css)) {
                this._setRemoteRawCache(url, resp.css);
                return resp.css;
              }
              cause = 'invalid-css';
            } else if (resp.compiledCss !== undefined && resp.hasVars === false && !isHtmlPayload(resp.compiledCss)) {
              return '';
            } else {
              cause = 'invalid-css';
            }
          }
        }
        const direct = await this._fetchDirectCss(url, sameOrigin);
        if (direct.css !== null) return direct.css;
        cause = direct.cause || cause;
      } catch {
        cause = 'cors';
      }
      this._recordRemoteFailure(url, cause);
      return null;
    })();

    this.remoteInFlight.set(url, p);
    const out = await p;
    this.remoteInFlight.delete(url);
    return out;
  },
};
