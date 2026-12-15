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
} from './css-text-parser.js';
import {
  BORDER_SIDE_ALL_PROPS,
  BORDER_SIDE_IDX,
  flushBorderSides,
  readSeenMask,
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

const NOOP_RESET_RE = /transparent|none|initial|currentcolor/i;
const STATIC_PALETTE_KW = new Set(['transparent', 'none', 'initial', 'inherit', 'currentcolor', 'unset', 'revert', 'revert-layer', 'auto']);

export function createPaletteMap(prefix = '--_dl-p') {
  return {
    prefix,
    byKey: new Map(),
    entries: [],      // [varName, prop, rawVal, outProp, roleOverride, shadowFlags]
    values: [],       // transformed values parallel to entries
    skippedByKey: new Set(),
    skipped: [],      // [prop, rawVal, roleOverride, shadowFlags]
    varUses: new Map(), // varName -> role bitmask (replayed on live retheme after varGraph.reset())
    hasUntracked: false,
  };
}

export function emitPaletteCss(palette) {
  if (!palette || palette.entries.length === 0) return '';
  let out = '';
  for (let i = 0; i < palette.entries.length; i++) {
    out += `${palette.entries[i][0]}:${palette.values[i]};`;
  }
  return `:root{${out}}`;
}

export function recomputePaletteCss(palette, transformer, opts = null) {
  if (!palette || palette.hasUntracked) return null;
  const baseOpts = opts ? { smartIcons: opts.smartIcons, isSubframe: opts.isSubframe, forcedColors: opts.forcedColors } : null;
  const getDeclOpts = (sFlags) => {
    if (!sFlags) return baseOpts;
    return baseOpts
      ? { ...baseOpts, _hasSolidBorder: (sFlags & 1) !== 0, _thinBarShadow: (sFlags & 2) !== 0 }
      : { _hasSolidBorder: (sFlags & 1) !== 0, _thinBarShadow: (sFlags & 2) !== 0 };
  };
  for (let i = 0; i < palette.skipped.length; i++) {
    const sk = palette.skipped[i];
    if (rewriteDeclaration(sk[0], sk[1], false, transformer, null, getDeclOpts(sk[3]), sk[2], null)) {
      return null;
    }
  }
  let out = '';
  for (let i = 0; i < palette.entries.length; i++) {
    const e = palette.entries[i];
    const rew = rewriteDeclaration(e[1], e[2], false, transformer, null, getDeclOpts(e[5]), e[4], null);
    let val;
    if (!rew) {
      if (e[3] !== e[1]) return null;
      val = e[2];
    } else {
      const semi = rew.indexOf(';');
      const colon = rew.indexOf(':');
      if (semi === -1 || colon === -1 || rew.slice(0, colon) !== e[3]) return null;
      if (semi !== rew.length - 1) {
        const rest = rew.slice(semi + 1);
        if (rest !== 'background-image:none;' && rest !== 'background-color:transparent;') return null;
      }
      val = rew.slice(colon + 1, semi);
    }
    palette.values[i] = val;
    out += `${e[0]}:${val};`;
  }
  return out ? `:root{${out}}` : '';
}

function hoistDeclToPalette(rew, prop, rawVal, roleOverride, declOpts, palette) {
  if (rawVal.indexOf('var(') !== -1 || rawVal.indexOf('VAR(') !== -1) return rew;
  const sFlags = (declOpts && declOpts._hasSolidBorder ? 1 : 0) | (declOpts && declOpts._thinBarShadow ? 2 : 0);
  if (!rew) {
    if (PROP_ROLE.has(prop) && !STATIC_PALETTE_KW.has(rawVal.toLowerCase()) && !NOOP_RESET_RE.test(rawVal)) {
      const skKey = `${prop}\x01${rawVal}\x01${roleOverride}\x01${sFlags}`;
      if (!palette.skippedByKey.has(skKey)) {
        if (palette.skipped.length >= 128) palette.hasUntracked = true;
        else {
          palette.skippedByKey.add(skKey);
          palette.skipped.push([prop, detachSlice(rawVal), roleOverride, sFlags]);
        }
      }
    }
    return '';
  }
  if (rew.indexOf('var(') !== -1) return rew;
  if (rew.indexOf('filter:') !== -1) { palette.hasUntracked = true; return rew; }
  const semi = rew.indexOf(';');
  if (semi === -1) { palette.hasUntracked = true; return rew; }
  let tail = '';
  if (semi !== rew.length - 1) {
    const rest = rew.slice(semi + 1);
    if (rest === 'background-image:none;' || rest === 'background-image:none!important;' ||
        rest === 'background-color:transparent;' || rest === 'background-color:transparent!important;') {
      tail = rest;
    } else {
      palette.hasUntracked = true;
      return rew;
    }
  }
  const firstDecl = semi === rew.length - 1 ? rew : rew.slice(0, semi + 1);
  const colon = firstDecl.indexOf(':');
  if (colon === -1) { palette.hasUntracked = true; return rew; }
  const outProp = firstDecl.slice(0, colon);
  if (outProp === 'color-scheme' || outProp === 'filter') return rew;
  const hasImp = firstDecl.endsWith('!important;');
  const outVal = hasImp ? firstDecl.slice(colon + 1, -11) : firstDecl.slice(colon + 1, -1);
  if (STATIC_PALETTE_KW.has(outVal)) return rew;
  const key = `${prop}\x01${rawVal}\x01${outProp}\x01${roleOverride}\x01${sFlags}`;
  let varName = palette.byKey.get(key);
  if (varName === undefined) {
    if (palette.entries.length >= 512) { palette.hasUntracked = true; return rew; }
    varName = palette.prefix + palette.entries.length;
    palette.byKey.set(key, varName);
    palette.entries.push([varName, prop, detachSlice(rawVal), outProp, roleOverride, sFlags]);
    palette.values.push(outVal);
  }
  return `${outProp}:var(${varName})${hasImp ? '!important' : ''};${tail}`;
}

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


/**
 * Compile raw CSS text (or a pre-scanned `scanCssText()` object).
 */
export function compileCssText(cssText, sheetId, transformer, varGraph, opts = null, baseHref = '', preScanned = null) {
  const palette = (opts && opts.paletteMap) || null;
  const onVarUse = (varGraph || palette)
    ? (name, role) => {
        if (varGraph) varGraph.addUse(name, role);
        if (palette) palette.varUses.set(name, (palette.varUses.get(name) || 0) | role);
      }
    : null;
  if (varGraph && (!opts || opts.varGraph !== varGraph)) {
    opts = opts ? { ...opts, varGraph } : { varGraph };
  }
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
          body += `background-color:${palette ? 'var(--_dl-elev)' : transformer.elevatedCss}${d[2] ? '!important' : ''};`;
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
        const rew = rewriteDeclaration(prop, d[1], d[2], transformer, varUseCb, declOpts, 0, seen);
        body += palette ? hoistDeclToPalette(rew, prop, d[1], 0, declOpts, palette) : rew;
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

    let bgClipImp = false;
    for (let i = 0; i < nDecls; i++) {
      const p = decls[i][0];
      const v = decls[i][1];
      if ((p === 'background-clip' || p === '-webkit-background-clip') && v === 'text') {
        isTextClip = true;
        if (decls[i][2]) bgClipImp = true;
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
    let emittedBgShorthand = false;
    const b = [null, null, null, null];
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
        body += `background-color:${palette ? 'var(--_dl-elev)' : transformer.elevatedCss}${imp ? '!important' : ''};`;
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
              if (palette) palette.hasUntracked = true;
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
          if (palette) palette.hasUntracked = true;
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
          const declVal = `${palette ? 'var(--_dl-elev)' : transformer.elevatedCss}${imp ? '!important' : ''};`;
          const si = BORDER_SIDE_IDX[targetProp];
          if (si !== undefined) b[si] = declVal;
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
      const rawDecl = rewriteDeclaration(prop, val, imp, transformer, varUseCb, declOpts, roleOverride, seen);
      const decl = palette ? hoistDeclToPalette(rawDecl, prop, val, roleOverride, declOpts, palette) : rawDecl;
      if (!decl) continue;
      if (prop === 'background' && decl.startsWith('background:')) {
        emittedBgShorthand = true;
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
    if (isTextClip && emittedBgShorthand) {
      const cImp = bgClipImp ? '!important' : '';
      body += `-webkit-background-clip:text${cImp};background-clip:text${cImp};`;
    }
    return body + flushBorderSides(b);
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
        const kfCss = emitKeyframesList(node.h, node.c);
        if (kfCss) parts.push(kfCss);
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

  // Single-pass zero-AST direct streaming compiler for stylesheets (handles @media, quotes, comments, nesting):
  // Uses fast-segment flat scanner + rawBody deduplication (local Map when paletteMap is active, else cross-sheet cache)!
  if (!preScanned && cssText) {
    const sharedBodyCache = palette ? new Map() : (transformer._rawBodyCache || null);
    const streamRes = scanCssText(cssText, {
      skipForcedColors: !(opts && opts.forcedColors),
      onProperty(name, initVal, wrappers) {
        if (varGraph && !isShadowVar(name)) varGraph.addDef(sheetId, ':root', wrappers, name, initVal, false);
      },
      emitKeyframes(header, frames) {
        if (palette && frames && frames.length > 0) palette.hasUntracked = true;
        return emitKeyframesList(header, frames);
      },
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
          if (rawBody !== null && sharedBodyCache.size < 2048) sharedBodyCache.set(detachSlice(rawBody), false);
          return '';
        }
        stats.totalRules++;
        const sel = noCmInSel ? css.slice(selStart, selEnd).trim() : stripInlineComments(css.slice(selStart, selEnd)).trim();
        if (!sel) return '';
        const hasShadowOnly = (flatRes.dFlags & DF_SHADOW) !== 0;
        const canCacheBody = rawBody !== null &&
          !flatRes.hasVarDef &&
          flatRes.gFlags === 0 &&
          (flatRes.dFlags & (DF_STROKE | DF_FILL | DF_COLOR_SCHEME | DF_URL)) === 0 &&
          (!hasShadowOnly || !isNonCardShadowSelector(sel));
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
                sharedBodyCache.set(detachSlice(rawBody), {
                  b: body,
                  u: capUses,
                  m: computeBodySeenMask(body, flatRes.dFlags),
                  as: hasResetWord,
                  nc: hasShadowOnly,
                });
              }
            }
          } else if (!NOOP_RESET_RE.test(rawBody)) {
            sharedBodyCache.set(detachSlice(rawBody), false);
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
