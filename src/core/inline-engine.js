// Non-destructive, reversible, time-sliced inline style, legacy HTML attribute,
// inline SVG, and smart monochrome logo/icon processor.
// Uses WeakMap + WeakRef so GC'd SPA nodes never leak memory and toggling DarkLite OFF
// restores the EXACT original DOM with zero leftover artifacts.

import { ALL_ROLE_BITS, PROP_ROLE, ROLE, shadowVarName, isShadowVar } from './constants.js';
import { parseColor } from './color-parse.js';
import { relativeLuminance } from './color-math.js';
import {
  rewriteCssValue,
  rewriteTextShadow,
  transformCustomPropValue,
  mightBeColorVarValue,
} from './css-value.js';

const INLINE_SELECTOR = '[style],[bgcolor],[text],[color],[fill],[stroke],[flood-color],svg,text,marker';
const DIAGRAM_HINT_RE = /(?:mermaid|recharts|highcharts|plotly|echarts|vega|apexcharts|chart|graph|diagram|flowchart|excalidraw|graphviz|visx|cytoscape|d3-|nvd3|c3-)/i;
const NODE_BOX_CLASS_RE = /(?:node|box|card|panel|label|bg|backdrop|container|cluster)/i;
const MARKER_DOT_CLASS_RE = /(?:dot|point|marker|symbol|node|arrow)/i;
const LEGACY_ATTR_PROPS = [
  ['bgcolor', 'background-color', ROLE.BG],
  ['text', 'color', ROLE.TEXT],
  ['color', 'color', ROLE.TEXT],
];
const LEGACY_COLOR_TAGS = new Set([
  'BODY', 'TABLE', 'TR', 'TD', 'TH', 'THEAD', 'TBODY', 'TFOOT', 'FONT', 'HR', 'BASEFONT', 'MARQUEE',
]);
const INLINE_LONGHAND_TO_SH = new Map([
  ['background-color', 'background'],
  ['background-image', 'background'],
  ['border-top-color', 'border-top'],
  ['border-right-color', 'border-right'],
  ['border-bottom-color', 'border-bottom'],
  ['border-left-color', 'border-left'],
  ['outline-color', 'outline'],
  ['column-rule-color', 'column-rule'],
  ['text-decoration-color', 'text-decoration'],
]);
const FRAME_BUDGET_MS = 3.5;
const UI_ICON_BUDGET_MS = 4.0;
const BACKDROP_BUDGET_MS = 12.0;
const INV_CTRL_BUDGET_MS = 6.0;
const MAX_UI_ICON_CHECKS = 400;
const MAX_BACKDROP_CHECKS = 320;
const MAX_INV_CTRL_CHECKS = 280;
const MAX_SVG_TEXT_CACHE = 128;
const MAX_LOGO_PROBES = 96;
const EAGER_LOGO_PROBES = 16;
const PROBE_SIZE = 16;
const BACKDROP_PROBE_SIZE = 16;
const UI_CHROME_SELECTOR = 'button,a,[role="button"],summary,label,header,nav';
const UI_LEAF_SELECTOR = 'span,i,b,em,div,s,u';
const BG_CONTAINER_SELECTOR = 'div,section,article,a,header,aside,figure,li';
const INV_CTRL_SELECTOR =
  'button,[role="button"],[role="tab"],[role="option"],[role="radio"],[role="menuitemradio"],' +
  '[aria-selected="true"],[aria-current],[aria-pressed="true"],[aria-checked="true"],' +
  '[data-state="active"],[data-state="on"],[data-state="checked"],[data-active="true"],[data-selected="true"],' +
  'label,a,[class*="active" i],[class*="selected" i],[class*="chip" i],[class*="pill" i],' +
  '[class*="option" i],[class*="variant" i],[class*="tab" i],[class*="btn" i],' +
  '[class*="bg-black" i],[class*="bg-zinc-9" i],[class*="bg-neutral-9" i],[class*="bg-gray-9" i],[class*="bg-slate-9" i],' +
  '[data-dl-inv-ctrl="1"]';
