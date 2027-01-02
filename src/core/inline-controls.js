// Inverted monochrome selected pills / active buttons (`data-dl-inv-ctrl="1"`) scanner
// attached to InlineEngine.prototype.

import { ROLE } from './constants.js';
import { parseColor } from './color-parse.js';
import { relativeLuminance } from './color-math.js';
import { inlineControlHelperMethods, getElWin, INV_CTRL_EXCLUDED_TAGS } from './inline-controls-helpers.js';

const INV_CTRL_BUDGET_MS = 6.0;
const INV_CTRL_AMORTIZE_BUDGET_MS = 14.0;
const MAX_INV_CTRL_CHECKS = 320;
const MAX_INV_CLASS_CACHE = 512;
const INV_CTRL_SELECTOR =
  'button,[role="button"],[role="tab"],[role="option"],[role="radio"],[role="menuitemradio"],' +
  '[aria-selected="true"],[aria-current],[aria-pressed="true"],[aria-checked="true"],' +
  '[data-state="active"],[data-state="on"],[data-state="checked"],[data-active="true"],[data-selected="true"],' +
  'label,a,[class*="active" i],[class*="selected" i],[class*="chip" i],[class*="pill" i],' +
  '[class*="option" i],[class*="variant" i],[class*="tab-" i],[class*="-tab" i],[class~="tab"],[class*="btn" i],' +
  '[class*="bg-black"],[class*="bg-zinc-9"],[class*="bg-neutral-9"],[class*="bg-gray-9"],[class*="bg-slate-9"],' +
  '[data-dl-inv-ctrl="1"]';
const HAS_BG_STYLE_RE = /background/i;
const CTRL_STYLE_PROPS = new Set(['background-color', 'background', 'color']);
const CTRL_BG_ATTRS = new Set(['bgcolor']);
const CTRL_ATTR_PROPS = new Set(['fill', 'stroke', 'color']);

