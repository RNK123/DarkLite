// Main DarkLite Engine controller.
// Coordinates: zero-FOUC early curtain (engine-curtain.js), Constructable Stylesheets
// (engine-sheet-utils.js, engine-sheets.js), cross-origin CSS relay + caching (engine-remote.js),
// Shadow DOM / iframe / MutationObserver sync (engine-dom.js), native dark detection,
// reversible inline style engine, and real-time performance telemetry.

import { mergeConfig, computeThemeHash, normalizeHost } from './config.js';
import /*@lazy*/ { ThemeTransformer } from './color-math.js';
import /*@lazy*/ { VarGraph } from './var-graph.js';
import /*@lazy*/ {
  buildBaseCss,
  buildOverlayCss,
  buildFilterModeCss,
  hashString,
  getSiteFixCss,
} from './sheet-base-css.js';
import /*@lazy*/ { InlineEngine } from './inline-engine.js';
import { resolveSiteState, getCustomCssForHost } from './site-rules.js';
import { SUPPORTS_ADOPTED, filterNonOwnedAdopted, updateStyleSheet } from './engine-sheet-utils.js';
import { curtainMethods } from './engine-curtain.js';
import { sheetMethods } from './engine-sheets.js';
import /*@lazy*/ { remoteMethods } from './engine-remote.js';
import /*@lazy*/ { shadowMethods } from './engine-shadow.js';
import { domMethods } from './engine-dom.js';

const HOOK_EVENT = '__dl_hook__';
const PROBE_TIMEOUT_MS = 800;

let _remoteMixed = false;
let _shadowMixed = false;

export class DarkLiteEngine {
  /**
   * @param {object} opts
   * @param {(url: string, themeHash: string) => Promise<{ css?: string, compiledCss?: string }|null>} [opts.fetchCss]
   * @param {(url: string, themeHash: string, compiledCss: string) => void} [opts.cacheCompiledCss]
   * @param {(state: object) => void} [opts.onStateChange]
   */
  constructor(opts = {}) {
    this.doc = opts.doc || document;
    this.win = opts.win || window;
    this.fetchCss = opts.fetchCss || null;
    this.cacheCompiledCss = opts.cacheCompiledCss || null;
    this.probeImage = opts.probeImage || null;
    this.onStateChange = opts.onStateChange || null;
    this.getHostDarkHint = opts.getHostDarkHint || null;
    this.setHostDarkHint = opts.setHostDarkHint || null;
    this.addStyle = opts.addStyle || null;

    this.config = mergeConfig(null);
    this.host = normalizeHost((this.win.location && this.win.location.hostname) || opts.host || '');
    let isSubframe = false;
    try { isSubframe = !!(this.win && this.win.self !== this.win.top); } catch { isSubframe = true; }
    this.isSubframe = isSubframe;
    this.themeHash = '';
    this.transformer = null;
    this.varGraph = null;
    this.inlineEngine = null;

    this.active = false;
    this.status = 'idle'; // 'idle' | 'probing' | 'active' | 'paused-native-dark' | 'disabled'
    this.reason = 'init';
    this.mode = 'dynamic';

    // Document stylesheet tracking: source CSSStyleSheet -> entry
    this.sheetEntries = new Map();
    // Ordered list of entries matching document stylesheet cascade order
    this.orderedEntries = [];
    this.nextSheetId = 1;
    this.curtainSheet = null;
    this.curtainEl = null;
    this.curtainTimer = 0;
    this.useAdopted = SUPPORTS_ADOPTED;
    this.probeTimer = 0;
    this.remoteVeilSheet = null;
    this.remoteVeilTimer = 0;
    this.pendingRemoteCount = 0;
    this.baseSheet = null;
    this._baseLayerName = ''; // Earliest author @layer name for baseSheet cascade safety
    this._siteFixCss = '';
    this._customCssForHost = '';
    this.overlaySheet = null;
    this.varSheet = null;
    this.filterSheet = null;
    this.noTransSheet = null;
    this._noTransRaf = 0;
    this._noTransTimer = 0;
    this._lastEarlyHintOk = null;
    this.failedLinks = new WeakSet();
    this.watchedLinks = new WeakSet();
    this.watchedIframes = new WeakSet();
    this.childEngines = new Map();
    this.pendingIframeObservers = new Map();
    this.recheckMicrotaskQueued = false;
    this.urgentMicrotaskQueued = false;
    this.pendingUiIconScan = false;
    this._teardownGen = 0;
    this.prefetchedVeilUrls = new Set();

    // Cross-origin CSS raw text cache (per-tab) + in-flight dedup
    this.remoteRawCache = new Map();
    this.remoteInFlight = new Map();
    this._reusableSheets = null;
    this.dirtyStyleNodes = new WeakSet();
    this._sessionDeltaStore = null;
    this._sessionFlushQueued = false;
    let forcedColors = false;
    try { forcedColors = !!(this.win.matchMedia && this.win.matchMedia('(forced-colors: active)').matches); } catch {}
    this._forcedColors = forcedColors;

    // Shadow DOM tracking + shared compiled CSSStyleSheet deduplication cache
    this.shadowMap = new WeakMap();
    this._shadowCount = 0;
    this._shadowAdoptedOk = false;
    this._shadowSheetKeyCache = new WeakMap();
    this._shadowAttachCache = new Map();
    this.shadowRefs = new Set();
    this.sharedShadowObserver = null;
    this.shadowDeltaCache = new Map();
    this.shadowBaseSheet = null;
    this._lastShadowRaw = '';
    this._lastShadowHash = '';

    // Observers & batch timers
    this.domObserver = null;
    this.rootThemeObserver = null;
    this.styleTextObserver = null;
    this._observedStyles = new WeakSet();
    this._probeDirty = false;
    this._initialDomScanned = false;
    this.pendingSheetSync = false;
    this.pendingDarkRecheck = 0;
    this.pendingShadowRoots = [];
    this.pendingInlineNodes = [];
    this.pendingAttrNodes = [];
    this.dirtyCssomSheets = new Set();
    this.batchRaf = 0;
    this._initialShadowScanRaf = 0;
    this.curtainRemoved = false;
    this.nativeDarkChecked = false;
    this._inWithoutOwn = false;

    // Telemetry
    this.metrics = {
      initMs: 0,
      lastUpdateMs: 0,
      sheetsMs: 0,
      inlineMs: 0,
      remoteMs: 0,
      sheetsTotal: 0,
      sheetsCached: 0,
      sheetsCrossOrigin: 0,
      sheetsFailed: 0,
      rulesScanned: 0,
      rulesRewritten: 0,
      rulesSkipped: 0,
      varsMapped: 0,
      shadowRoots: 0,
      shadowSheetsReused: 0,
      inlineTouched: 0,
      iconsInverted: 0,
      deltaBytes: 0,
      curtainTimedOut: false,
      errors: [],
    };

    this._onHookEvent = (e) => this._handleHookEvent(e);
    this._onDomReady = () => this._handleDomReady();
    this._onWindowLoad = () => this._handleWindowLoad();
    this._onPageShow = (e) => { if (e && e.persisted) this.applyConfig(this.config); };
    this._onSystemThemeChange = () => this.applyConfig(this.config);
    this._mediaQuery = null;
  }