const INV_CTRL_EXCLUDED_TAGS = new Set([
  'HTML', 'BODY', 'HEADER', 'FOOTER', 'NAV', 'MAIN', 'SECTION', 'ARTICLE', 'ASIDE',
  'FORM', 'TABLE', 'THEAD', 'TBODY', 'TFOOT', 'TR', 'TD', 'TH', 'PRE', 'CODE',
  'DIALOG', 'UL', 'OL', 'FIGURE', 'IMG', 'VIDEO', 'CANVAS', 'SVG',
]);
const INV_CTRL_EXCLUDED_ROLES = new Set([
  'dialog', 'alertdialog', 'tooltip', 'menu', 'menubar', 'navigation',
  'banner', 'contentinfo', 'main', 'region', 'complementary', 'status', 'alert',
]);
const INV_CTRL_EXCLUDED_HINT_RE = /(?:tooltip|popover|toast|snackbar|navbar|topbar|header|footer|hero|banner|modal|dialog|drawer|sidebar|code|prism|hljs|syntax|terminal|console|player|video)/i;
const NON_BAR_TAGS = new Set([
  'HTML', 'BODY', 'HEADER', 'NAV', 'FOOTER', 'MAIN', 'SECTION', 'ARTICLE', 'ASIDE',
  'TABLE', 'THEAD', 'TBODY', 'TFOOT', 'TR', 'TD', 'TH',
  'IMG', 'VIDEO', 'CANVAS', 'INPUT', 'TEXTAREA', 'SELECT', 'BUTTON', 'FORM', 'HR',
]);
const INLINE_BAR_TAGS = new Set(['SPAN', 'I', 'EM', 'B', 'DIV']);
const RASTER_EXT_RE = /\.(?:png|jpe?g|webp|gif|avif|bmp|ico)(?:[?#]|$)/i;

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
    // Inverted monochrome selected controls (`data-dl-inv-ctrl="1"`)
    this.invCtrlEls = new Set();
    // Elements marked with reversible `data-dl-pseudo-bar`
    this.pseudoBarEls = new Set();
    this.probedImgs = new WeakSet();
    this.probedBgSvgs = new WeakSet();
    this.probedRemoteImgs = new WeakSet();
    this.probedRemoteBackdrops = new WeakSet();
    this.checkedBackdrops = new WeakSet();
    this.invCtrlState = new WeakMap();
    this.sheetGen = 0;
    this.imgProbeCache = new Map();
    this.loadListenedImgs = new WeakSet();
    this.backdropLoadImgs = new WeakSet();
    this.svgKindCache = new WeakMap();
    this.svgTextCache = new Map(); // absUrl -> svgText | null
    this.svgInFlight = new Map();
    this.probeCount = 0;
    this._gen = 0;

    // Time-sliced work queue & coalesced computed-style UI icon / backdrop scanner
    this.queue = [];
    this.queuedSet = new WeakSet();
    this.queuedSubtreeSet = new WeakSet();
    this.rafId = 0;
    this.uiIconRafId = 0;
    this.pendingUiRoots = new Set();
    this._eagerLogoQueue = [];
    this._eagerLogoRafId = 0;
    this._inlineStyleCache = new Map();
    this.imgObserver = null;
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

  _computeOverlapUnion(bRect, textRects) {
    let ux0 = bRect.right, uy0 = bRect.bottom, ux1 = bRect.left, uy1 = bRect.top;
    for (let i = 0; i < textRects.length; i++) {
      const r = textRects[i];
      const l = Math.max(bRect.left, r.left);
      const t = Math.max(bRect.top, r.top);
      const ri = Math.min(bRect.right, r.right);
      const bo = Math.min(bRect.bottom, r.bottom);
      if (ri > l && bo > t) {
        if (l < ux0) ux0 = l;
        if (t < uy0) uy0 = t;
        if (ri > ux1) ux1 = ri;
        if (bo > uy1) uy1 = bo;
      }
    }
    return ux1 > ux0 && uy1 > uy0 ? [ux0, uy0, ux1, uy1] : null;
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
  }

  setTransformer(transformer, opts = {}) {
    this.restoreAll();
    this.transformer = transformer;
    if (opts.smartIcons !== undefined) this.smartIcons = !!opts.smartIcons;
    if (opts.fetchCss !== undefined) this.fetchCss = opts.fetchCss || null;
    if (opts.probeImage !== undefined) this.probeImage = opts.probeImage || null;
    if (opts.isVeilActive !== undefined) this.isVeilActive = opts.isVeilActive || null;
    if (opts.withoutOwnSheets !== undefined) this.withoutOwnSheets = opts.withoutOwnSheets || null;
    if (opts.onNeedOverlay !== undefined) this.onNeedOverlay = opts.onNeedOverlay || null;
    this._rwOpts = { smartIcons: this.smartIcons };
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
    if (opts.smartIcons !== undefined) this.smartIcons = !!opts.smartIcons;
    if (opts.fetchCss !== undefined) this.fetchCss = opts.fetchCss || null;
    if (opts.probeImage !== undefined) this.probeImage = opts.probeImage || null;
    if (opts.isVeilActive !== undefined) this.isVeilActive = opts.isVeilActive || null;
    if (opts.withoutOwnSheets !== undefined) this.withoutOwnSheets = opts.withoutOwnSheets || null;
    if (opts.onNeedOverlay !== undefined) this.onNeedOverlay = opts.onNeedOverlay || null;
    this._rwOpts = { smartIcons: this.smartIcons };
    this._inlineStyleCache.clear();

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

    const refs = Array.from(this.touchedRefs);
    for (let i = 0; i < refs.length; i++) {
      const ref = refs[i];
      const el = ref.deref();
      if (!el || !el.isConnected) {
        this.touchedRefs.delete(ref);
        continue;
      }
      const smap = this.origStyles.get(el);
      if (smap) {
        const savedAttr = this.lastStyleAttr.get(el);
        const curAttr = el.getAttribute('style') || '';
        if (smap._rawAttr !== undefined && curAttr === savedAttr) {
          const rawAttr = smap._rawAttr;
          const hit = this._inlineStyleCache.get(rawAttr);
          if (hit) {
            el.setAttribute('style', hit.outAttr);
            this.origStyles.set(el, hit.origMap);
            this.lastStyleAttr.set(el, hit.outAttr);
          } else {
            el.setAttribute('style', rawAttr);
            this.origStyles.delete(el);
            this._processInlineStyle(el, true);
            if (!this.origStyles.has(el)) {
              this.lastStyleAttr.set(el, rawAttr);
            }
          }
        } else {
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
    const parentChromeCache = this.smartIcons && len > 4 ? new Map() : null;
    let processed = 0;
    let timedOut = false;

    for (let i = 0; i < len; i++) {
      const el = list[i];
      if (!el || el.nodeType !== 1 || !el.isConnected) continue;
      if (seen) {
        if (seen.has(el)) continue;
        seen.add(el);
      }

      const hasKids = el.childElementCount > 0;
      if (!timedOut && (i & 31) === 31 && performance.now() >= deadline) {
        timedOut = true;
      }
      if (timedOut) {
        this.enqueue(el, hasKids);
        if (onShadowHost && el.shadowRoot) onShadowHost(el.shadowRoot, false);
        continue;
      }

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

      let scheduleUi = tag === 'IMG' || tag === 'SVG' || tag === 'CANVAS';
      if (!scheduleUi && this.smartIcons && el.closest) {
        if (tag === 'BUTTON' || tag === 'A' || tag === 'SUMMARY' || tag === 'LABEL' || tag === 'HEADER' || tag === 'NAV') {
          scheduleUi = true;
        } else if (parentChromeCache && el.parentElement) {
          const par = el.parentElement;
          let pc = parentChromeCache.get(par);
          if (pc === undefined) {
            pc = !!par.closest(UI_CHROME_SELECTOR);
            parentChromeCache.set(par, pc);
          }
          scheduleUi = pc || (el.attributes.length > 1 && el.getAttribute('role') === 'button');
        } else {
          scheduleUi = !!el.closest(UI_CHROME_SELECTOR);
        }
      }

      if (hasKids && typeof el.querySelectorAll === 'function') {
        const desc = el.querySelectorAll(INLINE_SELECTOR);
        for (let j = 0; j < desc.length; j++) {
          const d = desc[j];
          if (seen) {
            if (seen.has(d)) continue;
            seen.add(d);
          }
          if (!timedOut && (j & 31) === 31 && performance.now() >= deadline) timedOut = true;
          if (!timedOut) {
            this.processElement(d);
            processed++;
          } else {
            this.enqueue(d);
          }
        }
        if (this.smartIcons && typeof el.getElementsByTagName === 'function') {
          const imgs = el.getElementsByTagName('img');
          for (let j = 0; j < imgs.length; j++) {
            this.checkImage(imgs[j]);
          }
        }
        if (!scheduleUi && typeof el.querySelector === 'function') {
          scheduleUi = !!((this.smartIcons && el.querySelector(UI_CHROME_SELECTOR)) || el.querySelector('img,svg,canvas'));
        }
      }
      if (scheduleUi) this.scheduleUiIconScan(el);
    }

    if (this.varGraph && this.varGraph.dirty && this.onVarDirty) {
      this.onVarDirty();
    }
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
    let idx = 0;
    const len = this.queue.length;
    while (idx < len && performance.now() - t0 < FRAME_BUDGET_MS) {
      const el = this.queue[idx++];
      this.queuedSet.delete(el);
      const deep = this.queuedSubtreeSet.has(el);
      if (deep) this.queuedSubtreeSet.delete(el);
      if (el.isConnected) {
        this.processElement(el);
        if (deep && el.childElementCount > 0) this.scanRoot(el);
      }
    }
    if (idx < len) {
      this.queue = this.queue.slice(idx);
      this.rafId = requestAnimationFrame(() => this._drainQueue());
    } else {
      this.queue.length = 0;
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

    // 1. Inline `style` attribute (single getAttribute call instead of hasAttribute + getAttribute!)
    const rawStyle = el.getAttribute('style');
    if (rawStyle) {
      this._processInlineStyle(el, false, rawStyle);
    }

    // 2. Legacy HTML color attributes (`bgcolor`, `text`, `color` on body/table/td/tr/font/hr)
    if (LEGACY_COLOR_TAGS.has(tag)) {
      this._processLegacyAttrs(el);
    }

    // 3. Inline SVG presentation attributes (`fill` / `stroke`)
    if (el.namespaceURI === 'http://www.w3.org/2000/svg') {
      this._processSvgElement(el);
    }
  }

  _processLegacyAttrs(el) {
    const tag = el.tagName;
    if (!LEGACY_COLOR_TAGS.has(tag)) return;
    for (let i = 0; i < LEGACY_ATTR_PROPS.length; i++) {
      const [attr, cssProp, role] = LEGACY_ATTR_PROPS[i];
      if (!el.hasAttribute(attr)) continue;
      if (attr === 'color' && tag !== 'FONT' && tag !== 'HR' && tag !== 'BASEFONT') continue;
      const raw = el.getAttribute(attr);
      if (!raw) continue;
      const existing = el.style && el.style.getPropertyValue(cssProp);
      const origMap = this.origStyles.get(el);
      if (existing && (!origMap || !origMap.has(cssProp))) continue;

      let candidate = raw.trim();
      if (/^[0-9a-f]{3,6}$/i.test(candidate)) candidate = '#' + candidate;
      const out = this.transformer.transformCss(candidate, role);
      if (out) {
        this._writeInlineProp(el, cssProp, out, '');
      }
    }
  }

  _processInlineStyle(el, skipTrackedAdd = false, preRawStyle = undefined) {
    const isSvg = el.namespaceURI === 'http://www.w3.org/2000/svg';
    const origMap = this.origStyles.get(el);
    let cacheKey = '';
    if (!origMap && !isSvg && this.onLightEls.size === 0 && this.invCtrlEls.size === 0) {
      const rawAttr = preRawStyle !== undefined ? preRawStyle : (el.getAttribute('style') || '');
      if (!rawAttr) return;
      if (
        rawAttr.length <= 256 &&
        rawAttr.indexOf('--') === -1 &&
        rawAttr.indexOf('var(') === -1
      ) {
        const fc = el.firstChild;
        const hasContent = el.childElementCount > 0 ||
          (fc !== null && fc.nodeType === 3 && fc.data.length > 0 && (fc.data.charCodeAt(0) > 32 || fc.data.trim().length > 0));
        if (hasContent) {
          const hit = this._inlineStyleCache.get(rawAttr);
          if (hit !== undefined) {
            if (hit === null) return;
            el.setAttribute('style', hit.outAttr);
            this.origStyles.set(el, hit.origMap);
            if (!skipTrackedAdd) {
              this.touchedRefs.add(new WeakRef(el));
              this.stats.inlineTouched++;
            }
            this.lastStyleAttr.set(el, hit.outAttr);
            return;
          }
          cacheKey = rawAttr;
        }
      }
    }

    const style = el.style;
    const len = style ? style.length : 0;
    if (len === 0) return;

    // Single pass to snapshot declared properties AND detect rare flags (eliminates 6 DOM calls per element!)
    const props = new Array(len);
    let hasColorOrVar = false;
    let hasBgClip = false;
    let hasMask = false;
    let hasBgOrShadow = false;
    for (let i = 0; i < len; i++) {
      const p = style[i];
      props[i] = p;
      if (p.charCodeAt(0) === 45 && p.charCodeAt(1) === 45) {
        hasColorOrVar = true;
      } else if (PROP_ROLE.has(p)) {
        hasColorOrVar = true;
        if (p === 'background-color' || p === 'background' || p === 'box-shadow' || p === '-webkit-box-shadow') {
          hasBgOrShadow = true;
        }
      } else if (p === 'background-clip' || p === '-webkit-background-clip') {
        hasBgClip = true;
      } else if (p === 'mask-image' || p === '-webkit-mask-image' || p === 'mask' || p === '-webkit-mask') {
        hasMask = true;
      }
    }
    if (!hasColorOrVar) {
      if (cacheKey && this._inlineStyleCache.size < 256) this._inlineStyleCache.set(cacheKey, null);
      return;
    }

    const onVarUse = this._onVarUse;
    const opts = this._rwOpts;
    const isTextClip = hasBgClip &&
      (style.getPropertyValue('background-clip') || style.getPropertyValue('-webkit-background-clip') || '').trim().toLowerCase() === 'text';
    const tagLower = isSvg ? el.tagName.toLowerCase() : '';
    const isSvgText = isSvg && (tagLower === 'text' || tagLower === 'tspan');
    const inSvgMaskOrClip = isSvg && !!(el.closest && el.closest('mask,clipPath'));
    const svgRoot = isSvg ? (el.ownerSVGElement || (tagLower === 'svg' ? el : null)) : null;
    const svgKind = svgRoot ? this._classifySvg(svgRoot) : '';

    let isMaskIcon = false;
    if (!isSvg && hasMask) {
      const maskImg = (
        style.getPropertyValue('mask-image') ||
        style.getPropertyValue('-webkit-mask-image') ||
        style.getPropertyValue('mask') ||
        style.getPropertyValue('-webkit-mask') || ''
      ).trim().toLowerCase();
      if (maskImg && maskImg !== 'none' && maskImg.indexOf('url(') !== -1) {
        isMaskIcon = true;
      }
    }
    const isThinBar = !isSvg && !isMaskIcon && hasBgOrShadow && this._isInlineThinBar(el, style);
    const inLightZone = (this.onLightEls.size > 0 || this.invCtrlEls.size > 0) &&
      !!(el.closest && el.closest('[data-dl-on-light="1"],[data-dl-inv-ctrl="1"]'));

    let svgTextHasLightStrokeHalo = false;
    if (isSvgText) {
      const stVal = origMap?.get('stroke')?.value || style.getPropertyValue('stroke') ||
        this.origSvgAttrs.get(el)?.get('stroke')?.orig || el.getAttribute('stroke') || '';
      const sp = stVal ? parseColor(stVal.trim()) : null;
      if (sp && sp[3] > 0.05) {
        const sLum = relativeLuminance(sp[0], sp[1], sp[2]);
        const sSpread = Math.max(sp[0], sp[1], sp[2]) - Math.min(sp[0], sp[1], sp[2]);
        if (sLum > 0.65 && sSpread < 36) svgTextHasLightStrokeHalo = true;
      }
    }
    let mutated = false;
    let pendingSh = null;

    for (let i = 0; i < len; i++) {
      const prop = props[i];
      if (prop.charCodeAt(0) === 45 && prop.charCodeAt(1) === 45) {
        if (!isShadowVar(prop) && this.varGraph) {
          const val = style.getPropertyValue(prop).trim();
          if (val && mightBeColorVarValue(val)) {
            const mask = this.varGraph.roles.get(prop) || (ROLE.BG | ROLE.TEXT | ROLE.BORDER);
            this._writeInlineShadowVars(el, prop, val, mask, opts);
            mutated = true;
          }
        }
        continue;
      }

      const role = PROP_ROLE.get(prop);
      if (!role) continue;

      const curVal = style.getPropertyValue(prop);
      if (curVal === '') {
        const sh = INLINE_LONGHAND_TO_SH.get(prop);
        if (sh) {
          if (!pendingSh) pendingSh = new Set();
          pendingSh.add(sh);
        }
        continue;
      }

      const prevRec = origMap ? origMap.get(prop) : undefined;
      if (prevRec && prevRec.written === curVal) continue;

      const curPrio = style.getPropertyPriority(prop);

      if (inSvgMaskOrClip && (prop === 'fill' || prop === 'stroke')) continue;
      if (inLightZone && (prop === 'color' || prop === 'fill' || prop === 'stroke')) continue;

      if (isSvg && (prop === 'fill' || prop === 'stroke') && curVal.indexOf('var(') === -1) {
        const lc = curVal.trim().toLowerCase();
        if (lc === 'none' || lc === 'transparent' || lc === 'currentcolor' || lc.startsWith('url(')) continue;
        const parsed = parseColor(lc);
        if (parsed) {
          const svgRole = this._classifySvgColorRole(el, prop, parsed, svgKind, svgRoot, svgTextHasLightStrokeHalo);
          if (!svgRole) continue;
          const out = svgRole === 'ELEVATED'
            ? this.transformer.elevatedCss
            : this.transformer.transformCss(lc, svgRole);
          if (out && out !== curVal) {
            this._writeInlineProp(el, prop, out, curPrio, curVal, curPrio, true);
            mutated = true;
          }
          continue;
        }
      }

      let effRole = isTextClip && (prop === 'background-image' || prop === 'background') ? ROLE.TEXT : role;
      if (isMaskIcon && (prop === 'background-color' || prop === 'background')) {
        effRole = ROLE.TEXT;
      } else if (isThinBar && (prop === 'background-color' || prop === 'background')) {
        const bp = parseColor(curVal.trim());
        if (bp && bp[3] > 0.25) {
          const bLum = relativeLuminance(bp[0], bp[1], bp[2]);
          const bSpread = Math.max(bp[0], bp[1], bp[2]) - Math.min(bp[0], bp[1], bp[2]);
          if (bLum < 0.18 && bSpread < 45) effRole = ROLE.TEXT;
        }
      } else if (isThinBar && (prop === 'box-shadow' || prop === '-webkit-box-shadow') && this._isStackedDarkBarShadow(curVal)) {
        effRole = ROLE.TEXT;
      }
      if (svgTextHasLightStrokeHalo && prop === 'stroke') {
        effRole = ROLE.BG;
      } else if (svgTextHasLightStrokeHalo && prop === 'fill') {
        const fp = parseColor(curVal.trim());
        if (fp && relativeLuminance(fp[0], fp[1], fp[2]) > 0.72 && (Math.max(fp[0], fp[1], fp[2]) - Math.min(fp[0], fp[1], fp[2])) < 32) {
          effRole = ROLE.BG;
        }
      }
      const res = prop === 'text-shadow'
        ? rewriteTextShadow(curVal, this.transformer, onVarUse, opts)
        : rewriteCssValue(curVal, effRole, this.transformer, onVarUse, opts);
      if (res.changed && res.value !== curVal) {
        this._writeInlineProp(el, prop, res.value, curPrio, curVal, curPrio, true);
        mutated = true;
      }
    }

    if (pendingSh) {
      for (const sh of pendingSh) {
        const shVal = style.getPropertyValue(sh);
        if (!shVal || shVal.indexOf('var(') === -1) continue;
        const prevRec = origMap ? origMap.get(sh) : undefined;
        if (prevRec && prevRec.written === shVal) continue;
        const role = PROP_ROLE.get(sh);
        if (!role) continue;
        const effShRole = (isMaskIcon || isTextClip) && sh === 'background' ? ROLE.TEXT : role;
        const shPrio = style.getPropertyPriority(sh);
        const res = rewriteCssValue(shVal, effShRole, this.transformer, onVarUse, opts);
        if (res.changed && res.value !== shVal) {
          this._writeInlineProp(el, sh, res.value, shPrio, shVal, shPrio, true);
          mutated = true;
        }
      }
    }

    if (mutated) {
      const outAttr = el.getAttribute('style') || '';
      this.lastStyleAttr.set(el, outAttr);
      if (cacheKey && !hasBgClip && !hasMask && !isThinBar && this._inlineStyleCache.size < 256) {
        const elMap = this.origStyles.get(el);
        if (elMap) {
          elMap._shared = true;
          elMap._rawAttr = cacheKey;
          this._inlineStyleCache.set(cacheKey, { outAttr, origMap: elMap });
        }
      }
    } else if (cacheKey && !hasBgClip && !hasMask && !isThinBar && this._inlineStyleCache.size < 256) {
      this._inlineStyleCache.set(cacheKey, null);
    }
  }

  _isInlineThinBar(el, style) {
    if (!el || NON_BAR_TAGS.has(el.tagName)) return false;
    if (el.childElementCount > 0) return false;
    if (el.textContent && el.textContent.trim().length > 0) return false;

    const parsePx = (v) => {
      if (!v) return 0;
      const m = v.trim().match(/^(\d*\.?\d+)px$/i);
      return m ? parseFloat(m[1]) : 0;
    };
    const wInline = parsePx(style.getPropertyValue('width'));
    const hInline = parsePx(style.getPropertyValue('height'));
    const w = wInline || (el.offsetWidth > 0 ? el.offsetWidth : 0);
    const h = hInline || (el.offsetHeight > 0 ? el.offsetHeight : 0);

    // Thin horizontal bar (e.g. 18x2px hamburger stroke) or vertical bar (2x18px close/plus stroke)
    if (h >= 1 && h <= 4.5) {
      if (w >= 4 && w <= 44) return true;
      if (w === 0 && hInline > 0 && INLINE_BAR_TAGS.has(el.tagName)) return true;
    }
    if (w >= 1 && w <= 4.5 && h >= 4 && h <= 44) return true;
    return false;
  }

  _isStackedDarkBarShadow(val) {
    if (!val || /\binset\b/i.test(val)) return false;
    // Detect zero-blur stacked bar shadows like `0 6px 0 #111, 0 -6px 0 #111` (single-element CSS hamburger)
    const layers = val.split(',');
    let foundDark = false;
    for (let i = 0; i < layers.length; i++) {
      const layer = layers[i].trim();
      if (!layer) continue;
      const nums = layer.match(/(?:^|\s)(-?\d*\.?\d+)(?:px|em|rem)?(?=\s|$)/g);
      if (nums && nums.length >= 3) {
        const blur = Math.abs(parseFloat(nums[2]));
        if (blur > 1) return false;
      }
      const colMatch = layer.match(/(#[0-9a-f]{3,8}|rgba?\([^)]+\)|hsla?\([^)]+\)|\b[a-z]+\b)$/i) ||
        layer.match(/^(#[0-9a-f]{3,8}|rgba?\([^)]+\)|hsla?\([^)]+\))/i);
      if (colMatch) {
        const p = parseColor(colMatch[1].trim());
        if (p && p[3] > 0.25) {
          const lum = relativeLuminance(p[0], p[1], p[2]);
          const spread = Math.max(p[0], p[1], p[2]) - Math.min(p[0], p[1], p[2]);
          if (lum < 0.18 && spread < 45) foundDark = true;
        }
      }
    }
    return foundDark;
  }

  _writeInlineShadowVars(el, prop, rawVal, mask, opts) {
    for (let i = 0; i < ALL_ROLE_BITS.length; i++) {
      const r = ALL_ROLE_BITS[i];
      if ((mask & r) === 0) continue;
      const out = transformCustomPropValue(rawVal, r, this.transformer, null, opts);
      if (out !== null) {
        this._writeInlineProp(el, shadowVarName(prop, r), out, '');
      }
    }
  }

  _writeInlineProp(el, prop, newVal, newPrio, origVal = undefined, origPrio = undefined, deferAttrSync = false) {
    let map = this.origStyles.get(el);
    if (!map) {
      map = new Map();
      this.origStyles.set(el, map);
      this.touchedRefs.add(new WeakRef(el));
      this.stats.inlineTouched++;
    } else if (map._shared) {
      map = new Map(map);
      this.origStyles.set(el, map);
    }
    if (!map.has(prop)) {
      map.set(prop, {
        value: origVal !== undefined ? origVal : el.style.getPropertyValue(prop),
        priority: origPrio !== undefined ? origPrio : el.style.getPropertyPriority(prop),
        written: '',
      });
    } else if (origVal !== undefined) {
      const rec = map.get(prop);
      rec.value = origVal;
      rec.priority = origPrio;
    }
    el.style.setProperty(prop, newVal, newPrio);
    map.get(prop).written = el.style.getPropertyValue(prop);
    if (!deferAttrSync) {
      this.lastStyleAttr.set(el, el.getAttribute('style') || '');
    }
  }

  _getSvgRenderedSize(svgRoot) {
    if (!svgRoot) return { w: 0, h: 0 };
    // Check explicit numeric HTML width/height attributes first to avoid forcing a synchronous layout reflow!
    const wAttr = (svgRoot.getAttribute('width') || '').trim();
    const hAttr = (svgRoot.getAttribute('height') || '').trim();
    const aw = wAttr && !wAttr.endsWith('%') ? parseFloat(wAttr) : 0;
    const ah = hAttr && !hAttr.endsWith('%') ? parseFloat(hAttr) : 0;
    if (aw > 0 && ah > 0) return { w: aw, h: ah };
    const rect = svgRoot.getBoundingClientRect ? svgRoot.getBoundingClientRect() : null;
    if (rect && rect.width > 0 && rect.height > 0) {
      return { w: rect.width, h: rect.height };
    }
    const vb = svgRoot.viewBox && svgRoot.viewBox.baseVal;
    if (vb && vb.width > 0 && vb.height > 0) return { w: vb.width, h: vb.height };
    return { w: 0, h: 0 };
  }

  _getSvgCoordSize(svgRoot) {
    if (!svgRoot) return { w: 0, h: 0 };
    const vb = svgRoot.viewBox && svgRoot.viewBox.baseVal;
    if (vb && vb.width > 0 && vb.height > 0) return { w: vb.width, h: vb.height };
    const wAttr = (svgRoot.getAttribute('width') || '').trim();
    const hAttr = (svgRoot.getAttribute('height') || '').trim();
    const aw = wAttr && !wAttr.endsWith('%') ? parseFloat(wAttr) : 0;
    const ah = hAttr && !hAttr.endsWith('%') ? parseFloat(hAttr) : 0;
    if (aw > 0 && ah > 0) return { w: aw, h: ah };
    const rect = svgRoot.getBoundingClientRect ? svgRoot.getBoundingClientRect() : null;
    if (rect && rect.width > 0 && rect.height > 0) return { w: rect.width, h: rect.height };
    return { w: 0, h: 0 };
  }

  _classifySvg(svgRoot) {
    if (!svgRoot) return 'icon';
    const childCount = svgRoot.childElementCount || 0;
    const cached = this.svgKindCache.get(svgRoot);
    if (cached && cached.count === childCount && childCount > 0) {
      return cached.kind;
    }

    const { w, h } = this._getSvgRenderedSize(svgRoot);
    const hasMarker = !!svgRoot.querySelector('marker');
    const hasForeign = !!svgRoot.querySelector('foreignObject');
    const isTinyIcon = w > 0 && h > 0 && w <= 64 && h <= 64 && !hasMarker && !hasForeign;

    let kind = 'icon';
    if (!isTinyIcon) {
      const hintStr =
        (svgRoot.getAttribute('class') || '') + ' ' +
        (svgRoot.id || '') + ' ' +
        (svgRoot.getAttribute('aria-roledescription') || '');
      const isGraphicDoc = (svgRoot.getAttribute('role') || '').toLowerCase() === 'graphics-document';
      const textCount = svgRoot.querySelectorAll('text').length;

      if (
        hasMarker ||
        hasForeign ||
        isGraphicDoc ||
        textCount >= 3 ||
        (textCount >= 2 && !!svgRoot.querySelector('rect,line,polyline,polygon')) ||
        (DIAGRAM_HINT_RE.test(hintStr) && (textCount > 0 || w > 80 || h > 80))
      ) {
        kind = 'diagram';
      } else if (w > 240 && h > 180) {
        const shapes = svgRoot.querySelectorAll('[fill],[stroke]');
        if (shapes.length > 25) {
          const chromaColors = new Set();
          for (let i = 0; i < Math.min(shapes.length, 60); i++) {
            const f = shapes[i].getAttribute('fill');
            if (!f || f === 'none' || f === 'currentColor' || f.startsWith('url(')) continue;
            const p = parseColor(f);
            if (p) {
              const spread = Math.max(p[0], p[1], p[2]) - Math.min(p[0], p[1], p[2]);
              if (spread > 28) chromaColors.add((p[0] >> 4) + ',' + (p[1] >> 4) + ',' + (p[2] >> 4));
              if (chromaColors.size >= 5) {
                kind = 'illustration';
                break;
              }
            }
          }
        }
      }
    }

    if (childCount > 0) {
      this.svgKindCache.set(svgRoot, { kind, count: childCount });
    }
    return kind;
  }

  _isBackdropShape(el, svgRoot) {
    const tagLower = el.tagName.toLowerCase();
    const { w: sw, h: sh } = this._getSvgCoordSize(svgRoot);

    if (tagLower === 'rect') {
      const wAttr = (el.getAttribute('width') || '').trim();
      const hAttr = (el.getAttribute('height') || '').trim();
      if (wAttr.endsWith('%') && hAttr.endsWith('%')) {
        return parseFloat(wAttr) >= 85 && parseFloat(hAttr) >= 85;
      }
      const rw = parseFloat(wAttr);
      const rh = parseFloat(hAttr);
      if (rw > 0 && rh > 0) {
        if (sw > 0 && sh > 0) return rw >= sw * 0.72 && rh >= sh * 0.72;
        return rw >= 200 && rh >= 120;
      }
      return false;
    }

    if (tagLower === 'polygon') {
      // Graphviz full-canvas backdrop (<polygon fill="white" stroke="none" points="..."/>)
      const st = (el.getAttribute('stroke') || '').trim().toLowerCase();
      if (st && st !== 'none' && st !== 'transparent') return false;
      const pts = (el.getAttribute('points') || '').trim();
      if (!pts) return false;
      const nums = pts.match(/-?\d*\.?\d+(?:e[+-]?\d+)?/gi);
      if (!nums || nums.length < 6) return false;
      let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
      for (let i = 0; i + 1 < nums.length; i += 2) {
        const x = parseFloat(nums[i]);
        const y = parseFloat(nums[i + 1]);
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
      const pw = maxX - minX;
      const ph = maxY - minY;
      if (sw > 0 && sh > 0) return pw >= sw * 0.72 && ph >= sh * 0.72;
      return pw >= 200 && ph >= 120;
    }

    return false;
  }

  _classifySvgColorRole(el, attr, parsed, svgKind, svgRoot, hadLightStrokeHalo) {
    const tagLower = el.tagName.toLowerCase();
    const isText = tagLower === 'text' || tagLower === 'tspan';
    const isTextGroup = tagLower === 'g' &&
      !el.querySelector('path,circle,rect,polygon,ellipse,line,polyline') && !!el.querySelector('text');
    const inMarker = tagLower === 'marker' || !!(el.closest && el.closest('marker'));
    // Shapes inside SVG <symbol> sprite sheets are standalone UI icons regardless of sprite sheet size!
    const effKind = (el.closest && el.closest('symbol')) ? 'icon' : svgKind;

    const lum = relativeLuminance(parsed[0], parsed[1], parsed[2]);
    const spread = Math.max(parsed[0], parsed[1], parsed[2]) - Math.min(parsed[0], parsed[1], parsed[2]);
    const isDarkNeutral = (lum < 0.22 && spread < 45) || (lum < 0.065 && spread < 110);
    const isLightNeutral = lum > 0.75 && spread < 30;
    const isVeryLightPastel = lum > 0.78 && spread < 65;

    // 1. SVG text & white text-knockout halos (safe across ALL SVG kinds including illustrations)
    if (isText || isTextGroup) {
      if (attr === 'stroke' && lum > 0.65 && spread < 36) return ROLE.BG;
      if (isText && attr === 'fill' && hadLightStrokeHalo && lum > 0.72 && spread < 32) return ROLE.BG;
      if (attr === 'fill') {
        if (effKind === 'diagram' && lum < 0.28) return ROLE.TEXT;
        if ((lum < 0.25 && spread < 45) || (lum < 0.08 && spread < 110)) return ROLE.TEXT;
      }
      return 0;
    }

    // 2. Preserve complex colorful artistic illustrations untouched
    if (effKind === 'illustration') return 0;

    // 3. Arrowheads & markers inside <defs><marker>
    if (inMarker) {
      return isDarkNeutral ? ROLE.TEXT : 0;
    }

    // 4. Charts, flowcharts & diagrams (Mermaid / D3 / Recharts / Plotly / Excalidraw / Graphviz)
    if (effKind === 'diagram') {
      if (attr === 'fill') {
        if ((tagLower === 'rect' || tagLower === 'polygon') && isLightNeutral && this._isBackdropShape(el, svgRoot)) {
          return ROLE.BG;
        }
        const isBoxCandidate =
          tagLower === 'rect' ||
          tagLower === 'polygon' ||
          tagLower === 'ellipse' ||
          (tagLower === 'circle' && parseFloat(el.getAttribute('r') || '0') > 14) ||
          (tagLower === 'path' && (NODE_BOX_CLASS_RE.test(el.getAttribute('class') || '') || /[zZ]\s*$/.test(el.getAttribute('d') || '')));
        if (isBoxCandidate) {
          if (isLightNeutral) return lum > 0.94 ? 'ELEVATED' : ROLE.BG;
          if (isVeryLightPastel) return ROLE.BG;
        }
        // Small dark neutral chart markers (scatter dots, OpenAI markers, small polygons, arrowhead paths)
        const isSmallDot =
          (tagLower === 'circle' && parseFloat(el.getAttribute('r') || '0') <= 14) ||
          (tagLower === 'ellipse' && parseFloat(el.getAttribute('rx') || '0') <= 14 && parseFloat(el.getAttribute('ry') || '0') <= 14) ||
          tagLower === 'polygon' ||
          (tagLower === 'rect' && parseFloat(el.getAttribute('width') || '99') <= 20 && parseFloat(el.getAttribute('height') || '99') <= 20) ||
          (tagLower === 'path' && ((el.getAttribute('d') || '').length <= 140 || MARKER_DOT_CLASS_RE.test(el.getAttribute('class') || '')));
        if (isSmallDot && isDarkNeutral) return ROLE.TEXT;
        // Inherited dark fill on <g> or <svg> wrapping chart labels/ticks
        if ((tagLower === 'g' || tagLower === 'svg') && isDarkNeutral && (el.querySelector('text') || !el.querySelector('rect,circle,ellipse,polygon'))) {
          return ROLE.TEXT;
        }
        return 0;
      }

      if (attr === 'stroke') {
        if (tagLower === 'line' || tagLower === 'polyline' || tagLower === 'path' || tagLower === 'g' || tagLower === 'svg') {
          if (isDarkNeutral) return ROLE.TEXT;
          if (lum > 0.65 && spread < 30) return ROLE.BORDER;
          return 0;
        }
        if (tagLower === 'rect' || tagLower === 'polygon' || tagLower === 'ellipse' || tagLower === 'circle') {
          const f = (el.getAttribute('fill') || '').trim().toLowerCase();
          const isHollowDot = (tagLower === 'circle' || tagLower === 'ellipse') &&
            (!f || f === 'none') &&
            parseFloat(el.getAttribute('r') || el.getAttribute('rx') || '99') <= 14;
          if (isHollowDot && isDarkNeutral) return ROLE.TEXT;
          if (isDarkNeutral || (lum > 0.65 && spread < 30)) return ROLE.BORDER;
        }
        return 0;
      }
      return 0;
    }

    // 5. Simple icons & monochrome/dark brand wordmark SVGs
    if (tagLower === 'rect' && attr === 'fill' && isLightNeutral && this._isBackdropShape(el, svgRoot)) {
      const { w, h } = this._getSvgRenderedSize(svgRoot);
      if (w > 64 || h > 64) return ROLE.BG;
      return 0;
    }
    if (isDarkNeutral) return ROLE.TEXT;
    return 0;
  }

  _setSvgAttr(el, attr, out, origVal) {
    let map = this.origSvgAttrs.get(el);
    if (!map) {
      map = new Map();
      this.origSvgAttrs.set(el, map);
      this.touchedRefs.add(new WeakRef(el));
    }
    const existing = map.get(attr);
    if (!existing) {
      map.set(attr, { orig: origVal, written: out });
    } else if (existing.written === origVal) {
      // Re-theming our own written value: preserve true original attribute!
      existing.written = out;
    } else {
      existing.orig = origVal;
      existing.written = out;
    }
    el.setAttribute(attr, out);
  }

  _hasAncestorSvgFill(el, svgRoot) {
    let cur = el.parentElement;
    while (cur && cur.namespaceURI === 'http://www.w3.org/2000/svg') {
      if (cur.hasAttribute('fill') || (cur.style && cur.style.fill)) return true;
      if (cur === svgRoot) break;
      cur = cur.parentElement;
    }
    return false;
  }

  _svgHasExplicitPaint(svgEl) {
    const painted = svgEl.querySelectorAll('[fill],[stroke]');
    for (let i = 0; i < painted.length; i++) {
      const n = painted[i];
      if (n.closest && n.closest('clipPath,mask')) continue;
      for (const a of ['fill', 'stroke']) {
        const v = (n.getAttribute(a) || '').trim().toLowerCase();
        if (v && v !== 'none' && v !== 'transparent' && v !== 'currentcolor') return true;
      }
    }
    return false;
  }

  _processSvgElement(el) {
    // Never alter geometry inside SVG <mask> or <clipPath>, and never re-lift SVGs already
    // sitting inside light zones (`data-dl-on-light="1"` or `data-dl-inv-ctrl="1"`).
    if (el.closest && el.closest('mask,clipPath,[data-dl-on-light="1"],[data-dl-inv-ctrl="1"]')) return;

    const tagLower = el.tagName.toLowerCase();

    // SVG `color` presentation attribute (`<svg color="#000"><path fill="currentColor"/></svg>`)
    if (el.hasAttribute('color')) {
      const curCol = el.getAttribute('color');
      const map = this.origSvgAttrs.get(el);
      if (curCol && (!map || map.get('color')?.written !== curCol)) {
        const outCol = this.transformer.transformCss(curCol.trim(), ROLE.TEXT);
        if (outCol && outCol !== curCol) this._setSvgAttr(el, 'color', outCol, curCol);
      }
    }

    // Rescue small attribute-less monochrome black `<svg>` icons (including `<use>` sprites and Material/Figma
    // exports with `fill="none"` bounding boxes or `<clipPath>` rects — default SVG fill is black!).
    // SVG `fill` presentation attribute has lower specificity than ANY author CSS rule.
    if (tagLower === 'svg' && this.smartIcons && !el.hasAttribute('fill') && !el.hasAttribute('stroke')) {
      const prev = this.origSvgAttrs.get(el);
      if (!prev || !prev.has('fill')) {
        if (
          el.childElementCount > 0 &&
          el.childElementCount <= 24 &&
          !el.querySelector('style,linearGradient,radialGradient,image,marker,foreignObject') &&
          !this._svgHasExplicitPaint(el) &&
          el.querySelector('path,circle,rect,polygon,polyline,ellipse,line,text,use')
        ) {
          this._setSvgAttr(el, 'fill', 'currentColor', null);
        }
      }
      return;
    }

    // SVG filter halo (<feFlood flood-color="#ffffff"> / <feDropShadow flood-color="#ffffff">)
    if ((tagLower === 'feflood' || tagLower === 'fedropshadow') && el.hasAttribute('flood-color')) {
      const cur = el.getAttribute('flood-color');
      const map = this.origSvgAttrs.get(el);
      if (cur && (!map || map.get('flood-color')?.written !== cur)) {
        const parsed = parseColor(cur.trim().toLowerCase());
        if (parsed) {
          const lum = relativeLuminance(parsed[0], parsed[1], parsed[2]);
          const spread = Math.max(parsed[0], parsed[1], parsed[2]) - Math.min(parsed[0], parsed[1], parsed[2]);
          if (lum > 0.72 && spread < 28) {
            const out = this.transformer.transformCss(cur.trim(), ROLE.BG);
            if (out && out !== cur) this._setSvgAttr(el, 'flood-color', out, cur);
          }
        }
      }
      return;
    }

    // Rescue default-black arrowhead shapes inside `<defs><marker>` that lack explicit `fill`/`stroke`!
    if (tagLower === 'marker') {
      const markerHasPaint = el.hasAttribute('fill') || el.hasAttribute('stroke') ||
        !!(el.style && (el.style.fill || el.style.stroke));
      if (!markerHasPaint) {
        const shapes = el.querySelectorAll('path,polygon,circle,rect,polyline,line');
        for (let i = 0; i < shapes.length; i++) {
          const sh = shapes[i];
          const prev = this.origSvgAttrs.get(sh);
          if (prev && prev.has('fill')) continue;
          if (!sh.hasAttribute('fill') && !sh.hasAttribute('stroke') &&
              !(sh.style && (sh.style.fill || sh.style.stroke))) {
            this._setSvgAttr(sh, 'fill', this.transformer.textCss, null);
          }
        }
      }
    }

    const isText = tagLower === 'text' || tagLower === 'tspan';
    const isTextGroup = tagLower === 'g' &&
      !el.querySelector('path,circle,rect,polygon,ellipse,line,polyline') && !!el.querySelector('text');

    const svgRoot = el.ownerSVGElement || (tagLower === 'svg' ? el : null);
    const svgKind = this._classifySvg(svgRoot);

    // Detect light neutral text-knockout halo (`stroke="#ffffff"` with `paint-order="stroke"` or cloned halo <text>/<tspan>)
    let hadLightStrokeHalo = false;
    if (isText || isTextGroup) {
      const origStroke = this.origSvgAttrs.get(el)?.get('stroke')?.orig ??
        this.origStyles.get(el)?.get('stroke')?.value ??
        el.getAttribute('stroke') ??
        (el.style && el.style.stroke);
      if (origStroke) {
        const sp = parseColor(origStroke.trim().toLowerCase());
        if (sp && sp[3] > 0.05) {
          const sLum = relativeLuminance(sp[0], sp[1], sp[2]);
          const sSpread = Math.max(sp[0], sp[1], sp[2]) - Math.min(sp[0], sp[1], sp[2]);
          if (sLum > 0.65 && sSpread < 36) hadLightStrokeHalo = true;
        }
      }
    }

    // Process `stroke` before `fill` so text knockout halos resolve cleanly
    for (const attr of ['stroke', 'fill']) {
      if (!el.hasAttribute(attr)) continue;
      const cur = el.getAttribute(attr);
      if (!cur) continue;
      const lc = cur.trim().toLowerCase();
      if (lc === 'none' || lc === 'transparent' || lc === 'currentcolor' || lc.startsWith('url(')) continue;

      const map = this.origSvgAttrs.get(el);
      if (map && map.get(attr)?.written === cur) continue;

      const parsed = parseColor(lc);
      if (!parsed) continue;

      const targetRole = this._classifySvgColorRole(el, attr, parsed, svgKind, svgRoot, hadLightStrokeHalo);
      if (!targetRole) continue;
      const out = targetRole === 'ELEVATED'
        ? this.transformer.elevatedCss
        : this.transformer.transformCss(lc, targetRole);
      if (!out || out === cur) continue;

      this._setSvgAttr(el, attr, out, cur);
    }

    // Rescue `<text>` that relies on default SVG black fill (either with white halo OR inside any chart/diagram SVG)!
    // Lower specificity than author CSS rules, and 100% reversible (`orig: null`).
    if (
      (isText && hadLightStrokeHalo || (tagLower === 'text' && svgKind === 'diagram')) &&
      !el.hasAttribute('fill') &&
      !(el.style && el.style.fill)
    ) {
      const prev = this.origSvgAttrs.get(el);
      if (!prev || !prev.has('fill')) {
        const nextEl = el.nextElementSibling;
        const isDuplicateHalo = !!(
          hadLightStrokeHalo &&
          nextEl &&
          nextEl.tagName.toLowerCase() === tagLower &&
          nextEl.textContent === el.textContent &&
          !(el.getAttribute('paint-order') || '').includes('stroke')
        );
        if (!isDuplicateHalo && (hadLightStrokeHalo || !this._hasAncestorSvgFill(el, svgRoot))) {
          this._setSvgAttr(el, 'fill', this.transformer.textCss, null);
        }
      }
    }
  }

  /**
   * Smart, ultra-cheap monochrome dark logo/icon detection for `<img>`.
   * Zero CORS network re-fetches; inspects data-URI SVGs purely as text, and uses a tiny
   * 16x16 idle IntersectionObserver probe strictly for small transparent logos/icons.
   */
  scanImages(root) {
    const imgs = root.querySelectorAll('img');
    if (!imgs.length) return;
    for (let i = 0; i < imgs.length; i++) {
      this.checkImage(imgs[i]);
    }
  }

  _attachImgLoadListener(img) {
    if (!img || this.loadListenedImgs.has(img)) return;
    this.loadListenedImgs.add(img);
    img.addEventListener('load', () => {
      if (img.isConnected && !this.probedImgs.has(img)) {
        this._scheduleLogoProbe(img);
      }
    }, { once: true });
  }

  checkImage(img) {
    if (!this.smartIcons || !img || this.probedImgs.has(img)) return;
    const src = img.currentSrc || img.getAttribute('src') || '';
    const hasSrcset = !!(img.getAttribute('srcset') || (img.parentElement && img.parentElement.tagName === 'PICTURE'));

    if (!src && !hasSrcset) {
      // Lazy JS-hydrated image whose src/srcset will be assigned shortly
      this._attachImgLoadListener(img);
      return;
    }

    // Fast path 1: skip obvious photographic formats unless srcset/<picture> may pick PNG/SVG
    if (src && !hasSrcset && /\.(?:jpe?g|avif|bmp)(?:[?#]|$)/i.test(src)) {
      this.probedImgs.add(img);
      return;
    }

    // Fast path 2: inline data:image/svg+xml inspected without any canvas decode!
    if (src && /^data:image\/svg\+xml/i.test(src) && src.length < 8192) {
      this.probedImgs.add(img);
      if (this._isDarkMonochromeSvgDataUri(src)) {
        this._markInverted(img);
      }
      return;
    }

    // Fast path 3: eager probe for navbar logos & small UI icons inside buttons/headers (zero flash!)
    if (this.probeCount >= MAX_LOGO_PROBES) return;
    if (!img.complete || img.naturalWidth === 0) {
      // Lazy-loaded (`loading="lazy"`) or in-flight image: wait for load event without burning probedImgs!
      this._attachImgLoadListener(img);
      return;
    }
    // Use HTML attributes / naturalWidth (zero forced layout during init!)
    const attrW = parseInt(img.getAttribute('width') || '', 10) || 0;
    const attrH = parseInt(img.getAttribute('height') || '', 10) || 0;
    const iw = attrW || img.naturalWidth;
    const ih = attrH || img.naturalHeight;
    const isSmallUiIcon = (iw > 0 && ih > 0 && iw <= 48 && ih <= 48) ||
      (/\.svg(?:[?#]|$)/i.test(src) && iw <= 64 && ih <= 64);
    const queued = this.probeCount + this._eagerLogoQueue.length;
    if (queued < EAGER_LOGO_PROBES || (isSmallUiIcon && queued < EAGER_LOGO_PROBES + 16)) {
      // Coalesce eager logo probes into the immediate pre-paint rAF (zero flash AND zero synchronous canvas/layout in activate!)
      this._eagerLogoQueue.push(img);
      if (!this._eagerLogoRafId) {
        const sched = typeof requestAnimationFrame === 'function' ? requestAnimationFrame : (fn) => setTimeout(fn, 0);
        this._eagerLogoRafId = sched(() => this._flushEagerLogos());
      }
      return;
    }
    if (typeof IntersectionObserver !== 'undefined') {
      if (!this.imgObserver) {
        this.imgObserver = new IntersectionObserver((entries) => {
          for (let i = 0; i < entries.length; i++) {
            if (!entries[i].isIntersecting) continue;
            const target = entries[i].target;
            this.imgObserver.unobserve(target);
            this._scheduleLogoProbe(target);
          }
        }, { rootMargin: '120px' });
      }
      this.imgObserver.observe(img);
    } else {
      this._scheduleLogoProbe(img);
    }
  }

  _isDarkMonochromeSvgText(svgText, symbolId = '') {
    if (!svgText || typeof svgText !== 'string') return false;
    let slice = svgText;
    if (symbolId) {
      const escaped = symbolId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const idRe = new RegExp(`<([a-z][\\w:-]*)\\b[^>]*\\bid\\s*=\\s*["']${escaped}["'][^>]*>`, 'i');
      const m = idRe.exec(svgText);
      if (!m) return false;
      const tag = m[1];
      const start = m.index;
      if (m[0].endsWith('/>')) {
        slice = m[0];
      } else {
        const closeTag = `</${tag}>`;
        const closeIdx = svgText.toLowerCase().indexOf(closeTag.toLowerCase(), start + m[0].length);
        slice = closeIdx !== -1 ? svgText.slice(start, closeIdx + closeTag.length) : svgText.slice(start, start + 4096);
      }
    }

    if (!/<(?:svg|symbol|path|rect|circle|ellipse|line|polyline|polygon|g)\b/i.test(slice)) return false;
    if (/<image\b/i.test(slice)) return false;

    // Strip <clipPath> and <mask> blocks so white Figma clipPath rects never fool monochrome detection
    const clean = slice
      .replace(/<clipPath\b[\s\S]*?<\/clipPath>/gi, '')
      .replace(/<mask\b[\s\S]*?<\/mask>/gi, '');

    const matches = clean.matchAll(/\b(?:fill|stroke|stop-color)\s*[:=]\s*["']?([^"';>)\n]+)/gi);
    let total = 0;
    let dark = 0;
    for (const m of matches) {
      const v = m[1].trim().toLowerCase();
      if (!v || v === 'none' || v === 'transparent' || v === 'inherit' || v.startsWith('url(')) continue;
      if (v === 'currentcolor') {
        // Inside isolated external <img> / background-image SVGs, currentColor resolves to black
        if (!symbolId) { total++; dark++; }
        continue;
      }
      const p = parseColor(v);
      if (!p || p[3] <= 0.05) continue;
      const lum = relativeLuminance(p[0], p[1], p[2]);
      const spread = Math.max(p[0], p[1], p[2]) - Math.min(p[0], p[1], p[2]);
      // Any vivid color (flags, badges, colorful icons) or already-light ink -> NEVER invert!
      if (spread > 92 || (spread > 44 && lum > 0.08) || lum > 0.35) return false;
      total++;
      if ((lum < 0.22 && spread < 45) || (lum < 0.065 && spread < 110)) dark++;
    }

    // No explicit fill/stroke in SVG defaults to solid black!
    if (total === 0) return /<(?:path|circle|rect|polygon|polyline|line|ellipse|text)\b/i.test(clean);
    return dark > 0 && dark === total;
  }

  _isDarkMonochromeSvgDataUri(src) {
    const comma = src.indexOf(',');
    if (comma === -1) return false;
    const meta = src.slice(0, comma);
    const payload = src.slice(comma + 1);
    let text;
    try {
      text = /;base64$/i.test(meta) ? atob(payload) : decodeURIComponent(payload);
    } catch {
      return false;
    }
    return this._isDarkMonochromeSvgText(text, '');
  }

  async _fetchSvgText(rawUrl) {
    if (!rawUrl) return null;
    let absUrl = rawUrl;
    try {
      const base = (typeof document !== 'undefined' && document.baseURI) || undefined;
      absUrl = new URL(rawUrl, base).href;
    } catch {
      return null;
    }
    if (!/^https?:\/\//i.test(absUrl)) return null;
    if (this.svgTextCache.has(absUrl)) return this.svgTextCache.get(absUrl);
    if (this.svgInFlight.has(absUrl)) return this.svgInFlight.get(absUrl);

    const task = (async () => {
      let text = null;
      if (this.fetchCss) {
        try {
          const resp = await this.fetchCss(absUrl, '');
          if (typeof resp === 'string') text = resp;
          else if (resp && typeof resp.css === 'string') text = resp.css;
        } catch {}
      }
      if (text === null && typeof fetch === 'function') {
        try {
          const r = await fetch(absUrl, { mode: 'cors', credentials: 'omit' });
          if (r.ok) {
            const ct = (r.headers && r.headers.get && r.headers.get('content-type')) || '';
            if (!ct || /svg|xml|text/i.test(ct)) {
              text = await r.text();
            }
          }
        } catch {}
      }
      const valid = typeof text === 'string' && text.length > 0 && text.length < 262144 && /<(?:svg|symbol)\b/i.test(text);
      const cached = valid ? text : null;
      if (this.svgTextCache.size >= MAX_SVG_TEXT_CACHE) {
        this.svgTextCache.delete(this.svgTextCache.keys().next().value);
      }
      this.svgTextCache.set(absUrl, cached);
      return cached;
    })();

    this.svgInFlight.set(absUrl, task);
    try {
      return await task;
    } finally {
      this.svgInFlight.delete(absUrl);
    }
  }

  _inspectExternalSvgAndInvert(el, rawUrl, symbolId = '') {
    if (!el || !rawUrl || el.getAttribute('data-dl-inv') === '1') return;
    const gen = this._gen;
    this._fetchSvgText(rawUrl).then((svgText) => {
      if (gen !== this._gen || !this.transformer || !el.isConnected) return;
      if (el.getAttribute('data-dl-inv') === '1') return;
      if (!svgText) return;
      if (this._isDarkMonochromeSvgText(svgText, symbolId) && this._isOnDarkSurface(el)) {
        this._markInverted(el);
      }
    });
  }

  _isDarkNeutralColor(cssColor, maxLum = 0.18, maxSpread = 38) {
    if (!cssColor || cssColor === 'none' || cssColor === 'transparent') return false;
    const p = parseColor(cssColor.trim());
    if (!p || p[3] < 0.4) return false;
    const lum = relativeLuminance(p[0], p[1], p[2]);
    const spread = Math.max(p[0], p[1], p[2]) - Math.min(p[0], p[1], p[2]);
    return (lum < maxLum && spread < maxSpread) || (lum < 0.06 && spread < 95);
  }

  _isOnDarkSurface(el, includeSelf = false, cache = null) {
    if (!el || typeof window === 'undefined' || typeof window.getComputedStyle !== 'function') {
      return true;
    }
    if (el.closest && el.closest('[data-dl-inv-ctrl="1"],[data-dl-on-light="1"]')) {
      return false;
    }
    let cur = includeSelf ? el : el.parentElement;
    for (let depth = 0; cur && cur.nodeType === 1 && depth < 16; depth++) {
      if (cache && cache.has(cur)) {
        const hit = cache.get(cur);
        if (hit !== null) return hit;
        cur = cur.parentElement;
        continue;
      }
      let cs;
      try { cs = window.getComputedStyle(cur); } catch { break; }
      const p = cs && cs.backgroundColor ? parseColor(cs.backgroundColor) : null;
      if (p && p[3] >= 0.45) {
        const isDark = relativeLuminance(p[0], p[1], p[2]) < 0.25;
        if (cache) cache.set(cur, isDark);
        return isDark;
      }
      if (cache) cache.set(cur, null);
      cur = cur.parentElement;
    }
    return this.transformer ? this.transformer.bgLum < 0.25 : true;
  }

  _markPseudoBar(el, tokens) {
    if (!el || !tokens || tokens.length === 0) return;
    const prev = (el.getAttribute('data-dl-pseudo-bar') || '').split(/\s+/).filter(Boolean);
    const set = new Set(prev);
    let changed = false;
    for (let i = 0; i < tokens.length; i++) {
      if (!set.has(tokens[i])) {
        set.add(tokens[i]);
        changed = true;
      }
    }
    if (!changed) return;
    if (prev.length === 0) this.pseudoBarEls.add(new WeakRef(el));
    el.setAttribute('data-dl-pseudo-bar', [...set].join(' '));
  }

  /**
   * Coalesced post-style-recalc computed-style dark UI icon & bright-backdrop scan (safe to call
   * after stylesheets compile, cross-origin CSS finishes, or SPA header/card hydration).
   */
  scheduleUiIconScan(root) {
    if (!this.transformer) return;
    if (this.isVeilActive && this.isVeilActive()) return;
    const target = root && root.nodeType === 9 ? root.body : root;
    if (!target || target.nodeType !== 1) return;
    this.pendingUiRoots.add(target);
    if (this.uiIconRafId) return;
    const run = () => {
      this.uiIconRafId = 0;
      if (!this.transformer || (this.isVeilActive && this.isVeilActive())) {
        this.pendingUiRoots.clear();
        return;
      }
      const roots = [...this.pendingUiRoots];
      this.pendingUiRoots.clear();
      for (let i = 0; i < roots.length; i++) {
        if (!roots[i].isConnected) continue;
        this.scanInvertedControls(roots[i]);
        this.scanBrightBackdrops(roots[i]);
        if (this.smartIcons) this.scanUiIcons(roots[i]);
      }
    };
    if (typeof requestAnimationFrame === 'function') {
      this.uiIconRafId = requestAnimationFrame(run);
    } else {
      this.uiIconRafId = setTimeout(run, 16);
    }
  }

  /**
   * Bounded computed-style pass scoped to interactive UI chrome (`button, a, [role="button"],
   * summary, label, header, nav`). Rescues multi-rule/Tailwind-split hamburger bars, `::before`/
   * `::after` dark bars, multi-rule `mask-image` icons, external `.svg` `background-image` /
   * `<use href="...svg#id">` icons, cross-origin `.svg` `<img>` icons, and CSS-styled small `<svg>`s
   * ONLY when sitting on an actually dark surface (`lum < 0.25`).
   */
  scanUiIcons(root) {
    if (!this.smartIcons || !this.transformer) return;
    if (this.isVeilActive && this.isVeilActive()) return;
    if (typeof window === 'undefined' || typeof window.getComputedStyle !== 'function') return;
    const scope = root && root.nodeType === 9 ? root.body : root;
    if (!scope || scope.nodeType !== 1 || !scope.isConnected) return;

    const containers = [];
    if (scope.matches && scope.matches(UI_CHROME_SELECTOR)) {
      containers.push(scope);
    } else if (scope.closest && scope.closest(UI_CHROME_SELECTOR)) {
      containers.push(scope);
    }
    if (typeof scope.querySelectorAll === 'function') {
      const found = scope.querySelectorAll(UI_CHROME_SELECTOR);
      for (let i = 0; i < found.length; i++) containers.push(found[i]);
    }
    if (containers.length === 0) return;

    const deadline = performance.now() + UI_ICON_BUDGET_MS;
    const visited = new Set();
    const surfaceCache = new Map();
    let checks = 0;

    for (let c = 0; c < containers.length; c++) {
      if (checks >= MAX_UI_ICON_CHECKS || performance.now() >= deadline) break;
      const box = containers[c];
      if (!box || !box.isConnected) continue;

      // Inspect button/link/label itself for ::before/::after hamburger bars or empty icon button
      if (!visited.has(box)) {
        visited.add(box);
        checks++;
        this._inspectUiChromeElement(box, true, surfaceCache);
      }

      if (typeof box.querySelectorAll !== 'function') continue;

      // (a-d) Empty small HTML elements inside UI chrome
      const leaves = box.querySelectorAll(UI_LEAF_SELECTOR);
      for (let i = 0; i < leaves.length; i++) {
        if (checks >= MAX_UI_ICON_CHECKS || performance.now() >= deadline) break;
        const el = leaves[i];
        if (visited.has(el)) continue;
        visited.add(el);
        checks++;
        this._inspectUiChromeElement(el, false, surfaceCache);
      }

      // (e-f) Small inline <svg> icons inside UI chrome
      const svgs = box.querySelectorAll('svg');
      for (let i = 0; i < svgs.length; i++) {
        if (checks >= MAX_UI_ICON_CHECKS || performance.now() >= deadline) break;
        const svg = svgs[i];
        if (visited.has(svg)) continue;
        visited.add(svg);
        checks++;
        this._inspectUiSvgIcon(svg, surfaceCache);
      }

      // Re-check any unprobed small <img> icons inside UI chrome (e.g. cross-origin .svg after CSS loaded)
      const imgs = box.querySelectorAll('img');
      for (let i = 0; i < imgs.length; i++) {
        const img = imgs[i];
        if (!this.probedImgs.has(img)) this.checkImage(img);
      }
    }
  }

  _inspectPseudoBars(el, isChromeSelf, surfaceCache) {
    const tokens = [];
    for (const [pName, bgTok, bdTok] of [['::before', 'before', 'before-bd'], ['::after', 'after', 'after-bd']]) {
      let pcs;
      try { pcs = window.getComputedStyle(el, pName); } catch { continue; }
      if (!pcs || pcs.content === 'none' || pcs.content === 'normal') continue;

      const pw = parseFloat(pcs.width) || 0;
      const ph = parseFloat(pcs.height) || 0;
      const isThinPseudo =
        (ph >= 0.5 && ph <= 5 && pw >= 6 && pw <= 44) ||
        (pw >= 0.5 && pw <= 5 && ph >= 6 && ph <= 44);
      const pMask = (pcs.maskImage || pcs.webkitMaskImage || '').toLowerCase();
      const isMaskPseudo = !!pMask && pMask !== 'none' && pMask.includes('url(') && pw <= 48 && ph <= 48;

      if ((isThinPseudo || isMaskPseudo) && this._isDarkNeutralColor(pcs.backgroundColor)) {
        if (this._isOnDarkSurface(el, isChromeSelf, surfaceCache)) {
          tokens.push(bgTok);
        }
        continue;
      }

      // Border-drawn pseudo hamburger (`border-top: 2px solid #111; border-bottom: 2px solid #111` or `double`)
      if (pw >= 6 && pw <= 44 && ph >= 3 && ph <= 24) {
        const btW = parseFloat(pcs.borderTopWidth) || 0;
        const bbW = parseFloat(pcs.borderBottomWidth) || 0;
        const blW = parseFloat(pcs.borderLeftWidth) || 0;
        const brW = parseFloat(pcs.borderRightWidth) || 0;
        const isBurgerBorder = (btW >= 1.5 || bbW >= 1.5) &&
          ((blW < 0.5 && brW < 0.5) || pcs.borderTopStyle === 'double' || pcs.borderBottomStyle === 'double');
        if (isBurgerBorder && (this._isDarkNeutralColor(pcs.borderTopColor) || this._isDarkNeutralColor(pcs.borderBottomColor))) {
          if (this._isOnDarkSurface(el, isChromeSelf, surfaceCache)) {
            tokens.push(bdTok);
          }
        }
      }
    }
    if (tokens.length > 0) this._markPseudoBar(el, tokens);
  }

  _inspectUiChromeElement(el, isChromeSelf, surfaceCache) {
    if (!el || !el.getBoundingClientRect) return;
    const rect = el.getBoundingClientRect();
    const w = rect.width;
    const h = rect.height;
    if (w <= 0 || h <= 0) return;

    // For buttons/links/headers themselves: check ::before / ::after up to normal button size (260x64)
    if (isChromeSelf) {
      if (w <= 260 && h <= 64) {
        this._inspectPseudoBars(el, true, surfaceCache);
      }
      if (w > 48 || h > 48) return;
      if (el.childElementCount > 0 || (el.textContent && el.textContent.trim().length > 0)) return;
    } else {
      if (w > 48 || h > 48) return;
      // Check ::before / ::after on small icon wrappers (even if they hold a center bar child)
      if (w <= 44 && h <= 44 && !(el.textContent && el.textContent.trim().length > 0)) {
        this._inspectPseudoBars(el, false, surfaceCache);
      }
      if (el.childElementCount > 0 || (el.textContent && el.textContent.trim().length > 0)) return;
    }

    let cs;
    try { cs = window.getComputedStyle(el); } catch { return; }
    if (!cs || cs.visibility === 'hidden' || parseFloat(cs.opacity) <= 0.02) return;

    const isThinBar =
      (h >= 0.5 && h <= 5 && w >= 6 && w <= 44) ||
      (w >= 0.5 && w <= 5 && h >= 6 && h <= 44);

    // (a) Multi-rule / Tailwind-split thin hamburger / close bar
    if (isThinBar) {
      if (this._isDarkNeutralColor(cs.backgroundColor) && this._isOnDarkSurface(el, false, surfaceCache)) {
        this._writeInlineProp(el, 'background-color', this.transformer.textCss, 'important');
      }
      if (cs.boxShadow && cs.boxShadow !== 'none' && this._isStackedDarkBarShadow(cs.boxShadow) && this._isOnDarkSurface(el, false, surfaceCache)) {
        const rw = rewriteCssValue(cs.boxShadow, ROLE.TEXT, this.transformer);
        if (rw.changed && rw.value !== cs.boxShadow) {
          this._writeInlineProp(el, 'box-shadow', rw.value, 'important');
        }
      }
      return;
    }

    // (a2) Border-drawn empty hamburger (`border-top` / `border-bottom` or `double` border)
    if (w <= 44 && h <= 24) {
      const btW = parseFloat(cs.borderTopWidth) || 0;
      const bbW = parseFloat(cs.borderBottomWidth) || 0;
      const blW = parseFloat(cs.borderLeftWidth) || 0;
      const brW = parseFloat(cs.borderRightWidth) || 0;
      const isBurgerBorder = (btW >= 1.5 || bbW >= 1.5) &&
        ((blW < 0.5 && brW < 0.5) || cs.borderTopStyle === 'double' || cs.borderBottomStyle === 'double');
      if (isBurgerBorder && this._isOnDarkSurface(el, false, surfaceCache)) {
        if (btW >= 1.5 && this._isDarkNeutralColor(cs.borderTopColor)) {
          this._writeInlineProp(el, 'border-top-color', this.transformer.textCss, 'important');
        }
        if (bbW >= 1.5 && this._isDarkNeutralColor(cs.borderBottomColor)) {
          this._writeInlineProp(el, 'border-bottom-color', this.transformer.textCss, 'important');
        }
      }
    }

    // (c) Multi-rule `mask-image` / `-webkit-mask-image` + separate dark `background-color`
    const maskVal = (cs.maskImage || cs.webkitMaskImage || '').toLowerCase();
    if (maskVal && maskVal !== 'none' && maskVal.includes('url(')) {
      if (this._isDarkNeutralColor(cs.backgroundColor) && this._isOnDarkSurface(el, false, surfaceCache)) {
        this._writeInlineProp(el, 'background-color', this.transformer.textCss, 'important');
      }
      return;
    }

    // (d) External CSS `background-image: url(".../burger.svg")` on small empty icon element
    const bgImg = cs.backgroundImage || '';
    if (bgImg && bgImg !== 'none' && el.getAttribute('data-dl-inv') !== '1' && !this.probedBgSvgs.has(el)) {
      const urlMatch = bgImg.match(/url\(\s*["']?([^"')]+)["']?\s*\)/i);
      if (urlMatch && urlMatch[1]) {
        const rawUrl = urlMatch[1].trim();
        if (/^data:image\/svg\+xml/i.test(rawUrl)) {
          this.probedBgSvgs.add(el);
          if (this._isDarkMonochromeSvgDataUri(rawUrl) && this._isOnDarkSurface(el, false, surfaceCache)) {
            this._markInverted(el);
          }
        } else if (/\.svg(?:[?#]|$)/i.test(rawUrl) && this._isOnDarkSurface(el, false, surfaceCache)) {
          this.probedBgSvgs.add(el);
          this._inspectExternalSvgAndInvert(el, rawUrl, '');
        }
      }
    }
  }

  _inspectUiSvgIcon(svg, surfaceCache) {
    if (!svg || !svg.getBoundingClientRect || svg.getAttribute('data-dl-inv') === '1') return;
    const rect = svg.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0 || rect.width > 48 || rect.height > 48) return;

    // (e2) External SVG sprite `<use href="https://.../sprites.svg#burger">`
    const uses = svg.querySelectorAll('use');
    for (let i = 0; i < uses.length; i++) {
      const href = (uses[i].getAttribute('href') || uses[i].getAttribute('xlink:href') || '').trim();
      if (href && !href.startsWith('#') && !this.probedBgSvgs.has(svg)) {
        const hashIdx = href.indexOf('#');
        const baseUrl = hashIdx !== -1 ? href.slice(0, hashIdx) : href;
        const fragId = hashIdx !== -1 ? href.slice(hashIdx + 1) : '';
        if (baseUrl && this._isOnDarkSurface(svg, false, surfaceCache)) {
          this.probedBgSvgs.add(svg);
          this._inspectExternalSvgAndInvert(svg, baseUrl, fragId);
          return;
        }
      }
    }

    // (f) Computed-paint safety net for small inline `<svg>` shapes (CSS rules, internal `<style>`, Tailwind `.fill-black`)
    if (!this._isOnDarkSurface(svg, false, surfaceCache)) return;
    const shapes = svg.querySelectorAll('path,rect,circle,ellipse,line,polyline,polygon');
    const limit = Math.min(shapes.length, 24);
    for (let i = 0; i < limit; i++) {
      const sh = shapes[i];
      if (sh.closest && sh.closest('mask,clipPath,defs')) continue;
      let scs;
      try { scs = window.getComputedStyle(sh); } catch { continue; }
      if (!scs) continue;

      if (this._isDarkNeutralColor(scs.fill, 0.16, 36)) {
        // Never lift a full-canvas dark background <rect> inside a dark app-badge icon
        const isDarkBackdrop = sh.tagName.toLowerCase() === 'rect' && this._isBackdropShape(sh, svg);
        if (!isDarkBackdrop) {
          this._writeInlineProp(sh, 'fill', this.transformer.textCss, 'important');
        }
      }
      if (parseFloat(scs.strokeWidth) > 0 && this._isDarkNeutralColor(scs.stroke, 0.16, 36)) {
        this._writeInlineProp(sh, 'stroke', this.transformer.textCss, 'important');
      }
    }
  }

  // --- Bright backdrop behind overlaid light text dimming pass (e.g. pastel promo cards) ---

  _markDimmed(el) {
    if (el.getAttribute('data-dl-dim') === '1') return;
    el.setAttribute('data-dl-dim', '1');
    this.dimmedEls.add(new WeakRef(el));
  }

  _revertInlineProp(el, prop) {
    const smap = this.origStyles.get(el);
    if (!smap || !smap.has(prop)) return;
    const rec = smap.get(prop);
    if (rec.value) el.style.setProperty(prop, rec.value, rec.priority);
    else el.style.removeProperty(prop);
    smap.delete(prop);
    if (el.getAttribute('style') === '') el.removeAttribute('style');
    this.lastStyleAttr.set(el, el.getAttribute('style') || '');
  }

  _markOnLight(textEls) {
    if (!textEls || textEls.length === 0) return;
    if (this.onNeedOverlay) this.onNeedOverlay();
    for (let i = 0; i < textEls.length; i++) {
      const t = textEls[i];
      if (!t || !t.isConnected) continue;
      if (t.getAttribute('data-dl-on-light') !== '1') {
        t.setAttribute('data-dl-on-light', '1');
        this.onLightEls.add(new WeakRef(t));
      }
      if (t.getAttribute('data-dl-inv') === '1') {
        t.removeAttribute('data-dl-inv');
      }
      this._revertInlineProp(t, 'color');
      this._revertInlineProp(t, 'fill');
      this._revertInlineProp(t, 'stroke');

      if (t.namespaceURI === 'http://www.w3.org/2000/svg' && t.tagName.toLowerCase() === 'svg') {
        // Also revert any DarkLite-written fill/stroke/color on the <svg> root itself
        const rootMap = this.origSvgAttrs.get(t);
        if (rootMap) {
          for (const attr of ['fill', 'stroke', 'color']) {
            const rec = rootMap.get(attr);
            if (!rec) continue;
            if (rec.orig === null) t.removeAttribute(attr);
            else t.setAttribute(attr, rec.orig);
            rootMap.delete(attr);
          }
        }
        const shapes = t.querySelectorAll('path,rect,circle,ellipse,polygon,polyline,line,text,tspan');
        for (let j = 0; j < Math.min(shapes.length, 32); j++) {
          const sh = shapes[j];
          this._revertInlineProp(sh, 'fill');
          this._revertInlineProp(sh, 'stroke');
          const amap = this.origSvgAttrs.get(sh);
          if (amap) {
            for (const attr of ['fill', 'stroke']) {
              const rec = amap.get(attr);
              if (!rec) continue;
              if (rec.orig === null) sh.removeAttribute(attr);
              else sh.setAttribute(attr, rec.orig);
              amap.delete(attr);
            }
          }
        }
      }
    }
  }

  // --- Inverted monochrome selected pills / buttons (`data-dl-inv-ctrl="1"`) ---

  _markInvertedCtrl(el) {
    if (this.onNeedOverlay) this.onNeedOverlay();
    if (el.getAttribute('data-dl-inv-ctrl') !== '1') {
      el.setAttribute('data-dl-inv-ctrl', '1');
      this.invCtrlEls.add(new WeakRef(el));
    }
    // Ensure child icons inside a newly-light selected pill don't stay white-on-white
    if (typeof el.querySelectorAll === 'function') {
      const pseudos = el.querySelectorAll('[data-dl-pseudo-bar]');
      for (let i = 0; i < pseudos.length; i++) pseudos[i].removeAttribute('data-dl-pseudo-bar');
      const shapes = el.querySelectorAll('svg path,svg rect,svg circle,svg ellipse,svg polygon,svg polyline,svg line');
      for (let i = 0; i < Math.min(shapes.length, 24); i++) {
        this._revertInlineProp(shapes[i], 'fill');
        this._revertInlineProp(shapes[i], 'stroke');
      }
    }
  }

  _isLightNeutralColor(cssColor, minLum = 0.62, maxSpread = 28) {
    if (!cssColor || cssColor === 'none' || cssColor === 'transparent') return false;
    const p = parseColor(cssColor.trim());
    if (!p || p[3] < 0.55) return false;
    const lum = relativeLuminance(p[0], p[1], p[2]);
    const spread = Math.max(p[0], p[1], p[2]) - Math.min(p[0], p[1], p[2]);
    return lum > minLum && spread < maxSpread;
  }

  _hasLightNeutralSvgIcon(el, minLum = 0.62, maxSpread = 28) {
    const svgs = el.querySelectorAll ? el.querySelectorAll('svg') : [];
    for (let i = 0; i < Math.min(svgs.length, 3); i++) {
      const svg = svgs[i];
      let scs;
      try { scs = window.getComputedStyle(svg); } catch { continue; }
      if (scs && this._isLightNeutralColor(scs.color, minLum, maxSpread)) {
        if (svg.querySelector('path,rect,circle,ellipse,polygon,polyline,line')) return true;
      }
      const shapes = svg.querySelectorAll('path,rect,circle,ellipse,polygon,polyline,line');
      for (let j = 0; j < Math.min(shapes.length, 12); j++) {
        let pcs;
        try { pcs = window.getComputedStyle(shapes[j]); } catch { continue; }
        if (!pcs) continue;
        if (this._isLightNeutralColor(pcs.fill, minLum, maxSpread) ||
            (parseFloat(pcs.strokeWidth) > 0 && this._isLightNeutralColor(pcs.stroke, minLum, maxSpread))) {
          return true;
        }
      }
    }
    return false;
  }

  _readControlFgIsLightNeutral(el, hasText, hasSvgIcon, minLum, maxSpread) {
    let cs;
    try { cs = window.getComputedStyle(el); } catch { return false; }
    if (hasText) {
      if (cs && this._isLightNeutralColor(cs.color, minLum, maxSpread)) return true;
      if (typeof el.querySelectorAll === 'function') {
        const kids = el.querySelectorAll('span,p,div,strong,b,em,small,a');
        for (let i = 0; i < Math.min(kids.length, 6); i++) {
          if (!this._hasDirectNonEmptyText(kids[i])) continue;
          try {
            const kcs = window.getComputedStyle(kids[i]);
            if (kcs && this._isLightNeutralColor(kcs.color, minLum, maxSpread)) return true;
          } catch {}
        }
      }
      return false;
    }
    if (hasSvgIcon) {
      return this._hasLightNeutralSvgIcon(el, minLum, maxSpread);
    }
    return false;
  }

  _isEligibleInvControl(el, vw) {
    if (!el || !el.isConnected || el.nodeType !== 1) return null;
    if (INV_CTRL_EXCLUDED_TAGS.has(el.tagName)) return null;
    const role = (el.getAttribute('role') || '').trim().toLowerCase();
    if (role && INV_CTRL_EXCLUDED_ROLES.has(role)) return null;
    const hint = (typeof el.className === 'string' ? el.className : '') + ' ' + (el.id || '');
    if (hint.trim() && INV_CTRL_EXCLUDED_HINT_RE.test(hint)) return null;
    if (el.closest && el.closest('pre,code,[role="tooltip"]')) return null;

    if (!el.getBoundingClientRect) return null;
    const rect = el.getBoundingClientRect();
    const maxW = Math.max(680, vw * 0.88);
    if (rect.height < 18 || rect.height > 84 || rect.width < 20 || rect.width > maxW) return null;

    const hasText = !!(el.textContent && el.textContent.trim().length > 0);
    const hasSvgIcon = !hasText && !!(el.querySelector && el.querySelector('svg'));
    if (!hasText && !hasSvgIcon) return null;

    if (el.querySelector) {
      if (el.querySelector('h1,h2,h3,table,video,pre,code')) return null;
      const imgs = el.querySelectorAll('img');
      for (let i = 0; i < imgs.length; i++) {
        const ir = imgs[i].getBoundingClientRect ? imgs[i].getBoundingClientRect() : null;
        if (ir && (ir.width > 48 || ir.height > 48)) return null;
      }
      if (el.querySelectorAll('div,p,section,article,ul,li').length > 6) return null;
    }
    return { hasText, hasSvgIcon };
  }

  _invCtrlSig(el) {
    const cls = typeof el.className === 'string' ? el.className : '';
    return (
      cls + '|' +
      (el.getAttribute('aria-selected') || '') + '|' +
      (el.getAttribute('aria-current') || '') + '|' +
      (el.getAttribute('aria-pressed') || '') + '|' +
      (el.getAttribute('aria-checked') || '') + '|' +
      (el.getAttribute('data-state') || '') + '|' +
      (el.getAttribute('data-active') || '') + '|' +
      (el.getAttribute('data-selected') || '') + '|' +
      (el.getAttribute('style') || '')
    );
  }

  /**
   * Detect compact monochrome black-bg + white-text selected pills, active tabs, and icon-only
   * monochrome controls (e.g. ggsel.net option pills, Vercel/shadcn selected buttons, Changelog `↗`)
   * and flip them cleanly to soft light pill (`#d6d7d7`) + crisp dark ink (`#121313`) via
   * reversible `[data-dl-inv-ctrl="1"]`, automatically un-flipping when deselected.
   */
  scanInvertedControls(root) {
    if (!this.transformer || typeof this.withoutOwnSheets !== 'function') return;
    if (this.isVeilActive && this.isVeilActive()) return;
    if (typeof window === 'undefined' || typeof window.getComputedStyle !== 'function') return;
    const scope = root && root.nodeType === 9 ? root.body : root;
    if (!scope || scope.nodeType !== 1 || !scope.isConnected) return;

    const candidates = [];
    const seen = new Set();
    const addCandidate = (el) => {
      if (el && el.nodeType === 1 && !seen.has(el)) {
        seen.add(el);
        candidates.push(el);
      }
    };
    if (scope.matches && scope.matches(INV_CTRL_SELECTOR)) addCandidate(scope);
    if (typeof scope.querySelectorAll === 'function') {
      const found = scope.querySelectorAll(INV_CTRL_SELECTOR);
      for (let i = 0; i < found.length; i++) addCandidate(found[i]);
    }
    if (candidates.length === 0) return;

    const vw = window.innerWidth || 1280;
    const deadline = performance.now() + INV_CTRL_BUDGET_MS;
    const verifyList = [];
    const curGen = this.sheetGen;
    let checks = 0;

    // Fast pre-filter + signature cache BEFORE invoking withoutOwnSheets (0 overhead on stable pills!)
    for (let i = 0; i < candidates.length; i++) {
      if (checks >= MAX_INV_CTRL_CHECKS || (checks >= 24 && performance.now() >= deadline)) break;
      const el = candidates[i];
      if (!el.isConnected) continue;
      const alreadyMarked = el.getAttribute('data-dl-inv-ctrl') === '1';
      const sig = this._invCtrlSig(el);
      const cached = this.invCtrlState.get(el);
      if (cached && cached.sig === sig && cached.sheetGen === curGen) {
        if (cached.inverted && !alreadyMarked) this._markInvertedCtrl(el);
        else if (!cached.inverted && alreadyMarked) el.removeAttribute('data-dl-inv-ctrl');
        continue;
      }

      const info = this._isEligibleInvControl(el, vw);
      if (!info) {
        if (alreadyMarked) el.removeAttribute('data-dl-inv-ctrl');
        this.invCtrlState.set(el, { sig, sheetGen: curGen, inverted: false });
        continue;
      }
      checks++;

      if (alreadyMarked) {
        verifyList.push({ el, sig, alreadyMarked: true, hasText: info.hasText, hasSvgIcon: info.hasSvgIcon });
        continue;
      }

      let cs;
      try { cs = window.getComputedStyle(el); } catch { continue; }
      if (!cs || cs.visibility === 'hidden' || parseFloat(cs.opacity) <= 0.2) continue;
      if (cs.backgroundImage && cs.backgroundImage !== 'none') {
        this.invCtrlState.set(el, { sig, sheetGen: curGen, inverted: false });
        continue;
      }

      const bg = cs.backgroundColor ? parseColor(cs.backgroundColor) : null;
      if (!bg || bg[3] < 0.85) {
        this.invCtrlState.set(el, { sig, sheetGen: curGen, inverted: false });
        continue;
      }
      const bgLum = relativeLuminance(bg[0], bg[1], bg[2]);
      const bgSpread = Math.max(bg[0], bg[1], bg[2]) - Math.min(bg[0], bg[1], bg[2]);
      if (bgLum >= 0.08 || bgSpread >= 26) {
        this.invCtrlState.set(el, { sig, sheetGen: curGen, inverted: false });
        continue;
      }

      if (!this._readControlFgIsLightNeutral(el, info.hasText, info.hasSvgIcon, 0.50, 36)) {
        this.invCtrlState.set(el, { sig, sheetGen: curGen, inverted: false });
        continue;
      }

      verifyList.push({ el, sig, alreadyMarked: false, hasText: info.hasText, hasSvgIcon: info.hasSvgIcon });
    }

    if (verifyList.length === 0) return;

    // Single batched pre-DarkLite confirmation pass (with transition:none active inside withoutOwnSheets!)
    const confirmed = new Array(verifyList.length).fill(false);
    const savedInline = [];
    const savedAttrs = [];

    this.withoutOwnSheets(() => {
      try {
        for (let i = 0; i < verifyList.length; i++) {
          const item = verifyList[i];
          const el = item.el;
          if (item.alreadyMarked) el.removeAttribute('data-dl-inv-ctrl');
          const smap = this.origStyles.get(el);
          if (smap && smap.size > 0) {
            const snap = [];
            for (const [prop, rec] of smap) {
              if (prop === 'background-color' || prop === 'background' || prop === 'color') {
                snap.push([prop, el.style.getPropertyValue(prop), el.style.getPropertyPriority(prop)]);
                if (rec.value) el.style.setProperty(prop, rec.value, rec.priority);
                else el.style.removeProperty(prop);
              }
            }
            if (snap.length > 0) savedInline.push([el, snap]);
          }
          if (item.hasSvgIcon && typeof el.querySelectorAll === 'function') {
            const shapes = el.querySelectorAll('svg,svg path,svg rect,svg circle,svg ellipse,svg polygon,svg polyline,svg line');
            for (let j = 0; j < Math.min(shapes.length, 16); j++) {
              const sh = shapes[j];
              const amap = this.origSvgAttrs.get(sh);
              if (amap && amap.size > 0) {
                const snap = [];
                for (const [attr, rec] of amap) {
                  if (attr === 'fill' || attr === 'stroke' || attr === 'color') {
                    snap.push([attr, sh.getAttribute(attr)]);
                    if (rec.orig === null) sh.removeAttribute(attr);
                    else sh.setAttribute(attr, rec.orig);
                  }
                }
                if (snap.length > 0) savedAttrs.push([sh, snap]);
              }
            }
          }
        }

        for (let i = 0; i < verifyList.length; i++) {
          const item = verifyList[i];
          const el = item.el;
          let ocs;
          try { ocs = window.getComputedStyle(el); } catch { continue; }
          if (!ocs || (ocs.backgroundImage && ocs.backgroundImage !== 'none')) continue;
          const obg = ocs.backgroundColor ? parseColor(ocs.backgroundColor) : null;
          if (!obg || obg[3] < 0.85) continue;
          const obgLum = relativeLuminance(obg[0], obg[1], obg[2]);
          const obgSpread = Math.max(obg[0], obg[1], obg[2]) - Math.min(obg[0], obg[1], obg[2]);
          if (obgLum >= 0.095 || obgSpread >= 26) continue;

          if (this._readControlFgIsLightNeutral(el, item.hasText, item.hasSvgIcon, 0.62, 28)) {
            confirmed[i] = true;
          }
        }

        // Apply final data-dl-inv-ctrl state BEFORE withoutOwnSheets restores sheets & removes noTransSheet!
        const confirmedSet = new Set();
        for (let i = 0; i < verifyList.length; i++) {
          if (confirmed[i]) confirmedSet.add(verifyList[i].el);
        }
        for (let i = 0; i < verifyList.length; i++) {
          const { el, sig } = verifyList[i];
          if (!confirmed[i]) {
            this.invCtrlState.set(el, { sig, sheetGen: curGen, inverted: false });
            continue;
          }
          let p = el.parentElement;
          let ancestorInverted = false;
          while (p && p.nodeType === 1) {
            if (confirmedSet.has(p) || p.getAttribute('data-dl-inv-ctrl') === '1') {
              ancestorInverted = true;
              break;
            }
            p = p.parentElement;
          }
          if (!ancestorInverted) {
            this._markInvertedCtrl(el);
            this.invCtrlState.set(el, { sig, sheetGen: curGen, inverted: true });
          } else {
            this.invCtrlState.set(el, { sig, sheetGen: curGen, inverted: false });
          }
        }
      } finally {
        this._restoreTempProps(savedInline, savedAttrs);
      }
    });
  }

  _hasDirectNonEmptyText(el) {
    const nodes = el.childNodes;
    if (!nodes) return false;
    for (let i = 0; i < nodes.length; i++) {
      if (nodes[i].nodeType === 3 && nodes[i].nodeValue && nodes[i].nodeValue.trim().length > 0) {
        return true;
      }
    }
    return false;
  }

  _hasOwnOpaqueBg(el, stopAncestor, excludeEl) {
    let cur = el;
    for (let depth = 0; cur && cur !== stopAncestor && cur.nodeType === 1 && depth < 8; depth++) {
      if (cur === excludeEl || (excludeEl && cur.contains && cur.contains(excludeEl))) break;
      let cs;
      try { cs = window.getComputedStyle(cur); } catch { break; }
      const p = cs && cs.backgroundColor ? parseColor(cs.backgroundColor) : null;
      if (p && p[3] >= 0.72) return true;
      cur = cur.parentElement;
    }
    return false;
  }

  _getStackingInfo(el, stopAncestor) {
    let cur = el;
    let positioned = false;
    let z = 0;
    let hasExplicitZ = false;
    for (let depth = 0; cur && cur !== stopAncestor && cur.nodeType === 1 && depth < 10; depth++) {
      let cs;
      try { cs = window.getComputedStyle(cur); } catch { break; }
      if (cs) {
        if (cs.position && cs.position !== 'static') positioned = true;
        const zi = parseInt(cs.zIndex, 10);
        if (!Number.isNaN(zi)) {
          z = zi;
          hasExplicitZ = true;
        }
      }
      cur = cur.parentElement;
    }
    return { positioned, z, hasExplicitZ };
  }

  _paintsAbove(textEl, backdropEl, container) {
    const ti = this._getStackingInfo(textEl, container);
    const bi = this._getStackingInfo(backdropEl, container);

    if (ti.hasExplicitZ && bi.hasExplicitZ && ti.z !== bi.z) return ti.z > bi.z;
    if (bi.hasExplicitZ && bi.z < 0 && (!ti.hasExplicitZ || ti.z >= 0)) return true;
    if (ti.hasExplicitZ && ti.z < 0 && (!bi.hasExplicitZ || bi.z >= 0)) return false;
    if (ti.positioned && !bi.positioned) return ti.z >= 0;
    if (bi.positioned && !ti.positioned) return bi.z < 0;
    if (ti.z !== bi.z) return ti.z > bi.z;

    // Equal stacking level: later in DOM order paints on top
    if (typeof backdropEl.compareDocumentPosition === 'function') {
      return !!(backdropEl.compareDocumentPosition(textEl) & 4);
    }
    return true;
  }

  _findBackdropContainer(backdropEl, bRect) {
    let parent = backdropEl.parentElement;
    if (parent && parent.tagName === 'PICTURE') parent = parent.parentElement;
    if (!parent || parent.nodeType !== 1) return null;

    // For position: absolute/fixed backdrops, offsetParent jumps straight to the card containing block!
    let cs;
    try { cs = window.getComputedStyle(backdropEl); } catch {}
    if (cs && (cs.position === 'absolute' || cs.position === 'fixed')) {
      const op = backdropEl.offsetParent;
      if (op && op.nodeType === 1 && op.tagName !== 'HTML' && op.tagName !== 'BODY') {
        return op;
      }
    }

    // Walk up past single-child decorative wrappers (`<div class="bg-wrap"><img/></div>`)
    let cur = parent;
    for (let depth = 0; depth < 2 && cur.parentElement; depth++) {
      const pTag = cur.parentElement.tagName;
      if (pTag === 'BODY' || pTag === 'HTML') break;
      if (cur.childElementCount === 1) {
        cur = cur.parentElement;
        continue;
      }
      const cRect = cur.getBoundingClientRect ? cur.getBoundingClientRect() : null;
      if (cRect && cRect.width <= bRect.width * 1.15 && cRect.height <= bRect.height * 1.15) {
        // Check if parent is a tight card holding sibling text
        const pRect = cur.parentElement.getBoundingClientRect ? cur.parentElement.getBoundingClientRect() : null;
        if (pRect && pRect.width <= bRect.width * 1.5 && pRect.height <= bRect.height * 2.2) {
          cur = cur.parentElement;
          continue;
        }
      }
      break;
    }
    return cur;
  }

  _getLightWordmarkLum(svgEl) {
    let cs;
    try { cs = window.getComputedStyle(svgEl); } catch { return -1; }
    if (!cs || cs.visibility === 'hidden' || parseFloat(cs.opacity) <= 0.1) return -1;
    const shapes = svgEl.querySelectorAll('path,rect,circle,ellipse,polygon,text,tspan');
    const lim = Math.min(shapes.length, 16);
    let maxLum = -1;
    for (let i = 0; i < lim; i++) {
      let scs;
      try { scs = window.getComputedStyle(shapes[i]); } catch { continue; }
      if (!scs) continue;
      for (const prop of ['fill', 'stroke']) {
        const v = scs[prop];
        if (!v || v === 'none' || v === 'transparent' || v.startsWith('url(')) continue;
        const p = parseColor(v);
        if (p && p[3] >= 0.45) {
          const l = relativeLuminance(p[0], p[1], p[2]);
          if (l > maxLum) maxLum = l;
        }
      }
    }
    if (maxLum < 0 && cs.color) {
      const p = parseColor(cs.color);
      if (p && p[3] >= 0.45) maxLum = relativeLuminance(p[0], p[1], p[2]);
    }
    return maxLum;
  }

  _findOverlaidLightText(backdropEl, bRect, container, requirePaintAbove) {
    if (!container || typeof container.querySelectorAll !== 'function') return null;
    const bArea = bRect.width * bRect.height;
    const hits = [];
    const hitRects = [];
    let hasBrightText = false;

    const all = container.querySelectorAll('*');
    const limit = Math.min(all.length, 120);
    for (let i = 0; i < limit; i++) {
      const t = all[i];
      if (t === backdropEl) continue;
      if (requirePaintAbove && backdropEl.contains && backdropEl.contains(t)) continue;
      const tag = t.tagName;
      if (tag === 'SCRIPT' || tag === 'STYLE' || tag === 'IMG' || tag === 'PICTURE' || tag === 'CANVAS' || tag === 'DEFS' || tag === 'CLIPPATH' || tag === 'MASK') {
        continue;
      }

      const isSvgWordmark = t.namespaceURI === 'http://www.w3.org/2000/svg' && tag.toLowerCase() === 'svg';
      const isHtmlText = !isSvgWordmark && t.namespaceURI !== 'http://www.w3.org/2000/svg' && this._hasDirectNonEmptyText(t);
      if (!isHtmlText && !isSvgWordmark) continue;

      const tRect = t.getBoundingClientRect ? t.getBoundingClientRect() : null;
      if (!tRect || tRect.width < 8 || tRect.height < 8) continue;
      if (isSvgWordmark && (tRect.width < 24 || tRect.height < 10 || tRect.height > 84)) continue;

      const tArea = tRect.width * tRect.height;
      if (requirePaintAbove && bArea < 1.8 * tArea) continue;

      const ix = Math.max(0, Math.min(tRect.right, bRect.right) - Math.max(tRect.left, bRect.left));
      const iy = Math.max(0, Math.min(tRect.bottom, bRect.bottom) - Math.max(tRect.top, bRect.top));
      if (ix * iy < 0.35 * tArea) continue;

      if (this._hasOwnOpaqueBg(t, container, requirePaintAbove ? backdropEl : null)) continue;

      let lum = -1;
      if (isHtmlText) {
        let tcs;
        try { tcs = window.getComputedStyle(t); } catch { continue; }
        if (!tcs || tcs.visibility === 'hidden' || parseFloat(tcs.opacity) <= 0.1) continue;
        const p = tcs.color ? parseColor(tcs.color) : null;
        if (!p || p[3] < 0.45) continue;
        lum = relativeLuminance(p[0], p[1], p[2]);
      } else {
        lum = this._getLightWordmarkLum(t);
      }
      // Include secondary/accent lifted text (lum > 0.22, e.g. lifted teal #69bcb3 lum ~ 0.44)
      // while requiring at least one clearly light text/wordmark (lum > 0.45) to trigger!
      if (lum <= 0.22) continue;

      if (requirePaintAbove && !this._paintsAbove(t, backdropEl, container)) continue;

      if (lum > 0.45) hasBrightText = true;
      hits.push(t);
      hitRects.push(tRect);
      if (hits.length >= 16) break;
    }

    return hasBrightText && hits.length > 0 ? { textEls: hits, textRects: hitRects } : null;
  }

  _sampleMediaLuminance(mediaEl, bRect, textRects) {
    const isCanvas = mediaEl.tagName === 'CANVAS';
    const nw = isCanvas ? mediaEl.width : mediaEl.naturalWidth;
    const nh = isCanvas ? mediaEl.height : mediaEl.naturalHeight;
    if (!nw || !nh) return -1; // Not loaded yet

    try {
      if (!this.backdropCanvas) {
        this.backdropCanvas = document.createElement('canvas');
        this.backdropCanvas.width = BACKDROP_PROBE_SIZE;
        this.backdropCanvas.height = BACKDROP_PROBE_SIZE;
        this.backdropCtx = this.backdropCanvas.getContext('2d', { willReadFrequently: true });
      }
      const ctx = this.backdropCtx;
      if (!ctx) return null;

      const union = this._computeOverlapUnion(bRect, textRects);
      const sampleRegion = (sx, sy, sw, sh) => {
        ctx.clearRect(0, 0, BACKDROP_PROBE_SIZE, BACKDROP_PROBE_SIZE);
        ctx.drawImage(mediaEl, sx, sy, sw, sh, 0, 0, BACKDROP_PROBE_SIZE, BACKDROP_PROBE_SIZE);
        const data = ctx.getImageData(0, 0, BACKDROP_PROBE_SIZE, BACKDROP_PROBE_SIZE).data;
        let sum = 0;
        let count = 0;
        for (let i = 0; i < data.length; i += 4) {
          if (data[i + 3] < 128) continue;
          sum += relativeLuminance(data[i], data[i + 1], data[i + 2]);
          count++;
        }
        return { mean: count > 0 ? sum / count : 0, count };
      };

      let res = { mean: 0, count: 0 };
      if (union) {
        const scaleX = nw / Math.max(1, bRect.width);
        const scaleY = nh / Math.max(1, bRect.height);
        const sx = Math.max(0, Math.min(nw - 1, (union[0] - bRect.left) * scaleX));
        const sy = Math.max(0, Math.min(nh - 1, (union[1] - bRect.top) * scaleY));
        const sw = Math.max(1, Math.min(nw - sx, (union[2] - union[0]) * scaleX));
        const sh = Math.max(1, Math.min(nh - sy, (union[3] - union[1]) * scaleY));
        res = sampleRegion(sx, sy, sw, sh);
      }
      if (res.count < 8) {
        // Fallback to full backdrop if text region mostly sits over transparent wave margin
        res = sampleRegion(0, 0, nw, nh);
      }
      return res.count >= 4 ? res.mean : 0;
    } catch {
      // Cross-origin tainted canvas SecurityError -> caller falls back to batched original-text check!
      return null;
    }
  }

  _sampleSvgBackdropLuminance(svg) {
    const nodes = svg.querySelectorAll('stop,path,rect,circle,polygon,ellipse');
    const lim = Math.min(nodes.length, 60);
    let sum = 0;
    let count = 0;
    for (let i = 0; i < lim; i++) {
      const n = nodes[i];
      if (n.closest && n.closest('mask,clipPath')) continue;
      const isStop = n.tagName.toLowerCase() === 'stop';
      let raw = isStop
        ? (n.getAttribute('stop-color') || (n.style && n.style.stopColor) || '')
        : (n.getAttribute('fill') || (n.style && n.style.fill) || '');
      let lc = raw.trim().toLowerCase();
      if (!lc || lc === 'none' || lc === 'transparent' || lc.startsWith('url(')) {
        try {
          const cs = window.getComputedStyle(n);
          raw = isStop ? (cs.stopColor || '') : (cs.fill || '');
          lc = raw.trim().toLowerCase();
        } catch {}
      }
      if (!lc || lc === 'none' || lc === 'transparent' || lc.startsWith('url(')) continue;
      const p = parseColor(lc);
      if (!p || p[3] < 0.25) continue;
      sum += relativeLuminance(p[0], p[1], p[2]);
      count++;
    }
    return count > 0 ? sum / count : null;
  }

  _applyBackdropDimFilter(el) {
    // Gentle anti-glare softening keeps bright pastel artwork visually vibrant while overlaid
    // text/wordmarks render in crisp dark ink via `[data-dl-on-light="1"]`!
    const dimClause = 'brightness(0.84) contrast(1.02)';
    let existing = '';
    try {
      const inlineF = (el.style && el.style.getPropertyValue('filter') || '').trim();
      const compF = window.getComputedStyle(el).filter || '';
      if (inlineF && inlineF !== 'none') existing = inlineF;
      else if (compF && compF !== 'none') existing = compF;
    } catch {}
    const fullFilter = existing ? `${existing} ${dimClause}` : dimClause;
    this._writeInlineProp(el, 'filter', fullFilter, 'important');
    this._markDimmed(el);
  }

  _applyBgImageScrim(el, curBgImg, alpha = 0.12) {
    const aStr = alpha.toFixed(2);
    const scrim = `linear-gradient(rgba(16, 18, 20, ${aStr}), rgba(16, 18, 20, ${aStr})), ${curBgImg}`;
    this._writeInlineProp(el, 'background-image', scrim, 'important');
    this._markDimmed(el);
  }

  _hasLeadingDarkScrim(bgImg) {
    if (!bgImg) return false;
    const m = bgImg.match(/^\s*linear-gradient\(([^)]*(?:\([^)]*\)[^)]*)*)\)\s*,/i);
    if (!m) return false;
    const stops = m[1].match(/(?:rgba?\([^)]+\)|#[0-9a-f]{3,8})/gi);
    if (!stops || stops.length === 0) return false;
    let darkOpaque = 0;
    for (let i = 0; i < stops.length; i++) {
      const p = parseColor(stops[i]);
      if (p && p[3] >= 0.35 && relativeLuminance(p[0], p[1], p[2]) < 0.15) darkOpaque++;
    }
    return darkOpaque === stops.length;
  }

  _attachBackdropImgLoadListener(img, container) {
    if (!img || this.backdropLoadImgs.has(img)) return;
    this.backdropLoadImgs.add(img);
    img.addEventListener('load', () => {
      if (img.isConnected && this.transformer) {
        this.scheduleUiIconScan(container || img.parentElement || document.body);
      }
    }, { once: true });
  }

  _evaluateOrigTextAndDim(candidates) {
    if (!candidates || candidates.length === 0 || typeof this.withoutOwnSheets !== 'function') return;

    // Collect unique overlaid text elements so we can restore any inline styles/SVG attrs during the single probe
    const allTexts = new Set();
    for (let i = 0; i < candidates.length; i++) {
      const els = candidates[i].textEls;
      for (let j = 0; j < els.length; j++) allTexts.add(els[j]);
    }

    const origLums = new Map();
    const savedInline = [];
    const savedAttrs = [];

    this.withoutOwnSheets(() => {
      try {
        for (const t of allTexts) {
          const smap = this.origStyles.get(t);
          if (smap && smap.size > 0) {
            const snap = [];
            for (const [prop, rec] of smap) {
              if (prop === 'color' || prop === 'fill' || prop === 'stroke') {
                snap.push([prop, t.style.getPropertyValue(prop), t.style.getPropertyPriority(prop)]);
                if (rec.value) t.style.setProperty(prop, rec.value, rec.priority);
                else t.style.removeProperty(prop);
              }
            }
            if (snap.length > 0) savedInline.push([t, snap]);
          }
          const amap = this.origSvgAttrs.get(t);
          if (amap && amap.size > 0) {
            const snap = [];
            for (const [attr, rec] of amap) {
              if (attr === 'fill' || attr === 'stroke' || attr === 'color') {
                snap.push([attr, t.getAttribute(attr)]);
                if (rec.orig === null) t.removeAttribute(attr);
                else t.setAttribute(attr, rec.orig);
              }
            }
            if (snap.length > 0) savedAttrs.push([t, snap]);
          }
          if (t.namespaceURI === 'http://www.w3.org/2000/svg' && t.tagName.toLowerCase() === 'svg') {
            const shapes = t.querySelectorAll('path,rect,circle,ellipse,polygon,text');
            for (let k = 0; k < Math.min(shapes.length, 16); k++) {
              const sh = shapes[k];
              const shMap = this.origSvgAttrs.get(sh);
              if (shMap && shMap.size > 0) {
                const snap = [];
                for (const [attr, rec] of shMap) {
                  if (attr === 'fill' || attr === 'stroke') {
                    snap.push([attr, sh.getAttribute(attr)]);
                    if (rec.orig === null) sh.removeAttribute(attr);
                    else sh.setAttribute(attr, rec.orig);
                  }
                }
                if (snap.length > 0) savedAttrs.push([sh, snap]);
              }
            }
          }
        }

        for (const t of allTexts) {
          if (t.namespaceURI === 'http://www.w3.org/2000/svg' && t.tagName.toLowerCase() === 'svg') {
            origLums.set(t, this._getLightWordmarkLum(t));
          } else {
            try {
              const cs = window.getComputedStyle(t);
              const p = cs && cs.color ? parseColor(cs.color) : null;
              origLums.set(t, p && p[3] >= 0.4 ? relativeLuminance(p[0], p[1], p[2]) : -1);
            } catch {
              origLums.set(t, -1);
            }
          }
        }
      } finally {
        for (let i = 0; i < savedInline.length; i++) {
          const [el, snap] = savedInline[i];
          for (let j = 0; j < snap.length; j++) {
            const [prop, val, prio] = snap[j];
            if (val) el.style.setProperty(prop, val, prio);
            else el.style.removeProperty(prop);
          }
          this.lastStyleAttr.set(el, el.getAttribute('style') || '');
        }
        for (let i = 0; i < savedAttrs.length; i++) {
          const [el, snap] = savedAttrs[i];
          for (let j = 0; j < snap.length; j++) {
            const [attr, val] = snap[j];
            if (val === null) el.removeAttribute(attr);
            else el.setAttribute(attr, val);
          }
        }
      }
    });

    for (let i = 0; i < candidates.length; i++) {
      const c = candidates[i];
      let darkCount = 0;
      let validCount = 0;
      let minOrigLum = 1;
      for (let j = 0; j < c.textEls.length; j++) {
        const lum = origLums.get(c.textEls[j]);
        if (lum === undefined || lum < 0) continue;
        validCount++;
        if (lum < minOrigLum) minOrigLum = lum;
        if (lum < 0.38) darkCount++;
      }
      // Author originally wrote dark text -> backdrop is bright -> gently soften backdrop & restore crisp dark ink!
      if (validCount > 0 && darkCount / validCount >= 0.5) {
        if (c.kind === 'bg') {
          this._applyBgImageScrim(c.el, c.bgImg, 0.12);
        } else {
          this._applyBackdropDimFilter(c.el);
        }
        this._markOnLight(c.textEls);
      } else if (c.kind === 'img' && this.probeImage && !this.probedRemoteBackdrops.has(c.el) && (validCount === 0 || minOrigLum < 0.55)) {
        // Cross-origin raster backdrop where original text was NOT explicitly bright white (protects white-text game covers/banners!):
        // probe exact pixel luminance in background via OffscreenCanvas
        this._probeRemoteBackdrop(c.el, c.textEls, c.region);
      }
    }
  }

  _probeRemoteBackdrop(el, textEls, region) {
    if (!this.probeImage || !el || !el.isConnected) return;
    const rawUrl = el.currentSrc || el.getAttribute('src') || '';
    if (!rawUrl || /^data:|^blob:/i.test(rawUrl)) return;
    let absUrl = rawUrl;
    try {
      const base = (typeof document !== 'undefined' && document.baseURI) || undefined;
      absUrl = new URL(rawUrl, base).href;
    } catch { return; }
    if (!/^https?:\/\//i.test(absUrl)) return;
    this.probedRemoteBackdrops.add(el);
    const cacheKey = 'bd|' + absUrl + '|' + (region ? `${region.rx},${region.ry},${region.rw},${region.rh}` : '');
    const gen = this._gen;
    const applyRes = (res) => {
      if (gen !== this._gen || !this.transformer || !el.isConnected) return;
      if (el.getAttribute('data-dl-dim') === '1' || el.getAttribute('data-dl-inv') === '1') return;
      if (res && typeof res.meanLum === 'number' && res.meanLum >= 0.32) {
        this._applyBackdropDimFilter(el);
        const liveTexts = textEls.filter((t) => t && t.isConnected);
        if (liveTexts.length > 0) this._markOnLight(liveTexts);
      }
    };
    if (this.imgProbeCache.has(cacheKey)) {
      applyRes(this.imgProbeCache.get(cacheKey));
      return;
    }
    Promise.resolve(this.probeImage({ url: absUrl, kind: 'backdrop', region })).then((res) => {
      if (this.imgProbeCache.size >= 120) {
        this.imgProbeCache.delete(this.imgProbeCache.keys().next().value);
      }
      this.imgProbeCache.set(cacheKey, res || null);
      applyRes(res);
    }).catch(() => {});
  }

  _probeRemoteLogo(img, rawUrl, isSmallIcon, isSvgImg) {
    if (!this.probeImage || !img || !img.isConnected || this.probedRemoteImgs.has(img)) return;
    let absUrl = rawUrl;
    try {
      const base = (typeof document !== 'undefined' && document.baseURI) || undefined;
      absUrl = new URL(rawUrl, base).href;
    } catch { return; }
    if (!/^https?:\/\//i.test(absUrl)) return;
    this.probedRemoteImgs.add(img);
    const cacheKey = `lg|${isSmallIcon ? 1 : 0}|${isSvgImg ? 1 : 0}|${absUrl}`;
    const gen = this._gen;
    const applyRes = (res) => {
      if (gen !== this._gen || !this.transformer || !img.isConnected) return;
      if (img.getAttribute('data-dl-inv') === '1' || !res) return;
      let shouldInvert = !!res.invert;
      if (!shouldInvert && res.kind === 'svg-text' && typeof res.text === 'string') {
        shouldInvert = this._isDarkMonochromeSvgText(res.text, '');
      }
      if (shouldInvert && this._isOnDarkSurface(img)) {
        this._markInverted(img);
      }
    };
    if (this.imgProbeCache.has(cacheKey)) {
      applyRes(this.imgProbeCache.get(cacheKey));
      return;
    }
    Promise.resolve(this.probeImage({ url: absUrl, kind: 'logo', isSmallIcon: !!isSmallIcon, isSvgImg: !!isSvgImg })).then((res) => {
      if (this.imgProbeCache.size >= 120) {
        this.imgProbeCache.delete(this.imgProbeCache.keys().next().value);
      }
      this.imgProbeCache.set(cacheKey, res || null);
      applyRes(res);
    }).catch(() => {});
  }

  /**
   * Bounded pass detecting bright pastel/light backdrop images, decorative inline SVGs, canvases,
   * and CSS `background-image: url(...)` cards sitting behind overlaid light text (e.g. Optima
   * mint-wave promo card), dimming ONLY bright backdrops behind overlaid light text while leaving
   * standalone photos and dark hero photos 100% untouched.
   */
  scanBrightBackdrops(root) {
    if (!this.transformer) return;
    if (this.isVeilActive && this.isVeilActive()) return;
    if (typeof window === 'undefined' || typeof window.getComputedStyle !== 'function') return;
    const scope = root && root.nodeType === 9 ? root.body : root;
    if (!scope || scope.nodeType !== 1 || !scope.isConnected) return;

    const deadline = performance.now() + BACKDROP_BUDGET_MS;
    const needsOrigTextCheck = [];
    let checks = 0;

    // (a), (b), (c): Positioned/stacked <img>, large decorative <svg>, and <canvas> backdrops
    const mediaNodes = [];
    const sTag = scope.tagName;
    if (sTag === 'IMG' || sTag === 'CANVAS' || (scope.namespaceURI === 'http://www.w3.org/2000/svg' && sTag.toLowerCase() === 'svg')) {
      mediaNodes.push(scope);
    }
    if (typeof scope.querySelectorAll === 'function') {
      const found = scope.querySelectorAll('img,svg,canvas');
      for (let i = 0; i < found.length; i++) mediaNodes.push(found[i]);
    }

    let mediaChecks = 0;
    for (let i = 0; i < mediaNodes.length; i++) {
      if (checks >= MAX_BACKDROP_CHECKS || (mediaChecks >= 16 && performance.now() >= deadline)) break;
      const el = mediaNodes[i];
      if (!el || !el.isConnected) continue;
      if (this.checkedBackdrops.has(el) || el.getAttribute('data-dl-dim') === '1' || el.getAttribute('data-dl-inv') === '1') continue;
      if (!el.getBoundingClientRect) continue;

      const bRect = el.getBoundingClientRect();
      if (bRect.width < 100 || bRect.height < 50) continue;
      checks++;
      mediaChecks++;

      const container = this._findBackdropContainer(el, bRect);
      if (!container || container.tagName === 'HTML') continue;
      // Avoid walking entire document.body unless this is a bounded positioned card backdrop
      if (container.tagName === 'BODY') {
        const vw = window.innerWidth || 1280;
        const vh = window.innerHeight || 900;
        if (bRect.width > vw * 0.95 && bRect.height > vh * 0.95) continue;
      }

      const overlaid = this._findOverlaidLightText(el, bRect, container, true);
      if (!overlaid) continue; // Rule 0: NO overlaid light text -> NEVER touch!

      const tag = el.tagName;
      if (tag === 'IMG' || tag === 'CANVAS') {
        if (tag === 'IMG' && (!el.complete || el.naturalWidth === 0)) {
          this._attachBackdropImgLoadListener(el, container);
          continue;
        }
        this.checkedBackdrops.add(el);
        const meanLum = this._sampleMediaLuminance(el, bRect, overlaid.textRects);
        if (meanLum === null) {
          // Cross-origin tainted canvas: batch original-text-color check + optional background OffscreenCanvas probe!
          let region = null;
          if (tag === 'IMG' && bRect.width > 0 && bRect.height > 0 && overlaid.textRects.length > 0) {
            const union = this._computeOverlapUnion(bRect, overlaid.textRects);
            if (union) {
              region = {
                rx: +Math.max(0, Math.min(1, (union[0] - bRect.left) / bRect.width)).toFixed(3),
                ry: +Math.max(0, Math.min(1, (union[1] - bRect.top) / bRect.height)).toFixed(3),
                rw: +Math.max(0.01, Math.min(1, (union[2] - union[0]) / bRect.width)).toFixed(3),
                rh: +Math.max(0.01, Math.min(1, (union[3] - union[1]) / bRect.height)).toFixed(3),
              };
            }
          }
          needsOrigTextCheck.push({ kind: 'img', el, textEls: overlaid.textEls, region });
        } else if (meanLum >= 0.32) {
          this._applyBackdropDimFilter(el);
          this._markOnLight(overlaid.textEls);
        }
      } else if (el.namespaceURI === 'http://www.w3.org/2000/svg' && tag.toLowerCase() === 'svg') {
        this.checkedBackdrops.add(el);
        const svgLum = this._sampleSvgBackdropLuminance(el);
        if (svgLum === null) {
          needsOrigTextCheck.push({ kind: 'svg', el, textEls: overlaid.textEls });
        } else if (svgLum >= 0.32) {
          this._applyBackdropDimFilter(el);
          this._markOnLight(overlaid.textEls);
        }
      }
    }

    // (d): CSS `background-image: url(...)` containers holding visible light text
    const bgContainers = [];
    if (scope.matches && scope.matches(BG_CONTAINER_SELECTOR)) bgContainers.push(scope);
    if (typeof scope.querySelectorAll === 'function') {
      const found = scope.querySelectorAll(BG_CONTAINER_SELECTOR);
      for (let i = 0; i < found.length; i++) bgContainers.push(found[i]);
    }

    const bgDeadline = performance.now() + BACKDROP_BUDGET_MS;
    let bgChecks = 0;
    for (let i = 0; i < bgContainers.length; i++) {
      if (checks >= MAX_BACKDROP_CHECKS || (bgChecks >= 16 && performance.now() >= bgDeadline)) break;
      const el = bgContainers[i];
      if (!el || !el.isConnected || el.tagName === 'BODY' || el.tagName === 'HTML') continue;
      if (this.checkedBackdrops.has(el) || el.getAttribute('data-dl-dim') === '1' || el.getAttribute('data-dl-inv') === '1') continue;
      if (el.childElementCount === 0 && !(el.textContent && el.textContent.trim())) continue;
      if (!el.getBoundingClientRect) continue;

      const bRect = el.getBoundingClientRect();
      if (bRect.width < 100 || bRect.height < 50) continue;
      checks++;
      bgChecks++;

      let cs;
      try { cs = window.getComputedStyle(el); } catch { continue; }
      const bgImg = cs && cs.backgroundImage ? cs.backgroundImage : '';
      if (!bgImg || bgImg === 'none' || !bgImg.includes('url(')) continue;
      if (this._hasLeadingDarkScrim(bgImg)) continue;

      // Check for overlaid light text inside this container (not sitting on an inner opaque card)
      let overlaid = this._findOverlaidLightText(el, bRect, el, false);
      if (!overlaid && this._hasDirectNonEmptyText(el)) {
        const p = cs.color ? parseColor(cs.color) : null;
        if (p && p[3] >= 0.45 && relativeLuminance(p[0], p[1], p[2]) > 0.48) {
          overlaid = { textEls: [el], textRects: [bRect] };
        }
      }
      if (!overlaid) continue;

      this.checkedBackdrops.add(el);
      needsOrigTextCheck.push({ kind: 'bg', el, textEls: overlaid.textEls, bgImg });
    }

    if (needsOrigTextCheck.length > 0) {
      this._evaluateOrigTextAndDim(needsOrigTextCheck);
    }
  }

  _probeLogoNow(img) {
    if (!img.isConnected || this.probedImgs.has(img) || this.probeCount >= MAX_LOGO_PROBES) return;
    if (!img.complete || img.naturalWidth === 0) {
      // Lazy-loaded image may report `complete === true && naturalWidth === 0` before network fetch!
      this._attachImgLoadListener(img);
      return;
    }
    this.probedImgs.add(img);
    const resolvedSrc = img.currentSrc || img.getAttribute('src') || '';
    if (resolvedSrc) {
      if (/\.(?:jpe?g|avif|bmp)(?:[?#]|$)/i.test(resolvedSrc)) return;
      if (/^data:image\/svg\+xml/i.test(resolvedSrc) && resolvedSrc.length < 8192) {
        if (this._isDarkMonochromeSvgDataUri(resolvedSrc)) this._markInverted(img);
        return;
      }
    }

    const isSvgImg = /\.svg(?:[?#]|$)/i.test(resolvedSrc);
    const nw = img.naturalWidth;
    const nh = img.naturalHeight;
    const rect = (!img.width && !img.height && img.getBoundingClientRect) ? img.getBoundingClientRect() : null;
    const w = img.width || (rect && rect.width > 0 ? rect.width : nw);
    const h = img.height || (rect && rect.height > 0 ? rect.height : nh);
    const inUiChrome = !!(img.closest && img.closest('button,a,header,nav'));
    const isSmallIcon = (w <= 48 && h <= 48) || (isSvgImg && inUiChrome && w <= 64 && h <= 64);
    // Probe small UI icons (e.g. hamburger/chevron .svg/.png) and horizontal navbar logos only
    if (nw < 4 || nh < 4 || w > 340 || h > 120 || (w * h > 28000)) return;

    this.probeCount++;
    try {
      if (!this.probeCanvas) {
        this.probeCanvas = document.createElement('canvas');
        this.probeCanvas.width = PROBE_SIZE;
        this.probeCanvas.height = PROBE_SIZE;
        this.probeCtx = this.probeCanvas.getContext('2d', { willReadFrequently: true });
      }
      const ctx = this.probeCtx;
      if (!ctx) return;
      ctx.clearRect(0, 0, PROBE_SIZE, PROBE_SIZE);
      ctx.drawImage(img, 0, 0, PROBE_SIZE, PROBE_SIZE);
      const data = ctx.getImageData(0, 0, PROBE_SIZE, PROBE_SIZE).data;

      let transparent = 0;
      let visible = 0;
      let dark = 0;
      let colorful = 0;
      for (let i = 0; i < data.length; i += 4) {
        const a = data[i + 3];
        if (a < 20) { transparent++; continue; }
        visible++;
        const r = data[i], g = data[i + 1], b = data[i + 2];
        const luma = r * 0.299 + g * 0.587 + b * 0.114;
        const spread = Math.max(r, g, b) - Math.min(r, g, b);
        // Dark charcoal, navy (#0F2B46, #1a237e), and dark maroon (#6b0f1a) wordmarks count as dark monochrome;
        // for small UI icons also rescue mid-dark neutral grays (#4b5563, #5f6368) without touching colorful icons/flags!
        if (spread > 108 || (spread > 48 && luma > 76)) colorful++;
        if (luma < 82 || (isSmallIcon && luma < 105 && spread <= 32)) dark++;
      }
      const minTransparent = isSvgImg && isSmallIcon ? 8 : 32;
      if (visible >= 6 && transparent >= minTransparent && dark / visible >= 0.84 && colorful / visible <= 0.12) {
        if (this._isOnDarkSurface(img)) {
          this._markInverted(img);
        } else if (isSmallIcon) {
          // Button/surface may still be waiting on remote CSS; allow retry once stylesheets compile
          this.probedImgs.delete(img);
        }
      }
    } catch {
      // Cross-origin tainted canvas (`SecurityError`):
      // 1) External `.svg` text inspection via `fetchCss`
      // 2) Cross-origin raster logo/icon pixel probing in MV3 background via `OffscreenCanvas` (`probeImage`)
      if (resolvedSrc) {
        if (this._isOnDarkSurface(img)) {
          if (isSvgImg || (isSmallIcon && inUiChrome && !RASTER_EXT_RE.test(resolvedSrc))) {
            if (!this.probedBgSvgs.has(img)) {
              this.probedBgSvgs.add(img);
              this._inspectExternalSvgAndInvert(img, resolvedSrc, '');
            }
          } else if (this.probeImage && !/^data:|^blob:/i.test(resolvedSrc)) {
            this._probeRemoteLogo(img, resolvedSrc, isSmallIcon, isSvgImg);
          }
        } else {
          // Surface not dark yet (e.g. remote CSS still loading): allow retry in scanUiIcons!
          this.probedImgs.delete(img);
        }
      }
    }
  }

  _flushEagerLogos() {
    this._eagerLogoRafId = 0;
    const q = this._eagerLogoQueue.splice(0);
    for (let i = 0; i < q.length; i++) {
      this._probeLogoNow(q[i]);
    }
  }

  _scheduleLogoProbe(img) {
    if (this.probedImgs.has(img) || this.probeCount >= MAX_LOGO_PROBES) return;
    const run = () => this._probeLogoNow(img);
    if (typeof requestIdleCallback === 'function') {
      requestIdleCallback(run, { timeout: 120 });
    } else {
      setTimeout(run, 16);
    }
  }

  _markInverted(img) {
    if (img.getAttribute('data-dl-inv') === '1') return;
    img.setAttribute('data-dl-inv', '1');
    this.invertedImgs.add(new WeakRef(img));
    this.stats.iconsInverted++;
  }

  restoreAll() {
    this._gen++;
    if (this.rafId) {
      cancelAnimationFrame(this.rafId);
      this.rafId = 0;
    }
    if (this.uiIconRafId) {
      if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(this.uiIconRafId);
      else clearTimeout(this.uiIconRafId);
      this.uiIconRafId = 0;
    }
    if (this._eagerLogoRafId) {
      if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(this._eagerLogoRafId);
      else clearTimeout(this._eagerLogoRafId);
      this._eagerLogoRafId = 0;
    }
    this._eagerLogoQueue.length = 0;
    this._inlineStyleCache.clear();
    this.pendingUiRoots.clear();
    this.queue.length = 0;
    if (this.imgObserver) {
      this.imgObserver.disconnect();
      this.imgObserver = null;
    }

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

    const clearAttrRefs = (set, attr) => {
      for (const ref of set) {
        const el = ref.deref();
        if (el) el.removeAttribute(attr);
      }
      set.clear();
    };
    clearAttrRefs(this.invertedImgs, 'data-dl-inv');
    clearAttrRefs(this.dimmedEls, 'data-dl-dim');
    clearAttrRefs(this.onLightEls, 'data-dl-on-light');
    clearAttrRefs(this.invCtrlEls, 'data-dl-inv-ctrl');
    clearAttrRefs(this.pseudoBarEls, 'data-dl-pseudo-bar');

    this.probedImgs = new WeakSet();
    this.probedBgSvgs = new WeakSet();
    this.probedRemoteImgs = new WeakSet();
    this.probedRemoteBackdrops = new WeakSet();
    this.checkedBackdrops = new WeakSet();
    this.invCtrlState = new WeakMap();
    this.imgProbeCache = new Map();
    this.loadListenedImgs = new WeakSet();
    this.backdropLoadImgs = new WeakSet();
    this.svgKindCache = new WeakMap();
    this.probeCount = 0;
    this.stats = { inlineTouched: 0, iconsInverted: 0 };
    this._onVarUse = this.varGraph ? (n, r) => this.varGraph.addUse(n, r) : null;
    this._rwOpts = { smartIcons: this.smartIcons };
  }
}
