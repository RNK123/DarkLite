// Lossless CSS text & high-speed zero-AST flat streaming stylesheet compiler.
// Lazy-loaded on demand when compiling >= 4 KB inline <style> sheets, cross-origin <link> CSS,
// or lossy CSSOM pending-substitution shorthands (small pages skip parsing/compiling this module!).

import { ROLE, isShadowVar } from './constants.js';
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
  G_ZERO,
  G_SMALL_W,
  G_SMALL_H,
  isThinBarGeometry,
  combineNestedSelector,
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
import { stripPrintFromMedia, TEXT_GRADIENT_SEL_RE, collectBorderedTokens, matchesBorderedToken } from './sheet-decl-helpers.js';
import { createRuleCoalescer, dedupeDeclBody } from './sheet-coalesce.js';
import { computeSvgRuleFlags, preserveOrResolveBgImage, canReuseCachedBody } from './sheet-rule-core.js';
import { computeBodySeenMask, emitKeyframesList, resolveImportsList } from './sheet-text-helpers.js';
import { getCachedFlatPlan, setCachedFlatPlan } from './sheet-text-cache.js';

const _textRoleCtx = { swatchKind: 0, isTextClip: false, isMaskIconRule: false, isThinBarRule: false, isSmallIconBox: false, isPartialIconBorder: false, hasLightSvgStrokeHalo: false, isSvgBgFillSel: false, gFlags: 0, isCssText: true };
const _textBorderScratch = [null, null, null, null];