  /**
   * Initialize listeners and apply configuration.
   */
  start(rawConfig) {
    if (!this._mediaQuery && this.win.matchMedia) {
      this._mediaQuery = this.win.matchMedia('(prefers-color-scheme: dark)');
      try { this._mediaQuery.addEventListener('change', this._onSystemThemeChange); } catch {}
    }
    this.win.addEventListener(HOOK_EVENT, this._onHookEvent, true);
    this.win.addEventListener('pageshow', this._onPageShow);
    if (this.doc.readyState === 'loading') {
      this.doc.addEventListener('DOMContentLoaded', this._onDomReady, { once: true });
    }
    if (this.doc.readyState !== 'complete') {
      this.win.addEventListener('load', this._onWindowLoad, { once: true });
    }
    this.applyConfig(rawConfig);
  }

  applyConfig(rawConfig, skipProbeGate = false) {
    const t0 = performance.now();
    // Claim any unclaimed pre-boot curtain from early-curtain.js so probing never reads DarkLite's own curtain!
    if (!this.curtainSheet && !this.curtainEl && this.win.__dlBootCurtain) {
      const boot = this._claimBootCurtain();
      if (boot) {
        if (SUPPORTS_ADOPTED && typeof boot.replaceSync === 'function') this.curtainSheet = boot;
        else if (boot.nodeType === 1) this.curtainEl = boot;
        this.curtainRemoved = false;
      }
    }

    this.config = mergeConfig(rawConfig);
    const prefersDark = this._prefersDark();
    const resolved = resolveSiteState(this.config, this.host, { prefersDark });
    this.reason = resolved.reason;
    this.mode = resolved.theme.mode;

    if (!resolved.active) {
      this.disable('disabled', resolved.reason);
      return;
    }

    const theme = resolved.theme;
    const shouldAutoDetect = theme.autoDetectDark && resolved.reason !== 'site-forced';

    // Zero-flicker native dark gate BEFORE attaching any DarkLite stylesheets or evaluating heavy compiler modules!
    // Skip redundant re-probing when already active & verified (e.g. live slider drags / preset switches!).
    if (shouldAutoDetect && !skipProbeGate && !(this.active && this.nativeDarkChecked)) {
      if (this.doc.readyState === 'loading') {
        const cachedHint = this._readHostHint();
        if (cachedHint === 'd') {
          this.removeEarlyCurtain();
          this.active = false;
          this.status = 'paused-native-dark';
          this.reason = 'cached-native-dark';
          this._ensureDomObserver(true);
          this._emitState();
          return;
        }
        const early = this._probeEarlyDarkHint();
        if (early.isDark) {
          this._writeHostHint('d');
          this.nativeDarkChecked = true;
          this.disable('paused-native-dark', early.reason, true);
          this.metrics.initMs = Math.round((performance.now() - t0) * 100) / 100;
          return;
        }
        if (cachedHint !== 'l') {
          this.active = false;
          this.status = 'probing';
          this.reason = 'probing-native-dark';
          this._ensureDomObserver();
          this._hasPendingHeadStylesheets();
          if (this.doc.body) this._tryResolveProbe(false);
          return;
        }
      } else if (this.doc.body) {
        const darkCheck = this._probeNativeDark();
        this.nativeDarkChecked = true;
        if (darkCheck.isDark) {
          this._writeHostHint('d');
          this.disable('paused-native-dark', darkCheck.reason, /* keepRootWatcher */ true);
          this.metrics.initMs = Math.round((performance.now() - t0) * 100) / 100;
          return;
        }
        this._writeHostHint('l');
      }
    }

    const customCssForHost = getCustomCssForHost(this.config, this.host);
    const newHash = computeThemeHash(theme) + '|css:' + (customCssForHost ? hashString(customCssForHost) : '0');

    // Filter fallback mode
    if (theme.mode === 'filter') {
      this._teardownDynamic();
      this.themeHash = newHash;
      const css = buildFilterModeCss(theme);
      if (!this.filterSheet) this.filterSheet = this._makeSheet(css, 'filter');
      else updateStyleSheet(this.filterSheet, css);
      this._attachDocumentSheets([this.filterSheet]);
      this.removeEarlyCurtain();
      this.active = true;
      this.status = 'active';
      this.metrics.deltaBytes = css.length;
      this.metrics.lastUpdateMs = Math.round((performance.now() - t0) * 100) / 100;
      if (!this.metrics.initMs) this.metrics.initMs = this.metrics.lastUpdateMs;
      this._emitState();
      return;
    }

    // Dynamic mode
    if (this.filterSheet) {
      this._detachDocumentSheets([this.filterSheet]);
      this.filterSheet = null;
    }

    const wasActive = this.active;
    const themeChanged = this.themeHash !== newHash || !this.transformer;
    const isRetheme = wasActive && themeChanged && !!this.inlineEngine;
    const prevSmartIcons = this.inlineEngine ? this.inlineEngine.smartIcons : theme.smartIcons;
    const prevShadowRefs = themeChanged && this.shadowRefs.size > 0 ? Array.from(this.shadowRefs) : null;
    this.active = true;
    this.status = 'active';
    this._batchingVars = true;

    if (themeChanged) {
      // Reuse existing Constructable Stylesheet instances & unchanged <style> hashes in-place on live re-theme!
      if (this.sheetEntries.size > 0) {
        this._reusableSheets = new Map();
        for (const [src, entry] of this.sheetEntries) {
          this._reusableSheets.set(src, {
            deltaSheet: entry.deltaSheet,
            appendSheet: entry.appendSheet,
            textHash: entry.textHash,
            ruleCount: entry.ruleCount,
            baseRuleCount: entry._baseRuleCount,
          });
        }
      }
      this.themeHash = newHash;
      this.transformer = new ThemeTransformer(theme);
      this.shadowDeltaCache.clear();
      this._shadowAttachCache.clear();
      this.metrics.shadowSheetsReused = 0;
      if (!this.varGraph) this.varGraph = new VarGraph();
      else this.varGraph.reset();
      this.sheetEntries.clear();
      this.orderedEntries = [];
      this.nextSheetId = 1;

      const siteFix = getSiteFixCss(this.host);
      this._siteFixCss = siteFix;
      this._customCssForHost = customCssForHost;
      const baseCss = buildBaseCss(this.transformer, theme, siteFix, customCssForHost, false, this.isSubframe, this._baseLayerName);
      if (!this.baseSheet) this.baseSheet = this._makeSheet(baseCss, 'base');
      else updateStyleSheet(this.baseSheet, baseCss);
      if (this.overlaySheet) {
        updateStyleSheet(this.overlaySheet, buildOverlayCss(this.transformer, !!theme.smartIcons));
      }

      // Update shadowBaseSheet only if already allocated (lazy-created on first shadow root!)
      if (this.shadowBaseSheet) {
        updateStyleSheet(this.shadowBaseSheet, this._buildShadowBaseCss());
      }

      if (!this.varSheet) {
        this.varSheet = this._makeSheet('', 'vars');
        this._lastVarCss = '';
      }

      const inlineOpts = {
        smartIcons: theme.smartIcons,
        fetchCss: this.fetchCss,
        probeImage: this.probeImage,
        withoutOwnSheets: (fn) => this._withoutOwnSheets(fn),
        onNeedOverlay: () => this._ensureOverlaySheet(),
      };
      if (!this.inlineEngine) {
        this.inlineEngine = new InlineEngine(this.transformer, this.varGraph, {
          ...inlineOpts,
          onVarDirty: () => { if (!this._batchingVars) this._flushVarSheet(); },
          isVeilActive: () => this._hasActiveVeil(),
        });
      } else if (isRetheme) {
        this.inlineEngine.retheme(this.transformer, inlineOpts);
        if (theme.smartIcons && !prevSmartIcons && this.doc.body) {
          this.inlineEngine.scanImages(this.doc);
        }
      } else {
        this.inlineEngine.setTransformer(this.transformer, inlineOpts);
      }
    }

    const tSheets = performance.now();
    const wasChecked = this.nativeDarkChecked && !this._probeDirty;
    if (isRetheme) this._hasMajorSheetSynced = false;
    this._isRetheming = isRetheme;
    try {
      this._syncAllDocumentSheets();
    } finally {
      this._isRetheming = false;
    }
    if (wasChecked) this._probeDirty = false;
    this.metrics.sheetsMs = Math.round((performance.now() - tSheets) * 100) / 100;
    this._reusableSheets = null;
    const hasPendingLinks = (isRetheme && this.doc.readyState === 'complete') ? false : this._prefetchPendingLinks();

    if (this.doc.body) {
      if (!isRetheme) {
        const tInline = performance.now();
        this._scanInitialDom(this.doc.body);
        this.metrics.inlineMs = Math.round((performance.now() - tInline) * 100) / 100;
        if (this.doc.readyState !== 'loading') this._initialDomScanned = true;
      }
      if (!isRetheme || theme.smartIcons !== prevSmartIcons) {
        this._scheduleUiIconScan(this.doc.body);
      }
    }
    this._ensureDomObserver();

    // Re-theme ONLY previously-known shadow roots (skip redundant element walks since inlineEngine.retheme() already updated them!)
    if (prevShadowRefs) {
      for (let i = 0; i < prevShadowRefs.length; i++) {
        const sr = prevShadowRefs[i].deref();
        if (sr) this._processShadowRoot(sr, true, isRetheme);
        else this.shadowRefs.delete(prevShadowRefs[i]);
      }
    }

    this._batchingVars = false;
    this._flushVarSheet(true);
    this._commitAdoptedOrder();
    if (this.doc.body && (this.doc.readyState === 'complete' || (this.doc.readyState !== 'loading' && !hasPendingLinks))) {
      this.removeEarlyCurtain();
    }

    if (themeChanged && this.childEngines.size > 0) {
      for (const [frame, child] of this.childEngines) {
        if (frame.isConnected) child.applyConfig(this.config);
        else {
          child.destroy();
          this.childEngines.delete(frame);
        }
      }
    }

    const elapsed = Math.round((performance.now() - t0) * 100) / 100;
    this.metrics.lastUpdateMs = elapsed;
    if (!this.metrics.initMs) this.metrics.initMs = elapsed;
    if (this.onStateChange) this._emitState();
    else this._recomputeDeltaMetrics();
  }

