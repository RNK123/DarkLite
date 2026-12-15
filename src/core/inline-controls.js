// Inverted monochrome selected pills / active buttons (`data-dl-inv-ctrl="1"`) scanner
// attached to InlineEngine.prototype.

import { parseColor } from './color-parse.js';
import { relativeLuminance } from './color-math.js';

const INV_CTRL_BUDGET_MS = 6.0;
const MAX_INV_CTRL_CHECKS = 280;
const INV_CTRL_SELECTOR =
  'button,[role="button"],[role="tab"],[role="option"],[role="radio"],[role="menuitemradio"],' +
  '[aria-selected="true"],[aria-current],[aria-pressed="true"],[aria-checked="true"],' +
  '[data-state="active"],[data-state="on"],[data-state="checked"],[data-active="true"],[data-selected="true"],' +
  'label,a,[class*="active" i],[class*="selected" i],[class*="chip" i],[class*="pill" i],' +
  '[class*="option" i],[class*="variant" i],[class*="tab" i],[class*="btn" i],' +
  '[class*="bg-black" i],[class*="bg-zinc-9" i],[class*="bg-neutral-9" i],[class*="bg-gray-9" i],[class*="bg-slate-9" i],' +
  'td[style*="background" i]:has(a),td[bgcolor]:has(a),div[style*="background" i]:has(> a),' +
  '[data-dl-inv-ctrl="1"]';
const INV_CTRL_EXCLUDED_TAGS = new Set([
  'HTML', 'BODY', 'HEADER', 'FOOTER', 'NAV', 'MAIN', 'SECTION', 'ARTICLE', 'ASIDE',
  'FORM', 'TABLE', 'THEAD', 'TBODY', 'TFOOT', 'TR', 'TH', 'PRE', 'CODE',
  'DIALOG', 'UL', 'OL', 'FIGURE', 'IMG', 'VIDEO', 'CANVAS', 'SVG',
]);
const INV_CTRL_EXCLUDED_ROLES = new Set([
  'dialog', 'alertdialog', 'tooltip', 'menu', 'menubar', 'navigation',
  'banner', 'contentinfo', 'main', 'region', 'complementary', 'status', 'alert',
]);
const INV_CTRL_EXCLUDED_HINT_RE = /(?:tooltip|popover|toast|snackbar|navbar|topbar|header|footer|hero|banner|modal|dialog|drawer|sidebar|code|prism|hljs|syntax|terminal|console|player|video)/i;

