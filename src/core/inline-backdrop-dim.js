// Extracted backdrop dimming, scrim, original-text evaluation, and remote backdrop probing
// attached to InlineEngine.prototype via inline-backdrops.js.

import { parseColor } from './color-parse.js';
import { relativeLuminance } from './color-math.js';
import { CANVAS_DARK_FILTER, applyBackdropFilterClause } from './inline-canvas-backdrop.js';
import { getElCS } from './inline-pseudo-icons.js';

const BD_STYLE_PROPS = new Set(['color', 'fill', 'stroke']);
const BD_ATTR_PROPS = new Set(['fill', 'stroke', 'color']);
const BD_SHAPE_PROPS = new Set(['fill', 'stroke']);

export const inlineBackdropDimMethods = {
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
            const cs = getElCS(t);
            const p = cs && cs.color ? parseColor(cs.color) : null;
            origLums.set(t, p && p[3] >= 0.4 ? relativeLuminance(p[0], p[1], p[2]) : -1);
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
            const canFallbackScrim = !!(c.isGradientOverlay || c.isCoverBg) && !/data:image\/svg|\.svg(?:[?#")']|$)/i.test(c.bgImg);
            pendingWrites.push({ op: 'probeBg', c, els: eligibleEls, fallbackOnNull: canFallbackScrim });
          } else if ((c.isGradientOverlay || (!this.probeImage && c.isCoverBg)) && !/data:image\/svg|\.svg(?:[?#")']|$)/i.test(c.bgImg)) {
            pendingWrites.push({ op: 'scrim', c, els: eligibleEls });
          }
        }
      } else if (c.kind === 'img') {
        const hasMajorityDarkText = validCount > 0 && darkCount / validCount >= 0.5;
        if (this.probeImage && !this.probedRemoteBackdrops.has(c.el) && eligibleEls.length > 0 && (validCount === 0 || hasMajorityDarkText || minOrigLum < 0.55)) {
          pendingWrites.push({ op: 'probeImg', c, els: eligibleEls, fallbackOnNull: hasMajorityDarkText });
        } else if (!this.probeImage && hasMajorityDarkText && eligibleEls.length > 0) {
          pendingWrites.push({ op: 'dim', el: c.el, els: eligibleEls });
        }
      } else if (validCount > 0 && darkCount / validCount >= 0.5 && eligibleEls.length > 0) {
        pendingWrites.push({ op: c.kind === 'canvas' ? 'canvas' : 'dim', el: c.el, els: eligibleEls });
      }
    }
    // Pre-read rects for any candidate that will call _rememberLightMedia before mutating DOM styles
    const mediaRectCache = new Map();
    for (let i = 0; i < pendingWrites.length; i++) {
      const w = pendingWrites[i];
      if (w.op === 'dim' && w.el && w.el.getBoundingClientRect && !mediaRectCache.has(w.el)) {
        try { mediaRectCache.set(w.el, w.el.getBoundingClientRect()); } catch {}
      } else if (w.op === 'scrim' && w.c.el && w.c.el.getBoundingClientRect && !mediaRectCache.has(w.c.el)) {
        try { mediaRectCache.set(w.c.el, w.c.el.getBoundingClientRect()); } catch {}
      }
    }
    // Write phase: apply all mutations cleanly in one batch
    for (let i = 0; i < pendingWrites.length; i++) {
      const w = pendingWrites[i];
      if (w.op === 'canvas') applyBackdropFilterClause(this, w.el, CANVAS_DARK_FILTER);
      else if (w.op === 'dim') {
        if (typeof this._rememberLightMedia === 'function' && mediaRectCache.has(w.el)) {
          this._rememberLightMedia(w.el, mediaRectCache.get(w.el));
        }
        this._applyBackdropDimFilter(w.el); this._markOnLight(w.els, w.el);
      }
      else if (w.op === 'scrim') {
        if (typeof this._rememberLightMedia === 'function' && mediaRectCache.has(w.c.el)) {
          this._rememberLightMedia(w.c.el, mediaRectCache.get(w.c.el));
        }
        this._applyBgImageScrim(w.c.el, w.c.bgImg, 0.12); this._markOnLight(w.els, w.c.el);
      }
      else if (w.op === 'probeBg') this._probeRemoteBackdrop(w.c.el, w.els, w.c.region, w.c.bgUrl, w.c.bgImg, w.fallbackOnNull);
      else if (w.op === 'probeImg') this._probeRemoteBackdrop(w.c.el, w.els, w.c.region, null, null, w.fallbackOnNull);
    }
  },

  _buildOverlapRegion(bRect, textRects, cs = null) {
    if (bRect.width <= 0 || bRect.height <= 0 || textRects.length === 0) return null;
    const union = this._computeOverlapUnion(bRect, textRects);
    if (!union) return null;
    if (cs) {
      const bgSize = (cs.backgroundSize || '').trim().toLowerCase();
      if (!bgSize || bgSize === 'auto' || bgSize === 'auto auto') {
        const bp = (cs.backgroundPosition || '').trim();
        const pm = /^(-?\d+(?:\.\d+)?)px\s+(-?\d+(?:\.\d+)?)px$/i.exec(bp);
        if (pm) {
          const px = parseFloat(pm[1]);
          const py = parseFloat(pm[2]);
          if ((px < 0 || py < 0) && px <= 0 && py <= 0) {
            return {
              px: true,
              rx: Math.max(0, Math.round(-px + (union[0] - bRect.left))),
              ry: Math.max(0, Math.round(-py + (union[1] - bRect.top))),
              rw: Math.max(1, Math.round(union[2] - union[0])),
              rh: Math.max(1, Math.round(union[3] - union[1])),
            };
          }
        }
      }
    }
    return {
      rx: +Math.max(0, Math.min(1, (union[0] - bRect.left) / bRect.width)).toFixed(3),
      ry: +Math.max(0, Math.min(1, (union[1] - bRect.top) / bRect.height)).toFixed(3),
      rw: +Math.max(0.01, Math.min(1, (union[2] - union[0]) / bRect.width)).toFixed(3),
      rh: +Math.max(0.01, Math.min(1, (union[3] - union[1]) / bRect.height)).toFixed(3),
    };
  },

  _probeRemoteBackdrop(el, textEls, region, overrideUrl = null, bgImgForScrim = null, fallbackOnNull = false) {
    if (!this.probeImage || !el || !el.isConnected) return;
    const rawUrl = overrideUrl || el.currentSrc || el.getAttribute('src') || '';
    if (!rawUrl || /^data:|^blob:/i.test(rawUrl)) return;
    const absUrl = this._resolveHttpUrl(rawUrl);
    if (!absUrl) return;
    this.probedRemoteBackdrops.add(el);
    const cacheKey = 'bd3|' + absUrl + '|' + (region ? `${region.px ? 'p:' : ''}${region.rx},${region.ry},${region.rw},${region.rh}` : '');
    const gen = this._gen;
    const applyRes = (res) => {
      if (gen !== this._gen || !this.transformer || !el.isConnected) return;
      if (el.getAttribute('data-dl-dim') === '1' || el.getAttribute('data-dl-inv') === '1') return;
      const opaqueOk = res && (res.opaqueRatio === undefined || res.opaqueRatio >= 0.28);
      const shouldApply = (res && opaqueOk && typeof res.meanLum === 'number' && res.meanLum >= 0.32) || (res == null && fallbackOnNull);
      if (shouldApply) {
        if (typeof this._rememberLightMedia === 'function' && el.getBoundingClientRect) {
          try { this._rememberLightMedia(el, el.getBoundingClientRect()); } catch {}
        }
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
};