  _handleDomReady() {
    if (this.status === 'probing') {
      // If render-blocking <head> CSS is STILL downloading when DOMContentLoaded fires
      // (possible when no <script> follows <link> in <head>), keep waiting so slow external
      // natively dark CSS never falsely activates!
      if (this._hasPendingHeadStylesheets()) {
        if (!this.probeTimer) {
          this.probeTimer = setTimeout(() => {
            this.probeTimer = 0;
            if (this.status === 'probing') {
              this._tryResolveProbe(true);
              if (!this._hasPendingHeadStylesheets()) this.removeEarlyCurtain();
            }
          }, PROBE_TIMEOUT_MS);
        }
        return;
      }
      this._tryResolveProbe(true);
      if (!this._hasPendingHeadStylesheets()) this.removeEarlyCurtain();
      return;
    }
    if (!this.active && this.status !== 'paused-native-dark') {
      this.removeEarlyCurtain();
      return;
    }
    const prefersDark = this._prefersDark();
    const resolved = resolveSiteState(this.config, this.host, { prefersDark });
    if (!resolved.active) {
      this.removeEarlyCurtain();
      return;
    }

    if (resolved.theme.autoDetectDark && resolved.reason !== 'site-forced' && (!this.active || !this.nativeDarkChecked || this._probeDirty)) {
      this.nativeDarkChecked = true;
      this._probeDirty = false;
      if (this._applyNativeDarkRecheck(this.status === 'paused-native-dark')) return;
      this._writeHostHint('l');
    }

    let hasPending = false;
    if (this.active && this.mode === 'dynamic') {
      const t0 = performance.now();
      const sheetsChanged = this._syncAllDocumentSheets();
      hasPending = this._prefetchPendingLinks();
      this._flushVarSheet();
      this._commitAdoptedOrder();
      if (this.doc.body && !this._initialDomScanned) {
        this._scanInitialDom(this.doc.body);
        this._initialDomScanned = true;
        this._flushVarSheet();
      }
      this.metrics.lastUpdateMs = Math.round((performance.now() - t0) * 100) / 100;
      if (this.onStateChange) this._emitState();
      else this._recomputeDeltaMetrics();
      if (sheetsChanged || !hasPending) {
        this._scheduleUiIconScan(this.doc.body);
      }
    } else {
      hasPending = this._hasPendingHeadStylesheets();
    }
    if (!hasPending) {
      this.removeEarlyCurtain();
    }
  }

