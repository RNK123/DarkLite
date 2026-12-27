// Perceptual OKLab / OKLCH color transformer with exact sRGB gamut clipping,
// WCAG 2.1 contrast floor enforcement, and fast LRU caching.

import { ROLE, computeThemeHash } from './constants.js';
import {
  clamp,
  srgb255ToLinear,
  linearToSrgb255,
  parseColor,
  rgb255ToHsl,
  relativeLuminance,
  contrastRatio,
  formatCssColor,
} from './color-parse.js';

export { relativeLuminance, contrastRatio, formatCssColor };

function compRatio(fg, alpha, bgc, blum) {
  const inv = 1 - alpha;
  const clum = relativeLuminance(
    fg[0] * alpha + bgc[0] * inv,
    fg[1] * alpha + bgc[1] * inv,
    fg[2] * alpha + bgc[2] * inv
  );
  return clum > blum ? (clum + 0.05) / (blum + 0.05) : (blum + 0.05) / (clum + 0.05);
}

const YELLOW_ROT_COS = Math.cos((-9 * Math.PI) / 180);
const YELLOW_ROT_SIN = Math.sin((-9 * Math.PI) / 180);
const RAD_TO_DEG = 180 / Math.PI;
const MAX_CACHE = 4096;
// Shared sRGB->OKLab memo: the same RGB maps to the same [L, a, b, C] for every role
// (BG/TEXT/BORDER/SHADOW), so compute it once per unique integer RGB triple.
const _oklabCache = new Map();
const OKLAB_CACHE_MAX = 1024;

export function rgb255ToOklab(r, g, b) {
  const lr = srgb255ToLinear(r);
  const lg = srgb255ToLinear(g);
  const lb = srgb255ToLinear(b);
  const l = Math.cbrt(0.4122214708 * lr + 0.5363325363 * lg + 0.0514459929 * lb);
  const m = Math.cbrt(0.2119034982 * lr + 0.6806995451 * lg + 0.1073969566 * lb);
  const s = Math.cbrt(0.0883024619 * lr + 0.2817188376 * lg + 0.6299787005 * lb);
  return [
    0.2104542553 * l + 0.7936177850 * m - 0.0040720468 * s,
    1.9779984951 * l - 2.4285922050 * m + 0.4505937099 * s,
    0.0259040371 * l + 0.7827717662 * m - 0.8086757660 * s,
  ];
}

// Reusable scratch buffer for linear sRGB gamut output (avoids per-iteration array allocs).
let _glr = 0, _glg = 0, _glb = 0;

function evalOkLabChroma(L, a, b, s) {
  const am = a * s, bm = b * s;
  const l_ = L + 0.3963377774 * am + 0.2158037573 * bm;
  const m_ = L - 0.1055613458 * am - 0.0638541728 * bm;
  const s_ = L - 0.0894841775 * am - 1.2914855480 * bm;
  const l = l_ * l_ * l_, m = m_ * m_ * m_, k = s_ * s_ * s_;
  const tr = +4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * k;
  const tg = -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * k;
  const tb = -0.0041960863 * l - 0.7034186147 * m + 1.7076147010 * k;
  if (tr >= -0.0005 && tr <= 1.0005 && tg >= -0.0005 && tg <= 1.0005 && tb >= -0.0005 && tb <= 1.0005) {
    _glr = tr; _glg = tg; _glb = tb;
    return true;
  }
  return false;
}

function oklabToLinearGamutInto(L, a, b) {
  if (L <= 0.0005) { _glr = 0; _glg = 0; _glb = 0; return; }
  if (L >= 0.9995) { _glr = 1; _glg = 1; _glb = 1; return; }

  if (!evalOkLabChroma(L, a, b, 1)) {
    const L3 = L * L * L;
    _glr = L3; _glg = L3; _glb = L3;
    let lo = 0, hi = 1;
    for (let i = 0; i < 10; i++) {
      const mid = (lo + hi) * 0.5;
      if (evalOkLabChroma(L, a, b, mid)) lo = mid; else hi = mid;
    }
  }
  _glr = _glr < 0 ? 0 : _glr > 1 ? 1 : _glr;
  _glg = _glg < 0 ? 0 : _glg > 1 ? 1 : _glg;
  _glb = _glb < 0 ? 0 : _glb > 1 ? 1 : _glb;
}

