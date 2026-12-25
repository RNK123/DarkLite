// Non-destructive, reversible, time-sliced inline style, legacy HTML attribute,
// inline SVG, and smart monochrome logo/icon processor.
// Uses WeakMap + WeakRef so GC'd SPA nodes never leak memory and toggling DarkLite OFF
// restores the EXACT original DOM with zero leftover artifacts.
// Prototype submodules: inline-style.js, inline-svg.js, inline-logos.js,
// inline-ui-icons.js, inline-controls.js, inline-backdrops.js.

import /*@lazy*/ { applyCachedInlineWrites, inlineStyleMethods } from './inline-style.js';
import /*@lazy*/ { inlineSvgMethods } from './inline-svg.js';
import /*@lazy*/ { inlineLogoMethods } from './inline-logos.js';
import /*@lazy*/ { inlineUiIconMethods } from './inline-ui-icons.js';
import /*@lazy*/ { inlineControlMethods } from './inline-controls.js';
import /*@lazy*/ { inlineBackdropMethods } from './inline-backdrops.js';
import { coalesceUiRoots } from './inline-roots.js';

export const LEGACY_COLOR_TAGS = new Set([
  'BODY', 'TABLE', 'TR', 'TD', 'TH', 'THEAD', 'TBODY', 'TFOOT', 'FONT', 'HR', 'BASEFONT', 'MARQUEE',
]);
export const UI_CHROME_SELECTOR = 'button,a,[role="button"],[role="tab"],[role="menuitem"],[role="option"],[role="switch"],[role="checkbox"],summary,label,header,nav,aside';
const INLINE_SELECTOR = '[style],[bgcolor],[text],[color],[fill],[stroke],[flood-color],svg,text,marker,image';
const COLOR_STYLE_ATTR_RE = /(?:color|background|border|outline|shadow|fill|stroke|--|decoration|column-rule|caret|accent|flood|stop|mask)/i;
const FRAME_BUDGET_MS = 3.5;
const WEAKREF_PRUNE_THRESHOLD = 2048;

let _styleMixed = false, _svgMixed = false, _logoMixed = false, _postPaintMixed = false;

export class InlineEngine {
  constructor(transformer, varGraph, opts = {}) {
    this.transformer = transformer;
    this.varGraph = varGraph;
    this.smartIcons = opts.smartIcons !== false;
    this.onVarDirty = opts.onVarDirty || null;
    this.fetchCss = opts.fetchCss || null;
    this.probeImage = opts.probeImage || null;
    this.isVeilActive = opts.isVeilActive || null;
    this.withoutOwnSheets = opts.withoutOwnSheets || null;
    this.onNeedOverlay = opts.onNeedOverlay || null;

    // Element -> Map<prop, { value: string, priority: string, written: string }>
    this.origStyles = new WeakMap();
    // Element -> last `style` attribute string written by DarkLite (O(1) self-mutation filter!)
    this.lastStyleAttr = new WeakMap();
    // SVGElement -> Map<attrName, { orig: string, written: string }>
    this.origSvgAttrs = new WeakMap();
    // WeakRefs to all touched elements for exact cleanup on disable/re-theme
    this.touchedRefs = new Set();
    // Inverted monochrome <img> / external-SVG icon refs
    this.invertedImgs = new Set();
    // Dimmed bright-backdrop elements (`data-dl-dim="1"`) & dark-ink overlaid text (`data-dl-on-light="1"`)
    this.dimmedEls = new Set();
    this.onLightEls = new Set();
    this.keepColorEls = new Set();
    // Inverted monochrome selected controls (`data-dl-inv-ctrl="1"`) and light-media overlays
    this.invCtrlEls = new Set(); this.mediaUnderEls = new Set(); this._lightMediaRects = [];
    this._invCtrlRefMap = new WeakMap();
    this._hasLightZone = false;
    this._hasExtMutated = false;
    // Elements marked with reversible `data-dl-pseudo-bar` / `data-dl-blend-norm`
    this.pseudoBarEls = new Set();
    this.blendNormEls = new Set();
    this._lastFullBgScanGen = -1;
    this.probedImgs = new WeakSet();
    this.probedBgSvgs = new WeakMap();
    this.probedRemoteImgs = new WeakSet();
    this.probedRemoteBackdrops = new WeakSet();
    this.checkedBackdrops = new WeakSet();
    this.checkedDots = new WeakSet();
    this.checkedAccentSpans = new WeakSet();
    this.checkedBackdropSig = new WeakMap();
    this.checkedBgGen = new WeakMap();
    this.invCtrlState = new WeakMap();
    this.invCtrlHistory = new WeakMap();
    this.invClassCache = new Map();
    this.invStableClassCache = new Map();
    this._invClassCacheGen = -1;
    this._origSurfLumCache = new WeakMap();
    this.extMutatedEls = new WeakSet();
    this.hasCssBgUrl = undefined;
    this.hasInlineBgUrl = false;
    this.sheetGen = 0;
    this.imgProbeCache = new Map();
    this.logoUrlCache = new Map();
    this.loadListenedImgs = new WeakSet();
    this.backdropLoadImgs = new WeakSet();
    this.svgKindCache = new WeakMap();
    this.svgBackdropCache = new WeakMap();
    this.svgTextCache = new Map(); // absUrl -> svgText | null
    this.svgInFlight = new Map();
    this.probeCount = 0;
    this._gen = 0;

    // Time-sliced work queue & coalesced computed-style UI icon / backdrop scanner
    this.queue = [];
    this.queueHead = 0;
    this.queuedSet = new WeakSet();
    this.queuedSubtreeSet = new WeakSet();
    this.rafId = 0;
    this.uiIconRafId = 0;
    this._uiScanDeferCount = 0;
    this.pendingUiRoots = new Set();
    this.pendingUiControlRoots = new Set();
    this._eagerLogoQueue = [];
    this._eagerLogoRafId = 0;
    this._inlineStyleCache = new Map();
    this.imgObserver = null;
    this.canvasObserver = null;
    this.canvasIntersectObserver = null;
    this.observedCanvases = new WeakSet();
    this.observedIntersectCanvases = new WeakSet();
    this.pendingCanvases = new WeakSet();
    this.canvasRetryCount = new WeakMap();
    this.canvasTimers = new Set();
    this.probeCanvas = null;
    this.probeCtx = null;
    this.backdropCanvas = null;
    this.backdropCtx = null;

    this.stats = { inlineTouched: 0, iconsInverted: 0 };
    this._onVarUse = this.varGraph ? (n, r) => this.varGraph.addUse(n, r) : null;
    this._rwOpts = { smartIcons: this.smartIcons };
  }

