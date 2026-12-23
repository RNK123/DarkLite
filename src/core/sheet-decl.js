// Shared declaration classifier, role-override resolver, and fast-path declaration rewriter
// used by both the CSSOM and CSS-text compilers in sheet-engine.js.

import { PROP_ROLE, ROLE, isShadowVar, shadowVarName } from './constants.js';
import { parseColor, splitTopLevel, splitWhitespaceTopLevel, findMatchingParen } from './color-parse.js';
import { relativeLuminance } from './color-math.js';
import { rewriteCssValue, rewriteScrollbarColor, rewriteTextShadow } from './css-value.js';
import { BG_IMAGE_FN_RE } from './sheet-url.js';

const SINGLE_DIM_RE = /^([+-]?(?:\d+\.?\d*|\.\d+))(px|rem|em|vw|vh|%)?$/i;

// Geometry hint bitmask shared between CSSOM & CSS-text compilers:
// 1=zero-box, 2=thin-h(0.5..4.5px), 4=thin-w(0.5..4.5px), 8=small-w(<=44px), 16=small-h(<=44px), 32=wide-w(>48px), 64=tall-h(>48px)
export function parseDimFlag(raw, isW, zeroState) {
  if (!raw) return 0;
  const m = SINGLE_DIM_RE.exec(raw.trim());
  if (!m) return 0;
  const num = parseFloat(m[1]);
  const u = m[2] ? m[2].toLowerCase() : '';
  if (u === '%') {
    if (num === 0) { if (isW) zeroState.w = true; else zeroState.h = true; }
    return 0;
  }
  if (u === 'vw' || u === 'vh') {
    return num > 0 ? (isW ? 32 : 64) : 0;
  }
  const px = (u === 'rem' || u === 'em') ? num * 16 : num;
  if (isW) {
    if (px === 0) { zeroState.w = true; return 0; }
    if (px > 0 && px <= 4.5) return 4 | 8;
    if (px > 0 && px <= 44) return 8;
    if (px > 48) return 32;
  } else {
    if (px === 0) { zeroState.h = true; return 0; }
    if (px > 0 && px <= 4.5) return 2 | 16;
    if (px > 0 && px <= 44) return 16;
    if (px > 48) return 64;
  }
  return 0;
}

