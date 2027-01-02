// CSSOM delta stylesheet compiler & cross-origin/inline CSS text compiler.
// Walks CSSStyleSheet objects or scanned CSS text, emitting ONLY color-bearing delta rules.

import { ROLE, PROP_ROLE, isShadowVar } from './constants.js';
import { parseColor } from './color-parse.js';
import { mightBeColorVarValue } from './css-value.js';
import /*@lazy*/ { compileCssText } from './sheet-text.js';
import {
  LONGHAND_TO_SHORTHAND, BORDER_SIDE_COLOR_PROPS, BORDER_SIDE_IDX, flushBorderSides,
  ICON_VAR_INK_RE, ICON_VAR_NON_INK_RE,
  G_ZERO, G_SMALL_W, G_SMALL_H, G_WIDE_W, G_TALL_H,
  getCssomGeometryFlags, isThinBarGeometry, isMaskIconValue,
  combineNestedSelector, isLightOnlyColorScheme, isPureWhiteBg,
  rewriteTriangleBorderVal, hasThickOrMissingBorderWidth, isPrintOnlyMedia,
  isPrefersDarkMedia, isForcedColorsOnlyMedia, hasElevatedDropShadow, resolveRoleOverride,
  rewriteDeclaration, shouldSkipMaterialIconFilter, isNonCardShadowSelector,
  COLOR_SWATCH_HINT_RE, classifyColorSwatchSelector, doesBorderMatchBg,
} from './sheet-decl.js';
import { appendMediaBlendReset } from './sheet-blend.js';
import { stripPrintFromMedia, TEXT_GRADIENT_SEL_RE, collectBorderedTokens, matchesBorderedToken, hasAnyCssomSolidBorder } from './sheet-decl-helpers.js';
import { buildBaseCss } from './sheet-base-css.js';
import { createRuleCoalescer } from './sheet-coalesce.js';
import { parseCssTextDeclsMap, computeSvgRuleFlags, preserveOrResolveBgImage, classifyCssRule } from './sheet-rule-core.js';
import { NON_COLOR_TW_VARS, compileCssomKeyframesRule } from './sheet-engine-kf.js';

export { buildBaseCss, compileCssText };

// Reusable scratch arrays & O(1) CSSOM property classifier table (eliminates 8+ string checks per declaration)
const _cssomPropsPool = [];
const _collapseBorderKeys = ['border-top', 'border-right', 'border-bottom', 'border-left'];
const _collapseBlockKeys = ['border-block-start', 'border-block-end'];
const _collapseInlineKeys = ['border-inline-start', 'border-inline-end'];
const _borderWidthProps = ['border-top-width', 'border-right-width', 'border-bottom-width', 'border-left-width'];
const _bgOverrideLonghands = [
  'background-repeat', 'background-position', 'background-size',
  'background-attachment', 'background-origin', 'background-clip',
];
const BORDER_HIDDEN_RE = /\b(?:none|hidden)\b/i;
const BORDER_STYLE_RE = /\b(?:solid|dashed|dotted|double|groove|ridge|inset|outset)\b/i;
const BORDER_DECL_STYLE_RE = /\bborder(?:-(?:top|right|bottom|left))?\s*:[^;]*(?:solid|dashed|dotted|double|groove|ridge|inset|outset)\b/i;

const F_BG_COLOR = 1;
const F_BG_IMG = 2;
const F_TEXT_COLOR = 4;
const F_SHADOW = 8;
const F_STROKE = 16;
const F_FILL = 32;
const F_BT = 64;
const F_BR = 128;
const F_BB = 256;
const F_BL = 512;
const F_DIM = 1024;
const F_BG_CLIP = 2048;
const F_MASK = 4096;
const F_PAINT_ORDER = 8192;
const F_COLOR_SCHEME = 16384, F_BLEND = 32768;
const F_BORDER_MASK = F_BT | F_BR | F_BB | F_BL;
const F_COMPLEX_MASK = F_BG_IMG | F_SHADOW | F_STROKE | F_FILL | F_BORDER_MASK | F_BG_CLIP | F_MASK | F_PAINT_ORDER;

// Positive = matched color/meta prop (flags in bits >> 1); negative = geometry/context-only prop
const CSSOM_PROP_CODE = new Map();
for (const prop of PROP_ROLE.keys()) {
  let fl = 0;
  if (prop === 'background-color') fl = F_BG_COLOR;
  else if (prop === 'background-image' || prop === 'background') fl = F_BG_IMG;
  else if (prop === 'color') fl = F_TEXT_COLOR;
  else if (prop === 'box-shadow' || prop === '-webkit-box-shadow') fl = F_SHADOW;
  else if (prop === 'stroke') fl = F_STROKE;
  else if (prop === 'fill') fl = F_FILL;
  else if (prop === 'border-top-color') fl = F_BT;
  else if (prop === 'border-right-color') fl = F_BR;
  else if (prop === 'border-bottom-color') fl = F_BB;
  else if (prop === 'border-left-color') fl = F_BL;
  CSSOM_PROP_CODE.set(prop, (fl << 1) | 1);
}
CSSOM_PROP_CODE.set('color-scheme', (F_COLOR_SCHEME << 1) | 1);
CSSOM_PROP_CODE.set('mix-blend-mode', (F_BLEND << 1) | 1);
CSSOM_PROP_CODE.set('background-blend-mode', (F_BLEND << 1) | 1);
const _cssomExtraRules = [];
CSSOM_PROP_CODE.set('width', -F_DIM); CSSOM_PROP_CODE.set('height', -F_DIM);
CSSOM_PROP_CODE.set('background-clip', -F_BG_CLIP); CSSOM_PROP_CODE.set('-webkit-background-clip', -F_BG_CLIP);
CSSOM_PROP_CODE.set('mask', -F_MASK); CSSOM_PROP_CODE.set('mask-image', -F_MASK);
CSSOM_PROP_CODE.set('-webkit-mask', -F_MASK); CSSOM_PROP_CODE.set('-webkit-mask-image', -F_MASK);
CSSOM_PROP_CODE.set('paint-order', -F_PAINT_ORDER);

