// Main DarkLite Engine controller.
// Coordinates: zero-FOUC early curtain, Constructable Stylesheets (adoptedStyleSheets),
// per-sheet delta compilation in strict cascade order, cross-origin CSS relay + LRU caching,
// Shadow DOM deduplication, incremental CSS-in-JS updates, native dark detection,
// reversible inline style engine, and real-time performance telemetry.

import { mergeConfig, computeThemeHash, normalizeHost, ROLE } from './constants.js';
import { ThemeTransformer } from './color-math.js';
import { VarGraph } from './var-graph.js';
import {
  compileCssomSheet,
  compileCssText,
  buildBaseCss,
  buildOverlayCss,
  buildFilterModeCss,
  hashString,
} from './sheet-engine.js';
import { isPageNativelyDark, hasEarlyDarkHint } from './dark-detect.js';
import { InlineEngine } from './inline-engine.js';
import { resolveSiteState, getSiteFixCss, getCustomCssForHost } from './site-rules.js';

const SHADOW_PREFIX_TO_ROLE = Object.freeze({
  b: ROLE.BG,
  t: ROLE.TEXT,
  r: ROLE.BORDER,
  i: ROLE.BG_IMG,
  s: ROLE.SHADOW,
  rb: ROLE.RGB_BG,
  rt: ROLE.RGB_TEXT,
  rr: ROLE.RGB_BORDER,
  hb: ROLE.HSL_BG,
  ht: ROLE.HSL_TEXT,
  hr: ROLE.HSL_BORDER,
  ob: ROLE.OKLCH_BG,
  ot: ROLE.OKLCH_TEXT,
  or: ROLE.OKLCH_BORDER,
});
const CACHED_SHADOW_USE_RE = /var\(\s*--_dl-(rb|rt|rr|hb|ht|hr|ob|ot|or|[btris])-([a-zA-Z0-9_-]+)/g;

const CURTAIN_ID = '__darklite_curtain__';
const HOOK_EVENT = '__dl_hook__';
const SHADOW_CACHE_MAX = 256;
const SESSION_DARK_KEY = '__dl_nd_v2__';
const SESSION_XCSS_KEY = '__dl_xc_v2__';
const SESSION_XCSS_MAX_ITEM = 300000;
const SESSION_XCSS_MAX_TOTAL = 1200000;
const SESSION_XCSS_MAX_ENTRIES = 16;
const CURTAIN_TIMEOUT_MS = 1100;
const VEIL_TIMEOUT_MS = 1000;
const PROBE_TIMEOUT_MS = 800;
const FONT_ONLY_CSS_RE = /^https?:\/\/(?:fonts\.googleapis\.com|fonts\.gstatic\.com|fonts\.bunny\.net|use\.typekit\.net|p\.typekit\.net|fonts\.cdnfonts\.com|fonts\.adobe\.com|rsms\.me\/inter)\b/i;
const SKIP_PROBE_WAIT_RE = /^https?:\/\/(?:fonts\.googleapis\.com|fonts\.gstatic\.com|fonts\.bunny\.net|use\.typekit\.net|p\.typekit\.net|fonts\.cdnfonts\.com|fonts\.adobe\.com|rsms\.me\/inter|ka-f\.fontawesome\.com)\b|(?:font-?awesome|material-?icons|bootstrap-?icons|remixicon)(?:[.-][^/]*)?\.css(?:[?#]|$)/i;

function buildVeilCss(bg, fg, bd = 'rgba(128,128,128,.25)') {
  const sel = 'body *:not(img):not(video):not(picture):not(canvas):not(svg *)';
  return (
    `html,body{background-color:${bg}!important;color:${fg}!important;color-scheme:dark!important;transition:none!important;animation-duration:0s!important;}` +
    `iframe{color-scheme:dark!important;}` +
    `${sel},${sel}::before,${sel}::after{background-color:${bg}!important;background-image:none!important;color:${fg}!important;border-color:${bd}!important;box-shadow:none!important;transition:none!important;animation-duration:0s!important;}`
  );
}

function isLoopbackHost(h) {
  return !h || h === 'localhost' || h === '127.0.0.1' || h === '[::1]' || h === '::1' || h === '0.0.0.0';
}

const THEME_WATCH_ATTRS = new Set([
  'class', 'dark', 'theme',
  'data-theme', 'data-color-mode', 'data-bs-theme', 'data-mode',
  'data-color-scheme', 'data-scheme', 'data-appearance', 'data-ui-theme',
  'data-mantine-color-scheme', 'data-mui-color-scheme', 'data-joy-color-scheme',
  'data-chakra-theme', 'data-ag-theme-mode',
]);
const SELECTION_WATCH_ATTRS = new Set([
  'aria-selected', 'aria-current', 'aria-pressed', 'aria-checked',
  'data-state', 'data-active', 'data-selected',
]);
const THEME_CLASS_HINT_RE = /(?:dark|light|night|day|theme|mode|scheme|dim|oled|amoled|contrast|skin-|cds--g|invert)/i;
const THEME_STYLE_HINT_RE = /(?:background|color-scheme)/i;

function classChangedThemeToken(oldVal, newVal) {
  if (oldVal === newVal) return false;
  const a = (oldVal || '').split(/\s+/).filter(Boolean);
  const b = (newVal || '').split(/\s+/).filter(Boolean);
  const sa = new Set(a);
  const sb = new Set(b);
  for (let i = 0; i < a.length; i++) {
    if (!sb.has(a[i]) && THEME_CLASS_HINT_RE.test(a[i])) return true;
  }
  for (let i = 0; i < b.length; i++) {
    if (!sa.has(b[i]) && THEME_CLASS_HINT_RE.test(b[i])) return true;
  }
  return false;
}

const OWNED_SHEETS = new WeakSet();
const CURTAIN_SHEETS = new WeakSet();

function unwrapObj(o) {
  if (!o) return o;
  try { return o.wrappedJSObject || o; } catch { return o; }
}

function registerOwnedSheet(s, isCurtain = false) {
  if (!s) return;
  OWNED_SHEETS.add(s);
  if (isCurtain) CURTAIN_SHEETS.add(s);
  const raw = unwrapObj(s);
  if (raw && raw !== s) {
    OWNED_SHEETS.add(raw);
    if (isCurtain) CURTAIN_SHEETS.add(raw);
    try { raw.__dlOwned = true; if (isCurtain) raw.__dlCurtain = true; } catch {}
  }
  try { s.__dlOwned = true; if (isCurtain) s.__dlCurtain = true; } catch {}
}

function isOwnedSheet(s) {
  if (!s) return false;
  if (OWNED_SHEETS.has(s) || !!s.__dlOwned) return true;
  const raw = unwrapObj(s);
  return !!raw && (OWNED_SHEETS.has(raw) || !!raw.__dlOwned);
}

function sameSheet(a, b) {
  if (!a || !b) return false;
  if (a === b) return true;
  return unwrapObj(a) === unwrapObj(b);
}

function getSheetCtor(doc, win) {
  // Always prefer target document's realm CSSStyleSheet to avoid Firefox Xray NotAllowedError!
  try {
    if (doc && doc.defaultView && typeof doc.defaultView.CSSStyleSheet === 'function') {
      return doc.defaultView.CSSStyleSheet;
    }
  } catch {}
  try {
    const uw = win && win.wrappedJSObject;
    if (uw && typeof uw.CSSStyleSheet === 'function') return uw.CSSStyleSheet;
  } catch {}
  return typeof CSSStyleSheet === 'function' ? CSSStyleSheet : null;
}

function readAdoptedCopy(target) {
  const out = [];
  if (!target) return out;
  try {
    const cur = target.adoptedStyleSheets;
    if (cur) {
      for (let i = 0; i < cur.length; i++) out.push(cur[i]);
    }
  } catch {}
  return out;
}

function filterNonOwnedAdopted(target) {
  const out = [];
  if (!target) return out;
  try {
    const cur = target.adoptedStyleSheets;
    if (cur) {
      for (let i = 0; i < cur.length; i++) {
        if (!isOwnedSheet(cur[i])) out.push(cur[i]);
      }
    }
  } catch {}
  return out;
}

const SUPPORTS_ADOPTED = (() => {
  try {
    const Ctor = getSheetCtor(typeof document !== 'undefined' ? document : null, typeof window !== 'undefined' ? window : null);
    if (!Ctor) return false;
    const s = new Ctor();
    return typeof s.replaceSync === 'function' && 'adoptedStyleSheets' in Document.prototype;
  } catch {
    return false;
  }
})();

function makeStyleSheet(doc, css, tag = '', useAdopted = SUPPORTS_ADOPTED, win = null) {
  const isVeil = tag === 'curtain' || tag === 'veil';
  if (useAdopted) {
    try {
      const Ctor = getSheetCtor(doc, win);
      if (Ctor) {
        const sheet = new Ctor();
        registerOwnedSheet(sheet, isVeil);
        try { sheet.__dlTag = tag; } catch {}
        if (css) sheet.replaceSync(css);
        return sheet;
      }
    } catch {}
  }
  const el = doc.createElement('style');
  el.setAttribute('data-darklite', tag || 'delta');
  el.textContent = css || '';
  registerOwnedSheet(el, isVeil);
  return el;
}

function updateStyleSheet(sheetObj, css) {
  if (!sheetObj) return;
  if (typeof sheetObj.replaceSync === 'function') {
    sheetObj.replaceSync(css || '');
  } else {
    sheetObj.textContent = css || '';
  }
}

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
    this.host = normalizeHost((this.win.location && this.win.location.hostname) || '');
    this.themeHash = '';
    this.transformer = null;
    this.varGraph = new VarGraph();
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
    this.overlaySheet = null;
    this.varSheet = null;
    this.filterSheet = null;
    this.noTransSheet = null;
    this.failedLinks = new WeakSet();
    this.watchedLinks = new WeakSet();
    this.watchedIframes = new WeakSet();
    this.childEngines = new Map();
    this.recheckMicrotaskQueued = false;
    this.urgentMicrotaskQueued = false;
    this.pendingUiIconScan = false;
    this._teardownGen = 0;
    this.prefetchedVeilUrls = new Set();

    // Cross-origin CSS raw text cache (per-tab) + in-flight dedup + parsed color-only cache
    this.remoteRawCache = new Map();
    this.remoteInFlight = new Map();
    this.scannedCache = new Map();
    this._reusableSheets = null;

    // Shadow DOM tracking + shared compiled CSSStyleSheet deduplication cache
    this.shadowMap = new Map();
    this.shadowRefs = new Set();
    this.sharedShadowObserver = null;
    this.shadowDeltaCache = new Map();
    this.shadowBaseSheet = null;
    this._lastShadowRaw = '';
    this._lastShadowHash = '';

    // Observers & batch timers
    this.domObserver = null;
    this.pendingSheetSync = false;
    this.pendingDarkRecheck = 0;
    this.pendingShadowRoots = [];
    this.pendingInlineNodes = [];
    this.dirtyCssomSheets = new Set();
    this.batchRaf = 0;
    this.curtainRemoved = false;
    this.nativeDarkChecked = false;
    this._inWithoutOwn = false;

    // Telemetry
    this.metrics = {
      initMs: 0,
      lastUpdateMs: 0,
      sheetsTotal: 0,
      sheetsCached: 0,
      sheetsCrossOrigin: 0,
      rulesScanned: 0,
      rulesRewritten: 0,
      rulesSkipped: 0,
      varsMapped: 0,
      shadowRoots: 0,
      shadowSheetsReused: 0,
      inlineTouched: 0,
      iconsInverted: 0,
      deltaBytes: 0,
    };

    this._onHookEvent = (e) => this._handleHookEvent(e);
    this._onDomReady = () => this._handleDomReady();
    this._onWindowLoad = () => this._handleWindowLoad();
    this._onPageShow = (e) => { if (e && e.persisted) this.applyConfig(this.config); };
    this._onSystemThemeChange = () => this.applyConfig(this.config);
    this._mediaQuery = null;
  }

  _prefersDark() {
    return !!(this.win.matchMedia && this.win.matchMedia('(prefers-color-scheme: dark)').matches);
  }

  _readHostHint() {
    if (isLoopbackHost(this.host)) return null;
    const key = (this._prefersDark() ? '1:' : '0:') + this.host;
    if (this.getHostDarkHint) {
      try {
        const v = this.getHostDarkHint(key);
        if (v === 'd' || v === 'l') return v;
      } catch {}
    }
    const readFrom = (storage) => {
      try {
        const raw = storage && storage.getItem(SESSION_DARK_KEY);
        if (!raw) return null;
        const parts = raw.split('|');
        if (parts[0] !== key) return null;
        return parts[1] === 'd' || parts[1] === 'l' ? parts[1] : null;
      } catch {
        return null;
      }
    };
    return readFrom(this.win.sessionStorage);
  }

  _writeHostHint(val) {
    if (isLoopbackHost(this.host) || (val !== 'd' && val !== 'l')) return;
    const key = (this._prefersDark() ? '1:' : '0:') + this.host;
    const payload = key + '|' + val + '|' + Date.now();
    try {
      if (this.win.sessionStorage) this.win.sessionStorage.setItem(SESSION_DARK_KEY, payload);
    } catch {}
    if (this.setHostDarkHint) {
      try { this.setHostDarkHint(key, val); } catch {}
    }
  }

  _hasPendingHeadStylesheets() {
    const scope = this.doc;
    if (!scope || typeof scope.querySelectorAll !== 'function') return false;
    const links = scope.querySelectorAll('link[rel~="stylesheet" i]');
    for (let i = 0; i < links.length; i++) {
      const link = links[i];
      if (link.disabled || this.failedLinks.has(link)) continue;
      const media = (link.getAttribute('media') || '').trim().toLowerCase();
      if (media && /^(?:only\s+)?print\b/.test(media) && !media.includes(',')) continue;
      if (media && media !== 'all' && media !== 'screen' && this.win.matchMedia) {
        try { if (!this.win.matchMedia(media).matches) continue; } catch {}
      }
      const href = link.href || link.getAttribute('href') || '';
      // Never block first-paint darkening waiting on webfont / icon-font stylesheets (they have no theme canvas!)
      if (href && SKIP_PROBE_WAIT_RE.test(href)) continue;
      if (!link.sheet) {
        this._watchStylesheetLink(link);
        return true;
      }
    }
    return false;
  }

  _makeSheet(css, tag = '') {
    return makeStyleSheet(this.doc, css, tag, this.useAdopted, this.win);
  }

  _setAdopted(target, sheets) {
    if (!target) return false;
    this.win.__dlSettingAdopted = true;
    try {
      target.adoptedStyleSheets = sheets;
      if (sheets.length > 0 && target.adoptedStyleSheets && target.adoptedStyleSheets.length < sheets.length) {
        return false;
      }
      return true;
    } catch {
      // Firefox Xray fallback: copy into page-realm Array if sandbox Array setter fails
      try {
        const uw = (this.doc && this.doc.defaultView) || this.win.wrappedJSObject;
        if (uw && typeof uw.Array === 'function') {
          const arr = new uw.Array();
          for (let i = 0; i < sheets.length; i++) arr.push(sheets[i]);
          target.adoptedStyleSheets = arr;
          if (sheets.length > 0 && target.adoptedStyleSheets && target.adoptedStyleSheets.length < sheets.length) {
            return false;
          }
          return true;
        }
      } catch {}
      return false;
    } finally {
      this.win.__dlSettingAdopted = false;
    }
  }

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
  }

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
  }

  _prefetchPendingLinks() {
    if (!this.active || this.mode !== 'dynamic') return;
    if (!this.doc || typeof this.doc.querySelectorAll !== 'function') return;
    const links = this.doc.querySelectorAll('link[rel~="stylesheet" i]');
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
        if (href) this._prefetchRemoteUrl(href, link);
      }
    }
  }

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
  }

  _tryResolveProbe(force) {
    if (this.status !== 'probing') return;
    // 1. Instant early dark hint (e.g. inline <script> added .dark or <meta name="color-scheme" content="dark">)
    // Lift our own curtain/owned sheets first so getComputedStyle(root) never reads DarkLite's own curtain!
    const early = this._probeEarlyDarkHint();
    if (early.isDark) {
      clearTimeout(this.probeTimer);
      this.probeTimer = 0;
      this._writeHostHint('d');
      this.nativeDarkChecked = true;
      this.disable('paused-native-dark', early.reason, true);
      return;
    }

    // 2. While still loading, wait until <body> exists AND render-blocking <head> non-font stylesheets loaded
    if (!force) {
      if (!this.doc.body) return;
      if (this._hasPendingHeadStylesheets()) return;
      const hasAnyStyles = (this.doc.styleSheets && this.doc.styleSheets.length > 0) ||
        !!this.doc.body.getAttribute('style') ||
        !!(this.doc.documentElement && this.doc.documentElement.getAttribute('style'));
      if (!hasAnyStyles) return;
      // Don't wait for a huge streaming <body> if <body> already has children OR an explicit background color from <head> CSS!
      if (this.doc.body.childElementCount === 0) {
        const hasExplicitBg = this._withoutOwnSheets(() => {
          try {
            const bbg = this.win.getComputedStyle(this.doc.body).backgroundColor;
            const rbg = this.win.getComputedStyle(this.doc.documentElement).backgroundColor;
            return (!!bbg && bbg !== 'rgba(0, 0, 0, 0)' && bbg !== 'transparent') ||
              (!!rbg && rbg !== 'rgba(0, 0, 0, 0)' && rbg !== 'transparent');
          } catch {
            return false;
          }
        });
        if (!hasExplicitBg) return;
      }
    }

    clearTimeout(this.probeTimer);
    this.probeTimer = 0;

    if (this.doc.body) {
      const darkCheck = this._probeNativeDark();
      this.nativeDarkChecked = true;
      if (darkCheck.isDark) {
        this._writeHostHint('d');
        this.disable('paused-native-dark', darkCheck.reason, true);
        return;
      }
      this._writeHostHint('l');
    }

    // Confirmed light page -> activate synchronously BEFORE removing the curtain!
    this.applyConfig(this.config, /* skipProbeGate */ true);
  }

  _queueThemeRecheck(withTrailing = true) {
    if (!this.config.autoDetectDark || this.reason === 'site-forced') return;
    if (!this.recheckMicrotaskQueued) {
      this.recheckMicrotaskQueued = true;
      queueMicrotask(() => {
        this.recheckMicrotaskQueued = false;
        if (!this.config.autoDetectDark || this.reason === 'site-forced') return;
        if (this.status === 'probing') {
          this._tryResolveProbe(false);
          return;
        }
        if (!this.doc.body) {
          const early = this._probeEarlyDarkHint();
          if (early.isDark && this.active) {
            this._writeHostHint('d');
            this.disable('paused-native-dark', early.reason, true);
          }
          return;
        }
        const darkCheck = this._probeNativeDark();
        if (darkCheck.isDark && this.active) {
          this._writeHostHint('d');
          this.disable('paused-native-dark', darkCheck.reason, true);
        } else if (!darkCheck.isDark && this.status === 'paused-native-dark' && this.doc.readyState !== 'loading') {
          this._writeHostHint('l');
          this.applyConfig(this.config, true);
        }
      });
    }
    if (withTrailing) {
      clearTimeout(this.pendingDarkRecheck);
      this.pendingDarkRecheck = setTimeout(() => {
        if (!this.doc.body || !this.config.autoDetectDark || this.reason === 'site-forced') return;
        const darkCheck = this._probeNativeDark();
        if (darkCheck.isDark && this.active) {
          this._writeHostHint('d');
          this.disable('paused-native-dark', darkCheck.reason, true);
        } else if (!darkCheck.isDark && this.status === 'paused-native-dark' && this.doc.readyState !== 'loading') {
          this._writeHostHint('l');
          this.applyConfig(this.config, true);
        }
      }, 80);
    }
  }

  _claimBootCurtain() {
    if (this.win.__dlBootTimer) {
      clearTimeout(this.win.__dlBootTimer);
      this.win.__dlBootTimer = 0;
    }
    const boot = this.win.__dlBootCurtain;
    if (!boot) return null;
    this.win.__dlBootCurtain = null;
    registerOwnedSheet(boot, true);
    if (boot.nodeType === 1 && !boot.id) {
      try { boot.id = CURTAIN_ID; } catch {}
    }
    return boot;
  }

  _dropBootCurtain(boot) {
    if (!boot) return;
    if (typeof boot.replaceSync === 'function') {
      const cur = readAdoptedCopy(this.doc);
      const next = [];
      let found = false;
      for (let i = 0; i < cur.length; i++) {
        if (sameSheet(cur[i], boot)) found = true;
        else next.push(cur[i]);
      }
      if (found) this._setAdopted(this.doc, next);
    } else if (boot.parentNode) {
      try { boot.parentNode.removeChild(boot); } catch {}
    }
    if (this.curtainEl === boot) this.curtainEl = null;
    const el = this.doc.getElementById(CURTAIN_ID);
    if (el) el.remove();
  }

  /**
   * Synchronous zero-FOUC curtain inserted at `document_start` BEFORE first paint.
   * Uses Constructable Stylesheets (zero CSP violations, zero DOM `<style>` nodes!) with
   * 100% Firefox Xray-safe Array loops (never calling `.concat`/`.filter`/`.includes` on Xray arrays!).
   * - Known dark host (`'d'`) or early dark hint (`<html dark>`, GitHub/Twitch/Discord, `color-scheme: dark`):
   *   NO curtain at all (`maxTotal === 0`, 0.00 ms interference!).
   * - Known light host OR unknown first-visit host during `loading`: full dark anti-flash veil
   *   (`__dlCurtain = true`, `transition: none !important`) so neither streaming `<style>` nor `<link>`
   *   can ever paint white before DarkLite resolves or compiles. On natively dark sites it is dropped
   *   immediately upon detection with `maxOwned === 0` (`dark -> site's native dark`, zero white flash!).
   */
  _armCurtainTimer() {
    this.curtainRemoved = false;
    clearTimeout(this.curtainTimer);
    this.curtainTimer = setTimeout(() => this.removeEarlyCurtain(), CURTAIN_TIMEOUT_MS);
  }

  applyEarlyCurtain(rawConfig) {
    const boot = this._claimBootCurtain();
    const cfg = mergeConfig(rawConfig);
    const prefersDark = this._prefersDark();
    const resolved = resolveSiteState(cfg, this.host, { prefersDark });
    if (!resolved.active) {
      this._dropBootCurtain(boot);
      return;
    }

    const autoDetect = resolved.theme.autoDetectDark && resolved.reason !== 'site-forced';
    if (autoDetect) {
      if (this._readHostHint() === 'd') {
        this._dropBootCurtain(boot);
        return;
      }
      if (boot) {
        if (SUPPORTS_ADOPTED && typeof boot.replaceSync === 'function') this.curtainSheet = boot;
        else if (boot.nodeType === 1) this.curtainEl = boot;
        this.curtainRemoved = false;
      }
      if (this._probeEarlyDarkHint().isDark) {
        this.curtainSheet = null;
        this.curtainEl = null;
        this.curtainRemoved = true;
        this._dropBootCurtain(boot);
        return;
      }
    }

    const css = buildVeilCss(resolved.theme.bgColor, resolved.theme.textColor);

    if (this.useAdopted) {
      if (boot && typeof boot.replaceSync === 'function') {
        this.curtainSheet = boot;
        try { boot.replaceSync(css); } catch {}
        this._armCurtainTimer();
        return;
      }
      if (this.curtainSheet) return;
      try {
        const s = this._makeSheet(css, 'curtain');
        if (typeof s.replaceSync === 'function') {
          const next = readAdoptedCopy(this.doc);
          next.push(s);
          if (this._setAdopted(this.doc, next)) {
            this.curtainSheet = s;
            this._armCurtainTimer();
            return;
          }
          this.useAdopted = false;
        }
      } catch {
        this.useAdopted = false;
      }
    }

    if (boot && boot.nodeType === 1) {
      this.curtainEl = boot;
      boot.textContent = css;
      this._armCurtainTimer();
      return;
    }

    if (this.doc.getElementById(CURTAIN_ID)) return;
    if (this.addStyle) {
      try {
        const gmStyle = this.addStyle(css);
        if (gmStyle && gmStyle.nodeType === 1) {
          gmStyle.id = CURTAIN_ID;
          this.curtainEl = gmStyle;
          OWNED_SHEETS.add(gmStyle);
          this._armCurtainTimer();
          return;
        }
      } catch {}
    }
    const root = this.doc.documentElement;
    if (!root) return;
    const style = this.doc.createElement('style');
    style.id = CURTAIN_ID;
    style.textContent = css;
    (this.doc.head || root).appendChild(style);
    this.curtainEl = style;
    this._armCurtainTimer();
  }

  removeEarlyCurtain() {
    clearTimeout(this.curtainTimer);
    this.curtainTimer = 0;
    const strayBoot = this._claimBootCurtain();
    if (strayBoot && strayBoot !== this.curtainSheet && strayBoot !== this.curtainEl) {
      this._dropBootCurtain(strayBoot);
    }
    if (this.curtainRemoved && !this.curtainSheet && !this.curtainEl) return;
    if (this.curtainSheet && typeof this.curtainSheet.replaceSync === 'function') {
      const target = this.curtainSheet;
      this.curtainSheet = null;
      // Pure sandbox loop — NEVER call `.includes()` / `.filter()` on Xray-wrapped `doc.adoptedStyleSheets`!
      const cur = readAdoptedCopy(this.doc);
      const next = [];
      let found = false;
      for (let i = 0; i < cur.length; i++) {
        if (sameSheet(cur[i], target)) found = true;
        else next.push(cur[i]);
      }
      if (found) this._setAdopted(this.doc, next);
    }
    if (this.curtainEl) {
      const cel = this.curtainEl;
      this.curtainEl = null;
      try { if (cel.parentNode) cel.parentNode.removeChild(cel); } catch {}
    }
    const el = this.doc.getElementById(CURTAIN_ID);
    if (el) el.remove();
    this.curtainRemoved = true;
    if (this.active && this.mode === 'dynamic' && this.pendingUiIconScan && !this._hasActiveVeil()) {
      this._scheduleUiIconScan(this.doc.body);
    }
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
    const newHash = computeThemeHash(theme) + '|css:' + hashString(getCustomCssForHost(this.config, this.host));
    const shouldAutoDetect = theme.autoDetectDark && resolved.reason !== 'site-forced';

    // Zero-flicker native dark gate BEFORE attaching any DarkLite stylesheets or mutating any DOM.
    // Skip redundant re-probing when already active & verified (e.g. live slider drags / preset switches!).
    if (shouldAutoDetect && !skipProbeGate && !(this.active && this.nativeDarkChecked)) {
      if (this.doc.readyState === 'loading') {
        const cachedHint = this._readHostHint();
        if (cachedHint === 'd') {
          this.removeEarlyCurtain();
          this.active = false;
          this.status = 'paused-native-dark';
          this.reason = 'cached-native-dark';
          this._ensureDomObserver();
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
    const prevShadowRefs = themeChanged && this.shadowRefs.size > 0 ? Array.from(this.shadowRefs) : null;
    this.active = true;
    this.status = 'active';
    this._batchingVars = true;

    if (themeChanged) {
      // Reuse existing Constructable Stylesheet instances in-place on live re-theme (zero extra sheet allocations!)
      if (this.sheetEntries.size > 0) {
        this._reusableSheets = new Map();
        for (const [src, entry] of this.sheetEntries) {
          if (entry.deltaSheet) this._reusableSheets.set(src, entry.deltaSheet);
        }
      }
      this.themeHash = newHash;
      this.transformer = new ThemeTransformer(theme);
      this.shadowDeltaCache.clear();
      this.metrics.shadowSheetsReused = 0;
      this.varGraph.reset();
      this.sheetEntries.clear();
      this.orderedEntries = [];
      this.nextSheetId = 1;

      const siteFix = getSiteFixCss(this.host);
      const customCss = getCustomCssForHost(this.config, this.host);
      const baseCss = buildBaseCss(this.transformer, theme, siteFix, customCss, false);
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
        const prevSmart = this.inlineEngine.smartIcons;
        this.inlineEngine.retheme(this.transformer, inlineOpts);
        if (theme.smartIcons && !prevSmart && this.doc.body) {
          this.inlineEngine.scanImages(this.doc);
        }
      } else {
        this.inlineEngine.setTransformer(this.transformer, inlineOpts);
      }
    }

    this._syncAllDocumentSheets();
    this._reusableSheets = null;
    this._prefetchPendingLinks();
    this._ensureDomObserver();

    if (this.doc.body) {
      if (!isRetheme) {
        this.inlineEngine.scanRoot(this.doc);
        this._scanShadowRoots(this.doc.body);
        this._scanIframes(this.doc.body);
      }
      this._scheduleUiIconScan(this.doc.body);
    }

    // Re-theme ONLY previously-known shadow roots (never double-process newly discovered ones on cold init!)
    if (prevShadowRefs) {
      for (let i = 0; i < prevShadowRefs.length; i++) {
        const sr = prevShadowRefs[i].deref();
        if (sr) this._processShadowRoot(sr, true);
      }
    }

    this._batchingVars = false;
    this._flushVarSheet(true);
    this._commitAdoptedOrder();
    if (this.doc.body && (this.doc.readyState === 'complete' || (this.doc.readyState !== 'loading' && !this._hasPendingHeadStylesheets()))) {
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
    this._recomputeDeltaMetrics();
    this._emitState();
  }

  _withoutOwnSheets(fn) {
    const curtainEls = [];
    const byId = this.doc.getElementById(CURTAIN_ID);
    if (byId) curtainEls.push(byId);
    if (this.curtainEl && this.curtainEl !== byId) curtainEls.push(this.curtainEl);
    for (let i = 0; i < curtainEls.length; i++) {
      curtainEls[i].disabled = true;
      if (curtainEls[i].sheet) curtainEls[i].sheet.disabled = true;
    }
    const hadCurtainSheet = !!(this.curtainSheet && SUPPORTS_ADOPTED);
    const savedCurtainSheet = hadCurtainSheet ? this.curtainSheet : null;

    const prevAdopted = this._getOwnedDocSheets();
    const hadOwned = prevAdopted.length > 0 || !!savedCurtainSheet;

    // Curtain/veil sheets ALREADY declare `transition: none !important` on all elements,
    // so detaching & restoring ONLY curtain/veil sheets needs ZERO `noTransSheet` and ZERO forced `offsetWidth` layout!
    let hasNonCurtain = false;
    for (let i = 0; i < prevAdopted.length; i++) {
      const s = prevAdopted[i];
      if (!CURTAIN_SHEETS.has(s) && !(s && s.__dlCurtain)) {
        hasNonCurtain = true;
        break;
      }
    }

    let noTrans = null;
    if (hadOwned) {
      if (this.useAdopted && hasNonCurtain) {
        if (!this.noTransSheet) {
          this.noTransSheet = this._makeSheet(
            '*,*::before,*::after{transition:none!important;transition-duration:0s!important;transition-delay:0s!important;}',
            'notrans'
          );
        }
        noTrans = this.noTransSheet;
        this._attachDocumentSheets([noTrans]);
      } else {
        this._detachDocumentSheets(prevAdopted);
      }
    }

    this._inWithoutOwn = true;
    try {
      return fn();
    } finally {
      this._inWithoutOwn = false;
      if (hadOwned) {
        let restore = savedCurtainSheet && !prevAdopted.includes(savedCurtainSheet)
          ? [...prevAdopted, savedCurtainSheet]
          : prevAdopted;
        if (this.overlaySheet && !restore.includes(this.overlaySheet)) {
          restore = [restore[0], this.overlaySheet, ...restore.slice(1)];
        }
        if (noTrans && this.useAdopted) {
          this._attachDocumentSheets([...restore, noTrans]);
          try {
            if (this.doc.documentElement) void this.doc.documentElement.offsetWidth;
          } catch {}
          this._attachDocumentSheets(restore);
        } else {
          this._attachDocumentSheets(restore);
        }
      }
      for (let i = 0; i < curtainEls.length; i++) {
        curtainEls[i].disabled = false;
        if (curtainEls[i].sheet) curtainEls[i].sheet.disabled = false;
      }
    }
  }

  _probeEarlyDarkHint() {
    return this._withoutOwnSheets(() => hasEarlyDarkHint(this.doc, this.win));
  }

  _probeNativeDark() {
    return this._withoutOwnSheets(() => (
      this.inlineEngine
        ? this.inlineEngine.withOriginalRoot(this.doc, () => isPageNativelyDark(this.doc, this.win))
        : isPageNativelyDark(this.doc, this.win)
    ));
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

    if (resolved.theme.autoDetectDark && resolved.reason !== 'site-forced') {
      const darkCheck = this._probeNativeDark();
      this.nativeDarkChecked = true;
      if (darkCheck.isDark) {
        this._writeHostHint('d');
        this.disable('paused-native-dark', darkCheck.reason, true);
        return;
      }
      this._writeHostHint('l');
      if (this.status === 'paused-native-dark') {
        this.applyConfig(this.config, true);
        return;
      }
    }

    if (this.active && this.mode === 'dynamic') {
      const t0 = performance.now();
      this._syncAllDocumentSheets();
      this._prefetchPendingLinks();
      this._flushVarSheet();
      this._commitAdoptedOrder();
      if (this.doc.body) {
        this.inlineEngine.scanRoot(this.doc);
        this._scanShadowRoots(this.doc.body);
        this._scanIframes(this.doc.body);
        this._flushVarSheet();
      }
      this.metrics.lastUpdateMs = Math.round((performance.now() - t0) * 100) / 100;
      this._recomputeDeltaMetrics();
      this._emitState();
    }
    if (!this._hasPendingHeadStylesheets()) {
      this.removeEarlyCurtain();
    }
    if (this.active && this.mode === 'dynamic') {
      this._scheduleUiIconScan(this.doc.body);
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
      // Check native dark mode FIRST (getComputedStyle already sees loaded cross-origin <link> sheets!)
      if (resolved.theme.autoDetectDark && resolved.reason !== 'site-forced' && this.doc.body) {
        const darkCheck = this._probeNativeDark();
        if (darkCheck.isDark) {
          this._writeHostHint('d');
          this.disable('paused-native-dark', darkCheck.reason, true);
          return;
        }
        this._writeHostHint('l');
      }
      this._syncAllDocumentSheets();
      this._flushVarSheet();
      this._commitAdoptedOrder();
      if (this.doc.body) {
        this.inlineEngine.scanRoot(this.doc);
        this._scanShadowRoots(this.doc.body);
        this._scanIframes(this.doc.body);
      }
      this._recomputeDeltaMetrics();
      this._emitState();
      this._refreshCachedRemoteVars();
    } else if (this.status === 'paused-native-dark' && resolved.active && this.doc.body) {
      const darkCheck = this._probeNativeDark();
      if (darkCheck.isDark) {
        this._writeHostHint('d');
      } else {
        this._writeHostHint('l');
        this.applyConfig(this.config, true);
      }
    }
    this.removeEarlyCurtain();
    if (this.active && this.mode === 'dynamic') {
      this._scheduleUiIconScan(this.doc.body);
    }
  }

  _readStorageDeltaStore(storage) {
    if (!storage) return null;
    try {
      const raw = storage.getItem(SESSION_XCSS_KEY);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' ? parsed : null;
    } catch {
      return null;
    }
  }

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
      try {
        storage.setItem(SESSION_XCSS_KEY, JSON.stringify(store));
      } catch {
        // QuotaExceededError fallback: keep only the newest entry
        try { storage.setItem(SESSION_XCSS_KEY, JSON.stringify({ [key]: rec })); } catch {}
      }
    } catch {}
  }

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
    } catch {}
    return null;
  }

  _refreshCachedRemoteVars() {
    if (!this._lastVarCss || !this.themeHash) return;
    for (let i = 0; i < this.orderedEntries.length; i++) {
      const e = this.orderedEntries[i];
      if (e.crossOrigin && e.hasVars && e.href && !e.cached) {
        this._writeSessionRemoteDelta(e.href, this.themeHash, e.css || '', this._lastVarCss, true);
      }
    }
  }

  _writeSessionRemoteDelta(url, themeHash, css, varCss, hasVars) {
    const totalItem = (css ? css.length : 0) + (varCss ? varCss.length : 0);
    if (totalItem > SESSION_XCSS_MAX_ITEM) return;
    const key = themeHash + '|' + url;
    const rec = { css: css || '', v: varCss || '', hv: !!hasVars, t: Date.now() };
    this._writeStorageDeltaStore(this.win.sessionStorage, key, rec, SESSION_XCSS_MAX_TOTAL, SESSION_XCSS_MAX_ENTRIES);
  }

  _engageRemoteVeil() {
    if (!this.transformer) return;
    if (!this.remoteVeilSheet) {
      const css = buildVeilCss(this.transformer.bgCss, this.transformer.textCss, this.transformer.borderCss);
      this.remoteVeilSheet = this._makeSheet(css, 'veil');
    }
    clearTimeout(this.remoteVeilTimer);
    this.remoteVeilTimer = setTimeout(() => this._releaseRemoteVeil(), VEIL_TIMEOUT_MS);
  }

  _hasActiveVeil() {
    return !!(this.remoteVeilSheet || ((this.curtainSheet || this.curtainEl) && !this.curtainRemoved));
  }

  _scheduleUiIconScan(root) {
    if (!this.active || this.mode !== 'dynamic' || !this.inlineEngine) return;
    if (typeof this.inlineEngine.scheduleUiIconScan !== 'function') return;
    const target = root || this.doc.body;
    if (!target) return;
    if (this._hasActiveVeil()) {
      this.pendingUiIconScan = true;
      return;
    }
    this.pendingUiIconScan = false;
    this.inlineEngine.scheduleUiIconScan(target);
  }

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
  }

  _ensureOverlaySheet() {
    if (this.overlaySheet || !this.transformer || !this.active || this.mode !== 'dynamic') return;
    this.overlaySheet = this._makeSheet(buildOverlayCss(this.transformer, !!this.transformer.theme.smartIcons), 'overlay');
    if (!this._inWithoutOwn) this._commitAdoptedOrder();
  }

  _getOwnedDocSheets() {
    const list = [];
    if (this.filterSheet) return [this.filterSheet];
    if (this.baseSheet) list.push(this.baseSheet);
    if (this.overlaySheet) list.push(this.overlaySheet);
    for (let i = 0; i < this.orderedEntries.length; i++) {
      const e = this.orderedEntries[i];
      if (e.deltaSheet && (e.css || e.cssBytes > 0)) list.push(e.deltaSheet);
      if (e.appendSheet && e.appendBytes > 0) list.push(e.appendSheet);
      if (e.importSheets) {
        for (let j = 0; j < e.importSheets.length; j++) {
          if (e.importSheets[j].css) list.push(e.importSheets[j].sheet);
        }
      }
    }
    if (this.varSheet && this._lastVarCss) list.push(this.varSheet);
    // Keep temporary anti-flash veils/curtain at the END of owned sheets so they override
    // even `!important` rules in uncompiled cross-origin CSS and are never evicted on sync!
    if (this.remoteVeilSheet) list.push(this.remoteVeilSheet);
    if (this.curtainSheet && !this.curtainRemoved) list.push(this.curtainSheet);
    return list;
  }

  _attachDocumentSheets(owned) {
    if (this.useAdopted) {
      const cur = readAdoptedCopy(this.doc);
      const nonOwned = [];
      for (let i = 0; i < cur.length; i++) {
        if (!isOwnedSheet(cur[i])) nonOwned.push(cur[i]);
      }
      const next = nonOwned.concat(owned);
      // Skip assignment if identical sequence (avoids unnecessary Blink/Gecko style recalc!)
      if (next.length === cur.length) {
        let same = true;
        for (let i = 0; i < next.length; i++) {
          if (!sameSheet(next[i], cur[i])) { same = false; break; }
        }
        if (same) return;
      }
      if (this._setAdopted(this.doc, next)) return;
      // Target document rejected adoptedStyleSheets -> degrade cleanly to <style> fallback!
      this.useAdopted = false;
    }

    // Fallback `<style>` elements
    const host = this.doc.head || this.doc.documentElement;
    if (!host) return;
    for (let i = 0; i < owned.length; i++) {
      const item = owned[i];
      if (!item) continue;
      if (item.nodeType === 1) {
        if (item.parentNode !== host) host.appendChild(item);
      } else if (typeof item.replaceSync === 'function') {
        // Convert any CSSStyleSheet created before fallback into a managed <style> node
        let cssText = '';
        try {
          const rs = item.cssRules;
          for (let r = 0; r < rs.length; r++) cssText += rs[r].cssText + '\n';
        } catch {}
        if (cssText && !item.__dlFallbackEl) {
          const el = makeStyleSheet(this.doc, cssText, item.__dlTag || 'delta', false, this.win);
          item.__dlFallbackEl = el;
        }
        if (item.__dlFallbackEl && item.__dlFallbackEl.parentNode !== host) {
          host.appendChild(item.__dlFallbackEl);
        }
      }
    }
  }

  _detachDocumentSheets(owned) {
    if (this.useAdopted) {
      const cur = readAdoptedCopy(this.doc);
      const filtered = [];
      for (let i = 0; i < cur.length; i++) {
        if (!isOwnedSheet(cur[i])) filtered.push(cur[i]);
      }
      if (filtered.length !== cur.length) {
        this._setAdopted(this.doc, filtered);
      }
    }
    for (let i = 0; i < owned.length; i++) {
      const item = owned[i];
      if (!item) continue;
      if (item.parentNode) {
        try { item.parentNode.removeChild(item); } catch {}
      }
      if (item.__dlFallbackEl && item.__dlFallbackEl.parentNode) {
        try { item.__dlFallbackEl.parentNode.removeChild(item.__dlFallbackEl); } catch {}
      }
    }
  }

  _commitAdoptedOrder() {
    if (!this.active || this.mode !== 'dynamic') return;
    this._attachDocumentSheets(this._getOwnedDocSheets());
  }

  _collectSourceSheets() {
    const sources = [];
    const docSheets = this.doc.styleSheets;
    for (let i = 0; i < docSheets.length; i++) {
      const s = docSheets[i];
      if (s.disabled) continue;
      const owner = s.ownerNode;
      if (owner && (owner.id === CURTAIN_ID || isOwnedSheet(owner) || (owner.hasAttribute && owner.hasAttribute('data-darklite')))) {
        continue;
      }
      sources.push(s);
    }
    if (SUPPORTS_ADOPTED) {
      const adopted = readAdoptedCopy(this.doc);
      for (let i = 0; i < adopted.length; i++) {
        const s = adopted[i];
        if (!isOwnedSheet(s) && !s.disabled) sources.push(s);
      }
    }
    return sources;
  }

  _syncAllDocumentSheets() {
    const sources = this._collectSourceSheets();
    const seen = new Set(sources);
    let anyChanged = false;

    // Prune removed stylesheets cleanly
    for (const [src, entry] of this.sheetEntries) {
      if (!seen.has(src)) {
        this.varGraph.clearSheet(entry.id);
        this.sheetEntries.delete(src);
        anyChanged = true;
      }
    }

    const nextOrdered = [];
    const docSeen = { bg: false, bgImg: false, shadow: false, textShadow: false, border: false, fill: false, stroke: false };
    const opts = { smartIcons: this.transformer.theme.smartIcons, seen: docSeen };

    for (let i = 0; i < sources.length; i++) {
      const src = sources[i];
      let entry = this.sheetEntries.get(src);

      if (!entry) {
        anyChanged = true;
        entry = {
          id: this.nextSheetId++,
          src,
          href: src.href || '',
          ruleCount: -1,
          textHash: '',
          css: '',
          deltaSheet: null,
          appendSheet: null,
          appendBytes: 0,
          importSheets: [],
          crossOrigin: false,
          cached: false,
          stats: { totalRules: 0, rewrittenRules: 0, skippedRules: 0 },
        };
        this.sheetEntries.set(src, entry);
      }

      // Read inline <style> textContent ONCE per sync and pass directly to _compileEntry
      const owner = src.ownerNode;
      let rawStyleText = null;
      if (owner && owner.tagName === 'STYLE') {
        rawStyleText = owner.textContent || '';
        const th = hashString(rawStyleText);
        if (entry.textHash && entry.textHash === th && !this.dirtyCssomSheets.has(src)) {
          try {
            if (src.cssRules.length === entry.ruleCount) {
              if (entry.css || entry.cssBytes > 0) {
                docSeen.bg = true;
                docSeen.bgImg = true;
                docSeen.shadow = true;
                docSeen.textShadow = true;
                docSeen.border = true;
                docSeen.fill = true;
                docSeen.stroke = true;
              }
              nextOrdered.push(entry);
              continue;
            }
          } catch {}
        }
        entry.textHash = th;
      }

      if (this._compileEntry(entry, opts, this.dirtyCssomSheets.has(src), rawStyleText)) {
        anyChanged = true;
      }
      this.dirtyCssomSheets.delete(src);
      nextOrdered.push(entry);
    }

    this.orderedEntries = nextOrdered;
    if (anyChanged && this.inlineEngine && typeof this.inlineEngine.bumpSheetGen === 'function') {
      this.inlineEngine.bumpSheetGen();
    }
    return anyChanged;
  }

  _compileEntry(entry, opts, forceFull = false, preReadStyleText = null) {
    const src = entry.src;
    try {
      const rules = src.cssRules; // throws SecurityError on cross-origin
      const newLen = rules.length;

      // Incremental append fast path (e.g. Emotion / styled-components / MUI insertRule at end!)
      if (!forceFull && entry.ruleCount > 0 && newLen > entry.ruleCount && entry.deltaSheet && !entry.crossOrigin) {
        const delta = compileCssomSheet(src, entry.id, this.transformer, this.varGraph, opts, entry.ruleCount);
        entry.ruleCount = newLen;
        entry.stats.totalRules += delta.stats.totalRules;
        entry.stats.rewrittenRules += delta.stats.rewrittenRules;
        entry.stats.skippedRules += delta.stats.skippedRules;
        if (delta.css) {
          if (this.useAdopted) {
            if (!entry.appendSheet) entry.appendSheet = this._makeSheet('', 'a' + entry.id);
            const rlist = delta.rules || [];
            const curBytes = entry.cssBytes || entry.css.length;
            if (rlist.length > 0 && curBytes > 16384 && typeof entry.appendSheet.insertRule === 'function') {
              for (let r = 0; r < rlist.length; r++) {
                try { entry.appendSheet.insertRule(rlist[r], entry.appendSheet.cssRules.length); } catch {}
              }
              entry.appendBytes += delta.css.length;
            } else {
              entry.css = entry.css ? entry.css + '\n' + delta.css : delta.css;
              entry.cssBytes = entry.css.length;
              updateStyleSheet(entry.deltaSheet, entry.css);
            }
          } else {
            entry.css = entry.css ? entry.css + '\n' + delta.css : delta.css;
            entry.cssBytes = entry.css.length;
            updateStyleSheet(entry.deltaSheet, entry.css);
          }
        }
        return true;
      }

      if (!forceFull && entry.ruleCount === newLen && entry.ruleCount >= 0 && !entry.crossOrigin) {
        if ((entry.css || entry.cssBytes > 0) && opts && opts.seen) {
          opts.seen.bg = true;
          opts.seen.bgImg = true;
          opts.seen.shadow = true;
        }
        return false;
      }

      if (entry.ruleCount >= 0) this.varGraph.clearSheet(entry.id);
      if (entry.appendSheet) {
        updateStyleSheet(entry.appendSheet, '');
        entry.appendBytes = 0;
      }

      // High-speed pure-JS streaming path for large inline <style> sheets (>= 2 KB)
      const owner = src.ownerNode;
      let res;
      if (owner && owner.tagName === 'STYLE' && !forceFull) {
        const sheetMedia = src.media ? src.media.mediaText : '';
        if (!sheetMedia || sheetMedia === 'all' || sheetMedia === 'screen') {
          const rawText = preReadStyleText !== null ? preReadStyleText : (owner.textContent || '');
          if (rawText.length >= 2048) {
            const key = entry.textHash || hashString(rawText);
            const cachedScan = this.scannedCache.get(key) || null;
            res = compileCssText(rawText, entry.id, this.transformer, this.varGraph, opts, this.win.location.href, cachedScan);
            if (!cachedScan && res.scanned) {
              if (this.scannedCache.size >= 24) this.scannedCache.delete(this.scannedCache.keys().next().value);
              this.scannedCache.set(key, res.scanned);
            }
          }
        }
      }
      if (!res) {
        res = compileCssomSheet(src, entry.id, this.transformer, this.varGraph, opts, 0);
      }

      entry.ruleCount = newLen;
      entry.crossOrigin = false;
      entry.stats = res.stats;
      entry.cssBytes = res.css.length;
      // Avoid retaining huge delta CSS strings in JS heap when Constructable Stylesheets + appendSheet handle incremental inserts
      entry.css = (this.useAdopted && res.css.length > 16384) ? '' : res.css;
      if (!entry.deltaSheet && this._reusableSheets && this._reusableSheets.has(src)) {
        entry.deltaSheet = this._reusableSheets.get(src);
      }
      if (res.css) {
        if (!entry.deltaSheet) entry.deltaSheet = this._makeSheet(res.css, 's' + entry.id);
        else updateStyleSheet(entry.deltaSheet, res.css);
      } else if (entry.deltaSheet) {
        updateStyleSheet(entry.deltaSheet, '');
      }

      // Queue any cross-origin @import rules found inside a same-origin sheet
      if (res.crossOriginImports.length > 0) {
        this._queueCrossOriginImports(entry, res.crossOriginImports);
      }
      return true;
    } catch (err) {
      if (err && err.name === 'SecurityError' && src.href) {
        entry.crossOrigin = true;
        // Skip pure webfont CDN stylesheets (only @font-face, zero UI colors -> saves IPC + avoids veil!)
        if (FONT_ONLY_CSS_RE.test(src.href)) {
          entry.remoteRequested = true;
          return false;
        }
        if (!entry.remoteRequested) {
          entry.remoteRequested = true;
          // Fast path 1: 0-ms synchronous compile if prefetched raw CSS is already in memory!
          const prefetchedRaw = this.remoteRawCache.get(src.href);
          if (typeof prefetchedRaw === 'string' && prefetchedRaw.length > 0) {
            this._compileRemoteRawIntoEntry(entry, src.href, prefetchedRaw, this.themeHash);
            return true;
          }
          // Fast path 2: 0-ms synchronous sessionStorage delta hit on reloads!
          const cachedRec = this._readSessionRemoteDelta(src.href, this.themeHash);
          if (cachedRec) {
            // Re-register shadow-var usages from cached delta CSS so variable-defining sheets
            // (`tokens.css`) emit all demanded `--_dl-*` vars instead of wiping `varSheet` on F5 reload!
            if (cachedRec.css) this._registerCachedShadowUses(cachedRec.css);
            if (cachedRec.v) entry.cachedVarFallback = cachedRec.v;
            const instantCss = cachedRec.v ? (cachedRec.css ? cachedRec.css + '\n' + cachedRec.v : cachedRec.v) : cachedRec.css;
            entry.css = instantCss;
            entry.cached = true;
            if (instantCss) {
              if (!entry.deltaSheet) entry.deltaSheet = this._makeSheet(instantCss, 'r' + entry.id);
              else updateStyleSheet(entry.deltaSheet, instantCss);
            }
            if (!cachedRec.hv && !cachedRec.stale) return true; // Fresh standalone sheet: 100% done synchronously!
            // If sheet defines CSS vars or cache is stale, refresh silently in background without engaging veil
            this._fetchAndCompileRemote(entry, src.href, false);
            return true;
          }
          this._fetchAndCompileRemote(entry, src.href, true);
          return false;
        }
      }
    }
    return false;
  }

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
        const opts = { smartIcons: this.transformer.theme.smartIcons };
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
  }

  _registerCachedShadowUses(css) {
    if (!css || !css.includes('--_dl-')) return;
    CACHED_SHADOW_USE_RE.lastIndex = 0;
    let m;
    while ((m = CACHED_SHADOW_USE_RE.exec(css)) !== null) {
      const role = SHADOW_PREFIX_TO_ROLE[m[1]];
      if (role) this.varGraph.addUse('--' + m[2], role);
    }
  }

  _compileRemoteRawIntoEntry(entry, url, raw, expectedHash) {
    const hasPriorDelta = this.orderedEntries.some(e => e !== entry && !!(e.css || e.cssBytes > 0));
    const opts = {
      smartIcons: this.transformer.theme.smartIcons,
      seen: { bg: hasPriorDelta, bgImg: hasPriorDelta, shadow: hasPriorDelta },
    };
    const rKey = 'r:' + hashString(raw);
    const cachedScan = this.scannedCache.get(rKey) || null;
    const prevVarSeq = this.varGraph._seq;
    const res = compileCssText(raw, entry.id, this.transformer, this.varGraph, opts, url, cachedScan);
    if (!cachedScan && res.scanned && raw.length >= 2048) {
      if (this.scannedCache.size >= 24) this.scannedCache.delete(this.scannedCache.keys().next().value);
      this.scannedCache.set(rKey, res.scanned);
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
    // Cache compiled delta CSS in background worker when sheet declares no cross-sheet vars
    if (this.cacheCompiledCss && !hasVars) {
      try { this.cacheCompiledCss(url, expectedHash, css); } catch {}
    }
    if (res.crossOriginImports.length > 0) {
      this._queueCrossOriginImports(entry, res.crossOriginImports, 1);
    }
    const persistVarCss = hasVars ? (this._lastVarCss || entry.cachedVarFallback || '') : '';
    this._writeSessionRemoteDelta(url, expectedHash, css, persistVarCss, hasVars);
  }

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
          const resp = await this.fetchCss(url, expectedHash);
          if (resp) {
            if (resp.compiledCss !== undefined && resp.hasVars === false) {
              precompiled = resp.compiledCss;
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
      }

      this._flushVarSheet();
      this._commitAdoptedOrder();
      if (this.inlineEngine && typeof this.inlineEngine.bumpSheetGen === 'function') {
        this.inlineEngine.bumpSheetGen();
      }
      this._scheduleUiIconScan(this.doc.body);
      this.metrics.lastUpdateMs = Math.round((performance.now() - t0) * 100) / 100;
      this._recomputeDeltaMetrics();
      this._emitState();
    } finally {
      if (trackVeil) {
        this.pendingRemoteCount = Math.max(0, this.pendingRemoteCount - 1);
        if (this.pendingRemoteCount === 0) this._releaseRemoteVeil();
      }
    }
  }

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
  }

  _flushVarSheet(skipCommit = false) {
    if (!this.varSheet || !this.transformer) return;
    if (!this.varGraph.dirty && this._lastVarCss !== undefined) return;
    const css = this.varGraph.emitCss(this.transformer, { smartIcons: this.transformer.theme.smartIcons });
    this.metrics.varsMapped = this.varGraph.varCount;
    if (css === this._lastVarCss) return;
    this._lastVarCss = css;
    updateStyleSheet(this.varSheet, css);
    if (!skipCommit) this._commitAdoptedOrder();
  }

  _buildShadowBaseCss() {
    return (
      `:host{color-scheme:dark;}` +
      `:where(a:any-link){color:${this.transformer.linkCss};}` +
      `:where(input,textarea,select,button){background-color:${this.transformer.surfaceCss};color:${this.transformer.textCss};border-color:${this.transformer.borderCss};}`
    );
  }

  _getShadowBaseSheet() {
    if (!this.shadowBaseSheet && this.useAdopted && this.transformer) {
      this.shadowBaseSheet = this._makeSheet(this._buildShadowBaseCss(), 'shadow-base');
    }
    return this.shadowBaseSheet;
  }

  // --- Shadow DOM discovery & deduplicated delta sheet sharing ---

  _scanShadowSubtree(rootEl) {
    let el = rootEl.firstElementChild;
    while (el) {
      if (el.shadowRoot) this._processShadowRoot(el.shadowRoot);
      if (el.firstElementChild) this._scanShadowSubtree(el);
      el = el.nextElementSibling;
    }
  }

  _scanShadowRoots(rootEl) {
    if (!rootEl || rootEl.nodeType !== 1) return;
    if (rootEl.shadowRoot) this._processShadowRoot(rootEl.shadowRoot);

    // Fast TreeWalker visiting only elements (no text/comment nodes)
    const walker = this.doc.createTreeWalker(rootEl, NodeFilter.SHOW_ELEMENT);
    let node;
    while ((node = walker.nextNode())) {
      if (node.shadowRoot) {
        this._processShadowRoot(node.shadowRoot);
      }
    }
  }

  _ensureSharedShadowObserver() {
    if (this.sharedShadowObserver) return this.sharedShadowObserver;
    this.sharedShadowObserver = new MutationObserver((muts) => {
      if (!this.active || this.mode !== 'dynamic') return;
      for (let i = 0; i < muts.length; i++) {
        const m = muts[i];
        if (m.type === 'childList') {
          for (let j = 0; j < m.addedNodes.length; j++) {
            const n = m.addedNodes[j];
            if (n.nodeType !== 1) continue;
            if (n.tagName === 'STYLE' || n.tagName === 'LINK') {
              const root = m.target.getRootNode ? m.target.getRootNode() : null;
              if (root && this.shadowMap.has(root)) {
                this.shadowMap.get(root).settled = false;
                this.pendingShadowRoots.push(root);
              }
            } else {
              this.pendingInlineNodes.push(n);
              if (n.shadowRoot) this.pendingShadowRoots.push(n.shadowRoot);
            }
          }
        } else if (m.type === 'attributes' && m.target.nodeType === 1) {
          if (m.attributeName === 'style' && this.inlineEngine.isSelfStyleMutation(m.target)) continue;
          this.pendingInlineNodes.push(m.target);
        }
      }
      this._scheduleUrgentSync();
    });
    return this.sharedShadowObserver;
  }

  _walkShadowElementsFast(container, forceRecompile) {
    let el = container.firstElementChild;
    while (el) {
      const tag = el.tagName;
      if (tag !== 'STYLE' && tag !== 'SCRIPT' && tag !== 'LINK') {
        if (tag === 'IMG') {
          if (this.inlineEngine.smartIcons) this.inlineEngine.checkImage(el);
          if (el.hasAttribute('style')) this.inlineEngine.processElement(el);
        } else if (tag === 'svg') {
          this.inlineEngine.processElement(el);
        } else if (el.hasAttributes()) {
          // Fast skip for class-only / id-only elements (e.g. `<div class="card">` — eliminates 6 DOM calls each!)
          const attrs = el.attributes;
          if (!(attrs.length === 1 && (attrs[0].name === 'class' || attrs[0].name === 'id'))) {
            if (
              el.hasAttribute('style') ||
              el.hasAttribute('bgcolor') ||
              el.hasAttribute('fill') ||
              el.hasAttribute('stroke') ||
              el.hasAttribute('flood-color') ||
              (tag === 'FONT' && el.hasAttribute('color'))
            ) {
              this.inlineEngine.processElement(el);
            }
          }
        }
        if (el.shadowRoot) this._processShadowRoot(el.shadowRoot, forceRecompile);
        if (el.firstElementChild) this._walkShadowElementsFast(el, forceRecompile);
      }
      el = el.nextElementSibling;
    }
  }

  _processShadowRoot(sr, forceRecompile = false) {
    if (!sr || !this.active || this.mode !== 'dynamic') return;

    let rec = this.shadowMap.get(sr);
    if (rec && !forceRecompile && rec.settled) {
      return;
    }
    if (!rec) {
      rec = { attached: [], sheetKeys: '', settled: false, countedReuse: false };
      this.shadowMap.set(sr, rec);
      this.shadowRefs.add(new WeakRef(sr));
      this.metrics.shadowRoots = this.shadowMap.size;
      this._ensureSharedShadowObserver().observe(sr, {
        childList: true, subtree: true, attributes: true, attributeFilter: ['style', 'fill', 'stroke', 'bgcolor'],
      });
    } else if (forceRecompile) {
      rec.countedReuse = false;
    }

    const opts = { smartIcons: this.transformer.theme.smartIcons };
    const toAttach = [];
    const sbSheet = this._getShadowBaseSheet();
    if (sbSheet) toAttach.push(sbSheet);

    const shadowSources = [];
    const srSheets = sr.styleSheets;
    if (srSheets && srSheets.length > 0) {
      for (let i = 0; i < srSheets.length; i++) {
        const s = srSheets[i];
        if (!s.disabled && !(s.ownerNode && s.ownerNode.__dlOwned)) shadowSources.push(s);
      }
    }
    const srAdoptedRef = SUPPORTS_ADOPTED ? sr.adoptedStyleSheets : null;
    const hasExistingAdopted = !!(srAdoptedRef && srAdoptedRef.length > 0);
    if (hasExistingAdopted) {
      for (let i = 0; i < srAdoptedRef.length; i++) {
        const s = srAdoptedRef[i];
        if (!isOwnedSheet(s) && !s.disabled) shadowSources.push(s);
      }
    }

    let sig = '';
    for (let i = 0; i < shadowSources.length; i++) {
      const s = shadowSources[i];
      let rawKey = '';
      let rawText = null;
      if (s.ownerNode && s.ownerNode.tagName === 'STYLE') {
        rawText = s.ownerNode.textContent || '';
        if (rawText === this._lastShadowRaw && this._lastShadowHash) {
          rawKey = this._lastShadowHash;
        } else {
          rawKey = hashString(rawText);
          this._lastShadowRaw = rawText;
          this._lastShadowHash = rawKey;
        }
      } else {
        try {
          const rules = s.cssRules;
          rawKey = `r:${rules.length}:${rules.length ? hashString(rules[0].cssText + rules[rules.length - 1].cssText) : '0'}`;
        } catch {
          continue;
        }
      }

      const cacheKey = this.themeHash + '\0' + rawKey;
      sig = sig ? sig + '|' + cacheKey : cacheKey;

      let deltaSheet = this.shadowDeltaCache.get(cacheKey);
      if (deltaSheet !== undefined) {
        if (deltaSheet) {
          toAttach.push(deltaSheet);
          if (!rec.countedReuse) {
            this.metrics.shadowSheetsReused++;
            rec.countedReuse = true;
          }
        }
        continue;
      }

      const localVars = new VarGraph();
      let compiled = '';
      try {
        if (rawText !== null) {
          compiled = compileCssText(rawText, 1, this.transformer, localVars, opts).css;
        } else {
          compiled = compileCssomSheet(s, 1, this.transformer, localVars, opts).css;
        }
      } catch {}

      for (const [vn, mask] of localVars.roles) {
        this.varGraph.addUse(vn, mask);
      }
      const localVarCss = localVars.emitCss(this.transformer, opts);
      const fullCss = localVarCss ? `${compiled}\n${localVarCss}` : compiled;

      if (this.shadowDeltaCache.size >= SHADOW_CACHE_MAX) {
        this.shadowDeltaCache.delete(this.shadowDeltaCache.keys().next().value);
      }

      if (fullCss && this.useAdopted) {
        deltaSheet = this._makeSheet(fullCss, 'sh');
        this.shadowDeltaCache.set(cacheKey, deltaSheet);
        toAttach.push(deltaSheet);
      } else {
        this.shadowDeltaCache.set(cacheKey, null);
      }
    }

    if (forceRecompile || sig !== rec.sheetKeys) {
      rec.sheetKeys = sig;
      rec.attached = toAttach;
      if (SUPPORTS_ADOPTED && 'adoptedStyleSheets' in sr) {
        const nextAdopted = hasExistingAdopted ? filterNonOwnedAdopted(sr).concat(toAttach) : toAttach;
        this._setAdopted(sr, nextAdopted);
      }
    }
    rec.settled = true;

    this._walkShadowElementsFast(sr, forceRecompile);
  }

  // --- Same-origin `srcdoc` / `about:blank` iframe management ---

  _scanIframes(rootEl) {
    if (!rootEl || !this.active || this.mode !== 'dynamic') return;
    if (rootEl.tagName === 'IFRAME') {
      this._checkIframe(rootEl);
      return;
    }
    if (typeof rootEl.querySelectorAll !== 'function') return;
    const frames = rootEl.querySelectorAll('iframe');
    for (let i = 0; i < frames.length; i++) {
      this._checkIframe(frames[i]);
    }
  }

  _checkIframe(iframe) {
    if (!iframe || !this.active || this.mode !== 'dynamic' || this.childEngines.has(iframe)) return;
    if (!this.watchedIframes.has(iframe)) {
      this.watchedIframes.add(iframe);
      iframe.addEventListener('load', () => {
        if (this.active && this.mode === 'dynamic') this._tryAttachIframe(iframe);
      });
    }
    this._tryAttachIframe(iframe);
  }

  _tryAttachIframe(iframe) {
    if (!iframe || !iframe.isConnected || this.childEngines.has(iframe)) return;
    try {
      const iwin = iframe.contentWindow;
      const idoc = iframe.contentDocument;
      if (!iwin || !idoc || iwin === this.win || iwin.__darkliteStarted) return;
      const hasSrcdoc = iframe.hasAttribute('srcdoc');
      const href = (iwin.location && iwin.location.href) || '';
      const isBlankLike = !href || href === 'about:blank' || href.startsWith('about:srcdoc');
      // Regular http(s) same-origin iframes run their own content script instance
      if (!hasSrcdoc && !isBlankLike) return;
      if (!idoc.documentElement) return;
      const hasContent = hasSrcdoc ||
        (idoc.body && (idoc.body.childElementCount > 0 || (idoc.body.textContent && idoc.body.textContent.trim().length > 0))) ||
        (idoc.styleSheets && idoc.styleSheets.length > 0);
      if (!hasContent) return;
      iwin.__darkliteStarted = true;
      const child = new DarkLiteEngine({
        doc: idoc,
        win: iwin,
        fetchCss: this.fetchCss,
        cacheCompiledCss: this.cacheCompiledCss,
      });
      this.childEngines.set(iframe, child);
      child.applyEarlyCurtain(this.config);
      child.start(this.config);
    } catch {
      // Cross-origin iframe -> ignore silently
    }
  }

  // --- MutationObserver & MAIN-world hook event handling ---

  _ensureDomObserver() {
    if (this.domObserver) return;
    // Observe `this.doc` when `documentElement` doesn't exist yet (e.g. Firefox `@run-at document-start` `@inject-into content`)
    const target = this.doc.documentElement || this.doc;
    if (!target) return;

    this.domObserver = new MutationObserver((muts) => {
      let recheckTheme = false;
      let uiScanTargets = null;
      const isProbing = this.status === 'probing';

      for (let i = 0; i < muts.length; i++) {
        const m = muts[i];
        if (m.type === 'attributes') {
          const el = m.target;
          if (el === this.doc.documentElement || el === this.doc.body) {
            if (m.attributeName === 'class') {
              if (classChangedThemeToken(m.oldValue, el.getAttribute('class') || '')) {
                recheckTheme = true;
              }
            } else if (THEME_WATCH_ATTRS.has(m.attributeName)) {
              recheckTheme = true;
            } else if (m.attributeName === 'style' && !(this.inlineEngine && this.inlineEngine.isSelfStyleMutation(el))) {
              const curStyle = el.getAttribute('style') || '';
              if (THEME_STYLE_HINT_RE.test(curStyle) || THEME_STYLE_HINT_RE.test(m.oldValue || '')) {
                recheckTheme = true;
              }
            }
          }
          if (isProbing) {
            if (el.tagName === 'LINK' && (m.attributeName === 'href' || m.attributeName === 'disabled' || m.attributeName === 'rel' || m.attributeName === 'media')) {
              if (/\bstylesheet\b/i.test(el.getAttribute('rel') || '')) {
                this._watchStylesheetLink(el);
                recheckTheme = true;
              }
            }
            continue;
          }
          if (!this.active || this.mode !== 'dynamic') continue;
          if (m.attributeName === 'style' && this.inlineEngine.isSelfStyleMutation(el)) continue;
          if (m.attributeName === 'style' || m.attributeName === 'bgcolor' || m.attributeName === 'color' || m.attributeName === 'fill' || m.attributeName === 'stroke') {
            this.pendingInlineNodes.push(el);
          } else if (el.tagName === 'LINK' && (m.attributeName === 'href' || m.attributeName === 'disabled' || m.attributeName === 'rel' || m.attributeName === 'media')) {
            if (/\bstylesheet\b/i.test(el.getAttribute('rel') || '') && !el.disabled) {
              this._watchStylesheetLink(el);
              const href = el.href || el.getAttribute('href') || '';
              if (href && !el.sheet) this._prefetchRemoteUrl(href, el);
            }
            this.pendingSheetSync = true;
          } else if (
            el !== this.doc.documentElement &&
            el !== this.doc.body &&
            (m.attributeName === 'class' || SELECTION_WATCH_ATTRS.has(m.attributeName))
          ) {
            // Only schedule UI control/icon scan when a selection attribute changed OR the mutated
            // element is actually an interactive control / UI chrome (avoid rescanning on carousel/timer ticks!)
            const isSelAttr = SELECTION_WATCH_ATTRS.has(m.attributeName);
            let scope = null;
            if (isSelAttr) {
              scope = el.parentElement || el;
            } else if (el.matches && el.matches('button,a,[role="button"],[role="tab"],[role="radio"],[role="option"],[role="menuitem"],[role="switch"],label,summary,header,nav,[data-dl-inv-ctrl="1"]')) {
              scope = el.parentElement || el;
            } else if (el.closest) {
              const anc = el.closest('button,a,[role="button"],[role="tab"],[role="radio"],[role="option"],[role="menuitem"],[role="switch"],label,summary,[data-dl-inv-ctrl="1"]');
              if (anc) scope = anc;
            }
            if (scope) {
              if (!uiScanTargets) uiScanTargets = new Set();
              if (uiScanTargets.size < 8) uiScanTargets.add(scope);
            }
          }
          continue;
        }

        if (isProbing && m.type === 'childList') {
          for (let j = 0; j < m.addedNodes.length; j++) {
            const n = m.addedNodes[j];
            if (n.nodeType !== 1) continue;
            const tag = n.tagName;
            if (tag === 'META' && /^color-scheme$/i.test(n.getAttribute('name') || '')) {
              recheckTheme = true;
            } else if (tag === 'LINK' && /\bstylesheet\b/i.test(n.getAttribute('rel') || '')) {
              this._watchStylesheetLink(n);
              if (n.sheet) recheckTheme = true;
            } else if (tag === 'STYLE' || tag === 'BODY') {
              recheckTheme = true;
            } else if (this.doc.body && m.target === this.doc.body) {
              recheckTheme = true;
            }
            if (n.childElementCount > 0 && typeof n.querySelectorAll === 'function') {
              const nestedLinks = n.querySelectorAll('link[rel~="stylesheet" i]');
              for (let k = 0; k < nestedLinks.length; k++) {
                this._watchStylesheetLink(nestedLinks[k]);
              }
            }
          }
          continue;
        }

        if (!this.active || this.mode !== 'dynamic') continue;

        if (m.type === 'characterData') {
          const parent = m.target.parentNode;
          if (parent && parent.tagName === 'STYLE' && parent.id !== CURTAIN_ID && !parent.__dlOwned) {
            if (parent.sheet) this.dirtyCssomSheets.add(parent.sheet);
            this.pendingSheetSync = true;
          }
          continue;
        }

        if (m.type === 'childList') {
          const parent = m.target;
          if (parent && parent.tagName === 'STYLE' && parent.id !== CURTAIN_ID && !parent.__dlOwned) {
            if (parent.sheet) this.dirtyCssomSheets.add(parent.sheet);
            this.pendingSheetSync = true;
            continue;
          }
          for (let j = 0; j < m.addedNodes.length; j++) {
            const n = m.addedNodes[j];
            if (n.nodeType !== 1) continue;
            if (n.id === CURTAIN_ID || n.__dlOwned) continue;
            const tag = n.tagName;
            if (tag === 'META' && /^color-scheme$/i.test(n.getAttribute('name') || '')) {
              recheckTheme = true;
            } else if (tag === 'STYLE') {
              this.pendingSheetSync = true;
            } else if (tag === 'LINK') {
              const rel = (n.getAttribute('rel') || '').toLowerCase();
              if (rel.includes('stylesheet')) {
                this.pendingSheetSync = true;
                this._watchStylesheetLink(n);
                const href = n.href || n.getAttribute('href') || '';
                if (href && !n.sheet) this._prefetchRemoteUrl(href, n);
              }
            } else if (tag === 'IFRAME') {
              this._checkIframe(n);
            } else {
              if (tag === 'IMG' && this.inlineEngine) {
                this.inlineEngine.checkImage(n);
              }
              this.pendingInlineNodes.push(n);
              if (n.shadowRoot) this.pendingShadowRoots.push(n.shadowRoot);
              // Check if subtree contains <style>/<link>/<iframe> (common in SSR streaming / Next.js / Turbo)
              if (n.childElementCount > 0) {
                const subLinks = n.querySelectorAll('link[rel~="stylesheet" i]');
                if (subLinks.length > 0) {
                  this.pendingSheetSync = true;
                  for (let k = 0; k < subLinks.length; k++) {
                    this._watchStylesheetLink(subLinks[k]);
                    const href = subLinks[k].href || subLinks[k].getAttribute('href') || '';
                    if (href && !subLinks[k].sheet) this._prefetchRemoteUrl(href, subLinks[k]);
                  }
                } else if (n.querySelector('style')) {
                  this.pendingSheetSync = true;
                }
                if (n.querySelector('iframe')) {
                  this._scanIframes(n);
                }
              }
            }
          }
          for (let j = 0; j < m.removedNodes.length; j++) {
            const n = m.removedNodes[j];
            if (n.nodeType === 1 && !n.__dlOwned && n.id !== CURTAIN_ID && (n.tagName === 'STYLE' || n.tagName === 'LINK')) {
              this.pendingSheetSync = true;
            }
          }
        }
      }

      if (isProbing && recheckTheme) {
        // Synchronous immediate check inside MutationObserver microtask (0 ms — BEFORE first paint!)
        this._tryResolveProbe(false);
        return;
      }

      if (recheckTheme && this.config.autoDetectDark && this.reason !== 'site-forced') {
        this._queueThemeRecheck(true);
      }

      if (this.pendingSheetSync || this.pendingInlineNodes.length > 0 || this.pendingShadowRoots.length > 0) {
        // Flush in a coalesced microtask BEFORE browser paints this frame (eliminates 1-frame white flash!)
        this._scheduleUrgentSync();
      }

      if (uiScanTargets && this.active && this.mode === 'dynamic') {
        for (const sc of uiScanTargets) {
          this._scheduleUiIconScan(sc);
        }
      }
    });

    this.domObserver.observe(target, {
      childList: true,
      subtree: true,
      characterData: true,
      attributes: true,
      attributeOldValue: true,
      attributeFilter: [
        'style', 'bgcolor', 'color', 'fill', 'stroke',
        'href', 'disabled', 'rel', 'media',
        'class', 'dark', 'theme',
        'data-theme', 'data-color-mode', 'data-bs-theme', 'data-mode',
        'data-color-scheme', 'data-scheme', 'data-appearance', 'data-ui-theme',
        'data-mantine-color-scheme', 'data-mui-color-scheme', 'data-joy-color-scheme',
        'data-chakra-theme', 'data-ag-theme-mode',
        'aria-selected', 'aria-current', 'aria-pressed', 'aria-checked',
        'data-state', 'data-active', 'data-selected',
      ],
    });
  }

  notifyShadowRoot(sr) {
    if (!sr || !this.active || this.mode !== 'dynamic') return;
    this.pendingShadowRoots.push(sr);
    this._scheduleUrgentSync();
  }

  notifyCssom(force = false) {
    if (!this.active || this.mode !== 'dynamic') return;
    if (force) {
      for (const src of this.sheetEntries.keys()) this.dirtyCssomSheets.add(src);
    }
    this.pendingSheetSync = true;
    this._scheduleUrgentSync();
  }

  notifyAdopted() {
    if (!this.active || this.mode !== 'dynamic') return;
    this.pendingSheetSync = true;
    this._scheduleUrgentSync();
  }

  _handleHookEvent(e) {
    if (!this.active || this.mode !== 'dynamic') return;
    const d = e && e.detail;
    const tag = typeof d === 'string' ? d : (d && d.t);
    if (!tag) return;
    if (tag === 'shadow' && e.target && e.target.shadowRoot) {
      this.notifyShadowRoot(e.target.shadowRoot);
    } else if (tag === 'cssom' || tag === 'cssom:force') {
      this.notifyCssom(tag === 'cssom:force' || !!(d && d.force));
    } else if (tag === 'adopted') {
      this.notifyAdopted();
    }
  }

  _scheduleUrgentSync() {
    if (this.urgentMicrotaskQueued) return;
    this.urgentMicrotaskQueued = true;
    queueMicrotask(() => {
      this.urgentMicrotaskQueued = false;
      this._flushPending(true);
    });
  }

  _scheduleBatch() {
    if (this.batchRaf) return;
    this.batchRaf = requestAnimationFrame(() => {
      this.batchRaf = 0;
      this._flushPending(false);
    });
  }

  _flushPending(isUrgent) {
    if (!this.active || this.mode !== 'dynamic') {
      this.pendingSheetSync = false;
      this.pendingInlineNodes.length = 0;
      this.pendingShadowRoots.length = 0;
      return;
    }

    const t0 = performance.now();
    let sheetsSynced = false;

    if (this.pendingSheetSync) {
      this.pendingSheetSync = false;
      sheetsSynced = this._syncAllDocumentSheets();
      this._commitAdoptedOrder();
    }

    if (this.pendingShadowRoots.length > 0) {
      const unique = Array.from(new Set(this.pendingShadowRoots.splice(0)));
      const srBudgetEnd = isUrgent ? performance.now() + 2.5 : Infinity;
      for (let i = 0; i < unique.length; i++) {
        if (i === 0 || performance.now() < srBudgetEnd) {
          this._processShadowRoot(unique[i]);
        } else {
          for (let j = i; j < unique.length; j++) this.pendingShadowRoots.push(unique[j]);
          this._scheduleBatch();
          break;
        }
      }
    }

    if (this.pendingInlineNodes.length > 0) {
      const nodes = this.pendingInlineNodes.splice(0);
      const budgetMs = isUrgent ? 2.5 : 3.5;
      if (typeof this.inlineEngine.processSync === 'function') {
        this.inlineEngine.processSync(nodes, budgetMs, (target, isSubtree) => {
          if (isSubtree) this._scanShadowSubtree(target);
          else this._processShadowRoot(target);
        });
      } else {
        const seen = new Set();
        const budgetEnd = performance.now() + budgetMs;
        for (let i = 0; i < nodes.length; i++) {
          const n = nodes[i];
          if (!n || !n.isConnected || seen.has(n)) continue;
          seen.add(n);
          if ((isUrgent && i === 0) || performance.now() < budgetEnd) {
            this.inlineEngine.processElement(n);
            if (n.childElementCount > 0) {
              this.inlineEngine.scanRoot(n);
              this._scanShadowSubtree(n);
            }
          } else {
            this.inlineEngine.enqueue(n, n.childElementCount > 0);
            if (n.shadowRoot) this.pendingShadowRoots.push(n.shadowRoot);
          }
        }
      }
      if (this.pendingShadowRoots.length > 0) this._scheduleBatch();
    }

    this._flushVarSheet();
    if (sheetsSynced) this._scheduleUiIconScan(this.doc.body);
    this.metrics.lastUpdateMs = Math.round((performance.now() - t0) * 100) / 100;
    this._recomputeDeltaMetrics();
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
    this.metrics.varsMapped = this.varGraph.varCount;
    this.metrics.shadowRoots = this.shadowMap.size;
    this.metrics.inlineTouched = this.inlineEngine ? this.inlineEngine.stats.inlineTouched : 0;
    this.metrics.iconsInverted = this.inlineEngine ? this.inlineEngine.stats.iconsInverted : 0;
    this.metrics.deltaBytes = bytes;
  }

  _teardownDynamic() {
    if (this.batchRaf) {
      cancelAnimationFrame(this.batchRaf);
      this.batchRaf = 0;
    }
    this._teardownGen++;
    this.prefetchedVeilUrls.clear();
    this.urgentMicrotaskQueued = false;
    this.pendingUiIconScan = false;
    this.pendingSheetSync = false;
    this.pendingInlineNodes.length = 0;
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
    this.shadowMap.clear();
    this.shadowRefs.clear();
    this.shadowDeltaCache.clear();
    this.shadowBaseSheet = null;

    if (this.inlineEngine) {
      this.inlineEngine.restoreAll();
    }

    this.sheetEntries.clear();
    this.orderedEntries = [];
    this.varGraph.reset();
    this.baseSheet = null;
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

    if (!keepRootWatcher && this.domObserver) {
      this.domObserver.disconnect();
      this.domObserver = null;
    } else if (keepRootWatcher) {
      this._ensureDomObserver();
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

  getState() {
    this._recomputeDeltaMetrics();
    return {
      active: this.active,
      status: this.status,
      reason: this.reason,
      mode: this.mode,
      host: this.host,
      metrics: { ...this.metrics },
    };
  }

  _emitState() {
    if (this.onStateChange) {
      try { this.onStateChange(this.getState()); } catch {}
    }
  }
}