  _restoreTempProps(savedInline, savedAttrs) {
    for (let i = 0; i < savedInline.length; i++) {
      const [el, snap] = savedInline[i];
      for (let j = 0; j < snap.length; j++) {
        const [prop, val, prio] = snap[j];
        if (val) el.style.setProperty(prop, val, prio);
        else el.style.removeProperty(prop);
      }
      this.lastStyleAttr.set(el, el.getAttribute('style') || '');
    }
    if (savedAttrs) {
      for (let i = 0; i < savedAttrs.length; i++) {
        const [el, snap] = savedAttrs[i];
        for (let j = 0; j < snap.length; j++) {
          const [attr, val] = snap[j];
          if (val === null) el.removeAttribute(attr);
          else el.setAttribute(attr, val);
        }
      }
    }
  }

  markExternalStyleMutation(el) {
    if (el) { this.extMutatedEls.add(el); this._hasExtMutated = true; }
  }

  _ensureStyleMixin() {
    if (!_styleMixed) {
      _styleMixed = true;
      Object.assign(InlineEngine.prototype, inlineStyleMethods);
    }
  }

  _ensureSvgMixin() {
    if (!_svgMixed) {
      _svgMixed = true;
      this._ensureStyleMixin();
      Object.assign(InlineEngine.prototype, inlineSvgMethods);
    }
  }

  _ensureLogoMixin() {
    if (!_logoMixed) {
      _logoMixed = true;
      this._ensureStyleMixin();
      Object.assign(InlineEngine.prototype, inlineLogoMethods);
    }
  }

  _ensurePostPaintMixins() {
    if (!_postPaintMixed) {
      _postPaintMixed = true;
      this._ensureStyleMixin();
      Object.assign(InlineEngine.prototype, inlineUiIconMethods, inlineControlMethods, inlineBackdropMethods);
    }
  }

  _processInlineStyle(el, skipTrackedAdd, preRawStyle, preIsSvg) { this._ensureStyleMixin(); return this._processInlineStyle(el, skipTrackedAdd, preRawStyle, preIsSvg); }
  _processLegacyAttrs(el) { this._ensureStyleMixin(); return this._processLegacyAttrs(el); }
  _revertInlineProp(el, prop) { this._ensureStyleMixin(); return this._revertInlineProp(el, prop); }
  _processSvgElement(el) { this._ensureSvgMixin(); return this._processSvgElement(el); }
  scanImages(root) { this._ensureLogoMixin(); return this.scanImages(root); }
  checkImage(img) { this._ensureLogoMixin(); return this.checkImage(img); }
  scanUiIcons(root) { this._ensurePostPaintMixins(); this._ensureLogoMixin(); return this.scanUiIcons(root); }
  scanInvertedControls(root) { this._ensurePostPaintMixins(); return this.scanInvertedControls(root); }
  scanBrightBackdrops(root) { this._ensurePostPaintMixins(); return this.scanBrightBackdrops(root); }

  _dropWeakRef(set, el) {
    if (!set || !el) return;
    for (const ref of set) {
      const node = ref.deref();
      if (!node || node === el) set.delete(ref);
    }
  }

  /** Drop invert tracking when DarkLite itself removes `data-dl-inv`. */
  _dropInvertedRef(el) {
    this._dropWeakRef(this.invertedImgs, el);
  }

