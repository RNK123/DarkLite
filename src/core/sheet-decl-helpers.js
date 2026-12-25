// Dark-color classifier helpers extracted from sheet-decl.js.

import { parseColor, splitWhitespaceTopLevel, findMatchingParen } from './color-parse.js';
import { relativeLuminance } from './color-math.js';

export function getSelectorSubject(s) {
  let start = 0, depth = 0;
  for (let j = 0; j < s.length; j++) {
    const ch = s.charCodeAt(j);
    if (ch === 40) depth++; else if (ch === 41 && depth > 0) depth--;
    else if (depth === 0 && (ch <= 32 || ch === 62 || ch === 43 || ch === 126)) start = j + 1;
  }
  return start > 0 ? s.slice(start) : s;
}

const SINGLE_GRADIENT_RE = /^(?:(?:repeating-)?(?:linear|radial|conic)|-webkit-(?:linear|radial))-gradient\(/i;
export function isSingleGradient(val) {
  const m = SINGLE_GRADIENT_RE.exec(val);
  return !!m && findMatchingParen(val, m[0].length - 1) === val.length - 1;
}

export function isDarkParsedColor(p, maxLum, maxSpread) {
  if (!p || p[3] < 0.45) return false;
  const lum = relativeLuminance(p[0], p[1], p[2]);
  const spread = Math.max(p[0], p[1], p[2]) - Math.min(p[0], p[1], p[2]);
  return (lum < maxLum && spread < maxSpread) || (lum < 0.055 && spread < 92) || (maxLum >= 0.30 && lum < maxLum);
}

export function isDarkMaskOrBarColor(val, maxLum = 0.18) {
  const trimmed = val.trim();
  const direct = parseColor(trimmed);
  if (direct) return isDarkParsedColor(direct, maxLum, 44);
  if (trimmed.indexOf(' ') !== -1 && !/gradient\(|url\(/i.test(trimmed)) {
    const toks = splitWhitespaceTopLevel(trimmed);
    for (let i = 0; i < toks.length; i++) {
      if (isDarkParsedColor(parseColor(toks[i]), maxLum, 44)) return true;
    }
  }
  return false;
}

export function isDarkStripedGradientIcon(val) {
  if (!/(?:repeating-)?linear-gradient\(/i.test(val) || !/\btransparent\b/i.test(val) || /\burl\(/i.test(val)) {
    return false;
  }
  const matches = val.match(/#[0-9a-f]{3,8}\b|\brgba?\([^)]+\)|\bblack\b/gi);
  if (!matches) return false;
  let hasDark = false;
  for (let i = 0; i < matches.length; i++) {
    const p = parseColor(matches[i]);
    if (!p || p[3] < 0.45) continue;
    const lum = relativeLuminance(p[0], p[1], p[2]);
    if (lum > 0.65) return false;
    const spread = Math.max(p[0], p[1], p[2]) - Math.min(p[0], p[1], p[2]);
    if ((lum < 0.18 && spread < 40) || (lum < 0.055 && spread < 92)) hasDark = true;
  }
  return hasDark;
}

export function isDarkOpaqueInk(val) {
  const trimmed = val.trim();
  let p = parseColor(trimmed);
  if (!p && trimmed.indexOf('(') !== -1) {
    const m = trimmed.match(/^(rgba?|hsla?|oklch|oklab|lab|lch|hwb)\(([^/]+)\/\s*.+\)$/i);
    if (m && m[2].indexOf('var(') === -1) p = parseColor(`${m[1]}(${m[2].trim()})`);
  }
  return isDarkParsedColor(p, 0.14, 36);
}

export function isBorderColorDarkInk(val) {
  const trimmed = val.trim();
  const p = parseColor(trimmed);
  if (p) return isDarkParsedColor(p, 0.14, 36);
  const toks = splitWhitespaceTopLevel(trimmed);
  for (let i = 0; i < toks.length; i++) {
    if (isDarkOpaqueInk(toks[i])) return true;
  }
  return false;
}

const PRINT_PART_RE = /^(?:only\s+)?print\b/i;
/**
 * Strip print-only branches from a `@media` prelude.
 * Returns `null` if the entire prelude is print-only, or the cleaned media string otherwise.
 */
export function stripPrintFromMedia(mediaText) {
  if (!mediaText) return mediaText;
  if (mediaText.indexOf('print') === -1 && mediaText.indexOf('PRINT') === -1 && !/print/i.test(mediaText)) return mediaText;
  const trimmed = mediaText.trim();
  if (trimmed.indexOf(',') === -1) return PRINT_PART_RE.test(trimmed) ? null : mediaText;
  const parts = trimmed.split(',');
  const kept = [];
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i].trim();
    if (p && !PRINT_PART_RE.test(p)) kept.push(p);
  }
  return kept.length > 0 ? kept.join(', ') : null;
}
