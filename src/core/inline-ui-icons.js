// Bounded post-style-recalc computed-style pass for dark UI icons, pseudo-element bars,
// mask icons, and dark-surface verification attached to InlineEngine.prototype.

import { ROLE } from './constants.js';
import { parseColor } from './color-parse.js';
import { relativeLuminance } from './color-math.js';
import { rewriteCssValue } from './css-value.js';
import { UI_CHROME_SELECTOR } from './inline-engine.js';
import {
  getElWin,
  getElCS,
  getCachedRect,
  liftMaskIconBg,
  isThinBarDim,
  isRoundedRadius,
  isBurgerBorderStyle,
  markUiPseudo,
  inlinePseudoIconMethods,
} from './inline-pseudo-icons.js';
import { inlineUiScanMethods, isFormCheckControl, writeUiProp } from './inline-ui-scans.js';
export { UI_CHROME_SELECTOR };

const UI_ICON_BUDGET_MS = 8.0;
const MAX_UI_ICON_CHECKS = 650;
const UI_LEAF_SELECTOR = 'span,i,b,em,div,s,u';
const SR_ONLY_CLASS_RE = /(?:^|\s)(?:visually[-_]?hidden|sr-only|screen-reader-text|a11y-hidden|u-visually-hidden)(?:\s|$)/i;
const ACTIVE_TAB_SELECTOR = '[aria-selected="true"],[aria-current="page"],[aria-current="true"],[data-state="active"]';

// Returns true when an interactive control's only children are screen-reader-only labels (e.g. Apple `.dotnav-link > .visuallyhidden`)
function hasOnlyVisuallyHiddenChildren(el) {
  const nodes = el.childNodes;
  if (nodes) {
    for (let i = 0; i < nodes.length; i++) {
      if (nodes[i].nodeType === 3 && nodes[i].nodeValue && nodes[i].nodeValue.trim().length > 0) return false;
    }
  }
  const kids = el.children;
  if (!kids || kids.length === 0) return true;
  if (kids.length > 4) return false;
  for (let i = 0; i < kids.length; i++) {
    const k = kids[i];
    const cls = typeof k.className === 'string' ? k.className : '';
    if (cls && SR_ONLY_CLASS_RE.test(cls)) continue;
    const kr = k.getBoundingClientRect ? k.getBoundingClientRect() : null;
    if (!kr || (kr.width > 1.5 && kr.height > 1.5)) return false;
    let kcs;
    try { kcs = getElCS(k); } catch { return false; }
    if (!kcs) return false;
    const hidden = kcs.display === 'none' || kcs.visibility === 'hidden' || parseFloat(kcs.opacity) === 0 ||
      kcs.overflow === 'hidden' || (kcs.clip && kcs.clip !== 'auto') || (kcs.clipPath && kcs.clipPath !== 'none');
    if (!hidden) return false;
  }
  return true;
}

function isSelectedTabEl(el) {
  if (!el || !el.getAttribute) return false;
  const role = el.getAttribute('role');
  if (role === 'option' || role === 'menuitem' || role === 'menuitemradio' || role === 'menuitemcheckbox') return false;
  return el.getAttribute('aria-selected') === 'true' ||
    el.getAttribute('aria-current') === 'page' ||
    el.getAttribute('aria-current') === 'true' ||
    el.getAttribute('data-state') === 'active';
}