  /**
   * Re-apply DarkLite invert/dim markers that page hydration stripped
   * (e.g. Google Wiz `removeAttribute('data-dl-inv')` after first paint).
   * Intentional DarkLite unmarks drop the tracking ref first, so they stay unmarked.
   */
  reapplyStrippedDlMarker(el, attr) {
    if (!el || !el.isConnected || !this.transformer) return;
    if (el.getAttribute(attr) === '1') return;
    if (attr === 'data-dl-inv' && !this.smartIcons) return;
    const set = attr === 'data-dl-dim' ? this.dimmedEls : this.invertedImgs;
    if (!set) return;
    for (const ref of set) {
      if (ref.deref() !== el) continue;
      el.setAttribute(attr, '1');
      if (attr === 'data-dl-dim') {
        const filt = el.style && el.style.getPropertyValue('filter');
        if (!filt) {
          if (this.checkedBackdropSig) this.checkedBackdropSig.delete(el);
          if (typeof this.scheduleUiIconScan === 'function') this.scheduleUiIconScan(el.parentElement || el);
        }
      }
      return;
    }
    if (attr === 'data-dl-inv' && el.tagName === 'IMG' && this.smartIcons && this.probedImgs && this.probedImgs.has(el)) {
      this.probedImgs.delete(el);
      if (this.probedBgSvgs) this.probedBgSvgs.delete(el);
      this.checkImage(el);
    }
  }

  // Deduplicate and collapse sibling UI scan root bursts into shared parent containers
  _coalesceUiRoots(rawRoots) { return coalesceUiRoots(rawRoots); }

  scheduleUiIconScan(root, skipBackdrops = false) {
    if (!this.transformer) return;
    if (this.isVeilActive && this.isVeilActive()) return;
    const target = root && root.nodeType === 9 ? root.body : root;
    if (!target || target.nodeType !== 1) return;
    if (skipBackdrops) {
      if (!this.pendingUiRoots.has(target)) this.pendingUiControlRoots.add(target);
    } else {
      this.pendingUiRoots.add(target);
      this.pendingUiControlRoots.delete(target);
    }
    if (this.uiIconRafId) return;
    const scheduleNext = (fn) => (typeof requestAnimationFrame === 'function' ? requestAnimationFrame(fn) : setTimeout(fn, 16));
    const run = () => {
      this.uiIconRafId = 0;
      if (!this.transformer || (this.isVeilActive && this.isVeilActive())) {
        this.pendingUiRoots.clear();
        this.pendingUiControlRoots.clear();
        this._uiScanDeferCount = 0;
        return;
      }
      // Wait briefly while time-sliced DOM drain is still flushing sibling bursts so they coalesce into 1 scan
      if (this.rafId !== 0 && this.queue.length > this.queueHead && this._uiScanDeferCount < 4) {
        this._uiScanDeferCount++;
        this.uiIconRafId = scheduleNext(run);
        return;
      }
      this._uiScanDeferCount = 0;
      this._ensurePostPaintMixins();
      const rawFull = [...this.pendingUiRoots];
      const rawCtrl = [...this.pendingUiControlRoots];
      this.pendingUiRoots.clear();
      this.pendingUiControlRoots.clear();
      const fullRoots = rawFull.length > 0 ? this._coalesceUiRoots(rawFull) : [];
      const allRoots = rawCtrl.length > 0
        ? (fullRoots.length > 0 ? this._coalesceUiRoots([...fullRoots, ...rawCtrl]) : this._coalesceUiRoots(rawCtrl))
        : fullRoots;
      if (allRoots.length === 0) return;

      // Run each phase across all collapsed roots before the next phase to avoid interleaving
      // `withoutOwnSheets()` style invalidations with `getBoundingClientRect()` layout reads.
      const passDeadline = performance.now() + 18.0;
      this.scanInvertedControls(allRoots);
      for (let i = 0; i < fullRoots.length; i++) {
        if (!fullRoots[i].isConnected) continue;
        this.scanBrightBackdrops(fullRoots[i]);
        if (i + 1 < fullRoots.length && performance.now() >= passDeadline) break;
      }
      if (this.smartIcons && fullRoots.length > 0) {
        this._ensureLogoMixin();
        for (let i = 0; i < fullRoots.length; i++) {
          if (!fullRoots[i].isConnected) continue;
          this.scanUiIcons(fullRoots[i]);
          if (i + 1 < fullRoots.length && performance.now() >= passDeadline) {
            for (let j = i + 1; j < fullRoots.length; j++) {
              if (fullRoots[j].isConnected) this.scheduleUiIconScan(fullRoots[j], false);
            }
            break;
          }
        }
      }
      if (this.touchedRefs.size > WEAKREF_PRUNE_THRESHOLD) {
        this._pruneDeadRefs();
      }
    };
    this.uiIconRafId = scheduleNext(run);
  }

  isSelfStyleMutation(el) {
    const saved = this.lastStyleAttr.get(el);
    if (saved === undefined) return false;
    return (el.getAttribute('style') || '') === saved;
  }

