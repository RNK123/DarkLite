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
import { SUPPORTS_ADOPTED, filterNonOwnedAdopted, isActiveStyleLink, updateStyleSheet, resetPendingQueues } from './engine-sheet-utils.js';
import { curtainMethods } from './engine-curtain.js';
import /*@lazy*/ { sheetMethods } from './engine-sheets.js';
import /*@lazy*/ { remoteMethods } from './engine-remote.js';
import /*@lazy*/ { shadowMethods } from './engine-shadow.js';
import { domMethods } from './engine-dom.js';

const HOOK_EVENT = '__dl_hook__';
const PROBE_TIMEOUT_MS = 800;

let _sheetMixed = false;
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
    this._lastBaseCss = '';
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
    this._htmlRescanTimer = 0;
    this._listenerAbort = typeof AbortController === 'function' ? new AbortController() : null;
    this.recheckMicrotaskQueued = false;
    this.urgentMicrotaskQueued = false;
    this.pendingUiIconScan = false;
    this._teardownGen = 0;
    this.prefetchedVeilUrls = new Set();

    // Cross-origin CSS raw text cache (per-tab) + in-flight dedup
    this.remoteRawCache = new Map();
    this.remoteInFlight = new Map();
    this.remoteOpInFlight = new Map();
    this.failedRemoteUrls = new Set();
    this.remoteFailureReasons = new Map();
    this._reusableSheets = null;
    this.dirtyStyleNodes = new WeakSet();
    this.dirtySheetLinks = new Set();
    this.removedSheetNodes = new Set();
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
    this.shadowFormSheet = null;
    this._lastShadowRaw = '';
    this._lastShadowHash = '';
    this._lastShadowThemeHash = '';
    this._lastShadowCacheKey = '';
    this._lastShadowEntry = undefined;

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
    this._pendingShadowSet = new Set();
    this._pendingInlineSet = new Set();
    this._pendingAttrSet = new Set();
    this.dirtyCssomSheets = new Set();
    this.batchRaf = 0;
    this._initialShadowScanRaf = 0;
    this.curtainRemoved = false;
    this._pageRevealed = false;
    this._syncingSheets = false;
    this._recheckSeq = 0;
    this.nativeDarkChecked = false;
    this._inWithoutOwn = false;

    // Telemetry
    this.metrics = {
      initMs: 0, lastUpdateMs: 0, maxUpdateMs: 0, totalUpdateMs: 0, mutationPasses: 0,
      sheetsMs: 0, inlineMs: 0, remoteMs: 0, sheetsTotal: 0, sheetsCached: 0,
      sheetsCacheable: 0, sheetsCrossOrigin: 0, sheetsFailed: 0, rulesScanned: 0,
      rulesRewritten: 0, rulesSkipped: 0, varsMapped: 0, shadowRoots: 0,
      shadowSheetsReused: 0, inlineTouched: 0, iconsInverted: 0, deltaBytes: 0,
      curtainTimedOut: false, errors: [],
    };

    this._onHookEvent = (e) => this._handleHookEvent(e);
    this._onDomReady = () => this._handleDomReady();
    this._onWindowLoad = () => this._handleWindowLoad();
    this._onPageShow = (e) => { if (e && e.persisted && !this._destroyed && this.status !== 'disabled') this.applyConfig(this.config); };
    this._onSystemThemeChange = () => this.applyConfig(this.config);
    this._onBeforePrint = () => this._suspendForPrint();
    this._onAfterPrint = () => this._restoreFromPrint();
    this._onPrintMediaChange = (e) => { if (e && e.matches) this._suspendForPrint(); else this._restoreFromPrint(); };
    this._suspendedForPrint = false; this._fallbackIframeListeners = []; this._mediaQuery = null;
  }

  /**
   * Initialize listeners and apply configuration.
   */
  start(rawConfig) {
    if (!this._mediaQuery && this.win.matchMedia) {
      this._mediaQuery = this.win.matchMedia('(prefers-color-scheme: dark)');
      try { this._mediaQuery.addEventListener('change', this._onSystemThemeChange); } catch {}
    }
    this._attachPrintListeners();
    this.win.addEventListener(HOOK_EVENT, this._onHookEvent, true);
    this.win.addEventListener('pageshow', this._onPageShow);
    if (this.doc.readyState === 'loading') this.doc.addEventListener('DOMContentLoaded', this._onDomReady, { once: true });
    if (this.doc.readyState !== 'complete') this.win.addEventListener('load', this._onWindowLoad, { once: true });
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
        this._armCurtainTimer();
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
        if (cachedHint === 'e') {
          this.removeEarlyCurtain();
          if (this.active || this.baseSheet || this.filterSheet) this._teardownDynamic();
          this.active = false;
          this.status = 'paused-native-dark';
          this.reason = 'cached-native-dark';
          this._ensureDomObserver(true);
          this._emitState();
          return;
        }
        const early = this._probeEarlyDarkHint();
        if (early.isDark) {
          const pendingHead = this._hasPendingHeadStylesheets();
          if (!(pendingHead && (this.curtainSheet || this.curtainEl) && early.reason === 'early-dark-attr')) {
            const isEarlySsr = !!(this.win.__dlBootState && this.win.__dlBootState.reason === 'native-dark')
              || (!this.doc.body && !pendingHead);
            this._writeHostHint(isEarlySsr ? 'e' : 'd');
            this.nativeDarkChecked = true;
            this.disable('paused-native-dark', early.reason, true);
            this.metrics.initMs = Math.round((performance.now() - t0) * 100) / 100;
            return;
          }
        }
        if (cachedHint !== 'l') {
          if (this.active || this.baseSheet || this.filterSheet) this._teardownDynamic();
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
    const wasFilter = !!this.filterSheet;
    if (this.filterSheet) {
      this._detachDocumentSheets([this.filterSheet]);
      this.filterSheet = null;
    }

    const wasActive = this.active;
    const themeChanged = this.themeHash !== newHash || !this.transformer;
    // Skip redundant full re-sync when authoritative storage config matches the already-active
    // cached startup theme & mode (e.g. only unrelated host rules changed in storage).
    if (!wasFilter && wasActive && !themeChanged && this._initialDomScanned && !this._probeDirty && !this._hasActiveVeil()) {
      this._emitState();
      return;
    }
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
            rethemePlan: entry._rethemePlan || null,
          });
        }
      }
      this.themeHash = newHash;
      this.transformer = new ThemeTransformer(theme);
      this.shadowDeltaCache.clear();
      this._shadowAttachCache.clear();
      this._lastShadowThemeHash = '';
      this._lastShadowEntry = undefined;
      this.metrics.shadowSheetsReused = 0;
      if (!this.varGraph) this.varGraph = new VarGraph();
      else this.varGraph.reset();
      this.sheetEntries.clear();
      this.orderedEntries = [];
      this.nextSheetId = 1;

      const siteFix = getSiteFixCss(this.host);
      this._siteFixCss = siteFix;
      this._customCssForHost = customCssForHost;
      const baseCss = buildBaseCss(this.transformer, theme, siteFix, customCssForHost, false, this.isSubframe, this._baseLayerName, { usePaletteVars: true });
      if (!this.baseSheet) {
        this.baseSheet = this._makeSheet(baseCss, 'base');
        this._lastBaseCss = baseCss;
      } else if (baseCss !== this._lastBaseCss) {
        updateStyleSheet(this.baseSheet, baseCss);
        this._lastBaseCss = baseCss;
      }
      if (this.overlaySheet) {
        updateStyleSheet(this.overlaySheet, buildOverlayCss(this.transformer, !!theme.smartIcons));
      }

      // Update shadowBaseSheet / shadowFormSheet only if already allocated (lazy-created on first shadow root!)
      if (this.shadowBaseSheet) {
        updateStyleSheet(this.shadowBaseSheet, this._buildShadowLeanBaseCss());
      }
      if (this.shadowFormSheet) {
        updateStyleSheet(this.shadowFormSheet, this._buildShadowFormCss());
      }

      if (!this.varSheet) {
        this.varSheet = this._makeSheet('', 'vars');
        this._lastVarCss = undefined;
        this._lastVarThemeKey = '';
        this._lastVarGraphCss = '';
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
        }); this.inlineEngine.hasShadowRoots = this._shadowCount > 0;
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
          try {
            const cw = child.win;
            child.destroy();
            if (cw) cw.__darkliteStarted = false;
          } catch {}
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
      if (this.active) this._writeHostHint('l');
      else if (this.status === 'paused-native-dark' && this._readHostHint() !== 'e') this._writeHostHint('d');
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
      const hasNewSheets = typeof this._hasUntrackedSourceSheets === 'function'
        ? this._hasUntrackedSourceSheets()
        : !!(this.doc.styleSheets && this.doc.styleSheets.length > this.sheetEntries.size);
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
      if (!this._applyNativeDarkRecheck(true) && this._readHostHint() !== 'e') this._writeHostHint('d');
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
    let total = 0, rewritten = 0, skipped = 0, cached = 0, cacheable = 0, xorigin = 0, bytes = 0;
    for (let i = 0; i < this.orderedEntries.length; i++) {
      const e = this.orderedEntries[i];
      total += e.stats.totalRules;
      rewritten += e.stats.rewrittenRules;
      skipped += e.stats.skippedRules;
      if (e.cached) cached++;
      if (e.cacheable) cacheable++;
      if (e.crossOrigin) xorigin++;
      bytes += (e.cssBytes || (e.css ? e.css.length : 0)) + (e.appendBytes || 0);
      for (let j = 0; j < e.importSheets.length; j++) {
        bytes += e.importSheets[j].css ? e.importSheets[j].css.length : 0;
      }
    }
    bytes += this._lastVarCss ? this._lastVarCss.length : 0;
    this.metrics.sheetsTotal = this.orderedEntries.length;
    this.metrics.sheetsCached = cached;
    this.metrics.sheetsCacheable = cacheable;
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
    if (this._htmlRescanTimer) {
      clearTimeout(this._htmlRescanTimer);
      this._htmlRescanTimer = 0;
    }
    if (this._listenerAbort) {
      try { this._listenerAbort.abort(); } catch {}
      this._listenerAbort = typeof AbortController === 'function' ? new AbortController() : null;
    }
    if (this._cleanupFallbackIframeListeners) this._cleanupFallbackIframeListeners();
    this.watchedIframes = new WeakSet();
    this.watchedLinks = new WeakSet();
    this._lastEarlyHintOk = null;
    this._teardownGen++;
    this.prefetchedVeilUrls.clear();
    this.urgentMicrotaskQueued = false;
    this.pendingUiIconScan = false;
    resetPendingQueues(this, true);
    clearTimeout(this.probeTimer);
    this.probeTimer = 0;
    clearTimeout(this.remoteVeilTimer);
    this.remoteVeilTimer = 0;
    this.pendingRemoteCount = 0;
    const oldVeil = this.remoteVeilSheet;
    this.remoteVeilSheet = null;
    this._pageRevealed = false;
    if (oldVeil && !SUPPORTS_ADOPTED && oldVeil.parentNode) {
      oldVeil.parentNode.removeChild(oldVeil);
    }

    if (this.pendingIframeObservers && this.pendingIframeObservers.size > 0) {
      for (const [, mo] of this.pendingIframeObservers) { try { mo.disconnect(); } catch {} }
      this.pendingIframeObservers.clear();
    }
    if (this.childEngines.size > 0) {
      for (const [, child] of this.childEngines) {
        try { const cw = child.win; child.destroy(); if (cw) cw.__darkliteStarted = false; } catch {}
      }
      this.childEngines.clear();
    }

    if (this.filterSheet || this.baseSheet || this.overlaySheet || this.varSheet || oldVeil || this.orderedEntries.length > 0) {
      const owned = this._getOwnedDocSheets();
      if (oldVeil) owned.push(oldVeil);
      if (owned.length > 0) this._detachDocumentSheets(owned);
    }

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
    this.shadowFormSheet = null;
    this._lastShadowRaw = '';
    this._lastShadowHash = '';
    this._lastShadowThemeHash = '';
    this._lastShadowCacheKey = '';
    this._lastShadowEntry = undefined;
    this._initialDomScanned = false;

    if (this.inlineEngine) {
      if (this.inlineEngine._dotScanTimers) {
        for (const tid of this.inlineEngine._dotScanTimers) clearTimeout(tid);
        this.inlineEngine._dotScanTimers.clear();
      }
      if (this.inlineEngine._logoProbeIdleIds) {
        const cancelIdle = typeof cancelIdleCallback === 'function' ? cancelIdleCallback : null;
        if (cancelIdle) {
          for (const id of this.inlineEngine._logoProbeIdleIds) cancelIdle(id);
        }
        this.inlineEngine._logoProbeIdleIds.clear();
      }
      if (this.inlineEngine._logoProbeTimerIds) {
        for (const tid of this.inlineEngine._logoProbeTimerIds) clearTimeout(tid);
        this.inlineEngine._logoProbeTimerIds.clear();
      }
      this.inlineEngine.restoreAll();
    }

    this.sheetEntries.clear();
    this.orderedEntries = [];
    this._hasMajorSheetSynced = false;
    this._lastSyncMajor = false;
    if (this.varGraph) this.varGraph.reset();
    this.baseSheet = null;
    this._lastBaseCss = '';
    this._baseLayerName = '';
    this._siteFixCss = '';
    this._customCssForHost = '';
    this.overlaySheet = null;
    this.varSheet = null;
    this._lastVarCss = undefined;
    this._lastVarThemeKey = '';
    this._lastVarGraphCss = '';
    this.themeHash = '';
    this.transformer = null;
    this._suspendedForPrint = false;
    this._savedInlineForPrint = false;
    this._printSavedDataAttrs = null;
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
    this._destroyed = true;
    clearTimeout(this.pendingDarkRecheck);
    this.disable('disabled', 'destroyed', false);
    this._detachPrintListeners();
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

  _ensureSheetMixin() {
    if (!_sheetMixed) {
      _sheetMixed = true;
      Object.assign(DarkLiteEngine.prototype, sheetMethods);
    }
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
    return isActiveStyleLink(link, this.failedLinks, this.win);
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
    if (!this._lastVarGraphCss || !this.themeHash || this.metrics.sheetsCrossOrigin === 0) return;
    this._ensureRemoteMixin();
    return this._refreshCachedRemoteVars();
  }

  _emitState() {
    if (this.onStateChange && !(this.doc && this.doc.prerendering)) {
      try { this.onStateChange(this.getState()); } catch {}
    }
  }
}

