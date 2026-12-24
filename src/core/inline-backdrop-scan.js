// Bright backdrop scanBrightBackdrops extracted helper
import { parseColor } from './color-parse.js';
import { relativeLuminance } from './color-math.js';
import { CANVAS_DARK_FILTER, applyBackdropFilterClause, isChartCanvas, isExcludedCanvasBackdrop, observeCanvasResize, sampleChartCanvas, watchPendingCanvasBackdrop } from './inline-canvas-backdrop.js';

const BACKDROP_BUDGET_MS = 12.0;
const MAX_BACKDROP_CHECKS = 320;
const BG_CONTAINER_SELECTOR = 'div,section,article,a,header,aside,figure,li';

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

    this.scanChartCanvases(scope);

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

  /**
   * Make light-theme chart canvases (ECharts/ZRender, Chart.js, Highcharts, …)
   * readable on DarkLite's dark page. Decorative/WebGL/video canvases are ignored.
   */
  scanChartCanvases(scope) {
    if (!scope || typeof scope.querySelectorAll !== 'function') return;
    const nodes = [];
    if (scope.tagName === 'CANVAS') nodes.push(scope);
    const found = scope.querySelectorAll('canvas');
    for (let i = 0; i < found.length; i++) nodes.push(found[i]);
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
};