const NOOP_RESET_RE = /\b(?:transparent|none|initial|currentcolor)\b/i;
const BORDER_DOUBLE_RE = /\bdouble\b/i;
const BORDER_TRANSP_RE = /\btransparent\b/i;
const ONLY_NONE_RE = /^\s*none\s*$/i;
const ONLY_NONE_ZERO_RE = /^\s*(?:none|0(?:px)?)\s*$/i;
const WORD_NONE_RE = /\bnone\b/i;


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
    if (bgLonghandsPool.size !== 0) bgLonghandsPool.clear();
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
          decl = preserveOrResolveBgImage(decl, prop, d[1], d[2], seen, baseHref, true);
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
      if (bgLonghandsPool.size !== 0) bgLonghandsPool.clear();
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
    computeSvgRuleFlags(fullSel, hasPaintOrderStroke, rawStrokeVal, rawFillVal, _textRoleCtx);
    const { hasLightSvgStrokeHalo, isSvgBgFillSel } = _textRoleCtx;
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
        decl = preserveOrResolveBgImage(decl, prop, val, imp, seen, baseHref, true);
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
    if (bgLonghandsPool.size !== 0) bgLonghandsPool.clear();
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
        const kfCss = emitKeyframesList(node.h, node.c, transformer, onVarUse, opts, seen, stats);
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

  // Auto-lookup bounded LRU flatPlan cache when no explicit preScanned IR is supplied.
  if (!preScanned && cssText && cssText.length >= 4096) {
    const cached = getCachedFlatPlan(cssText, opts, baseHref);
    if (cached) preScanned = cached;
  }

  // Fast-path: re-emit a large flat stylesheet from its compact deduplicated retheme plan
  // (compiles only unique pre-parsed rule bodies once instead of re-scanning 10,000+ rules on slider drags!).
  if (preScanned && preScanned._flatPlan) {
    const { bodies, parsedBodies, sels, idx, varDefs, stats: pStats } = preScanned;
    if (varGraph && varDefs && varDefs.length > 0) {
      for (let v = 0; v < varDefs.length; v++) {
        const vd = varDefs[v];
        if (typeof vd[2] === 'string' && vd[2].charCodeAt(0) === 45 && vd[2].charCodeAt(1) === 45) {
          varGraph.addDef(sheetId, vd[0], vd[1] ? vd[1].split('\x01') : [], vd[2], vd[3], !!vd[4]);
        } else {
          varGraph.addDef(sheetId, vd[0], [], vd[1], vd[2], vd[3]);
        }
      }
    }
    const nb = bodies.length;
    const compiled = new Array(nb);
    let appliedMasks = 0;
    for (let b = 0; b < nb; b++) {
      const flatRes = parsedBodies ? parsedBodies[b] : scanFlatBodySlice(bodies[b], 0, bodies[b].length, null, null);
      if (!flatRes) { compiled[b] = ''; continue; }
      const rawOut = emitDecls(flatRes.decls, '', [], flatRes.gFlags, flatRes.dFlags, onVarUse);
      const body = rawOut ? dedupeDeclBody(rawOut) : '';
      if (body) {
        compiled[b] = body;
        if (!seen._all) {
          const m = computeBodySeenMask(body, flatRes.dFlags);
          if (m && (m & ~appliedMasks) !== 0) { applySeenMask(seen, m); appliedMasks |= m; }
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
    return {
      css: out.join(''),
      scanned: null,
      flatPlan: opts && opts.recordFlatPlan ? preScanned : null,
      layerStatements: [],
      crossOriginImports: [],
      stats: { ...pStats },
    };
  }

  // Single-pass zero-AST direct streaming compiler for stylesheets (handles @media, quotes, comments, nesting):
  // Uses fast-segment flat scanner + cross-sheet rawBody deduplication cache!
  if (!preScanned && cssText) {
    const sharedBodyCache = transformer._rawBodyCache || null;
    const wantRecordPlan = !!(opts && opts.recordFlatPlan && cssText.length >= 65536);
    let planActive = wantRecordPlan || cssText.length >= 4096;
    const planBodies = planActive ? [] : null;
    const planParsed = planActive ? [] : null;
    const planBodyMap = planActive ? new Map() : null;
    const planSels = planActive ? [] : null;
    const planIdx = planActive ? [] : null;
    const planVarDefs = planActive ? [] : null;
    const recordPlanRule = (rawBody, sel, parsed) => {
      if (!planActive) return;
      let bi = planBodyMap.get(rawBody);
      if (bi === undefined) {
        if (planBodies.length >= 4096) { planActive = false; return; }
        bi = planBodies.length;
        const det = detachSlice(rawBody);
        planBodies.push(det);
        planParsed.push(parsed || scanFlatBodySlice(det, 0, det.length, null, null));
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
    let appliedMasks = 0;
    const cacheCandidate = { as: false, sv: false, gf: 0, bg: false, nc: false };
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
        return emitKeyframesList(header, frames, transformer, onVarUse, opts, seen, stats);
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
            if ((!hit.as && !hit.sv && !hit.gf && !hit.bg && !hit.nc) || canReuseCachedBody(hit, sel, seen, borderedTokens)) {
              stats.totalRules++;
              const u = hit.u;
              if (u && onVarUse) {
                for (let k = 0, ul = u.length; k < ul; k += 2) onVarUse(u[k], u[k + 1]);
              }
              const hm = hit.m;
              if (hm && !seen._all && (hm & ~appliedMasks) !== 0) {
                applySeenMask(seen, hm);
                appliedMasks |= hm;
              }
              stats.rewrittenRules++;
              if (planActive) recordPlanRule(rawBody, sel, null);
              streamHooks._sel = sel;
              streamHooks._body = hit.b;
              return '';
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
        const hasSvg = (flatRes.dFlags & (DF_STROKE | DF_FILL)) !== 0;
        cacheCandidate.sv = hasSvg;
        cacheCandidate.gf = flatRes.gFlags;
        cacheCandidate.bg = hasBg;
        cacheCandidate.nc = hasShadowOnly;
        const canCacheBody = rawBody !== null &&
          !flatRes.hasVarDef &&
          (flatRes.dFlags & (DF_COLOR_SCHEME | DF_URL | DF_BLEND | DF_MASK)) === 0 &&
          canReuseCachedBody(cacheCandidate, sel, seen, borderedTokens);
        let body;
        if (canCacheBody) {
          if (sharedBodyCache.size >= 8192) {
            for (let j = 0; j < 512; j++) {
              const key = sharedBodyCache.keys().next().value;
              sharedBodyCache.delete(key);
            }
          }
          activeCapUses = null;
          const rawOut = emitDecls(flatRes.decls, sel, wrappers, flatRes.gFlags, flatRes.dFlags, captureVarUse);
          body = rawOut ? dedupeDeclBody(rawOut) : '';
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
        if (planActive && flatRes.hasVarDef) {
          const detSel = detachSlice(sel);
          for (let d = 0; d < flatRes.decls.length; d++) {
            const dl = flatRes.decls[d];
            if (dl[0].charCodeAt(0) === 45 && dl[0].charCodeAt(1) === 45 && !isShadowVar(dl[0])) {
              planVarDefs.push([detSel, dl[0], dl[1], dl[2]]);
            }
          }
        }
        const extraOut = extraRules.length ? extraRules.splice(0).join('') : '';
        if (body || extraOut) {
          if (planActive) {
            if (canCacheBody && !extraOut && body.indexOf('filter:') === -1) recordPlanRule(rawBody, sel, flatRes);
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
    const builtPlan = (planActive && streamRes.imports.length === 0 && streamRes.layerStatements.length === 0 && planSels.length >= 16)
      ? { _flatPlan: true, bodies: planBodies, parsedBodies: planParsed, sels: planSels, idx: new Uint16Array(planIdx), varDefs: planVarDefs.length ? planVarDefs : null, stats: { ...stats } }
      : null;
    if (builtPlan) setCachedFlatPlan(cssText, opts, baseHref, builtPlan);
    const flatPlan = (wantRecordPlan && builtPlan && builtPlan.sels.length >= 64) ? { ...builtPlan } : null;
    return {
      css,
      scanned: null,
      flatPlan,
      layerStatements: streamRes.layerStatements,
      crossOriginImports: resolveImportsList(streamRes.imports, baseHref),
      stats,
    };
  }

  const scanned = preScanned || scanCssText(cssText);
  let css = emitNodes(scanned.nodes, [], '');
  if (scanned.layerStatements.length > 0) {
    css = scanned.layerStatements.join('\n') + (css ? '\n' + css : '');
  }

  return { css, scanned, layerStatements: scanned.layerStatements, crossOriginImports: resolveImportsList(scanned.imports, baseHref), stats };
}