export const inlineControlMethods = {
  _markInvertedCtrl(el, hasOpaqueBorder = false) {
    if (this.onNeedOverlay) this.onNeedOverlay();
    if (el.getAttribute('data-dl-inv-ctrl') !== '1') {
      el.setAttribute('data-dl-inv-ctrl', '1');
      this.invCtrlEls.add(new WeakRef(el));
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
    this._normalizeInvertBlend(el);
  },

  _isLightNeutralColor(cssColor, minLum = 0.62, maxSpread = 28) {
    if (!cssColor || cssColor === 'none' || cssColor === 'transparent') return false;
    const p = parseColor(cssColor.trim());
    if (!p || p[3] < 0.55) return false;
    const lum = relativeLuminance(p[0], p[1], p[2]);
    const spread = Math.max(p[0], p[1], p[2]) - Math.min(p[0], p[1], p[2]);
    return lum > minLum && spread < maxSpread;
  },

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
  },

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
  },

  _getOriginalAncestorSurfaceLum(el) {
    // Called inside `withoutOwnSheets()` so DarkLite CSS sheets are detached.
    // Walk up ancestors to composite their original (pre-DarkLite) background colors.
    const layers = [];
    let p = el.parentElement;
    let depth = 0;
    let baseCanvas = null;
    while (p && p.nodeType === 1 && depth < 16) {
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
          const pcs = window.getComputedStyle(p);
          if (pcs && pcs.backgroundColor) bg = parseColor(pcs.backgroundColor);
        } catch {}
      }
      if (bg && bg[3] > 0.05) {
        if (bg[3] >= 0.92) {
          baseCanvas = [bg[0], bg[1], bg[2]];
          break;
        }
        layers.push(bg);
      }
      p = p.parentElement;
      depth++;
    }
    if (!baseCanvas) {
      let isNativeDarkCanvas = false;
      try {
        const doc = el.ownerDocument || document;
        const win = doc.defaultView || window;
        const pDark = !!(win.matchMedia && win.matchMedia('(prefers-color-scheme: dark)').matches);
        const rootCs = doc.documentElement ? win.getComputedStyle(doc.documentElement) : null;
        const bodyCs = doc.body ? win.getComputedStyle(doc.body) : null;
        const cs = ((rootCs && rootCs.colorScheme) || '') + ' ' + ((bodyCs && bodyCs.colorScheme) || '');
        if (/\bonly\s+dark\b|^\s*dark\s*$/i.test(cs) || (pDark && /\bdark\b/i.test(cs))) {
          isNativeDarkCanvas = true;
        }
      } catch {}
      baseCanvas = isNativeDarkCanvas ? [18, 18, 18] : [255, 255, 255];
    }
    let r = baseCanvas[0], g = baseCanvas[1], b = baseCanvas[2];
    for (let i = layers.length - 1; i >= 0; i--) {
      const a = layers[i][3];
      r = layers[i][0] * a + r * (1 - a);
      g = layers[i][1] * a + g * (1 - a);
      b = layers[i][2] * a + b * (1 - a);
    }
    return relativeLuminance(r, g, b);
  },

  _isEligibleInvControl(el, vw) {
    if (!el || !el.isConnected || el.nodeType !== 1) return null;
    if (INV_CTRL_EXCLUDED_TAGS.has(el.tagName)) return null;
    const role = (el.getAttribute('role') || '').trim().toLowerCase();
    if (role && INV_CTRL_EXCLUDED_ROLES.has(role)) return null;
    const hint = (typeof el.className === 'string' ? el.className : '') + ' ' + (el.id || '');
    if (hint.trim() && INV_CTRL_EXCLUDED_HINT_RE.test(hint)) return null;
    if (el.hasAttribute && el.hasAttribute('data-side')) {
      const ds = (el.getAttribute('data-state') || '').trim().toLowerCase();
      if (ds === 'delayed-open' || ds === 'instant-open') return null;
    }
    if (el.closest && el.closest('pre,code,[role="tooltip"]')) return null;

    if (!el.getBoundingClientRect) return null;
    const rect = el.getBoundingClientRect();
    if (rect.width === 0 && rect.height === 0) return 'unlaid';
    const maxW = Math.min(680, vw * 0.88);
    if (rect.height < 8 || rect.height > 84 || rect.width < 8 || rect.width > maxW) return null;

    const hasText = !!(el.textContent && el.textContent.trim().length > 0);
    const hasSvgIcon = !hasText && !!(el.querySelector && el.querySelector('svg'));
    const isSolidBadge =
      !hasText &&
      !hasSvgIcon &&
      el.childElementCount === 0 &&
      rect.width <= 32 &&
      rect.height <= 32 &&
      Math.max(rect.width, rect.height) <= Math.min(rect.width, rect.height) * 2.5;
    if (!hasText && !hasSvgIcon && !isSolidBadge) return null;
    if (hasText && (rect.height < 18 || rect.width < 20)) return null;
    if (hasSvgIcon && (rect.height < 10 || rect.width < 10)) return null;

    if (el.querySelector) {
      if (el.querySelector('h1,h2,h3,table,video,pre,code')) return null;
      const imgs = el.querySelectorAll('img');
      for (let i = 0; i < imgs.length; i++) {
        const ir = imgs[i].getBoundingClientRect ? imgs[i].getBoundingClientRect() : null;
        if (ir && (ir.width > 48 || ir.height > 48)) return null;
      }
      if (el.querySelectorAll('div,p,section,article,ul,li').length > 6) return null;
    }
    return { hasText, hasSvgIcon, isSolidBadge };
  },

  _invCtrlSig(el) {
    const cls = typeof el.className === 'string' ? el.className : '';
    let ds = el.getAttribute('data-state') || '';
    if (ds === 'delayed-open' || ds === 'instant-open') ds = 'closed';
    return (
      cls + '|' +
      (el.getAttribute('aria-selected') || '') + '|' +
      (el.getAttribute('aria-current') || '') + '|' +
      (el.getAttribute('aria-pressed') || '') + '|' +
      (el.getAttribute('aria-checked') || '') + '|' +
      ds + '|' +
      (el.getAttribute('data-active') || '') + '|' +
      (el.getAttribute('data-selected') || '') + '|' +
      (el.getAttribute('style') || '')
    );
  },

  _invCtrlPosSelSig(el) {
    const ds = (el.getAttribute('data-state') || '').trim().toLowerCase();
    const posDs = (ds === 'active' || ds === 'on' || ds === 'checked') ? ds : '';
    return (
      (el.getAttribute('aria-selected') === 'true' ? '1' : '0') +
      (el.getAttribute('aria-pressed') === 'true' ? '1' : '0') +
      (el.getAttribute('aria-checked') === 'true' ? '1' : '0') +
      (el.getAttribute('aria-current') || '') + '|' +
      posDs + '|' +
      (el.getAttribute('data-active') === 'true' ? '1' : '0') +
      (el.getAttribute('data-selected') === 'true' ? '1' : '0')
    );
  },

  _invCtrlFgSig(el, cs) {
    const base = (cs && cs.color) || '';
    const hasText = !!(el.textContent && el.textContent.trim().length > 0);
    if (hasText || typeof el.querySelector !== 'function') return base;
    const svg = el.querySelector('svg');
    if (!svg) return base;
    let svgColor = '';
    try { svgColor = window.getComputedStyle(svg).color || ''; } catch {}
    const shape = typeof svg.querySelector === 'function'
      ? svg.querySelector('path,rect,circle,ellipse,polygon,polyline,line')
      : null;
    if (!shape) return base + '|' + svgColor;
    let sf = '';
    let ss = '';
    try {
      const pcs = window.getComputedStyle(shape);
      sf = pcs.fill || '';
      ss = pcs.stroke || '';
    } catch {}
    return base + '|' + svgColor + '|' + sf + '|' + ss;
  },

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
    const candidates = [];
    const seen = new Set();
    const addCandidate = (el) => {
      if (el && el.nodeType === 1 && !seen.has(el)) {
        seen.add(el);
        candidates.push(el);
      }
    };
    for (let s = 0; s < scopes.length; s++) {
      const r = scopes[s];
      const scope = r && r.nodeType === 9 ? r.body : r;
      if (!scope || scope.nodeType !== 1 || !scope.isConnected) continue;
      if (scope.matches && scope.matches(INV_CTRL_SELECTOR)) addCandidate(scope);
      if (typeof scope.querySelectorAll === 'function') {
        const found = scope.querySelectorAll(INV_CTRL_SELECTOR);
        for (let i = 0; i < found.length; i++) addCandidate(found[i]);
      }
    }
    if (candidates.length === 0) return;

    const vw = window.innerWidth || 1280;
    const deadline = performance.now() + INV_CTRL_BUDGET_MS;
    const verifyList = [];
    const curGen = this.sheetGen;
    let checks = 0;

    // Fast pre-filter + signature cache BEFORE invoking withoutOwnSheets (0 overhead on stable pills!)
    for (let i = 0; i < candidates.length; i++) {
      if (checks >= MAX_INV_CTRL_CHECKS || ((checks >= 24 || (i & 31) === 31) && performance.now() >= deadline)) break;
      const el = candidates[i];
      if (!el.isConnected) continue;
      const alreadyMarked = el.getAttribute('data-dl-inv-ctrl') === '1';
      const sig = this._invCtrlSig(el);
      const cached = this.invCtrlState.get(el);
      if (cached && cached.sig === sig && cached.sheetGen === curGen) {
        if (cached.inverted && !alreadyMarked) this._markInvertedCtrl(el, !!cached.hasBorder);
        else if (!cached.inverted && alreadyMarked) {
          el.removeAttribute('data-dl-inv-ctrl');
          el.removeAttribute('data-dl-inv-bd');
        }
        continue;
      }

      if (alreadyMarked) {
        const info = this._isEligibleInvControl(el, vw);
        if (!info) {
          el.removeAttribute('data-dl-inv-ctrl');
          el.removeAttribute('data-dl-inv-bd');
          this.invCtrlState.set(el, { sig, sheetGen: curGen, inverted: false });
          continue;
        }
        checks++;
        verifyList.push({ el, sig, alreadyMarked: true, hasText: info.hasText, hasSvgIcon: info.hasSvgIcon, isSolidBadge: info.isSolidBadge });
        continue;
      }

      // Check non-layout computed backgroundColor BEFORE `getBoundingClientRect()` inside `_isEligibleInvControl`
      // (eliminates 280+ layout queries on transparent <a> links & unstyled buttons!)
      let cs;
      try { cs = window.getComputedStyle(el); } catch { continue; }
      if (!cs || cs.visibility === 'hidden' || parseFloat(cs.opacity) <= 0.2) continue;

      // Visual fingerprint fast-skip: if this element was already verified non-inverted at this sheetGen
      // and neither its rendered bg/fg colors nor any positive selection attribute changed (e.g. hover/focus/
      // tooltip `data-state` or border-only class toggles), skip layout & `withoutOwnSheets()` completely!
      const bgCss = cs.backgroundColor || '';
      const bgImg = cs.backgroundImage || '';
      const posSelSig = this._invCtrlPosSelSig(el);
      if (
        cached &&
        cached.sheetGen === curGen &&
        !cached.inverted &&
        cached.bgCss !== undefined &&
        cached.bgCss === bgCss &&
        cached.bgImg === bgImg &&
        cached.posSelSig === posSelSig
      ) {
        if (cached.fgCss === undefined || cached.fgCss === this._invCtrlFgSig(el, cs)) {
          cached.sig = sig;
          continue;
        }
      }

      if (bgImg && bgImg !== 'none') {
        this.invCtrlState.set(el, { sig, sheetGen: curGen, inverted: false, bgCss, bgImg, posSelSig });
        continue;
      }

      const bg = bgCss ? parseColor(bgCss) : null;
      if (!bg || bg[3] < 0.85) {
        this.invCtrlState.set(el, { sig, sheetGen: curGen, inverted: false, bgCss, bgImg, posSelSig });
        continue;
      }
      const bgLum = relativeLuminance(bg[0], bg[1], bg[2]);
      const bgSpread = Math.max(bg[0], bg[1], bg[2]) - Math.min(bg[0], bg[1], bg[2]);
      if (bgLum >= 0.08 || bgSpread >= 26) {
        this.invCtrlState.set(el, { sig, sheetGen: curGen, inverted: false, bgCss, bgImg, posSelSig });
        continue;
      }

      const info = this._isEligibleInvControl(el, vw);
      if (info === 'unlaid') continue;
      if (!info) {
        this.invCtrlState.set(el, { sig, sheetGen: curGen, inverted: false });
        continue;
      }
      checks++;

      const fgCss = this._invCtrlFgSig(el, cs);
      if (!info.isSolidBadge && !this._readControlFgIsLightNeutral(el, info.hasText, info.hasSvgIcon, 0.50, 36)) {
        this.invCtrlState.set(el, { sig, sheetGen: curGen, inverted: false, bgCss, bgImg, fgCss, posSelSig });
        continue;
      }

      verifyList.push({
        el, sig, alreadyMarked: false,
        hasText: info.hasText, hasSvgIcon: info.hasSvgIcon, isSolidBadge: info.isSolidBadge,
        bgCss, bgImg, fgCss, posSelSig,
      });
    }

    if (verifyList.length === 0) return;

    // Single batched pre-DarkLite confirmation pass (with transition:none active inside withoutOwnSheets!)
    const confirmed = new Array(verifyList.length).fill(false);
    const savedInline = [];
    const savedAttrs = [];

    this.withoutOwnSheets(() => {
      try {
        const CTRL_STYLE_PROPS = new Set(['background-color', 'background', 'color']);
        const CTRL_BG_ATTRS = new Set(['bgcolor']);
        const CTRL_ATTR_PROPS = new Set(['fill', 'stroke', 'color']);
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

          if (item.isSolidBadge || this._readControlFgIsLightNeutral(el, item.hasText, item.hasSvgIcon, 0.62, 28)) {
            // Only invert monochrome dark controls that originally sat on a LIGHT surrounding surface.
            // Dark buttons inside dark popovers/cards/iframes (e.g. Google Account Switcher in Gmail)
            // are already dark-mode surfaces and must NEVER be flipped to bright `#d6d8da` pills!
            if (this._getOriginalAncestorSurfaceLum(el) >= 0.30) {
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

        // Apply final data-dl-inv-ctrl state BEFORE withoutOwnSheets restores sheets & removes noTransSheet!
        const confirmedSet = new Set();
        for (let i = 0; i < verifyList.length; i++) {
          if (confirmed[i]) confirmedSet.add(verifyList[i].el);
        }
        for (let i = 0; i < verifyList.length; i++) {
          const item = verifyList[i];
          const { el, sig } = item;
          if (!confirmed[i]) {
            this.invCtrlState.set(el, {
              sig,
              sheetGen: curGen,
              inverted: false,
              bgCss: item.bgCss,
              bgImg: item.bgImg,
              fgCss: item.fgCss,
              posSelSig: item.posSelSig,
            });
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
            this._markInvertedCtrl(el, confirmedBorder[i]);
            this.invCtrlState.set(el, { sig, sheetGen: curGen, inverted: true, hasBorder: confirmedBorder[i] });
          } else {
            this.invCtrlState.set(el, { sig, sheetGen: curGen, inverted: false });
          }
        }
      } finally {
        this._restoreTempProps(savedInline, savedAttrs);
      }
    });
  },
};