function lumRatio(x, y) {
  return x > y ? (x + 0.05) / (y + 0.05) : (y + 0.05) / (x + 0.05);
}

/**
 * Convert OKLab (L, a, b) to sRGB [0..255] preserving exact L and hue via zero-allocation binary search on chroma.
 */
export function oklabToRgb255Gamut(L, a, b) {
  oklabToLinearGamutInto(L, a, b);
  return [linearToSrgb255(_glr), linearToSrgb255(_glg), linearToSrgb255(_glb)];
}

function oklabToRgba255Gamut(L, a, b, alpha) {
  oklabToLinearGamutInto(L, a, b);
  return [linearToSrgb255(_glr), linearToSrgb255(_glg), linearToSrgb255(_glb), alpha];
}

const ROLE_RGB = ROLE.RGB_BG | ROLE.RGB_TEXT | ROLE.RGB_BORDER | ROLE.RGB_SHADOW;
const ROLE_HSL = ROLE.HSL_BG | ROLE.HSL_TEXT | ROLE.HSL_BORDER | ROLE.HSL_SHADOW;
const ROLE_OKLCH = ROLE.OKLCH_BG | ROLE.OKLCH_TEXT | ROLE.OKLCH_BORDER | ROLE.OKLCH_SHADOW;

export function formatTriplet(r, g, b, role) {
  if (role & ROLE_RGB) {
    return `${Math.round(clamp(r, 0, 255))} ${Math.round(clamp(g, 0, 255))} ${Math.round(clamp(b, 0, 255))}`;
  }
  if (role & ROLE_HSL) {
    const [h, s, l] = rgb255ToHsl(r, g, b);
    return `${Math.round(h * 10) / 10} ${Math.round(s * 10) / 10}% ${Math.round(l * 10) / 10}%`;
  }
  if (role & ROLE_OKLCH) {
    const [L, a, ob] = rgb255ToOklab(r, g, b);
    const C = Math.sqrt(a * a + ob * ob);
    let h = Math.atan2(ob, a) * RAD_TO_DEG;
    if (h < 0) h += 360;
    return `${Math.round(L * 1000) / 1000} ${Math.round(C * 1000) / 1000} ${Math.round(h * 10) / 10}`;
  }
  return formatCssColor(r, g, b, 1);
}

