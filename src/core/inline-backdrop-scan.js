// Bright backdrop scanBrightBackdrops extracted helper
import { parseColor } from './color-parse.js';
import { relativeLuminance } from './color-math.js';
import { CANVAS_DARK_FILTER, applyBackdropFilterClause, isChartCanvas, isExcludedCanvasBackdrop, observeCanvasResize, sampleChartCanvas, watchPendingCanvasBackdrop } from './inline-canvas-backdrop.js';
import { getElCS, getCachedRect } from './inline-pseudo-icons.js';

const BACKDROP_BUDGET_MS = 12.0;
const MAX_BACKDROP_CHECKS = 320;
const BG_CONTAINER_SELECTOR = 'div,section,article,a,header,aside,figure,li';

function collectOpenShadowMedia(scope, mediaNodes) {
  let seen = null;
  let rootsChecked = 0;
  let nodesChecked = 0;
  const visitRoot = (sr, depth) => {
    if (!sr || rootsChecked >= 16 || depth > 2) return;
    rootsChecked++;
    if (typeof sr.querySelectorAll === 'function') {
      const found = sr.querySelectorAll('img,svg,canvas,video');
      if (found.length > 0) {
        if (!seen) seen = new Set(mediaNodes);
        for (let i = 0; i < found.length; i++) {
          if (!seen.has(found[i])) { seen.add(found[i]); mediaNodes.push(found[i]); }
        }
      }
    }
    if (depth < 2 && sr.children) scanChildren(sr.children, depth + 1);
  };
  const scanChildren = (kids, depth) => {
    for (let i = 0; i < kids.length && nodesChecked < 48 && rootsChecked < 16; i++) {
      nodesChecked++;
      const ch = kids[i];
      if (!ch || ch.nodeType !== 1) continue;
      if (ch.shadowRoot) visitRoot(ch.shadowRoot, depth);
      if (depth < 2 && ch.children && ch.children.length > 0) scanChildren(ch.children, depth + 1);
    }
  };
  if (scope.shadowRoot) visitRoot(scope.shadowRoot, 0);
  if (scope.children && scope.children.length > 0) scanChildren(scope.children, 0);
}

