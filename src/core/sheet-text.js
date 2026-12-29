// Lossless CSS text & high-speed zero-AST flat streaming stylesheet compiler.
// Lazy-loaded on demand when compiling >= 4 KB inline <style> sheets, cross-origin <link> CSS,
// or lossy CSSOM pending-substitution shorthands (small pages skip parsing/compiling this module!).

import { ROLE, isShadowVar, PROP_ROLE } from './constants.js';
import { parseColor, splitWhitespaceTopLevel } from './color-parse.js';
import {
  scanCssText,
  scanFlatBodySlice,
  stripInlineComments,
  detachSlice,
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
  DF_BORDER_SIDE_MULTI,
  DF_COLOR_SCHEME,
  DF_URL,
  DF_BLEND,
  DF_BG_IMG,
} from './css-text-parser.js';
import { appendMediaBlendReset } from './sheet-blend.js';
import {
  BORDER_SIDE_ALL_PROPS,
  BORDER_SIDE_IDX,
  COLOR_SWATCH_HINT_RE,
  classifyColorSwatchSelector,
  flushBorderSides,
  applySeenMask,
  SVG_TEXT_HALO_SEL_RE,
  SVG_BG_FILL_SEL_RE,
  G_ZERO,
  G_SMALL_W,
  G_SMALL_H,
  isThinBarGeometry,
  combineNestedSelector,
  isLightNeutral,
  isLightOnlyColorScheme,
  isPureWhiteBg,
  rewriteTriangleBorderVal,
  hasThickOrMissingBorderWidth,
  isPrefersDarkMedia,
  isForcedColorsOnlyMedia,
  hasElevatedDropShadow,
  resolveRoleOverride,
  rewriteDeclaration,
  shouldSkipMaterialIconFilter,
  isNonCardShadowSelector,
  doesBorderMatchBg,
} from './sheet-decl.js';
import { extractBgImageValue, resolveCssUrls } from './sheet-url.js';
import { stripPrintFromMedia, TEXT_GRADIENT_SEL_RE, collectBorderedTokens, matchesBorderedToken } from './sheet-decl-helpers.js';
import { createRuleCoalescer, isUnsafeCoalesceSelector } from './sheet-coalesce.js';

const _textRoleCtx = { swatchKind: 0, isTextClip: false, isMaskIconRule: false, isThinBarRule: false, isSmallIconBox: false, isPartialIconBorder: false, hasLightSvgStrokeHalo: false, isSvgBgFillSel: false, gFlags: 0, isCssText: true };
const _textBorderScratch = [null, null, null, null];

const NOOP_RESET_RE = /\b(?:transparent|none|initial|currentcolor)\b/i;
const BORDER_DOUBLE_RE = /\bdouble\b/i;
const BORDER_TRANSP_RE = /\btransparent\b/i;
const ONLY_NONE_RE = /^\s*none\s*$/i;
const ONLY_NONE_ZERO_RE = /^\s*(?:none|0(?:px)?)\s*$/i;
const WORD_NONE_RE = /\bnone\b/i;

function computeBodySeenMask(body, dFlags) {
  let m = 0;
  if (dFlags & DF_BG) m |= 1;
  if (dFlags & (DF_BORDER_SIDE | DF_BORDER_FULL | DF_BORDER_COLOR)) m |= 8;
  if (dFlags & DF_SHADOW) m |= 4;
  if (dFlags & DF_FILL) m |= 32;
  if (dFlags & DF_STROKE) m |= 64;
  if (body.indexOf('background') !== -1) {
    if (body.indexOf('background-image:') !== -1 || body.indexOf('background:') !== -1) m |= 2;
    if (body.indexOf('background-image:none') !== -1) m |= 256;
  }
  if (body.indexOf('text-shadow:') !== -1) m |= 16;
  if (body.indexOf('border-image') !== -1) m |= 512;
  if (!(m & 8) && body.indexOf('outline') !== -1) m |= 8;
  return m;
}


/**
 * Compile raw CSS text (or a pre-scanned `scanCssText()` object).
 */