export class ThemeTransformer {
  constructor(theme) {
    this.theme = theme;
    this.hash = computeThemeHash(theme);

    // Lookup caches: per-role single-color Maps (zero key-concat) + 2-level value/declaration/SVG caches
    this._cBg = new Map();
    this._cText = new Map();
    this._cBorder = new Map();
    this._cShadow = new Map();
    this._cOther = new Map();
    this._cacheSize = 0;
    const self = this;
    this.cache = { get size() { return self._cacheSize; } };
    this.valCache = new Map();
    this.declCache = new Map();
    this.svgUriCache = new Map();
    this._rawBodyCache = new Map();

    const parsedBg = parseColor(theme.bgColor || '#181a1b') || [24, 26, 27, 1];
    const parsedText = parseColor(theme.textColor || '#e8e6e3') || [232, 230, 227, 1];

    const brightScale = clamp((theme.brightness ?? 100) / 100, 0.5, 1.4);
    const contrastScale = clamp((theme.contrast ?? 100) / 100, 0.75, 1.4);
    this.sepia = clamp((theme.sepia ?? 0) / 100, 0, 1);
    this.grayscale = clamp((theme.grayscale ?? 0) / 100, 0, 1);
    this.hasPostFilter = this.sepia > 0.001 || this.grayscale > 0.001;
    this.contrastScale = contrastScale;

    const [rawBgL, rawBgA, rawBgB] = rgb255ToOklab(parsedBg[0], parsedBg[1], parsedBg[2]);
    const [rawTextL, rawTextA, rawTextB] = rgb255ToOklab(parsedText[0], parsedText[1], parsedText[2]);

    const brightDelta = (brightScale - 1) * 0.14;
    const contrastDelta = (contrastScale - 1) * 0.10;

    this.isOled = rawBgL < 0.04;
    this.bgL = this.isOled
      ? clamp(Math.max(0, brightDelta * 0.4), 0, 0.12)
      : clamp(rawBgL + brightDelta - contrastDelta * 0.45, 0.08, 0.36);
    this.bgA = rawBgA;
    this.bgB = rawBgB;

    this.textL = clamp(rawTextL + brightDelta * 0.6 + contrastDelta * 0.45, 0.74, 0.99);
    this.textA = rawTextA;
    this.textB = rawTextB;

    this.bgRgb = this._applyPostFilter(oklabToRgb255Gamut(this.bgL, this.bgA, this.bgB));
    this.textRgb = this._applyPostFilter(oklabToRgb255Gamut(this.textL, this.textA, this.textB));
    this.bgCss = formatCssColor(this.bgRgb[0], this.bgRgb[1], this.bgRgb[2], 1);
    this.textCss = formatCssColor(this.textRgb[0], this.textRgb[1], this.textRgb[2], 1);
    this.bgLum = relativeLuminance(this.bgRgb[0], this.bgRgb[1], this.bgRgb[2]);

    this.minTextContrast = clamp(4.85 * (0.85 + 0.15 * contrastScale), 4.5, 7.2);
    this.minElevatedContrast = Math.max(4.5, this.minTextContrast - 0.25);

    this.hoverLiftRgb = this._applyPostFilter([240, 244, 248]);
    this.hairlineLiftRgb = this._applyPostFilter([212, 218, 224]);

    this.surfaceCss = this.transformCss('#f3f4f6', ROLE.BG);
    this.elevatedCss = this.transformCss(this.isOled ? '#dfe4ea' : '#dde2e8', ROLE.BG);
    this.elevatedRgb = parseColor(this.elevatedCss) || this.bgRgb;
    this.elevatedLum = relativeLuminance(this.elevatedRgb[0], this.elevatedRgb[1], this.elevatedRgb[2]);
    this.surfaceHoverCss = this.transformCss('#e5e7eb', ROLE.BG);
    this.borderCss = this.transformCss('#d0d7de', ROLE.BORDER);
    const rimRgb = this._applyPostFilter([255, 255, 255]);
    this.elevatedRimCss = formatCssColor(rimRgb[0], rimRgb[1], rimRgb[2], this.isOled ? 0.10 : 0.07);
    this.linkCss = this.transformCss('#1a66d2', ROLE.TEXT);
    this.visitedCss = this.transformCss('#6b3fa0', ROLE.TEXT);

    const invBgL = clamp(0.878 + brightDelta * 0.35 + contrastDelta * 0.55, 0.80, 0.905);
    this.invertedBgRgb = this._applyPostFilter(oklabToRgb255Gamut(invBgL, this.bgA * 0.35, this.bgB * 0.35));
    this.invertedBgCss = formatCssColor(this.invertedBgRgb[0], this.invertedBgRgb[1], this.invertedBgRgb[2], 1);

    const invTextL = this.isOled ? 0.145 : clamp(0.185 - contrastDelta * 0.25, 0.13, 0.21);
    this.invertedTextRgb = this._applyPostFilter(oklabToRgb255Gamut(invTextL, this.bgA * 0.3, this.bgB * 0.3));
    this.invertedTextCss = formatCssColor(this.invertedTextRgb[0], this.invertedTextRgb[1], this.invertedTextRgb[2], 1);
  }