  _handleWindowLoad() {
    clearTimeout(this.probeTimer);
    this.probeTimer = 0;
    if (this.status === 'probing') {
      this._tryResolveProbe(true);
      this.removeEarlyCurtain();
      return;
    }
    // Re-sync sheets in case late-loading <link rel="stylesheet"> finished
    const prefersDark = this._prefersDark();
    const resolved = resolveSiteState(this.config, this.host, { prefersDark });
    if (this.active && this.mode === 'dynamic') {
      const hasNewSheets = !!(this.doc.styleSheets && this.doc.styleSheets.length > this.sheetEntries.size);
      // Re-probe native dark BEFORE compiling late-arriving stylesheets so dark sites never waste 20-40ms!
      if (resolved.theme.autoDetectDark && resolved.reason !== 'site-forced' && this.doc.body && (!this.nativeDarkChecked || this._probeDirty || hasNewSheets)) {
        this.nativeDarkChecked = true;
        this._probeDirty = false;
        if (this._applyNativeDarkRecheck(false)) {
          this.removeEarlyCurtain();
          return;
        }
        this._writeHostHint('l');
      }
      const sheetsChanged = this._syncAllDocumentSheets();
      this._flushVarSheet();
      this._commitAdoptedOrder();
      if (this.doc.body && !this._initialDomScanned) {
        this._scanInitialDom(this.doc.body);
        this._initialDomScanned = true;
      }
      if (this.onStateChange) this._emitState();
      else this._recomputeDeltaMetrics();
      this._refreshCachedRemoteVars();
      if (sheetsChanged) this._scheduleUiIconScan(this.doc.body);
    } else if (this.status === 'paused-native-dark' && resolved.active && this.doc.body) {
      if (!this._applyNativeDarkRecheck(true)) this._writeHostHint('d');
    }
    this.removeEarlyCurtain();
  }