function tryCollapseShorthands(pendingShorthands, keys, shA, shB, style, transformer, onVarUse, opts, seen) {
  for (let k = 0; k < keys.length; k++) if (!pendingShorthands.has(keys[k])) return '';
  const bImp = !!pendingShorthands.get(keys[0]) || style.getPropertyPriority(shA) === 'important';
  const vA = style.getPropertyValue(shA);
  const vB = !vA ? style.getPropertyValue(shB) : '';
  if (vA && vA.indexOf('var(') !== -1) {
    for (let k = 0; k < keys.length; k++) pendingShorthands.delete(keys[k]);
    return rewriteDeclaration(shA, vA, bImp, transformer, onVarUse, opts, 0, seen);
  }
  if (vB && vB.indexOf('var(') !== -1) {
    for (let k = 0; k < keys.length; k++) pendingShorthands.delete(keys[k]);
    return rewriteDeclaration(shB, vB, bImp, transformer, onVarUse, opts, 0, seen);
  }
  return '';
}

function isInvisibleSideColor(prop, style) {
  if (prop.startsWith('border-') && prop.endsWith('-color')) {
    const side = prop.slice(0, -6);
    const st = style.getPropertyValue(side + '-style');
    return st === 'none' || st === 'hidden' || style.getPropertyValue(side + '-width') === '0px';
  }
  if (prop === 'outline-color') return style.getPropertyValue('outline-style') === 'none' || style.getPropertyValue('outline-width') === '0px';
  if (prop === 'column-rule-color') {
    const st = style.getPropertyValue('column-rule-style');
    return st === 'none' || st === 'hidden' || style.getPropertyValue('column-rule-width') === '0px';
  }
  if (prop === 'text-decoration-color') return style.getPropertyValue('text-decoration-line') === 'none';
  return false;
}

const _cssomMatchOut = { n: 0, f: 0 };
function collectCssomMatchedProps(style, matchedProps) {
  let n = 0, f = 0;
  for (let j = 0, len = style.length; j < len; j++) {
    const p = style[j];
    if (p.charCodeAt(0) === 45 && p.charCodeAt(1) === 45) {
      if (p.charCodeAt(2) === 116 && p.charCodeAt(3) === 119 && p.charCodeAt(4) === 45 && NON_COLOR_TW_VARS.has(p)) continue;
      matchedProps[n++] = p;
    } else {
      const code = CSSOM_PROP_CODE.get(p);
      if (code !== undefined) { if (code > 0) { matchedProps[n++] = p; f |= code >> 1; } else f |= -code; }
    }
  }
  matchedProps.length = n;
  _cssomMatchOut.n = n; _cssomMatchOut.f = f;
  return _cssomMatchOut;
}

function compileCssomStyleDecl(style, selector, wrappers, sheetId, transformer, varGraph, onVarUse, opts, seen, stats, nMatched, flags, matchedProps, baseHref = '', rawSel = selector, isNested = false) {
  const swatchKind = selector.length >= 6 && COLOR_SWATCH_HINT_RE.test(selector) ? classifyColorSwatchSelector(selector) : 0;
  // Fast path (~80% of matching rules): no shadows, gradients/bg-images, SVG, borders, masks, bg-clip, or bg+dim!
  if (swatchKind === 0 && (flags & F_COMPLEX_MASK) === 0 && !((flags & F_DIM) && (flags & F_BG_COLOR))) {
    let body = '';
    let sawBgColorInitial = false;
    let bgColorImp = false;
    for (let i = 0; i < nMatched; i++) {
      const prop = matchedProps[i];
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
        if (!(opts && opts.isSubframe) && isLightOnlyColorScheme(style.getPropertyValue(prop))) {
          body += `color-scheme:dark${style.getPropertyPriority(prop) === 'important' ? '!important' : ''};`;
        }
        continue;
      }
      if (prop === 'mix-blend-mode' || prop === 'background-blend-mode') { body += appendMediaBlendReset(style.getPropertyValue(prop), style.getPropertyPriority(prop) === 'important', selector, rawSel, isNested, _cssomExtraRules, prop); continue; }
      const val = style.getPropertyValue(prop);
      if (val === '') {
        return compileCssomComplexDecl(
          style, selector, wrappers, sheetId, transformer, varGraph, onVarUse, opts, seen, stats, nMatched, flags, matchedProps,
          i, body, sawBgColorInitial, bgColorImp, baseHref, rawSel, isNested
        );
      }
      if (val === 'initial') {
        if (prop === 'background-color') {
          sawBgColorInitial = true;
          bgColorImp = style.getPropertyPriority(prop) === 'important';
          continue;
        }
        if (prop === 'text-shadow') {
          if (!seen || seen.textShadow) {
            body += `text-shadow:none${style.getPropertyPriority(prop) === 'important' ? '!important' : ''};`;
          }
          continue;
        }
        if (prop.startsWith('border-') || prop === 'outline-color' || prop === 'column-rule-color' || prop === 'text-decoration-color') {
          if (isInvisibleSideColor(prop, style)) continue;
        } else {
          continue;
        }
      } else if ((val === 'currentcolor' || val === 'currentColor') && isInvisibleSideColor(prop, style)) {
        continue;
      }
      const imp = style.getPropertyPriority(prop) === 'important';
      const decl = rewriteDeclaration(prop, val, imp, transformer, onVarUse, opts, 0, seen);
      if (decl) body += decl;
    }
    if (sawBgColorInitial && (!seen || seen.bg)) {
      body += `background-color:transparent${bgColorImp ? '!important' : ''};`;
    }
    return body;
  }
  return compileCssomComplexDecl(style, selector, wrappers, sheetId, transformer, varGraph, onVarUse, opts, seen, stats, nMatched, flags, matchedProps, 0, '', false, false, baseHref, rawSel, isNested, swatchKind);
}