  /**
   * Temporarily restore original inline styles on root/body during synchronous native-dark probing.
   */
  withOriginalRoot(doc, fn) {
    const targets = [doc.documentElement, doc.body].filter(Boolean);
    if (doc.querySelector) {
      const shell = doc.querySelector('#app,#root,#__next,#__nuxt,#app-mount,#react-root,ytd-app,shreddit-app');
      if (shell && !targets.includes(shell)) targets.push(shell);
    }
    const saved = [];
    for (let i = 0; i < targets.length; i++) {
      const el = targets[i];
      const map = this.origStyles.get(el);
      if (!map || map.size === 0) continue;
      const snapshot = [];
      for (const [prop, rec] of map) {
        snapshot.push([prop, el.style.getPropertyValue(prop), el.style.getPropertyPriority(prop)]);
        if (rec.value) el.style.setProperty(prop, rec.value, rec.priority);
        else el.style.removeProperty(prop);
      }
      saved.push([el, snapshot]);
    }
    try {
      return fn();
    } finally {
      this._restoreTempProps(saved, null);
    }
  }

  bumpSheetGen() {
    this.sheetGen++;
    this.checkedDots = new WeakSet();
    this.checkedAccentSpans = new WeakSet();
    this._origSurfLumCache = new WeakMap();
  }

  _applyOpts(opts = {}) {
    if (opts.smartIcons !== undefined) this.smartIcons = !!opts.smartIcons;
    if (opts.fetchCss !== undefined) this.fetchCss = opts.fetchCss || null;
    if (opts.probeImage !== undefined) this.probeImage = opts.probeImage || null;
    if (opts.isVeilActive !== undefined) this.isVeilActive = opts.isVeilActive || null;
    if (opts.withoutOwnSheets !== undefined) this.withoutOwnSheets = opts.withoutOwnSheets || null;
    if (opts.onNeedOverlay !== undefined) this.onNeedOverlay = opts.onNeedOverlay || null;
    this._rwOpts = { smartIcons: this.smartIcons };
  }

  _resolveHttpUrl(rawUrl) {
    if (!rawUrl) return '';
    try {
      const base = (typeof document !== 'undefined' && document.baseURI) || undefined;
      const absUrl = new URL(rawUrl, base).href;
      return /^https?:\/\//i.test(absUrl) ? absUrl : '';
    } catch { return ''; }
  }

  _cachedImageProbe(cacheKey, payload, applyRes) {
    if (this.imgProbeCache.has(cacheKey)) {
      applyRes(this.imgProbeCache.get(cacheKey));
      return;
    }
    Promise.resolve(this.probeImage(payload)).then((res) => {
      if (this.imgProbeCache.size >= 120) this.imgProbeCache.delete(this.imgProbeCache.keys().next().value);
      this.imgProbeCache.set(cacheKey, res || null);
      applyRes(res);
    }).catch(() => {});
  }

  _snapshotTempRestore(el, styleProps, attrProps, savedInline, savedAttrs) {
    const smap = styleProps && this.origStyles.get(el);
    if (smap && smap.size > 0) {
      const snap = [];
      for (const [prop, rec] of smap) {
        if (styleProps.has(prop)) {
          snap.push([prop, el.style.getPropertyValue(prop), el.style.getPropertyPriority(prop)]);
          if (rec.value) el.style.setProperty(prop, rec.value, rec.priority);
          else el.style.removeProperty(prop);
        }
      }
      if (snap.length > 0) savedInline.push([el, snap]);
    }
    const amap = attrProps && this.origSvgAttrs.get(el);
    if (amap && amap.size > 0) {
      const snap = [];
      for (const [attr, rec] of amap) {
        if (attrProps.has(attr)) {
          snap.push([attr, el.getAttribute(attr)]);
          if (rec.orig === null) el.removeAttribute(attr);
          else el.setAttribute(attr, rec.orig);
        }
      }
      if (snap.length > 0) savedAttrs.push([el, snap]);
    }
  }

  setTransformer(transformer, opts = {}) {
    this.restoreAll();
    this.transformer = transformer;
    this._applyOpts(opts);
  }