export function compileCssText(cssText, sheetId, transformer, varGraph, opts = null, baseHref = '', preScanned = null) {
  const onVarUse = varGraph ? (name, role) => varGraph.addUse(name, role) : null;
  if (varGraph && (!opts || opts.varGraph !== varGraph)) {
    opts = opts ? { ...opts, varGraph } : { varGraph };
  }
  const seen = (opts && opts.seen) || { bg: false, bgImg: false, bgImgNone: false, shadow: false, textShadow: false, border: false, borderImg: false, fill: false, stroke: false };
  if (!seen._borderedTokens) seen._borderedTokens = new Set();
  const borderedTokens = seen._borderedTokens;
  const stats = { totalRules: 0, rewrittenRules: 0, skippedRules: 0 };
  const extraRules = [];
  let fastShadowOptsCache = null;
  let skipIconOptsCache = null;
  let complexShadowOpts = null;
  const bgLonghandsPool = new Map();

  function emitDecls(decls, fullSel, wrappers, gFlags = 0, dFlags = -1, varUseCb = onVarUse, rawSel = fullSel, isNested = false) {
    bgLonghandsPool.clear();
    const bgLonghands = bgLonghandsPool;
    const nDecls = decls.length;
    if (nDecls === 0) return '';

    // Fast path (~95%+ of rules!): skip pre-scan when no geometry/mask/bg-clip/SVG/border-triangle/shadow-border interaction exists!
    const hasShadowAndBg = (dFlags & (DF_SHADOW | DF_BG)) === (DF_SHADOW | DF_BG);
    const hasShadowAndBorder = (dFlags & DF_SHADOW) !== 0 && (dFlags & (DF_BORDER_SIDE | DF_BORDER_FULL)) !== 0;
    const hasBgAndBorder = (dFlags & DF_BG) !== 0 && (dFlags & (DF_BORDER_SIDE | DF_BORDER_FULL)) !== 0;
    const hasMultiBorderOrGeo =
      (dFlags & DF_BORDER_SIDE_MULTI) !== 0 ||
      ((dFlags & DF_BORDER_SIDE) !== 0 && (gFlags !== 0 || (dFlags & DF_BORDER_FULL) !== 0));
    if ((dFlags & DF_MASK) !== 0) seen.maskImg = true;
    const swatchKind = fullSel.length >= 6 && COLOR_SWATCH_HINT_RE.test(fullSel) ? classifyColorSwatchSelector(fullSel) : 0;
    const needsComplex =
      swatchKind !== 0 ||
      dFlags === -1 ||
      gFlags !== 0 ||
      (dFlags & (DF_BG_CLIP | DF_MASK | DF_PAINT_ORDER | DF_STROKE | DF_FILL | DF_BORDER_COLOR)) !== 0 ||
      ((dFlags & (DF_BG | DF_BG_IMG)) !== 0 && fullSel.length >= 12 && fullSel.indexOf('-') !== -1 && TEXT_GRADIENT_SEL_RE.test(fullSel)) ||
      hasShadowAndBorder ||
      hasBgAndBorder ||
      hasMultiBorderOrGeo;

    if (!needsComplex) {
      let elevateWhite = false;
      if (hasShadowAndBg && transformer.elevatedCss) {
        let hasWhiteBg = false;
        let shadowVal = '';
        for (let i = 0; i < nDecls; i++) {
          const p = decls[i][0];
          if ((p === 'background-color' || p === 'background') && isPureWhiteBg(decls[i][1])) hasWhiteBg = true;
          else if (p === 'box-shadow' || p === '-webkit-box-shadow') shadowVal = decls[i][1];
        }
        if (hasWhiteBg && shadowVal && hasElevatedDropShadow(shadowVal)) elevateWhite = true;
      }
      if ((dFlags & (DF_BORDER_FULL | DF_BORDER_SIDE)) !== 0) {
        for (let i = 0; i < nDecls; i++) {
          const p = decls[i][0], v = decls[i][1];
          if ((p === 'border' || p === 'border-color' || BORDER_SIDE_ALL_PROPS.has(p)) && !BORDER_TRANSP_RE.test(v) && !ONLY_NONE_ZERO_RE.test(v) && !WORD_NONE_RE.test(v)) {
            collectBorderedTokens(fullSel, borderedTokens); break;
          }
        }
      }
      const isFastShadowOnlyBordered = (dFlags & DF_SHADOW) !== 0 && !(dFlags & (DF_BG | DF_BG_IMG | DF_BORDER_SIDE | DF_BORDER_FULL | DF_BORDER_COLOR)) && matchesBorderedToken(fullSel, borderedTokens);
      const skipFastShadowRim = (dFlags & DF_SHADOW) !== 0 && (isNonCardShadowSelector(fullSel) || isFastShadowOnlyBordered);
      const fastShadowOpts = skipFastShadowRim
        ? (fastShadowOptsCache || (fastShadowOptsCache = opts ? { ...opts, _hasSolidBorder: true } : { _hasSolidBorder: true }))
        : opts;
      let body = '';
      let bgImgOpts = undefined;
      let emittedBgShorthand = false;
      for (let i = 0; i < nDecls; i++) {
        const d = decls[i];
        const prop = d[0];
        if (prop.charCodeAt(0) === 45 && prop.charCodeAt(1) === 45) {
          if (varGraph && !isShadowVar(prop)) varGraph.addDef(sheetId, fullSel, wrappers, prop, d[1], d[2]);
          continue;
        }
        if (prop === 'background-repeat' || prop === 'background-position' || prop === 'background-size' || prop === 'background-attachment' || prop === 'background-origin') {
          bgLonghands.set(prop, `${d[1]}${d[2] ? '!important' : ''}`);
          continue;
        }
        if (prop === 'color-scheme') {
          if (!(opts && opts.isSubframe) && isLightOnlyColorScheme(d[1])) body += `color-scheme:dark${d[2] ? '!important' : ''};`;
          continue;
        }
        if (prop === 'mix-blend-mode' || prop === 'background-blend-mode') {
          body += appendMediaBlendReset(d[1], d[2], fullSel, rawSel, isNested, extraRules, prop);
          continue;
        }
        if (elevateWhite && (prop === 'background-color' || prop === 'background') && isPureWhiteBg(d[1])) {
          seen.bg = true;
          body += `background-color:${transformer.elevatedCss}${d[2] ? '!important' : ''};`;
          continue;
        }
        let declOpts = (prop === 'box-shadow' || prop === '-webkit-box-shadow') ? fastShadowOpts : opts;
        if ((prop === 'background-image' || prop === 'background') && opts && opts.smartIcons && (d[1].indexOf('url(') !== -1 || d[1].indexOf('URL(') !== -1)) {
          if (bgImgOpts === undefined) {
            let hasOwnBgOrColor = false;
            for (let k = 0; k < nDecls; k++) {
              const kp = decls[k][0];
              if (kp === 'background-color' || kp === 'color') { hasOwnBgOrColor = true; break; }
            }
            bgImgOpts = shouldSkipMaterialIconFilter(fullSel, hasOwnBgOrColor)
              ? (skipIconOptsCache || (skipIconOptsCache = { ...opts, _skipIconFilter: true }))
              : opts;
          }
          declOpts = bgImgOpts;
        }
        let decl = rewriteDeclaration(prop, d[1], d[2], transformer, varUseCb, declOpts, 0, seen);
        if (prop === 'background-image' || prop === 'background') {
          if (seen && seen.bgImgNone && (!decl || (decl.indexOf('background-image:') === -1 && decl.indexOf('background:') === -1))) {
            const preserved = extractBgImageValue(prop, d[1], baseHref);
            if (preserved) {
              seen.bgImg = true;
              decl = (decl || '') + `background-image:${preserved}${d[2] ? '!important' : ''};`;
            }
          } else if (decl && baseHref && (decl.indexOf('url(') !== -1 || decl.indexOf('URL(') !== -1)) {
            decl = resolveCssUrls(decl, baseHref);
          }
        }
        if (decl) {
          if (prop === 'background' && decl.startsWith('background:')) {
            emittedBgShorthand = true;
            if (bgLonghands) bgLonghands.clear();
          }
          body += decl;
        }
      }
      if (emittedBgShorthand && bgLonghands && bgLonghands.size > 0) {
        for (const [lp, lv] of bgLonghands) body += `${lp}:${lv};`;
      }
      bgLonghandsPool.clear();
      return body;
    }

    let explicitBgClip = false;
    let isTextClip = TEXT_GRADIENT_SEL_RE.test(fullSel);
    let hasShadow = false;
    let hasPaintOrderStroke = false;
    let isMaskIconRule = false;
    let rawStrokeVal = '';
    let rawFillVal = '';
    let ruleBgRaw = '';
    let transpBorderSides = 0;
    let solidBorderSides = 0;
    let solidBorderVal = '';
    let hasDoubleBorder = false;
    let hasFullBorderDecl = false;
    let hasOwnBgOrColor = false;

    let bgClipImp = false;
    let bgImgOpts = undefined;
    for (let i = 0; i < nDecls; i++) {
      const p = decls[i][0];
      const v = decls[i][1];
      if ((p === 'background-clip' || p === '-webkit-background-clip') && v === 'text') {
        explicitBgClip = true;
        isTextClip = true;
        if (decls[i][2]) bgClipImp = true;
      } else if (p === '-webkit-text-fill-color' && v.trim().toLowerCase() === 'transparent') {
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
      } else if (p === 'background-color') {
        ruleBgRaw = v.trim().toLowerCase();
        hasOwnBgOrColor = true;
      } else if (p === 'background' && !ruleBgRaw) {
        const tv = v.trim();
        if (tv && tv.indexOf('url(') === -1 && tv.indexOf('gradient(') === -1) ruleBgRaw = tv.toLowerCase();
      } else if (p === 'color') {
        hasOwnBgOrColor = true;
      } else if (BORDER_SIDE_ALL_PROPS.has(p)) {
        if (BORDER_DOUBLE_RE.test(v)) hasDoubleBorder = true;
        if (BORDER_TRANSP_RE.test(v)) transpBorderSides++;
        else if (!ONLY_NONE_RE.test(v)) { solidBorderSides++; solidBorderVal = v; }
      } else if (p === 'border' || p === 'border-color') {
        if (BORDER_TRANSP_RE.test(v)) transpBorderSides += 3;
        else if (!ONLY_NONE_ZERO_RE.test(v) && !WORD_NONE_RE.test(v)) hasFullBorderDecl = true;
      }
    }

    const ruleBgRgb = ruleBgRaw && ruleBgRaw.indexOf('var(') === -1 ? parseColor(ruleBgRaw) : null;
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
    if (hasFullBorderDecl || solidBorderSides >= 1) collectBorderedTokens(fullSel, borderedTokens);
    const isShadowOnlyBorderedToken = (dFlags & DF_SHADOW) !== 0 && (solidBorderSides === 0 && !hasFullBorderDecl) && !(dFlags & (DF_BG | DF_BG_IMG)) && matchesBorderedToken(fullSel, borderedTokens);
    const hasAnyBorderOrNonCard = hasFullBorderDecl || solidBorderSides >= 1 || isNonCardShadowSelector(fullSel) || isShadowOnlyBorderedToken;
    const needsRoleCtx = swatchKind === 2 || isTextClip || isMaskIconRule || isThinBarRule || isSmallIconBox || isPartialIconBorder || hasSvgPaint;
    let roleCtx = null;
    if (needsRoleCtx) {
      _textRoleCtx.swatchKind = swatchKind;
      _textRoleCtx.isTextClip = isTextClip;
      _textRoleCtx.isMaskIconRule = isMaskIconRule;
      _textRoleCtx.isThinBarRule = isThinBarRule;
      _textRoleCtx.isSmallIconBox = isSmallIconBox;
      _textRoleCtx.isPartialIconBorder = isPartialIconBorder;
      _textRoleCtx.hasLightSvgStrokeHalo = hasLightSvgStrokeHalo;
      _textRoleCtx.isSvgBgFillSel = isSvgBgFillSel;
      _textRoleCtx.gFlags = gFlags;
      roleCtx = _textRoleCtx;
    }
    let shadowOpts = opts;
    if (isThinBarRule || hasAnyBorderOrNonCard) {
      if (!complexShadowOpts) {
        complexShadowOpts = opts
          ? { ...opts, _thinBarShadow: false, _hasSolidBorder: false }
          : { _thinBarShadow: false, _hasSolidBorder: false };
      }
      complexShadowOpts._thinBarShadow = isThinBarRule;
      complexShadowOpts._hasSolidBorder = hasAnyBorderOrNonCard;
      shadowOpts = complexShadowOpts;
    }

    let body = '';
    let emittedBgShorthand = false;
    const b = _textBorderScratch;
    b[0] = b[1] = b[2] = b[3] = null;
    for (let i = 0; i < nDecls; i++) {
      const [prop, val, imp] = decls[i];
      if (prop === 'background-clip' || prop === '-webkit-background-clip' || prop === 'paint-order' || prop === '_mask-icon') continue;
      if (prop === 'background-repeat' || prop === 'background-position' || prop === 'background-size' || prop === 'background-attachment' || prop === 'background-origin') {
        bgLonghands.set(prop, `${val}${imp ? '!important' : ''}`);
        continue;
      }
      if (prop === 'color-scheme') {
        if (!(opts && opts.isSubframe) && isLightOnlyColorScheme(val)) body += `color-scheme:dark${imp ? '!important' : ''};`;
        continue;
      }
      if (prop === 'mix-blend-mode' || prop === 'background-blend-mode') {
        body += appendMediaBlendReset(val, imp, fullSel, rawSel, isNested, extraRules, prop);
        continue;
      }
      if (prop.charCodeAt(0) === 45 && prop.charCodeAt(1) === 45) {
        if (varGraph && !isShadowVar(prop)) varGraph.addDef(sheetId, fullSel, wrappers, prop, val, imp);
        continue;
      }
      if (swatchKind === 1 && (prop === 'background' || prop === 'background-color' || prop === 'background-image')) continue;
      if (elevateWhite && (prop === 'background-color' || prop === 'background') && isPureWhiteBg(val)) {
        seen.bg = true;
        body += `background-color:${transformer.elevatedCss}${imp ? '!important' : ''};`;
        continue;
      }
      if (prop === 'border-color' && /transparent/i.test(val)) {
        const toks = splitWhitespaceTopLevel(val.trim());
        if (toks.length >= 3) {
          let tCnt = 0;
          for (let t = 0; t < toks.length; t++) if (toks[t].toLowerCase() === 'transparent') tCnt++;
          if (tCnt >= 2 && tCnt < toks.length) {
            const triVal = rewriteTriangleBorderVal(val, transformer, varUseCb, opts);
            if (triVal) {
              seen.border = true;
              body += `border-color:${triVal}${imp ? '!important' : ''};`;
              continue;
            }
          }
        }
      }
      if (isTriangleRule && BORDER_SIDE_ALL_PROPS.has(prop) && !/\btransparent\b/i.test(val)) {
        const triVal = rewriteTriangleBorderVal(val, transformer, varUseCb, opts);
        if (triVal) {
          seen.border = true;
          const declVal = `${triVal}${imp ? '!important' : ''};`;
          const si = BORDER_SIDE_IDX[prop];
          if (si !== undefined) b[si] = declVal;
          else body += `${prop}:${declVal}`;
          continue;
        }
      }
      let roleOverride = roleCtx ? resolveRoleOverride(prop, val, roleCtx) : 0;
      if (!roleOverride && ruleBgRaw && prop.startsWith('border') && doesBorderMatchBg(ruleBgRaw, ruleBgRgb, prop, val)) {
        if (elevateWhite && isPureWhiteBg(ruleBgRaw)) {
          seen.border = true;
          const targetProp = prop === 'border' ? 'border-color' : (prop.endsWith('-color') ? prop : prop + '-color');
          const declVal = `${transformer.elevatedCss}${imp ? '!important' : ''};`;
          const si = BORDER_SIDE_IDX[targetProp];
          if (si !== undefined) b[si] = declVal;
          else body += `${targetProp}:${declVal}`;
          continue;
        }
        roleOverride = ROLE.BG;
      }
      const declOpts = (prop === 'box-shadow' || prop === '-webkit-box-shadow')
        ? shadowOpts
        : (prop === 'background-image' || prop === 'background') && opts && opts.smartIcons && !hasOwnBgOrColor
          ? (skipIconOptsCache || (skipIconOptsCache = { ...opts, _skipIconFilter: true }))
          : opts;
      let decl = rewriteDeclaration(prop, val, imp, transformer, varUseCb, declOpts, roleOverride, seen);
      if (prop === 'background-image' || prop === 'background') {
        if (seen && seen.bgImgNone && (!decl || (decl.indexOf('background-image:') === -1 && decl.indexOf('background:') === -1))) {
          const preserved = extractBgImageValue(prop, val, baseHref);
          if (preserved) {
            seen.bgImg = true;
            decl = (decl || '') + `background-image:${preserved}${imp ? '!important' : ''};`;
          }
        } else if (decl && baseHref && (decl.indexOf('url(') !== -1 || decl.indexOf('URL(') !== -1)) {
          decl = resolveCssUrls(decl, baseHref);
        }
      }
      if (!decl) continue;
      if (prop === 'background' && decl.startsWith('background:')) {
        emittedBgShorthand = true;
        if (bgLonghands) bgLonghands.clear();
        if (imp) bgClipImp = true;
      }
      const si = BORDER_SIDE_IDX[prop];
      if (si !== undefined) b[si] = decl.slice(prop.length + 1);
      else {
        if (prop === 'border' || prop === 'border-color') {
          b[0] = b[1] = b[2] = b[3] = null;
        } else {
          const rsi = BORDER_SIDE_IDX[prop + '-color'];
          if (rsi !== undefined) b[rsi] = null;
        }
        body += decl;
      }
    }
    if (emittedBgShorthand && bgLonghands && bgLonghands.size > 0) {
      for (const [lp, lv] of bgLonghands) body += `${lp}:${lv};`;
    }
    if (explicitBgClip && emittedBgShorthand) {
      const cImp = bgClipImp ? '!important' : '';
      body += `-webkit-background-clip:text${cImp};background-clip:text${cImp};`;
    }
    if (isTextClip && !(dFlags & (DF_BG | DF_BG_IMG)) && varGraph) {
      if (varUseCb) varUseCb('--tw-gradient-stops', ROLE.TEXT);
      body += '--_dl-b-tw-gradient-stops:var(--_dl-t-tw-gradient-stops, var(--tw-gradient-stops));';
    }
    bgLonghandsPool.clear();
    return body + flushBorderSides(b);
  }

  function emitNodes(nodes, wrappers, parentSel) {
    const parts = [];
    const coalescer = createRuleCoalescer(parts);
    for (let i = 0; i < nodes.length; ) {
      const node = nodes[i];
      if (node.t === 'p') {
        if (varGraph && !isShadowVar(node.n)) {
          varGraph.addDef(sheetId, ':root', wrappers, node.n, node.v, false);
        }
        i++;
        continue;
      }
      if (node.t === 'd') {
        const body = emitDecls(node.d, parentSel, wrappers, 0, node.f ?? 0, onVarUse, parentSel, true);
        if (body) { coalescer.flush(); parts.push(body); }
        i++;
        continue;
      }
      if (node.t === 'r') {
        stats.totalRules++;
        const fullSel = combineNestedSelector(parentSel, node.s);
        const body = emitDecls(node.d, fullSel, wrappers, node.g || 0, node.f ?? 0, onVarUse, node.s, !!parentSel);
        const extraOut = extraRules.length ? extraRules.splice(0).join('') : '';
        const childCss = node.c ? emitNodes(node.c, wrappers, fullSel) : '';
        if (body || childCss || extraOut) {
          stats.rewrittenRules++;
          if (body && !childCss && !extraOut) {
            // Simple rule: use coalescer for adjacent identical-body rules
            coalescer.push(node.s, body);
          } else {
            coalescer.flush();
            if (body || childCss) parts.push(`${node.s}{${body}${childCss}}`);
            if (extraOut) parts.push(extraOut);
          }
        } else {
          stats.skippedRules++;
        }
        i++;
        continue;
      }
      if (node.t === 'k') {
        coalescer.flush();
        const kfCss = emitKeyframesList(node.h, node.c);
        if (kfCss) parts.push(kfCss);
        i++;
        continue;
      }
      if (node.t === 'a') {
        coalescer.flush();
        let h = node.h;
        if (node.name === 'media') {
          const cleanM = stripPrintFromMedia(node.prelude);
          if (cleanM === null || isPrefersDarkMedia(cleanM) || (!(opts && opts.forcedColors) && isForcedColorsOnlyMedia(cleanM))) { i++; continue; }
          if (cleanM !== node.prelude) h = `@media ${cleanM}`;
        }
        // Prelude-less implicit `@scope { ... }` scopes to its owning <style>'s parent element;
        // emit with stamped scopeAttr if provided, otherwise skip to avoid global leakage.
        if (node.name === 'scope' && !node.prelude) {
          if (opts && opts.scopeAttr) h = `@scope ([${opts.scopeAttr}])`;
          else { i++; continue; }
        }
        // Merge strictly adjacent identical wrappers (NEVER merge anonymous `@layer` blocks!)
        const nextWrappers = [...wrappers, h];
        let combined = emitNodes(node.c, nextWrappers, parentSel);
        let j = i + 1;
        while (h !== '@layer' && j < nodes.length && nodes[j].t === 'a' && nodes[j].h === h) {
          const nextInner = emitNodes(nodes[j].c, nextWrappers, parentSel);
          if (nextInner) combined = combined ? `${combined}${nextInner}` : nextInner;
          j++;
        }
        if (combined) parts.push(`${h}{${combined}}`);
        i = j;
        continue;
      }
      i++;
    }
    coalescer.flush();
    return parts.join('');
  }

  function emitKeyframesList(header, frames) {
    let anyChanged = false;
    const frameParts = [];
    for (let f = 0; f < frames.length; f++) {
      const fr = frames[f];
      let fBody = '';
      for (let k = 0; k < fr.d.length; k++) {
        const [prop, val, imp] = fr.d[k];
        if (PROP_ROLE.has(prop) || prop === 'text-emphasis') {
          const rew = rewriteDeclaration(prop, val, imp, transformer, onVarUse, opts, 0, seen);
          if (rew) {
            anyChanged = true;
            if (!rew.startsWith(prop + ':')) fBody += `${prop}:${val}${imp ? '!important' : ''};`;
            fBody += rew;
            continue;
          }
        }
        fBody += `${prop}:${val}${imp ? '!important' : ''};`;
      }
      frameParts.push(`${fr.s}{${fBody}}`);
    }
    if (!anyChanged) return '';
    stats.totalRules++;
    stats.rewrittenRules++;
    return `${header}{${frameParts.join('')}}`;
  }

  function resolveImports(rawImports) {
    const crossOriginImports = [];
    for (let i = 0; i < rawImports.length; i++) {
      const imp = rawImports[i];
      let rest = (imp.media || '').trim();
      const wrappers = [];
      let matchedCond = true;
      while (matchedCond && rest) {
        matchedCond = false;
        const lm = rest.match(/^layer(?:\(\s*([^)]*)\s*\))?(?:\s+|$)/i);
        if (lm) {
          const ln = lm[1] ? lm[1].trim() : '';
          wrappers.push(ln ? `@layer ${ln}` : '@layer');
          rest = rest.slice(lm[0].length).trim();
          matchedCond = true;
          continue;
        }
        const sm = rest.match(/^supports\(\s*/i);
        if (sm) {
          const prevLen = rest.length;
          let depth = 1, si = sm[0].length;
          while (si < rest.length && depth > 0) {
            const sc = rest.charCodeAt(si);
            if (sc === 40) depth++;
            else if (sc === 41) depth--;
            si++;
          }
          const sup = rest.slice(sm[0].length, si - 1).trim();
          if (sup) wrappers.push(`@supports (${sup})`);
          rest = rest.slice(si).trim();
          if (rest.length < prevLen) matchedCond = true;
        }
      }
      if (rest) {
        const cleanM = stripPrintFromMedia(rest);
        if (cleanM === null || isPrefersDarkMedia(cleanM)) continue;
        if (cleanM && !/^\s*all\s*$/i.test(cleanM)) wrappers.push(`@media ${cleanM}`);
      }
      let abs = imp.url;
      try { abs = new URL(imp.url, baseHref || undefined).href; } catch {}
      crossOriginImports.push({ url: abs, wrappers });
    }
    return crossOriginImports;
  }

  // Fast-path: re-emit a large flat stylesheet from its compact deduplicated retheme plan
  // (compiles only unique rule bodies once instead of re-scanning 10,000+ rules on slider drags!).
  if (preScanned && preScanned._flatPlan) {
    const { bodies, sels, idx, stats: pStats } = preScanned;
    const nb = bodies.length;
    const compiled = new Array(nb);
    let activeCapUses = null;
    const captureVarUse = (vn, vr) => {
      if (!activeCapUses) activeCapUses = [];
      activeCapUses.push(vn, vr);
      if (onVarUse) onVarUse(vn, vr);
    };
    for (let b = 0; b < nb; b++) {
      const raw = bodies[b];
      const flatRes = scanFlatBodySlice(raw, 0, raw.length, null, null);
      if (!flatRes) { compiled[b] = ''; continue; }
      activeCapUses = null;
      const body = emitDecls(flatRes.decls, '', [], flatRes.gFlags, flatRes.dFlags, captureVarUse);
      activeCapUses = null;
      if (body) {
        compiled[b] = body;
        if (!seen._all) {
          const m = computeBodySeenMask(body, flatRes.dFlags);
          if (m) applySeenMask(seen, m);
        }
      } else {
        compiled[b] = '';
      }
    }
    const nr = sels.length;
    const out = [];
    const coalescer = createRuleCoalescer(out);
    for (let i = 0; i < nr; i++) {
      const cb = compiled[idx[i]];
      if (cb) coalescer.push(sels[i], cb);
    }
    coalescer.flush();
    return { css: out.join(''), scanned: null, layerStatements: [], crossOriginImports: [], stats: { ...pStats } };
  }

  // Single-pass zero-AST direct streaming compiler for stylesheets (handles @media, quotes, comments, nesting):
  // Uses fast-segment flat scanner + cross-sheet rawBody deduplication cache!
  if (!preScanned && cssText) {
    const sharedBodyCache = transformer._rawBodyCache || null;
    let planActive = !!(opts && opts.recordFlatPlan && cssText.length >= 65536);
    const planBodies = planActive ? [] : null;
    const planBodyMap = planActive ? new Map() : null;
    const planSels = planActive ? [] : null;
    const planIdx = planActive ? [] : null;
    const recordPlanRule = (rawBody, sel) => {
      if (!planActive) return;
      let bi = planBodyMap.get(rawBody);
      if (bi === undefined) {
        if (planBodies.length >= 4096) { planActive = false; return; }
        bi = planBodies.length;
        const det = detachSlice(rawBody);
        planBodies.push(det);
        planBodyMap.set(det, bi);
      }
      planSels.push(detachSlice(sel));
      planIdx.push(bi);
    };
    let activeCapUses = null;
    const captureVarUse = (vn, vr) => {
      if (!activeCapUses) activeCapUses = [];
      activeCapUses.push(vn, vr);
      if (onVarUse) onVarUse(vn, vr);
    };
    const streamHooks = {
      skipForcedColors: !(opts && opts.forcedColors),
      scopeAttr: opts && opts.scopeAttr,
      createCoalescer: createRuleCoalescer,
      _sel: '',
      _body: '',
      onProperty(name, initVal, wrappers) {
        planActive = false;
        if (varGraph && !isShadowVar(name)) varGraph.addDef(sheetId, ':root', wrappers, name, initVal, false);
      },
      emitKeyframes(header, frames) {
        planActive = false;
        return emitKeyframesList(header, frames);
      },
      emitFlatRule(css, selStart, selEnd, noCmInSel, bodyStart, bodyEnd, wrappers) {
        if (planActive && wrappers && wrappers.length > 0) planActive = false;
        const bodyLen = bodyEnd - bodyStart;
        let rawBody = null;
        if (bodyLen > 0 && bodyLen <= 1280 && sharedBodyCache) {
          rawBody = css.slice(bodyStart, bodyEnd);
          const hit = sharedBodyCache.get(rawBody);
          if (hit !== undefined) {
            if (hit === false) {
              stats.totalRules++;
              stats.skippedRules++;
              return '';
            }
            let se = selEnd;
            if (noCmInSel) while (se > selStart && css.charCodeAt(se - 1) <= 32) se--;
            const sel = noCmInSel ? css.slice(selStart, se) : stripInlineComments(css.slice(selStart, selEnd)).trim();
            if (!sel) return '';
            if ((!hit.as || seen._all) &&
                (!hit.sv || (!SVG_TEXT_HALO_SEL_RE.test(sel) && !SVG_BG_FILL_SEL_RE.test(sel))) &&
                (!hit.gf || !isThinBarGeometry(hit.gf, sel)) &&
                (!hit.bg || sel.length < 6 || ((!((sel.length >= 12 && sel.indexOf('-') !== -1) && TEXT_GRADIENT_SEL_RE.test(sel))) && !COLOR_SWATCH_HINT_RE.test(sel)))) {
              if (!hit.nc || (!isNonCardShadowSelector(sel) && (!borderedTokens.size || !matchesBorderedToken(sel, borderedTokens)))) {
                stats.totalRules++;
                if (hit.u && onVarUse) {
                  for (let k = 0; k < hit.u.length; k += 2) onVarUse(hit.u[k], hit.u[k + 1]);
                }
                if (hit.m && !seen._all) applySeenMask(seen, hit.m);
                stats.rewrittenRules++;
                recordPlanRule(rawBody, sel);
                streamHooks._sel = sel;
                streamHooks._body = hit.b;
                return '';
              }
            }
          }
        }
        const flatRes = scanFlatBodySlice(css, bodyStart, bodyEnd, null, null);
        if (!flatRes) {
          if (rawBody !== null && sharedBodyCache.size < 4096) sharedBodyCache.set(detachSlice(rawBody), false);
          return '';
        }
        stats.totalRules++;
        let se = selEnd;
        if (noCmInSel) while (se > selStart && css.charCodeAt(se - 1) <= 32) se--;
        const sel = noCmInSel ? css.slice(selStart, se) : stripInlineComments(css.slice(selStart, selEnd)).trim();
        if (!sel) return '';
        const hasShadowOnly = (flatRes.dFlags & DF_SHADOW) !== 0;
        const hasBg = (flatRes.dFlags & (DF_BG | DF_BG_IMG | DF_BG_CLIP)) !== 0;
        const canCacheBody = rawBody !== null &&
          !flatRes.hasVarDef &&
          (flatRes.gFlags === 0 || !isThinBarGeometry(flatRes.gFlags, sel)) &&
          (flatRes.dFlags & (DF_COLOR_SCHEME | DF_URL | DF_BLEND | DF_MASK)) === 0 &&
          ((flatRes.dFlags & (DF_STROKE | DF_FILL)) === 0 || (!SVG_TEXT_HALO_SEL_RE.test(sel) && !SVG_BG_FILL_SEL_RE.test(sel))) &&
          (!hasBg || sel.length < 6 || ((!((sel.length >= 12 && sel.indexOf('-') !== -1) && TEXT_GRADIENT_SEL_RE.test(sel))) && !COLOR_SWATCH_HINT_RE.test(sel))) &&
          (!hasShadowOnly || (!isNonCardShadowSelector(sel) && (!borderedTokens.size || !matchesBorderedToken(sel, borderedTokens))));
        let body;
        if (canCacheBody) {
          if (sharedBodyCache.size >= 8192) {
            for (let j = 0; j < 512; j++) {
              const key = sharedBodyCache.keys().next().value;
              sharedBodyCache.delete(key);
            }
          }
          activeCapUses = null;
          body = emitDecls(flatRes.decls, sel, wrappers, flatRes.gFlags, flatRes.dFlags, captureVarUse);
          const capUses = activeCapUses;
          activeCapUses = null;
          if (body) {
            if (body.indexOf('filter:') === -1) {
              const hasResetWord = body.indexOf('transparent') !== -1 || body.indexOf(':none') !== -1 || body.indexOf(':initial') !== -1 || body.indexOf('currentcolor') !== -1;
              if (!hasResetWord || seen._all) {
                sharedBodyCache.set(detachSlice(rawBody), {
                  b: body,
                  u: capUses,
                  m: computeBodySeenMask(body, flatRes.dFlags),
                  as: hasResetWord,
                  nc: hasShadowOnly,
                  sv: (flatRes.dFlags & (DF_STROKE | DF_FILL)) !== 0,
                  gf: flatRes.gFlags,
                  bg: hasBg,
                });
              }
            }
          } else if (!NOOP_RESET_RE.test(rawBody) && !((flatRes.dFlags & DF_BG) && rawBody.indexOf('(') !== -1)) {
            sharedBodyCache.set(detachSlice(rawBody), false);
          }
        } else {
          body = emitDecls(flatRes.decls, sel, wrappers, flatRes.gFlags, flatRes.dFlags, onVarUse, sel, false);
        }
        const extraOut = extraRules.length ? extraRules.splice(0).join('') : '';
        if (body || extraOut) {
          if (planActive) {
            if (canCacheBody && !extraOut && body.indexOf('filter:') === -1) recordPlanRule(rawBody, sel);
            else planActive = false;
          }
          stats.rewrittenRules++;
          if (body) { streamHooks._sel = sel; streamHooks._body = body; }
          return extraOut;
        }
        stats.skippedRules++;
        return '';
      },
      emitParsedRule(selector, parsed, wrappers) {
        planActive = false;
        stats.totalRules++;
        const body = emitDecls(parsed.decls, selector, wrappers, parsed.gFlags || 0, parsed.dFlags || 0, onVarUse, selector, false);
        const extraOut = extraRules.length ? extraRules.splice(0).join('') : '';
        const childCss = parsed.children ? emitNodes(parsed.children, wrappers, selector) : '';
        if (body || childCss || extraOut) {
          stats.rewrittenRules++;
          return (body || childCss ? `${selector}{${body}${childCss}}` : '') + extraOut;
        }
        stats.skippedRules++;
        return '';
      },
    };
    const streamRes = scanCssText(cssText, streamHooks);
    let css = streamRes.css;
    if (streamRes.layerStatements.length > 0) {
      css = streamRes.layerStatements.join('\n') + (css ? '\n' + css : '');
    }
    const flatPlan = (planActive && streamRes.imports.length === 0 && streamRes.layerStatements.length === 0 && planSels.length >= 64)
      ? { _flatPlan: true, bodies: planBodies, sels: planSels, idx: new Uint16Array(planIdx), stats: { ...stats } }
      : null;
    return {
      css,
      scanned: null,
      flatPlan,
      layerStatements: streamRes.layerStatements,
      crossOriginImports: resolveImports(streamRes.imports),
      stats,
    };
  }

  const scanned = preScanned || scanCssText(cssText);
  let css = emitNodes(scanned.nodes, [], '');
  if (scanned.layerStatements.length > 0) {
    css = scanned.layerStatements.join('\n') + (css ? '\n' + css : '');
  }

  return { css, scanned, layerStatements: scanned.layerStatements, crossOriginImports: resolveImports(scanned.imports), stats };
}
