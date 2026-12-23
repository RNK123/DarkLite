// Bright backdrop behind overlaid light text dimming & dark-ink restoration pass
// (`data-dl-dim="1"` / `data-dl-on-light="1"`) attached to InlineEngine.prototype.

import { parseColor } from './color-parse.js';
import { relativeLuminance } from './color-math.js';
import { CANVAS_DARK_FILTER, applyBackdropFilterClause, isExcludedCanvasBackdrop, isTransparentSvgPatternUrl, observeCanvasResize, watchPendingCanvasBackdrop } from './inline-canvas-backdrop.js';

const BACKDROP_BUDGET_MS = 12.0;
const MAX_BACKDROP_CHECKS = 320;
const BACKDROP_PROBE_SIZE = 16;
const BG_CONTAINER_SELECTOR = 'div,section,article,a,header,aside,figure,li';
const BD_STYLE_PROPS = new Set(['color', 'fill', 'stroke']);
const BD_ATTR_PROPS = new Set(['fill', 'stroke', 'color']);
const BD_SHAPE_PROPS = new Set(['fill', 'stroke']);

export const inlineBackdropMethods = {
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
  },

  _markDimmed(el) {
    if (el.getAttribute('data-dl-dim') === '1') return;
    el.setAttribute('data-dl-dim', '1');
    this.dimmedEls.add(new WeakRef(el));
  },

  _markOnLight(textEls, backdropEl = null) {
    if (!textEls || textEls.length === 0) return;
    let markedAny = false;
    for (let i = 0; i < textEls.length; i++) {
      const t = textEls[i];
      if (!t || !t.isConnected) continue;
      // Guard: NEVER force dark ink onto an element whose own rendered surface (or direct button/pill container)
      // in front of the bright backdrop is opaque dark (stop walking once we reach or wrap `backdropEl` itself!).
      let skipDarkSelf = false;
      try {
        let cur = t;
        for (let depth = 0; depth < 3 && cur && cur.nodeType === 1; depth++) {
          if (backdropEl && (cur === backdropEl || (cur.contains && cur.contains(backdropEl)))) break;
          const cs = window.getComputedStyle(cur);
          const bg = cs && cs.backgroundColor ? parseColor(cs.backgroundColor) : null;
          if (bg && bg[3] >= 0.65 && relativeLuminance(bg[0], bg[1], bg[2]) < 0.22) {
            // Only guard if this dark surface does not itself carry a bright background-image url
            if (!cs.backgroundImage || cs.backgroundImage === 'none' || !cs.backgroundImage.includes('url(')) {
              skipDarkSelf = true;
              break;
            }
          }
          if (cur.tagName === 'BUTTON' || cur.tagName === 'A' || cur.tagName === 'NAV' || cur.tagName === 'HEADER') break;
          cur = cur.parentElement;
        }
      } catch {}
      if (skipDarkSelf) continue;
      // Collect mix-blend-mode targets and dark-backed nested children BEFORE mutating attributes/styles!
      const blendTargets = [];
      this._collectInvertBlendTargets(t, blendTargets);
      const keepColorKids = [];
      if (t.childElementCount > 0 && typeof t.querySelectorAll === 'function') {
        const kids = t.querySelectorAll('a,button,span,div,[role="button"]');
        for (let k = 0; k < Math.min(kids.length, 16); k++) {
          const kid = kids[k];
          if (!kid || kid.getAttribute('data-dl-keep-color') === '1') continue;
          try {
            const kcs = window.getComputedStyle(kid);
            const kbg = kcs && kcs.backgroundColor ? parseColor(kcs.backgroundColor) : null;
            if (kbg && kbg[3] >= 0.65 && relativeLuminance(kbg[0], kbg[1], kbg[2]) < 0.22) keepColorKids.push(kid);
          } catch {}
        }
      }
      if (!markedAny && this.onNeedOverlay) { this.onNeedOverlay(); markedAny = true; }
      if (t.getAttribute('data-dl-on-light') !== '1') { t.setAttribute('data-dl-on-light', '1'); this.onLightEls.add(new WeakRef(t)); this._hasLightZone = true; }
      // Promote transparent interactive CTA wrappers (`<a class="button-secondary-neutral"><span class="icon-copy">...</span><span class="icon-after"/></a>`)
      // so sibling pseudo-element chevrons and outline borders also switch to dark ink on bright backdrops!
      const pEl = t.parentElement;
      if (pEl && pEl.nodeType === 1 && pEl !== backdropEl && (!backdropEl || !pEl.contains || !pEl.contains(backdropEl)) &&
          typeof pEl.getAttribute === 'function' && typeof pEl.setAttribute === 'function' &&
          (pEl.tagName === 'A' || pEl.tagName === 'BUTTON' || pEl.getAttribute('role') === 'button')) {
        try {
          const pcs = window.getComputedStyle(pEl);
          const pbg = pcs && pcs.backgroundColor ? parseColor(pcs.backgroundColor) : null;
          if (!pbg || pbg[3] < 0.25) {
            if (pEl.getAttribute('data-dl-on-light') !== '1') {
              pEl.setAttribute('data-dl-on-light', '1');
              this.onLightEls.add(new WeakRef(pEl));
              this._hasLightZone = true;
            }
            const btw = parseFloat(pcs && pcs.borderTopWidth) || 0;
            const btp = btw >= 0.5 && pcs && pcs.borderTopColor ? parseColor(pcs.borderTopColor) : null;
            if (btp && btp[3] >= 0.45 && relativeLuminance(btp[0], btp[1], btp[2]) > 0.45 &&
                (Math.max(btp[0], btp[1], btp[2]) - Math.min(btp[0], btp[1], btp[2])) < 45) {
              pEl.setAttribute('data-dl-on-light-bd', '1');
            }
          }
        } catch {}
      }
      for (let k = 0; k < keepColorKids.length; k++) { keepColorKids[k].setAttribute('data-dl-keep-color', '1'); this.keepColorEls.add(new WeakRef(keepColorKids[k])); }
      if (blendTargets.length > 0) this._applyInvertBlendNorm(blendTargets);
      if (t.getAttribute('data-dl-inv') === '1') t.removeAttribute('data-dl-inv');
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
  },

  _hasDirectNonEmptyText(el) {
    const nodes = el.childNodes;
    if (!nodes) return false;
    for (let i = 0; i < nodes.length; i++) {
      if (nodes[i].nodeType === 3 && nodes[i].nodeValue && nodes[i].nodeValue.trim().length > 0) {
        return true;
      }
    }
    return false;
  },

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
  },

  _getStackingInfo(el, stopAncestor) {
    let cur = el;
    let positioned = false;
    let z = 0;
    let hasExplicitZ = false;
    for (let depth = 0; cur && cur !== stopAncestor && cur.nodeType === 1 && depth < 10; depth++) {
      let cs;
      try { cs = window.getComputedStyle(cur); } catch { break; }
      if (cs) {
        const isPos = !!(cs.position && cs.position !== 'static');
        if (isPos) positioned = true;
        const zi = parseInt(cs.zIndex, 10);
        if (!Number.isNaN(zi)) {
          let zApplies = isPos;
          if (!zApplies && cur.parentElement) {
            try {
              const pd = window.getComputedStyle(cur.parentElement).display || '';
              if (pd.includes('flex') || pd.includes('grid')) zApplies = true;
            } catch {}
          }
          if (zApplies) {
            positioned = true;
            z = zi;
            hasExplicitZ = true;
          }
        }
      }
      cur = cur.parentElement;
    }
    return { positioned, z, hasExplicitZ };
  },

  _createsStackingContext(el, cs) {
    if (!cs) return false;
    if (el.tagName === 'HTML') return true;
    const z = cs.zIndex;
    if (z && z !== 'auto') {
      const pos = cs.position;
      if (pos && pos !== 'static') return true;
      const p = el.parentElement;
      if (p) {
        try {
          const pd = window.getComputedStyle(p).display || '';
          if (pd.includes('flex') || pd.includes('grid')) return true;
        } catch {}
      }
    }
    if (cs.isolation === 'isolate') return true;
    const op = parseFloat(cs.opacity);
    if (!Number.isNaN(op) && op < 1) return true;
    if (cs.transform && cs.transform !== 'none') return true;
    if (cs.filter && cs.filter !== 'none') return true;
    if (cs.backdropFilter && cs.backdropFilter !== 'none') return true;
    if (cs.mixBlendMode && cs.mixBlendMode !== 'normal') return true;
    if (cs.clipPath && cs.clipPath !== 'none') return true;
    if (cs.contain && /(?:layout|paint|strict|content)/.test(cs.contain)) return true;
    return false;
  },

  _isOccludedNegativeZ(backdropEl) {
    // Under CSS2.1 Appendix E, any element/ancestor with `z-index < 0` paints below the
    // backgrounds of non-stacking-context ancestors between it and its stacking context root
    // (including `<body>` whenever `<html>` has its own non-transparent background).
    let cur = backdropEl;
    for (let depth = 0; cur && cur.nodeType === 1 && cur.tagName !== 'HTML' && depth < 12; depth++) {
      let cs;
      try { cs = window.getComputedStyle(cur); } catch { return false; }
      const zi = cs ? parseInt(cs.zIndex, 10) : NaN;
      if (!Number.isNaN(zi) && zi < 0) {
        let anc = cur.parentElement;
        for (let d2 = 0; anc && anc.nodeType === 1 && anc.tagName !== 'HTML' && d2 < 12; d2++) {
          let acs;
          try { acs = window.getComputedStyle(anc); } catch { break; }
          if (!acs || this._createsStackingContext(anc, acs)) break;
          const bg = acs.backgroundColor ? parseColor(acs.backgroundColor) : null;
          if (bg && bg[3] >= 0.72) {
            if (anc.tagName !== 'BODY') return true;
            try {
              const hcs = document.documentElement && window.getComputedStyle(document.documentElement);
              const hbg = hcs && hcs.backgroundColor ? parseColor(hcs.backgroundColor) : null;
              if ((hbg && hbg[3] > 0.01) || (hcs && hcs.backgroundImage && hcs.backgroundImage !== 'none')) {
                return true;
              }
            } catch {}
            break;
          }
          anc = anc.parentElement;
        }
      }
      cur = cur.parentElement;
    }
    return false;
  },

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
  },

  _findBackdropContainer(backdropEl, bRect) {
    let parent = backdropEl.parentElement;
    if (parent && parent.tagName === 'PICTURE') parent = parent.parentElement;
    if (!parent || parent.nodeType !== 1) return null;

    const hasOverlaidCandidates = (node) => {
      if (node.textContent && node.textContent.trim().length > 0) return true;
      if (typeof node.querySelector === 'function') {
        const svg = node.querySelector('svg');
        if (svg && svg !== backdropEl) return true;
      }
      return false;
    };

    // For position: absolute/fixed backdrops, follow offsetParent / parent chain past media-only
    // positioned wrappers (e.g. Apple `.tile-wrapper > .tile-image-wrapper[abs] > picture > img[abs]`)!
    let cs;
    try { cs = window.getComputedStyle(backdropEl); } catch {}
    if (cs && (cs.position === 'absolute' || cs.position === 'fixed')) {
      let op = backdropEl.offsetParent;
      let cur = null;
      let hops = 0;
      while (op && op.nodeType === 1 && op.tagName !== 'HTML' && op.tagName !== 'BODY' && hops < 4) {
        cur = op;
        hops++;
        if (hasOverlaidCandidates(op)) return op;
        let opCs;
        try { opCs = window.getComputedStyle(op); } catch { break; }
        if (opCs && (opCs.position === 'absolute' || opCs.position === 'fixed') && op.offsetParent && op.offsetParent !== op) {
          op = op.offsetParent;
        } else {
          op = op.parentElement;
        }
      }
      if (cur && cur.tagName !== 'HTML' && cur.tagName !== 'BODY') {
        if (!hasOverlaidCandidates(cur) && cur.parentElement && cur.parentElement.tagName !== 'BODY' && cur.parentElement.tagName !== 'HTML') {
          return cur.parentElement;
        }
        return cur;
      }
    }

    // Walk up past single-child or media-only decorative wrappers (`<div class="bg-wrap"><img/></div>`)
    let cur = parent;
    for (let depth = 0; depth < 3 && cur.parentElement; depth++) {
      const pTag = cur.parentElement.tagName;
      if (pTag === 'BODY' || pTag === 'HTML') break;
      if (cur.childElementCount === 1 || !hasOverlaidCandidates(cur)) {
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
  },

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
  },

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
      if (tag === 'SCRIPT' || tag === 'STYLE' || tag === 'IMG' || tag === 'PICTURE' || tag === 'CANVAS' || tag === 'DEFS' || tag === 'CLIPPATH' || tag === 'MASK' || tag === 'PATH' || tag === 'RECT' || tag === 'CIRCLE' || tag === 'LINE' || tag === 'POLYLINE' || tag === 'POLYGON' || tag === 'G') {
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
  },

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

      const totalPx = BACKDROP_PROBE_SIZE * BACKDROP_PROBE_SIZE;
      let res = { mean: 0, count: 0 };
      if (union) {
        const scaleX = nw / Math.max(1, bRect.width);
        const scaleY = nh / Math.max(1, bRect.height);
        const sx = Math.max(0, Math.min(nw - 1, (union[0] - bRect.left) * scaleX));
        const sy = Math.max(0, Math.min(nh - 1, (union[1] - bRect.top) * scaleY));
        const sw = Math.max(1, Math.min(nw - sx, (union[2] - union[0]) * scaleX));
        const sh = Math.max(1, Math.min(nh - sy, (union[3] - union[1]) * scaleY));
        res = sampleRegion(sx, sy, sw, sh);
        // Mostly transparent behind text: unpainted canvas returns -2 (retry); transparent image returns 0.
        if (res.count / totalPx < 0.28) return isCanvas && res.count / totalPx < 0.05 ? -2 : 0;
        return res.mean;
      }
      res = sampleRegion(0, 0, nw, nh);
      if (res.count / totalPx < 0.28) return isCanvas && res.count / totalPx < 0.05 ? -2 : 0;
      return res.mean;
    } catch {
      return null;
    }
  },

  _sampleSvgBackdropLuminance(svg, textRects = null, svgRect = null) {
    const nodes = svg.querySelectorAll('stop,path,rect,circle,polygon,ellipse');
    const lim = Math.min(nodes.length, 60);
    const sArea = svgRect ? Math.max(1, svgRect.width * svgRect.height) : 0;
    const union = (svgRect && textRects && textRects.length > 0) ? this._computeOverlapUnion(svgRect, textRects) : null;
    const uArea = union ? Math.max(1, (union[2] - union[0]) * (union[3] - union[1])) : 0;
    let sum = 0;
    let count = 0;
    let coveredArea = 0;
    let hasGradientBackdropShape = false;
    for (let i = 0; i < lim; i++) {
      const n = nodes[i];
      if (n.closest && n.closest('mask,clipPath,pattern')) continue;
      const isStop = n.tagName.toLowerCase() === 'stop';
      let nr = null;
      let nArea = 0;
      let inter = 0;
      if (!isStop && n.getBoundingClientRect) {
        nr = n.getBoundingClientRect();
        nArea = nr.width * nr.height;
        if (nArea < 16) continue;
        if (union) {
          const ix = Math.max(0, Math.min(nr.right, union[2]) - Math.max(nr.left, union[0]));
          const iy = Math.max(0, Math.min(nr.bottom, union[3]) - Math.max(nr.top, union[1]));
          inter = ix * iy;
          if (inter <= 0) continue;
        }
      }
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
      if (!isStop && nr) {
        // Check if this shape actually overlaps the text region (ignores tiny corner chips/icons inside a transparent SVG!)
        if (union) {
          if (lc && lc.startsWith('url(')) {
            if (inter >= uArea * 0.25 && !isTransparentSvgPatternUrl(svg, lc)) hasGradientBackdropShape = true;
            continue;
          }
          coveredArea += inter;
        } else if (sArea > 0) {
          if (lc && lc.startsWith('url(')) {
            if (nArea >= sArea * 0.25 && !isTransparentSvgPatternUrl(svg, lc)) hasGradientBackdropShape = true;
            continue;
          }
          coveredArea += nArea;
        }
      }
      if (!lc || lc === 'none' || lc === 'transparent' || lc.startsWith('url(')) continue;
      const p = parseColor(lc);
      if (!p || p[3] < 0.25) continue;
      sum += relativeLuminance(p[0], p[1], p[2]);
      count++;
    }
    // If SVG shapes don't meaningfully cover the text region (< 25% coverage), it's a transparent decoration/icon, NOT a solid bright backdrop!
    if (union && !hasGradientBackdropShape && coveredArea < uArea * 0.25) return 0;
    if (!union && sArea > 0 && !hasGradientBackdropShape && coveredArea < sArea * 0.25) return 0;
    return count > 0 ? sum / count : null;
  },

  _applyBackdropDimFilter(el) {
    applyBackdropFilterClause(this, el, 'brightness(0.84) contrast(1.02)');
  },

  _applyBgImageScrim(el, curBgImg, alpha = 0.12) {
    const aStr = alpha.toFixed(2);
    const scrim = `linear-gradient(rgba(16, 18, 20, ${aStr}), rgba(16, 18, 20, ${aStr})), ${curBgImg}`;
    this._writeInlineProp(el, 'background-image', scrim, 'important');
    this._markDimmed(el);
  },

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
  },

  _attachBackdropImgLoadListener(img, container) {
    if (!img || this.backdropLoadImgs.has(img)) return;
    this.backdropLoadImgs.add(img);
    const onLoad = () => {
      if (!img.isConnected || !this.transformer) {
        img.removeEventListener('load', onLoad);
        this.backdropLoadImgs.delete(img);
        return;
      }
      // Keep listening if the browser just loaded a 1x1 lazy-load placeholder (e.g. Apple.com promo tiles)
      if (img.naturalWidth <= 4 || img.naturalHeight <= 4) return;
      img.removeEventListener('load', onLoad);
      this.backdropLoadImgs.delete(img);
      this.scheduleUiIconScan(container || img);
    };
    img.addEventListener('load', onLoad);
  },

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
          this._snapshotTempRestore(t, BD_STYLE_PROPS, BD_ATTR_PROPS, savedInline, savedAttrs);
          if (t.namespaceURI === 'http://www.w3.org/2000/svg' && t.tagName.toLowerCase() === 'svg') {
            const shapes = t.querySelectorAll('path,rect,circle,ellipse,polygon,text');
            for (let k = 0; k < Math.min(shapes.length, 16); k++) {
              this._snapshotTempRestore(shapes[k], null, BD_SHAPE_PROPS, savedInline, savedAttrs);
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
        this._restoreTempProps(savedInline, savedAttrs);
      }
    });

    // Read phase: evaluate all candidates before mutating styles (prevents forced reflows per card/backdrop)
    const pendingWrites = [];
    for (let i = 0; i < candidates.length; i++) {
      const c = candidates[i];
      let darkCount = 0, validCount = 0, minOrigLum = 1;
      const eligibleEls = [];
      for (let j = 0; j < c.textEls.length; j++) {
        const el = c.textEls[j];
        const lum = origLums.get(el);
        if (lum === undefined || lum < 0) {
          eligibleEls.push(el);
          continue;
        }
        validCount++;
        if (lum < minOrigLum) minOrigLum = lum;
        if (lum < 0.38) darkCount++;
        // Never force dark ink onto text that the author explicitly wrote in bright white (lum >= 0.55)
        if (lum < 0.55) eligibleEls.push(el);
      }
      if (c.knownBright) {
        if (validCount > 0 && minOrigLum >= 0.55) continue;
        if (eligibleEls.length === 0) continue;
        pendingWrites.push({ op: c.kind === 'canvas' ? 'canvas' : 'dim', el: c.el, els: eligibleEls });
      } else if (c.kind === 'bg') {
        if (validCount > 0 && darkCount / validCount >= 0.5 && eligibleEls.length > 0) {
          if (this.probeImage && c.bgUrl && /^https?:\/\//i.test(c.bgUrl)) {
            pendingWrites.push({ op: 'probeBg', c, els: eligibleEls });
          } else if ((c.isGradientOverlay || (!this.probeImage && c.isCoverBg)) && !/data:image\/svg|\.svg(?:[?#")']|$)/i.test(c.bgImg)) {
            pendingWrites.push({ op: 'scrim', c, els: eligibleEls });
          }
        }
      } else if (c.kind === 'img') {
        if (this.probeImage && !this.probedRemoteBackdrops.has(c.el) && eligibleEls.length > 0 && (validCount === 0 || darkCount / validCount >= 0.5 || minOrigLum < 0.55)) {
          pendingWrites.push({ op: 'probeImg', c, els: eligibleEls });
        } else if (!this.probeImage && validCount > 0 && darkCount / validCount >= 0.5 && eligibleEls.length > 0) {
          pendingWrites.push({ op: 'dim', el: c.el, els: eligibleEls });
        }
      } else if (validCount > 0 && darkCount / validCount >= 0.5 && eligibleEls.length > 0) {
        pendingWrites.push({ op: c.kind === 'canvas' ? 'canvas' : 'dim', el: c.el, els: eligibleEls });
      }
    }
    // Write phase: apply all mutations cleanly in one batch
    for (let i = 0; i < pendingWrites.length; i++) {
      const w = pendingWrites[i];
      if (w.op === 'canvas') applyBackdropFilterClause(this, w.el, CANVAS_DARK_FILTER);
      else if (w.op === 'dim') { this._applyBackdropDimFilter(w.el); this._markOnLight(w.els, w.el); }
      else if (w.op === 'scrim') { this._applyBgImageScrim(w.c.el, w.c.bgImg, 0.12); this._markOnLight(w.els, w.c.el); }
      else if (w.op === 'probeBg') this._probeRemoteBackdrop(w.c.el, w.els, w.c.region, w.c.bgUrl, w.c.bgImg);
      else if (w.op === 'probeImg') this._probeRemoteBackdrop(w.c.el, w.els, w.c.region);
    }
  },

  _buildOverlapRegion(bRect, textRects) {
    if (bRect.width <= 0 || bRect.height <= 0 || textRects.length === 0) return null;
    const union = this._computeOverlapUnion(bRect, textRects);
    if (!union) return null;
    return {
      rx: +Math.max(0, Math.min(1, (union[0] - bRect.left) / bRect.width)).toFixed(3),
      ry: +Math.max(0, Math.min(1, (union[1] - bRect.top) / bRect.height)).toFixed(3),
      rw: +Math.max(0.01, Math.min(1, (union[2] - union[0]) / bRect.width)).toFixed(3),
      rh: +Math.max(0.01, Math.min(1, (union[3] - union[1]) / bRect.height)).toFixed(3),
    };
  },

  _probeRemoteBackdrop(el, textEls, region, overrideUrl = null, bgImgForScrim = null) {
    if (!this.probeImage || !el || !el.isConnected) return;
    const rawUrl = overrideUrl || el.currentSrc || el.getAttribute('src') || '';
    if (!rawUrl || /^data:|^blob:/i.test(rawUrl)) return;
    const absUrl = this._resolveHttpUrl(rawUrl);
    if (!absUrl) return;
    this.probedRemoteBackdrops.add(el);
    const cacheKey = 'bd3|' + absUrl + '|' + (region ? `${region.rx},${region.ry},${region.rw},${region.rh}` : '');
    const gen = this._gen;
    const applyRes = (res) => {
      if (gen !== this._gen || !this.transformer || !el.isConnected) return;
      if (el.getAttribute('data-dl-dim') === '1' || el.getAttribute('data-dl-inv') === '1') return;
      const opaqueOk = res && (res.opaqueRatio === undefined || res.opaqueRatio >= 0.28);
      if (res && opaqueOk && typeof res.meanLum === 'number' && res.meanLum >= 0.32) {
        if (bgImgForScrim) {
          this._applyBgImageScrim(el, bgImgForScrim, 0.12);
        } else {
          this._applyBackdropDimFilter(el);
        }
        const liveTexts = textEls.filter((t) => t && t.isConnected);
        if (liveTexts.length > 0) this._markOnLight(liveTexts, el);
      }
    };
    this._cachedImageProbe(cacheKey, { url: absUrl, kind: 'backdrop', region }, applyRes);
  },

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
    const pendingDims = [];
    const pendingCanvasDarks = [];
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
    // Enforce frame budget periodically even when mediaNodes are skipped before reaching 16 checks
    for (let i = 0; i < mediaNodes.length; i++) {
      if (checks >= MAX_BACKDROP_CHECKS || (((i & 15) === 15 || mediaChecks >= 16) && performance.now() >= deadline)) break;
      const el = mediaNodes[i];
      if (!el || !el.isConnected) continue;
      const tag = el.tagName;
      const curSrc = tag === 'IMG' ? (el.currentSrc || el.getAttribute('src') || '') : (tag === 'CANVAS' ? `${el.width}x${el.height}` : '');
      const prevSig = this.checkedBackdropSig.get(el);
      if (prevSig !== undefined && prevSig === curSrc) continue;
      if (el.getAttribute('data-dl-inv') === '1') continue;
      if (el.getAttribute('data-dl-dim') === '1' && prevSig === curSrc) continue;
      // Fast-skip tiny icons with explicit HTML width/height attributes BEFORE `!el.complete` load listeners
      // or layout reads (avoids attaching 400+ load listeners on lazy 16x16 icons inside large dropdowns!).
      if (tag === 'IMG' || (el.namespaceURI === 'http://www.w3.org/2000/svg' && tag.toLowerCase() === 'svg')) {
        const wA = el.getAttribute('width') || '', hA = el.getAttribute('height') || '';
        if (wA && hA && !wA.includes('%') && !hA.includes('%') && parseFloat(wA) > 0 && parseFloat(hA) > 0 && (parseFloat(wA) < 100 || parseFloat(hA) < 50)) {
          this.checkedBackdropSig.set(el, curSrc); continue;
        }
      }
      if (tag === 'IMG' && !el.complete) { this._attachBackdropImgLoadListener(el, null); continue; }
      if (tag === 'CANVAS' && isExcludedCanvasBackdrop(el)) { this.checkedBackdropSig.set(el, curSrc); continue; }
      if (!el.getBoundingClientRect) continue;

      const bRect = el.getBoundingClientRect();
      if (bRect.width < 100 || bRect.height < 50) {
        if (tag === 'CANVAS') observeCanvasResize(this, el);
        else if (bRect.width > 0 && bRect.height > 0) this.checkedBackdropSig.set(el, curSrc);
        continue;
      }
      checks++; mediaChecks++;

      const container = this._findBackdropContainer(el, bRect);
      if (!container || container.tagName === 'HTML') continue;
      const isFullBodyNonCanvas =
        container.tagName === 'BODY' &&
        tag !== 'CANVAS' &&
        bRect.width > (window.innerWidth || 1280) * 0.95 &&
        bRect.height > (window.innerHeight || 900) * 0.95;

      const overlaid = this._findOverlaidLightText(el, bRect, container, true);
      if (!overlaid) { if (tag !== 'CANVAS') this.checkedBackdropSig.set(el, curSrc); continue; }
      if (isFullBodyNonCanvas && (!overlaid.textEls || overlaid.textEls.length === 0)) {
        this.checkedBackdropSig.set(el, curSrc);
        continue;
      }
      if (this._isOccludedNegativeZ(el)) { this.checkedBackdropSig.set(el, curSrc); continue; }

      if (tag === 'IMG' || tag === 'CANVAS') {
        if (tag === 'IMG' && (!el.complete || el.naturalWidth <= 4 || el.naturalHeight <= 4)) {
          this._attachBackdropImgLoadListener(el, container);
          continue;
        }
        const meanLum = this._sampleMediaLuminance(el, bRect, overlaid.textRects);
        if (tag === 'CANVAS' && (meanLum === -1 || meanLum === -2)) {
          watchPendingCanvasBackdrop(this, el, container);
          continue;
        }
        this.checkedBackdropSig.set(el, curSrc);
        if (meanLum === null) {
          const region = tag === 'IMG' ? this._buildOverlapRegion(bRect, overlaid.textRects) : null;
          needsOrigTextCheck.push({ kind: tag === 'CANVAS' ? 'canvas' : 'img', el, textEls: overlaid.textEls, region });
        } else if (meanLum >= 0.32) {
          if (typeof this.withoutOwnSheets === 'function') {
            needsOrigTextCheck.push({ kind: tag === 'CANVAS' ? 'canvas' : 'img', el, textEls: overlaid.textEls, knownBright: true });
          } else if (tag === 'CANVAS') {
            pendingCanvasDarks.push(el);
          } else {
            pendingDims.push([el, overlaid.textEls]);
          }
        }
      } else if (el.namespaceURI === 'http://www.w3.org/2000/svg' && tag.toLowerCase() === 'svg') {
        this.checkedBackdropSig.set(el, curSrc);
        const svgLum = this._sampleSvgBackdropLuminance(el, overlaid.textRects, bRect);
        if (svgLum === null) {
          needsOrigTextCheck.push({ kind: 'svg', el, textEls: overlaid.textEls });
        } else if (svgLum >= 0.32) {
          if (typeof this.withoutOwnSheets === 'function') {
            needsOrigTextCheck.push({ kind: 'svg', el, textEls: overlaid.textEls, knownBright: true });
          } else {
            pendingDims.push([el, overlaid.textEls]);
          }
        }
      }
    }

    // (d): CSS `background-image: url(...)` containers holding visible light text (check `backgroundImage` BEFORE `getBoundingClientRect`!)
    // Fast skip when zero compiled stylesheets or inline styles on this document contain any `url(...)` background-image!
    if (this.hasCssBgUrl !== false || this.hasInlineBgUrl) {
      const curGen = this.sheetGen;
      const isFullBody = scope.tagName === 'BODY' || scope.tagName === 'HTML';
      const skipFullBgSweep = isFullBody && this._lastFullBgScanGen === curGen;
      if (!skipFullBgSweep) {
        const bgContainers = [];
        if (scope.matches && scope.matches(BG_CONTAINER_SELECTOR)) bgContainers.push(scope);
        if (typeof scope.querySelectorAll === 'function') {
          const found = scope.querySelectorAll(BG_CONTAINER_SELECTOR);
          for (let i = 0; i < found.length; i++) bgContainers.push(found[i]);
        }

        const bgDeadline = performance.now() + BACKDROP_BUDGET_MS;
        let bgChecks = 0;
        let hitBudget = false;
        for (let i = 0; i < bgContainers.length; i++) {
          if (checks >= MAX_BACKDROP_CHECKS || (((i & 31) === 31 || bgChecks >= 16) && performance.now() >= bgDeadline)) {
            hitBudget = true;
            break;
          }
          const el = bgContainers[i];
          if (!el || !el.isConnected || el.tagName === 'BODY' || el.tagName === 'HTML') continue;
          if (this.checkedBgGen.get(el) === curGen) continue;
          if (el.getAttribute('data-dl-dim') === '1' || el.getAttribute('data-dl-inv') === '1') continue;
          if (el.childElementCount === 0 && !(el.textContent && el.textContent.trim())) continue;

          let cs;
          try { cs = window.getComputedStyle(el); } catch { continue; }
          const bgImg = cs && cs.backgroundImage ? cs.backgroundImage : '';
          const hasBgUrl = bgImg && bgImg !== 'none' && bgImg.includes('url(');
          const isGradientOverlay =
            !hasBgUrl &&
            bgImg &&
            bgImg !== 'none' &&
            bgImg.includes('gradient(') &&
            (cs.position === 'absolute' || cs.position === 'fixed');
          if (!hasBgUrl && !isGradientOverlay) {
            this.checkedBgGen.set(el, curGen);
            continue;
          }
          if (this.checkedBackdropSig.get(el) === bgImg) continue;
          // Repeating dot/grid textures, small fixed corner icons, or small non-cover SVG decorations are NOT full backdrops!
          const bgSize = cs.backgroundSize || '';
          const isCoverBg = /cover|100%/i.test(bgSize);
          const pxSizeMatch = !isCoverBg ? bgSize.match(/^(\d+(?:\.\d+)?)px(?:\s+(\d+(?:\.\d+)?)px)?$/) : null;
          if (pxSizeMatch && parseFloat(pxSizeMatch[1]) <= 48 && (!pxSizeMatch[2] || parseFloat(pxSizeMatch[2]) <= 48)) {
            this.checkedBgGen.set(el, curGen);
            continue;
          }
          if ((!isGradientOverlay && cs.backgroundRepeat === 'repeat' && !isCoverBg) || (/(?:data:image\/svg|\.svg(?:[?#")']|$))/i.test(bgImg) && !isCoverBg)) {
            this.checkedBgGen.set(el, curGen);
            continue;
          }
          if (!el.getBoundingClientRect) continue;
          const bRect = el.getBoundingClientRect();
          if (bRect.width < 100 || bRect.height < 50) continue;
          checks++;
          bgChecks++;
          if (this._hasLeadingDarkScrim(bgImg)) {
            this.checkedBgGen.set(el, curGen);
            continue;
          }

          let overlaid = this._findOverlaidLightText(el, bRect, el, false);
          if (!overlaid && this._hasDirectNonEmptyText(el)) {
            const p = cs.color ? parseColor(cs.color) : null;
            if (p && p[3] >= 0.45 && relativeLuminance(p[0], p[1], p[2]) > 0.48) {
              overlaid = { textEls: [el], textRects: [bRect] };
            }
          }
          if (!overlaid) continue;

          const region = this._buildOverlapRegion(bRect, overlaid.textRects);
          const urlMatch = bgImg.match(/url\(\s*["']?([^"')]+)["']?\s*\)/i);
          const bgUrl = urlMatch && urlMatch[1] ? urlMatch[1].trim() : '';
          this.checkedBackdropSig.set(el, bgImg);
          needsOrigTextCheck.push({ kind: 'bg', el, textEls: overlaid.textEls, bgImg, bgUrl, region, isCoverBg, isGradientOverlay });
        }
        if (isFullBody && !hitBudget) this._lastFullBgScanGen = curGen;
      }
    }

    for (let i = 0; i < pendingDims.length; i++) {
      this._applyBackdropDimFilter(pendingDims[i][0]);
      this._markOnLight(pendingDims[i][1], pendingDims[i][0]);
    }
    for (let i = 0; i < pendingCanvasDarks.length; i++) {
      applyBackdropFilterClause(this, pendingCanvasDarks[i], CANVAS_DARK_FILTER);
    }

    if (needsOrigTextCheck.length > 0) {
      this._evaluateOrigTextAndDim(needsOrigTextCheck);
    }
  },
};
