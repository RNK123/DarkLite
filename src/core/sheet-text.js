// Lossless CSS text & high-speed zero-AST flat streaming stylesheet compiler.
// Lazy-loaded on demand when compiling >= 4 KB inline <style> sheets, cross-origin <link> CSS,
// or lossy CSSOM pending-substitution shorthands (small pages skip parsing/compiling this module!).

import { ROLE, isShadowVar, PROP_ROLE } from './constants.js';
import { compileFromTemplate } from './sheet-template.js';
import { parseColor, splitWhitespaceTopLevel } from './color-parse.js';
import {
  scanCssText,
  scanFlatBodySlice,
  isCleanFlatCss,
  stripInlineComments,
  COLOR_JUMP_RE,
} from './css-text-parser.js';
import {
  BORDER_SIDE_ALL_PROPS,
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

const DF_BG_CLIP = 1;
const DF_MASK = 2;
const DF_SHADOW = 4;
const DF_PAINT_ORDER = 8;
const DF_STROKE = 16;
const DF_FILL = 32;
const DF_BORDER_SIDE = 64;
const DF_BORDER_FULL = 128;
const DF_BORDER_COLOR = 256;
const DF_BG = 512;
const DF_BORDER_SIDE_MULTI = 1024;
const NOOP_RESET_RE = /transparent|none|initial|currentcolor/i;

function computeBodySeenMask(body, dFlags) {
  let m = 0;
  if (dFlags & DF_BG) m |= 1;
  if (dFlags & (DF_BORDER_SIDE | DF_BORDER_FULL | DF_BORDER_COLOR)) m |= 8;
  if (dFlags & DF_SHADOW) m |= 4;
  if (body.indexOf('background-image:') !== -1 || body.indexOf('background:') !== -1) m |= 2;
  if (body.indexOf('text-shadow:') !== -1) m |= 16;
  if (body.indexOf('outline') !== -1) m |= 8;
  return m;
}

function applySeenMask(seen, m) {
  if (m & 1) seen.bg = true;
  if (m & 2) seen.bgImg = true;
  if (m & 4) seen.shadow = true;
  if (m & 8) seen.border = true;
  if (m & 16) seen.textShadow = true;
  if (m & 32) seen.fill = true;
  if (m & 64) seen.stroke = true;
  if (m & 128) seen.bgUrl = true;
}


/**
 * Compile raw CSS text (or a pre-scanned `scanCssText()` / `flatTemplate` object for instant live re-theming).
 */
export function compileCssText(cssText, sheetId, transformer, varGraph, opts = null, baseHref = '', preScanned = null) {
  const onVarUse = varGraph ? (name, role) => varGraph.addUse(name, role) : null;
  const seen = (opts && opts.seen) || { bg: false, bgImg: false, shadow: false, textShadow: false, border: false, fill: false, stroke: false };
  const stats = { totalRules: 0, rewrittenRules: 0, skippedRules: 0 };

  function emitDecls(decls, fullSel, wrappers, gFlags = 0, dFlags = -1, varUseCb = onVarUse) {
    const nDecls = decls.length;
    if (nDecls === 0) return '';

    // Fast path (~95%+ of rules!): skip pre-scan when no geometry/mask/bg-clip/SVG/border-triangle/shadow-border interaction exists!
    const hasShadowAndBg = (dFlags & (DF_SHADOW | DF_BG)) === (DF_SHADOW | DF_BG);
    const hasShadowAndBorder = (dFlags & DF_SHADOW) !== 0 && (dFlags & (DF_BORDER_SIDE | DF_BORDER_FULL)) !== 0;
    const hasBgAndBorder = (dFlags & DF_BG) !== 0 && (dFlags & (DF_BORDER_SIDE | DF_BORDER_FULL)) !== 0;
    const hasMultiBorderOrGeo =
      (dFlags & DF_BORDER_SIDE_MULTI) !== 0 ||
      ((dFlags & DF_BORDER_SIDE) !== 0 && (gFlags !== 0 || (dFlags & DF_BORDER_FULL) !== 0));
    const needsComplex =
      dFlags === -1 ||
      gFlags !== 0 ||
      (dFlags & (DF_BG_CLIP | DF_MASK | DF_PAINT_ORDER | DF_STROKE | DF_FILL | DF_BORDER_COLOR)) !== 0 ||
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
      const skipFastShadowRim = (dFlags & DF_SHADOW) !== 0 && isNonCardShadowSelector(fullSel);
      const fastShadowOpts = skipFastShadowRim
        ? (opts ? { ...opts, _hasSolidBorder: true } : { _hasSolidBorder: true })
        : opts;
      let body = '';
      let bgImgOpts = undefined;
      for (let i = 0; i < nDecls; i++) {
        const d = decls[i];
        const prop = d[0];
        if (prop.charCodeAt(0) === 45 && prop.charCodeAt(1) === 45) {
          if (varGraph && !isShadowVar(prop)) varGraph.addDef(sheetId, fullSel, wrappers, prop, d[1], d[2]);
          continue;
        }
        if (prop === 'color-scheme') {
          if (!(opts && opts.isSubframe) && isLightOnlyColorScheme(d[1])) body += `color-scheme:dark${d[2] ? '!important' : ''};`;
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
            bgImgOpts = shouldSkipMaterialIconFilter(fullSel, hasOwnBgOrColor) ? { ...opts, _skipIconFilter: true } : opts;
          }
          declOpts = bgImgOpts;
        }
        body += rewriteDeclaration(prop, d[1], d[2], transformer, varUseCb, declOpts, 0, seen);
      }
      return body;
    }

    let isTextClip = false;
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
      } else if (p === 'background-color') {
        ruleBgRaw = v.trim().toLowerCase();
      } else if (p === 'background' && !ruleBgRaw) {
        const tv = v.trim();
        if (tv && tv.indexOf('url(') === -1 && tv.indexOf('gradient(') === -1) ruleBgRaw = tv.toLowerCase();
      } else if (BORDER_SIDE_ALL_PROPS.has(p)) {
        if (/\bdouble\b/i.test(v)) hasDoubleBorder = true;
        if (/\btransparent\b/i.test(v)) transpBorderSides++;
        else if (!/^\s*none\s*$/i.test(v)) { solidBorderSides++; solidBorderVal = v; }
      } else if (p === 'border' || p === 'border-color') {
        if (/\btransparent\b/i.test(v)) transpBorderSides += 3;
        else if (!/^\s*(?:none|0(?:px)?)\s*$/i.test(v) && !/\bnone\b/i.test(v)) hasFullBorderDecl = true;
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
    const hasAnyBorderOrNonCard = hasFullBorderDecl || solidBorderSides >= 1 || isNonCardShadowSelector(fullSel);
    const needsRoleCtx = isTextClip || isMaskIconRule || isThinBarRule || isSmallIconBox || isPartialIconBorder || hasSvgPaint;
    const roleCtx = needsRoleCtx ? {
      isTextClip, isMaskIconRule, isThinBarRule, isSmallIconBox, isPartialIconBorder,
      hasLightSvgStrokeHalo, isSvgBgFillSel, gFlags, isCssText: true,
    } : null;
    const shadowOpts = (isThinBarRule || hasAnyBorderOrNonCard)
      ? (opts ? { ...opts, _thinBarShadow: isThinBarRule, _hasSolidBorder: hasAnyBorderOrNonCard } : { _thinBarShadow: isThinBarRule, _hasSolidBorder: hasAnyBorderOrNonCard })
      : opts;

    let body = '';
    let btc = null, brc = null, bbc = null, blc = null;
    for (let i = 0; i < nDecls; i++) {
      const [prop, val, imp] = decls[i];
      if (prop === 'background-clip' || prop === '-webkit-background-clip' || prop === 'paint-order' || prop === '_mask-icon') continue;
      if (prop === 'color-scheme') {
        if (!(opts && opts.isSubframe) && isLightOnlyColorScheme(val)) body += `color-scheme:dark${imp ? '!important' : ''};`;
        continue;
      }
      if (prop.charCodeAt(0) === 45 && prop.charCodeAt(1) === 45) {
        if (varGraph && !isShadowVar(prop)) varGraph.addDef(sheetId, fullSel, wrappers, prop, val, imp);
        continue;
      }
      if (elevateWhite && (prop === 'background-color' || prop === 'background') && isPureWhiteBg(val)) {
        seen.bg = true;
        body += `background-color:${transformer.elevatedCss}${imp ? '!important' : ''};`;
        continue;
      }
      if (prop === 'border-color') {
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
          if (prop === 'border-top-color') btc = declVal;
          else if (prop === 'border-right-color') brc = declVal;
          else if (prop === 'border-bottom-color') bbc = declVal;
          else if (prop === 'border-left-color') blc = declVal;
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
          if (targetProp === 'border-top-color') btc = declVal;
          else if (targetProp === 'border-right-color') brc = declVal;
          else if (targetProp === 'border-bottom-color') bbc = declVal;
          else if (targetProp === 'border-left-color') blc = declVal;
          else body += `${targetProp}:${declVal}`;
          continue;
        }
        roleOverride = ROLE.BG;
      }
      const declOpts = (prop === 'box-shadow' || prop === '-webkit-box-shadow')
        ? shadowOpts
        : (prop === 'background-image' || prop === 'background') && opts && opts.smartIcons && shouldSkipMaterialIconFilter(fullSel, decls.some((x) => x[0] === 'background-color' || x[0] === 'color'))
          ? { ...opts, _skipIconFilter: true }
          : opts;
      const decl = rewriteDeclaration(prop, val, imp, transformer, varUseCb, declOpts, roleOverride, seen);
      if (!decl) continue;
      if (prop === 'border-top-color') btc = decl.slice(17);
      else if (prop === 'border-right-color') brc = decl.slice(19);
      else if (prop === 'border-bottom-color') bbc = decl.slice(20);
      else if (prop === 'border-left-color') blc = decl.slice(18);
      else {
        // Preserve declaration order when a later `border`/`border-color`/`border-<side>` overrides earlier side colors!
        if (prop === 'border' || prop === 'border-color') {
          btc = brc = bbc = blc = null;
        } else if (prop === 'border-top') btc = null;
        else if (prop === 'border-right') brc = null;
        else if (prop === 'border-bottom') bbc = null;
        else if (prop === 'border-left') blc = null;
        body += decl;
      }
    }
    if (btc !== null && btc === brc && btc === bbc && btc === blc) {
      body += 'border-color:' + btc;
    } else {
      if (btc !== null) body += 'border-top-color:' + btc;
      if (brc !== null) body += 'border-right-color:' + brc;
      if (bbc !== null) body += 'border-bottom-color:' + bbc;
      if (blc !== null) body += 'border-left-color:' + blc;
    }
    return body;
  }

  function emitNodes(nodes, wrappers, parentSel) {
    const parts = [];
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
        const body = emitDecls(node.d, parentSel, wrappers, 0, node.f ?? 0);
        if (body) parts.push(body);
        i++;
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
        i++;
        continue;
      }
      if (node.t === 'k') {
        let anyChanged = false;
        const frameParts = [];
        for (let f = 0; f < node.c.length; f++) {
          const fr = node.c[f];
          let fBody = '';
          for (let k = 0; k < fr.d.length; k++) {
            const [prop, val, imp] = fr.d[k];
            if (PROP_ROLE.has(prop) || prop === 'text-emphasis') {
              const rew = rewriteDeclaration(prop, val, imp, transformer, onVarUse, opts, 0, seen);
              if (rew) {
                anyChanged = true;
                if (!rew.startsWith(prop + ':')) {
                  fBody += `${prop}:${val}${imp ? '!important' : ''};`;
                }
                fBody += rew;
                continue;
              }
            }
            fBody += `${prop}:${val}${imp ? '!important' : ''};`;
          }
          frameParts.push(`${fr.s}{${fBody}}`);
        }
        if (anyChanged) {
          stats.totalRules++;
          stats.rewrittenRules++;
          parts.push(`${node.h}{${frameParts.join('')}}`);
        }
        i++;
        continue;
      }
      if (node.t === 'a') {
        if (node.name === 'media' && (isPrefersDarkMedia(node.prelude) || (!(opts && opts.forcedColors) && isForcedColorsOnlyMedia(node.prelude)))) { i++; continue; }
        // Prelude-less implicit `@scope { ... }` scopes to its owning <style>'s parent element;
        // emitting it into document-level adoptedStyleSheets would leak it globally across the page!
        if (node.name === 'scope' && !node.prelude) { i++; continue; }
        // Merge strictly adjacent identical @media/@supports/@layer/@container blocks (100% cascade-preserving)
        const h = node.h;
        const nextWrappers = [...wrappers, h];
        let combined = emitNodes(node.c, nextWrappers, parentSel);
        let j = i + 1;
        while (j < nodes.length && nodes[j].t === 'a' && nodes[j].h === h) {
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
    return parts.join('');
  }

  // Ultra-fast template re-theme path: recompiles ONLY deduplicated unique bodies (~60-340 instead of 2,500+!)
  if (preScanned && preScanned.template) {
    const emptyWrappers = [];
    const css = compileFromTemplate(
      preScanned,
      (decls, sel, gFlags, dFlags) => emitDecls(decls, sel, emptyWrappers, gFlags, dFlags),
      stats,
    );
    return {
      css,
      scanned: preScanned,
      layerStatements: preScanned.layerStatements || [],
      crossOriginImports: preScanned.crossOriginImports || [],
      stats,
    };
  }
  if (preScanned && preScanned.flat) {
    const { uniqueBodies, ruleRefs, complexRules } = preScanned;
    const emptyWrappers = [];
    const nUniq = uniqueBodies.length;
    const compiledBodies = new Array(nUniq);
    for (let u = 0; u < nUniq; u++) {
      const ub = uniqueBodies[u];
      compiledBodies[u] = emitDecls(ub.decls, '', emptyWrappers, 0, ub.dFlags);
    }
    const parts = [];
    for (let i = 0; i < ruleRefs.length; i += 2) {
      const sel = ruleRefs[i];
      const idx = ruleRefs[i + 1];
      stats.totalRules++;
      let body;
      if (idx >= 0) {
        body = compiledBodies[idx];
      } else {
        const cr = complexRules[~idx];
        body = emitDecls(cr.decls, sel, emptyWrappers, cr.gFlags, cr.dFlags);
      }
      if (body) {
        stats.rewrittenRules++;
        parts.push(`${sel}{${body}}`);
      } else {
        stats.skippedRules++;
      }
    }
    return { css: parts.join(''), scanned: preScanned, layerStatements: [], crossOriginImports: [], stats };
  }

  // Single-pass zero-AST direct streaming compiler for large clean flat stylesheets (>= 2 KB):
  // Uses C++ Irregexp jump scan + whole-block `bodyCache` AND builds a deduplicated flatTemplate
  // for instant O(uniqueBodies) live theme slider re-theming!
  if (!preScanned && cssText && cssText.length >= 2048 && isCleanFlatCss(cssText)) {
    const parts = [];
    const bodyCache = new Map();
    const uniqueBodies = [];
    const complexRules = [];
    const ruleRefs = [];
    const emptyWrappers = [];
    let prevClose = 0;
    let hitNested = false;
    COLOR_JUMP_RE.lastIndex = 0;
    let m;
    while ((m = COLOR_JUMP_RE.exec(cssText)) !== null) {
      const open = cssText.lastIndexOf('{', m.index);
      if (open < prevClose) continue;
      const prevBraceClose = cssText.lastIndexOf('}', m.index);
      if (prevBraceClose > open) continue;
      const close = cssText.indexOf('}', m.index);
      if (close === -1) { hitNested = true; break; }
      const nestedOpen = cssText.indexOf('{', open + 1);
      if (nestedOpen !== -1 && nestedOpen < close) { hitNested = true; break; }

      let selStart = cssText.lastIndexOf('}', open - 1);
      selStart = selStart < prevClose ? prevClose : selStart + 1;
      for (let p = open - 1; p >= selStart; p--) {
        if (cssText.charCodeAt(p) === 59) { selStart = p + 1; break; }
      }

      const bodyLen = close - open - 1;
      let rawBody = null;
      if (bodyLen > 0 && bodyLen <= 280) {
        rawBody = cssText.slice(open + 1, close);
        const hit = bodyCache.get(rawBody);
        if (hit !== undefined) {
          stats.totalRules++;
          if (hit) {
            const sel = cssText.slice(selStart, open).trim();
            if (sel) {
              if (hit.u && onVarUse) {
                for (let k = 0; k < hit.u.length; k += 2) onVarUse(hit.u[k], hit.u[k + 1]);
              }
              if (hit.m) {
                if (hit.m & 1) seen.bg = true;
                if (hit.m & 2) seen.bgImg = true;
                if (hit.m & 4) seen.shadow = true;
                if (hit.m & 8) seen.border = true;
                if (hit.m & 16) seen.textShadow = true;
                if (hit.m & 32) seen.fill = true;
                if (hit.m & 64) seen.stroke = true;
                if (hit.m & 128) seen.bgUrl = true;
              }
              stats.rewrittenRules++;
              parts.push(`${sel}{${hit.b}}`);
              ruleRefs.push(sel, hit.idx);
            }
          } else {
            stats.skippedRules++;
          }
          prevClose = close + 1;
          COLOR_JUMP_RE.lastIndex = prevClose;
          continue;
        }
      }

      const flatRes = scanFlatBodySlice(cssText, open + 1, close, null, null);
      if (flatRes) {
        stats.totalRules++;
        const sel = cssText.slice(selStart, open).trim();
        if (sel) {
          const hasShadowOnly = (flatRes.dFlags & DF_SHADOW) !== 0;
          const canCacheBody = rawBody !== null &&
            !flatRes.hasVarDef &&
            flatRes.gFlags === 0 &&
            (flatRes.dFlags & (DF_STROKE | DF_FILL)) === 0 &&
            (!hasShadowOnly || !isNonCardShadowSelector(sel)) &&
            rawBody.indexOf('color-scheme') === -1 && rawBody.indexOf('COLOR-SCHEME') === -1 &&
            rawBody.indexOf('url(') === -1 && rawBody.indexOf('URL(') === -1;

          let body;
          let storedIdx = -1;
          if (canCacheBody) {
            if (bodyCache.size >= 4096) bodyCache.delete(bodyCache.keys().next().value);
            const prevSeenMask = (seen.bg ? 1 : 0) | (seen.bgImg ? 2 : 0) | (seen.shadow ? 4 : 0) |
              (seen.border ? 8 : 0) | (seen.textShadow ? 16 : 0) | (seen.fill ? 32 : 0) | (seen.stroke ? 64 : 0) | (seen.bgUrl ? 128 : 0);
            let capUses = null;
            const cb = (vn, vr) => {
              if (!capUses) capUses = [];
              capUses.push(vn, vr);
              if (onVarUse) onVarUse(vn, vr);
            };
            body = emitDecls(flatRes.decls, sel, emptyWrappers, 0, flatRes.dFlags, cb);
            if (body) {
              const nextSeenMask = (seen.bg ? 1 : 0) | (seen.bgImg ? 2 : 0) | (seen.shadow ? 4 : 0) |
                (seen.border ? 8 : 0) | (seen.textShadow ? 16 : 0) | (seen.fill ? 32 : 0) | (seen.stroke ? 64 : 0) | (seen.bgUrl ? 128 : 0);
              const addedMask = nextSeenMask & ~prevSeenMask;
              if (body.indexOf('transparent') === -1 && body.indexOf(':none') === -1 && body.indexOf(':initial') === -1 && body.indexOf('currentcolor') === -1 && body.indexOf('filter:') === -1) {
                storedIdx = uniqueBodies.length;
                uniqueBodies.push({ decls: flatRes.decls, dFlags: flatRes.dFlags });
                bodyCache.set(rawBody, { b: body, u: capUses, m: addedMask, idx: storedIdx });
              }
            }
          } else {
            body = emitDecls(flatRes.decls, sel, emptyWrappers, flatRes.gFlags, flatRes.dFlags);
          }

          if (body) {
            stats.rewrittenRules++;
            parts.push(`${sel}{${body}}`);
            if (storedIdx >= 0) {
              ruleRefs.push(sel, storedIdx);
            } else {
              const cIdx = complexRules.length;
              complexRules.push({ decls: flatRes.decls, dFlags: flatRes.dFlags, gFlags: flatRes.gFlags });
              ruleRefs.push(sel, ~cIdx);
            }
          } else {
            if (flatRes.hasVarDef) {
              const cIdx = complexRules.length;
              complexRules.push({ decls: flatRes.decls, dFlags: flatRes.dFlags, gFlags: flatRes.gFlags });
              ruleRefs.push(sel, ~cIdx);
            }
            stats.skippedRules++;
          }
        }
      }
      prevClose = close + 1;
      COLOR_JUMP_RE.lastIndex = prevClose;
    }

    if (!hitNested) {
      return {
        css: parts.join(''),
        scanned: { flat: true, uniqueBodies, ruleRefs, complexRules },
        layerStatements: [],
        crossOriginImports: [],
        stats,
      };
    }
    if (varGraph) varGraph.clearSheet(sheetId);
    stats.totalRules = 0;
    stats.rewrittenRules = 0;
    stats.skippedRules = 0;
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
      const lm = rest.match(/^layer(?:\(\s*([^)]*)\s*\))?(?:\s+|$)/i);
      if (lm) {
        const ln = lm[1] ? lm[1].trim() : '';
        wrappers.push(ln ? `@layer ${ln}` : '@layer');
        rest = rest.slice(lm[0].length).trim();
      }
      const sm = rest.match(/^supports\(\s*/i);
      if (sm) {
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
      }
      if (isPrefersDarkMedia(rest)) continue;
      if (rest && !/^\s*all\s*$/i.test(rest)) wrappers.push(`@media ${rest}`);
      let abs = imp.url;
      try { abs = new URL(imp.url, baseHref || undefined).href; } catch {}
      crossOriginImports.push({ url: abs, wrappers });
    }
    return crossOriginImports;
  }

  // Single-pass zero-AST direct streaming compiler for ALL non-flat stylesheets (handles @media, quotes, comments, nesting):
  // Uses C++ Irregexp next-color O(1) skipping + cross-sheet `transformer._rawBodyCache` deduplication!
  if (!preScanned && cssText) {
    const sharedBodyCache = transformer._rawBodyCache || null;
    const deferMedia = opts && opts.shouldDeferMedia ? [] : null;
    const streamRes = scanCssText(cssText, {
      skipForcedColors: !(opts && opts.forcedColors),
      shouldDeferMedia: deferMedia ? opts.shouldDeferMedia : null,
      onDeferMedia: deferMedia ? (h, wrappers, s, e) => { deferMedia.push({ h, wrappers, css: cssText.slice(s, e) }); } : null,
      onProperty(name, initVal, wrappers) {
        if (varGraph && !isShadowVar(name)) varGraph.addDef(sheetId, ':root', wrappers, name, initVal, false);
      },
      emitKeyframes: emitKeyframesList,
      emitFlatRule(css, selStart, selEnd, noCmInSel, bodyStart, bodyEnd, wrappers) {
        const bodyLen = bodyEnd - bodyStart;
        let rawBody = null;
        if (bodyLen > 0 && bodyLen <= 384 && sharedBodyCache) {
          rawBody = css.slice(bodyStart, bodyEnd);
          const hit = sharedBodyCache.get(rawBody);
          if (hit !== undefined) {
            if (hit === false) {
              stats.totalRules++;
              stats.skippedRules++;
              return '';
            }
            if (!hit.as || seen._all) {
              const sel = noCmInSel ? css.slice(selStart, selEnd).trim() : stripInlineComments(css.slice(selStart, selEnd)).trim();
              if (!sel) return '';
              if (!hit.nc || !isNonCardShadowSelector(sel)) {
                stats.totalRules++;
                if (hit.u && onVarUse) {
                  for (let k = 0; k < hit.u.length; k += 2) onVarUse(hit.u[k], hit.u[k + 1]);
                }
                if (hit.m) applySeenMask(seen, hit.m);
                stats.rewrittenRules++;
                return `${sel}{${hit.b}}`;
              }
            }
          }
        }
        const flatRes = scanFlatBodySlice(css, bodyStart, bodyEnd, null, null);
        if (!flatRes) {
          if (rawBody !== null && sharedBodyCache.size < 2048) sharedBodyCache.set(rawBody, false);
          return '';
        }
        stats.totalRules++;
        const sel = noCmInSel ? css.slice(selStart, selEnd).trim() : stripInlineComments(css.slice(selStart, selEnd)).trim();
        if (!sel) return '';
        const hasShadowOnly = (flatRes.dFlags & DF_SHADOW) !== 0;
        const canCacheBody = rawBody !== null &&
          !flatRes.hasVarDef &&
          flatRes.gFlags === 0 &&
          (flatRes.dFlags & (DF_STROKE | DF_FILL)) === 0 &&
          (!hasShadowOnly || !isNonCardShadowSelector(sel)) &&
          rawBody.indexOf('color-scheme') === -1 && rawBody.indexOf('COLOR-SCHEME') === -1 &&
          rawBody.indexOf('url(') === -1 && rawBody.indexOf('URL(') === -1;
        let body;
        if (canCacheBody) {
          if (sharedBodyCache.size >= 4096) sharedBodyCache.delete(sharedBodyCache.keys().next().value);
          let capUses = null;
          const cb = (vn, vr) => {
            if (!capUses) capUses = [];
            capUses.push(vn, vr);
            if (onVarUse) onVarUse(vn, vr);
          };
          body = emitDecls(flatRes.decls, sel, wrappers, 0, flatRes.dFlags, cb);
          if (body) {
            if (body.indexOf('filter:') === -1) {
              const hasResetWord = body.indexOf('transparent') !== -1 || body.indexOf(':none') !== -1 || body.indexOf(':initial') !== -1 || body.indexOf('currentcolor') !== -1;
              if (!hasResetWord || seen._all) {
                sharedBodyCache.set(rawBody, {
                  b: body,
                  u: capUses,
                  m: computeBodySeenMask(body, flatRes.dFlags),
                  as: hasResetWord,
                  nc: hasShadowOnly,
                });
              }
            }
          } else if (!NOOP_RESET_RE.test(rawBody)) {
            sharedBodyCache.set(rawBody, false);
          }
        } else {
          body = emitDecls(flatRes.decls, sel, wrappers, flatRes.gFlags, flatRes.dFlags);
        }
        if (body) {
          stats.rewrittenRules++;
          return `${sel}{${body}}`;
        }
        stats.skippedRules++;
        return '';
      },
      emitParsedRule(selector, parsed, wrappers) {
        stats.totalRules++;
        const body = emitDecls(parsed.decls, selector, wrappers, parsed.gFlags || 0, parsed.dFlags || 0);
        const childCss = parsed.children ? emitNodes(parsed.children, wrappers, selector) : '';
        if (body || childCss) {
          stats.rewrittenRules++;
          return `${selector}{${body}${childCss}}`;
        }
        stats.skippedRules++;
        return '';
      },
    });
    let css = streamRes.css;
    if (streamRes.layerStatements.length > 0) {
      css = streamRes.layerStatements.join('\n') + (css ? '\n' + css : '');
    }
    return {
      css,
      scanned: null,
      layerStatements: streamRes.layerStatements,
      crossOriginImports: resolveImports(streamRes.imports),
      deferredMedia: deferMedia && deferMedia.length > 0 ? deferMedia : null,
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
