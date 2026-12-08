// CSSOM delta stylesheet compiler & cross-origin/inline CSS text compiler.
// Walks browser-parsed CSSStyleSheet objects or scanned CSS text and emits ONLY color-bearing
// delta rules, preserving @media/@supports/@container/@layer/@scope & CSS nesting.

import { ROLE, isShadowVar } from './constants.js';
import { splitWhitespaceTopLevel } from './color-parse.js';
import { mightBeColorVarValue } from './css-value.js';
import {
  scanCssText,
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
} from './sheet-decl.js';
import { buildOverlayCss, buildBaseCss, buildFilterModeCss, hashString } from './sheet-base-css.js';

export { buildOverlayCss, buildBaseCss, buildFilterModeCss, hashString };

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
      if (!(opts && opts.isSubframe) && isLightOnlyColorScheme(style.getPropertyValue(prop))) {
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
          if (!(opts && opts.isSubframe) && isLightOnlyColorScheme(d[1])) body += `color-scheme:dark${d[2] ? '!important' : ''};`;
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
        if (!(opts && opts.isSubframe) && isLightOnlyColorScheme(val)) body += `color-scheme:dark${imp ? '!important' : ''};`;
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
