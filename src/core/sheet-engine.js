// CSSOM delta stylesheet compiler & cross-origin/inline CSS text compiler.
// Walks browser-parsed CSSStyleSheet objects or scanned CSS text and emits ONLY color-bearing
// delta rules, preserving @media/@supports/@container/@layer/@scope & CSS nesting.

import { PROP_ROLE, ROLE, isShadowVar, shadowVarName } from './constants.js';
import { parseColor, splitWhitespaceTopLevel } from './color-parse.js';
import { relativeLuminance } from './color-math.js';
import { rewriteCssValue, rewriteScrollbarColor, rewriteTextShadow, mightBeColorVarValue } from './css-value.js';
import {
  scanCssText,
  parseDimFlag,
  DF_BG_CLIP,
  DF_MASK,
  DF_SHADOW,
  DF_PAINT_ORDER,
  DF_STROKE,
  DF_FILL,
  DF_BORDER_SIDE,
  DF_BORDER_FULL,
  DF_BORDER_COLOR,
  DF_BG,
} from './css-text-parser.js';

const LONGHAND_TO_SHORTHAND = new Map([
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

const NON_COLOR_NONE_PROPS = new Set([
  'text-decoration', 'text-emphasis', 'outline', 'column-rule',
  'border', 'border-top', 'border-right', 'border-bottom', 'border-left',
  'border-block', 'border-block-start', 'border-block-end',
  'border-inline', 'border-inline-start', 'border-inline-end',
]);

const BORDER_SIDE_COLOR_PROPS = new Set([
  'border-top-color', 'border-right-color', 'border-bottom-color', 'border-left-color',
]);
const BORDER_SIDE_ALL_PROPS = new Set([
  'border-top', 'border-right', 'border-bottom', 'border-left',
  'border-top-color', 'border-right-color', 'border-bottom-color', 'border-left-color',
]);

const SVG_TEXT_HALO_SEL_RE = /(?:^|[\s>+~,(])(?:text|tspan)(?:$|[\s.#:\[>+~),])|\.(?:[a-z0-9_-]*(?:(?:text|label|chart)-?outline|halo|stroke-text)[a-z0-9_-]*)/i;
const SVG_BG_FILL_SEL_RE = /(?:highcharts-(?:plot-)?background|chart-(?:bg|background)|plot-(?:bg|background)|svg-(?:bg|background)|canvas-(?:bg|background)|diagram-(?:bg|background)|(?:^|[\s>+~,(])rect(?:\.(?:bg|background|backdrop|frame)|:first-child)\b)/i;
const MASK_ICON_VAL_RE = /\b(?:url|var)\(/i;
const ICON_BAR_SEL_RE = /(?:^|[\s>+~,(])(?:span|i|b|em)(?:$|[\s.#:\[>+~),])|::?(?:before|after)\b|(?:burger|hamburg|menu|icon|bar|line|close|cross|toggle|dot|pip|dash|handle|arrow|chevron|caret|btn|button|catalog|nav-?toggle|drawer)/i;
const ICON_VAR_INK_RE = /var\(\s*--[a-z0-9_-]*(?:icon|text|fg|foreground|ink|glyph|black|dark|primary|900|950|800|700)[a-z0-9_-]*/i;
const ICON_VAR_NON_INK_RE = /var\(\s*--[a-z0-9_-]*(?:border|grid|divider|muted|subtle|bg|background|surface|light|white|100|200|300)[a-z0-9_-]*/i;
const ELEV_SHADOW_RE = /(?:^|[,\s])-?\d*\.?\d+(?:px|rem|em)?\s+(-?\d*\.?\d+)(px|rem|em)?\s+(\d*\.?\d+)(px|rem|em)\b/gi;
const PREFERS_DARK_RE = /\(\s*prefers-color-scheme\s*:\s*dark\s*\)/i;
const PRINT_MEDIA_RE = /^(?:only\s+)?print\b/;

// Geometry bitmask matching css-text-parser.js
const G_ZERO = 1;
const G_THIN_H = 2;
const G_THIN_W = 4;
const G_SMALL_W = 8;
const G_SMALL_H = 16;
const G_WIDE_W = 32;
const G_TALL_H = 64;

function getCssomGeometryFlags(style) {
  const zero = { w: false, h: false };
  let flags = parseDimFlag(style.getPropertyValue('width'), true, zero) |
    parseDimFlag(style.getPropertyValue('height'), false, zero);
  if (zero.w && zero.h) flags |= G_ZERO;
  return flags;
}

function isThinBarGeometry(gFlags, selector) {
  if (!gFlags) return false;
  if ((gFlags & G_THIN_H) && !(gFlags & G_WIDE_W) && ((gFlags & G_SMALL_W) || ICON_BAR_SEL_RE.test(selector))) {
    return true;
  }
  return !!(gFlags & G_THIN_W) && !(gFlags & G_TALL_H) && (!!(gFlags & G_SMALL_H) || ICON_BAR_SEL_RE.test(selector));
}

function isMaskIconValue(val) {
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
  if (parseColor(trimmed)) return isDarkOpaqueInk(trimmed);
  const toks = splitWhitespaceTopLevel(trimmed);
  for (let i = 0; i < toks.length; i++) {
    if (isDarkOpaqueInk(toks[i])) return true;
  }
  return false;
}

function getPropRole(prop) {
  return PROP_ROLE.get(prop) || (prop === 'text-emphasis' ? ROLE.TEXT : 0);
}

function combineNestedSelector(parentSel, sel) {
  if (!parentSel) return sel;
  const wrapped = parentSel.indexOf(',') !== -1 ? `:is(${parentSel})` : parentSel;
  return sel.indexOf('&') !== -1 ? sel.replace(/&/g, wrapped) : `${wrapped} ${sel}`;
}

function isLightNeutral(val, minLum, maxSpread) {
  const p = parseColor(val);
  if (!p || p[3] <= 0.05) return false;
  return (Math.max(p[0], p[1], p[2]) - Math.min(p[0], p[1], p[2])) < maxSpread &&
    relativeLuminance(p[0], p[1], p[2]) > minLum;
}

function isLightOnlyColorScheme(val) {
  return !!val && /\blight\b/i.test(val) && !/\bdark\b/i.test(val);
}

function isPureWhiteBg(val) {
  const s = val.trim().toLowerCase();
  return s === '#fff' || s === '#ffffff' || s === '#fefefe' || s === '#fdfdfd' || s === 'white' ||
    s === 'rgb(255, 255, 255)' || s === 'rgb(255,255,255)' ||
    s === 'rgb(255 255 255)' || s === 'rgb(255 255 255 / 1)' ||
    s === 'rgba(255, 255, 255, 1)' || s === 'rgba(255,255,255,1)';
}

function rewriteTriangleBorderVal(val, transformer, onVarUse, opts) {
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

function hasThickOrMissingBorderWidth(val) {
  const m = val.match(/(?:^|\s)(\d*\.?\d+)(px|rem|em)\b/i);
  if (!m) return true;
  const n = parseFloat(m[1]);
  return m[2].toLowerCase() === 'px' ? n >= 4 : n >= 0.25;
}

function isPrintOnlyMedia(mediaText) {
  if (!mediaText) return false;
  const lp = mediaText.trim().toLowerCase();
  return PRINT_MEDIA_RE.test(lp) && lp.indexOf(',') === -1;
}

function isPrefersDarkMedia(mediaText) {
  return !!mediaText && PREFERS_DARK_RE.test(mediaText);
}

function hasElevatedDropShadow(val) {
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
function resolveRoleOverride(prop, val, ctx) {
  if (ctx.isTextClip && (prop === 'background-image' || prop === 'background')) {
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
  if (!seen) return;
  const c0 = prop.charCodeAt(0);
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
}

function rewriteDeclaration(prop, val, important, transformer, onVarUse, opts, roleOverride = 0, seen = null) {
  if (!val) return '';
  const role = roleOverride || getPropRole(prop);
  if (!role) return '';

  const len = val.length;
  const c0 = val.charCodeAt(0);

  // Fast path 1: single-token `var(--name)` without fallback (zero rewriteCssValue / object allocation!)
  if (
    len >= 7 &&
    (c0 === 118 || c0 === 86) &&
    val.charCodeAt(3) === 40 &&
    val.charCodeAt(len - 1) === 41 &&
    (val.charCodeAt(1) | 32) === 97 &&
    (val.charCodeAt(2) | 32) === 114 &&
    val.indexOf(',', 4) === -1 &&
    val.indexOf('(', 4) === -1 &&
    prop !== 'scrollbar-color'
  ) {
    const varName = val.slice(4, len - 1).trim();
    if (varName.charCodeAt(0) === 45 && varName.charCodeAt(1) === 45 && !isShadowVar(varName)) {
      if (onVarUse) onVarUse(varName, role === ROLE.BG_IMG ? ROLE.BG : role);
      markSeenProp(seen, prop);
      return `${prop}:var(${shadowVarName(varName, role === ROLE.BG_IMG ? ROLE.BG : role)}, var(${varName}))${important ? '!important' : ''};`;
    }
    return '';
  }

  // Fast path 2: ready-to-emit static declaration cache (1 Map lookup -> ready CSS string, 0 allocations!)
  const dCache = transformer.declCache;
  const canDeclCache =
    dCache !== undefined &&
    roleOverride === 0 &&
    len <= 180 &&
    (!opts || (!opts._thinBarShadow && !opts._hasSolidBorder)) &&
    val.indexOf('var(') === -1 &&
    val.indexOf('VAR(') === -1;
  let dKey = '';
  if (canDeclCache) {
    dKey = prop + '\0' + val;
    const hit = dCache.get(dKey);
    if (hit !== undefined) {
      if (hit === '') return '';
      if (hit.charCodeAt(0) === 1) {
        // Cached reset token (only emit if `seen` permits)
        const lv = hit.slice(1);
        if (seen) {
          if ((prop === 'background-color' || prop === 'background') && (lv === 'transparent' || lv === 'none') && !seen.bg) return '';
          if (prop === 'background-image' && lv === 'none' && !seen.bgImg) return '';
          if ((prop === 'box-shadow' || prop === '-webkit-box-shadow') && lv === 'none' && !seen.shadow) return '';
          if (prop === 'text-shadow' && lv === 'none' && !seen.textShadow) return '';
          if (prop.startsWith('border') && (lv === 'transparent' || lv === 'currentcolor') && !seen.border) return '';
          if ((prop === 'outline' || prop === 'outline-color') && lv === 'currentcolor' && !seen.border) return '';
          if (prop === 'fill' && lv === 'none' && !seen.fill) return '';
          if (prop === 'stroke' && lv === 'none' && !seen.stroke) return '';
        }
        return `${prop}:${lv}${important ? '!important' : ''};`;
      }
      markSeenProp(seen, prop);
      return important ? hit.slice(0, -1) + '!important;' : hit;
    }
  }

  const res = prop === 'scrollbar-color'
    ? rewriteScrollbarColor(val, transformer, onVarUse, opts)
    : prop === 'text-shadow'
      ? rewriteTextShadow(val, transformer, onVarUse, opts)
      : rewriteCssValue(val, role, transformer, onVarUse, opts);

  if (res.changed) {
    markSeenProp(seen, prop);
    const out = `${prop}:${res.value};`;
    if (canDeclCache) {
      if (dCache.size >= 2048) {
        let drop = 512;
        for (const k of dCache.keys()) { dCache.delete(k); if (--drop <= 0) break; }
      }
      dCache.set(dKey, out);
    }
    return important ? `${prop}:${res.value}!important;` : out;
  }
  if (res.isReset) {
    const lv = val.trim().toLowerCase();
    if (lv === 'none' && NON_COLOR_NONE_PROPS.has(prop)) {
      if (canDeclCache && dCache.size < 2048) dCache.set(dKey, '');
      return '';
    }
    if (lv === 'transparent' || lv === 'none' || lv === 'inherit' || lv === 'unset' || lv === 'currentcolor' || lv === 'revert') {
      if (canDeclCache && dCache.size < 2048) dCache.set(dKey, '\x01' + res.value);
      if (seen) {
        if ((prop === 'background-color' || prop === 'background') && (lv === 'transparent' || lv === 'none') && !seen.bg) return '';
        if (prop === 'background-image' && lv === 'none' && !seen.bgImg) return '';
        if ((prop === 'box-shadow' || prop === '-webkit-box-shadow') && lv === 'none' && !seen.shadow) return '';
        if (prop === 'text-shadow' && lv === 'none' && !seen.textShadow) return '';
        if (prop.startsWith('border') && (lv === 'transparent' || lv === 'currentcolor') && !seen.border) return '';
        if ((prop === 'outline' || prop === 'outline-color') && lv === 'currentcolor' && !seen.border) return '';
        if (prop === 'fill' && lv === 'none' && !seen.fill) return '';
        if (prop === 'stroke' && lv === 'none' && !seen.stroke) return '';
      }
      return `${prop}:${res.value}${important ? '!important' : ''};`;
    }
  }
  if (canDeclCache && dCache.size < 2048) dCache.set(dKey, '');
  return '';
}

function compileCssomStyleDecl(style, selector, wrappers, sheetId, transformer, varGraph, onVarUse, opts, seen) {
  const len = style.length;
  if (len === 0) return '';

  let hasColorOrVar = false;
  let hasBg = false;
  let hasShadow = false;
  let hasBgClip = false;
  let hasMask = false;
  let hasStroke = false;
  let hasFill = false;
  let hasPaintOrder = false;
  let hasBorderColor = false;
  let hasDim = false;
  for (let i = 0; i < len; i++) {
    const p = style[i];
    if (p.charCodeAt(0) === 45 && p.charCodeAt(1) === 45) {
      hasColorOrVar = true;
    } else if (p === 'color-scheme') {
      hasColorOrVar = true;
    } else if (getPropRole(p)) {
      hasColorOrVar = true;
      if (p === 'background-color' || p === 'background' || p === 'background-image') hasBg = true;
      else if (p === 'box-shadow' || p === '-webkit-box-shadow') hasShadow = true;
      else if (p === 'stroke') hasStroke = true;
      else if (p === 'fill') hasFill = true;
      else if (BORDER_SIDE_COLOR_PROPS.has(p)) hasBorderColor = true;
    } else if (p === 'width' || p === 'height') {
      hasDim = true;
    } else if (p === 'background-clip' || p === '-webkit-background-clip') {
      hasBgClip = true;
    } else if (p === 'mask-image' || p === '-webkit-mask-image' || p === 'mask' || p === '-webkit-mask') {
      hasMask = true;
    } else if (p === 'paint-order') {
      hasPaintOrder = true;
    }
  }
  if (!hasColorOrVar) return '';

  const isTextClip = hasBgClip &&
    (style.getPropertyValue('background-clip') || style.getPropertyValue('-webkit-background-clip') || '').trim().toLowerCase() === 'text';
  const rawShadow = hasShadow && hasBg
    ? (style.getPropertyValue('box-shadow') || style.getPropertyValue('-webkit-box-shadow'))
    : '';
  const elevateWhite = !isTextClip && !!transformer.elevatedCss && !!rawShadow && hasElevatedDropShadow(rawShadow);
  const paintOrder = hasPaintOrder ? (style.getPropertyValue('paint-order') || '').trim().toLowerCase() : '';
  const rawStroke = hasStroke ? style.getPropertyValue('stroke') : '';
  const rawFill = hasFill ? style.getPropertyValue('fill') : '';
  const isSvgTextHaloRule = (hasStroke || hasFill) && (
    paintOrder.indexOf('stroke') !== -1 ||
    SVG_TEXT_HALO_SEL_RE.test(selector) ||
    (!!rawStroke && !!rawFill && isLightNeutral(rawStroke, 0.85, 24) && isLightNeutral(rawFill, 0.85, 24))
  );
  const hasLightSvgStrokeHalo = isSvgTextHaloRule && !!rawStroke && isLightNeutral(rawStroke, 0.65, 36);
  const isSvgBgFillSel = hasFill && SVG_BG_FILL_SEL_RE.test(selector);
  const gFlags = hasDim && (hasBg || hasBorderColor || hasShadow || hasMask) ? getCssomGeometryFlags(style) : 0;
  const isZeroBox = !!(gFlags & G_ZERO);
  const isSmallIconBox = !!(gFlags & G_SMALL_W) && !!(gFlags & G_SMALL_H);
  const isThinBarRule = hasDim && (hasBg || hasShadow) && isThinBarGeometry(gFlags, selector);
  const isMaskIconRule = hasMask && hasBg && (
    isMaskIconValue(style.getPropertyValue('mask-image')) ||
    isMaskIconValue(style.getPropertyValue('-webkit-mask-image')) ||
    isMaskIconValue(style.getPropertyValue('mask')) ||
    isMaskIconValue(style.getPropertyValue('-webkit-mask'))
  );

  let isTriangleBorder = false;
  let isPartialIconBorder = false;
  let hasSolidAllSidesBorder = false;
  if (hasBorderColor) {
    const sideVals = [
      style.getPropertyValue('border-top-color'),
      style.getPropertyValue('border-right-color'),
      style.getPropertyValue('border-bottom-color'),
      style.getPropertyValue('border-left-color'),
    ];
    let transpSides = 0, solidSides = 0, solidSideIdx = -1;
    for (let s = 0; s < 4; s++) {
      const sv = sideVals[s];
      if (!sv || sv === 'initial') continue;
      if (sv.trim().toLowerCase() === 'transparent') transpSides++;
      else { solidSides++; solidSideIdx = s; }
    }
    if (solidSides === 4) {
      const st = style.getPropertyValue('border-top-style');
      if (st && st !== 'none' && st !== 'hidden') hasSolidAllSidesBorder = true;
    }
    if (solidSides >= 1 && transpSides >= 1 && isZeroBox) {
      isTriangleBorder = true;
    } else if (solidSides === 1 && transpSides >= 2) {
      const wProps = ['border-top-width', 'border-right-width', 'border-bottom-width', 'border-left-width'];
      const sw = style.getPropertyValue(wProps[solidSideIdx]);
      if (!sw || sw === 'initial' || hasThickOrMissingBorderWidth(sw)) isTriangleBorder = true;
    }
    if (!isTriangleBorder && isSmallIconBox && solidSides >= 1) {
      const hasDoubleBorder = solidSides > 2 && (
        style.getPropertyValue('border-top-style') === 'double' ||
        style.getPropertyValue('border-right-style') === 'double' ||
        style.getPropertyValue('border-bottom-style') === 'double' ||
        style.getPropertyValue('border-left-style') === 'double'
      );
      isPartialIconBorder = solidSides <= 2 || hasDoubleBorder;
    }
  }

  const needsRoleCtx = isTextClip || isMaskIconRule || isThinBarRule || isSmallIconBox || isPartialIconBorder || hasStroke || hasFill;
  const roleCtx = needsRoleCtx ? {
    isTextClip, isMaskIconRule, isThinBarRule, isSmallIconBox, isPartialIconBorder,
    hasLightSvgStrokeHalo, isSvgBgFillSel, gFlags, isCssText: false,
  } : null;
  const shadowOpts = (isThinBarRule || hasSolidAllSidesBorder)
    ? (opts ? { ...opts, _thinBarShadow: isThinBarRule, _hasSolidBorder: hasSolidAllSidesBorder } : { _thinBarShadow: isThinBarRule, _hasSolidBorder: hasSolidAllSidesBorder })
    : opts;

  let body = '';
  let pendingShorthands = null;
  let sawBgColorInitial = false;
  let sawBgImageInitial = false;
  let bgImp = false;
  let btc = null, brc = null, bbc = null, blc = null;

  for (let i = 0; i < len; i++) {
    const prop = style[i];
    if (prop.charCodeAt(0) === 45 && prop.charCodeAt(1) === 45) {
      if (varGraph && !isShadowVar(prop)) {
        const val = style.getPropertyValue(prop);
        if (val && mightBeColorVarValue(val)) {
          varGraph.addDef(sheetId, selector, wrappers, prop, val.trim(), style.getPropertyPriority(prop) === 'important');
        }
      }
      continue;
    }

    if (prop === 'color-scheme') {
      if (isLightOnlyColorScheme(style.getPropertyValue(prop))) {
        body += `color-scheme:dark${style.getPropertyPriority(prop) === 'important' ? '!important' : ''};`;
      }
      continue;
    }

    if (!getPropRole(prop)) continue;

    const val = style.getPropertyValue(prop);
    const imp = style.getPropertyPriority(prop) === 'important';
    if (val === '') {
      const sh = LONGHAND_TO_SHORTHAND.get(prop);
      if (sh) {
        if (!pendingShorthands) pendingShorthands = new Map();
        pendingShorthands.set(sh, !!pendingShorthands.get(sh) || imp);
      }
      continue;
    }

    if (prop === 'background-color' && val === 'initial') {
      sawBgColorInitial = true;
      bgImp = imp;
      continue;
    }
    if (prop === 'background-image' && (val === 'initial' || val === 'none')) {
      sawBgImageInitial = true;
      bgImp = bgImp || imp;
      if (val === 'none' && seen && seen.bgImg) body += `background-image:none${imp ? '!important' : ''};`;
      continue;
    }

    if (val === 'currentcolor' || val === 'currentColor') {
      if (prop.startsWith('border-') && prop.endsWith('-color')) {
        const side = prop.slice(0, -6);
        const st = style.getPropertyValue(side + '-style');
        if (st === 'none' || st === 'hidden' || style.getPropertyValue(side + '-width') === '0px') continue;
      } else if (prop === 'outline-color') {
        if (style.getPropertyValue('outline-style') === 'none' || style.getPropertyValue('outline-width') === '0px') continue;
      } else if (prop === 'column-rule-color') {
        const st = style.getPropertyValue('column-rule-style');
        if (st === 'none' || st === 'hidden' || style.getPropertyValue('column-rule-width') === '0px') continue;
      } else if (prop === 'text-decoration-color') {
        if (style.getPropertyValue('text-decoration-line') === 'none') continue;
      }
    }

    if (elevateWhite && prop === 'background-color' && isPureWhiteBg(val)) {
      if (seen) seen.bg = true;
      body += `background-color:${transformer.elevatedCss}${imp ? '!important' : ''};`;
      continue;
    }

    if (isTriangleBorder && BORDER_SIDE_COLOR_PROPS.has(prop) && val.trim().toLowerCase() !== 'transparent') {
      const triVal = rewriteTriangleBorderVal(val, transformer, onVarUse, opts);
      if (triVal) {
        if (seen) seen.border = true;
        const declVal = `${triVal}${imp ? '!important' : ''};`;
        if (prop === 'border-top-color') btc = declVal;
        else if (prop === 'border-right-color') brc = declVal;
        else if (prop === 'border-bottom-color') bbc = declVal;
        else blc = declVal;
        continue;
      }
    }

    const roleOverride = roleCtx ? resolveRoleOverride(prop, val, roleCtx) : 0;
    const declOpts = (prop === 'box-shadow' || prop === '-webkit-box-shadow') ? shadowOpts : opts;
    const decl = rewriteDeclaration(prop, val, imp, transformer, onVarUse, declOpts, roleOverride, seen);
    if (!decl) continue;
    if (prop === 'border-top-color') btc = decl.slice(17);
    else if (prop === 'border-right-color') brc = decl.slice(19);
    else if (prop === 'border-bottom-color') bbc = decl.slice(20);
    else if (prop === 'border-left-color') blc = decl.slice(18);
    else body += decl;
  }

  if (btc !== null && btc === brc && btc === bbc && btc === blc) {
    body += 'border-color:' + btc;
  } else {
    if (btc !== null) body += 'border-top-color:' + btc;
    if (brc !== null) body += 'border-right-color:' + brc;
    if (bbc !== null) body += 'border-bottom-color:' + bbc;
    if (blc !== null) body += 'border-left-color:' + blc;
  }

  if (sawBgColorInitial && sawBgImageInitial) {
    const rawBg = style.getPropertyValue('background');
    if (rawBg === 'none' || rawBg === '0px 0px' || rawBg === '0% 0%' || rawBg === 'transparent') {
      if (!seen || seen.bg) body += `background-color:transparent${bgImp ? '!important' : ''};`;
      if (!seen || seen.bgImg) body += `background-image:none${bgImp ? '!important' : ''};`;
    }
  } else if (sawBgColorInitial && (!seen || seen.bg)) {
    const bgImgVal = style.getPropertyValue('background-image');
    if (bgImgVal && bgImgVal !== 'initial' && bgImgVal !== 'none') {
      body += `background-color:transparent${bgImp ? '!important' : ''};`;
    }
  }

  if (pendingShorthands) {
    const tryCollapse = (keys, shA, shB) => {
      for (let k = 0; k < keys.length; k++) if (!pendingShorthands.has(keys[k])) return;
      const bImp = !!pendingShorthands.get(keys[0]) || style.getPropertyPriority(shA) === 'important';
      const vA = style.getPropertyValue(shA);
      const vB = !vA ? style.getPropertyValue(shB) : '';
      if (vA && vA.indexOf('var(') !== -1) {
        body += rewriteDeclaration(shA, vA, bImp, transformer, onVarUse, opts, 0, seen);
        for (let k = 0; k < keys.length; k++) pendingShorthands.delete(keys[k]);
      } else if (vB && vB.indexOf('var(') !== -1) {
        body += rewriteDeclaration(shB, vB, bImp, transformer, onVarUse, opts, 0, seen);
        for (let k = 0; k < keys.length; k++) pendingShorthands.delete(keys[k]);
      }
    };
    tryCollapse(['border-top', 'border-right', 'border-bottom', 'border-left'], 'border', 'border-color');
    tryCollapse(['border-block-start', 'border-block-end'], 'border-block', 'border-block-color');
    tryCollapse(['border-inline-start', 'border-inline-end'], 'border-inline', 'border-inline-color');

    for (const [sh, savedImp] of pendingShorthands) {
      const shVal = style.getPropertyValue(sh);
      if (shVal && shVal.indexOf('var(') !== -1) {
        const imp = savedImp || style.getPropertyPriority(sh) === 'important' ||
          (sh === 'background' && style.getPropertyPriority('background-color') === 'important');
        let roleOverride = isTextClip && sh === 'background' ? ROLE.TEXT : 0;
        if (!roleOverride && sh === 'background' && (
          (isMaskIconRule && !(gFlags & (G_WIDE_W | G_TALL_H))) ||
          (isThinBarRule && (isSmallIconBox || (ICON_VAR_INK_RE.test(shVal) && !ICON_VAR_NON_INK_RE.test(shVal))))
        )) {
          roleOverride = ROLE.TEXT;
        }
        body += rewriteDeclaration(sh, shVal, imp, transformer, onVarUse, opts, roleOverride, seen);
      }
    }
  }

  return body;
}

/**
 * Compile a live accessible CSSStyleSheet via direct CSSOM traversal.
 */
export function compileCssomSheet(sheet, sheetId, transformer, varGraph, opts = null, startRuleIdx = 0) {
  const rules = sheet.cssRules;
  const crossOriginImports = [];
  const layerStatements = [];
  const stats = { totalRules: 0, rewrittenRules: 0, skippedRules: 0, ruleCount: rules.length };
  const onVarUse = varGraph ? (name, role) => varGraph.addUse(name, role) : null;
  const seen = (opts && opts.seen) || {
    bg: startRuleIdx > 0, bgImg: startRuleIdx > 0, shadow: startRuleIdx > 0,
    textShadow: startRuleIdx > 0, border: startRuleIdx > 0, fill: startRuleIdx > 0, stroke: startRuleIdx > 0,
  };
  const out = [];

  function walkWrapped(ruleList, hdr, wrappers, parentSel) {
    const prevLen = out.length;
    walkList(ruleList, [...wrappers, hdr], parentSel, 0);
    if (out.length > prevLen) {
      out.push(`${hdr}{${out.splice(prevLen).join('')}}`);
    }
  }

  function walkList(ruleList, wrappers, parentSel, fromIdx = 0) {
    for (let i = fromIdx, n = ruleList.length; i < n; i++) {
      const rule = ruleList[i];
      const t = rule.type;

      if (t === 1) {
        stats.totalRules++;
        const sel = rule.selectorText;
        if (!sel) { stats.skippedRules++; continue; }
        const fullSel = combineNestedSelector(parentSel, sel);
        const body = compileCssomStyleDecl(rule.style, fullSel, wrappers, sheetId, transformer, varGraph, onVarUse, opts, seen);

        let nestedOut = '';
        if (rule.cssRules && rule.cssRules.length > 0) {
          const prevLen = out.length;
          walkList(rule.cssRules, wrappers, fullSel, 0);
          if (out.length > prevLen) nestedOut = out.splice(prevLen).join('');
        }

        if (body || nestedOut) {
          stats.rewrittenRules++;
          out.push(`${sel}{${body}${nestedOut}}`);
        } else {
          stats.skippedRules++;
        }
        continue;
      }

      if (t === 5 || t === 6 || t === 7 || t === 8 || t === 10 || t === 11) continue;
      const ctor = rule.constructor ? rule.constructor.name : '';
      if (ctor === 'CSSPropertyRule' || ctor === 'CSSCounterStyleRule' ||
          ctor === 'CSSFontFeatureValuesRule' || ctor === 'CSSPositionTryRule') continue;

      if (t === 4 || ctor === 'CSSMediaRule') {
        const cond = rule.conditionText || (rule.media ? rule.media.mediaText : '');
        if (!isPrintOnlyMedia(cond) && !isPrefersDarkMedia(cond)) {
          walkWrapped(rule.cssRules, `@media ${cond}`, wrappers, parentSel);
        }
        continue;
      }

      if (t === 12 || ctor === 'CSSSupportsRule') {
        walkWrapped(rule.cssRules, `@supports ${rule.conditionText}`, wrappers, parentSel);
        continue;
      }

      if (t === 3 || ctor === 'CSSImportRule') {
        const media = rule.media ? rule.media.mediaText : '';
        if (isPrintOnlyMedia(media) || isPrefersDarkMedia(media)) continue;
        const nextWrappers = [...wrappers];
        if (rule.layerName !== null && rule.layerName !== undefined) {
          nextWrappers.push(rule.layerName ? `@layer ${rule.layerName}` : '@layer');
        }
        if (rule.supportsText) nextWrappers.push(`@supports ${rule.supportsText}`);
        if (media && media !== 'all') nextWrappers.push(`@media ${media}`);
        try {
          if (rule.styleSheet && rule.styleSheet.cssRules) {
            const prevLen = out.length;
            walkList(rule.styleSheet.cssRules, nextWrappers, parentSel, 0);
            if (out.length > prevLen) {
              let block = out.splice(prevLen).join('');
              for (let w = nextWrappers.length - 1; w >= wrappers.length; w--) {
                block = `${nextWrappers[w]}{${block}}`;
              }
              out.push(block);
            }
          } else if (rule.href) {
            let abs = rule.href;
            try { abs = new URL(rule.href, sheet.href || undefined).href; } catch {}
            crossOriginImports.push({ url: abs, wrappers: nextWrappers });
          }
        } catch {
          if (rule.href) {
            let abs = rule.href;
            try { abs = new URL(rule.href, sheet.href || undefined).href; } catch {}
            crossOriginImports.push({ url: abs, wrappers: nextWrappers });
          }
        }
        continue;
      }

      if (ctor === 'CSSLayerStatementRule' || Array.isArray(rule.nameList)) {
        if (rule.nameList && rule.nameList.length > 0) {
          layerStatements.push(`@layer ${rule.nameList.join(', ')};`);
        }
        continue;
      }

      if (ctor === 'CSSLayerBlockRule') {
        walkWrapped(rule.cssRules, rule.name ? `@layer ${rule.name}` : '@layer', wrappers, parentSel);
        continue;
      }

      if (ctor === 'CSSContainerRule') {
        const cond = rule.conditionText || '';
        const cname = rule.containerName || '';
        const hdr = cname && !cond.startsWith(cname) ? `@container ${cname} ${cond}` : `@container ${cond}`;
        walkWrapped(rule.cssRules, hdr, wrappers, parentSel);
        continue;
      }

      if (ctor === 'CSSScopeRule') {
        const start = rule.start ? `(${rule.start})` : '';
        const end = rule.end ? ` to (${rule.end})` : '';
        walkWrapped(rule.cssRules, `@scope ${start}${end}`.trim(), wrappers, parentSel);
        continue;
      }

      if (ctor === 'CSSStartingStyleRule' && rule.cssRules) {
        walkWrapped(rule.cssRules, '@starting-style', wrappers, parentSel);
        continue;
      }

      if ((ctor === 'CSSNestedDeclarations' || (t === 0 && !rule.selectorText && !rule.cssRules && rule.style)) && rule.style && parentSel) {
        const body = compileCssomStyleDecl(rule.style, parentSel, wrappers, sheetId, transformer, varGraph, onVarUse, opts, seen);
        if (body) out.push(body);
      }
    }
  }

  const sheetMedia = sheet.media ? sheet.media.mediaText : '';
  if (isPrintOnlyMedia(sheetMedia) || isPrefersDarkMedia(sheetMedia)) {
    return { css: '', layerStatements: [], crossOriginImports: [], stats };
  }
  const initWrappers = sheetMedia && sheetMedia !== 'all' && sheetMedia !== 'screen' ? [`@media ${sheetMedia}`] : [];
  walkList(rules, initWrappers, '', startRuleIdx);

  let css = out.join('\n');
  if (css && initWrappers.length > 0) css = `${initWrappers[0]}{\n${css}\n}`;
  if (layerStatements.length > 0 && startRuleIdx === 0) {
    css = layerStatements.join('\n') + (css ? '\n' + css : '');
  }
  return { css, rules: out, layerStatements, crossOriginImports, stats };
}

/**
 * Compile raw CSS text (or a pre-scanned `scanCssText()` object for instant live re-theming).
 */
export function compileCssText(cssText, sheetId, transformer, varGraph, opts = null, baseHref = '', preScanned = null) {
  const scanned = preScanned || scanCssText(cssText);
  const onVarUse = varGraph ? (name, role) => varGraph.addUse(name, role) : null;
  const seen = (opts && opts.seen) || { bg: false, bgImg: false, shadow: false, textShadow: false, border: false, fill: false, stroke: false };
  const stats = { totalRules: 0, rewrittenRules: 0, skippedRules: 0 };

  function emitDecls(decls, fullSel, wrappers, gFlags = 0, dFlags = -1) {
    const nDecls = decls.length;
    if (nDecls === 0) return '';

    // Fast path (~95%+ of rules!): skip pre-scan when no geometry/mask/bg-clip/SVG/border-triangle/shadow-border interaction exists!
    const hasShadowAndBg = (dFlags & (DF_SHADOW | DF_BG)) === (DF_SHADOW | DF_BG);
    const hasShadowAndBorder = (dFlags & DF_SHADOW) !== 0 && (dFlags & (DF_BORDER_SIDE | DF_BORDER_FULL)) !== 0;
    const hasMultiBorderOrGeo = (dFlags & DF_BORDER_SIDE) !== 0 && (gFlags !== 0 || nDecls >= 3);
    const needsComplex =
      dFlags === -1 ||
      gFlags !== 0 ||
      (dFlags & (DF_BG_CLIP | DF_MASK | DF_PAINT_ORDER | DF_STROKE | DF_FILL | DF_BORDER_COLOR)) !== 0 ||
      hasShadowAndBorder ||
      hasMultiBorderOrGeo;

    if (!needsComplex) {
      let elevateWhite = false;
      if (hasShadowAndBg && transformer.elevatedCss) {
        // Only check elevated drop shadow if rule actually contains a pure-white background!
        let hasWhiteBg = false;
        let shadowVal = '';
        for (let i = 0; i < nDecls; i++) {
          const p = decls[i][0];
          if ((p === 'background-color' || p === 'background') && isPureWhiteBg(decls[i][1])) hasWhiteBg = true;
          else if (p === 'box-shadow' || p === '-webkit-box-shadow') shadowVal = decls[i][1];
        }
        if (hasWhiteBg && shadowVal && hasElevatedDropShadow(shadowVal)) elevateWhite = true;
      }
      let body = '';
      for (let i = 0; i < nDecls; i++) {
        const d = decls[i];
        const prop = d[0];
        if (prop.charCodeAt(0) === 45 && prop.charCodeAt(1) === 45) {
          if (varGraph && !isShadowVar(prop)) varGraph.addDef(sheetId, fullSel, wrappers, prop, d[1], d[2]);
          continue;
        }
        if (prop === 'color-scheme') {
          if (isLightOnlyColorScheme(d[1])) body += `color-scheme:dark${d[2] ? '!important' : ''};`;
          continue;
        }
        if (elevateWhite && (prop === 'background-color' || prop === 'background') && isPureWhiteBg(d[1])) {
          seen.bg = true;
          body += `${prop}:${transformer.elevatedCss}${d[2] ? '!important' : ''};`;
          continue;
        }
        body += rewriteDeclaration(prop, d[1], d[2], transformer, onVarUse, opts, 0, seen);
      }
      return body;
    }

    let isTextClip = false;
    let hasShadow = false;
    let hasPaintOrderStroke = false;
    let isMaskIconRule = false;
    let rawStrokeVal = '';
    let rawFillVal = '';
    let transpBorderSides = 0;
    let solidBorderSides = 0;
    let solidBorderVal = '';
    let hasDoubleBorder = false;
    let hasFullBorderDecl = false;

    for (let i = 0; i < nDecls; i++) {
      const p = decls[i][0];
      const v = decls[i][1];
      if ((p === 'background-clip' || p === '-webkit-background-clip') && v === 'text') {
        isTextClip = true;
      } else if (p === '_mask-icon') {
        isMaskIconRule = true;
      } else if ((p === 'box-shadow' || p === '-webkit-box-shadow') && hasElevatedDropShadow(v)) {
        hasShadow = true;
      } else if (p === 'paint-order' && v.indexOf('stroke') !== -1) {
        hasPaintOrderStroke = true;
      } else if (p === 'stroke') {
        rawStrokeVal = v;
      } else if (p === 'fill') {
        rawFillVal = v;
      } else if (BORDER_SIDE_ALL_PROPS.has(p)) {
        if (/\bdouble\b/i.test(v)) hasDoubleBorder = true;
        if (/\btransparent\b/i.test(v)) transpBorderSides++;
        else if (!/^\s*none\s*$/i.test(v)) { solidBorderSides++; solidBorderVal = v; }
      } else if (p === 'border') {
        if (/\btransparent\b/i.test(v)) transpBorderSides += 3;
        else if (!/^\s*(?:none|0(?:px)?)\s*$/i.test(v) && !/\bnone\b/i.test(v)) hasFullBorderDecl = true;
      }
    }

    const isZeroBox = !!(gFlags & G_ZERO);
    const isSmallIconBox = !!(gFlags & G_SMALL_W) && !!(gFlags & G_SMALL_H);
    const isThinBarRule = isThinBarGeometry(gFlags, fullSel);
    const elevateWhite = !isTextClip && !isMaskIconRule && !isThinBarRule && hasShadow && !!transformer.elevatedCss;
    const hasSvgPaint = !!rawStrokeVal || !!rawFillVal;
    const isSvgTextHaloRule = hasSvgPaint && (
      hasPaintOrderStroke ||
      SVG_TEXT_HALO_SEL_RE.test(fullSel) ||
      (!!rawStrokeVal && !!rawFillVal && isLightNeutral(rawStrokeVal, 0.85, 24) && isLightNeutral(rawFillVal, 0.85, 24))
    );
    const hasLightSvgStrokeHalo = isSvgTextHaloRule && !!rawStrokeVal && isLightNeutral(rawStrokeVal, 0.65, 36);
    const isSvgBgFillSel = !!rawFillVal && SVG_BG_FILL_SEL_RE.test(fullSel);
    const isTriangleRule =
      (isZeroBox && solidBorderSides >= 1 && transpBorderSides >= 1) ||
      (solidBorderSides === 1 && transpBorderSides >= 2 && hasThickOrMissingBorderWidth(solidBorderVal));
    const isPartialIconBorder = !isTriangleRule && isSmallIconBox && solidBorderSides >= 1 && (solidBorderSides <= 2 || hasDoubleBorder);
    const hasSolidAllSidesBorder = hasFullBorderDecl || solidBorderSides >= 4;
    const needsRoleCtx = isTextClip || isMaskIconRule || isThinBarRule || isSmallIconBox || isPartialIconBorder || hasSvgPaint;
    const roleCtx = needsRoleCtx ? {
      isTextClip, isMaskIconRule, isThinBarRule, isSmallIconBox, isPartialIconBorder,
      hasLightSvgStrokeHalo, isSvgBgFillSel, gFlags, isCssText: true,
    } : null;
    const shadowOpts = (isThinBarRule || hasSolidAllSidesBorder)
      ? (opts ? { ...opts, _thinBarShadow: isThinBarRule, _hasSolidBorder: hasSolidAllSidesBorder } : { _thinBarShadow: isThinBarRule, _hasSolidBorder: hasSolidAllSidesBorder })
      : opts;

    let body = '';
    for (let i = 0; i < nDecls; i++) {
      const [prop, val, imp] = decls[i];
      if (prop === 'background-clip' || prop === '-webkit-background-clip' || prop === 'paint-order' || prop === '_mask-icon') continue;
      if (prop === 'color-scheme') {
        if (isLightOnlyColorScheme(val)) body += `color-scheme:dark${imp ? '!important' : ''};`;
        continue;
      }
      if (prop.charCodeAt(0) === 45 && prop.charCodeAt(1) === 45) {
        if (varGraph && !isShadowVar(prop)) varGraph.addDef(sheetId, fullSel, wrappers, prop, val, imp);
        continue;
      }
      if (elevateWhite && (prop === 'background-color' || prop === 'background') && isPureWhiteBg(val)) {
        seen.bg = true;
        body += `${prop}:${transformer.elevatedCss}${imp ? '!important' : ''};`;
        continue;
      }
      if (prop === 'border-color') {
        const toks = splitWhitespaceTopLevel(val.trim());
        if (toks.length >= 3) {
          let tCnt = 0;
          for (let t = 0; t < toks.length; t++) if (toks[t].toLowerCase() === 'transparent') tCnt++;
          if (tCnt >= 2 && tCnt < toks.length) {
            const triVal = rewriteTriangleBorderVal(val, transformer, onVarUse, opts);
            if (triVal) {
              seen.border = true;
              body += `border-color:${triVal}${imp ? '!important' : ''};`;
              continue;
            }
          }
        }
      }
      if (isTriangleRule && BORDER_SIDE_ALL_PROPS.has(prop) && !/\btransparent\b/i.test(val)) {
        const triVal = rewriteTriangleBorderVal(val, transformer, onVarUse, opts);
        if (triVal) {
          seen.border = true;
          body += `${prop}:${triVal}${imp ? '!important' : ''};`;
          continue;
        }
      }
      const roleOverride = roleCtx ? resolveRoleOverride(prop, val, roleCtx) : 0;
      const declOpts = (prop === 'box-shadow' || prop === '-webkit-box-shadow') ? shadowOpts : opts;
      body += rewriteDeclaration(prop, val, imp, transformer, onVarUse, declOpts, roleOverride, seen);
    }
    return body;
  }

  function emitNodes(nodes, wrappers, parentSel) {
    const parts = [];
    for (let i = 0; i < nodes.length; i++) {
      const node = nodes[i];
      if (node.t === 'd') {
        const body = emitDecls(node.d, parentSel, wrappers, 0, node.f ?? 0);
        if (body) parts.push(body);
        continue;
      }
      if (node.t === 'r') {
        stats.totalRules++;
        const fullSel = combineNestedSelector(parentSel, node.s);
        const body = emitDecls(node.d, fullSel, wrappers, node.g || 0, node.f ?? 0);
        const childCss = node.c ? emitNodes(node.c, wrappers, fullSel) : '';
        if (body || childCss) {
          stats.rewrittenRules++;
          parts.push(`${node.s}{${body}${childCss}}`);
        } else {
          stats.skippedRules++;
        }
        continue;
      }
      if (node.t === 'a') {
        if (node.name === 'media' && isPrefersDarkMedia(node.prelude)) continue;
        const inner = emitNodes(node.c, [...wrappers, node.h], parentSel);
        if (inner) parts.push(`${node.h}{${inner}}`);
      }
    }
    return parts.join('\n');
  }

  let css = emitNodes(scanned.nodes, [], '');
  if (scanned.layerStatements.length > 0) {
    css = scanned.layerStatements.join('\n') + (css ? '\n' + css : '');
  }

  const crossOriginImports = [];
  for (let i = 0; i < scanned.imports.length; i++) {
    const imp = scanned.imports[i];
    if (isPrefersDarkMedia(imp.media)) continue;
    let abs = imp.url;
    try { abs = new URL(imp.url, baseHref || undefined).href; } catch {}
    const wrappers = imp.media && !/^\s*all\s*$/i.test(imp.media) ? [`@media ${imp.media}`] : [];
    crossOriginImports.push({ url: abs, wrappers });
  }

  return { css, scanned, layerStatements: scanned.layerStatements, crossOriginImports, stats };
}

/**
 * Build on-demand overlay CSS rules for inverted monochrome controls (`data-dl-inv-ctrl="1"`)
 * and dark ink over bright artwork (`data-dl-on-light="1"`). Kept separate from `baseSheet` at runtime
 * so Blink/Gecko never evaluate universal `*` descendant rules on pages without marked controls/cards!
 */
export function buildOverlayCss(transformer, smartIcons = true) {
  const invBg = transformer.invertedBgCss || '#d6d8da';
  const invFg = transformer.invertedTextCss || '#111315';
  let css =
    `[data-dl-inv-ctrl="1"]{background-color:${invBg}!important;color:${invFg}!important;border-color:${invBg}!important;}` +
    `[data-dl-inv-ctrl="1"] :where(*:not(img):not(video):not(canvas):not(svg *):not([data-dl-keep-color="1"])){color:${invFg}!important;}` +
    `[data-dl-inv-ctrl="1"] :where(svg:not([data-dl-inv="1"])){color:${invFg}!important;}` +
    `[data-dl-inv-ctrl="1"] svg:not([fill="none"]) :where(path,rect,circle,polygon,text,tspan):not([fill="none"]):not(g[fill="none"] *),[data-dl-inv-ctrl="1"] svg :where(text,tspan):not([fill="none"]){fill:${invFg}!important;}` +
    `[data-dl-inv-ctrl="1"] svg[stroke]:not([stroke="none"]),[data-dl-inv-ctrl="1"] svg :where(path,line,polyline,polygon,rect,circle,text,tspan)[stroke]:not([stroke="none"]){stroke:${invFg}!important;}` +
    `[data-dl-on-light="1"]{color:${invFg}!important;text-shadow:none!important;}` +
    `[data-dl-on-light="1"] :where(*:not(img):not(video):not(canvas):not(svg *):not([data-dl-keep-color="1"])){color:${invFg}!important;}` +
    `[data-dl-on-light="1"] :where(svg),svg[data-dl-on-light="1"]{color:${invFg}!important;}` +
    `svg[data-dl-on-light="1"]:not([fill="none"]) :where(path,rect,circle,polygon,ellipse,polyline,line,text,tspan):not([fill="none"]):not(g[fill="none"] *),[data-dl-on-light="1"] svg:not([fill="none"]) :where(path,rect,circle,polygon,ellipse,polyline,line,text,tspan):not([fill="none"]):not(g[fill="none"] *),svg[data-dl-on-light="1"] :where(text,tspan):not([fill="none"]),[data-dl-on-light="1"] svg :where(text,tspan):not([fill="none"]){fill:${invFg}!important;}` +
    `svg[data-dl-on-light="1"][stroke]:not([stroke="none"]),svg[data-dl-on-light="1"] :where(path,line,polyline,polygon,rect,circle,text,tspan)[stroke]:not([stroke="none"]),[data-dl-on-light="1"] svg[stroke]:not([stroke="none"]),[data-dl-on-light="1"] svg :where(path,line,polyline,polygon,rect,circle,text,tspan)[stroke]:not([stroke="none"]){stroke:${invFg}!important;}`;
  if (smartIcons) {
    css += `\n[data-dl-inv-ctrl="1"] [data-dl-inv="1"],[data-dl-on-light="1"] [data-dl-inv="1"],[data-dl-inv="1"][data-dl-on-light="1"]{filter:none!important;}`;
  }
  return css;
}

/**
 * Build zero-specificity `:where(...)` base stylesheet so unstyled HTML elements get crisp dark defaults.
 */
export function buildBaseCss(transformer, theme, siteFixCss = '', customCss = '', includeOverlay = true) {
  const bg = transformer.bgCss;
  const text = transformer.textCss;
  const surface = transformer.surfaceCss;
  const elevated = transformer.elevatedCss || surface;
  const border = transformer.borderCss;
  const link = transformer.linkCss;
  const visited = transformer.visitedCss;
  const muted = transformer.transformCss('#767676', ROLE.TEXT);
  const placeholder = transformer.transformCss('#888888', ROLE.TEXT);
  const markBg = transformer.transformCss('#fef08a', ROLE.BG);
  const selBg = transformer.transformCss('#1d4ed8', ROLE.BG) || '#264f78';
  const dim = Math.max(50, Math.min(100, Number(theme.imageDim ?? 100)));

  let css =
    `:root{color-scheme:dark!important;background-color:${bg};color:${text};}` +
    `:where(html,body){color-scheme:dark;background-color:${bg};color:${text};}` +
    `:where(a:any-link){color:${link};}` +
    `:where(a:visited){color:${visited};}` +
    `:where(input,textarea,select,button){color-scheme:dark;background-color:${surface};color:${text};border-color:${border};caret-color:${text};}` +
    `:where(input:disabled,textarea:disabled,select:disabled,button:disabled){color:${muted};opacity:0.72;}` +
    `:where(input::placeholder,textarea::placeholder){color:${placeholder};}` +
    `:where(input:-webkit-autofill,textarea:-webkit-autofill,select:-webkit-autofill,input:autofill,textarea:autofill,select:autofill){box-shadow:0 0 0 1000px ${surface} inset!important;-webkit-text-fill-color:${text}!important;caret-color:${text}!important;}` +
    `:where(option,optgroup){color-scheme:dark;background-color:${elevated};color:${text};}` +
    `:where(hr,fieldset,blockquote,table,thead,tbody,tfoot,tr,th,td,kbd){border-color:${border};}` +
    `:where(hr){color:${border};}` +
    `:where(th){background-color:${surface};}` +
    `:where(code,pre,kbd,samp){background-color:${surface};color:${text};}` +
    `:where(pre>code){background-color:transparent;}` +
    `:where(mark){background-color:${markBg};color:${text};}` +
    `:where(dialog,[popover],[role="menu"],[role="listbox"],[role="dialog"]){background-color:${elevated};color:${text};border-color:${border};}` +
    `:where(dialog::backdrop,[popover]::backdrop){background-color:rgba(0,0,0,0.62);}` +
    `:where(::selection){background-color:${selBg};color:#f0f4f8;}` +
    `:where(svg:not([fill]),mjx-container svg,.MathJax_SVG svg){color:inherit;}` +
    `:where(.highcharts-text-outline){fill:${bg};stroke:${bg};}` +
    `:where(.highcharts-background,.highcharts-plot-background){fill:${bg};}` +
    `[data-dl-pseudo-bar~="before"]::before{background-color:${text}!important;}` +
    `[data-dl-pseudo-bar~="after"]::after{background-color:${text}!important;}` +
    `[data-dl-pseudo-bar~="before-bd"]::before{border-color:${text}!important;}` +
    `[data-dl-pseudo-bar~="after-bd"]::after{border-color:${text}!important;}`;

  if (theme.smartIcons) {
    css +=
      `\n[data-dl-inv="1"]{filter:invert(0.91) hue-rotate(180deg)!important;}` +
      `\nimg.mwe-math-fallback-image-inline,img.mwe-math-fallback-image-display,img.latex,img.tex{filter:invert(0.91) hue-rotate(180deg)!important;}`;
  }

  if (includeOverlay) {
    css += '\n' + buildOverlayCss(transformer, !!theme.smartIcons);
  }

  if (dim < 100) {
    const f = (dim / 100).toFixed(2);
    css += `\nimg:not([data-dl-inv="1"]),video,picture>img{filter:brightness(${f})!important;}`;
  }

  if (siteFixCss) css += '\n' + siteFixCss;
  if (customCss) css += '\n' + customCss;

  return css;
}

/**
 * Lightweight instant filter fallback mode.
 */
export function buildFilterModeCss(theme) {
  const b = ((theme.brightness ?? 100) / 100).toFixed(2);
  const c = ((theme.contrast ?? 100) / 100).toFixed(2);
  const s = ((theme.sepia ?? 0) / 100).toFixed(2);
  const g = ((theme.grayscale ?? 0) / 100).toFixed(2);
  const dim = ((theme.imageDim ?? 100) / 100).toFixed(2);

  const rootFilter = `invert(0.92) hue-rotate(180deg) brightness(${b}) contrast(${c}) sepia(${s}) grayscale(${g})`;
  const mediaFilter = `invert(1) hue-rotate(180deg)${dim !== '1.00' ? ` brightness(${dim})` : ''}`;

  return (
    `html{filter:${rootFilter}!important;background-color:#fff!important;color-scheme:dark!important;}` +
    `img,video,picture,canvas,iframe,embed,object,svg image,[style*="background-image:url"],[style*="background-image: url"]{filter:${mediaFilter}!important;}` +
    `img img,picture img,video img{filter:none!important;}`
  );
}

/**
 * Fast unrolled 32-bit FNV-1a string hash for stylesheet & Shadow DOM deduplication.
 */
/**
 * Fast 32-bit FNV-1a string hash for stylesheet & Shadow DOM deduplication.
 * Full exact hash up to 4 KB; fast head+tail+strided hash for massive sheets (> 4 KB).
 */
export function hashString(str) {
  let h = 2166136261;
  const n = str.length;
  if (n <= 4096) {
    for (let i = 0; i < n; i++) {
      h ^= str.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
  } else {
    for (let i = 0; i < 1024; i++) {
      h ^= str.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    const step = Math.max(4, (n - 2048) >> 8);
    for (let i = 1024, end = n - 1024; i < end; i += step) {
      h ^= str.charCodeAt(i);
      h = Math.imul(h, 16777619);
      h ^= str.charCodeAt(i + 1);
      h = Math.imul(h, 16777619);
    }
    for (let i = n - 1024; i < n; i++) {
      h ^= str.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
  }
  return (h >>> 0).toString(36) + ':' + n;
}
