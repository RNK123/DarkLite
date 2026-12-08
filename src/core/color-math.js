// Perceptual OKLab / OKLCH color transformer with exact sRGB gamut clipping,
// WCAG 2.1 contrast floor enforcement, and fast LRU caching.

import { ROLE, computeThemeHash } from './constants.js';
import {
  clamp,
  srgb255ToLinear,
  linearToSrgb255,
  parseColor,
  rgb255ToHsl,
} from './color-parse.js';

export { linearToSrgb255 };

const HEX_BYTE = new Array(256);
for (let i = 0; i < 256; i++) {
  HEX_BYTE[i] = i < 16 ? '0' + i.toString(16) : i.toString(16);
}

const YELLOW_ROT_COS = Math.cos((-9 * Math.PI) / 180);
const YELLOW_ROT_SIN = Math.sin((-9 * Math.PI) / 180);
const RAD_TO_DEG = 180 / Math.PI;
const MAX_CACHE = 4096;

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

function oklabToLinearGamutInto(L, a, b) {
  if (L <= 0.0005) { _glr = 0; _glg = 0; _glb = 0; return; }
  if (L >= 0.9995) { _glr = 1; _glg = 1; _glb = 1; return; }

  let l_ = L + 0.3963377774 * a + 0.2158037573 * b;
  let m_ = L - 0.1055613458 * a - 0.0638541728 * b;
  let s_ = L - 0.0894841775 * a - 1.2914855480 * b;
  let l = l_ * l_ * l_;
  let m = m_ * m_ * m_;
  let s = s_ * s_ * s_;
  let lr = +4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s;
  let lg = -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s;
  let lb = -0.0041960863 * l - 0.7034186147 * m + 1.7076147010 * s;

  if (lr >= -0.0005 && lr <= 1.0005 && lg >= -0.0005 && lg <= 1.0005 && lb >= -0.0005 && lb <= 1.0005) {
    _glr = lr < 0 ? 0 : lr > 1 ? 1 : lr;
    _glg = lg < 0 ? 0 : lg > 1 ? 1 : lg;
    _glb = lb < 0 ? 0 : lb > 1 ? 1 : lb;
    return;
  }

  const L3 = L * L * L;
  lr = L3;
  lg = L3;
  lb = L3;
  let lo = 0;
  let hi = 1;
  for (let i = 0; i < 10; i++) {
    const mid = (lo + hi) * 0.5;
    const am = a * mid;
    const bm = b * mid;
    l_ = L + 0.3963377774 * am + 0.2158037573 * bm;
    m_ = L - 0.1055613458 * am - 0.0638541728 * bm;
    s_ = L - 0.0894841775 * am - 1.2914855480 * bm;
    l = l_ * l_ * l_;
    m = m_ * m_ * m_;
    s = s_ * s_ * s_;
    const tr = +4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s;
    const tg = -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s;
    const tb = -0.0041960863 * l - 0.7034186147 * m + 1.7076147010 * s;
    if (tr >= -0.0005 && tr <= 1.0005 && tg >= -0.0005 && tg <= 1.0005 && tb >= -0.0005 && tb <= 1.0005) {
      lo = mid;
      lr = tr;
      lg = tg;
      lb = tb;
    } else {
      hi = mid;
    }
  }
  _glr = lr < 0 ? 0 : lr > 1 ? 1 : lr;
  _glg = lg < 0 ? 0 : lg > 1 ? 1 : lg;
  _glb = lb < 0 ? 0 : lb > 1 ? 1 : lb;
}

/**
 * Convert OKLab (L, a, b) to sRGB [0..255] preserving exact L and hue via zero-allocation binary search on chroma.
 */
export function oklabToRgb255Gamut(L, a, b) {
  oklabToLinearGamutInto(L, a, b);
  return [linearToSrgb255(_glr), linearToSrgb255(_glg), linearToSrgb255(_glb)];
}

export function relativeLuminance(r, g, b) {
  return 0.2126 * srgb255ToLinear(r) + 0.7152 * srgb255ToLinear(g) + 0.0722 * srgb255ToLinear(b);
}

export function contrastRatio(rgb1, rgb2) {
  const l1 = relativeLuminance(rgb1[0], rgb1[1], rgb1[2]);
  const l2 = relativeLuminance(rgb2[0], rgb2[1], rgb2[2]);
  return l1 > l2 ? (l1 + 0.05) / (l2 + 0.05) : (l2 + 0.05) / (l1 + 0.05);
}