  _scheduleUiIconScan(root, skipBackdrops = false) {
    if (!this.active || this.mode !== 'dynamic' || !this.inlineEngine) return;
    if (typeof this.inlineEngine.scheduleUiIconScan !== 'function') return;
    const target = root || this.doc.body;
    if (!target) return;
    if (this._hasActiveVeil()) {
      this.pendingUiIconScan = true;
      return;
    }
    this.pendingUiIconScan = false;
    this.inlineEngine.scheduleUiIconScan(target, skipBackdrops);
  }

  _recomputeDeltaMetrics() {
    let total = 0, rewritten = 0, skipped = 0, cached = 0, xorigin = 0, bytes = 0;
    for (let i = 0; i < this.orderedEntries.length; i++) {
      const e = this.orderedEntries[i];
      total += e.stats.totalRules;
      rewritten += e.stats.rewrittenRules;
      skipped += e.stats.skippedRules;
      if (e.cached) cached++;
      if (e.crossOrigin) xorigin++;
      bytes += (e.cssBytes || (e.css ? e.css.length : 0)) + (e.appendBytes || 0);
      for (let j = 0; j < e.importSheets.length; j++) {
        bytes += e.importSheets[j].css ? e.importSheets[j].css.length : 0;
      }
    }
    bytes += this._lastVarCss ? this._lastVarCss.length : 0;
    this.metrics.sheetsTotal = this.orderedEntries.length;
    this.metrics.sheetsCached = cached;
    this.metrics.sheetsCrossOrigin = xorigin;
    this.metrics.rulesScanned = total;
    this.metrics.rulesRewritten = rewritten;
    this.metrics.rulesSkipped = skipped;
    this.metrics.varsMapped = this.varGraph ? this.varGraph.varCount : 0;
    this.metrics.shadowRoots = this._shadowCount;
    this.metrics.inlineTouched = this.inlineEngine ? this.inlineEngine.stats.inlineTouched : 0;
    this.metrics.iconsInverted = this.inlineEngine ? this.inlineEngine.stats.iconsInverted : 0;
    this.metrics.deltaBytes = bytes;
  }

