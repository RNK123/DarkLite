// CSSOM delta stylesheet compiler & cross-origin/inline CSS text compiler.
// Walks browser-parsed CSSStyleSheet objects or scanned CSS text and emits ONLY color-bearing
// delta rules, preserving @media/@supports/@container/@layer/@scope & CSS nesting.

import { ROLE, isShadowVar } from './constants.js';
import { parseColor, splitWhitespaceTopLevel } from './color-parse.js';
import { mightBeColorVarValue } from './css-value.js';
import /*@lazy*/ { compileCssText as _compileCssText } from './sheet-text.js';
import {
  LONGHAND_TO_SHORTHAND,
  BORDER_SIDE_COLOR_PROPS,
  BORDER_SIDE_ALL_PROPS,
  SVG_TEXT_HALO_SEL_RE,
  SVG_BG_FILL_SEL_RE,
  ICON_VAR_INK_RE,
  ICON_VAR_NON_INK_RE,
  G_ZERO,
  G_SMALL_W,
  G_SMALL_H,
  G_WIDE_W,
  G_TALL_H,
  getCssomGeometryFlags,
  isThinBarGeometry,
  isMaskIconValue,
  getPropRole,
  combineNestedSelector,
  isLightNeutral,
  isLightOnlyColorScheme,
  isPureWhiteBg,
  rewriteTriangleBorderVal,
  hasThickOrMissingBorderWidth,
  isPrintOnlyMedia,
  isPrefersDarkMedia,
  hasElevatedDropShadow,
  resolveRoleOverride,
  rewriteDeclaration,
  shouldSkipMaterialIconFilter,
  isNonCardShadowSelector,
  doesBorderMatchBg,
} from './sheet-decl.js';
import { buildOverlayCss, buildBaseCss, buildFilterModeCss, hashString } from './sheet-base-css.js';

export { buildOverlayCss, buildBaseCss, buildFilterModeCss, hashString };

export function compileCssText(cssText, sheetId, transformer, varGraph, opts = null, baseHref = '', preScanned = null) {
  return _compileCssText(cssText, sheetId, transformer, varGraph, opts, baseHref, preScanned);
}

// Reusable scratch arrays to avoid per-rule allocations during CSSOM traversal
const _cssomMatchedProps = [];
const _collapseBorderKeys = ['border-top', 'border-right', 'border-bottom', 'border-left'];
const _collapseBlockKeys = ['border-block-start', 'border-block-end'];
const _collapseInlineKeys = ['border-inline-start', 'border-inline-end'];
const _borderWidthProps = ['border-top-width', 'border-right-width', 'border-bottom-width', 'border-left-width'];
const _bgOverrideLonghands = [
  'background-repeat', 'background-position', 'background-size',
  'background-attachment', 'background-origin', 'background-clip',
];

/**
 * Extract the last top-level declaration value for `propName` from `style.cssText`.
 * Used ONLY when Blink/Gecko CSSOM returns `""` for a pending-substitution shorthand
 * (e.g. `background: linear-gradient(..., var(--x)); background-repeat: no-repeat;`).
 */
function extractDeclFromCssText(cssText, propName) {
  if (!cssText) return null;
  const target = propName.toLowerCase();
  const n = cssText.length;
  let i = 0;
  let found = null;
  while (i < n) {
    // Skip leading whitespace and semicolons
    while (i < n && (cssText.charCodeAt(i) <= 32 || cssText.charCodeAt(i) === 59)) i++;
    if (i >= n) break;
    const nameStart = i;
    let colon = -1;
    let depth = 0;
    let quote = 0;
    while (i < n) {
      const ch = cssText.charCodeAt(i);
      if (quote) {
        if (ch === 92) { i += 2; continue; }
        if (ch === quote) quote = 0;
      } else if (ch === 34 || ch === 39) {
        quote = ch;
      } else if (ch === 40) {
        depth++;
      } else if (ch === 41 && depth > 0) {
        depth--;
      } else if (depth === 0) {
        if (ch === 58 && colon === -1) colon = i;
        else if (ch === 59) break;
      }
      i++;
    }
    if (colon !== -1) {
      const name = cssText.slice(nameStart, colon).trim().toLowerCase();
      if (name === target) {
        let rawVal = cssText.slice(colon + 1, i).trim();
        let imp = false;
        if (/!\s*important$/i.test(rawVal)) {
          imp = true;
          rawVal = rawVal.replace(/!\s*important$/i, '').trim();
        }
        if (rawVal) found = { val: rawVal, imp };
      }
    }
    i++;
  }
  return found;
}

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

