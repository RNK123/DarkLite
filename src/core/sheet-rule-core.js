// Shared rule-compilation helpers used by both sheet-engine.js (CSSOM) and sheet-text.js (CSS text).
// Eliminates duplicated SVG/bg-image/cssText/Xray-dispatch logic across the two compilers.

import {
  SVG_TEXT_HALO_SEL_RE,
  SVG_BG_FILL_SEL_RE,
  COLOR_SWATCH_HINT_RE,
  isThinBarGeometry,
  isLightNeutral,
  isNonCardShadowSelector,
  trimImpEnd,
} from './sheet-decl.js';
import { TEXT_GRADIENT_SEL_RE, matchesBorderedToken } from './sheet-decl-helpers.js';
import { extractBgImageValue, resolveCssUrls } from './sheet-url.js';

/**
 * Single-pass parse of `style.cssText` into a Map of lowercase prop -> `{ val, imp }` (last wins).
 * Avoids repeated full-string scans when a rule has multiple pending-substitution shorthands.
 */
export function parseCssTextDeclsMap(cssText) {
  const map = new Map();
  if (!cssText) return map;
  const n = cssText.length;
  let i = 0;
  while (i < n) {
    while (i < n && (cssText.charCodeAt(i) <= 32 || cssText.charCodeAt(i) === 59)) i++;
    if (i >= n) break;
    const nameStart = i;
    let colon = -1, depth = 0, quote = 0;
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
      if (name) {
        const rawSlice = cssText.slice(colon + 1, i).trim();
        const nve = trimImpEnd(rawSlice, 0, rawSlice.length);
        const imp = nve !== -1;
        const val = imp ? rawSlice.slice(0, nve) : rawSlice;
        if (val) map.set(name, { val, imp });
      }
    }
    i++;
  }
  return map;
}

/**
 * Shared SVG text-halo and background-fill classifier for both CSSOM and CSS-text compilers.
 */
export function computeSvgRuleFlags(selector, hasPaintOrderStroke, rawStroke, rawFill, out) {
  const hasSvgPaint = !!rawStroke || !!rawFill;
  if (!hasSvgPaint) {
    out.hasLightSvgStrokeHalo = false;
    out.isSvgBgFillSel = false;
    return out;
  }
  const isSvgTextHaloRule = hasPaintOrderStroke ||
    SVG_TEXT_HALO_SEL_RE.test(selector) ||
    (!!rawStroke && !!rawFill && isLightNeutral(rawStroke, 0.85, 24) && isLightNeutral(rawFill, 0.85, 24));
  out.hasLightSvgStrokeHalo = isSvgTextHaloRule && !!rawStroke && isLightNeutral(rawStroke, 0.65, 36);
  out.isSvgBgFillSel = !!rawFill && SVG_BG_FILL_SEL_RE.test(selector);
  return out;
}

/**
 * Shared background-image preservation (when an earlier rule emitted `background-image:none`)
 * and relative URL resolution helper.
 */
export function preserveOrResolveBgImage(decl, prop, val, imp, seen, baseHref, resolveUrls = false) {
  if (seen && seen.bgImgNone && (!decl || (decl.indexOf('background-image:') === -1 && decl.indexOf('background:') === -1))) {
    const preserved = extractBgImageValue(prop, val, baseHref);
    if (preserved) {
      seen.bgImg = true;
      return (decl || '') + `background-image:${preserved}${imp ? '!important' : ''};`;
    }
  } else if (resolveUrls && decl && baseHref && (decl.indexOf('url(') !== -1 || decl.indexOf('URL(') !== -1)) {
    return resolveCssUrls(decl, baseHref);
  }
  return decl;
}

/**
 * Context guard for `sheet-text.js` shared raw-body cache hits.
 * Uses compact flags (`as`, `sv`, `gf`, `bg`, `nc`) plus selector-hint checks so
 * selector-dependent rules (swatch, text-gradient, SVG halo/bg-fill, thin-bar, shadow)
 * never reuse an incompatible compiled body.
 */
export function canReuseCachedBody(hit, sel, seen, borderedTokens) {
  if (hit.as && !seen._all) return false;
  if (hit.sv && (SVG_TEXT_HALO_SEL_RE.test(sel) || SVG_BG_FILL_SEL_RE.test(sel))) return false;
  if (hit.gf && isThinBarGeometry(hit.gf, sel)) return false;
  if (hit.bg && sel.length >= 6) {
    if (sel.length >= 12 && sel.indexOf('-') !== -1 && TEXT_GRADIENT_SEL_RE.test(sel)) return false;
    if (COLOR_SWATCH_HINT_RE.test(sel)) return false;
  }
  if (hit.nc) {
    if (isNonCardShadowSelector(sel)) return false;
    if (borderedTokens.size > 0 && matchesBorderedToken(sel, borderedTokens)) return false;
  }
  return true;
}

/**
 * Xray-safe CSSRule classification using numeric `rule.type` + duck-typed properties
 * before falling back to `rule.constructor.name` (fragile across Firefox Xray wrappers).
 * Returns a short kind code: 'keyframes'|'media'|'supports'|'import'|'property'|
 * 'layer-stmt'|'layer-block'|'container'|'scope'|'starting-style'|'nested'|'skip'|''
 */
export function classifyCssRule(rule) {
  const t = rule.type;
  if (t === 5 || t === 6 || t === 8 || t === 10 || t === 11) return 'skip';
  if (t === 4) return 'media';
  if (t === 12) return 'supports';
  if (t === 3) return 'import';
  if (t === 7) return 'keyframes';

  // Duck-typed checks (safe under Firefox Xray wrappers where constructor.name may be unavailable)
  if (Array.isArray(rule.nameList)) return 'layer-stmt';
  if (rule.initialValue !== undefined && typeof rule.name === 'string') return 'property';
  if (rule.start !== undefined || rule.end !== undefined) return rule.cssRules ? 'scope' : 'skip';
  if (rule.containerName !== undefined) return rule.cssRules ? 'container' : 'skip';
  if (t === 0 && !rule.selectorText && !rule.cssRules && rule.style) return 'nested';

  // Fallback to constructor.name only when numeric type & duck-typing cannot distinguish
  const ctor = rule.constructor ? rule.constructor.name : '';
  if (ctor === 'CSSKeyframesRule') return 'keyframes';
  if (ctor === 'CSSMediaRule') return 'media';
  if (ctor === 'CSSSupportsRule') return 'supports';
  if (ctor === 'CSSImportRule') return 'import';
  if (ctor === 'CSSPropertyRule') return 'property';
  if (ctor === 'CSSLayerStatementRule') return 'layer-stmt';
  if (ctor === 'CSSLayerBlockRule') return 'layer-block';
  if (ctor === 'CSSContainerRule') return 'container';
  if (ctor === 'CSSScopeRule') return 'scope';
  if (ctor === 'CSSStartingStyleRule') return rule.cssRules ? 'starting-style' : 'skip';
  if (ctor === 'CSSNestedDeclarations') return rule.style ? 'nested' : 'skip';
  if (ctor === 'CSSCounterStyleRule' || ctor === 'CSSFontFeatureValuesRule' || ctor === 'CSSPositionTryRule') return 'skip';

  // Final duck-type fallback for @starting-style / @layer block with cssRules
  if (rule.cssRules && typeof rule.name === 'string' && rule.conditionText === undefined) return 'layer-block';
  return '';
}