const EMPTY_WRAPPERS = [];
let _cssomShadowBase = null, _cssomShadowScratch = null, _cssomBgImgBase = null, _cssomBgImgScratch = null;
const _cssomRoleCtx = { swatchKind: 0, isTextClip: false, isMaskIconRule: false, isThinBarRule: false, isSmallIconBox: false, isPartialIconBorder: false, hasLightSvgStrokeHalo: false, isSvgBgFillSel: false, gFlags: 0, isCssText: false }; const _cssomBorderScratch = [null, null, null, null];

function compileCssomComplexDecl(style, selector, wrappers, sheetId, transformer, varGraph, onVarUse, opts, seen, stats, nMatched, flags, matchedProps, startIdx = 0, initBody = '', initSawBgColorInitial = false, initBgColorImp = false, baseHref = '', rawSel = selector, isNested = false, swatchKind = 0) {
  const hasBgColorProp = !!(flags & F_BG_COLOR);
  const hasBgImgProp = !!(flags & F_BG_IMG);
  const hasBg = hasBgColorProp || hasBgImgProp;
  const hasTextColorProp = !!(flags & F_TEXT_COLOR);
  const hasShadow = !!(flags & F_SHADOW);
  const hasBgClip = !!(flags & F_BG_CLIP);
  const hasMask = !!(flags & F_MASK);
  const hasStroke = !!(flags & F_STROKE);
  const hasFill = !!(flags & F_FILL);
  const hasPaintOrder = !!(flags & F_PAINT_ORDER);
  const borderSideMask = (flags & F_BORDER_MASK) >> 6;
  const hasBorderColor = borderSideMask !== 0;
  const hasDim = !!(flags & F_DIM);

  const explicitBgClip = style.getPropertyValue('background-clip').trim().toLowerCase() === 'text' ||
    style.getPropertyValue('-webkit-background-clip').trim().toLowerCase() === 'text';
  const isTextClip = hasBgClip &&
    (explicitBgClip || TEXT_GRADIENT_SEL_RE.test(selector) || style.getPropertyValue('-webkit-text-fill-color').trim().toLowerCase() === 'transparent');
  const rawShadow = hasShadow && hasBg
    ? (style.getPropertyValue('box-shadow') || style.getPropertyValue('-webkit-box-shadow'))
    : null;
  const elevateWhite = !isTextClip && !!transformer.elevatedCss && !!rawShadow && hasElevatedDropShadow(rawShadow);
  const paintOrder = hasPaintOrder ? (style.getPropertyValue('paint-order') || '').trim().toLowerCase() : '';
  const rawStroke = hasStroke ? style.getPropertyValue('stroke') : null;
  const rawFill = hasFill ? style.getPropertyValue('fill') : null;
  computeSvgRuleFlags(selector, paintOrder.indexOf('stroke') !== -1, rawStroke, rawFill, _cssomRoleCtx);
  const { hasLightSvgStrokeHalo, isSvgBgFillSel } = _cssomRoleCtx;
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
  let hasAnySolidBorder = (hasShadow || hasBorderColor) && hasAnyCssomSolidBorder(style);
  const borderedTokens = seen && seen._borderedTokens;
  let preBtc = null, preBrc = null, preBbc = null, preBlc = null;
  if (hasBorderColor) {
    // Only pre-read border-*-color sides that actually exist (and cache them for Pass 2!)
    const needBorderPre = hasShadow || isZeroBox || isSmallIconBox || (borderSideMask !== 1 && borderSideMask !== 2 && borderSideMask !== 4 && borderSideMask !== 8);
    if (needBorderPre) {
      preBtc = (borderSideMask & 1) ? style.getPropertyValue('border-top-color') : '';
      preBrc = (borderSideMask & 2) ? style.getPropertyValue('border-right-color') : '';
      preBbc = (borderSideMask & 4) ? style.getPropertyValue('border-bottom-color') : '';
      preBlc = (borderSideMask & 8) ? style.getPropertyValue('border-left-color') : '';
      let transpSides = 0, solidSides = 0, solidSideIdx = -1;
      for (let s = 0; s < 4; s++) {
        const sv = s === 0 ? preBtc : s === 1 ? preBrc : s === 2 ? preBbc : preBlc;
        if (!sv || sv === 'initial') continue;
        if (sv === 'transparent' || sv.trim().toLowerCase() === 'transparent') transpSides++;
        else { solidSides++; solidSideIdx = s; }
      }
      if (hasShadow && !hasAnySolidBorder && solidSides === 0 && transpSides === 0) {
        // Pending-substitution shorthand (e.g. `border: 1px solid var(--border)`): Blink/Gecko return "" for longhands and sometimes `border`.
        const rawBorder = style.getPropertyValue('border') || '';
        if (rawBorder ? (!BORDER_HIDDEN_RE.test(rawBorder) && BORDER_STYLE_RE.test(rawBorder))
          : (!!style.cssText && BORDER_DECL_STYLE_RE.test(style.cssText))) {
          hasAnySolidBorder = true;
        }
      }
      if (solidSides >= 1 && transpSides >= 1 && isZeroBox) {
        isTriangleBorder = true;
      } else if (solidSides === 1 && transpSides >= 2) {
        const sw = style.getPropertyValue(_borderWidthProps[solidSideIdx]);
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
  }

  let preBgColor = null;
  let ruleBgRaw = '';
  let ruleBgRgb = null;
  if (hasBgColorProp && hasBorderColor) {
    preBgColor = style.getPropertyValue('background-color');
    const rawBg = (preBgColor || '').trim().toLowerCase();
    if (rawBg && rawBg !== 'initial' && rawBg !== 'transparent' && rawBg !== 'rgba(0, 0, 0, 0)') {
      ruleBgRaw = rawBg;
      if (rawBg.indexOf('var(') === -1) ruleBgRgb = parseColor(rawBg);
    }
  }

  const needsRoleCtx = swatchKind === 2 || isTextClip || isMaskIconRule || isThinBarRule || isSmallIconBox || isPartialIconBorder || hasStroke || hasFill;
  const roleCtx = needsRoleCtx ? _cssomRoleCtx : null;
  if (needsRoleCtx) {
    roleCtx.swatchKind = swatchKind; roleCtx.isTextClip = isTextClip; roleCtx.isMaskIconRule = isMaskIconRule; roleCtx.isThinBarRule = isThinBarRule; roleCtx.isSmallIconBox = isSmallIconBox; roleCtx.isPartialIconBorder = isPartialIconBorder; roleCtx.hasLightSvgStrokeHalo = hasLightSvgStrokeHalo; roleCtx.isSvgBgFillSel = isSvgBgFillSel; roleCtx.gFlags = gFlags;
  }
  if (hasAnySolidBorder && borderedTokens) collectBorderedTokens(selector, borderedTokens);
  const skipShadowRim = hasAnySolidBorder || (hasShadow && (isNonCardShadowSelector(selector) || (!hasBg && matchesBorderedToken(selector, borderedTokens))));
  let shadowOpts = opts;
  if (hasShadow && (isThinBarRule || skipShadowRim)) {
    if (_cssomShadowBase !== opts || !_cssomShadowScratch) {
      _cssomShadowBase = opts;
      _cssomShadowScratch = opts ? { ...opts, _thinBarShadow: false, _hasSolidBorder: false } : { _thinBarShadow: false, _hasSolidBorder: false };
    }
    _cssomShadowScratch._thinBarShadow = isThinBarRule;
    _cssomShadowScratch._hasSolidBorder = skipShadowRim;
    shadowOpts = _cssomShadowScratch;
  }
  let skipIconFilter = false;
  if (hasBgImgProp && opts && opts.smartIcons) {
    let hasOwnBgOrColor = hasTextColorProp;
    if (!hasOwnBgOrColor && hasBgColorProp) {
      const bgc = preBgColor !== null ? ruleBgRaw : ((preBgColor = style.getPropertyValue('background-color')) || '').trim().toLowerCase();
      if (bgc && bgc !== 'initial' && bgc !== 'transparent' && bgc !== 'rgba(0, 0, 0, 0)') hasOwnBgOrColor = true;
    }
    skipIconFilter = shouldSkipMaterialIconFilter(selector, hasOwnBgOrColor);
  }
  const bgImgOpts = skipIconFilter
    ? (_cssomBgImgBase === opts && _cssomBgImgScratch ? _cssomBgImgScratch : (_cssomBgImgBase = opts, _cssomBgImgScratch = { ...opts, _skipIconFilter: true }))
    : opts;

  let body = initBody;
  let pendingShorthands = null;
  let sawBgColorInitial = initSawBgColorInitial;
  let sawBgImageInitial = false;
  let emittedBgImageNone = false;
  let bgColorImp = initBgColorImp;
  let bgImgImp = false;
  const b = hasBorderColor ? (_cssomBorderScratch[0] = _cssomBorderScratch[1] = _cssomBorderScratch[2] = _cssomBorderScratch[3] = null, _cssomBorderScratch) : null;

  for (let i = startIdx; i < nMatched; i++) {
    const prop = matchedProps[i];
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
      if (!(opts && opts.isSubframe) && isLightOnlyColorScheme(style.getPropertyValue(prop))) {
        body += `color-scheme:dark${style.getPropertyPriority(prop) === 'important' ? '!important' : ''};`;
      }
      continue;
    }
    if (prop === 'mix-blend-mode' || prop === 'background-blend-mode') { body += appendMediaBlendReset(style.getPropertyValue(prop), style.getPropertyPriority(prop) === 'important', selector, rawSel, isNested, _cssomExtraRules, prop); continue; }
    if (swatchKind === 1 && (prop === 'background-color' || prop === 'background' || prop === 'background-image')) continue;

    let val;
    if (prop === 'background-color' && preBgColor !== null) val = preBgColor;
    else if (prop === 'border-top-color' && preBtc !== null) val = preBtc;
    else if (prop === 'border-right-color' && preBrc !== null) val = preBrc;
    else if (prop === 'border-bottom-color' && preBbc !== null) val = preBbc;
    else if (prop === 'border-left-color' && preBlc !== null) val = preBlc;
    else if (prop === 'stroke' && rawStroke !== null) val = rawStroke;
    else if (prop === 'fill' && rawFill !== null) val = rawFill;
    else if (prop === 'box-shadow' && rawShadow !== null) val = rawShadow;
    else val = style.getPropertyValue(prop);

    if (val === '') {
      const sh = LONGHAND_TO_SHORTHAND.get(prop);
      if (sh) {
        const imp = style.getPropertyPriority(prop) === 'important';
        if (!pendingShorthands) pendingShorthands = new Map();
        pendingShorthands.set(sh, !!pendingShorthands.get(sh) || imp);
      }
      continue;
    }

    if (val === 'initial') {
      const initImp = style.getPropertyPriority(prop) === 'important';
      if (prop === 'background-color') {
        sawBgColorInitial = true;
        bgColorImp = initImp;
        continue;
      }
      if (prop === 'background-image') {
        sawBgImageInitial = true;
        bgImgImp = initImp;
        continue;
      }
      if (prop === 'box-shadow' || prop === '-webkit-box-shadow') {
        if (!seen || seen.shadow) body += `${prop}:none${initImp ? '!important' : ''};`;
        continue;
      }
      if (prop === 'text-shadow') {
        if (!seen || seen.textShadow) body += `text-shadow:none${initImp ? '!important' : ''};`;
        continue;
      }
      if (prop.startsWith('border-') || prop === 'outline-color' || prop === 'column-rule-color' || prop === 'text-decoration-color') {
        if (isInvisibleSideColor(prop, style)) continue;
      } else continue;
    }
    if (prop === 'background-image' && val === 'none') {
      sawBgImageInitial = true;
      const imp = style.getPropertyPriority(prop) === 'important';
      bgImgImp = bgImgImp || imp;
      if (seen && seen.bgImg) {
        seen.bgImgNone = true;
        emittedBgImageNone = true;
        body += `background-image:none${imp ? '!important' : ''};`;
      }
      continue;
    }

    if ((val === 'currentcolor' || val === 'currentColor') && isInvisibleSideColor(prop, style)) continue;

    const imp = style.getPropertyPriority(prop) === 'important';

    if (elevateWhite && prop === 'background-color' && isPureWhiteBg(val)) {
      if (seen) seen.bg = true;
      body += `background-color:${transformer.elevatedCss}${imp ? '!important' : ''};`;
      continue;
    }

    if (isTriangleBorder && BORDER_SIDE_COLOR_PROPS.has(prop) && val.trim().toLowerCase() !== 'transparent') {
      const triVal = rewriteTriangleBorderVal(val, transformer, onVarUse, opts);
      if (triVal) {
        if (seen) seen.border = true;
        b[BORDER_SIDE_IDX[prop]] = `${triVal}${imp ? '!important' : ''};`;
        continue;
      }
    }

    let roleOverride = roleCtx ? resolveRoleOverride(prop, val, roleCtx) : 0;
    if (!roleOverride && ruleBgRaw && prop.startsWith('border') && doesBorderMatchBg(ruleBgRaw, ruleBgRgb, prop, val)) {
      if (elevateWhite && isPureWhiteBg(ruleBgRaw)) {
        if (seen) seen.border = true;
        const declVal = `${transformer.elevatedCss}${imp ? '!important' : ''};`;
        const si = BORDER_SIDE_IDX[prop];
        if (si !== undefined) b[si] = declVal;
        else body += `${prop}:${declVal}`;
        continue;
      }
      roleOverride = ROLE.BG;
    }
    const declOpts = (prop === 'box-shadow' || prop === '-webkit-box-shadow')
      ? shadowOpts
      : (prop === 'background-image' || prop === 'background') ? bgImgOpts : opts;
    let decl = rewriteDeclaration(prop, val, imp, transformer, onVarUse, declOpts, roleOverride, seen);
    if (prop === 'background-image') {
      decl = preserveOrResolveBgImage(decl, prop, val, imp, seen, baseHref, false);
    }
    if (!decl) continue;
    const si = BORDER_SIDE_IDX[prop];
    if (si !== undefined) b[si] = decl.slice(prop.length + 1);
    else body += decl;
  }

  if (b) body += flushBorderSides(b);
  if (isTextClip && !hasBgColorProp && !hasBgImgProp && varGraph) {
    if (onVarUse) onVarUse('--tw-gradient-stops', ROLE.TEXT);
    body += '--_dl-b-tw-gradient-stops:var(--_dl-t-tw-gradient-stops, var(--tw-gradient-stops));';
  }

  if (sawBgColorInitial && (!seen || seen.bg)) {
    body += `background-color:transparent${bgColorImp ? '!important' : ''};`;
  }
  if (sawBgImageInitial && !emittedBgImageNone && (!seen || seen.bgImg)) {
    if (seen) seen.bgImgNone = true;
    body += `background-image:none${bgImgImp ? '!important' : ''};`;
  }

  if (pendingShorthands) {
    body += tryCollapseShorthands(pendingShorthands, _collapseBorderKeys, 'border', 'border-color', style, transformer, onVarUse, opts, seen);
    body += tryCollapseShorthands(pendingShorthands, _collapseBlockKeys, 'border-block', 'border-block-color', style, transformer, onVarUse, opts, seen);
    body += tryCollapseShorthands(pendingShorthands, _collapseInlineKeys, 'border-inline', 'border-inline-color', style, transformer, onVarUse, opts, seen);

    let cssTextDeclsMap = null;
    for (const [sh, savedImp] of pendingShorthands) {
      if (swatchKind === 1 && sh === 'background') continue;
      let shVal = style.getPropertyValue(sh);
      let fromCssText = false;
      let extractedImp = false;
      if (!shVal) {
        // Single-pass parse of style.cssText reused across all pending shorthands in this rule
        if (cssTextDeclsMap === null) cssTextDeclsMap = parseCssTextDeclsMap(style.cssText || '');
        const ext = cssTextDeclsMap.get(sh);
        if (ext && ext.val) {
          shVal = ext.val;
          extractedImp = ext.imp;
          fromCssText = true;
        } else if (stats && (sh === 'background' || sh.startsWith('border') || sh === 'outline')) {
          stats.hasLossyShorthand = true;
        }
      }
      if (shVal && (shVal.indexOf('var(') !== -1 || fromCssText)) {
        const imp = savedImp || extractedImp || style.getPropertyPriority(sh) === 'important' ||
          (sh === 'background' && style.getPropertyPriority('background-color') === 'important');
        let roleOverride = (isTextClip || swatchKind === 2) && sh === 'background' ? ROLE.TEXT : 0;
        if (!roleOverride && sh === 'background' && (
          (isMaskIconRule && !(gFlags & (G_WIDE_W | G_TALL_H))) ||
          (isThinBarRule && (isSmallIconBox || (ICON_VAR_INK_RE.test(shVal) && !ICON_VAR_NON_INK_RE.test(shVal))))
        )) {
          roleOverride = ROLE.TEXT;
        }
        const shOpts = sh === 'background' ? bgImgOpts : opts;
        const rewritten = rewriteDeclaration(sh, shVal, imp, transformer, onVarUse, shOpts, roleOverride, seen);
        if (rewritten) {
          body += rewritten;
          const emittedBgSh = sh === 'background' && rewritten.startsWith('background:');
          if (emittedBgSh && isTextClip && explicitBgClip) {
            const clipImp = (imp || style.getPropertyPriority('background-clip') === 'important' ||
              style.getPropertyPriority('-webkit-background-clip') === 'important') ? '!important' : '';
            body += `-webkit-background-clip:text${clipImp};background-clip:text${clipImp};`;
          }
          // Preserve non-empty overriding longhands that would otherwise be reset by emitting the shorthand
          if (fromCssText && emittedBgSh) {
            for (let li = 0; li < _bgOverrideLonghands.length; li++) {
              const lh = _bgOverrideLonghands[li];
              if (isTextClip && lh === 'background-clip') continue;
              const lhv = style.getPropertyValue(lh);
              if (lhv && lhv !== 'initial') {
                const lhImp = style.getPropertyPriority(lh) === 'important';
                body += `${lh}:${lhv}${lhImp ? '!important' : ''};`;
              }
            }
          }
        }
      }
    }
  }

  return body;
}

// Compile a live accessible CSSStyleSheet via direct CSSOM traversal.
export function compileCssomSheet(sheet, sheetId, transformer, varGraph, opts = null, startRuleIdx = 0) {
  const rules = sheet.cssRules;
  const crossOriginImports = [];
  const layerStatements = [];
  const stats = { totalRules: 0, rewrittenRules: 0, skippedRules: 0, ruleCount: rules.length };
  const onVarUse = varGraph ? (name, role) => varGraph.addUse(name, role) : null;
  if (varGraph && (!opts || opts.varGraph !== varGraph)) {
    opts = opts ? { ...opts, varGraph } : { varGraph };
  }
  const seen = (opts && opts.seen) || {
    bg: startRuleIdx > 0, bgImg: startRuleIdx > 0, bgImgNone: startRuleIdx > 0, shadow: startRuleIdx > 0,
    textShadow: startRuleIdx > 0, border: startRuleIdx > 0, borderImg: startRuleIdx > 0, fill: startRuleIdx > 0, stroke: startRuleIdx > 0,
  };
  if (!seen._borderedTokens) seen._borderedTokens = new Set();
  const out = [];
  const rootBaseHref = sheet.href || '';
  let wrappersSnap = EMPTY_WRAPPERS;
  const getWrappersSnap = (w) => (w.length === 0 ? EMPTY_WRAPPERS : (wrappersSnap || (wrappersSnap = w.slice())));

  function walkWrapped(ruleList, hdr, wrappers, parentSel, curBaseHref, targetOut, depth = 0) {
    const sub = [];
    const prevSnap = wrappersSnap;
    wrappersSnap = null;
    wrappers.push(hdr);
    walkList(ruleList, wrappers, parentSel, 0, curBaseHref, sub, depth + 1);
    wrappers.pop();
    wrappersSnap = prevSnap;
    if (sub.length > 0) {
      const inner = sub.join('');
      const prefix = `${hdr}{`;
      if (hdr !== '@layer' && targetOut.length > 0 && targetOut[targetOut.length - 1].startsWith(prefix) && targetOut[targetOut.length - 1].endsWith('}')) {
        targetOut[targetOut.length - 1] = targetOut[targetOut.length - 1].slice(0, -1) + inner + '}';
      } else {
        targetOut.push(`${prefix}${inner}}`);
      }
    }
  }

  function walkImportRule(rule, wrappers, parentSel, curBaseHref, targetOut, depth = 0) {
    const media = stripPrintFromMedia(rule.media ? rule.media.mediaText : '');
    if (media === null || isPrefersDarkMedia(media)) return;
    const baseLen = wrappers.length;
    const prevSnap = wrappersSnap;
    if (rule.layerName !== null && rule.layerName !== undefined) {
      wrappers.push(rule.layerName ? `@layer ${rule.layerName}` : '@layer');
    }
    if (rule.supportsText) wrappers.push(`@supports ${rule.supportsText}`);
    if (media && media !== 'all') wrappers.push(`@media ${media}`);
    if (wrappers.length !== baseLen) wrappersSnap = null;
    let handled = false;
    try {
      if (rule.styleSheet && rule.styleSheet.cssRules) {
        const sub = [];
        walkList(rule.styleSheet.cssRules, wrappers, parentSel, 0, rule.styleSheet.href || curBaseHref, sub, depth + 1);
        if (sub.length > 0) {
          let block = sub.join('');
          for (let w = wrappers.length - 1; w >= baseLen; w--) {
            block = `${wrappers[w]}{${block}}`;
          }
          targetOut.push(block);
        }
        handled = true;
      }
    } catch {}
    if (!handled && rule.href) {
      let abs = rule.href;
      try { abs = new URL(rule.href, curBaseHref || undefined).href; } catch {}
      crossOriginImports.push({ url: abs, wrappers: wrappers.slice() });
    }
    wrappers.length = baseLen;
    wrappersSnap = prevSnap;
  }

  function walkMediaRule(rule, wrappers, parentSel, curBaseHref, targetOut, depth = 0) {
    const cond = stripPrintFromMedia(rule.conditionText || (rule.media ? rule.media.mediaText : ''));
    if (cond !== null && cond !== 'not all' && !isPrefersDarkMedia(cond) && ((opts && opts.forcedColors) || !isForcedColorsOnlyMedia(cond))) {
      walkWrapped(rule.cssRules, `@media ${cond}`, wrappers, parentSel, curBaseHref, targetOut, depth);
    }
  }

  function walkList(ruleList, wrappers, parentSel, fromIdx = 0, curBaseHref = rootBaseHref, targetOut = out, depth = 0) {
    const coalescer = createRuleCoalescer(targetOut);
    for (let i = fromIdx, n = ruleList.length; i < n; i++) {
      const rule = ruleList[i];
      const t = rule.type;

      if (t === 1) {
        stats.totalRules++;
        const style = rule.style;
        let matchedProps = _cssomPropsPool[depth];
        if (!matchedProps) matchedProps = _cssomPropsPool[depth] = [];
        matchedProps.length = 0;
        const { n: nMatched, f: flags } = collectCssomMatchedProps(style, matchedProps);
        if ((flags & F_MASK) !== 0) seen.maskImg = true;

        let sel = null;
        let fullSel = '';
        let body = '', extraOut = '';
        if (nMatched > 0) {
          sel = rule.selectorText || '';
          fullSel = sel ? combineNestedSelector(parentSel, sel) : '';
          if (fullSel) {
            body = compileCssomStyleDecl(style, fullSel, getWrappersSnap(wrappers), sheetId, transformer, varGraph, onVarUse, opts, seen, stats, nMatched, flags, matchedProps, curBaseHref, sel, !!parentSel);
            if (_cssomExtraRules.length) {
              extraOut = _cssomExtraRules.join('');
              _cssomExtraRules.length = 0;
            }
          }
        }

        let nestedOut = '';
        const nested = rule.cssRules;
        if (nested && nested.length > 0) {
          if (sel === null) {
            sel = rule.selectorText || '';
            fullSel = sel ? combineNestedSelector(parentSel, sel) : '';
          }
          if (fullSel) {
            const sub = [];
            walkList(nested, wrappers, fullSel, 0, curBaseHref, sub, depth + 1);
            if (sub.length > 0) nestedOut = sub.join('');
          }
        }

        if (body || nestedOut || extraOut) {
          if (sel === null) sel = rule.selectorText || '';
          stats.rewrittenRules++;
          if (body && !nestedOut && !extraOut) coalescer.push(sel, body);
          else {
            coalescer.flush();
            if (body || nestedOut) targetOut.push(`${sel}{${body}${nestedOut}}`);
            if (extraOut) targetOut.push(extraOut);
          }
        } else {
          stats.skippedRules++;
        }
        continue;
      }

      const kind = classifyCssRule(rule);
      if (kind === 'skip' || kind === '') continue;
      if (kind === 'keyframes') {
        const kfCss = compileCssomKeyframesRule(rule, transformer, onVarUse, opts, seen, stats);
        if (kfCss) { coalescer.flush(); targetOut.push(kfCss); }
        continue;
      }
      if (kind === 'media') { coalescer.flush(); walkMediaRule(rule, wrappers, parentSel, curBaseHref, targetOut, depth); continue; }
      if (kind === 'supports') { coalescer.flush(); walkWrapped(rule.cssRules, `@supports ${rule.conditionText}`, wrappers, parentSel, curBaseHref, targetOut, depth); continue; }
      if (kind === 'import') { coalescer.flush(); walkImportRule(rule, wrappers, parentSel, curBaseHref, targetOut, depth); continue; }
      if (kind === 'property') {
        if (varGraph && rule.name && rule.name.startsWith('--') && !isShadowVar(rule.name) && rule.initialValue) {
          const iv = rule.initialValue.trim();
          if (iv && mightBeColorVarValue(iv)) {
            varGraph.addDef(sheetId, ':root', getWrappersSnap(wrappers), rule.name, iv, false);
          }
        }
        continue;
      }
      if (kind === 'layer-stmt') {
        if (rule.nameList && rule.nameList.length > 0) { coalescer.flush(); layerStatements.push(`@layer ${rule.nameList.join(', ')};`); }
        continue;
      }
      if (kind === 'layer-block') { coalescer.flush(); walkWrapped(rule.cssRules, rule.name ? `@layer ${rule.name}` : '@layer', wrappers, parentSel, curBaseHref, targetOut); continue; }
      if (kind === 'container') {
        const cond = rule.conditionText || '', cname = rule.containerName || '';
        const hdr = cname && !cond.startsWith(cname) ? `@container ${cname} ${cond}` : `@container ${cond}`;
        coalescer.flush();
        walkWrapped(rule.cssRules, hdr, wrappers, parentSel, curBaseHref, targetOut);
        continue;
      }
      if (kind === 'scope') {
        let start = rule.start ? `(${rule.start})` : '', end = rule.end ? ` to (${rule.end})` : '';
        if (!start && !end) {
          const p = sheet && sheet.ownerNode && sheet.ownerNode.parentElement;
          if (!p || p.tagName === 'HEAD' || p.tagName === 'HTML') continue;
          const sid = p.getAttribute('data-dl-scope') || (p.setAttribute('data-dl-scope', `s${sheetId}`), `s${sheetId}`);
          start = `([data-dl-scope="${sid}"])`;
        }
        coalescer.flush();
        walkWrapped(rule.cssRules, `@scope ${start}${end}`.trim(), wrappers, parentSel, curBaseHref, targetOut);
        continue;
      }
      if (kind === 'starting-style') {
        coalescer.flush(); walkWrapped(rule.cssRules, '@starting-style', wrappers, parentSel, curBaseHref, targetOut); continue;
      }
      if (kind === 'nested' && rule.style && parentSel) {
        const st = rule.style;
        const nProps = _cssomPropsPool[depth] || (_cssomPropsPool[depth] = []);
        nProps.length = 0;
        const { n: nm, f: fl } = collectCssomMatchedProps(st, nProps);
        if (nm > 0) {
          const body = compileCssomStyleDecl(st, parentSel, getWrappersSnap(wrappers), sheetId, transformer, varGraph, onVarUse, opts, seen, stats, nm, fl, nProps, curBaseHref, parentSel, true);
          if (body) { coalescer.flush(); targetOut.push(body); }
        }
      }
    }
    coalescer.flush();
  }

  const sheetMedia = sheet.media ? sheet.media.mediaText : '';
  if (sheetMedia === 'not all' || isPrintOnlyMedia(sheetMedia) || isPrefersDarkMedia(sheetMedia)) {
    return { css: '', layerStatements: [], crossOriginImports: [], stats };
  }
  const initWrappers = sheetMedia && sheetMedia !== 'all' && sheetMedia !== 'screen' ? [`@media ${sheetMedia}`] : [];
  wrappersSnap = initWrappers.length ? initWrappers.slice() : EMPTY_WRAPPERS;
  walkList(rules, initWrappers, '', startRuleIdx, rootBaseHref, out);

  let css = out.join('');
  if (css && initWrappers.length > 0) css = `${initWrappers[0]}{${css}}`;
  if (layerStatements.length > 0 && startRuleIdx === 0) css = layerStatements.join('') + css;
  return { css, rules: out, layerStatements, crossOriginImports, stats };
}