function compileCssomStyleDecl(style, getFullSel, wrappers, sheetId, transformer, varGraph, onVarUse, opts, seen, stats = null) {
  const len = style.length;
  if (len === 0) return '';

  let nMatched = 0;
  let hasBg = false;
  let hasBgImgProp = false;
  let hasBgColorProp = false;
  let hasTextColorProp = false;
  let hasShadow = false;
  let hasBgClip = false;
  let hasMask = false;
  let hasStroke = false;
  let hasFill = false;
  let hasPaintOrder = false;
  let hasBorderColor = false;
  let borderSideMask = 0;
  let hasDim = false;
  for (let i = 0; i < len; i++) {
    const p = style[i];
    if (p.charCodeAt(0) === 45 && p.charCodeAt(1) === 45) {
      _cssomMatchedProps[nMatched++] = p;
    } else if (p === 'color-scheme') {
      _cssomMatchedProps[nMatched++] = p;
    } else if (getPropRole(p)) {
      _cssomMatchedProps[nMatched++] = p;
      if (p === 'background-color') { hasBg = true; hasBgColorProp = true; }
      else if (p === 'background-image') { hasBg = true; hasBgImgProp = true; }
      else if (p === 'background') { hasBg = true; hasBgImgProp = true; }
      else if (p === 'color') hasTextColorProp = true;
      else if (p === 'box-shadow' || p === '-webkit-box-shadow') hasShadow = true;
      else if (p === 'stroke') hasStroke = true;
      else if (p === 'fill') hasFill = true;
      else if (p === 'border-top-color') { hasBorderColor = true; borderSideMask |= 1; }
      else if (p === 'border-right-color') { hasBorderColor = true; borderSideMask |= 2; }
      else if (p === 'border-bottom-color') { hasBorderColor = true; borderSideMask |= 4; }
      else if (p === 'border-left-color') { hasBorderColor = true; borderSideMask |= 8; }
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
  if (nMatched === 0) return '';

  const selector = getFullSel();
  if (!selector) return '';

  const isTextClip = hasBgClip &&
    (style.getPropertyValue('background-clip') || style.getPropertyValue('-webkit-background-clip') || '').trim().toLowerCase() === 'text';
  const rawShadow = hasShadow && hasBg
    ? (style.getPropertyValue('box-shadow') || style.getPropertyValue('-webkit-box-shadow'))
    : null;
  const elevateWhite = !isTextClip && !!transformer.elevatedCss && !!rawShadow && hasElevatedDropShadow(rawShadow);
  const paintOrder = hasPaintOrder ? (style.getPropertyValue('paint-order') || '').trim().toLowerCase() : '';
  const rawStroke = hasStroke ? style.getPropertyValue('stroke') : null;
  const rawFill = hasFill ? style.getPropertyValue('fill') : null;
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
  let hasAnySolidBorder = false;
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
      if (solidSides >= 1 && hasShadow) {
        const sideProp = solidSideIdx === 0 ? 'border-top-style' : solidSideIdx === 1 ? 'border-right-style' : solidSideIdx === 2 ? 'border-bottom-style' : 'border-left-style';
        const st = style.getPropertyValue(sideProp);
        if (st && st !== 'none' && st !== 'hidden') hasAnySolidBorder = true;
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

  let ruleBgRaw = '';
  let ruleBgRgb = null;
  if (hasBgColorProp && hasBorderColor) {
    const rawBg = (style.getPropertyValue('background-color') || '').trim().toLowerCase();
    if (rawBg && rawBg !== 'initial' && rawBg !== 'transparent' && rawBg !== 'rgba(0, 0, 0, 0)') {
      ruleBgRaw = rawBg;
      if (rawBg.indexOf('var(') === -1) ruleBgRgb = parseColor(rawBg);
    }
  }

  const needsRoleCtx = isTextClip || isMaskIconRule || isThinBarRule || isSmallIconBox || isPartialIconBorder || hasStroke || hasFill;
  const roleCtx = needsRoleCtx ? {
    isTextClip, isMaskIconRule, isThinBarRule, isSmallIconBox, isPartialIconBorder,
    hasLightSvgStrokeHalo, isSvgBgFillSel, gFlags, isCssText: false,
  } : null;
  const skipShadowRim = hasAnySolidBorder || (hasShadow && isNonCardShadowSelector(selector));
  const shadowOpts = (isThinBarRule || skipShadowRim)
    ? (opts ? { ...opts, _thinBarShadow: isThinBarRule, _hasSolidBorder: skipShadowRim } : { _thinBarShadow: isThinBarRule, _hasSolidBorder: skipShadowRim })
    : opts;
  let skipIconFilter = false;
  if (hasBgImgProp && opts && opts.smartIcons) {
    let hasOwnBgOrColor = hasTextColorProp;
    if (!hasOwnBgOrColor && hasBgColorProp) {
      const bgc = (style.getPropertyValue('background-color') || '').trim().toLowerCase();
      if (bgc && bgc !== 'initial' && bgc !== 'transparent' && bgc !== 'rgba(0, 0, 0, 0)') hasOwnBgOrColor = true;
    }
    skipIconFilter = shouldSkipMaterialIconFilter(selector, hasOwnBgOrColor);
  }
  const bgImgOpts = skipIconFilter ? { ...opts, _skipIconFilter: true } : opts;

  let body = '';
  let pendingShorthands = null;
  let sawBgColorInitial = false;
  let sawBgImageInitial = false;
  let emittedBgImageNone = false;
  let bgColorImp = false;
  let bgImgImp = false;
  let btc = null, brc = null, bbc = null, blc = null;

  for (let i = 0; i < nMatched; i++) {
    const prop = _cssomMatchedProps[i];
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

    // Reuse pre-scanned property values without crossing back into C++/Xray CSSOM!
    let val;
    if (prop === 'border-top-color' && preBtc !== null) val = preBtc;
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
      } else {
        continue;
      }
    }
    if (prop === 'background-image' && val === 'none') {
      sawBgImageInitial = true;
      const imp = style.getPropertyPriority(prop) === 'important';
      bgImgImp = bgImgImp || imp;
      if (seen && seen.bgImg) {
        emittedBgImageNone = true;
        body += `background-image:none${imp ? '!important' : ''};`;
      }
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
        const declVal = `${triVal}${imp ? '!important' : ''};`;
        if (prop === 'border-top-color') btc = declVal;
        else if (prop === 'border-right-color') brc = declVal;
        else if (prop === 'border-bottom-color') bbc = declVal;
        else blc = declVal;
        continue;
      }
    }

    let roleOverride = roleCtx ? resolveRoleOverride(prop, val, roleCtx) : 0;
    if (!roleOverride && ruleBgRaw && prop.startsWith('border') && doesBorderMatchBg(ruleBgRaw, ruleBgRgb, prop, val)) {
      if (elevateWhite && isPureWhiteBg(ruleBgRaw)) {
        if (seen) seen.border = true;
        const declVal = `${transformer.elevatedCss}${imp ? '!important' : ''};`;
        if (prop === 'border-top-color') btc = declVal;
        else if (prop === 'border-right-color') brc = declVal;
        else if (prop === 'border-bottom-color') bbc = declVal;
        else if (prop === 'border-left-color') blc = declVal;
        else body += `${prop}:${declVal}`;
        continue;
      }
      roleOverride = ROLE.BG;
    }
    const declOpts = (prop === 'box-shadow' || prop === '-webkit-box-shadow')
      ? shadowOpts
      : (prop === 'background-image' || prop === 'background') ? bgImgOpts : opts;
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

  if (sawBgColorInitial && (!seen || seen.bg)) {
    body += `background-color:transparent${bgColorImp ? '!important' : ''};`;
  }
  if (sawBgImageInitial && !emittedBgImageNone && (!seen || seen.bgImg)) {
    body += `background-image:none${bgImgImp ? '!important' : ''};`;
  }

  if (pendingShorthands) {
    body += tryCollapseShorthands(pendingShorthands, _collapseBorderKeys, 'border', 'border-color', style, transformer, onVarUse, opts, seen);
    body += tryCollapseShorthands(pendingShorthands, _collapseBlockKeys, 'border-block', 'border-block-color', style, transformer, onVarUse, opts, seen);
    body += tryCollapseShorthands(pendingShorthands, _collapseInlineKeys, 'border-inline', 'border-inline-color', style, transformer, onVarUse, opts, seen);

    let rawCssText = null;
    for (const [sh, savedImp] of pendingShorthands) {
      let shVal = style.getPropertyValue(sh);
      let fromCssText = false;
      let extractedImp = false;
      if (!shVal) {
        // Pending-substitution shorthand whose longhand was overridden (e.g. `background: linear-gradient(..., var(--bg)); background-repeat: no-repeat;`)
        if (rawCssText === null) rawCssText = style.cssText || '';
        const ext = extractDeclFromCssText(rawCssText, sh);
        if (ext && ext.val) {
          shVal = ext.val;
          extractedImp = ext.imp;
          fromCssText = true;
        } else if (stats && (sh === 'background' || sh.startsWith('border') || sh === 'outline')) {
          // Blink hides pending-substitution shorthands completely (even in style.cssText: `background-image: ; background-color: ;`)
          stats.hasLossyShorthand = true;
        }
      }
      if (shVal && (shVal.indexOf('var(') !== -1 || fromCssText)) {
        const imp = savedImp || extractedImp || style.getPropertyPriority(sh) === 'important' ||
          (sh === 'background' && style.getPropertyPriority('background-color') === 'important');
        let roleOverride = isTextClip && sh === 'background' ? ROLE.TEXT : 0;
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
          // Preserve non-empty overriding longhands that would otherwise be reset by emitting the shorthand
          if (fromCssText && sh === 'background') {
            for (let li = 0; li < _bgOverrideLonghands.length; li++) {
              const lh = _bgOverrideLonghands[li];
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

const KF_SHORTHAND_FALLBACKS = ['background', 'border', 'border-top', 'border-right', 'border-bottom', 'border-left', 'outline'];

function compileCssomKeyframesRule(rule, transformer, onVarUse, opts, seen, stats) {
  const name = rule.name;
  const frames = rule.cssRules;
  if (!name || !frames || frames.length === 0) return '';

  // Fast pre-pass: skip ~95%+ of @keyframes that animate only transform/opacity/layout
  let hasColorProp = false;
  outer: for (let f = 0, fn = frames.length; f < fn; f++) {
    const st = frames[f] && frames[f].style;
    if (!st) continue;
    for (let j = 0, sn = st.length; j < sn; j++) {
      const p = st[j];
      if (getPropRole(p) || p === 'text-emphasis') { hasColorProp = true; break outer; }
    }
  }
  if (!hasColorProp) return '';

  let anyChanged = false;
  const frameParts = [];
  for (let f = 0, fn = frames.length; f < fn; f++) {
    const kf = frames[f];
    const keyText = kf && kf.keyText;
    const st = kf && kf.style;
    if (!keyText || !st) continue;
    let fBody = '';
    let sawEmpty = false;
    for (let j = 0, sn = st.length; j < sn; j++) {
      const p = st[j];
      const val = st.getPropertyValue(p);
      if (!val) { sawEmpty = true; continue; }
      const imp = st.getPropertyPriority(p) === 'important';
      if (getPropRole(p) || p === 'text-emphasis') {
        const rew = rewriteDeclaration(p, val, imp, transformer, onVarUse, opts, 0, seen);
        if (rew) {
          anyChanged = true;
          fBody += rew;
          continue;
        }
      }
      fBody += `${p}:${val}${imp ? '!important' : ''};`;
    }
    if (sawEmpty) {
      for (let s = 0; s < KF_SHORTHAND_FALLBACKS.length; s++) {
        const sh = KF_SHORTHAND_FALLBACKS[s];
        const sval = st.getPropertyValue(sh);
        if (!sval) continue;
        const imp = st.getPropertyPriority(sh) === 'important';
        const rew = rewriteDeclaration(sh, sval, imp, transformer, onVarUse, opts, 0, seen);
        if (rew) {
          anyChanged = true;
          if (!rew.startsWith(sh + ':')) fBody += `${sh}:${sval}${imp ? '!important' : ''};`;
          fBody += rew;
        } else {
          fBody += `${sh}:${sval}${imp ? '!important' : ''};`;
        }
      }
    }
    frameParts.push(`${keyText}{${fBody}}`);
  }

  if (!anyChanged) return '';
  stats.totalRules++;
  stats.rewrittenRules++;
  return `@keyframes ${name}{${frameParts.join('')}}`;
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
        let sel = null;
        let fullSel = null;
        const getFullSel = () => {
          if (sel === null) {
            sel = rule.selectorText || '';
            fullSel = sel ? combineNestedSelector(parentSel, sel) : '';
          }
          return fullSel;
        };
        const body = compileCssomStyleDecl(rule.style, getFullSel, wrappers, sheetId, transformer, varGraph, onVarUse, opts, seen, stats);

        let nestedOut = '';
        const nested = rule.cssRules;
        if (nested && nested.length > 0) {
          const fs = getFullSel();
          if (fs) {
            const prevLen = out.length;
            walkList(nested, wrappers, fs, 0);
            if (out.length > prevLen) nestedOut = out.splice(prevLen).join('');
          }
        }

        if (body || nestedOut) {
          if (sel === null) sel = rule.selectorText || '';
          stats.rewrittenRules++;
          out.push(`${sel}{${body}${nestedOut}}`);
        } else {
          stats.skippedRules++;
        }
        continue;
      }

      if (t === 7 || (t !== 1 && rule.constructor && rule.constructor.name === 'CSSKeyframesRule')) {
        const kfCss = compileCssomKeyframesRule(rule, transformer, onVarUse, opts, seen, stats);
        if (kfCss) out.push(kfCss);
        continue;
      }

      if (t === 5 || t === 6 || t === 8 || t === 10 || t === 11) continue;

      if (t === 4) {
        const cond = rule.conditionText || (rule.media ? rule.media.mediaText : '');
        if (!isPrintOnlyMedia(cond) && !isPrefersDarkMedia(cond)) {
          walkWrapped(rule.cssRules, `@media ${cond}`, wrappers, parentSel);
        }
        continue;
      }

      if (t === 12) {
        walkWrapped(rule.cssRules, `@supports ${rule.conditionText}`, wrappers, parentSel);
        continue;
      }

      if (t === 3) {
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

      const ctor = rule.constructor ? rule.constructor.name : '';
      if (ctor === 'CSSPropertyRule') {
        if (varGraph && rule.name && rule.name.startsWith('--') && !isShadowVar(rule.name) && rule.initialValue) {
          const iv = rule.initialValue.trim();
          if (iv && mightBeColorVarValue(iv)) {
            varGraph.addDef(sheetId, ':root', wrappers, rule.name, iv, false);
          }
        }
        continue;
      }
      if (ctor === 'CSSCounterStyleRule' ||
          ctor === 'CSSFontFeatureValuesRule' || ctor === 'CSSPositionTryRule') continue;

      if (ctor === 'CSSMediaRule') {
        const cond = rule.conditionText || (rule.media ? rule.media.mediaText : '');
        if (!isPrintOnlyMedia(cond) && !isPrefersDarkMedia(cond)) {
          walkWrapped(rule.cssRules, `@media ${cond}`, wrappers, parentSel);
        }
        continue;
      }

      if (ctor === 'CSSSupportsRule') {
        walkWrapped(rule.cssRules, `@supports ${rule.conditionText}`, wrappers, parentSel);
        continue;
      }

      if (ctor === 'CSSImportRule') {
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
        if (!rule.start && !rule.end) continue; // Prelude-less implicit @scope would leak globally in adoptedStyleSheets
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
        const body = compileCssomStyleDecl(rule.style, () => parentSel, wrappers, sheetId, transformer, varGraph, onVarUse, opts, seen);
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

  let css = out.join('');
  if (css && initWrappers.length > 0) css = `${initWrappers[0]}{${css}}`;
  if (layerStatements.length > 0 && startRuleIdx === 0) {
    css = layerStatements.join('') + css;
  }
  return { css, rules: out, layerStatements, crossOriginImports, stats };
}