  /**
   * Fast in-place re-theme for live slider/preset updates: avoids double DOM mutations
   * (restore + full-DOM rescan) and keeps `lastStyleAttr` synced so MutationObserver
   * never fires spurious re-scans.
   */
  retheme(transformer, opts = {}) {
    this._gen++;
    this.transformer = transformer;
    const prevSmart = this.smartIcons;
    this._applyOpts(opts);
    this._inlineStyleCache.clear();
    this._lastFullBgScanGen = -1;
    if (this.svgSizeCache) this.svgSizeCache = new WeakMap();
    if (this.svgExplicitPaintCache) this.svgExplicitPaintCache = new WeakMap();

    if (prevSmart && !this.smartIcons) {
      for (const ref of this.invertedImgs) {
        const el = ref.deref();
        if (el) el.removeAttribute('data-dl-inv');
      }
      this.invertedImgs.clear();
      for (const ref of this.pseudoBarEls) {
        const el = ref.deref();
        if (el) el.removeAttribute('data-dl-pseudo-bar');
      }
      this.pseudoBarEls.clear();
    }

    const hasExt = this._hasExtMutated;
    const hasSvg = _svgMixed;
    let lastSmap = null;
    let lastHit = null;
    this._inRetheme = true;
    try {
      for (const ref of this.touchedRefs) {
        const el = ref.deref();
        if (!el || !el.isConnected) {
          this.touchedRefs.delete(ref);
          continue;
        }
        const smap = this.origStyles.get(el);
        if (smap) {
          if (smap._rawAttr !== undefined && (!hasExt || !this.extMutatedEls.has(el))) {
            let hit;
            if (smap === lastSmap) {
              hit = lastHit;
            } else {
              hit = this._inlineStyleCache.get(smap._rawAttr);
              if (hit) { lastSmap = smap; lastHit = hit; }
            }
            if (hit) {
              applyCachedInlineWrites(el, hit.writes);
              this.origStyles.set(el, hit.origMap);
              this.lastStyleAttr.set(el, hit.outAttr);
            } else {
              const rawAttr = smap._rawAttr;
              el.setAttribute('style', rawAttr);
              this.origStyles.delete(el);
              this._processInlineStyle(el, true, rawAttr, false);
              const newHit = this._inlineStyleCache.get(rawAttr);
              if (newHit) { lastSmap = smap; lastHit = newHit; }
              if (!this.origStyles.has(el)) {
                this.lastStyleAttr.set(el, rawAttr);
              }
            }
          } else {
            this.extMutatedEls.delete(el);
            for (const [prop, rec] of smap) {
              if (rec.value) el.style.setProperty(prop, rec.value, rec.priority);
              else el.style.removeProperty(prop);
            }
            this.origStyles.delete(el);
            if (el.hasAttribute('style')) this._processInlineStyle(el, true);
            this._processLegacyAttrs(el);
            this.lastStyleAttr.set(el, el.getAttribute('style') || '');
          }
        }
        if (hasSvg) {
          const amap = this.origSvgAttrs.get(el);
          if (amap) {
            for (const [attr, rec] of amap) {
              if (rec.orig === null) el.removeAttribute(attr);
              else el.setAttribute(attr, rec.orig);
            }
            this.origSvgAttrs.delete(el);
            if (el.namespaceURI === 'http://www.w3.org/2000/svg') {
              this._processSvgElement(el);
            }
          }
        }
      }
    } finally {
      this._inRetheme = false;
      if ((this._deferredSwatchEls && this._deferredSwatchEls.size > 0) || (this._deferredThinBarEls && this._deferredThinBarEls.size > 0)) {
        this._scheduleDeferredLayoutFlush();
      }
    }
  }

  /**
   * Enqueue a single element or entire subtree (zero forced layout reads!).
   */
  scanRoot(root) {
    if (!root || typeof root.querySelectorAll !== 'function') return;

    const els = root.querySelectorAll(INLINE_SELECTOR);
    const n = els.length;

    // Small page (<= 180 inline/SVG nodes): process synchronously (< 1 ms, zero flicker)
    if (n <= 180) {
      for (let i = 0; i < n; i++) {
        this.processElement(els[i]);
      }
    } else {
      // Process first batch within tight 3.5 ms budget; enqueue remaining nodes in DOM document order
      // WITHOUT reading `offsetTop` (avoids forcing a 25–50 ms synchronous full-page layout!).
      const deadline = performance.now() + FRAME_BUDGET_MS;
      let i = 0;
      for (; i < n; i++) {
        if ((i & 7) === 0 && performance.now() >= deadline) break;
        this.processElement(els[i]);
      }
      for (; i < n; i++) {
        this.enqueue(els[i]);
      }
    }

    if (this.smartIcons) {
      this.scanImages(root);
    }
    this.scheduleUiIconScan(root);
  }