const BORDER_SHORTHAND_COLOR_PROP = new Map([
  ['border', 'border-color'],
  ['border-top', 'border-top-color'],
  ['border-right', 'border-right-color'],
  ['border-bottom', 'border-bottom-color'],
  ['border-left', 'border-left-color'],
  ['border-block', 'border-block-color'],
  ['border-block-start', 'border-block-start-color'],
  ['border-block-end', 'border-block-end-color'],
  ['border-inline', 'border-inline-color'],
  ['border-inline-start', 'border-inline-start-color'],
  ['border-inline-end', 'border-inline-end-color'],
  ['outline', 'outline-color'],
  ['column-rule', 'column-rule-color'],
]);
const BORDER_STYLE_VISIBLE = new Set([
  'solid', 'dashed', 'dotted', 'double', 'groove', 'ridge', 'inset', 'outset', 'hidden',
]);
const BORDER_WIDTH_RE = /^(?:0|(?:\d*\.?\d+)(?:px|em|rem|pt|%|cm|mm|in|ch|ex)|thin|medium|thick)$/i;
const BORDER_WIDTH_FN_RE = /^(?:calc|min|max|clamp)\(/i;
const COLOR_FN_PREFIX_RE = /^(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch|color|color-mix|light-dark)\(/i;
const BORDER_RESET_KW = new Set(['none', 'transparent', 'currentcolor', 'inherit', 'initial', 'unset', 'revert']);
const TEXT_DEC_NON_COLOR_KW = new Set([
  'underline', 'overline', 'line-through', 'blink',
  'solid', 'double', 'dotted', 'dashed', 'wavy',
  'auto', 'from-font',
]);
const NON_CARD_SHADOW_SEL_RE = /(?:^|[\s>+~,(])(?:header|nav|footer|img|svg|video|picture|button|input|select|textarea|hr|a)(?:$|[:.#\[>+~),\s])/i;

function getSelectorSubject(s) {
  let start = 0, depth = 0;
  for (let j = 0; j < s.length; j++) {
    const ch = s.charCodeAt(j);
    if (ch === 40) depth++; else if (ch === 41 && depth > 0) depth--;
    else if (depth === 0 && (ch <= 32 || ch === 62 || ch === 43 || ch === 126)) start = j + 1;
  }
  return start > 0 ? s.slice(start) : s;
}

export function isNonCardShadowSelector(sel) {
  if (!sel) return false;
  const c0 = sel.charCodeAt(0);
  if ((c0 === 46 || c0 === 35) && sel.indexOf(' ') === -1 && sel.indexOf(',') === -1 && sel.indexOf('>') === -1 && sel.indexOf('+') === -1 && sel.indexOf('~') === -1) return false;
  if (!NON_CARD_SHADOW_SEL_RE.test(sel)) return false;
  // Check the final compound selector(s) in a selector list: if every subject is media/nav/form/button/link, skip synthetic rim
  const parts = splitTopLevel(sel, ',');
  for (let i = 0; i < parts.length; i++) {
    const s = parts[i].trim();
    if (!s) continue;
    const subject = getSelectorSubject(s);
    if (!/^(?:header|nav|footer|img|svg|video|picture|button|input|select|textarea|hr|a)(?:$|[:.#\[])/i.test(subject)) return false;
  }
  return parts.length > 0;
}

export const COLOR_SWATCH_HINT_RE = /(?:swatch|color[-_]?chip|color[-_]?dot|color[-_]?circle)/i;
const SWATCH_SUBJECT_RE = /(?:^|[.#\[])(?:[\w-]*[-_])?(?:swatch|color[-_]?chip|color[-_]?dot|color[-_]?circle)(?=$|[.#\[\]]|[-_](?:fill|color|inner|dot|circle|preview|sample|ring|border)(?:$|[.#\[\]]))/i;
const SWATCH_CONTAINER_RE = /(?:swatch|chip|dot|circle)[-_](?:list|items|group|container|wrap|wrapper|panel|bar|row|grid|picker|selector|label|text|name|title|header|popover|tooltip|box)/i;
const PSEUDO_EL_RE = /::?(?:before|after)\b/i;

// Returns 1 for product color swatch elements (preserve literal fill color),
// 2 for swatch `::before`/`::after` border rings (invert dark rings to light via ROLE.TEXT), or 0 otherwise.
export function classifyColorSwatchSelector(sel) {
  if (!sel || !COLOR_SWATCH_HINT_RE.test(sel)) return 0;
  const parts = splitTopLevel(sel, ',');
  let kind = 0;
  for (let i = 0; i < parts.length; i++) {
    const s = parts[i].trim();
    if (!s) continue;
    const subject = getSelectorSubject(s);
    const isPseudo = PSEUDO_EL_RE.test(subject);
    const baseSubj = subject.replace(/:+[\w-]+(?:\([^)]*\))?/g, '');
    if (!SWATCH_SUBJECT_RE.test(baseSubj) || SWATCH_CONTAINER_RE.test(baseSubj)) return 0;
    const partKind = isPseudo ? 2 : 1;
    if (kind === 0) kind = partKind;
    else if (kind !== partKind) return 0;
  }
  return kind;
}

export const BORDER_SIDE_IDX = { 'border-top-color': 0, 'border-right-color': 1, 'border-bottom-color': 2, 'border-left-color': 3 };
const BORDER_SIDE_PROPS_LIST = ['border-top-color', 'border-right-color', 'border-bottom-color', 'border-left-color'];

export function flushBorderSides(b) {
  if (b[0] !== null && b[0] === b[1] && b[0] === b[2] && b[0] === b[3]) return 'border-color:' + b[0];
  let out = '';
  for (let i = 0; i < 4; i++) if (b[i] !== null) out += BORDER_SIDE_PROPS_LIST[i] + ':' + b[i];
  return out;
}

const SEEN_KEYS = ['bg', 'bgImg', 'shadow', 'border', 'textShadow', 'fill', 'stroke', 'bgUrl', 'bgImgNone'];
export function readSeenMask(seen) {
  let m = 0;
  for (let i = 0; i < 9; i++) if (seen[SEEN_KEYS[i]]) m |= 1 << i;
  return m;
}
export function applySeenMask(seen, m) {
  for (let i = 0; i < 9; i++) if (m & (1 << i)) seen[SEEN_KEYS[i]] = true;
}

function shouldSuppressReset(prop, lv, seen) {
  if (!seen) return false;
  const isResetKw = lv === 'transparent' || lv === 'none' || lv === 'initial';
  if (prop === 'background-color') return isResetKw && !seen.bg;
  if (prop === 'background') return isResetKw && !seen.bg && !seen.bgImg;
  if (prop === 'background-image') return (lv === 'none' || lv === 'initial') && !seen.bgImg;
  if (prop === 'box-shadow' || prop === '-webkit-box-shadow') return (lv === 'none' || lv === 'initial') && !seen.shadow;
  if (prop === 'text-shadow') return (lv === 'none' || lv === 'initial') && !seen.textShadow;
  if (prop.startsWith('border') || prop === 'outline' || prop === 'outline-color') {
    return (lv === 'transparent' || lv === 'currentcolor' || lv === 'initial') && !seen.border;
  }
  if (prop === 'fill') return (lv === 'none' || lv === 'initial') && !seen.fill;
  if (prop === 'stroke') return (lv === 'none' || lv === 'initial') && !seen.stroke;
  return false;
}

function cacheSmall(propMap, val, v) {
  if (propMap && propMap.size < 512) propMap.set(val, v);
}

function makeVarCap(onVarUse) {
  const uses = [];
  const cb = (vn, vr) => {
    uses.push(vn, vr);
    if (onVarUse) onVarUse(vn, vr);
  };
  return [uses, cb];
}

function extractBorderColorToken(prop, val) {
  if (!val) return '';
  const trimmed = val.trim();
  if (!trimmed) return '';
  if (!BORDER_SHORTHAND_COLOR_PROP.has(prop)) return trimmed;
  const toks = splitWhitespaceTopLevel(trimmed);
  let colorTok = '';
  for (let i = 0; i < toks.length; i++) {
    const lt = toks[i].toLowerCase();
    if (BORDER_STYLE_VISIBLE.has(lt) || BORDER_WIDTH_RE.test(lt) || BORDER_WIDTH_FN_RE.test(lt)) continue;
    if (BORDER_RESET_KW.has(lt)) return '';
    if (colorTok) return '';
    colorTok = toks[i];
  }
  return colorTok;
}

export function doesBorderMatchBg(bgVal, bgRgb, borderProp, borderVal) {
  if (!bgVal || !borderVal) return false;
  const cTok = extractBorderColorToken(borderProp, borderVal);
  if (!cTok) return false;
  if (cTok.toLowerCase() === bgVal) return true;
  if (!bgRgb || cTok.indexOf('var(') !== -1 || cTok.indexOf('VAR(') !== -1) return false;
  const bp = parseColor(cTok);
  return !!bp && bp[3] >= 0.85 &&
    Math.abs(bp[0] - bgRgb[0]) <= 2 &&
    Math.abs(bp[1] - bgRgb[1]) <= 2 &&
    Math.abs(bp[2] - bgRgb[2]) <= 2;
}

function tryNarrowBorderColor(val, role, transformer, onVarUse, opts) {
  const hasVar = val.indexOf('var(') !== -1 || val.indexOf('VAR(') !== -1;
  const hasMathFn = !hasVar && (val.indexOf('calc(') !== -1 || val.indexOf('min(') !== -1 || val.indexOf('max(') !== -1 || val.indexOf('clamp(') !== -1);
  // Zero-alloc fast path for the overwhelmingly common `1px solid #hex` / `1px solid rgba(...)` / `8px solid transparent` pattern!
  if (!hasVar && !hasMathFn) {
    const sp1 = val.indexOf(' ');
    if (sp1 > 0) {
      const t0 = val.slice(0, sp1);
      const sp2 = val.indexOf(' ', sp1 + 1);
      if (sp2 > sp1 + 1 && BORDER_WIDTH_RE.test(t0)) {
        const t1 = val.slice(sp1 + 1, sp2).toLowerCase();
        if (BORDER_STYLE_VISIBLE.has(t1)) {
          const rest = val.slice(sp2 + 1).trim();
          if (rest) {
            const lrest = rest.toLowerCase();
            if (lrest === 'transparent' || lrest === 'currentcolor') return '\x02' + lrest;
            if (!BORDER_RESET_KW.has(lrest) &&
                (rest.indexOf(' ') === -1 || (rest.indexOf('(') !== -1 && findMatchingParen(rest, rest.indexOf('(')) === rest.length - 1))) {
              return transformer.transformCss(rest, role);
            }
          }
        }
      }
    }
  }
  const toks = splitWhitespaceTopLevel(val);
  const n = toks.length;
  if (n < 1 || n > 3) return null;
  let colorTok = null;
  let resetColor = null;
  let hasStyle = false;
  for (let i = 0; i < n; i++) {
    const tk = toks[i];
    const lt = tk.toLowerCase();
    if (BORDER_STYLE_VISIBLE.has(lt)) { hasStyle = true; continue; }
    if (BORDER_WIDTH_RE.test(lt) || BORDER_WIDTH_FN_RE.test(lt)) continue;
    if (lt === 'transparent' || lt === 'currentcolor') {
      if (colorTok !== null || resetColor !== null) return null;
      resetColor = lt;
      continue;
    }
    if (BORDER_RESET_KW.has(lt) || colorTok !== null || resetColor !== null) return null;
    colorTok = tk;
  }
  if (resetColor !== null) return '\x02' + resetColor;
  if (!colorTok) return null;
  if (colorTok.indexOf('var(') !== -1 || colorTok.indexOf('VAR(') !== -1) {
    // Only narrow var()-bearing border shorthands when a style keyword or explicit color fn proves it's a color token
    // (never narrow `border: var(--full-border-shorthand)`!).
    if (!hasStyle && !COLOR_FN_PREFIX_RE.test(colorTok)) return null;
    const res = rewriteCssValue(colorTok, role, transformer, onVarUse, opts);
    return res.changed ? { v: res.value } : null;
  }
  return transformer.transformCss(colorTok, role);
}

function tryNarrowTextDecorationColor(val, role, transformer, onVarUse, opts) {
  const toks = splitWhitespaceTopLevel(val);
  const n = toks.length;
  if (n < 2 || n > 4) return null;
  let colorTok = null;
  let hasKw = false;
  for (let i = 0; i < n; i++) {
    const tk = toks[i];
    const lt = tk.toLowerCase();
    if (TEXT_DEC_NON_COLOR_KW.has(lt)) { hasKw = true; continue; }
    if (BORDER_WIDTH_RE.test(lt) || BORDER_WIDTH_FN_RE.test(lt)) continue;
    if (BORDER_RESET_KW.has(lt) || colorTok !== null) return null;
    colorTok = tk;
  }
  if (!colorTok) return null;
  if (colorTok.indexOf('var(') !== -1 || colorTok.indexOf('VAR(') !== -1) {
    if (!hasKw && !COLOR_FN_PREFIX_RE.test(colorTok)) return null;
    const res = rewriteCssValue(colorTok, role, transformer, onVarUse, opts);
    return res.changed ? { v: res.value } : null;
  }
  return transformer.transformCss(colorTok, role);
}

const SINGLE_GRADIENT_RE = /^(?:(?:repeating-)?(?:linear|radial|conic)|-webkit-(?:linear|radial))-gradient\(/i;
function isSingleGradient(val) {
  const m = SINGLE_GRADIENT_RE.exec(val);
  return !!m && findMatchingParen(val, m[0].length - 1) === val.length - 1;
}

export const LONGHAND_TO_SHORTHAND = new Map([
  ['background-color', 'background'],
  ['background-image', 'background'],
  ['border-top-color', 'border-top'],
  ['border-right-color', 'border-right'],
  ['border-bottom-color', 'border-bottom'],
  ['border-left-color', 'border-left'],
  ['border-block-start-color', 'border-block-start'],
  ['border-block-end-color', 'border-block-end'],
  ['border-inline-start-color', 'border-inline-start'],
  ['border-inline-end-color', 'border-inline-end'],
  ['outline-color', 'outline'],
  ['column-rule-color', 'column-rule'],
  ['text-decoration-color', 'text-decoration'],
  ['text-emphasis-color', 'text-emphasis'],
  ['-webkit-text-stroke-color', '-webkit-text-stroke'],
]);

const BG_PRESERVE_COLOR_KW_RE = /\b(?:currentcolor|canvas|canvastext|buttonface|buttontext|buttonborder|field|fieldtext|highlight|highlighttext|linktext|visitedtext|activetext|mark|marktext|graytext|accentcolor|accentcolortext|window|windowtext|threedface)\b/i;

const NON_COLOR_NONE_PROPS = new Set([
  'text-decoration', 'text-emphasis', 'outline', 'column-rule',
  'border', 'border-top', 'border-right', 'border-bottom', 'border-left',
  'border-block', 'border-block-start', 'border-block-end',
  'border-inline', 'border-inline-start', 'border-inline-end',
]);

export const BORDER_SIDE_COLOR_PROPS = new Set([
  'border-top-color', 'border-right-color', 'border-bottom-color', 'border-left-color',
]);
export const BORDER_SIDE_ALL_PROPS = new Set([
  'border-top', 'border-right', 'border-bottom', 'border-left',
  'border-top-color', 'border-right-color', 'border-bottom-color', 'border-left-color',
]);

export const SVG_TEXT_HALO_SEL_RE = /(?:^|[\s>+~,(])(?:text|tspan)(?:$|[\s.#:\[>+~),])|\.(?:[a-z0-9_-]*(?:(?:text|label|chart)-?outline|halo|stroke-text)[a-z0-9_-]*)/i;
export const SVG_BG_FILL_SEL_RE = /(?:highcharts-(?:plot-)?background|chart-(?:bg|background)|plot-(?:bg|background)|svg-(?:bg|background)|canvas-(?:bg|background)|diagram-(?:bg|background)|(?:^|[\s>+~,(])rect(?:\.(?:bg|background|backdrop|frame)|:first-child)\b)/i;
export const MASK_ICON_VAL_RE = /\b(?:url|var)\(/i;
const ICON_BAR_SEL_RE = /(?:^|[\s>+~,(])(?:span|i|b|em)(?:$|[\s.#:\[>+~),])|::?(?:before|after)\b|(?:burger|hamburg|menu|icon|bar|line|close|cross|toggle|dot|pip|dash|handle|arrow|chevron|caret|btn|button|catalog|nav-?toggle|drawer)/i;
export const ICON_VAR_INK_RE = /var\(\s*--[a-z0-9_-]*(?:icon|text|fg|foreground|ink|glyph|black|dark|primary|900|950|800|700)[a-z0-9_-]*/i;
export const ICON_VAR_NON_INK_RE = /var\(\s*--[a-z0-9_-]*(?:border|grid|divider|muted|subtle|bg|background|surface|light|white|100|200|300)[a-z0-9_-]*/i;
const ELEV_SHADOW_RE = /(?:^|[,\s])-?\d*\.?\d+(?:px|rem|em)?\s+(-?\d*\.?\d+)(px|rem|em)?\s+(\d*\.?\d+)(px|rem|em)\b/gi;
const PREFERS_DARK_RE = /\(\s*prefers-color-scheme\s*:\s*dark\s*\)/i;
const FORCED_COLORS_PART_RE = /\(\s*(?:forced-colors\s*:\s*active|-ms-high-contrast\s*:\s*(?:active|none|black-on-white|white-on-black))\s*\)/i;
export const PRINT_MEDIA_RE = /^(?:only\s+)?print\b/i;

export function trimImpEnd(css, vs, ve) {
  if (ve - vs >= 10 &&
      (css.charCodeAt(ve - 1) | 32) === 116 && (css.charCodeAt(ve - 2) | 32) === 110 && (css.charCodeAt(ve - 3) | 32) === 97 &&
      (css.charCodeAt(ve - 4) | 32) === 116 && (css.charCodeAt(ve - 5) | 32) === 114 && (css.charCodeAt(ve - 6) | 32) === 111 &&
      (css.charCodeAt(ve - 7) | 32) === 112 && (css.charCodeAt(ve - 8) | 32) === 109 && (css.charCodeAt(ve - 9) | 32) === 105) {
    let p = ve - 10;
    while (p >= vs && css.charCodeAt(p) <= 32) p--;
    if (p >= vs && css.charCodeAt(p) === 33) {
      while (p > vs && css.charCodeAt(p - 1) <= 32) p--;
      return p;
    }
  }
  return -1;
}
const BLACK_MATERIAL_ICON_URL_RE = /(?:url\(\s*|image-set\(\s*)["']?[^"')]*?(?:_(?:black|gm_grey|grey[6-9]00|n[v]?[6-9]00|p[7-9]00)_\d+dp|\/(?:ic_)?[a-z0-9_-]+_(?:black|gm_grey|n[v]?[6-9]00|p[7-9]00)(?:_\d+dp)?)(?:_[123]x)?\.(?:png|svg)(?:[?#][^"')]*)?["']?/i;
const RESET_MATERIAL_ICON_URL_RE = /(?:url\(\s*|image-set\(\s*)["']?[^"')]*?(?:_[a-z0-9]+_\d+dp|gstatic\.com\/[^"')]*\/icons\/[^"')]+|\/(?:ic_)?[a-z0-9_-]+_white)(?:_[123]x)?\.(?:png|svg)(?:[?#][^"')]*)?["']?/i;
const MATERIAL_ICON_INVERT_FILTER = 'invert(0.9) hue-rotate(180deg) brightness(1.08)';
const NON_ICON_FORM_SEL_RE = /(?:^|[\s>+~,(])(?:select|input|textarea|option|form|fieldset|table|body|html)(?:$|[\s.#:\[>+~),])|(?:select|input|textarea|combobox|dropdown|searchbox|textbox)/i;

export function shouldSkipMaterialIconFilter(selector, hasOwnBgOrColor = false) {
  if (!selector) return hasOwnBgOrColor;
  // Pseudo-elements (`::before`, `::after`) are standalone icon layers and safe to invert
  if (/::?(?:before|after)\b/i.test(selector)) return false;
  if (hasOwnBgOrColor) return true;
  return NON_ICON_FORM_SEL_RE.test(selector);
}

export function getMaterialIconFilter(val) {
  if (!val) return '';
  if (val.indexOf('url(') === -1 && val.indexOf('URL(') === -1 && val.indexOf('image-set(') === -1 && val.indexOf('IMAGE-SET(') === -1) return '';
  if (val.indexOf('.png') === -1 && val.indexOf('.svg') === -1 && val.indexOf('.PNG') === -1 && val.indexOf('.SVG') === -1) return '';
  if (BLACK_MATERIAL_ICON_URL_RE.test(val)) return MATERIAL_ICON_INVERT_FILTER;
  if (RESET_MATERIAL_ICON_URL_RE.test(val)) return 'none';
  return '';
}

// Geometry bitmask matching css-text-parser.js
export const G_ZERO = 1;
const G_THIN_H = 2;
const G_THIN_W = 4;
export const G_SMALL_W = 8;
export const G_SMALL_H = 16;
export const G_WIDE_W = 32;
export const G_TALL_H = 64;

const _geomZeroScratch = { w: false, h: false };

export function getCssomGeometryFlags(style) {
  const zero = _geomZeroScratch;
  zero.w = false;
  zero.h = false;
  let flags = parseDimFlag(style.getPropertyValue('width'), true, zero) |
    parseDimFlag(style.getPropertyValue('height'), false, zero);
  if (zero.w && zero.h) flags |= G_ZERO;
  return flags;
}

export function isThinBarGeometry(gFlags, selector) {
  if (!gFlags) return false;
  if ((gFlags & G_THIN_H) && !(gFlags & G_WIDE_W) && ((gFlags & G_SMALL_W) || ICON_BAR_SEL_RE.test(selector))) {
    return true;
  }
  return !!(gFlags & G_THIN_W) && !(gFlags & G_TALL_H) && (!!(gFlags & G_SMALL_H) || ICON_BAR_SEL_RE.test(selector));
}

export function isMaskIconValue(val) {
  return !!val && MASK_ICON_VAL_RE.test(val) && !/gradient\(/i.test(val);
}

function isDarkParsedColor(p, maxLum, maxSpread) {
  if (!p || p[3] < 0.45) return false;
  const lum = relativeLuminance(p[0], p[1], p[2]);
  const spread = Math.max(p[0], p[1], p[2]) - Math.min(p[0], p[1], p[2]);
  return (lum < maxLum && spread < maxSpread) || (lum < 0.055 && spread < 92) || (maxLum >= 0.30 && lum < maxLum);
}

function isDarkMaskOrBarColor(val, maxLum = 0.18) {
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

function isDarkStripedGradientIcon(val) {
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

function isDarkOpaqueInk(val) {
  const trimmed = val.trim();
  let p = parseColor(trimmed);
  if (!p && trimmed.indexOf('(') !== -1) {
    const m = trimmed.match(/^(rgba?|hsla?|oklch|oklab|lab|lch|hwb)\(([^/]+)\/\s*.+\)$/i);
    if (m && m[2].indexOf('var(') === -1) p = parseColor(`${m[1]}(${m[2].trim()})`);
  }
  return isDarkParsedColor(p, 0.14, 36);
}

function isBorderColorDarkInk(val) {
  const trimmed = val.trim();
  const p = parseColor(trimmed);
  if (p) return isDarkParsedColor(p, 0.14, 36);
  const toks = splitWhitespaceTopLevel(trimmed);
  for (let i = 0; i < toks.length; i++) {
    if (isDarkOpaqueInk(toks[i])) return true;
  }
  return false;
}

export function getPropRole(prop) {
  return PROP_ROLE.get(prop) || 0;
}

export function combineNestedSelector(parentSel, sel) {
  if (!parentSel) return sel;
  const wrapped = parentSel.indexOf(',') !== -1 ? `:is(${parentSel})` : parentSel;
  return sel.indexOf('&') !== -1 ? sel.replace(/&/g, wrapped) : `${wrapped} ${sel}`;
}

export function isLightNeutral(val, minLum, maxSpread) {
  const p = parseColor(val);
  if (!p || p[3] <= 0.05) return false;
  return (Math.max(p[0], p[1], p[2]) - Math.min(p[0], p[1], p[2])) < maxSpread &&
    relativeLuminance(p[0], p[1], p[2]) > minLum;
}

export function isLightOnlyColorScheme(val) {
  return !!val && /\blight\b/i.test(val) && !/\bdark\b/i.test(val);
}

export function isPureWhiteBg(val) {
  if (!val) return false;
  const n = val.length;
  if (n < 4 || n > 28) return false;
  const s = (val.charCodeAt(0) <= 32 || val.charCodeAt(n - 1) <= 32) ? val.trim() : val;
  const slen = s.length;
  if (slen < 4 || slen > 24) return false;
  const c0 = s.charCodeAt(0);
  if (c0 !== 35 && c0 !== 119 && c0 !== 87 && c0 !== 114 && c0 !== 82) return false;
  if (s === '#fff' || s === '#ffffff' || s === 'white' || s === 'rgb(255, 255, 255)' || s === 'rgb(255,255,255)') return true;
  const lc = s.toLowerCase();
  return lc === '#fff' || lc === '#ffffff' || lc === '#fefefe' || lc === '#fdfdfd' || lc === 'white' ||
    lc === 'rgb(255, 255, 255)' || lc === 'rgb(255,255,255)' ||
    lc === 'rgb(255 255 255)' || lc === 'rgb(255 255 255 / 1)' ||
    lc === 'rgba(255, 255, 255, 1)' || lc === 'rgba(255,255,255,1)';
}

export function rewriteTriangleBorderVal(val, transformer, onVarUse, opts) {
  const trimmed = val.trim();
  if (!trimmed || trimmed.toLowerCase() === 'transparent') return null;
  if (isPureWhiteBg(trimmed)) return transformer.elevatedCss || transformer.bgCss;
  const toks = splitWhitespaceTopLevel(trimmed);
  if (toks.length === 1) {
    const res = rewriteCssValue(trimmed, ROLE.BG, transformer, onVarUse, opts);
    return res.changed ? res.value : null;
  }
  let changed = false;
  const out = new Array(toks.length);
  for (let i = 0; i < toks.length; i++) {
    const tk = toks[i];
    if (tk.toLowerCase() === 'transparent') {
      out[i] = tk;
    } else if (isPureWhiteBg(tk)) {
      out[i] = transformer.elevatedCss || transformer.bgCss;
      changed = true;
    } else {
      const r = rewriteCssValue(tk, ROLE.BG, transformer, onVarUse, opts);
      if (r.changed) changed = true;
      out[i] = r.value;
    }
  }
  return changed ? out.join(' ') : null;
}

export function hasThickOrMissingBorderWidth(val) {
  const m = val.match(/(?:^|\s)(\d*\.?\d+)(px|rem|em)\b/i);
  if (!m) return true;
  const n = parseFloat(m[1]);
  return m[2].toLowerCase() === 'px' ? n >= 4 : n >= 0.25;
}

export function isPrintOnlyMedia(mediaText) {
  if (!mediaText) return false;
  const lp = mediaText.trim().toLowerCase();
  return PRINT_MEDIA_RE.test(lp) && lp.indexOf(',') === -1;
}

export function isPrefersDarkMedia(mediaText) {
  return !!mediaText && PREFERS_DARK_RE.test(mediaText);
}

export function isForcedColorsOnlyMedia(mediaText) {
  if (!mediaText) return false;
  if (mediaText.indexOf('forced-colors') === -1 && mediaText.indexOf('-ms-high-contrast') === -1 &&
      mediaText.indexOf('FORCED-COLORS') === -1 && mediaText.indexOf('-MS-HIGH-CONTRAST') === -1) {
    return false;
  }
  const parts = mediaText.split(',');
  let matched = false;
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i].trim();
    if (!p) continue;
    if (FORCED_COLORS_PART_RE.test(p)) { matched = true; continue; }
    if (isPrintOnlyMedia(p) || isPrefersDarkMedia(p)) continue;
    return false;
  }
  return matched;
}

export function hasElevatedDropShadow(val) {
  if (!val || val === 'none' || val === 'initial' || val === 'inherit' || val === 'unset') return false;
  if (/^\s*inset\b/i.test(val) && val.indexOf(',') === -1) return false;
  ELEV_SHADOW_RE.lastIndex = 0;
  let m;
  while ((m = ELEV_SHADOW_RE.exec(val)) !== null) {
    const yNum = Math.abs(parseFloat(m[1]));
    const yPx = m[2] && m[2].toLowerCase() !== 'px' ? yNum * 16 : yNum;
    const n = parseFloat(m[3]);
    const blurPx = m[4].toLowerCase() === 'px' ? n : n * 16;
    if (blurPx >= 3 || (blurPx >= 2 && yPx >= 1)) return true;
  }
  return false;
}

// Shared semantic role-override resolver used by BOTH CSSOM and CSS-text compilers
export function resolveRoleOverride(prop, val, ctx) {
  if (ctx.swatchKind === 2 && (prop === 'background-image' || prop === 'background' || prop === 'background-color' || prop.startsWith('border'))) {
    return ROLE.TEXT;
  }
  if (ctx.isTextClip && (prop === 'background-image' || prop === 'background' || prop === 'background-color')) {
    return ROLE.TEXT;
  }
  if (ctx.isMaskIconRule && (prop === 'background-color' || prop === 'background')) {
    if (isDarkMaskOrBarColor(val, 0.35) || ctx.isSmallIconBox ||
        (val.indexOf('var(') !== -1 && !(ctx.gFlags & (G_WIDE_W | G_TALL_H)))) {
      return ROLE.TEXT;
    }
  } else if (ctx.isThinBarRule && (prop === 'background-color' || prop === 'background')) {
    if (isDarkMaskOrBarColor(val, 0.18) ||
        (val.indexOf('var(') !== -1 && (ctx.isSmallIconBox || (ICON_VAR_INK_RE.test(val) && !ICON_VAR_NON_INK_RE.test(val))))) {
      return ROLE.TEXT;
    }
  } else if (ctx.isSmallIconBox && (prop === 'background-image' || prop === 'background') && isDarkStripedGradientIcon(val)) {
    return ROLE.TEXT;
  } else if (ctx.isPartialIconBorder && (ctx.isCssText ? BORDER_SIDE_ALL_PROPS.has(prop) : BORDER_SIDE_COLOR_PROPS.has(prop)) &&
      (ctx.isCssText ? isBorderColorDarkInk(val) : isDarkOpaqueInk(val))) {
    return ROLE.TEXT;
  } else if (prop === 'stroke') {
    if (ctx.hasLightSvgStrokeHalo) return ROLE.BG;
    if (isDarkOpaqueInk(val) || (ICON_VAR_INK_RE.test(val) && !ICON_VAR_NON_INK_RE.test(val))) return ROLE.TEXT;
  } else if (prop === 'fill') {
    if (ctx.hasLightSvgStrokeHalo && isLightNeutral(val, 0.72, 32)) return ROLE.BG;
    if (ctx.isSvgBgFillSel && isLightNeutral(val, 0.80, 24)) return ROLE.BG;
  }
  return 0;
}

function markSeenProp(seen, prop) {
  if (!seen || seen._all) return;
  const c0 = prop.charCodeAt(0);
  if (c0 === 99) return; // 'color' / 'caret-color' / 'column-rule*'
  if (c0 === 98) { // 'b'
    if (prop === 'background-color') seen.bg = true;
    else if (prop === 'background') { seen.bg = true; seen.bgImg = true; }
    else if (prop === 'background-image') seen.bgImg = true;
    else if (prop === 'box-shadow') seen.shadow = true;
    else if (prop.startsWith('border')) seen.border = true;
  } else if (prop === 'text-shadow') seen.textShadow = true;
  else if (prop === '-webkit-box-shadow') seen.shadow = true;
  else if (prop === 'fill') seen.fill = true;
  else if (prop === 'stroke') seen.stroke = true;
  else return;
  if (seen.bg && seen.bgImg && seen.bgImgNone && seen.shadow && seen.border && seen.textShadow && seen.fill && seen.stroke) seen._all = true;
}

export function rewriteDeclaration(prop, val, important, transformer, onVarUse, opts, roleOverride = 0, seen = null) {
  if (!val) return '';
  const role = roleOverride || PROP_ROLE.get(prop) || 0;
  if (!role) return '';

  const len = val.length;
  // Fast path 1: 2-level ready-to-emit declaration cache (caches BOTH static AND var()-bearing declarations!)
  const dCache = transformer.declCache;
  const isBgUrl = (prop === 'background-image' || prop === 'background') && val.indexOf('(') !== -1 && (val.indexOf('url(') !== -1 || val.indexOf('URL(') !== -1);
  if (seen && isBgUrl) seen.bgUrl = true;
  const smartIconsDisabledUrl = !!(opts && opts.smartIcons === false && isBgUrl);
  const canDeclCache = dCache !== undefined && roleOverride === 0 && len <= 384 && !smartIconsDisabledUrl &&
    (!opts || (!opts._thinBarShadow && !opts._hasSolidBorder && !opts._skipIconFilter));

  let propMap = null;
  if (canDeclCache) {
    propMap = dCache.get(prop);
    if (propMap) {
      const hit = propMap.get(val);
      if (hit !== undefined) {
        if (hit === '') return '';
        if (typeof hit === 'string') {
          const hc0 = hit.charCodeAt(0);
          if (hc0 === 1) {
            const lv = hit.slice(1);
            if (shouldSuppressReset(prop, lv, seen)) return '';
            if (seen && (prop === 'background-image' || prop === 'background') && (lv === 'none' || lv === 'initial' || lv === 'transparent')) seen.bgImgNone = true;
            return `${prop}:${lv}${important ? '!important' : ''};`;
          }
          if (hc0 === 5) {
            const imp = important ? '!important' : '';
            let out = '';
            if (!seen || seen.bg) out += `background-color:transparent${imp};`;
            if (!seen || seen.bgImg) { out += `background-image:none${imp};`; if (seen) seen.bgImgNone = true; }
            return out;
          }
          if (hc0 === 6) {
            const imp = important ? '!important' : '';
            const flt = hit.slice(1);
            let out = (!seen || seen.bg) ? `background-color:transparent${imp};` : '';
            if (flt) out += `filter:${flt}${imp};`;
            return out;
          }
          if (hc0 === 2) {
            if (seen && !seen.border) return '';
            return `${hit.slice(1)}${important ? '!important' : ''};`;
          }
          if (hc0 === 3) {
            const hadBgImg = !!(seen && seen.bgImg);
            markSeenProp(seen, 'background-color');
            const v = hit.slice(1), imp = important ? '!important' : '';
            if (hadBgImg) { if (seen) seen.bgImgNone = true; return `background-color:${v}${imp};background-image:none${imp};`; }
            return `background-color:${v}${imp};`;
          }
          if (hc0 === 4) {
            const hadBg = !!(seen && seen.bg);
            markSeenProp(seen, 'background');
            const v = hit.slice(1);
            const imp = important ? '!important' : '';
            return hadBg ? `background-image:${v}${imp};background-color:transparent${imp};` : `background-image:${v}${imp};`;
          }
          markSeenProp(seen, prop);
          return important ? hit.slice(0, -1) + '!important;' : hit;
        }
        // Cached var()-bearing declaration: replay recorded [varName, role] uses idempotently!
        if (onVarUse) {
          const uses = hit.u;
          for (let k = 0; k < uses.length; k += 2) onVarUse(uses[k], uses[k + 1]);
        }
        if (hit.bg3 !== undefined) {
          const hadBgImg = !!(seen && seen.bgImg);
          markSeenProp(seen, 'background');
          const imp = important ? '!important' : '';
          if (hadBgImg) { if (seen) seen.bgImgNone = true; return `background-color:${hit.bg3}${imp};background-image:none${imp};`; }
          return `background-color:${hit.bg3}${imp};`;
        }
        if (hit.bg4 !== undefined) {
          const hadBg = !!(seen && seen.bg);
          markSeenProp(seen, 'background');
          const imp = important ? '!important' : '';
          return hadBg ? `background-image:${hit.bg4}${imp};background-color:transparent${imp};` : `background-image:${hit.bg4}${imp};`;
        }
        markSeenProp(seen, prop);
        return important ? hit.i : hit.o;
      }
    } else {
      propMap = new Map();
      dCache.set(prop, propMap);
    }
  }

  const c0 = val.charCodeAt(0);
  // Fast path 2: single-token `var(--name)` without fallback (zero rewriteCssValue / object allocation!)
  if (len >= 7 && (c0 === 118 || c0 === 86) && val.charCodeAt(3) === 40 && val.charCodeAt(len - 1) === 41 &&
      (val.charCodeAt(1) | 32) === 97 && (val.charCodeAt(2) | 32) === 114 &&
      val.indexOf(',', 4) === -1 && val.indexOf('(', 4) === -1 && prop !== 'scrollbar-color') {
    const varName = val.slice(4, len - 1).trim();
    if (varName.charCodeAt(0) === 45 && varName.charCodeAt(1) === 45 && !isShadowVar(varName)) {
      const vr = role === ROLE.BG_IMG ? ROLE.BG : role;
      if (onVarUse) onVarUse(varName, vr);
      markSeenProp(seen, prop);
      const base = `${prop}:var(${shadowVarName(varName, vr)}, var(${varName}))`;
      const o = base + ';';
      const impStr = base + '!important;';
      if (propMap && propMap.size < 512) {
        propMap.set(val, { o, i: impStr, u: [varName, vr] });
      }
      return important ? impStr : o;
    }
    cacheSmall(propMap, val, '');
    return '';
  }

  const hasParen = val.indexOf('(') !== -1;

  // Fast path 3: narrow `border`/`border-*`/`outline`/`column-rule`/`text-decoration` shorthands to `*-color` longhands
  if (roleOverride === 0 || roleOverride === ROLE.BG) {
    const narrowBorderProp = BORDER_SHORTHAND_COLOR_PROP.get(prop);
    if (narrowBorderProp) {
      const cap = hasParen && propMap && roleOverride === 0 ? makeVarCap(onVarUse) : null;
      const tColor = tryNarrowBorderColor(val, role, transformer, cap ? cap[1] : onVarUse, opts);
      if (tColor !== null) {
        if (typeof tColor === 'string') {
          if (tColor.charCodeAt(0) === 2) {
            const resetDecl = `${narrowBorderProp}:${tColor.slice(1)}`;
            if (roleOverride === 0) cacheSmall(propMap, val, '\x02' + resetDecl);
            if (seen && !seen.border) return '';
            return `${resetDecl}${important ? '!important' : ''};`;
          }
          markSeenProp(seen, prop);
          const o = `${narrowBorderProp}:${tColor};`;
          if (roleOverride === 0) cacheSmall(propMap, val, o);
          return important ? `${narrowBorderProp}:${tColor}!important;` : o;
        }
        markSeenProp(seen, prop);
        const o = `${narrowBorderProp}:${tColor.v};`;
        const hasUses = cap && cap[0].length > 0;
        const impStr = (important || (roleOverride === 0 && hasUses)) ? `${narrowBorderProp}:${tColor.v}!important;` : '';
        if (roleOverride === 0) cacheSmall(propMap, val, hasUses ? { o, i: impStr, u: cap[0] } : o);
        return important ? impStr : o;
      }
    } else if (prop === 'text-decoration' && roleOverride === 0) {
      const cap = hasParen && propMap ? makeVarCap(onVarUse) : null;
      const tColor = tryNarrowTextDecorationColor(val, role, transformer, cap ? cap[1] : onVarUse, opts);
      if (tColor !== null) {
        const cv = typeof tColor === 'string' ? tColor : tColor.v;
        const o = `text-decoration-color:${cv};`;
        const hasUses = cap && cap[0].length > 0;
        const impStr = (important || hasUses) ? `text-decoration-color:${cv}!important;` : '';
        cacheSmall(propMap, val, hasUses ? { o, i: impStr, u: cap[0] } : o);
        return important ? impStr : o;
      }
    }
  }

  const rawIconFilter = (hasParen && opts && opts.smartIcons && (prop === 'background-image' || prop === 'background'))
    ? getMaterialIconFilter(val)
    : '';
  const iconFilter = (rawIconFilter && rawIconFilter !== 'none' && opts && opts._skipIconFilter)
    ? ''
    : rawIconFilter;
  const iconFilterDecl = iconFilter ? `filter:${iconFilter};` : '';

  let capturedUses = null;
  const trackVarUse = (hasParen && propMap)
    ? (vn, vr) => {
        if (!capturedUses) capturedUses = [];
        capturedUses.push(vn, vr);
        if (onVarUse) onVarUse(vn, vr);
      }
    : onVarUse;

  const res = prop === 'scrollbar-color'
    ? rewriteScrollbarColor(val, transformer, trackVarUse, opts)
    : prop === 'text-shadow'
      ? rewriteTextShadow(val, transformer, trackVarUse, opts)
      : rewriteCssValue(val, role, transformer, trackVarUse, opts);

  if (res.changed) {
    const hadBg = !!(seen && seen.bg);
    const hadBgImg = !!(seen && seen.bgImg);
    markSeenProp(seen, prop);
    // Narrow single-color or single-static-gradient `background:` shorthands to `background-color:` / `background-image:`
    // (eliminates 7 wasted `background-*` longhands per rule in Blink CSSParser + RuleSet, while preserving
    // shorthand cross-layer resets when an earlier rule emitted the opposite background layer!)
    let emitProp = prop;
    let cacheTag = 0;
    if (prop === 'background' && !iconFilterDecl) {
      const tv = val.trim();
      const parenIdx = tv.indexOf('(');
      const isSingleFn = parenIdx !== -1 && findMatchingParen(tv, parenIdx) === tv.length - 1;
      if (!capturedUses && tv.indexOf('/') === -1 && tv.indexOf('url(') === -1 && tv.indexOf('URL(') === -1 &&
          tv.indexOf('var(') === -1 && tv.indexOf('VAR(') === -1 &&
          (isSingleFn || (tv.indexOf(' ') === -1 && tv.indexOf(',') === -1)) &&
          parseColor(tv) !== null) {
        emitProp = 'background-color';
        cacheTag = 3;
      } else if (isSingleFn && COLOR_FN_PREFIX_RE.test(tv)) {
        emitProp = 'background-color';
        cacheTag = 3;
      } else if (isSingleGradient(tv)) {
        emitProp = 'background-image';
        const ltv = tv.toLowerCase();
        if (capturedUses || roleOverride !== 0 || ltv.indexOf('transparent') !== -1 || ltv.indexOf('rgba(') !== -1 || ltv.indexOf('hsla(') !== -1 || ltv.indexOf('/') !== -1 || ltv.indexOf('var(') !== -1 || ltv.indexOf('color-mix(') !== -1 || /#(?:[0-9a-f]{4}|[0-9a-f]{8})(?![0-9a-f])/i.test(ltv)) {
          cacheTag = 4;
        }
      }
    }
    const imp = important ? '!important' : '';
    if (cacheTag === 3 && hadBgImg && seen) seen.bgImgNone = true;
    const out = cacheTag === 3
      ? (hadBgImg ? `background-color:${res.value}${imp};background-image:none${imp};` : `background-color:${res.value}${imp};`)
      : cacheTag === 4
        ? (hadBg ? `background-image:${res.value}${imp};background-color:transparent${imp};` : `background-image:${res.value}${imp};`)
        : `${emitProp}:${res.value};${iconFilterDecl}`;
    const impOut = cacheTag !== 0
      ? out
      : iconFilter
        ? `${emitProp}:${res.value}!important;filter:${iconFilter}!important;`
        : `${emitProp}:${res.value}!important;`;
    if (propMap) {
      if (propMap.size >= 1024) {
        let drop = 256;
        for (const k of propMap.keys()) { propMap.delete(k); if (--drop <= 0) break; }
      }
      if (cacheTag === 3) {
        propMap.set(val, capturedUses ? { bg3: res.value, u: capturedUses } : ('\x03' + res.value));
      } else if (cacheTag === 4) {
        propMap.set(val, capturedUses ? { bg4: res.value, u: capturedUses } : ('\x04' + res.value));
      } else if (capturedUses || iconFilter) {
        propMap.set(val, { o: out, i: impOut, u: capturedUses || [] });
      } else {
        propMap.set(val, out);
      }
    }
    return important ? impOut : out;
  }
  if (iconFilterDecl) {
    if (prop === 'background' && val.indexOf('var(') === -1 && val.indexOf('VAR(') === -1 && !BG_PRESERVE_COLOR_KW_RE.test(val)) {
      if (propMap && propMap.size < 512) propMap.set(val, '\x06' + iconFilter);
      const imp = important ? '!important' : '';
      return ((!seen || seen.bg) ? `background-color:transparent${imp};` : '') + `filter:${iconFilter}${imp};`;
    }
    if (propMap && propMap.size < 512) propMap.set(val, iconFilterDecl);
    return important ? `filter:${iconFilter}!important;` : iconFilterDecl;
  }
  if (res.isReset) {
    const lv = val.trim().toLowerCase();
    if ((lv === 'none' || lv === 'initial') && NON_COLOR_NONE_PROPS.has(prop)) {
      if (propMap && propMap.size < 512) propMap.set(val, '');
      return '';
    }
    if (lv === 'transparent' || lv === 'none' || lv === 'initial' || lv === 'inherit' || lv === 'unset' || lv === 'currentcolor' || lv === 'revert' || lv === 'revert-layer') {
      if (prop === 'background' && lv === 'initial') {
        if (propMap && propMap.size < 512) propMap.set(val, '\x05');
        const imp = important ? '!important' : '';
        let out = '';
        if (!seen || seen.bg) out += `background-color:transparent${imp};`;
        if (!seen || seen.bgImg) { out += `background-image:none${imp};`; if (seen) seen.bgImgNone = true; }
        return out;
      }
      cacheSmall(propMap, val, '\x01' + res.value);
      if (shouldSuppressReset(prop, lv, seen)) return '';
      if (seen && (prop === 'background-image' || prop === 'background') && (lv === 'none' || lv === 'initial' || lv === 'transparent')) seen.bgImgNone = true;
      return `${prop}:${res.value}${important ? '!important' : ''};`;
    }
  }
  // Composite `background:` shorthand resets without color (e.g. Google Closure GSS `background: 0 0`,
  // `background: 0`, `background: none 0 0`, `background: transparent none`, `background: no-repeat`,
  // or image-only `background: url(...) no-repeat` which resets `background-color: transparent` per CSS Backgrounds L3!)
  if (prop === 'background' && roleOverride === 0 && val.indexOf('var(') === -1 && val.indexOf('VAR(') === -1) {
    const lv = val.trim().toLowerCase();
    if (lv && !BG_PRESERVE_COLOR_KW_RE.test(lv)) {
      const imp = important ? '!important' : '';
      if (!BG_IMAGE_FN_RE.test(lv)) {
        if (propMap && propMap.size < 512) propMap.set(val, '\x05');
        let out = '';
        if (!seen || seen.bg) out += `background-color:transparent${imp};`;
        if (!seen || seen.bgImg) { out += `background-image:none${imp};`; if (seen) seen.bgImgNone = true; }
        return out;
      }
      if (propMap && propMap.size < 512) propMap.set(val, '\x06');
      return (!seen || seen.bg) ? `background-color:transparent${imp};` : '';
    }
  }
  // Multi-token all-reset `border-color` (e.g. `border-color: transparent transparent`)
  if (prop === 'border-color' && val.indexOf(' ') !== -1) {
    const toks = splitWhitespaceTopLevel(val.trim());
    if (toks.length >= 2 && toks.length <= 4) {
      let allReset = true;
      for (let i = 0; i < toks.length; i++) {
        const lt = toks[i].toLowerCase();
        if (lt !== 'transparent' && lt !== 'currentcolor') { allReset = false; break; }
      }
      if (allReset) {
        const norm = toks.map(t => t.toLowerCase()).join(' ');
        const resetDecl = `border-color:${norm}`;
        if (propMap && propMap.size < 512) propMap.set(val, '\x02' + resetDecl);
        if (seen && !seen.border) return '';
        return `${resetDecl}${important ? '!important' : ''};`;
      }
    }
  }
  cacheSmall(propMap, val, '');
  return '';
}