export function formatCssColor(r, g, b, a = 1) {
  const ri = r <= 0 ? 0 : r >= 255 ? 255 : (r + 0.5) | 0;
  const gi = g <= 0 ? 0 : g >= 255 ? 255 : (g + 0.5) | 0;
  const bi = b <= 0 ? 0 : b >= 255 ? 255 : (b + 0.5) | 0;
  if (a >= 0.996) {
    return '#' + HEX_BYTE[ri] + HEX_BYTE[gi] + HEX_BYTE[bi];
  }
  if (a <= 0.002) return 'transparent';
  const af = Math.round(clamp(a, 0, 1) * 1000) / 1000;
  return `rgba(${ri},${gi},${bi},${af})`;
}

export function formatTriplet(r, g, b, role) {
  if (role === ROLE.RGB_BG || role === ROLE.RGB_TEXT || role === ROLE.RGB_BORDER || role === ROLE.RGB_SHADOW) {
    return `${Math.round(clamp(r, 0, 255))} ${Math.round(clamp(g, 0, 255))} ${Math.round(clamp(b, 0, 255))}`;
  }
  if (role === ROLE.HSL_BG || role === ROLE.HSL_TEXT || role === ROLE.HSL_BORDER || role === ROLE.HSL_SHADOW) {
    const [h, s, l] = rgb255ToHsl(r, g, b);
    return `${Math.round(h * 10) / 10} ${Math.round(s * 10) / 10}% ${Math.round(l * 10) / 10}%`;
  }
  if (role === ROLE.OKLCH_BG || role === ROLE.OKLCH_TEXT || role === ROLE.OKLCH_BORDER || role === ROLE.OKLCH_SHADOW) {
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

    // Zero-math fast path for the default preset (95%+ of page loads — bit-for-bit identical!)
    if (
      (theme.bgColor || '#181a1b') === '#181a1b' &&
      (theme.textColor || '#e8e6e3') === '#e8e6e3' &&
      (theme.brightness ?? 100) === 100 &&
      (theme.contrast ?? 100) === 100 &&
      (theme.sepia ?? 0) === 0 &&
      (theme.grayscale ?? 0) === 0
    ) {
      this.sepia = 0;
      this.grayscale = 0;
      this.hasPostFilter = false;
      this.contrastScale = 1;
      this.isOled = false;
      this.bgL = 0.21604480696852466;
      this.bgA = -0.002395818712113279;
      this.bgB = -0.0027539570580336348;
      this.textL = 0.9256481047760469;
      this.textA = 0.0009298245659971061;
      this.textB = 0.004488831038533703;
      this.bgRgb = [24.00000122960776, 25.999999697861227, 26.99999574275228];
      this.textRgb = [232.00000701966084, 229.9999979396766, 226.9999732486222];
      this.bgCss = '#181a1b';
      this.textCss = '#e8e6e3';
      this.bgLum = 0.010121108917930933;
      this.minTextContrast = 4.85;
      this.minElevatedContrast = 4.6;
      this.hoverLiftRgb = [240, 244, 248];
      this.hairlineLiftRgb = [212, 218, 224];
      this.surfaceCss = '#1e2022';
      this.elevatedCss = '#22262a';
      this.elevatedRgb = [34, 38, 42, 1];
      this.elevatedLum = 0.01893474956396735;
      this.surfaceHoverCss = '#222427';
      this.borderCss = '#2e3439';
      this.elevatedRimCss = 'rgba(255,255,255,0.07)';
      this.linkCss = '#8fbcff';
      this.visitedCss = '#c9a6ff';
      this.invertedBgRgb = [213.83878798696952, 214.82300095068678, 215.31915767179123];
      this.invertedBgCss = '#d6d7d7';
      this.invertedTextRgb = [18.159788174799296, 18.732886939340208, 19.02113551821117];
      this.invertedTextCss = '#121313';
      this.mutedCss = '#a3a29f';
      this.placeholderCss = '#9d9b98';
      this.markBgCss = '#392d00';
      this.selBgCss = '#0f38b3';
      return;
    }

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
    rgb[0] = clamp(r, 0, 255);
    rgb[1] = clamp(g, 0, 255);
    rgb[2] = clamp(b, 0, 255);
    return rgb;
  }

  transformRgba(r, g, b, a, role) {
    if (a <= 0.002) return [0, 0, 0, 0];

    const baseRole =
      role === ROLE.RGB_BG || role === ROLE.HSL_BG || role === ROLE.OKLCH_BG ? ROLE.BG :
      role === ROLE.RGB_TEXT || role === ROLE.HSL_TEXT || role === ROLE.OKLCH_TEXT ? ROLE.TEXT :
      role === ROLE.RGB_BORDER || role === ROLE.HSL_BORDER || role === ROLE.OKLCH_BORDER ? ROLE.BORDER :
      role === ROLE.RGB_SHADOW || role === ROLE.HSL_SHADOW || role === ROLE.OKLCH_SHADOW ? ROLE.SHADOW :
      role;

    const lr = srgb255ToLinear(r);
    const lg = srgb255ToLinear(g);
    const lb = srgb255ToLinear(b);
    const ll = Math.cbrt(0.4122214708 * lr + 0.5363325363 * lg + 0.0514459929 * lb);
    const lm = Math.cbrt(0.2119034982 * lr + 0.6806995451 * lg + 0.1073969566 * lb);
    const ls = Math.cbrt(0.0883024619 * lr + 0.2817188376 * lg + 0.6299787005 * lb);
    const L = 0.2104542553 * ll + 0.7936177850 * lm - 0.0040720468 * ls;
    const oa = 1.9779984951 * ll - 2.4285922050 * lm + 0.4505937099 * ls;
    const ob = 0.0259040371 * ll + 0.7827717662 * lm - 0.8086757660 * ls;
    const C = Math.sqrt(oa * oa + ob * ob);

    let outL = L;
    let outA = oa;
    let outB = ob;
    let outAlpha = a;

    if (baseRole === ROLE.BG || baseRole === ROLE.BG_IMG) {
      if (baseRole === ROLE.BG && C < 0.03) {
        if (L < 0.26 && a <= 0.16) {
          const lift = this.hoverLiftRgb;
          return [lift[0], lift[1], lift[2], clamp(a * 1.15, 0.02, 0.20)];
        }
        // Preserve low-alpha white/light hover & active tints meant for dark surfaces
        // (e.g. dark navbars, dark toolbars, Gmail native dark `.amD::before` `rgba(255,255,255,0.1)`).
        if (L > 0.85 && a <= 0.22) {
          const lift = this.hoverLiftRgb;
          return [lift[0], lift[1], lift[2], clamp(a, 0.02, 0.20)];
        }
      }
      const chromaWeight = clamp((C - 0.055) / 0.11, 0, 1);
      let neutralL = 0;
      if (chromaWeight < 1) {
        const knee = 0.50;
        const midTarget = this.isOled
          ? Math.min(0.31, this.bgL + 0.25)
          : Math.min(0.385, this.bgL + 0.165);
        if (L >= knee) {
          const t = (1 - L) / (1 - knee);
          const eased = Math.pow(t, 0.68);
          if (this.isOled) {
            const oledStart = t > 0.012 ? 0.135 : 0.135 * (t / 0.012);
            const oledMid = Math.min(0.34, oledStart + 0.195);
            neutralL = oledStart + eased * (oledMid - oledStart);
          } else {
            neutralL = this.bgL + eased * (midTarget - this.bgL);
          }
        } else {
          const lowFloor = this.isOled ? 0 : Math.max(0.06, this.bgL * 0.52);
          neutralL = lowFloor + Math.pow(L / knee, 1.18) * (midTarget - lowFloor);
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
        const t = (L - 0.76) / 0.24;
        outL = Math.min(this.textL, 0.78 + t * (this.textL - 0.78));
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
          for (let iter = 0; iter < 7 && (ratioBg < this.minTextContrast || ratioElev < minElev) && outL < 0.97; iter++) {
            outL = Math.min(0.97, outL + 0.04);
            oklabToLinearGamutInto(outL, outA, outB);
            lum = 0.2126 * _glr + 0.7152 * _glg + 0.0722 * _glb;
            ratioBg = lum > this.bgLum ? (lum + 0.05) / (this.bgLum + 0.05) : (this.bgLum + 0.05) / (lum + 0.05);
            ratioElev = lum > elevLum ? (lum + 0.05) / (elevLum + 0.05) : (elevLum + 0.05) / (lum + 0.05);
          }
          return [linearToSrgb255(_glr), linearToSrgb255(_glg), linearToSrgb255(_glb), outAlpha];
        }
        let rgb = this._applyPostFilter(oklabToRgb255Gamut(outL, outA, outB));
        let lum = relativeLuminance(rgb[0], rgb[1], rgb[2]);
        let ratioBg = (Math.max(lum, this.bgLum) + 0.05) / (Math.min(lum, this.bgLum) + 0.05);
        let ratioElev = (Math.max(lum, elevLum) + 0.05) / (Math.min(lum, elevLum) + 0.05);
        for (let iter = 0; iter < 7 && (ratioBg < this.minTextContrast || ratioElev < minElev) && outL < 0.97; iter++) {
          outL = Math.min(0.97, outL + 0.04);
          rgb = this._applyPostFilter(oklabToRgb255Gamut(outL, outA, outB));
          lum = relativeLuminance(rgb[0], rgb[1], rgb[2]);
          ratioBg = (Math.max(lum, this.bgLum) + 0.05) / (Math.min(lum, this.bgLum) + 0.05);
          ratioElev = (Math.max(lum, elevLum) + 0.05) / (Math.min(lum, elevLum) + 0.05);
        }
        return [rgb[0], rgb[1], rgb[2], outAlpha];
      }
      if (a >= 0.25) {
        // Alpha-composited WCAG AA contrast enforcement for translucent text (e.g. rgba(0,0,0,0.40) -> W3C summary)
        const elevLum = this.elevatedLum ?? this.bgLum;
        const elevRgb = this.elevatedRgb || this.bgRgb;
        const targetBg = a >= 0.55 ? this.minTextContrast : 4.55;
        const targetElev = a >= 0.55 ? (this.minElevatedContrast ?? 4.5) : 4.1;
        let rgb = this._applyPostFilter(oklabToRgb255Gamut(outL, outA, outB));
        const compRatio = (fg, alpha, bgc, blum) => {
          const inv = 1 - alpha;
          const clum = relativeLuminance(
            fg[0] * alpha + bgc[0] * inv,
            fg[1] * alpha + bgc[1] * inv,
            fg[2] * alpha + bgc[2] * inv
          );
          return clum > blum ? (clum + 0.05) / (blum + 0.05) : (blum + 0.05) / (clum + 0.05);
        };
        let ratioBg = compRatio(rgb, outAlpha, this.bgRgb, this.bgLum);
        let ratioElev = compRatio(rgb, outAlpha, elevRgb, elevLum);
        for (let iter = 0; iter < 12 && (ratioBg < targetBg || ratioElev < targetElev); iter++) {
          if (outL < 0.97) {
            outL = Math.min(0.97, outL + 0.045);
            rgb = this._applyPostFilter(oklabToRgb255Gamut(outL, outA, outB));
          } else if (outAlpha < 0.88) {
            outAlpha = Math.min(0.88, +(outAlpha + 0.06).toFixed(3));
          } else {
            break;
          }
          ratioBg = compRatio(rgb, outAlpha, this.bgRgb, this.bgLum);
          ratioElev = compRatio(rgb, outAlpha, elevRgb, elevLum);
        }
        return [rgb[0], rgb[1], rgb[2], outAlpha];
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
        outL = clamp(L > 0.72 ? 0.56 - (L - 0.72) * 0.35 : Math.max(0.46, L * 1.05), 0.42, 0.66);
        outA = oa * 0.88;
        outB = ob * 0.88;
      } else if (L >= 0.72) {
        const t = Math.pow((1 - L) / 0.28, this.isOled ? 0.58 : 0.72);
        const lo = this.bgL;
        const hi = Math.max(0.39, this.bgL + 0.19);
        outL = lo + t * (hi - lo);
        outA = oa * 0.7 + this.bgA * 0.85;
        outB = ob * 0.7 + this.bgB * 0.85;
      } else {
        const t = L / 0.72;
        const lo = Math.max(0.39, this.bgL + 0.19);
        const hi = Math.max(0.48, this.bgL + 0.265);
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

    const rgb = this._applyPostFilter(oklabToRgb255Gamut(outL, outA, outB));
    return [rgb[0], rgb[1], rgb[2], outAlpha];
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
    const rMap = role === ROLE.BG ? this._cBg
      : role === ROLE.TEXT ? this._cText
      : role === ROLE.BORDER ? this._cBorder
      : role === ROLE.SHADOW ? this._cShadow
      : this._getRoleCache(role);
    const hit = rMap.get(rawColor);
    if (hit !== undefined) return hit;

    const parsed = parseColor(rawColor);
    if (!parsed) return null;
    const rgba = this.transformRgba(parsed[0], parsed[1], parsed[2], parsed[3], role);
    const out =
      role >= ROLE.RGB_BG
        ? formatTriplet(rgba[0], rgba[1], rgba[2], role)
        : formatCssColor(rgba[0], rgba[1], rgba[2], rgba[3]);

    if (this._cacheSize >= MAX_CACHE) {
      let drop = MAX_CACHE >> 2;
      for (const k of rMap.keys()) {
        rMap.delete(k);
        this._cacheSize--;
        if (--drop <= 0) break;
      }
      if (drop > 0) {
        const pools = [this._cBg, this._cText, this._cBorder, this._cShadow];
        for (let p = 0; p < pools.length && drop > 0; p++) {
          const pm = pools[p];
          for (const k of pm.keys()) {
            pm.delete(k);
            this._cacheSize--;
            if (--drop <= 0) break;
          }
        }
      }
    }
    rMap.set(rawColor, out);
    this._cacheSize++;
    return out;
  }
}