  _teardownDynamic() {
    if (this.batchRaf) {
      cancelAnimationFrame(this.batchRaf);
      this.batchRaf = 0;
    }
    if (this._initialShadowScanRaf) {
      cancelAnimationFrame(this._initialShadowScanRaf);
      this._initialShadowScanRaf = 0;
    }
    this._clearNoTransCleanup();
    this._lastEarlyHintOk = null;
    this._teardownGen++;
    this.prefetchedVeilUrls.clear();
    this.urgentMicrotaskQueued = false;
    this.pendingUiIconScan = false;
    this.pendingSheetSync = false;
    this.pendingInlineNodes.length = 0;
    this.pendingAttrNodes.length = 0;
    this.pendingShadowRoots.length = 0;
    this.dirtyCssomSheets.clear();
    clearTimeout(this.probeTimer);
    this.probeTimer = 0;
    clearTimeout(this.remoteVeilTimer);
    this.remoteVeilTimer = 0;
    this.pendingRemoteCount = 0;
    const oldVeil = this.remoteVeilSheet;
    this.remoteVeilSheet = null;
    if (oldVeil && !SUPPORTS_ADOPTED && oldVeil.parentNode) {
      oldVeil.parentNode.removeChild(oldVeil);
    }

    if (this.pendingIframeObservers && this.pendingIframeObservers.size > 0) {
      for (const [, mo] of this.pendingIframeObservers) {
        try { mo.disconnect(); } catch {}
      }
      this.pendingIframeObservers.clear();
    }

    if (this.childEngines.size > 0) {
      for (const [, child] of this.childEngines) {
        try {
          const cw = child.win;
          child.destroy();
          if (cw) cw.__darkliteStarted = false;
        } catch {}
      }
      this.childEngines.clear();
    }

    const owned = this._getOwnedDocSheets();
    if (owned.length > 0) this._detachDocumentSheets(owned);

    // Detach shared shadow observer & all shadow root sheets
    if (this.sharedShadowObserver) {
      this.sharedShadowObserver.disconnect();
      this.sharedShadowObserver = null;
    }
    for (const ref of this.shadowRefs) {
      const sr = ref.deref();
      if (!sr) continue;
      if (SUPPORTS_ADOPTED && 'adoptedStyleSheets' in sr) {
        this._setAdopted(sr, filterNonOwnedAdopted(sr));
      }
    }
    this.metrics.shadowSheetsReused = 0;
    this.shadowMap = new WeakMap();
    this._shadowCount = 0;
    this._shadowAttachCache.clear();
    this.shadowRefs.clear();
    this.shadowDeltaCache.clear();
    this.shadowBaseSheet = null;
    this._initialDomScanned = false;

    if (this.inlineEngine) {
      this.inlineEngine.restoreAll();
    }

    this.sheetEntries.clear();
    this.orderedEntries = [];
    this._hasMajorSheetSynced = false;
    this._lastSyncMajor = false;
    if (this.varGraph) this.varGraph.reset();
    this.baseSheet = null;
    this._baseLayerName = '';
    this._siteFixCss = '';
    this._customCssForHost = '';
    this.overlaySheet = null;
    this.varSheet = null;
    this._lastVarCss = undefined;
    this.themeHash = '';
    this.transformer = null;
  }