export const inlineControlMethods = {
  _markInvertedCtrl(el, hasOpaqueBorder = false, skipBlendNorm = false) {
    if (this.onNeedOverlay) this.onNeedOverlay();
    if (el.getAttribute('data-dl-inv-ctrl') !== '1') {
      el.setAttribute('data-dl-inv-ctrl', '1');
      const ref = new WeakRef(el);
      this.invCtrlEls.add(ref);
      this._hasLightZone = true;
      if (this._invCtrlRefMap) this._invCtrlRefMap.set(el, ref);
    }
    if (hasOpaqueBorder) el.setAttribute('data-dl-inv-bd', '1');
    else el.removeAttribute('data-dl-inv-bd');
    // Revert DarkLite's own inline `!important` rewrites on the control and its text children
    // so `[data-dl-inv-ctrl="1"]` in overlaySheet wins the CSS cascade (critical for HTML email buttons!)
    this._revertInlineProp(el, 'background-color');
    this._revertInlineProp(el, 'background');
    this._revertInlineProp(el, 'color');
    if (hasOpaqueBorder) this._revertInlineProp(el, 'border-color');
    // Ensure child icons & links inside a newly-light selected pill don't stay white-on-white
    if (typeof el.querySelectorAll === 'function') {
      const textKids = el.querySelectorAll('a,span,p,div,strong,b,em,small');
      for (let i = 0; i < Math.min(textKids.length, 16); i++) {
        this._revertInlineProp(textKids[i], 'color');
        this._revertInlineProp(textKids[i], 'background-color');
        this._revertInlineProp(textKids[i], 'background');
      }
      const pseudos = el.querySelectorAll('[data-dl-pseudo-bar]');
      for (let i = 0; i < pseudos.length; i++) pseudos[i].removeAttribute('data-dl-pseudo-bar');
      const shapes = el.querySelectorAll('svg path,svg rect,svg circle,svg ellipse,svg polygon,svg polyline,svg line');
      for (let i = 0; i < Math.min(shapes.length, 24); i++) {
        this._revertInlineProp(shapes[i], 'fill');
        this._revertInlineProp(shapes[i], 'stroke');
      }
    }
    if (!skipBlendNorm) this._normalizeInvertBlend(el);
  },

  _unmarkInvertedCtrl(el) {
    el.removeAttribute('data-dl-inv-ctrl');
    el.removeAttribute('data-dl-inv-bd');
    if (this._invCtrlRefMap) {
      const ref = this._invCtrlRefMap.get(el);
      if (ref) {
        this.invCtrlEls.delete(ref);
        this._invCtrlRefMap.delete(el);
        if (this.invCtrlEls.size === 0 && this.onLightEls.size === 0) this._hasLightZone = false;
      }
    }
    // Re-process inline & SVG styles that `_markInvertedCtrl` reverted when the control toggles off
    if (this.transformer && el && el.isConnected) {
      if (el.hasAttribute('style') && typeof this._processInlineStyle === 'function') {
        this._processInlineStyle(el);
      }
      if (typeof el.querySelectorAll === 'function') {
        const textKids = el.querySelectorAll('a,span,p,div,strong,b,em,small');
        for (let i = 0; i < Math.min(textKids.length, 16); i++) {
          if (textKids[i].hasAttribute('style') && typeof this._processInlineStyle === 'function') {
            this._processInlineStyle(textKids[i]);
          }
        }
        const shapes = el.querySelectorAll('svg path,svg rect,svg circle,svg ellipse,svg polygon,svg polyline,svg line');
        for (let i = 0; i < Math.min(shapes.length, 24); i++) {
          const sh = shapes[i];
          if (sh.hasAttribute('style') && typeof this._processInlineStyle === 'function') {
            this._processInlineStyle(sh, false, undefined, true);
          }
          if (typeof this._processSvgElement === 'function') {
            this._processSvgElement(sh);
          }
        }
      }
    }
  },

  _isLightNeutralColor(cssColor, minLum = 0.62, maxSpread = 28) {
    if (!cssColor || cssColor === 'none' || cssColor === 'transparent') return false;
    const p = parseColor(cssColor.trim());
    if (!p || p[3] < 0.55) return false;
    const lum = relativeLuminance(p[0], p[1], p[2]);
    const spread = Math.max(p[0], p[1], p[2]) - Math.min(p[0], p[1], p[2]);
    return lum > minLum && spread < maxSpread;
  },

  _hasLightNeutralSvgIcon(el, minLum = 0.62, maxSpread = 28, firstSvg = null) {
    const svgs = firstSvg ? [firstSvg] : (el.querySelectorAll ? el.querySelectorAll('svg') : []);
    for (let i = 0; i < Math.min(svgs.length, 3); i++) {
      const svg = svgs[i];
      let scs;
      try { scs = getElWin(svg).getComputedStyle(svg); } catch { continue; }
      if (scs && this._isLightNeutralColor(scs.color, minLum, maxSpread)) {
        if (svg.querySelector('path,rect,circle,ellipse,polygon,polyline,line')) return true;
      }
      const shapes = svg.querySelectorAll('path,rect,circle,ellipse,polygon,polyline,line');
      for (let j = 0; j < Math.min(shapes.length, 12); j++) {
        let pcs;
        try { pcs = getElWin(shapes[j]).getComputedStyle(shapes[j]); } catch { continue; }
        if (!pcs) continue;
        if (this._isLightNeutralColor(pcs.fill, minLum, maxSpread) ||
            (parseFloat(pcs.strokeWidth) > 0 && this._isLightNeutralColor(pcs.stroke, minLum, maxSpread))) {
          return true;
        }
      }
    }
    return false;
  },

  _readControlFgIsLightNeutral(el, hasText, hasSvgIcon, minLum, maxSpread, firstSvg = null, kidColors = null, elWin = null) {
    const view = elWin || getElWin(el);
    let cs;
    try { cs = view.getComputedStyle(el); } catch { return false; }
    if (hasText) {
      if (cs && this._isLightNeutralColor(cs.color, minLum, maxSpread)) return true;
      if (typeof el.querySelectorAll === 'function') {
        // Optional `kidColors` cache ({ kids, cs }): populated on the first call and reused by
        // the tighter (0.62, 28) fast-path so each child's getComputedStyle runs only once.
        let kids = null;
        if (kidColors) {
          if (kidColors.kids === null || kidColors.el !== el) {
            kidColors.el = el;
            kidColors.kids = el.querySelectorAll('span,p,div,strong,b,em,small,a');
            kidColors.cs = [];
          }
          kids = kidColors.kids;
        } else {
          kids = el.querySelectorAll('span,p,div,strong,b,em,small,a');
        }
        for (let i = 0; i < Math.min(kids.length, 6); i++) {
          if (!this._hasDirectNonEmptyText(kids[i])) continue;
          try {
            let kcs;
            if (kidColors) {
              kcs = kidColors.cs[i];
              if (kcs === undefined) {
                kcs = view.getComputedStyle(kids[i]);
                kidColors.cs[i] = kcs;
              }
            } else {
              kcs = view.getComputedStyle(kids[i]);
            }
            if (kcs && this._isLightNeutralColor(kcs.color, minLum, maxSpread)) return true;
          } catch {}
        }
      }
      return false;
    }
    if (hasSvgIcon) {
      return this._hasLightNeutralSvgIcon(el, minLum, maxSpread, firstSvg);
    }
    return false;
  },

  _detectNativeBaseCanvas(el) {
    try {
      const doc = (el && el.ownerDocument) || (typeof document !== 'undefined' ? document : null);
      const win = (doc && doc.defaultView) || (typeof window !== 'undefined' ? window : null);
      if (!doc || !win || typeof win.getComputedStyle !== 'function') return [255, 255, 255];
      const pDark = !!(win.matchMedia && win.matchMedia('(prefers-color-scheme: dark)').matches);
      const r = doc.documentElement ? win.getComputedStyle(doc.documentElement) : null, b = doc.body ? win.getComputedStyle(doc.body) : null;
      const cs = ((r && r.colorScheme) || '') + ' ' + ((b && b.colorScheme) || '');
      if (/\bonly\s+dark\b|^\s*dark\s*$/i.test(cs) || (pDark && /\bdark\b/i.test(cs))) return [18, 18, 18];
    } catch {}
    return [255, 255, 255];
  },

  _getOriginalAncestorSurfaceLum(el, preBaseCanvas = null) {
    // Called inside `withoutOwnSheets()` so DarkLite CSS sheets are detached.
    // Walk up ancestors to composite their original (pre-DarkLite) background colors.
    const layers = [];
    let p = el.parentElement;
    let depth = 0;
    let baseCanvas = null;
    let opaqueAncestor = null;
    while (p && p.nodeType === 1 && depth < 16) {
      if (layers.length === 0 && this._origSurfLumCache) {
        const rec = this._origSurfLumCache.get(p);
        if (rec && rec.gen === this.sheetGen) return rec.lum;
      }
      let bg = null;
      const smap = this.origStyles && this.origStyles.get(p);
      if (smap && smap.size > 0) {
        const origBgColor = smap.get('background-color');
        const origBg = smap.get('background');
        const raw = (origBgColor && origBgColor.value) || (origBg && origBg.value) || '';
        if (raw) bg = parseColor(raw.trim());
      }
      if (!bg) {
        const amap = this.origAttrs && this.origAttrs.get(p);
        const origBgAttr = amap && amap.get('bgcolor');
        if (origBgAttr) bg = parseColor(String(origBgAttr).trim());
      }
      if (!bg) {
        try {
          const pcs = getElWin(p).getComputedStyle(p);
          if (pcs && pcs.backgroundColor) bg = parseColor(pcs.backgroundColor);
        } catch {}
      }
      if (bg && bg[3] > 0.05) {
        if (bg[3] >= 0.92) {
          baseCanvas = [bg[0], bg[1], bg[2]];
          opaqueAncestor = p;
          break;
        }
        layers.push(bg);
      }
      p = p.parentElement;
      depth++;
    }
    if (!baseCanvas) baseCanvas = preBaseCanvas || this._detectNativeBaseCanvas(el);
    let r = baseCanvas[0], g = baseCanvas[1], b = baseCanvas[2];
    for (let i = layers.length - 1; i >= 0; i--) {
      const a = layers[i][3];
      r = layers[i][0] * a + r * (1 - a);
      g = layers[i][1] * a + g * (1 - a);
      b = layers[i][2] * a + b * (1 - a);
    }
    const lum = relativeLuminance(r, g, b);
    if (opaqueAncestor && layers.length === 0) {
      if (!this._origSurfLumCache) this._origSurfLumCache = new WeakMap();
      this._origSurfLumCache.set(opaqueAncestor, { gen: this.sheetGen, lum });
    }
    return lum;
  },

  ...inlineControlHelperMethods,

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
    const scopes = Array.isArray(root) ? root : [root];
    const lists = [];
    const direct = [];
    let firstEl = null;
    for (let s = 0; s < scopes.length; s++) {
      const r = scopes[s];
      const scope = r && r.nodeType === 9 ? r.body : r;
      if (!scope || scope.nodeType !== 1 || !scope.isConnected) continue;
      if (
        (scope.matches && scope.matches(INV_CTRL_SELECTOR)) ||
        (scope.tagName === 'TD' && ((scope.getAttribute && scope.getAttribute('bgcolor') !== null) || HAS_BG_STYLE_RE.test((scope.getAttribute && scope.getAttribute('style')) || '') || (typeof scope.className === 'string' && scope.className.trim().length > 0)) && scope.querySelector && scope.querySelector('a')) ||
        (scope.tagName === 'DIV' && (HAS_BG_STYLE_RE.test((scope.getAttribute && scope.getAttribute('style')) || '') || (typeof scope.className === 'string' && scope.className.trim().length > 0)) && scope.querySelector && scope.querySelector(':scope > a'))
      ) {
        direct.push(scope);
        if (!firstEl) firstEl = scope;
      }
      if (typeof scope.querySelectorAll === 'function') {
        const found = scope.querySelectorAll(INV_CTRL_SELECTOR);
        if (found.length > 0) {
          lists.push(found);
          if (!firstEl) firstEl = found[0];
        }
      }
    }
    if (direct.length > 0) lists.unshift(direct);
    if (!firstEl) return;

    const scopeView = getElWin(firstEl);
    const vw = (scopeView && scopeView.innerWidth) || (typeof window !== 'undefined' && window.innerWidth) || 1280;
    const tStart = performance.now();
    const baseDeadline = tStart + INV_CTRL_BUDGET_MS;
    const amortizeDeadline = tStart + INV_CTRL_AMORTIZE_BUDGET_MS;
    const verifyList = [];
    const pendingByClassKey = new Map();
    const surfBgCache = new Map();
    const curGen = this.sheetGen;
    if (!this.invClassCache || this._invClassCacheGen !== curGen) {
      this.invClassCache = new Map();
      this.invStableClassCache = new Map();
      this._invClassCacheGen = curGen;
      // Compute tight upper bound for DarkLite-transformed original dark neutral backgrounds (obgLum < 0.095 -> rgb <= 86)
      let maxLum = 0.08;
      if (typeof this.transformer.transformRgba === 'function') {
        const hi = this.transformer.transformRgba(86, 86, 86, 1, ROLE.BG);
        if (hi) maxLum = Math.min(0.08, relativeLuminance(hi[0], hi[1], hi[2]) + 0.008);
      }
      this._darkBgMaxLum = maxLum;
    }
    const darkBgMaxLum = this._darkBgMaxLum || 0.08;
    let checks = 0;
    const pendingWrites = [];
    const pendingMarkedSet = new Set();
    const pendingUnmarkedSet = new Set();
    const recheckMarked = [];

    const queueMark = (el, hasBd) => { pendingWrites.push([1, el, !!hasBd]); pendingMarkedSet.add(el); pendingUnmarkedSet.delete(el); };
    const queueUnmark = (el) => { pendingWrites.push([0, el, false]); pendingUnmarkedSet.add(el); pendingMarkedSet.delete(el); };
    const flushPendingWrites = () => {
      if (pendingWrites.length === 0) return;
      const batch = pendingWrites.splice(0);
      const blendTargets = [];
      for (let k = 0; k < batch.length; k++) if (batch[k][0] === 1) this._collectInvertBlendTargets(batch[k][1], blendTargets);
      for (let k = 0; k < batch.length; k++) {
        const w = batch[k];
        if (w[0] === 1) this._markInvertedCtrl(w[1], w[2], true);
        else this._unmarkInvertedCtrl(w[1]);
      }
      if (blendTargets.length > 0) this._applyInvertBlendNorm(blendTargets);
    };

    const evalCandidate = (el, sig, cached, strippedMark) => {
      // Check non-layout computed backgroundColor BEFORE `getBoundingClientRect()` inside `_isEligibleInvControl`
      // (eliminates 280+ layout queries on transparent <a> links & unstyled buttons!)
      let cs;
      const elWin = getElWin(el);
      try { cs = elWin.getComputedStyle(el); } catch { return; }
      if (!cs || cs.visibility === 'hidden') return;
      if (typeof this._ctrlSitsOnLightMedia === 'function' && this._ctrlSitsOnLightMedia(el)) {
        if (strippedMark || el.getAttribute('data-dl-inv-ctrl') === '1') queueUnmark(el);
        this.invCtrlState.set(el, { sig, sheetGen: curGen, inverted: false });
        if (strippedMark) this._recordInvCtrlHistory(el, sig, curGen, false, false);
        return;
      }

      // Visual fingerprint fast-skip: if this element was already verified non-inverted at this sheetGen
      // and neither its rendered bg/fg colors nor any positive selection attribute changed (e.g. hover/focus/
      // tooltip `data-state` or border-only class toggles), skip layout & `withoutOwnSheets()` completely!
      const bgCss = cs.backgroundColor || '';
      const bgImg = cs.backgroundImage || '';
      let posSelSig;
      let fgCss;
      if (
        !strippedMark &&
        cached &&
        cached.sheetGen === curGen &&
        !cached.inverted &&
        cached.bgCss !== undefined &&
        cached.bgCss === bgCss &&
        cached.bgImg === bgImg
      ) {
        posSelSig = this._invCtrlPosSelSig(el);
        if (cached.posSelSig === posSelSig) {
          if (cached.fgCss === undefined) {
            cached.sig = sig;
            return;
          }
          fgCss = this._invCtrlFgSig(el, cs);
          if (cached.fgCss === fgCss) {
            cached.sig = sig;
            return;
          }
        }
      }

      const reject = (rejectFgCss) => {
        if (posSelSig === undefined) posSelSig = this._invCtrlPosSelSig(el);
        const rec = { sig, sheetGen: curGen, inverted: false, bgCss, bgImg, posSelSig };
        if (rejectFgCss !== undefined) rec.fgCss = rejectFgCss;
        this.invCtrlState.set(el, rec);
        if (strippedMark) this._recordInvCtrlHistory(el, sig, curGen, false, false);
      };
      // Fast-reject transparent or image-backed controls before calling `_invCtrlFgSig` / `_invCtrlPosSelSig`.
      const isFastTransparent = !bgCss || bgCss === 'rgba(0, 0, 0, 0)' || bgCss === 'transparent';
      if ((bgImg && bgImg !== 'none') || isFastTransparent) {
        if (isFastTransparent && (!bgImg || bgImg === 'none') && isBarePlainA(el)) bareTransparentA++;
        if (this.invStableClassCache && this.invStableClassCache.size === 0) {
          if (cached || strippedMark) reject();
          else this.invCtrlState.set(el, { sig, sheetGen: curGen, inverted: false, bgCss, bgImg });
          return;
        }
      } else if (isBarePlainA(el)) {
        bareTransparentA = -1e9;
      }
      if (posSelSig === undefined) posSelSig = this._invCtrlPosSelSig(el);
      if (fgCss === undefined) fgCss = this._invCtrlFgSig(el, cs);
      // Transition-in-flight stable class cache (only when invStableClassCache is non-empty)
      let isHoverOrFocus = -1;
      let preSurf = null;
      let stableKey = '';
      if (this.invStableClassCache && this.invStableClassCache.size > 0) {
        const td = cs.transitionDuration;
        if (td && td !== '0s' && td !== '0ms') {
          isHoverOrFocus = (el.matches && (() => { try { return el.matches(':hover,:focus') ? 1 : 0; } catch { return 0; } })()) || 0;
          if (!isHoverOrFocus) {
            preSurf = this._findNearestAncestorSurface(el, surfBgCache);
            stableKey = this._getInvCtrlStableKey(el, posSelSig, preSurf);
            const stHit = stableKey && this.invStableClassCache.get(stableKey);
            if (stHit) {
              const effInv = stHit.inverted && !this._hasInvertedAncestor(el, pendingMarkedSet, pendingUnmarkedSet);
              if (effInv) {
                queueMark(el, stHit.hasBorder);
                this.invCtrlState.set(el, { sig, sheetGen: curGen, inverted: true, hasBorder: stHit.hasBorder });
              } else {
                this.invCtrlState.set(el, { sig, sheetGen: curGen, inverted: false, bgCss, bgImg, posSelSig });
              }
              this._recordInvCtrlHistory(el, sig, curGen, effInv, stHit.hasBorder);
              return;
            }
          }
        }
      }

      if (bgImg && bgImg !== 'none') { reject(); return; }
      const bg = bgCss ? parseColor(bgCss) : null;
      if (!bg || bg[3] < 0.85) { reject(); return; }
      const bgLum = relativeLuminance(bg[0], bg[1], bg[2]);
      const bgSpread = Math.max(bg[0], bg[1], bg[2]) - Math.min(bg[0], bg[1], bg[2]);
      if (bgLum >= darkBgMaxLum || bgSpread >= 26) { reject(); return; }

      // Fast-reject elements whose original inline background was already light or chromatic
      // BEFORE calling `_isEligibleInvControl` (`getBoundingClientRect()` layout flush!).
      const origMap = this.origStyles && this.origStyles.get(el);
      if (origMap) {
        const origBgRec = origMap.get('background-color') || origMap.get('background');
        const origBgVal = origBgRec && origBgRec.value;
        if (origBgVal && (origBgVal.indexOf('(') === -1 || /^(?:rgba?|hsla?)\(/i.test(origBgVal))) {
          const obg = parseColor(origBgVal);
          if (obg && obg[3] >= 0.85 && (relativeLuminance(obg[0], obg[1], obg[2]) >= 0.095 || Math.max(obg[0], obg[1], obg[2]) - Math.min(obg[0], obg[1], obg[2]) >= 26)) {
            reject();
            return;
          }
        }
      }

      const info = this._isEligibleInvControl(el, vw);
      if (info === 'unlaid') return;
      if (!info) {
        this.invCtrlState.set(el, { sig, sheetGen: curGen, inverted: false });
        if (strippedMark) this._recordInvCtrlHistory(el, sig, curGen, false, false);
        return;
      }
      checks++;

      // Kid color cache so the (0.50, 36) probe and the (0.62, 28) fast-path never call
      // `view.getComputedStyle(kids[i])` twice per child.
      const kidColors = info.hasText ? { kids: null, cs: [] } : null;
      if (!info.isSolidBadge && !this._readControlFgIsLightNeutral(el, info.hasText, info.hasSvgIcon, 0.50, 36, null, kidColors, elWin)) { reject(fgCss); return; }

      // Skip elements inside an already-inverted control (they can never be inverted themselves)
      if (this._hasInvertedAncestor(el, pendingMarkedSet, pendingUnmarkedSet)) {
        this.invCtrlState.set(el, { sig, sheetGen: curGen, inverted: false, bgCss, bgImg, fgCss, posSelSig });
        return;
      }

      const surf = preSurf || this._findNearestAncestorSurface(el, surfBgCache);
      if (!stableKey) {
        if (isHoverOrFocus === -1) {
          isHoverOrFocus = 0;
          if (el.matches) { try { if (el.matches(':hover,:focus')) isHoverOrFocus = 1; } catch {} }
        }
        if (!isHoverOrFocus) stableKey = this._getInvCtrlStableKey(el, posSelSig, surf);
      }

      // Mathematical strictly-darker-than-canvas fast-path (non-OLED themes only):
      // In ThemeTransformer, EVERY light/white original background (`L >= 0.50`) maps to `outLum >= transformer.bgLum`.
      // Only genuine original dark backgrounds (`#000..#141414`) can map strictly below `bgLum * 0.78`!
      // When sitting directly on the confirmed-light page canvas (`!surf.el`) or on a previously verified light surface,
      // confirm solid badges (or verified light-neutral text/icon pills) directly with ZERO `withoutOwnSheets()`!
      if (
        !this.transformer.isOled &&
        this.transformer.bgLum > 0.005 &&
        bgLum < this.transformer.bgLum * 0.78
      ) {
        const surfRec = surf.el && this._origSurfLumCache ? this._origSurfLumCache.get(surf.el) : null;
        const surfKnownLight = !surf.el || (!!surfRec && surfRec.gen === this.sheetGen && surfRec.lum >= 0.30);
        if (surfKnownLight && (info.isSolidBadge || this._readControlFgIsLightNeutral(el, info.hasText, info.hasSvgIcon, 0.62, 28, null, kidColors, elWin))) {
          let hasBd = false;
          const bStyle = cs.borderTopStyle;
          if (bStyle && bStyle !== 'none' && bStyle !== 'hidden') {
            const bd = cs.borderTopColor ? parseColor(cs.borderTopColor) : null;
            if (bd && bd[3] >= 0.5 && relativeLuminance(bd[0], bd[1], bd[2]) < 0.18) hasBd = true;
          }
          queueMark(el, hasBd);
          this.invCtrlState.set(el, { sig, sheetGen: curGen, inverted: true, hasBorder: hasBd });
          this._recordInvCtrlHistory(el, sig, curGen, true, hasBd);
          const ck = this._getInvCtrlClassKey(el, posSelSig, bgCss, bgImg, fgCss, info, surf);
          if (ck && this.invClassCache.size < MAX_INV_CLASS_CACHE) {
            this.invClassCache.set(ck, { inverted: true, hasBorder: hasBd });
          }
          if (stableKey && this.invStableClassCache && this.invStableClassCache.size < MAX_INV_CLASS_CACHE) {
            this.invStableClassCache.set(stableKey, { inverted: true, hasBorder: hasBd });
          }
          return;
        }
      }

      // Cross-element class+surface cache: identical Tailwind/component controls reuse verified pre-DarkLite result with 0 withoutOwnSheets()!
      const classKey = this._getInvCtrlClassKey(el, posSelSig, bgCss, bgImg, fgCss, info, surf);
      if (classKey) {
        const clsHit = this.invClassCache.get(classKey);
        if (clsHit) {
          const effInv = clsHit.inverted && !this._hasInvertedAncestor(el, pendingMarkedSet, pendingUnmarkedSet);
          if (effInv) {
            queueMark(el, clsHit.hasBorder);
            this.invCtrlState.set(el, { sig, sheetGen: curGen, inverted: true, hasBorder: clsHit.hasBorder });
          } else {
            this.invCtrlState.set(el, { sig, sheetGen: curGen, inverted: false, bgCss, bgImg, fgCss, posSelSig });
          }
          this._recordInvCtrlHistory(el, sig, curGen, effInv, clsHit.hasBorder);
          return;
        }
        const pendingRep = pendingByClassKey.get(classKey);
        if (pendingRep) {
          if (!pendingRep.peers) pendingRep.peers = [];
          pendingRep.peers.push({ el, sig, bgCss, bgImg, fgCss, posSelSig });
          return;
        }
      }

      const item = {
        el, sig, alreadyMarked: false,
        hasText: info.hasText, hasSvgIcon: info.hasSvgIcon, isSolidBadge: info.isSolidBadge,
        bgCss, bgImg, fgCss, posSelSig, classKey, stableKey, peers: null,
      };
      verifyList.push(item);
      if (classKey) pendingByClassKey.set(classKey, item);
    };

    // Pure read-only pass: lazy candidate expansion & zero DOM writes inside this loop
    let bareTransparentA = 0;
    const isBarePlainA = (el) => el.tagName === 'A' && !el.className && !el.id &&
      !(el.hasAttribute && (el.hasAttribute('style') || el.hasAttribute('role') || el.hasAttribute('data-state') || el.hasAttribute('aria-selected') || el.hasAttribute('aria-current') || el.hasAttribute('aria-pressed') || el.hasAttribute('aria-checked')));
    const seen = new Set();
    const visitedWrappers = new Set();
    let idx = 0;
    let stopped = false;
    const visitEl = (el) => {
      if (stopped || !el || el.nodeType !== 1 || seen.has(el)) return;
      seen.add(el);
      const deadline = verifyList.length > 0 ? amortizeDeadline : baseDeadline;
      if (checks >= MAX_INV_CTRL_CHECKS || ((checks >= 16 || (idx & 7) === 7) && performance.now() >= deadline)) {
        stopped = true;
        return;
      }
      idx++;
      if (!el.isConnected || INV_CTRL_EXCLUDED_TAGS.has(el.tagName)) return;
      const alreadyMarked = el.getAttribute('data-dl-inv-ctrl') === '1';
      if (!alreadyMarked && bareTransparentA >= 16 && isBarePlainA(el)) return;
      const sig = this._invCtrlSig(el);
      const cached = this.invCtrlState.get(el);
      if (cached && cached.sig === sig && cached.sheetGen === curGen) {
        if (cached.inverted && !alreadyMarked) queueMark(el, !!cached.hasBorder);
        else if (!cached.inverted && alreadyMarked) queueUnmark(el);
        return;
      }
      const hist = this.invCtrlHistory && this.invCtrlHistory.get(el);
      const hRec = hist && hist.get(sig);
      if (hRec && hRec.sheetGen === curGen) {
        const effInv = hRec.inverted && !this._hasInvertedAncestor(el, pendingMarkedSet, pendingUnmarkedSet);
        if (effInv) queueMark(el, !!hRec.hasBorder);
        else if (alreadyMarked) queueUnmark(el);
        this.invCtrlState.set(el, { sig, sheetGen: curGen, inverted: effInv, hasBorder: !!hRec.hasBorder });
        return;
      }
      if (alreadyMarked) {
        const info = this._isEligibleInvControl(el, vw);
        if (!info) {
          queueUnmark(el);
          this.invCtrlState.set(el, { sig, sheetGen: curGen, inverted: false });
          this._recordInvCtrlHistory(el, sig, curGen, false, false);
          return;
        }
        recheckMarked.push({ el, sig, cached });
        return;
      }
      evalCandidate(el, sig, cached, false);
    };
    const visitAnchorWrapper = (aEl) => {
      let cur = aEl.parentElement;
      for (let depth = 0; !stopped && cur && cur.nodeType === 1 && depth < 3; depth++, cur = cur.parentElement) {
        if (visitedWrappers.has(cur)) break;
        visitedWrappers.add(cur);
        const ct = cur.tagName;
        if (ct === 'BODY' || ct === 'HTML' || ct === 'TABLE' || ct === 'TR' || ct === 'MAIN' || ct === 'SECTION' || ct === 'ARTICLE') break;
        const hasBgAttr = ct === 'TD' && cur.getAttribute && cur.getAttribute('bgcolor') !== null;
        const stAttr = cur.getAttribute && cur.getAttribute('style');
        const hasBgStyle = !!stAttr && HAS_BG_STYLE_RE.test(stAttr);
        const hasClass = typeof cur.className === 'string' && cur.className.trim().length > 0;
        const isCompact = typeof cur.childElementCount !== 'number' || cur.childElementCount <= 2;
        if (ct === 'TD' && (hasBgAttr || hasBgStyle || (hasClass && isCompact))) { visitEl(cur); break; }
        if (ct === 'DIV' || ct === 'SPAN' || ct === 'P') {
          if (hasBgStyle) visitEl(cur);
          else if (depth === 0 && hasClass && isCompact) {
            let hasProse = false;
            for (let n = cur.firstChild; n; n = n.nextSibling) {
              if (n.nodeType === 3 && n.nodeValue && n.nodeValue.trim()) { hasProse = true; break; }
            }
            if (!hasProse) visitEl(cur);
          }
        }
      }
    };
    for (let l = 0; !stopped && l < lists.length; l++) {
      const list = lists[l];
      for (let i = 0; !stopped && i < list.length; i++) {
        const el = list[i];
        visitEl(el);
        if (!stopped && el && el.tagName === 'A') visitAnchorWrapper(el);
      }
    }

    // Flush all deferred DOM writes in a single write phase
    flushPendingWrites();

    // Rare mini-batch: previously-marked controls whose sig or sheetGen changed.
    // Suppress CSS transitions via `[data-dl-recheck="1"]` (in overlaySheet) BEFORE stripping
    // `data-dl-inv-ctrl="1"` so controls with `transition-colors`/`transition-all` don't start
    // interpolating from `#d6d7d7` -> dark and fool `evalCandidate` with a stale light `bgLum`!
    try {
      if (recheckMarked.length > 0) {
        for (let i = 0; i < recheckMarked.length; i++) {
          recheckMarked[i].el.setAttribute('data-dl-recheck', '1');
          this._unmarkInvertedCtrl(recheckMarked[i].el);
        }
        for (let i = 0; i < recheckMarked.length; i++) {
          const r = recheckMarked[i];
          evalCandidate(r.el, r.sig, r.cached, true);
        }
        flushPendingWrites();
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
            if (item.alreadyMarked) {
              el.removeAttribute('data-dl-inv-ctrl');
              el.removeAttribute('data-dl-inv-bd');
            }
            this._snapshotTempRestore(el, CTRL_STYLE_PROPS, CTRL_BG_ATTRS, savedInline, savedAttrs);
            if (item.hasSvgIcon && typeof el.querySelectorAll === 'function') {
              const shapes = el.querySelectorAll('svg,svg path,svg rect,svg circle,svg ellipse,svg polygon,svg polyline,svg line');
              for (let j = 0; j < Math.min(shapes.length, 16); j++) {
                this._snapshotTempRestore(shapes[j], null, CTRL_ATTR_PROPS, savedInline, savedAttrs);
              }
            }
          }

          const confirmedBorder = new Array(verifyList.length).fill(false);
          const batchBaseCanvas = verifyList.length > 0 ? this._detectNativeBaseCanvas(verifyList[0].el) : [255, 255, 255];
          for (let i = 0; i < verifyList.length; i++) {
            const item = verifyList[i];
            const el = item.el;
            let ocs;
            try { ocs = getElWin(el).getComputedStyle(el); } catch { continue; }
            if (!ocs || (ocs.backgroundImage && ocs.backgroundImage !== 'none')) continue;
            const obg = ocs.backgroundColor ? parseColor(ocs.backgroundColor) : null;
            if (!obg || obg[3] < 0.85) continue;
            const obgLum = relativeLuminance(obg[0], obg[1], obg[2]);
            const obgSpread = Math.max(obg[0], obg[1], obg[2]) - Math.min(obg[0], obg[1], obg[2]);
            if (obgLum >= 0.095 || obgSpread >= 26) continue;

            if (item.isSolidBadge || this._readControlFgIsLightNeutral(el, item.hasText, item.hasSvgIcon, 0.62, 28, item.svgEl)) {
              // Only invert monochrome dark controls that originally sat on a LIGHT surrounding surface.
              // Dark buttons inside dark popovers/cards/iframes (e.g. Google Account Switcher in Gmail)
              // are already dark-mode surfaces and must NEVER be flipped to bright `#d6d8da` pills!
              if (this._getOriginalAncestorSurfaceLum(el, batchBaseCanvas) >= 0.30) {
                confirmed[i] = true;
                const bStyle = ocs.borderTopStyle;
                if (bStyle && bStyle !== 'none' && bStyle !== 'hidden') {
                  const obd = ocs.borderTopColor ? parseColor(ocs.borderTopColor) : null;
                  if (obd && obd[3] >= 0.5 && relativeLuminance(obd[0], obd[1], obd[2]) < 0.18) {
                    confirmedBorder[i] = true;
                  }
                }
              }
            }
          }

          const confirmedSet = new Set();
          for (let i = 0; i < verifyList.length; i++) {
            const item = verifyList[i];
            if (item.classKey && this.invClassCache.size < MAX_INV_CLASS_CACHE) this.invClassCache.set(item.classKey, { inverted: confirmed[i], hasBorder: confirmedBorder[i] });
            if (item.stableKey && this.invStableClassCache && this.invStableClassCache.size < MAX_INV_CLASS_CACHE) this.invStableClassCache.set(item.stableKey, { inverted: confirmed[i], hasBorder: confirmedBorder[i] });
            if (confirmed[i]) {
              confirmedSet.add(item.el);
              if (item.peers) for (let k = 0; k < item.peers.length; k++) confirmedSet.add(item.peers[k].el);
            }
          }
          const verifiedMarks = [];
          const applyVerified = (target, isConf, hasBd) => {
            const { el, sig } = target;
            const eff = isConf && !this._hasInvertedAncestor(el, confirmedSet);
            if (eff) {
              verifiedMarks.push([el, hasBd]);
              this.invCtrlState.set(el, { sig, sheetGen: curGen, inverted: true, hasBorder: hasBd });
            } else {
              this.invCtrlState.set(el, isConf ? { sig, sheetGen: curGen, inverted: false } : { sig, sheetGen: curGen, inverted: false, bgCss: target.bgCss, bgImg: target.bgImg, fgCss: target.fgCss, posSelSig: target.posSelSig });
            }
            this._recordInvCtrlHistory(el, sig, curGen, eff, eff ? hasBd : false);
          };
          for (let i = 0; i < verifyList.length; i++) {
            const item = verifyList[i];
            applyVerified(item, confirmed[i], confirmedBorder[i]);
            if (item.peers) for (let k = 0; k < item.peers.length; k++) applyVerified(item.peers[k], confirmed[i], confirmedBorder[i]);
          }
          if (verifiedMarks.length > 0) {
            const vBlendTargets = [];
            for (let i = 0; i < verifiedMarks.length; i++) this._collectInvertBlendTargets(verifiedMarks[i][0], vBlendTargets);
            for (let i = 0; i < verifiedMarks.length; i++) this._markInvertedCtrl(verifiedMarks[i][0], verifiedMarks[i][1], true);
            if (vBlendTargets.length > 0) this._applyInvertBlendNorm(vBlendTargets);
          }
        } finally {
          this._restoreTempProps(savedInline, savedAttrs);
        }
      });
    } finally {
      if (recheckMarked.length > 0) {
        // Commit restored styles while `transition:none` is active to prevent dark->light flash.
        for (let i = 0; i < recheckMarked.length; i++) {
          const el = recheckMarked[i].el;
          if (el.getAttribute('data-dl-inv-ctrl') === '1') try { const v = getElWin(el); if (v) void v.getComputedStyle(el).backgroundColor; } catch {}
        }
        for (let i = 0; i < recheckMarked.length; i++) recheckMarked[i].el.removeAttribute('data-dl-recheck');
      }
    }
  },
};