export const inlineBackdropScanMethods = {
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
    if (sTag === 'IMG' || sTag === 'CANVAS' || sTag === 'VIDEO' || (scope.namespaceURI === 'http://www.w3.org/2000/svg' && sTag.toLowerCase() === 'svg')) {
      mediaNodes.push(scope);
    }
    if (typeof scope.querySelectorAll === 'function') {
      const found = scope.querySelectorAll('img,svg,canvas,video');
      for (let i = 0; i < found.length; i++) mediaNodes.push(found[i]);
    }
    if (scope.shadowRoot || this.hasShadowRoots !== false) collectOpenShadowMedia(scope, mediaNodes);

    this.scanChartCanvases(scope, mediaNodes);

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
      if (tag === 'VIDEO' && el.readyState < 2) continue;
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

      if (tag === 'IMG' || tag === 'CANVAS' || tag === 'VIDEO') {
        if (tag === 'IMG' && (!el.complete || el.naturalWidth <= 4 || el.naturalHeight <= 4)) {
          this._attachBackdropImgLoadListener(el, container);
          continue;
        }
        if (tag === 'VIDEO' && (el.readyState < 2 || el.videoWidth <= 4 || el.videoHeight <= 4)) continue;
        const meanLum = this._sampleMediaLuminance(el, bRect, overlaid.textRects);
        if (tag === 'CANVAS' && (meanLum === -1 || meanLum === -2)) {
          watchPendingCanvasBackdrop(this, el, container);
          continue;
        }
        this.checkedBackdropSig.set(el, curSrc);
        if (meanLum === null) {
          const region = (tag === 'IMG' || tag === 'VIDEO') ? this._buildOverlapRegion(bRect, overlaid.textRects) : null;
          needsOrigTextCheck.push({ kind: tag === 'CANVAS' ? 'canvas' : 'img', el, textEls: overlaid.textEls, region });
        } else if (meanLum >= 0.32) {
          if (typeof this._rememberLightMedia === 'function') this._rememberLightMedia(el, bRect);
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

          const cs = getElCS(el);
          if (!cs) continue;
          const bgImg = cs.backgroundImage ? cs.backgroundImage : '';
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

          const region = this._buildOverlapRegion(bRect, overlaid.textRects, cs);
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

    if (typeof this._scanOverlaysOverLightMedia === 'function') {
      const hasLight = this._lightMediaRects && this._lightMediaRects.length > 0;
      if (hasLight || this._lastLightMediaScanGen !== this.sheetGen) {
        this._lastLightMediaScanGen = this.sheetGen;
        this._scanOverlaysOverLightMedia(scope);
      }
    }
  },

  /**
   * Make light-theme chart canvases (ECharts/ZRender, Chart.js, Highcharts, …)
   * readable on DarkLite's dark page. Decorative/WebGL/video canvases are ignored.
   */
  scanChartCanvases(scope, precollectedMedia = null) {
    if (!scope || typeof scope.querySelectorAll !== 'function') return;
    const nodes = [];
    if (precollectedMedia) {
      for (let i = 0; i < precollectedMedia.length; i++) {
        if (precollectedMedia[i] && precollectedMedia[i].tagName === 'CANVAS') nodes.push(precollectedMedia[i]);
      }
    } else {
      if (scope.tagName === 'CANVAS') nodes.push(scope);
      const found = scope.querySelectorAll('canvas');
      for (let i = 0; i < found.length; i++) nodes.push(found[i]);
    }
    const limit = Math.min(nodes.length, 24);
    for (let i = 0; i < limit; i++) {
      const el = nodes[i];
      if (!el || !el.isConnected || !isChartCanvas(el)) continue;
      const sig = `${el.width}x${el.height}`;
      if (el.getAttribute('data-dl-dim') === '1' && this.checkedBackdropSig.get(el) === sig) continue;
      if (!el.getBoundingClientRect) continue;
      const rect = el.getBoundingClientRect();
      if (rect.width < 40 || rect.height < 40) continue;
      const verdict = sampleChartCanvas(this, el);
      if (verdict === 'unpainted') {
        observeCanvasResize(this, el);
        watchPendingCanvasBackdrop(this, el, el.parentElement || el);
        continue;
      }
      this.checkedBackdropSig.set(el, sig);
      if (verdict === 'invert') {
        applyBackdropFilterClause(this, el, CANVAS_DARK_FILTER);
      }
    }
  },

  _rememberLightMedia(el, rect) {
    if (!el || !rect) return;
    if (!this._lightMediaRects) this._lightMediaRects = [];
    if (this._lightMediaRects.length >= 12) return;
    for (let i = 0; i < this._lightMediaRects.length; i++) {
      if (this._lightMediaRects[i].el === el) {
        this._lightMediaRects[i].rect = rect;
        return;
      }
    }
    this._lightMediaRects.push({ el, rect });
  },

  _overlapArea(a, b) {
    if (!a || !b) return 0;
    const ix = Math.max(0, Math.min(a.right, b.right) - Math.max(a.left, b.left));
    const iy = Math.max(0, Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top));
    return ix * iy;
  },

  _hasOpaqueAncestorSurface(el, stopEl) {
    let cur = el && el.parentElement;
    for (let depth = 0; cur && cur.nodeType === 1 && depth < 8; depth++, cur = cur.parentElement) {
      if (cur.tagName === 'HTML' || cur.tagName === 'BODY') break;
      if (stopEl && cur === stopEl) break;
      const cs = getElCS(cur);
      if (!cs) break;
      const op = parseFloat(cs.opacity);
      if (!Number.isNaN(op) && op < 0.45) continue;
      const bg = cs.backgroundColor ? parseColor(cs.backgroundColor) : null;
      if (bg && bg[3] >= 0.72) return true;
    }
    return false;
  },

  _hasOpaqueSurfaceBetween(doc, overlay, oRect, mediaEl, mediaRect) {
    if (this._hasOpaqueAncestorSurface(overlay, mediaEl)) return true;
    if (!doc || typeof doc.elementsFromPoint !== 'function' || !oRect || !mediaRect) return false;
    const vw = (typeof window !== 'undefined' && window.innerWidth) ? window.innerWidth : 1280;
    const vh = (typeof window !== 'undefined' && window.innerHeight) ? window.innerHeight : 800;
    const ix1 = Math.max(oRect.left, mediaRect.left, 0);
    const ix2 = Math.min(oRect.right, mediaRect.right, vw);
    const iy1 = Math.max(oRect.top, mediaRect.top, 0);
    const iy2 = Math.min(oRect.bottom, mediaRect.bottom, vh);
    if (ix2 - ix1 < 4 || iy2 - iy1 < 4) return false;
    const cy = (iy1 + iy2) * 0.5;
    const fracs = (ix2 - ix1) >= 60 ? [0.25, 0.5, 0.75] : [0.5];
    let sampled = 0;
    let occluded = 0;
    for (let f = 0; f < fracs.length; f++) {
      const cx = ix1 + (ix2 - ix1) * fracs[f];
      let stack;
      try { stack = doc.elementsFromPoint(cx, cy); } catch { return false; }
      if (!stack || stack.length === 0) continue;
      sampled++;
      for (let j = 0; j < stack.length; j++) {
        const s = stack[j];
        if (!s || s.nodeType !== 1) continue;
        if (s === mediaEl || s.tagName === 'HTML' || s.tagName === 'BODY') break;
        if (s === overlay) continue;
        if (s.contains && s.contains(mediaEl)) continue;
        const scs = getElCS(s);
        if (!scs) continue;
        const op = parseFloat(scs.opacity);
        if (!Number.isNaN(op) && op < 0.45) continue;
        const sbg = scs.backgroundColor ? parseColor(scs.backgroundColor) : null;
        if (sbg && sbg[3] >= 0.45 && (!scs.backgroundImage || scs.backgroundImage === 'none' || !scs.backgroundImage.includes('url('))) {
          if (overlay.contains && overlay.contains(s)) {
            let sr;
            try { sr = s.getBoundingClientRect ? s.getBoundingClientRect() : null; } catch { sr = null; }
            if (!sr || sr.width < oRect.width * 0.6 || sr.height < oRect.height * 0.6) continue;
          }
          occluded++;
          break;
        }
      }
    }
    return sampled > 0 && occluded >= Math.ceil(sampled / 2);
  },

  _clearOverlayMediaUnder(overlay) {
    if (!overlay || typeof overlay.removeAttribute !== 'function') return;
    if (overlay.getAttribute('data-dl-media-under') === '1') overlay.removeAttribute('data-dl-media-under');
    if (overlay.getAttribute('data-dl-on-light') === '1') {
      overlay.removeAttribute('data-dl-on-light');
      overlay.removeAttribute('data-dl-on-light-bd');
    }
    if (typeof overlay.querySelectorAll === 'function') {
      let marked;
      try { marked = overlay.querySelectorAll('[data-dl-on-light="1"]'); } catch { marked = null; }
      if (marked) {
        for (let i = 0; i < marked.length; i++) {
          marked[i].removeAttribute('data-dl-on-light');
          marked[i].removeAttribute('data-dl-on-light-bd');
        }
      }
    }
  },

  _ctrlSitsOnLightMedia(el) {
    const rects = this._lightMediaRects;
    if (!el || !el.getBoundingClientRect) return false;
    if (typeof el.closest === 'function') {
      try { if (el.closest('[data-dl-media-under="1"]')) return true; } catch {}
    }
    if (!rects || rects.length === 0) return false;
    let r;
    try { r = el.getBoundingClientRect(); } catch { return false; }
    if (!r || r.width < 8 || r.height < 8) return false;
    const area = r.width * r.height;
    for (let i = 0; i < rects.length; i++) {
      const hit = rects[i];
      if (!hit || !hit.rect) continue;
      if (this._overlapArea(r, hit.rect) < area * 0.5) continue;
      if (this._hasOpaqueAncestorSurface(el, hit.el)) continue;
      return true;
    }
    return false;
  },

  _markMediaUnder(el) {
    if (!el || el.getAttribute('data-dl-media-under') === '1') return;
    el.setAttribute('data-dl-media-under', '1');
    if (!this.mediaUnderEls) this.mediaUnderEls = new Set();
    this.mediaUnderEls.add(new WeakRef(el));
  },

  _uninvertControlsOnLightMedia() {
    if (!this.invCtrlEls || this.invCtrlEls.size === 0) return;
    const pending = [];
    for (const ref of this.invCtrlEls) {
      const el = ref.deref();
      if (!el || !el.isConnected) continue;
      const st = this.invCtrlState && this.invCtrlState.get(el);
      if (st && st.sheetGen === this.sheetGen && !st.inverted && el.getAttribute('data-dl-inv-ctrl') !== '1') continue;
      if (this._ctrlSitsOnLightMedia(el)) pending.push(el);
    }
    for (let i = 0; i < pending.length; i++) {
      const el = pending[i];
      this._unmarkInvertedCtrl(el);
      if (this.invCtrlState) {
        this.invCtrlState.set(el, { sig: this._invCtrlSig ? this._invCtrlSig(el) : '', sheetGen: this.sheetGen, inverted: false });
      }
    }
  },

  _collectOverlayContrastText(overlay) {
    const hits = [];
    if (!overlay || typeof overlay.querySelectorAll !== 'function') return hits;
    let found;
    try { found = overlay.querySelectorAll('a,button,[role="button"],[role="link"],span,p,h1,h2,h3,h4,li'); } catch { return hits; }
    const lim = Math.min(found.length, 24);
    for (let i = 0; i < lim; i++) {
      const t = found[i];
      if (!t || !t.isConnected) continue;
      if (t.getAttribute && t.getAttribute('data-dl-inv-ctrl') === '1') continue;
      const cs = getElCS(t);
      if (!cs) continue;
      const bg = cs.backgroundColor ? parseColor(cs.backgroundColor) : null;
      if (bg && bg[3] >= 0.65) continue;
      hits.push(t);
    }
    return hits;
  },

  _considerBgMedia(el, media, rectCache = null, mediaSet = null) {
    if (!el || !el.isConnected || !el.getBoundingClientRect || media.length >= 16) return;
    if (mediaSet && mediaSet.has(el)) return;
    const cs = getElCS(el);
    if (!cs) return;
    const bgImg = cs.backgroundImage ? cs.backgroundImage : '';
    if (!bgImg || bgImg === 'none' || bgImg.indexOf('url(') === -1) return;
    let rect;
    try { rect = getCachedRect(el, rectCache); } catch { return; }
    if (!rect || rect.width < 120 || rect.height < 64) return;
    if (!mediaSet) {
      for (let i = 0; i < media.length; i++) if (media[i].el === el) return;
    } else {
      mediaSet.add(el);
    }
    media.push({ el, rect, bg: true });
  },

  _scanOverlaysOverLightMedia(scope) {
    if (!scope || typeof window === 'undefined' || typeof window.getComputedStyle !== 'function') return;
    const doc = scope.ownerDocument || (typeof document !== 'undefined' ? document : null);
    const root = (doc && doc.body) || scope;
    if (!root || typeof root.querySelectorAll !== 'function') return;

    const rectCache = new Map();
    const mediaSet = new Set();
    const media = [];
    const mediaFound = root.querySelectorAll('img,video,canvas');
    const mediaLim = Math.min(mediaFound.length, 24);
    for (let i = 0; i < mediaLim && media.length < 12; i++) {
      const el = mediaFound[i];
      if (!el || !el.isConnected || !el.getBoundingClientRect || mediaSet.has(el)) continue;
      const tag = el.tagName;
      if (tag !== 'IMG' && tag !== 'VIDEO' && tag !== 'CANVAS') continue;
      if (tag === 'IMG' && el.complete === false) continue;
      if (tag === 'VIDEO' && el.readyState < 2) continue;
      if (tag === 'IMG' || tag === 'VIDEO') {
        const wA = el.getAttribute ? (el.getAttribute('width') || '') : '';
        const hA = el.getAttribute ? (el.getAttribute('height') || '') : '';
        if (wA && hA && !wA.includes('%') && !hA.includes('%') && parseFloat(wA) > 0 && parseFloat(hA) > 0 && (parseFloat(wA) < 100 || parseFloat(hA) < 50)) {
          continue;
        }
      }
      let rect;
      try { rect = getCachedRect(el, rectCache); } catch { continue; }
      if (!rect || rect.width < 120 || rect.height < 64) continue;
      mediaSet.add(el);
      media.push({ el, rect });
    }

    const known = this._lightMediaRects || [];
    for (let i = 0; i < known.length && media.length < 16; i++) {
      const hit = known[i];
      if (!hit || !hit.el || !hit.rect || mediaSet.has(hit.el)) continue;
      mediaSet.add(hit.el);
      media.push({ el: hit.el, rect: hit.rect, bg: hit.el.tagName !== 'IMG' && hit.el.tagName !== 'VIDEO' && hit.el.tagName !== 'CANVAS' });
    }

    const overlays = [];
    const overlayFound = root.querySelectorAll('header,nav,[role="banner"],[role="navigation"]');
    const overlayLim = Math.min(overlayFound.length, 8);
    for (let i = 0; i < overlayLim; i++) {
      const ov = overlayFound[i];
      if (!ov || ov.nodeType !== 1) continue;
      const role = ov.getAttribute ? (ov.getAttribute('role') || '').toLowerCase() : '';
      if (ov.tagName !== 'HEADER' && ov.tagName !== 'NAV' && role !== 'banner' && role !== 'navigation') continue;
      overlays.push(ov);
    }

    for (let o = 0; o < overlays.length; o++) {
      const overlay = overlays[o];
      this._considerBgMedia(overlay.parentElement, media, rectCache, mediaSet);
      let sib = overlay.nextElementSibling;
      for (let hop = 0; sib && hop < 4; hop++, sib = sib.nextElementSibling) this._considerBgMedia(sib, media, rectCache, mediaSet);
    }
    if (media.length === 0) {
      for (let o = 0; o < overlays.length; o++) {
        if (overlays[o].getAttribute && overlays[o].getAttribute('data-dl-media-under') === '1') {
          this._clearOverlayMediaUnder(overlays[o]);
        }
      }
      this._uninvertControlsOnLightMedia();
      return;
    }

    const lumCache = new Map();
    const sampleMediaLum = (item, sampleRect) => {
      const el = item.el;
      if (item.bg) {
        const rec = this._lightMediaRects || [];
        for (let k = 0; k < rec.length; k++) if (rec[k].el === el) return 0.5;
        if (el.getAttribute && el.getAttribute('data-dl-dim') === '1') return 0.5;
        return null;
      }
      if (!sampleRect || sampleRect === item.rect) {
        if (lumCache.has(el)) return lumCache.get(el);
        const lum = this._sampleMediaLuminance(el, item.rect, sampleRect ? [sampleRect] : null);
        lumCache.set(el, lum);
        return lum;
      }
      return this._sampleMediaLuminance(el, item.rect, [sampleRect]);
    };

    // Only eagerly sample non-overlapping media when inverted dark controls exist and need
    // light-media protection; otherwise sample lazily when a header/nav actually overlaps.
    if (this.invCtrlEls && this.invCtrlEls.size > 0) {
      for (let m = 0; m < media.length; m++) {
        const item = media[m];
        const lum = sampleMediaLum(item, item.rect);
        if (typeof lum === 'number' && lum >= 0.32) this._rememberLightMedia(item.el, item.rect);
      }
    }

    // Batch-read overlay rects before any DOM mutations
    const overlayRects = new Array(overlays.length);
    for (let o = 0; o < overlays.length; o++) {
      const overlay = overlays[o];
      if (!overlay || !overlay.isConnected || !overlay.getBoundingClientRect) continue;
      try { overlayRects[o] = getCachedRect(overlay, rectCache); } catch {}
    }

    for (let o = 0; o < overlays.length; o++) {
      const overlay = overlays[o];
      const oRect = overlayRects[o];
      if (!oRect || oRect.width < 80 || oRect.height < 24 || oRect.height > 220) continue;
      const ocs = getElCS(overlay);
      if (!ocs) continue;
      const obg = ocs.backgroundColor ? parseColor(ocs.backgroundColor) : null;
      if (obg && obg[3] >= 0.45) {
        if (overlay.getAttribute && overlay.getAttribute('data-dl-media-under') === '1') {
          this._clearOverlayMediaUnder(overlay);
        }
        continue;
      }

      let lightHit = null;
      const oArea = Math.max(1, oRect.width * oRect.height);
      for (let m = 0; m < media.length; m++) {
        const item = media[m];
        if (this._overlapArea(oRect, item.rect) < oArea * 0.35) continue;
        if (this._hasOpaqueSurfaceBetween(doc, overlay, oRect, item.el, item.rect)) continue;
        const lum = sampleMediaLum(item, oRect);
        if (typeof lum === 'number' && lum >= 0.32) {
          lightHit = item;
          this._rememberLightMedia(item.el, item.rect);
          break;
        }
      }
      if (!lightHit) {
        if (overlay.getAttribute && overlay.getAttribute('data-dl-media-under') === '1') {
          this._clearOverlayMediaUnder(overlay);
        }
        continue;
      }

      this._markMediaUnder(overlay);
      this._uninvertControlsOnLightMedia();
      const collected = this._collectOverlayContrastText(overlay);
      const overlaid = this._findOverlaidLightText(overlay, oRect, overlay, false);
      const textEls = collected.slice();
      if (overlaid && overlaid.textEls) {
        for (let t = 0; t < overlaid.textEls.length; t++) {
          if (textEls.indexOf(overlaid.textEls[t]) === -1) textEls.push(overlaid.textEls[t]);
        }
      }
      if (textEls.length > 0) this._markOnLight(textEls, lightHit.el);
    }

    this._uninvertControlsOnLightMedia();
    if (typeof this._restoreAuthorInvertOnLightMedia === 'function') {
      this._restoreAuthorInvertOnLightMedia();
    }
  },};