  /**
   * Synchronously process newly inserted/mutated elements and their inline/SVG subtrees
   * within a tight time budget (default 2.0 ms) to eliminate 1-frame white flashes on
   * dynamically inserted sections; any overflow defers smoothly to the rAF queue.
   */
  processSync(nodes, budgetMs = 2.0, onShadowHost = null) {
    if (!nodes) return 0;
    const list = Array.isArray(nodes) || typeof nodes.length === 'number' ? nodes : [nodes];
    const len = list.length;
    if (len === 0) return 0;

    const deadline = performance.now() + Math.max(0.25, budgetMs);
    const seen = len > 1 ? new Set() : null;
    const processedRoots = len > 1 ? new Set() : null;
    const parentChromeCache = this.smartIcons && len > 4 ? new Map() : null;
    let lastPar = null;
    let lastParChrome = false;
    let processed = 0;
    let timedOut = false;

    for (let i = 0; i < len; i++) {
      const el = list[i];
      if (!el || el.nodeType !== 1) continue;
      if (timedOut) {
        this.enqueue(el, true);
        continue;
      }
      if (!el.isConnected) continue;
      if (seen) {
        if (seen.has(el)) continue;
        seen.add(el);
      }
      if ((i & 15) === 15 && performance.now() >= deadline) {
        timedOut = true;
        this.enqueue(el, true);
        continue;
      }

      const hasKids = el.firstElementChild !== null;
      const tag = el.tagName;
      this.processElement(el, tag);
      processed++;

      if (onShadowHost) {
        if (el.shadowRoot) onShadowHost(el.shadowRoot, false);
        if (hasKids) onShadowHost(el, true);
      }

      if (tag === 'IMG' && this.smartIcons) {
        this.checkImage(el);
      }

      const isSvgInternal = tag.charCodeAt(0) >= 97 && el.namespaceURI === 'http://www.w3.org/2000/svg' && tag !== 'svg' && tag !== 'image';
      let scheduleUi = !isSvgInternal && (tag === 'IMG' || tag === 'SVG' || tag === 'svg' || tag === 'CANVAS');
      if (!scheduleUi && !isSvgInternal && this.smartIcons && el.closest) {
        if (tag === 'BUTTON' || tag === 'A' || tag === 'SUMMARY' || tag === 'LABEL' || tag === 'HEADER' || tag === 'NAV') {
          scheduleUi = true;
        } else if (parentChromeCache) {
          const par = el.parentElement;
          if (par) {
            let pc;
            if (par === lastPar) {
              pc = lastParChrome;
            } else {
              pc = parentChromeCache.get(par);
              if (pc === undefined) {
                pc = !!par.closest(UI_CHROME_SELECTOR);
                parentChromeCache.set(par, pc);
              }
              lastPar = par;
              lastParChrome = pc;
            }
            scheduleUi = pc || el.getAttribute('role') === 'button';
          }
        } else {
          scheduleUi = !!el.closest(UI_CHROME_SELECTOR);
        }
      }

      let inCoveredRoot = false;
      if (processedRoots) {
        let p = el.parentElement;
        while (p) { if (processedRoots.has(p)) { inCoveredRoot = true; break; } p = p.parentElement; }
      }
      if (hasKids && !inCoveredRoot && typeof el.querySelectorAll === 'function') {
        if (processedRoots) processedRoots.add(el);
        const desc = el.querySelectorAll(INLINE_SELECTOR);
        let hadSvg = false;
        for (let j = 0; j < desc.length; j++) {
          const d = desc[j];
          if (seen) { if (seen.has(d)) continue; seen.add(d); }
          if (!hadSvg && (d.tagName === 'svg' || d.tagName === 'SVG')) hadSvg = true;
          if (!timedOut && (j & 31) === 31 && performance.now() >= deadline) timedOut = true;
          if (!timedOut) { this.processElement(d); processed++; }
          else this.enqueue(d);
        }
        let hadImg = false;
        if (this.smartIcons && !isSvgInternal && typeof el.getElementsByTagName === 'function') {
          const imgs = el.getElementsByTagName('img');
          hadImg = imgs.length > 0;
          for (let j = 0; j < imgs.length; j++) this.checkImage(imgs[j]);
        }
        if (!scheduleUi && !isSvgInternal) {
          scheduleUi = hadImg || hadSvg || (typeof el.querySelector === 'function' && !!((this.smartIcons && el.querySelector(UI_CHROME_SELECTOR)) || (!this.smartIcons && el.querySelector('img,canvas')) || (this.smartIcons && el.querySelector('canvas'))));
        }
      }
      if (scheduleUi) this.scheduleUiIconScan(el);
    }
    if ((this._deferredSwatchEls && this._deferredSwatchEls.size > 0) || (this._deferredThinBarEls && this._deferredThinBarEls.size > 0)) {
      this._scheduleDeferredLayoutFlush();
    }
    if (this.varGraph && this.varGraph.dirty && this.onVarDirty) this.onVarDirty();
    return processed;
  }

  // Element-only fast path for attribute mutations (never rescans descendants/shadows; skips UI scan on non-color styles)
  processAttrSync(nodes, budgetMs = 2.0) {
    if (!nodes) return 0;
    const list = Array.isArray(nodes) || typeof nodes.length === 'number' ? nodes : [nodes];
    const len = list.length;
    if (len === 0) return 0;
    const deadline = performance.now() + Math.max(0.25, budgetMs);
    const seen = len > 1 ? new Set() : null;
    let processed = 0;
    let timedOut = false;
    for (let i = 0; i < len; i++) {
      const el = list[i];
      if (!el || el.nodeType !== 1) continue;
      if (timedOut) { this.enqueue(el, false); continue; }
      if (!el.isConnected) continue;
      if (seen) { if (seen.has(el)) continue; seen.add(el); }
      if ((i & 15) === 15 && performance.now() >= deadline) { timedOut = true; this.enqueue(el, false); continue; }
      const tag = el.tagName;
      const isSvg = el.namespaceURI === 'http://www.w3.org/2000/svg';
      const rawStyle = el.getAttribute ? (el.getAttribute('style') || '') : '';
      const nonColorOnly = !this.origStyles.has(el) && !isSvg && rawStyle !== '' &&
        !COLOR_STYLE_ATTR_RE.test(rawStyle) && !el.hasAttribute('bgcolor') && !el.hasAttribute('color');
      if (!nonColorOnly) { this.processElement(el, tag); processed++; }
      if (tag === 'IMG' && this.smartIcons) this.checkImage(el);
      if (nonColorOnly || (isSvg && tag.charCodeAt(0) >= 97 && tag !== 'svg' && tag !== 'image')) continue;
      if (tag === 'IMG' || tag === 'SVG' || tag === 'svg' || tag === 'CANVAS') {
        this.scheduleUiIconScan(el, false);
      } else if (this.smartIcons && (tag === 'BUTTON' || tag === 'A' || tag === 'SUMMARY' || tag === 'LABEL' ||
          tag === 'HEADER' || tag === 'NAV' || el.getAttribute('role') === 'button')) {
        this.scheduleUiIconScan(el, true);
      }
    }
    if ((this._deferredSwatchEls && this._deferredSwatchEls.size > 0) || (this._deferredThinBarEls && this._deferredThinBarEls.size > 0)) {
      this._scheduleDeferredLayoutFlush();
    }
    if (this.varGraph && this.varGraph.dirty && this.onVarDirty) this.onVarDirty();
    return processed;
  }