  _applyPostFilter(rgb) {
    if (!this.hasPostFilter) return rgb;
    let r = rgb[0], g = rgb[1], b = rgb[2];
    if (this.sepia > 0.001) {
      const s = this.sepia;
      const sr = Math.min(255, r * 0.393 + g * 0.769 + b * 0.189);
      const sg = Math.min(255, r * 0.349 + g * 0.686 + b * 0.168);
      const sb = Math.min(255, r * 0.272 + g * 0.534 + b * 0.131);
      r += (sr - r) * s;
      g += (sg - g) * s;
      b += (sb - b) * s;
    }
    if (this.grayscale > 0.001) {
      const gr = this.grayscale;
      const lum = r * 0.2126 + g * 0.7152 + b * 0.0722;
      r += (lum - r) * gr;
      g += (lum - g) * gr;
      b += (lum - b) * gr;
    }
    return [clamp(r, 0, 255), clamp(g, 0, 255), clamp(b, 0, 255)];
  }

  transformRgba(r, g, b, a, role) {
    if (a <= 0.002) return [0, 0, 0, 0];

    const baseRole =
      role === ROLE.RGB_BG || role === ROLE.HSL_BG || role === ROLE.OKLCH_BG ? ROLE.BG :
      role === ROLE.RGB_TEXT || role === ROLE.HSL_TEXT || role === ROLE.OKLCH_TEXT ? ROLE.TEXT :
      role === ROLE.RGB_BORDER || role === ROLE.HSL_BORDER || role === ROLE.OKLCH_BORDER ? ROLE.BORDER :
      role === ROLE.RGB_SHADOW || role === ROLE.HSL_SHADOW || role === ROLE.OKLCH_SHADOW ? ROLE.SHADOW :
      role;

    const isIntRgb =
      Number.isInteger(r) && Number.isInteger(g) && Number.isInteger(b) &&
      r >= 0 && r <= 255 && g >= 0 && g <= 255 && b >= 0 && b <= 255;
    const oklabKey = isIntRgb ? ((r << 16) | (g << 8) | b) : 0;
    const oklabHit = isIntRgb ? _oklabCache.get(oklabKey) : undefined;
    let L, oa, ob, C;
    if (oklabHit !== undefined) {
      L = oklabHit[0]; oa = oklabHit[1]; ob = oklabHit[2]; C = oklabHit[3];
    } else {
      const lr = srgb255ToLinear(r);
      const lg = srgb255ToLinear(g);
      const lb = srgb255ToLinear(b);
      const ll = Math.cbrt(0.4122214708 * lr + 0.5363325363 * lg + 0.0514459929 * lb);
      const lm = Math.cbrt(0.2119034982 * lr + 0.6806995451 * lg + 0.1073969566 * lb);
      const ls = Math.cbrt(0.0883024619 * lr + 0.2817188376 * lg + 0.6299787005 * lb);
      L = 0.2104542553 * ll + 0.7936177850 * lm - 0.0040720468 * ls;
      oa = 1.9779984951 * ll - 2.4285922050 * lm + 0.4505937099 * ls;
      ob = 0.0259040371 * ll + 0.7827717662 * lm - 0.8086757660 * ls;
      C = Math.sqrt(oa * oa + ob * ob);
      if (isIntRgb) {
        if (_oklabCache.size >= OKLAB_CACHE_MAX) _oklabCache.clear();
        _oklabCache.set(oklabKey, [L, oa, ob, C]);
      }
    }

    let outL = L;
    let outA = oa;
    let outB = ob;
    let outAlpha = a;

    if (baseRole === ROLE.BG || baseRole === ROLE.BG_IMG) {
      if (baseRole === ROLE.BG) {
        if (C < 0.03 && L < 0.26 && a <= 0.16) {
          const lift = this.hoverLiftRgb;
          return [lift[0], lift[1], lift[2], clamp(a * 1.15, 0.02, 0.20)];
        }
        // Preserve low-alpha white/light-grey hover, active & secondary-pill tints
        // (e.g. Gmail `.amD::before` `rgba(255,255,255,0.1)` or cool grey `rgba(183,191,217,0.1)`).
        if (((C < 0.03 && L > 0.85) || (C < 0.045 && L > 0.78 && a <= 0.18)) && a <= 0.22) {
          const lift = this.hoverLiftRgb;
          return [lift[0], lift[1], lift[2], clamp(a, 0.02, 0.20)];
        }
        // Preserve low-alpha chromatic accent tints (e.g. active tabs/pills like `rgba(125,211,252,0.14)`,
        // `bg-blue-500/15`, or chart legend swatches at `0.25`–`0.35` alpha): darkening the RGB at low
        // alpha turns the highlight invisible or darker than its container. Keep/lift lightness so the
        // tint stays cleanly visible over dark surfaces while keeping white text readable.
        if (C >= 0.03 && a <= 0.355) {
          const maxTintL = a > 0.245 ? 0.78 : 0.86;
          const tintL = clamp(L < 0.45 ? 0.66 : Math.max(L, 0.62), 0.62, maxTintL);
          const tintCScale = C > 0.18 ? (0.18 / C) : 0.96;
          return this._applyPostFilter(oklabToRgba255Gamut(tintL, oa * tintCScale, ob * tintCScale, clamp(a, 0.02, 0.355)));
        }
      }
      const chromaWeight = clamp((C - 0.055) / 0.11, 0, 1);
      let neutralL = 0;
      if (chromaWeight < 1) {
        const knee = 0.50;
        const midTarget = this.isOled
          ? Math.min(0.31, this.bgL + 0.25)
          : Math.min(0.40, this.bgL + 0.185);
        if (L >= knee) {
          const t = (1 - L) / (1 - knee);
          const eased = Math.pow(t, 0.62);
          if (this.isOled) {
            const oledStart = t > 0.012 ? 0.135 : 0.135 * (t / 0.012);
            const oledMid = Math.min(0.34, oledStart + 0.195);
            neutralL = oledStart + eased * (oledMid - oledStart);
          } else {
            neutralL = this.bgL + eased * (midTarget - this.bgL);
          }
        } else {
          const lowFloor = this.isOled ? 0 : Math.max(0.035, this.bgL * 0.20);
          const u = L / knee;
          neutralL = lowFloor + (1 - Math.pow(1 - u, 1.22)) * (midTarget - lowFloor);
        }
      }

      let chromaL = 0;
      let rotA = oa;
      let rotB = ob;
      if (chromaWeight > 0) {
        if (L > 0.62) {
          const t = clamp((L - 0.62) / 0.38, 0, 1);
          chromaL = 0.45 - t * 0.14;
          if (C > 0.065) {
            let hue = Math.atan2(ob, oa) * RAD_TO_DEG;
            if (hue < 0) hue += 360;
            if (hue >= 86 && hue <= 122) {
              rotA = oa * YELLOW_ROT_COS - ob * YELLOW_ROT_SIN;
              rotB = oa * YELLOW_ROT_SIN + ob * YELLOW_ROT_COS;
            }
          }
        } else if (L >= 0.34) {
          chromaL = clamp(L * 0.84, 0.30, 0.47);
        } else {
          chromaL = Math.max(this.isOled ? 0.13 : this.bgL * 0.80, L * 0.96);
        }
      }

      outL = chromaWeight === 0 ? neutralL : (chromaWeight === 1 ? chromaL : neutralL * (1 - chromaWeight) + chromaL * chromaWeight);

      const isPastelCallout = L > 0.84 && C >= 0.014 && C <= 0.12;
      if (isPastelCallout) {
        outL += clamp((C - 0.014) * 0.44, 0, 0.048);
      }

      const tintBlend = clamp(1 - C / 0.024, 0, 1);
      const pastelScale = C > 0.052 ? (0.052 / C) : 0.94;
      const chromaScale = chromaWeight > 0.25 ? 0.91 : (isPastelCallout ? pastelScale : (L > 0.75 ? 0.82 : 0.88));
      outA = rotA * chromaScale + this.bgA * tintBlend * (1 - chromaScale * 0.25);
      outB = rotB * chromaScale + this.bgB * tintBlend * (1 - chromaScale * 0.25);

      if (this.isOled && L > 0.992 && C < 0.004) {
        outL = 0;
        outA = 0;
        outB = 0;
      }

      // Cap high-luminance chromatic backgrounds (e.g. vivid orange/yellow/lime headers like HN #ff6600)
      // at linear lum <= 0.088 so muted/light text rendered over them preserves >= 4.5:1 WCAG AA contrast.
      if (chromaWeight > 0.25 && L > 0.34 && outL > 0.34) {
        oklabToLinearGamutInto(outL, outA, outB);
        let bgLinLum = 0.2126 * _glr + 0.7152 * _glg + 0.0722 * _glb;
        for (let iter = 0; iter < 5 && bgLinLum > 0.088 && outL > 0.30; iter++) {
          outL = Math.max(0.30, outL - 0.025);
          oklabToLinearGamutInto(outL, outA, outB);
          bgLinLum = 0.2126 * _glr + 0.7152 * _glg + 0.0722 * _glb;
        }
      }
    } else if (baseRole === ROLE.TEXT) {
      const isChromatic = C > 0.038;
      if (L <= 0.62) {
        const t = L / 0.62;
        const floorL = Math.max(0.67, this.textL - 0.24);
        outL = this.textL - Math.pow(t, 1.25) * (this.textL - floorL);
      } else if (L < 0.76) {
        const t = (L - 0.62) / 0.14;
        const floorL = Math.max(0.67, this.textL - 0.24);
        outL = floorL + t * 0.10;
      } else {
        const floorL = Math.max(0.67, this.textL - 0.24);
        outL = Math.min(this.textL, Math.max(floorL + 0.10, L));
      }

      if (isChromatic) {
        let hue = Math.atan2(ob, oa) * RAD_TO_DEG;
        if (hue < 0) hue += 360;
        const satRamp = clamp((C - 0.038) / 0.04, 0, 1);
        const blueVioletBoost = (hue >= 210 && hue <= 320) ? 0.048 * satRamp : 0;
        const minChromaL = clamp(0.74 + blueVioletBoost + (this.contrastScale - 1) * 0.08, 0.72, 0.88);
        if (outL < minChromaL) outL = minChromaL;

        const maxC = 0.162;
        const cScale = C > maxC ? (maxC / C) : 0.96;
        outA = oa * cScale;
        outB = ob * cScale;
      } else {
        const tintBlend = clamp(1 - C / 0.025, 0, 1);
        outA = oa * 0.8 + this.textA * tintBlend;
        outB = ob * 0.8 + this.textB * tintBlend;
      }

      if (a >= 0.995) {
        const elevLum = this.elevatedLum ?? this.bgLum;
        const minElev = this.minElevatedContrast ?? 4.5;
        if (!this.hasPostFilter) {
          // Pure linear-sRGB contrast loop: skips up to 48 Math.pow() gamma round-trips per color!
          oklabToLinearGamutInto(outL, outA, outB);
          let lum = 0.2126 * _glr + 0.7152 * _glg + 0.0722 * _glb;
          let ratioBg = lum > this.bgLum ? (lum + 0.05) / (this.bgLum + 0.05) : (this.bgLum + 0.05) / (lum + 0.05);
          let ratioElev = lum > elevLum ? (lum + 0.05) / (elevLum + 0.05) : (elevLum + 0.05) / (lum + 0.05);
          for (let iter = 0; iter < 12 && (ratioBg < this.minTextContrast || ratioElev < minElev) && outL < 0.98; iter++) {
            outL = Math.min(0.98, outL + 0.04);
            oklabToLinearGamutInto(outL, outA, outB);
            lum = 0.2126 * _glr + 0.7152 * _glg + 0.0722 * _glb;
            ratioBg = lum > this.bgLum ? (lum + 0.05) / (this.bgLum + 0.05) : (this.bgLum + 0.05) / (lum + 0.05);
            ratioElev = lum > elevLum ? (lum + 0.05) / (elevLum + 0.05) : (elevLum + 0.05) / (lum + 0.05);
          }
          return [linearToSrgb255(_glr), linearToSrgb255(_glg), linearToSrgb255(_glb), outAlpha];
        }
        let rgba = this._applyPostFilter(oklabToRgba255Gamut(outL, outA, outB, outAlpha));
        let lum = relativeLuminance(rgba[0], rgba[1], rgba[2]);
        let ratioBg = lumRatio(lum, this.bgLum);
        let ratioElev = lumRatio(lum, elevLum);
        for (let iter = 0; iter < 12 && (ratioBg < this.minTextContrast || ratioElev < minElev) && outL < 0.98; iter++) {
          outL = Math.min(0.98, outL + 0.04);
          rgba = this._applyPostFilter(oklabToRgba255Gamut(outL, outA, outB, outAlpha));
          lum = relativeLuminance(rgba[0], rgba[1], rgba[2]);
          ratioBg = lumRatio(lum, this.bgLum);
          ratioElev = lumRatio(lum, elevLum);
        }
        return rgba;
      }
      if (a >= 0.25) {
        // Alpha-composited WCAG AA contrast enforcement for translucent text (e.g. rgba(0,0,0,0.40) -> W3C summary)
        const elevLum = this.elevatedLum ?? this.bgLum;
        const elevRgb = this.elevatedRgb || this.bgRgb;
        const targetBg = a >= 0.55 ? this.minTextContrast : 4.55;
        const targetElev = a >= 0.55 ? (this.minElevatedContrast ?? 4.5) : 4.1;
        let rgba = this._applyPostFilter(oklabToRgba255Gamut(outL, outA, outB, outAlpha));
        let ratioBg = compRatio(rgba, outAlpha, this.bgRgb, this.bgLum);
        let ratioElev = compRatio(rgba, outAlpha, elevRgb, elevLum);
        for (let iter = 0; iter < 12 && (ratioBg < targetBg || ratioElev < targetElev); iter++) {
          if (outL < 0.97) {
            outL = Math.min(0.97, outL + 0.045);
            rgba = this._applyPostFilter(oklabToRgba255Gamut(outL, outA, outB, outAlpha));
          } else if (outAlpha < 0.88) {
            outAlpha = Math.min(0.88, Math.round((outAlpha + 0.06) * 1000) / 1000);
          } else {
            break;
          }
          ratioBg = compRatio(rgba, outAlpha, this.bgRgb, this.bgLum);
          ratioElev = compRatio(rgba, outAlpha, elevRgb, elevLum);
        }
        rgba[3] = outAlpha;
        return rgba;
      }
    } else if (baseRole === ROLE.BORDER) {
      if (C < 0.03) {
        if (L < 0.28 && a < 0.52) {
          const lift = this.hairlineLiftRgb;
          return [lift[0], lift[1], lift[2], a <= 0.015 ? a : clamp(a * 1.25, a, 0.42)];
        }
        if (L > 0.85 && a <= 0.24) {
          const lift = this.hairlineLiftRgb;
          return [lift[0], lift[1], lift[2], a <= 0.015 ? a : clamp(a, 0.02, 0.24)];
        }
      }
      if (C > 0.055) {
        const minBorderL = a <= 0.52 ? 0.64 : 0.46;
        const maxBorderL = a <= 0.52 ? 0.76 : 0.66;
        outL = clamp(L > 0.72 ? Math.max(minBorderL, 0.56 - (L - 0.72) * 0.35) : Math.max(minBorderL, L * 1.05), 0.42, maxBorderL);
        outA = oa * 0.88;
        outB = ob * 0.88;
      } else if (L >= 0.72) {
        const t = Math.pow((1 - L) / 0.28, this.isOled ? 0.58 : 0.72);
        const lo = this.bgL;
        const hi = Math.max(0.355, this.bgL + 0.15);
        outL = lo + t * (hi - lo);
        outA = oa * 0.7 + this.bgA * 0.85;
        outB = ob * 0.7 + this.bgB * 0.85;
      } else {
        const t = L / 0.72;
        const lo = Math.max(0.355, this.bgL + 0.15);
        const hi = Math.max(0.425, this.bgL + 0.205);
        outL = hi - t * (hi - lo);
        outA = oa * 0.7 + this.bgA * 0.7;
        outB = ob * 0.7 + this.bgB * 0.7;
      }
    } else if (baseRole === ROLE.SHADOW) {
      if (C < 0.05) {
        if (L <= 0.32) {
          return [0, 0, 0, clamp(a * 1.75, Math.min(0.45, a * 2.2), 0.86)];
        }
        if (L < 0.72) {
          const depth = clamp(1.25 - (L - 0.32) * 1.1, 0.55, 1.25);
          return [0, 0, 0, clamp(a * depth, Math.min(0.22, a), 0.72)];
        }
        if (L >= 0.96 && C < 0.015) {
          return [this.bgRgb[0], this.bgRgb[1], this.bgRgb[2], clamp(a * 0.82, 0.08, 0.82)];
        }
        // Light neutral highlight shadow (L >= 0.72, C < 0.05): inline ROLE.BORDER formula without recursive OKLab!
        const t = Math.pow((1 - L) / 0.28, 0.70);
        const lo = Math.max(0.24, this.bgL + 0.085);
        const hi = Math.max(0.41, this.bgL + 0.22);
        outL = lo + t * (hi - lo);
        outA = oa * 0.7 + this.bgA * 0.85;
        outB = ob * 0.7 + this.bgB * 0.85;
        outAlpha = Math.min(a, 0.65);
      } else {
        outL = clamp(L * 0.85, 0.35, 0.60);
        outA = oa * 0.9;
        outB = ob * 0.9;
      }
    }

    return this._applyPostFilter(oklabToRgba255Gamut(outL, outA, outB, outAlpha));
  }