  disable(newStatus = 'disabled', reason = 'disabled', keepRootWatcher = false) {
    this.removeEarlyCurtain();
    this.active = false;
    this.status = newStatus;
    this.reason = reason;

    this._teardownDynamic();
    if (this.filterSheet) {
      this._detachDocumentSheets([this.filterSheet]);
      this.filterSheet = null;
    }

    if (!keepRootWatcher) {
      this._disconnectObservers();
    } else {
      this._ensureDomObserver(true);
    }

    this._emitState();
  }

  destroy() {
    clearTimeout(this.pendingDarkRecheck);
    this.disable('disabled', 'destroyed', false);
    this.win.removeEventListener(HOOK_EVENT, this._onHookEvent, true);
    this.win.removeEventListener('pageshow', this._onPageShow);
    this.doc.removeEventListener('DOMContentLoaded', this._onDomReady);
    this.win.removeEventListener('load', this._onWindowLoad);
    if (this._mediaQuery) {
      try { this._mediaQuery.removeEventListener('change', this._onSystemThemeChange); } catch {}
    }
  }

  _recordError(phase, err) {
    if (this.metrics.errors.length >= 5) return;
    const msg = err && err.message ? String(err.message) : String(err || 'unknown');
    this.metrics.errors.push({ phase: String(phase || 'engine'), msg: msg.slice(0, 160) });
  }

  getState() {
    this._recomputeDeltaMetrics();
    return {
      active: this.active,
      status: this.status,
      reason: this.reason,
      mode: this.mode,
      host: this.host,
      metrics: {
        ...this.metrics,
        errors: this.metrics.errors.length ? this.metrics.errors.slice() : [],
      },
    };
  }

  _ensureRemoteMixin() {
    if (!_remoteMixed) {
      _remoteMixed = true;
      Object.assign(DarkLiteEngine.prototype, remoteMethods);
    }
  }

  _ensureShadowMixin() {
    if (!_shadowMixed) {
      _shadowMixed = true;
      Object.assign(DarkLiteEngine.prototype, shadowMethods);
    }
  }

  _hasActiveVeil() {
    return !!(this.remoteVeilSheet || ((this.curtainSheet || this.curtainEl) && !this.curtainRemoved));
  }

  _isActiveStyleLink(link) {
    if (link.disabled || this.failedLinks.has(link)) return false;
    const media = (link.getAttribute('media') || '').trim().toLowerCase();
    if (media && /^(?:only\s+)?print\b/.test(media) && !media.includes(',')) return false;
    if (media && media !== 'all' && media !== 'screen' && this.win.matchMedia) {
      try { if (!this.win.matchMedia(media).matches) return false; } catch {}
    }
    return true;
  }

  _prefetchPendingLinks() {
    if (!this.active || this.mode !== 'dynamic') return false;
    if (!this.doc || typeof this.doc.querySelectorAll !== 'function') return false;
    const links = this.doc.querySelectorAll('link[rel~="stylesheet" i]');
    let needsRemote = false;
    for (let i = 0; i < links.length; i++) {
      if (!links[i].sheet && this._isActiveStyleLink(links[i])) {
        needsRemote = true;
        break;
      }
    }
    if (!needsRemote) return false;
    this._ensureRemoteMixin();
    return this._prefetchPendingLinks();
  }

  _refreshCachedRemoteVars() {
    if (!this._lastVarCss || !this.themeHash || this.metrics.sheetsCrossOrigin === 0) return;
    this._ensureRemoteMixin();
    return this._refreshCachedRemoteVars();
  }