export const inlineUiIconMethods = {
  _isDarkNeutralColor(cssColor, maxLum = 0.18, maxSpread = 38, minAlpha = 0.4) {
    if (!cssColor || cssColor === 'none' || cssColor === 'transparent') return false;
    const p = parseColor(cssColor.trim());
    if (!p || p[3] < minAlpha) return false;
    const lum = relativeLuminance(p[0], p[1], p[2]);
    const spread = Math.max(p[0], p[1], p[2]) - Math.min(p[0], p[1], p[2]);
    return (lum < maxLum && spread < maxSpread) || (lum < 0.06 && spread < 95);
  },

  // Lift darkened chromatic/neutral small indicator dot backgrounds via ROLE.TEXT
  _liftDarkDotBg(cssColor) {
    if (!cssColor || cssColor === 'none' || cssColor === 'transparent') return null;
    const p = parseColor(cssColor.trim());
    if (!p || p[3] < 0.45) return null;
    const lum = relativeLuminance(p[0], p[1], p[2]);
    if (lum >= 0.14) return null;
    const lifted = this.transformer.transformCss(cssColor, ROLE.TEXT);
    return lifted && lifted !== cssColor ? lifted : null;
  },

  _isOnDarkSurface(el, includeSelf = false, cache = null) {
    const win = getElWin(el);
    if (!el || !win || typeof win.getComputedStyle !== 'function') {
      return true;
    }
    if (this._hasLiveLightZones() && el.closest && el.closest('[data-dl-inv-ctrl="1"],[data-dl-on-light="1"]')) {
      return false;
    }
    // Transparent headers over an uninverted light photo are light surfaces, even when
    // the themed page canvas behind them is dark.
    try {
      if (el.closest && el.closest('[data-dl-media-under="1"]')) return false;
    } catch {}
    let cur = includeSelf ? el : el.parentElement;
    for (let depth = 0; cur && cur.nodeType === 1 && depth < 16; depth++) {
      if (cache && cache.has(cur)) {
        const hit = cache.get(cur);
        if (hit !== null) return hit;
        cur = cur.parentElement;
        continue;
      }
      let cs;
      try { cs = getElCS(cur); } catch { break; }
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
  },

  _getDarkSurfaceRgb(el) {
    let cur = el && el.parentElement;
    for (let depth = 0; cur && cur.nodeType === 1 && depth < 8; depth++, cur = cur.parentElement) {
      let cs;
      try { cs = getElCS(cur); } catch { cs = null; }
      const p = cs && cs.backgroundColor ? parseColor(cs.backgroundColor) : null;
      if (p && p[3] >= 0.45) return p;
    }
    return this.transformer.bgRgb || [24, 26, 27];
  },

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
    if (!this._markInverted && typeof this._ensureLogoMixin === 'function') this._ensureLogoMixin();
    const scope = root && root.nodeType === 9 ? root.body : root;
    const isShadow = scope && scope.nodeType === 11 && scope.host && scope.host.isConnected;
    if (!scope || (!isShadow && (scope.nodeType !== 1 || !scope.isConnected))) return;
    const winScope = getElWin(scope);
    if (!winScope || typeof winScope.getComputedStyle !== 'function') return;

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

    const visited = new Set();
    const surfaceCache = new Map();
    const rectCache = new Map();
    // Batch all DOM writes until the read phase completes (collapses N interleaved style recalcs to 1!)
    const writes = [];
    const pseudoBatch = [];
    this._scanFormCheckControls(scope, visited, surfaceCache, writes, rectCache);
    let checks = 0;

    // (g) Fast bounded pass for darkened small rounded accent/status indicator dots
    if (typeof scope.getElementsByTagName === 'function') {
      const spans = scope.getElementsByTagName('span');
      const dotDeadline = performance.now() + 2.5;
      let dotChecks = 0;
      for (let i = 0; i < spans.length; i++) {
        if (dotChecks >= 64 || ((i & 63) === 63 && performance.now() >= dotDeadline)) break;
        const sp = spans[i];
        if (!sp || visited.has(sp) || sp.firstElementChild !== null) continue;
        if (this.checkedAccentSpans && this.checkedAccentSpans.get(sp) === this.sheetGen) continue;
        const fc = sp.firstChild;
        if (fc !== null && (fc.nextSibling !== null || fc.nodeType !== 3 || fc.nodeValue.trim().length > 0)) continue;
        dotChecks++;
        checks++;
        if (this._inspectAccentDot(sp, surfaceCache, writes, rectCache)) visited.add(sp);
      }
    }

    // Start the UI chrome deadline AFTER the accent-dot pass so an initial layout flush
    // triggered by the first getBoundingClientRect() never starves button/nav icon lifting.
    this._scanUiContainers(scope, containers, 0, visited, surfaceCache, writes, pseudoBatch, checks, 0, rectCache);
    if (this.hasCssMaskImg !== false || this.hasCssBgUrl !== false) this._scanMaskIcons(scope, visited, surfaceCache, writes, rectCache);

    // (g) Empty dark circular indicator dots & chromatic swatches outside UI chrome
    this._scanDarkIndicatorDots(scope, surfaceCache, writes, performance.now() + 4.5, 0, rectCache);

    // Flush any layout-dependent legend swatches / thin bars deferred during inline style writes
    if (typeof this._flushDeferredLayoutCandidates === 'function') {
      this._flushDeferredLayoutCandidates();
    }

    // Flush batched DOM mutations in one write phase (zero interleaved style recalculations!)
    this._flushUiWrites(writes);
  },

  _flushUiWrites(writes) {
    for (let i = 0; i < writes.length; i++) {
      const w = writes[i];
      if (w[0] === 0) this._writeInlineProp(w[1], w[2], w[3], w[4]);
      else if (w[0] === 1) this._markPseudoBar(w[1], w[2], w[3]);
      else this._markInverted(w[1]);
    }
  },

  _scanUiContainers(scope, containers, startIdx, visited, surfaceCache, writes, pseudoBatch, checks, _slice, rectCache = null) {
    const deadline = performance.now() + UI_ICON_BUDGET_MS;
    let resumeIdx = -1;
    for (let c = startIdx; c < containers.length; c++) {
      if (c > startIdx && (checks >= MAX_UI_ICON_CHECKS || (checks >= 2 && performance.now() >= deadline))) {
        if (checks < MAX_UI_ICON_CHECKS) resumeIdx = c;
        break;
      }
      const box = containers[c];
      if (!box || !box.isConnected) continue;

      // Inspect button/link/label itself for ::before/::after hamburger bars or empty icon button
      if (!visited.has(box)) {
        visited.add(box);
        checks++;
        this._inspectUiChromeElement(box, true, surfaceCache, writes, pseudoBatch, rectCache);
      }

      if (box.childElementCount === 0 || typeof box.querySelectorAll !== 'function') continue;

      const subEls = box.querySelectorAll(`${UI_LEAF_SELECTOR},svg,img`);
      let overBudget = false;
      for (let i = 0; i < subEls.length; i++) {
        const el = subEls[i];
        const tag = el.tagName;
        if (tag === 'IMG' || tag === 'img') {
          if (!this.probedImgs.has(el)) this.checkImage(el);
          continue;
        }
        if (overBudget) continue;
        if (checks >= MAX_UI_ICON_CHECKS || (checks >= 2 && performance.now() >= deadline)) {
          overBudget = true;
          if (checks < MAX_UI_ICON_CHECKS && resumeIdx === -1) resumeIdx = c;
          continue;
        }
        if (visited.has(el)) continue;
        visited.add(el);
        if (tag === 'svg' || tag === 'SVG') {
          checks++;
          this._inspectUiSvgIcon(el, surfaceCache, writes, rectCache);
          continue;
        }
        // Skip text-bearing leaves before consuming check budget (e.g. header/nav link labels)
        const fc = el.firstChild;
        if (fc) {
          if (fc.nodeType === 3 && fc.data && fc.data.trim().length > 0) continue;
          if (el.textContent && el.textContent.trim().length > 0) continue;
        }
        checks++;
        this._inspectUiChromeElement(el, false, surfaceCache, writes, pseudoBatch, rectCache);
      }
      if (overBudget) break;
    }

    // Batch re-evaluation of previously marked pseudo-bars: 1 strip pass -> 1 read pass -> 1 restore/update pass
    if (pseudoBatch.length > 0) {
      this._flushPseudoBarBatch(pseudoBatch, surfaceCache, writes);
    }

    // If we yielded on frame time (not MAX_UI_ICON_CHECKS), resume remaining containers next frame
    const scopeAlive = scope && (scope.isConnected || (scope.nodeType === 11 && scope.host && scope.host.isConnected));
    if (resumeIdx !== -1 && _slice < 4 && scopeAlive && typeof setTimeout === 'function') {
      const gen = this._gen;
      const sheetGen = this.sheetGen;
      if (!this._dotScanTimers) this._dotScanTimers = new Set();
      const tid = setTimeout(() => {
        if (this._dotScanTimers) this._dotScanTimers.delete(tid);
        const stillAlive = scope && (scope.isConnected || (scope.nodeType === 11 && scope.host && scope.host.isConnected));
        if (this._gen !== gen || !stillAlive || !this.transformer) return;
        const contWrites = [];
        const contPseudo = [];
        const nextCache = this.sheetGen === sheetGen ? surfaceCache : new Map();
        const nextRectCache = this.sheetGen === sheetGen ? rectCache : new Map();
        this._scanUiContainers(scope, containers, resumeIdx, visited, nextCache, contWrites, contPseudo, checks, _slice + 1, nextRectCache);
        this._flushUiWrites(contWrites);
      }, 16);
      this._dotScanTimers.add(tid);
    }
  },

  _inspectBgIconUrl(el, bgImg, w, h, surfaceCache, writes) {
    if (el.getAttribute('data-dl-inv') === '1' && !this._isOnDarkSurface(el, false, surfaceCache)) {
      el.removeAttribute('data-dl-inv'); this._dropInvertedRef(el); this.probedBgSvgs.delete(el);
    }
    if (!bgImg || bgImg === 'none') return false;
    const urlMatch = bgImg.match(/url\(\s*["']?([^"')]+)["']?\s*\)/i);
    if (!urlMatch || !urlMatch[1]) return false;
    const rawUrl = urlMatch[1].trim();
    if (this.probedBgSvgs.get(el) === rawUrl) return false;
    if (el.getAttribute('data-dl-inv') === '1') { el.removeAttribute('data-dl-inv'); this._dropInvertedRef(el); }
    if (/^data:image\/svg\+xml/i.test(rawUrl)) {
      this.probedBgSvgs.set(el, rawUrl);
      if (this._isDarkMonochromeSvgDataUri(rawUrl) && this._isOnDarkSurface(el, false, surfaceCache)) {
        if (writes) writes.push([2, el]); else this._markInverted(el);
        return true;
      }
    } else if (/\.svg(?:[?#]|$)/i.test(rawUrl) && this._isOnDarkSurface(el, false, surfaceCache)) {
      this.probedBgSvgs.set(el, rawUrl);
      this._inspectExternalSvgAndInvert(el, rawUrl, '');
      return true;
    } else if (w > 0 && w <= 40 && h > 0 && h <= 40 && /\.(?:png|webp)(?:[?#]|$)/i.test(rawUrl) && this.probeImage && this._isOnDarkSurface(el, false, surfaceCache)) {
      this.probedBgSvgs.set(el, rawUrl);
      const absUrl = this._resolveHttpUrl(rawUrl);
      if (absUrl) {
        const gen = this._gen;
        Promise.resolve(this.probeImage({ url: absUrl, kind: 'logo', isSmallIcon: true, isSvgImg: false })).then((res) => {
          if (gen === this._gen && this.transformer && el.isConnected && res && res.invert === true) this._markInverted(el);
        }).catch(() => {});
        return true;
      }
    }
    return false;
  },

  _inspectUiChromeElement(el, isChromeSelf, surfaceCache, writes, pseudoBatch = null, rectCache = null) {
    if (!el || !el.getBoundingClientRect) return;
    // Skip non-chrome leaves with visible text BEFORE touching layout!
    if (!isChromeSelf && el.textContent && el.textContent.trim().length > 0) return;

    // For text-only chrome controls (e.g. plain `<a href="#">link</a>`), inspect ::before/::after
    // pseudo-elements WITHOUT forcing a `getBoundingClientRect()` layout read!
    if (isChromeSelf && el.childElementCount === 0 && el.textContent && el.textContent.trim().length > 0) {
      const isBareA = el.tagName === 'A' && !el.className && !el.id &&
        !(el.hasAttribute && (el.hasAttribute('style') || el.hasAttribute('role') || el.hasAttribute('data-dl-pseudo-bar'))) &&
        !isSelectedTabEl(el);
      const pTag = isBareA && el.parentElement ? el.parentElement.tagName : '';
      const isBareBodyA = isBareA && (pTag === 'DIV' || pTag === 'P' || pTag === 'LI' || pTag === 'TD');
      if (isBareBodyA && surfaceCache && surfaceCache._bareAMiss >= 16) return;
      const beforeLen = writes ? writes.length : 0;
      this._inspectPseudoBars(el, true, surfaceCache, writes, isSelectedTabEl(el), pseudoBatch);
      if (isBareBodyA && surfaceCache) {
        if ((writes ? writes.length : 0) === beforeLen) surfaceCache._bareAMiss = (surfaceCache._bareAMiss || 0) + 1;
        else surfaceCache._bareAMiss = -1e9;
      }
      return;
    }

    const rect = getCachedRect(el, rectCache);
    if (!rect) return;
    const w = rect.width;
    const h = rect.height;
    if (w <= 0 || h <= 0) return;

    // For buttons/links/tabs/headers themselves: check ::before / ::after up to normal control size
    if (isChromeSelf) {
      const isSelectedTab = isSelectedTabEl(el);
      if (w <= (isSelectedTab ? 380 : 260) && h <= (isSelectedTab ? 72 : 64)) {
        this._inspectPseudoBars(el, true, surfaceCache, writes, isSelectedTab, pseudoBatch);
      }
      if (w > 48 || h > 48) return;
      if (isFormCheckControl(el)) {
        this._ensureFormCheckVisibility(el, surfaceCache, writes);
        return;
      }
      if ((el.childElementCount > 0 || (el.textContent && el.textContent.trim().length > 0)) && !hasOnlyVisuallyHiddenChildren(el)) return;
    } else {
      // Child active tab indicator bar (e.g. 3px-tall <span>/<div> inside `[aria-selected="true"]`)
      if (!el.childElementCount && ((h >= 2 && h <= 5 && w >= 16 && w <= 380) || (w >= 2 && w <= 5 && h >= 14 && h <= 72)) &&
          el.closest && el.closest(ACTIVE_TAB_SELECTOR)) {
        let tcs;
        try { tcs = getElCS(el); } catch { tcs = null; }
        if (tcs && tcs.visibility !== 'hidden' && parseFloat(tcs.opacity) > 0.02) {
          const isRoundedBar = (parseFloat(tcs.borderTopLeftRadius) || 0) >= 1 ||
            (parseFloat(tcs.borderTopRightRadius) || 0) >= 1 ||
            (parseFloat(tcs.borderRadius) || 0) >= 1;
          const thickEnough = (h >= 2.5 && h <= 5) || (w >= 2.5 && w <= 5) || isRoundedBar;
          if (thickEnough && this._isDarkNeutralColor(tcs.backgroundColor, 0.14, 28, 0.75) && this._isOnDarkSurface(el, false, surfaceCache)) {
            markUiPseudo(this, writes, el, ['self-tab']);
            return;
          }
        }
      }
      if (w > 48 || h > 48) return;
      // Check ::before / ::after on small icon wrappers (even if they hold a center bar child)
      if (w <= 44 && h <= 44) {
        this._inspectPseudoBars(el, false, surfaceCache, writes, false, pseudoBatch);
      }
      if (el.childElementCount > 0) return;
    }

    let cs;
    try { cs = getElCS(el); } catch { return; }
    if (!cs || cs.visibility === 'hidden' || parseFloat(cs.opacity) <= 0.02) return;

    // (a) Multi-rule / Tailwind-split thin hamburger / close bar
    if (isThinBarDim(w, h)) {
      if (this._isDarkNeutralColor(cs.backgroundColor) && this._isOnDarkSurface(el, false, surfaceCache)) {
        writeUiProp(this, writes, el, 'background-color', this.transformer.textCss);
      }
      if (cs.boxShadow && cs.boxShadow !== 'none' && this._isStackedDarkBarShadow(cs.boxShadow) && this._isOnDarkSurface(el, false, surfaceCache)) {
        const rw = rewriteCssValue(cs.boxShadow, ROLE.TEXT, this.transformer);
        if (rw.changed && rw.value !== cs.boxShadow) writeUiProp(this, writes, el, 'box-shadow', rw.value);
      }
      return;
    }

    // (a1) Rounded dark pagination dot / progress pill / switch thumb / darkened chromatic accent dot
    const isSwitchThumb = (el.parentElement && el.parentElement.getAttribute && el.parentElement.getAttribute('role') === 'switch') ||
      (typeof el.className === 'string' && /thumb/i.test(el.className));
    const maxDotH = isSwitchThumb ? 24 : 16;
    if (isRoundedRadius(cs.borderRadius || '') && w >= 3 && w <= 48 && h >= 3 && h <= maxDotH && (!cs.backgroundImage || cs.backgroundImage === 'none')) {
      const isNeutralDotSize = (w >= 4 && h >= 4 && h <= 14) || (isSwitchThumb && w >= 10 && w <= 24 && h >= 10 && h <= 24 && Math.abs(w - h) <= 4);
      if (isNeutralDotSize && this._isDarkNeutralColor(cs.backgroundColor, 0.18, 38, 0.22) && this._isOnDarkSurface(el, false, surfaceCache)) {
        const p = parseColor(cs.backgroundColor.trim());
        const spread = p ? Math.max(p[0], p[1], p[2]) - Math.min(p[0], p[1], p[2]) : 0;
        const trgb = this.transformer.textRgb;
        const targetBg = spread >= 24
          ? (this.transformer.transformCss(cs.backgroundColor, ROLE.TEXT) || this.transformer.textCss)
          : (p && p[3] < 0.72
            ? (trgb ? `rgba(${trgb[0]},${trgb[1]},${trgb[2]},0.44)` : 'rgba(232,230,227,0.44)')
            : this.transformer.textCss);
        writeUiProp(this, writes, el, 'background-color', targetBg);
        return;
      }
      if (w <= 16 && Math.abs(w - h) <= 4) {
        const lifted = this._liftDarkDotBg(cs.backgroundColor);
        if (lifted && this._isOnDarkSurface(el, false, surfaceCache)) {
          writeUiProp(this, writes, el, 'background-color', lifted);
          return;
        }
      }
    }

    // (a2) Border-drawn empty hamburger (`border-top` / `border-bottom` or `double` border)
    if (w <= 44 && h <= 24 && isBurgerBorderStyle(cs) && this._isOnDarkSurface(el, false, surfaceCache)) {
      if ((parseFloat(cs.borderTopWidth) || 0) >= 1.5 && this._isDarkNeutralColor(cs.borderTopColor)) {
        writeUiProp(this, writes, el, 'border-top-color', this.transformer.textCss);
      }
      if ((parseFloat(cs.borderBottomWidth) || 0) >= 1.5 && this._isDarkNeutralColor(cs.borderBottomColor)) {
        writeUiProp(this, writes, el, 'border-bottom-color', this.transformer.textCss);
      }
    }

    // (c) Multi-rule `mask-image` / `-webkit-mask-image` + separate dark `background-color`
    const maskVal = (cs.maskImage || cs.webkitMaskImage || '').toLowerCase();
    if (maskVal && maskVal !== 'none' && maskVal.includes('url(')) {
      const liftedMaskBg = liftMaskIconBg(this.transformer, cs.backgroundColor);
      if (liftedMaskBg && this._isOnDarkSurface(el, false, surfaceCache)) {
        writeUiProp(this, writes, el, 'background-color', liftedMaskBg);
      }
      return;
    }

    // (d) External CSS `background-image: url(".../burger.svg")` on small empty icon element
    this._inspectBgIconUrl(el, cs.backgroundImage || '', w, h, surfaceCache, writes);
  },

  _svgComputedPaintIsLightMono(svg, paintPairs = null) {
    if (!svg) return false;
    const winSvg = getElWin(svg);
    if (!winSvg || typeof winSvg.getComputedStyle !== 'function') return false;
    const shapes = svg.querySelectorAll('path,rect,circle,ellipse,line,polyline,polygon');
    const limit = Math.min(shapes.length, 24);
    let light = 0;
    let total = 0;
    let disqualified = false;
    for (let i = 0; i < limit; i++) {
      const sh = shapes[i];
      if (sh.closest && sh.closest('mask,clipPath,defs')) continue;
      let scs;
      try { scs = getElCS(sh); } catch { continue; }
      if (!scs) continue;
      if (paintPairs) paintPairs.push(sh, scs);
      for (const paint of [scs.fill, scs.stroke]) {
        if (!paint || paint === 'none' || paint === 'transparent') continue;
        const p = parseColor(paint);
        if (!p || p[3] < 0.2) continue;
        const lum = relativeLuminance(p[0], p[1], p[2]);
        const spread = Math.max(p[0], p[1], p[2]) - Math.min(p[0], p[1], p[2]);
        if (spread > 48 && lum < 0.92) disqualified = true;
        total++;
        if (lum >= 0.55 && spread <= 48) light++;
        else disqualified = true;
      }
    }
    return total > 0 && light === total && !disqualified;
  },

  _inspectUiSvgIcon(svg, surfaceCache, writes, rectCache = null) {
    if (!svg || !svg.getBoundingClientRect) return;
    const isCurrentlyInv = svg.getAttribute('data-dl-inv') === '1';
    if (isCurrentlyInv && !this._isOnDarkSurface(svg, false, surfaceCache)) {
      svg.removeAttribute('data-dl-inv');
      this._dropInvertedRef(svg);
      this.probedBgSvgs.delete(svg);
      return;
    }
    const rect = getCachedRect(svg, rectCache);
    if (!rect || rect.width <= 0 || rect.height <= 0 || rect.width > 48 || rect.height > 48) return;

    // Single bounded shape pass: collect (shape, cs) pairs once for both light-mono detection and dark rewrites.
    const paintPairs = [];
    const lightMono = this._svgComputedPaintIsLightMono(svg, paintPairs);
    if (lightMono) {
      if (!this._findAuthorInvertHost && typeof this._ensureLogoMixin === 'function') this._ensureLogoMixin();
      this._maybeNeutralizeLightAuthorInvert(svg, surfaceCache);
    }

    // (e2) External SVG sprite `<use href="https://.../sprites.svg#burger">`
    const uses = svg.querySelectorAll('use');
    for (let i = 0; i < uses.length; i++) {
      const href = (uses[i].getAttribute('href') || uses[i].getAttribute('xlink:href') || '').trim();
      if (href && !href.startsWith('#')) {
        if (this.probedBgSvgs.get(svg) !== href) {
          if (svg.getAttribute('data-dl-inv') === '1') {
            svg.removeAttribute('data-dl-inv');
            this._dropInvertedRef(svg);
          }
          const hashIdx = href.indexOf('#');
          const baseUrl = hashIdx !== -1 ? href.slice(0, hashIdx) : href;
          const fragId = hashIdx !== -1 ? href.slice(hashIdx + 1) : '';
          if (baseUrl && this._isOnDarkSurface(svg, false, surfaceCache)) {
            this.probedBgSvgs.set(svg, href);
            this._inspectExternalSvgAndInvert(svg, baseUrl, fragId);
            return;
          }
        } else if (isCurrentlyInv) {
          return;
        }
      }
    }
    if (svg.getAttribute('data-dl-inv') === '1') return;

    // (f) Computed-paint safety net for small inline `<svg>` shapes
    if (!this._isOnDarkSurface(svg, false, surfaceCache)) return;
    for (let i = 0; i < paintPairs.length; i += 2) {
      const sh = paintPairs[i];
      const scs = paintPairs[i + 1];

      if (this._isDarkNeutralColor(scs.fill, 0.16, 36)) {
        if (!this._isBackdropShape && typeof this._ensureSvgMixin === 'function') this._ensureSvgMixin();
        const isDarkBackdrop = sh.tagName.toLowerCase() === 'rect' && this._isBackdropShape(sh, svg);
        if (!isDarkBackdrop) {
          if (writes) writes.push([0, sh, 'fill', this.transformer.textCss, 'important']);
          else this._writeInlineProp(sh, 'fill', this.transformer.textCss, 'important');
        }
      }
      if (parseFloat(scs.strokeWidth) > 0 && this._isDarkNeutralColor(scs.stroke, 0.16, 36)) {
        if (writes) writes.push([0, sh, 'stroke', this.transformer.textCss, 'important']);
        else this._writeInlineProp(sh, 'stroke', this.transformer.textCss, 'important');
      }
    }
  },

  // Re-check header/nav glyphs after `:hover` / `:focus-within` applies invert or dark fill.
  _refreshHeaderGlyphContrast(root) {
    if (!root || !this.smartIcons || !this.transformer) return;
    if (typeof window === 'undefined' || typeof window.getComputedStyle !== 'function') return;
    if (!this._findAuthorInvertHost && typeof this._ensureLogoMixin === 'function') this._ensureLogoMixin();
    if (!this._inspectUiSvgIcon) this._ensurePostPaintMixins();
    const scope = root.nodeType === 1 ? root : null;
    if (!scope || !scope.isConnected || typeof scope.querySelectorAll !== 'function') return;
    const surfaceCache = new Map();
    const rectCache = new Map();
    const writes = [];
    const svgs = scope.querySelectorAll('svg');
    const svgLim = Math.min(svgs.length, 48);
    for (let i = 0; i < svgLim; i++) this._inspectUiSvgIcon(svgs[i], surfaceCache, writes, rectCache);
    const imgs = scope.querySelectorAll('img');
    const imgLim = Math.min(imgs.length, 24);
    for (let i = 0; i < imgLim; i++) {
      const img = imgs[i];
      if (!img || !img.isConnected) continue;
      const src = img.currentSrc || (img.getAttribute && img.getAttribute('src')) || '';
      const isSvgSrc = /\.svg(?:[?#]|$)/i.test(src);
      const lightCached = typeof this._isCachedLightMonoLogo === 'function' && this._isCachedLightMonoLogo(src, false, isSvgSrc);
      let pinned = false;
      if (!lightCached && this.authorInvertNeutralized) {
        for (const ref of this.authorInvertNeutralized) {
          const host = ref.deref();
          if (host && (host === img || (host.contains && host.contains(img)))) { pinned = true; break; }
        }
      }
      if (lightCached || pinned) this._maybeNeutralizeLightAuthorInvert(img, surfaceCache);
    }
    this._flushUiWrites(writes);
  },
  ...inlineUiScanMethods,
  ...inlinePseudoIconMethods,
};