  _getRoleCache(role) {
    if (role === ROLE.BG) return this._cBg;
    if (role === ROLE.TEXT) return this._cText;
    if (role === ROLE.BORDER) return this._cBorder;
    if (role === ROLE.SHADOW) return this._cShadow;
    let m = this._cOther.get(role);
    if (!m) {
      m = new Map();
      this._cOther.set(role, m);
    }
    return m;
  }

  /**
   * Transform a standalone CSS color string with LRU cache.
   * Returns transformed string, or null if input is not a parseable static color.
   */
  transformCss(rawColor, role) {
    const rMap = this._getRoleCache(role);
    const hit = rMap.get(rawColor);
    if (hit !== undefined) {
      // Refresh LRU recency for hot BG/TEXT hits only when the cache is near full, so
      // repeated lookups keep them at the back of the Map and out of the eviction front.
      if (this._cacheSize >= MAX_CACHE && (role === ROLE.BG || role === ROLE.TEXT)) {
        rMap.delete(rawColor);
        rMap.set(rawColor, hit);
      }
      return hit;
    }

    const parsed = parseColor(rawColor);
    if (!parsed) return null;
    const rgba = this.transformRgba(parsed[0], parsed[1], parsed[2], parsed[3], role);
    const out =
      role >= ROLE.RGB_BG
        ? formatTriplet(rgba[0], rgba[1], rgba[2], role)
        : formatCssColor(rgba[0], rgba[1], rgba[2], rgba[3]);

    if (this._cacheSize >= MAX_CACHE) {
      const isOtherRole = role > ROLE.SHADOW;
      let drop = MAX_CACHE >> 2;
      // Drain rare/other roles first so inserting a rare role never wipes hot BG/TEXT entries.
      if (this._cOther.size > 0) {
        for (const [rk, pm] of this._cOther) {
          for (const k of pm.keys()) {
            pm.delete(k);
            this._cacheSize--;
            if (--drop <= 0) break;
          }
          if (pm.size === 0) this._cOther.delete(rk);
          if (drop <= 0) break;
        }
      }
      if (drop > 0 && !isOtherRole) {
        const pools = this._evictPools || (this._evictPools = [this._cShadow, this._cBorder, this._cText, this._cBg]);
        for (let p = 0; p < pools.length && drop > 0; p++) {
          const pm = pools[p];
          for (const k of pm.keys()) {
            pm.delete(k);
            this._cacheSize--;
            if (--drop <= 0) break;
          }
        }
      }
      if (isOtherRole && this._cacheSize >= MAX_CACHE) return out;
    }
    rMap.set(rawColor, out);
    this._cacheSize++;
    return out;
  }
}