// Direct prototype forwarding stubs for externally-called lazy mixin methods (zero `_*` string literals so private-prop mangler compacts all 54 names).
Object.assign(DarkLiteEngine.prototype, curtainMethods, domMethods, {
  _makeSheet(...a) { this._ensureSheetMixin(); return this._makeSheet(...a); },
  _setAdopted(...a) { this._ensureSheetMixin(); return this._setAdopted(...a); },
  _ensureOverlaySheet(...a) { this._ensureSheetMixin(); return this._ensureOverlaySheet(...a); },
  _getOwnedDocSheets(...a) { this._ensureSheetMixin(); return this._getOwnedDocSheets(...a); },
  _attachDocumentSheets(...a) { this._ensureSheetMixin(); return this._attachDocumentSheets(...a); },
  _detachDocumentSheets(...a) { this._ensureSheetMixin(); return this._detachDocumentSheets(...a); },
  _commitAdoptedOrder(...a) { this._ensureSheetMixin(); return this._commitAdoptedOrder(...a); },
  _scheduleAdoptedCommit(...a) { this._ensureSheetMixin(); return this._scheduleAdoptedCommit(...a); },
  _syncAllDocumentSheets(...a) { this._ensureSheetMixin(); return this._syncAllDocumentSheets(...a); },
  _syncBaseLayerName(...a) { this._ensureSheetMixin(); return this._syncBaseLayerName(...a); },
  _compileEntry(...a) { this._ensureSheetMixin(); return this._compileEntry(...a); },
  _setEntryDelta(...a) { this._ensureSheetMixin(); return this._setEntryDelta(...a); },
  _flushVarSheet(...a) { this._ensureSheetMixin(); return this._flushVarSheet(...a); },
  _buildShadowBaseCss(...a) { this._ensureSheetMixin(); return this._buildShadowBaseCss(...a); },
  _getShadowBaseSheet(...a) { this._ensureSheetMixin(); return this._getShadowBaseSheet(...a); },

  _isCrossOriginHref(...a) { this._ensureRemoteMixin(); return this._isCrossOriginHref(...a); },
  _setRemoteRawCache(...a) { this._ensureRemoteMixin(); return this._setRemoteRawCache(...a); },
  _getRemoteRawCache(...a) { this._ensureRemoteMixin(); return this._getRemoteRawCache(...a); },
  _setRemoteCompiledCache(...a) { this._ensureRemoteMixin(); return this._setRemoteCompiledCache(...a); },
  _takeRemoteCompiled(...a) { this._ensureRemoteMixin(); return this._takeRemoteCompiled(...a); },
  _takeRemoteCompiledRec(...a) { this._ensureRemoteMixin(); return this._takeRemoteCompiledRec(...a); },
  _prefetchRemoteUrl(...a) { this._ensureRemoteMixin(); return this._prefetchRemoteUrl(...a); },
  _watchStylesheetLink(...a) { this._ensureRemoteMixin(); return this._watchStylesheetLink(...a); },
  _readStorageDeltaStore(...a) { this._ensureRemoteMixin(); return this._readStorageDeltaStore(...a); },
  _readSessionRemoteDelta(...a) { this._ensureRemoteMixin(); return this._readSessionRemoteDelta(...a); },
  _writeSessionRemoteDelta(...a) { this._ensureRemoteMixin(); return this._writeSessionRemoteDelta(...a); },
  _readSessionLocalDelta(...a) { this._ensureRemoteMixin(); return this._readSessionLocalDelta(...a); },
  _writeSessionLocalDelta(...a) { this._ensureRemoteMixin(); return this._writeSessionLocalDelta(...a); },
  _queueCrossOriginImports(...a) { this._ensureRemoteMixin(); return this._queueCrossOriginImports(...a); },
  _registerCachedShadowUses(...a) { this._ensureRemoteMixin(); return this._registerCachedShadowUses(...a); },
  _compileRemoteRawIntoEntry(...a) { this._ensureRemoteMixin(); return this._compileRemoteRawIntoEntry(...a); },
  _fetchAndCompileRemote(...a) { this._ensureRemoteMixin(); return this._fetchAndCompileRemote(...a); },
  _fetchRemoteRaw(...a) { this._ensureRemoteMixin(); return this._fetchRemoteRaw(...a); },

  _buildShadowLeanBaseCss(...a) { this._ensureShadowMixin(); return this._buildShadowLeanBaseCss(...a); },
  _buildShadowFormCss(...a) { this._ensureShadowMixin(); return this._buildShadowFormCss(...a); },
  _scanShadowSubtree(...a) { this._ensureShadowMixin(); return this._scanShadowSubtree(...a); },
  _ensureSharedShadowObserver(...a) { this._ensureShadowMixin(); return this._ensureSharedShadowObserver(...a); },
  _processShadowRoot(...a) { this._ensureShadowMixin(); return this._processShadowRoot(...a); },
});