  enqueue(el, includeSubtree = false) {
    if (!el || el.nodeType !== 1) return;
    if (includeSubtree) this.queuedSubtreeSet.add(el);
    if (this.queuedSet.has(el)) return;
    this.queuedSet.add(el);
    this.queue.push(el);
    if (!this.rafId) {
      this.rafId = requestAnimationFrame(() => this._drainQueue());
    }
  }

  _drainQueue() {
    this.rafId = 0;
    const t0 = performance.now();
    let idx = this.queueHead;
    const len = this.queue.length;
    while (idx < len && performance.now() - t0 < FRAME_BUDGET_MS) {
      const el = this.queue[idx];
      this.queue[idx++] = null;
      this.queuedSet.delete(el);
      const deep = this.queuedSubtreeSet.has(el);
      if (deep) this.queuedSubtreeSet.delete(el);
      if (el.isConnected) {
        this.processElement(el);
        if (deep && el.childElementCount > 0) this.scanRoot(el);
      }
    }
    if (idx < len) {
      this.queueHead = idx;
      if (idx > 256 && idx > (len >> 1)) {
        this.queue = this.queue.slice(idx);
        this.queueHead = 0;
      }
      this.rafId = requestAnimationFrame(() => this._drainQueue());
    } else {
      this.queue.length = 0;
      this.queueHead = 0;
    }
    if (this.varGraph && this.varGraph.dirty && this.onVarDirty) {
      this.onVarDirty();
    }
  }

  processElement(el, preTag = null) {
    if (!el || el.nodeType !== 1) return;
    const tag = preTag || el.tagName;
    if (tag === 'STYLE' || tag === 'SCRIPT' || tag === 'LINK' || tag === 'META' || tag === 'HEAD' || tag === 'TITLE') {
      return;
    }

    // Fast HTML check: in HTML documents, standard element `tagName` is always uppercase ('A'..'Z'),
    // whereas SVG tags start with lowercase ('a'..'z'). Eliminates `namespaceURI` C++ crossings on HTML nodes!
    const isSvg = tag.charCodeAt(0) >= 97 && el.namespaceURI === 'http://www.w3.org/2000/svg';

    // 1. Inline `style` attribute (single getAttribute call instead of hasAttribute + getAttribute!)
    const rawStyle = el.getAttribute('style');
    if (rawStyle) {
      this._processInlineStyle(el, false, rawStyle, isSvg);
    }

    // 2. Legacy HTML color attributes (`bgcolor`, `text`, `color` on body/table/td/tr/font/hr)
    if (!isSvg && LEGACY_COLOR_TAGS.has(tag)) {
      this._processLegacyAttrs(el);
    }

    // 3. Inline SVG presentation attributes (`fill` / `stroke`)
    if (isSvg) {
      this._processSvgElement(el);
    }
  }