  _isCrossOriginHref(href) { this._ensureRemoteMixin(); return this._isCrossOriginHref(href); }
  _setRemoteRawCache(url, css) { this._ensureRemoteMixin(); return this._setRemoteRawCache(url, css); }
  _getRemoteRawCache(url) { this._ensureRemoteMixin(); return this._getRemoteRawCache(url); }
  _setRemoteCompiledCache(url, themeHash, compiledCss, hasVars) { this._ensureRemoteMixin(); return this._setRemoteCompiledCache(url, themeHash, compiledCss, hasVars); }
  _takeRemoteCompiled(url, themeHash, hasPriorDelta) { this._ensureRemoteMixin(); return this._takeRemoteCompiled(url, themeHash, hasPriorDelta); }
  _prefetchRemoteUrl(href, link, deferCommit) { this._ensureRemoteMixin(); return this._prefetchRemoteUrl(href, link, deferCommit); }
  _watchStylesheetLink(link) { this._ensureRemoteMixin(); return this._watchStylesheetLink(link); }
  _readStorageDeltaStore(storage) { this._ensureRemoteMixin(); return this._readStorageDeltaStore(storage); }
  _flushSessionDeltaStore() { this._ensureRemoteMixin(); return this._flushSessionDeltaStore(); }
  _writeStorageDeltaStore(storage, key, rec, maxTotal, maxEntries) { this._ensureRemoteMixin(); return this._writeStorageDeltaStore(storage, key, rec, maxTotal, maxEntries); }
  _readSessionRemoteDelta(url, themeHash) { this._ensureRemoteMixin(); return this._readSessionRemoteDelta(url, themeHash); }
  _writeSessionRemoteDelta(url, themeHash, css, varCss, hasVars) { this._ensureRemoteMixin(); return this._writeSessionRemoteDelta(url, themeHash, css, varCss, hasVars); }
  _readSessionLocalDelta(url, themeHash, ruleCount, media, priorSeenMask) { this._ensureRemoteMixin(); return this._readSessionLocalDelta(url, themeHash, ruleCount, media, priorSeenMask); }
  _writeSessionLocalDelta(url, themeHash, ruleCount, media, priorSeenMask, css, defs, firstLayer, seenMask, stats) { this._ensureRemoteMixin(); return this._writeSessionLocalDelta(url, themeHash, ruleCount, media, priorSeenMask, css, defs, firstLayer, seenMask, stats); }
  _engageRemoteVeil() { this._ensureRemoteMixin(); return this._engageRemoteVeil(); }
  _releaseRemoteVeil() { this._ensureRemoteMixin(); return this._releaseRemoteVeil(); }
  _queueCrossOriginImports(entry, imports, depth) { this._ensureRemoteMixin(); return this._queueCrossOriginImports(entry, imports, depth); }
  _makeRemoteCompileOpts(entry) { this._ensureRemoteMixin(); return this._makeRemoteCompileOpts(entry); }
  _registerCachedShadowUses(css) { this._ensureRemoteMixin(); return this._registerCachedShadowUses(css); }
  _compileRemoteRawIntoEntry(entry, url, raw, expectedHash) { this._ensureRemoteMixin(); return this._compileRemoteRawIntoEntry(entry, url, raw, expectedHash); }
  _fetchAndCompileRemote(entry, url, useVeil) { this._ensureRemoteMixin(); return this._fetchAndCompileRemote(entry, url, useVeil); }
  _fetchRemoteRaw(url) { this._ensureRemoteMixin(); return this._fetchRemoteRaw(url); }

  _scanShadowSubtree(rootEl) { this._ensureShadowMixin(); return this._scanShadowSubtree(rootEl); }
  _ensureSharedShadowObserver() { this._ensureShadowMixin(); return this._ensureSharedShadowObserver(); }
  _walkShadowElementsFast(container, forceRecompile, sr, rec) { this._ensureShadowMixin(); return this._walkShadowElementsFast(container, forceRecompile, sr, rec); }
  _prepareShadowSource(s, sr, rec, forceRecompile) { this._ensureShadowMixin(); return this._prepareShadowSource(s, sr, rec, forceRecompile); }
  _processShadowRoot(sr, forceRecompile, skipElementWalk) { this._ensureShadowMixin(); return this._processShadowRoot(sr, forceRecompile, skipElementWalk); }
  _fetchShadowRemoteUrl(sr, rec, url) { this._ensureShadowMixin(); return this._fetchShadowRemoteUrl(sr, rec, url); }

  _emitState() {
    if (this.onStateChange) {
      try { this.onStateChange(this.getState()); } catch {}
    }
  }
}

Object.assign(DarkLiteEngine.prototype, curtainMethods, sheetMethods, domMethods);
