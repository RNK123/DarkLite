// Dark-color classifier helpers extracted from sheet-decl.js.

import { parseColor, splitWhitespaceTopLevel, findMatchingParen } from './color-parse.js';
import { relativeLuminance } from './color-math.js';

const GRAD_URL_HINT_RE = /gradient\(|url\(/i;
const STRIPED_LINEAR_GRAD_RE = /(?:repeating-)?linear-gradient\(/i;
const STRIPED_TRANSP_RE = /\btransparent\b/i;
const STRIPED_URL_RE = /\burl\(/i;
const STRIPED_COLOR_TOKEN_RE = /#[0-9a-f]{3,8}\b|\brgba?\([^)]+\)|\bblack\b/gi;
const SPACE_ALPHA_FN_RE = /^(rgba?|hsla?|oklch|oklab|lab|lch|hwb)\(([^/]+)\/\s*.+\)$/i;
const SVG_DATA_URI_RE = /data:image\/svg\+xml/i;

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
  if (trimmed.indexOf(' ') !== -1 && !GRAD_URL_HINT_RE.test(trimmed)) {
    const toks = splitWhitespaceTopLevel(trimmed);
    for (let i = 0; i < toks.length; i++) {
      if (isDarkParsedColor(parseColor(toks[i]), maxLum, 44)) return true;
    }
  }
  return false;
}

export function isDarkStripedGradientIcon(val) {
  if (!STRIPED_LINEAR_GRAD_RE.test(val) || !STRIPED_TRANSP_RE.test(val) || STRIPED_URL_RE.test(val)) {
    return false;
  }
  const matches = val.match(STRIPED_COLOR_TOKEN_RE);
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
    const m = trimmed.match(SPACE_ALPHA_FN_RE);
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
const DEAD_IE_MEDIA_RE = /(?:0\\0|\\0(?![0-9a-f]))/i;
export const TEXT_GRADIENT_SEL_RE = /(?:^|[._-])(?:text-gradient|gradient-text|bg-clip-text)(?:$|[._\s,:[\]-])/i;

const NON_CARD_LANDMARK_RE = /(?:^|[.#_-])(?:header|navbar|main-nav|site-nav|top-nav|topbar|app-bar|appbar|footer|banner|masthead|toolbar)(?:$|[.#_:\[\]-]|__)/i;
const CARD_OVERRIDE_RE = /(?:card|modal|dialog|popover|dropdown|menu|tooltip|toast|panel|sheet|drawer)/i;
export function isNonCardLandmarkSubject(subject) {
  return !!subject && NON_CARD_LANDMARK_RE.test(subject) && !CARD_OVERRIDE_RE.test(subject);
}

const SIMPLE_TOKEN_RE = /[.#][a-zA-Z_-][\w-]*/g;
export function collectBorderedTokens(sel, set) {
  if (!sel || set.size >= 512) return;
  const parts = sel.indexOf(',') === -1 ? [sel] : sel.split(',');
  for (let i = 0; i < parts.length; i++) {
    const subj = getSelectorSubject(parts[i].trim());
    if (!subj || subj.indexOf(':') !== -1) continue;
    SIMPLE_TOKEN_RE.lastIndex = 0;
    let m, last = '';
    while ((m = SIMPLE_TOKEN_RE.exec(subj)) !== null) last = m[0];
    if (last && last.length >= 4 && set.size < 512) set.add(last);
  }
}
const BORDER_STYLE_PROPS = ['border-top-style', 'border-right-style', 'border-bottom-style', 'border-left-style'];
const BORDER_WIDTH_PROPS = ['border-top-width', 'border-right-width', 'border-bottom-width', 'border-left-width'];
export function hasAnyCssomSolidBorder(style) {
  for (let i = 0; i < 4; i++) {
    const st = style.getPropertyValue(BORDER_STYLE_PROPS[i]);
    if (st && st !== 'none' && st !== 'hidden' && style.getPropertyValue(BORDER_WIDTH_PROPS[i]) !== '0px') return true;
  }
  return false;
}

export function matchesBorderedToken(sel, set) {
  if (!sel || !set || set.size === 0) return false;
  const parts = sel.indexOf(',') === -1 ? [sel] : sel.split(',');
  for (let i = 0; i < parts.length; i++) {
    const subj = getSelectorSubject(parts[i].trim());
    if (!subj) continue;
    SIMPLE_TOKEN_RE.lastIndex = 0;
    let m;
    while ((m = SIMPLE_TOKEN_RE.exec(subj)) !== null) {
      if (set.has(m[0])) return true;
    }
  }
  return false;
}

export function hasOversizedSvgDataUri(val) {
  return val.length > 8192 && (val.indexOf('data:image/svg+xml') !== -1 || SVG_DATA_URI_RE.test(val));
}

/**
 * Strip print-only and dead IE10/11 (`0\0` / `\0`) hack branches from a `@media` prelude.
 * Returns `null` if the entire prelude is dead/print-only, or the cleaned media string otherwise.
 */
export function stripPrintFromMedia(mediaText) {
  if (!mediaText) return mediaText;
  const hasBackslashZero = mediaText.indexOf('\\0') !== -1;
  const hasPrint = mediaText.indexOf('print') !== -1 || mediaText.indexOf('PRINT') !== -1 || /print/i.test(mediaText);
  if (!hasBackslashZero && !hasPrint) return mediaText;
  const trimmed = mediaText.trim();
  if (trimmed.indexOf(',') === -1) {
    return (hasPrint && PRINT_PART_RE.test(trimmed)) || (hasBackslashZero && DEAD_IE_MEDIA_RE.test(trimmed)) ? null : mediaText;
  }
  const parts = trimmed.split(',');
  const kept = [];
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i].trim();
    if (!p) continue;
    if (hasPrint && PRINT_PART_RE.test(p)) continue;
    if (hasBackslashZero && DEAD_IE_MEDIA_RE.test(p)) continue;
    kept.push(p);
  }
  return kept.length > 0 ? kept.join(', ') : null;
}