  restoreAll() {
    this._gen++;
    const cancelFrame = typeof cancelAnimationFrame === 'function' ? cancelAnimationFrame : clearTimeout;
    if (this.rafId) { cancelAnimationFrame(this.rafId); this.rafId = 0; }
    if (this.uiIconRafId) { cancelFrame(this.uiIconRafId); this.uiIconRafId = 0; }
    this._uiScanDeferCount = 0;
    if (this._eagerLogoRafId) { cancelFrame(this._eagerLogoRafId); this._eagerLogoRafId = 0; }
    this._eagerLogoQueue.length = 0;
    if (this._deferredLayoutRafId) { cancelFrame(this._deferredLayoutRafId); this._deferredLayoutRafId = 0; }
    if (this._deferredSwatchEls) this._deferredSwatchEls.clear();
    if (this._deferredThinBarEls) this._deferredThinBarEls.clear();
    this._inlineStyleCache.clear();
    this._lastFullBgScanGen = -1;
    if (this.svgSizeCache) this.svgSizeCache = new WeakMap();
    if (this.svgExplicitPaintCache) this.svgExplicitPaintCache = new WeakMap();
    this._invCtrlRefMap = new WeakMap();
    this._lightMediaRects = [];
    this.pendingUiRoots.clear();
    this.pendingUiControlRoots.clear();
    this.queue.length = 0;
    if (this.imgObserver) { this.imgObserver.disconnect(); this.imgObserver = null; }
    if (this.canvasObserver) { this.canvasObserver.disconnect(); this.canvasObserver = null; }
    if (this.canvasIntersectObserver) { this.canvasIntersectObserver.disconnect(); this.canvasIntersectObserver = null; }
    if (this._observedCanvasSet) this._observedCanvasSet.clear();
    if (this._corsTaintedLogoUrls) this._corsTaintedLogoUrls.clear();
    this.canvasTimers.forEach(clearTimeout);
    this.canvasTimers.clear();
    if (this._dotScanTimers) { this._dotScanTimers.forEach(clearTimeout); this._dotScanTimers.clear(); }
    this.observedCanvases = new WeakSet();
    this.observedIntersectCanvases = new WeakSet();
    this.pendingCanvases = new WeakSet();
    this.canvasRetryCount = new WeakMap();
    for (const ref of this.touchedRefs) {
      const el = ref.deref();
      if (!el) continue;
      const smap = this.origStyles.get(el);
      if (smap) {
        const savedAttr = this.lastStyleAttr.get(el);
        if (smap._rawAttr !== undefined && (el.getAttribute('style') || '') === savedAttr) {
          if (smap._rawAttr) el.setAttribute('style', smap._rawAttr);
          else el.removeAttribute('style');
        } else {
          for (const [prop, rec] of smap) {
            if (rec.value) el.style.setProperty(prop, rec.value, rec.priority);
            else el.style.removeProperty(prop);
          }
          if (el.getAttribute('style') === '') el.removeAttribute('style');
        }
        this.origStyles.delete(el);
        this.lastStyleAttr.delete(el);
      }
      const amap = this.origSvgAttrs.get(el);
      if (amap) {
        for (const [attr, rec] of amap) {
          if (rec.orig === null) el.removeAttribute(attr);
          else el.setAttribute(attr, rec.orig);
        }
        this.origSvgAttrs.delete(el);
      }
    }
    this.touchedRefs.clear();

    const clearAttrRefs = (set, attr, attr2) => {
      for (const ref of set) {
        const el = ref.deref();
        if (el) { el.removeAttribute(attr); if (attr2) el.removeAttribute(attr2); }
      }
      set.clear();
    };
    clearAttrRefs(this.invertedImgs, 'data-dl-inv');
    clearAttrRefs(this.dimmedEls, 'data-dl-dim');
    clearAttrRefs(this.onLightEls, 'data-dl-on-light', 'data-dl-on-light-bd');
    clearAttrRefs(this.keepColorEls, 'data-dl-keep-color');
    clearAttrRefs(this.invCtrlEls, 'data-dl-inv-ctrl', 'data-dl-inv-bd');
    clearAttrRefs(this.mediaUnderEls, 'data-dl-media-under'); this.mediaUnderEls = new Set();
    clearAttrRefs(this.pseudoBarEls, 'data-dl-pseudo-bar');
    clearAttrRefs(this.blendNormEls, 'data-dl-blend-norm');

    this.probedImgs = new WeakSet();
    this.probedBgSvgs = new WeakMap();
    this.probedRemoteImgs = new WeakSet();
    this.probedRemoteBackdrops = new WeakSet();
    this.checkedBackdrops = new WeakSet();
    this.checkedDots = new WeakSet();
    this.checkedAccentSpans = new WeakSet();
    this.checkedBackdropSig = new WeakMap();
    this.checkedBgGen = new WeakMap();
    this.invCtrlState = new WeakMap();
    this.invCtrlHistory = new WeakMap();
    this.invClassCache = new Map();
    this.invStableClassCache = new Map();
    this._invClassCacheGen = -1;
    this._origSurfLumCache = new WeakMap();
    this.extMutatedEls = new WeakSet();
    this._hasLightZone = false;
    this._hasExtMutated = false;
    this.hasInlineBgUrl = false;
    this.imgProbeCache = new Map();
    this.logoUrlCache = new Map();
    this.loadListenedImgs = new WeakSet();
    this.backdropLoadImgs = new WeakSet();
    this.svgKindCache = new WeakMap();
    this.svgBackdropCache = new WeakMap();
    this.probeCount = 0;
    this.stats = { inlineTouched: 0, iconsInverted: 0 };
    this._onVarUse = this.varGraph ? (n, r) => this.varGraph.addUse(n, r) : null;
    this._rwOpts = { smartIcons: this.smartIcons };
  }

  _hasLiveLightZones() {
    if (this.invCtrlEls.size === 0 && this.onLightEls.size === 0) {
      this._hasLightZone = false;
      return false;
    }
    for (const ref of this.invCtrlEls) {
      const el = ref.deref();
      if (!el || !el.isConnected || el.getAttribute('data-dl-inv-ctrl') !== '1') this.invCtrlEls.delete(ref);
      else { this._hasLightZone = true; return true; }
    }
    for (const ref of this.onLightEls) {
      const el = ref.deref();
      if (!el || !el.isConnected || el.getAttribute('data-dl-on-light') !== '1') this.onLightEls.delete(ref);
      else { this._hasLightZone = true; return true; }
    }
    this._hasLightZone = false;
    return false;
  }
  _pruneDeadRefs() { this._ensureStyleMixin(); return this._pruneDeadRefs(); }
  _normalizeInvertBlend(root) { this._ensureStyleMixin(); return this._normalizeInvertBlend(root); }
}
