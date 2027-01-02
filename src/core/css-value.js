// CSS declaration value rewriter: colors, gradients, box/text shadows, shorthands,
// var() with demand-driven role tracking, light-dark(), color-mix(), and SVG data URIs.
// Split helpers live in ./css-value-svg.js, ./css-value-shadow.js, and ./css-value-var.js.

import { ROLE, KEYWORD_PASSTHROUGH, shadowVarName, isShadowVar } from './constants.js';
import { getNamedColors, parseColor, findMatchingParen, splitTopLevel } from './color-parse.js';
import { relativeLuminance } from './color-math.js';
import { rewriteSvgDataUri } from './css-value-svg.js';
import {
  getValCacheBucket, memoStore, rewriteBoxShadowInternal,
  rewriteTextShadowInternal, rewriteScrollbarColorInternal,
} from './css-value-shadow.js';
import {
  rewriteLowAlphaTransparentMix, rewriteVarCall, rewriteTripletVarInsideFn,
  rewriteStaticChannelsDynamicAlpha, transformCustomPropValueInternal, mightBeColorVarValue,
} from './css-value-var.js';

export { mightBeColorVarValue };

const COLOR_FN_SET = new Set([
  'rgb', 'rgba', 'hsl', 'hsla', 'hwb', 'lab', 'lch', 'oklab', 'oklch', 'color', 'color-mix', 'light-dark',
]);
const GRADIENT_FN_SET = new Set([
  'linear-gradient', 'radial-gradient', 'conic-gradient',
  'repeating-linear-gradient', 'repeating-radial-gradient', 'repeating-conic-gradient',
  '-webkit-linear-gradient', '-webkit-radial-gradient', '-webkit-repeating-linear-gradient', '-webkit-repeating-radial-gradient', '-webkit-gradient',
  '-moz-linear-gradient', '-moz-radial-gradient', '-moz-repeating-linear-gradient', '-moz-repeating-radial-gradient',
  '-o-linear-gradient', '-o-radial-gradient', '-o-repeating-linear-gradient', '-o-repeating-radial-gradient',
  '-ms-linear-gradient', '-ms-radial-gradient', '-ms-repeating-linear-gradient', '-ms-repeating-radial-gradient',
]);
const GRAD_DIR_RE = /^(?:to\s+|in\s+|circle\b|ellipse\b|closest-|farthest-|at\s+|from\s+|[+-]?(?:\d+\.?\d*|\.\d+)(?:deg|rad|grad|turn)\b)/i;
const FROM_REL_RE = /^\s*from\s+/i;

function isIdentChar(cc) {
  return (cc >= 97 && cc <= 122) || (cc >= 65 && cc <= 90) || (cc >= 48 && cc <= 57) || cc === 45 || cc === 95;
}

function tripletRoleFor(fn, role) {
  const base =
    role === ROLE.TEXT || role === ROLE.RGB_TEXT || role === ROLE.HSL_TEXT || role === ROLE.OKLCH_TEXT ? 'T' :
    role === ROLE.SHADOW || role === ROLE.RGB_SHADOW || role === ROLE.HSL_SHADOW || role === ROLE.OKLCH_SHADOW ? 'S' :
    role === ROLE.BORDER || role === ROLE.RGB_BORDER || role === ROLE.HSL_BORDER || role === ROLE.OKLCH_BORDER ? 'R' :
    'B';
  if (fn === 'rgb' || fn === 'rgba') return base === 'T' ? ROLE.RGB_TEXT : base === 'S' ? ROLE.RGB_SHADOW : base === 'R' ? ROLE.RGB_BORDER : ROLE.RGB_BG;
  if (fn === 'hsl' || fn === 'hsla') return base === 'T' ? ROLE.HSL_TEXT : base === 'S' ? ROLE.HSL_SHADOW : base === 'R' ? ROLE.HSL_BORDER : ROLE.HSL_BG;
  if (fn === 'oklch' || fn === 'oklab') return base === 'T' ? ROLE.OKLCH_TEXT : base === 'S' ? ROLE.OKLCH_SHADOW : base === 'R' ? ROLE.OKLCH_BORDER : ROLE.OKLCH_BG;
  return role;
}

function rewriteGradientBody(body, role, transformer, onVarUse, opts) {
  const args = splitTopLevel(body, ',');
  let changed = false;
  const out = new Array(args.length);
  for (let idx = 0; idx < args.length; idx++) {
    const arg = args[idx];
    if (idx === 0 && GRAD_DIR_RE.test(arg)) {
      out[idx] = arg;
      continue;
    }
    const r = rewriteCssValue(arg, role, transformer, onVarUse, opts);
    if (r.changed) changed = true;
    out[idx] = r.value;
  }
  return { value: out.join(', '), changed };
}

function rewriteRelativeColorBody(lident, body, tokenRole, transformer, onVarUse, opts) {
  if (/\bcalc\s*\(\s*(?:1(?:\.0+)?|100%)\s*-\s*l\b/i.test(body)) return body;
  let nextBody = body;
  const rwRel = rewriteCssValue(body, tokenRole, transformer, onVarUse, opts);
  if (rwRel.changed) nextBody = rwRel.value;
  const isTextLike = tokenRole === ROLE.TEXT || tokenRole === ROLE.LINK || tokenRole === ROLE.SVG_STROKE;
  if (lident === 'oklch' || lident === 'oklab' || lident === 'lch' || lident === 'lab') {
    const isLab100 = lident === 'lch' || lident === 'lab';
    const mFrom = nextBody.match(/^(\s*from\s+(?:var\((?:[^()]|\([^()]*\))*\)|[a-z0-9#.-]+|\([^()]*\))\s+)(-?\d*\.?\d+(%?))(\s+)/i);
    if (mFrom) {
      const isPct = mFrom[3] === '%', L = (isPct || isLab100) ? parseFloat(mFrom[2]) / 100 : parseFloat(mFrom[2]);
      const mapped = (!isTextLike && L >= 0.55 && L <= 1.0) ? Math.min(0.42, (transformer.bgL || 0.217) + Math.max(0.03, (1 - L) * 0.55))
        : (isTextLike && L >= 0 && L <= 0.45) ? Math.max(0.72, Math.min(0.93, 0.92 - L * 0.35)) : null;
      if (mapped !== null) {
        const fmt = isPct ? `${(mapped * 100).toFixed(1)}%` : isLab100 ? (mapped * 100).toFixed(1) : mapped.toFixed(3);
        nextBody = mFrom[1] + fmt + mFrom[4] + nextBody.slice(mFrom[0].length);
      }
    } else if (nextBody === body && !isTextLike) {
      const mCalc = nextBody.match(/^(\s*from\s+(?:var\((?:[^()]|\([^()]*\))*\)|[a-z0-9#.-]+)\s+)(calc\([^)]*\))(\s+)/i);
      if (mCalc && /\bl\b/i.test(mCalc[2])) nextBody = mCalc[1] + `min(0.42, ${mCalc[2]})` + mCalc[3] + nextBody.slice(mCalc[0].length);
    }
  } else if (lident === 'hsl' || lident === 'hsla') {
    const mHsl = nextBody.match(/^(\s*from\s+(?:var\((?:[^()]|\([^()]*\))*\)|[a-z0-9#.-]+|\([^()]*\))\s+\S+\s+\S+\s+)(-?\d*\.?\d+)%(\s*(?:\/.*)?)$/i);
    if (mHsl) {
      const L = parseFloat(mHsl[2]) / 100;
      const mapped = (!isTextLike && L >= 0.55 && L <= 1.0) ? Math.min(0.35, 0.10 + (1 - L) * 0.45)
        : (isTextLike && L >= 0 && L <= 0.45) ? Math.max(0.72, Math.min(0.92, 0.90 - L * 0.35)) : null;
      if (mapped !== null) nextBody = mHsl[1] + `${(mapped * 100).toFixed(1)}%` + mHsl[3];
    }
  }
  return nextBody;
}

/**
 * Rewrite a CSS value string containing colors, gradients, shadows, var(), light-dark(), color-mix().
 * Returns `{ value, changed, isReset }`.
 */
export function rewriteCssValue(raw, role, transformer, onVarUse = null, opts = null) {
  if (!raw) return { value: raw, changed: false, isReset: false };
  const rawLen = raw.length;
  const trimmed = (raw.charCodeAt(0) <= 32 || raw.charCodeAt(rawLen - 1) <= 32) ? raw.trim() : raw;
  const len = trimmed.length;
  if (len === 0) return { value: raw, changed: false, isReset: false };
  if (len > 8192 && (trimmed.indexOf('data:image/svg+xml') !== -1 || /data:image\/svg\+xml/i.test(trimmed))) {
    return { value: trimmed, changed: false, isReset: false };
  }
  const first = trimmed.charCodeAt(0);
  const lastChar = trimmed.charCodeAt(len - 1);
  const shadowColorTransform = opts && opts._shadowColorTransform ? opts._shadowColorTransform : null;

  // Ultra-fast single-color path FIRST (covers ~80% of all CSS color declarations!)
  const parenIdx = trimmed.indexOf('(');
  if (role !== ROLE.SHADOW && role !== ROLE.BG_IMG && !shadowColorTransform) {
    if (first === 35 && trimmed.indexOf(' ') === -1) {
      const direct = transformer.transformCss(trimmed, role);
      return direct !== null ? { value: direct, changed: true, isReset: false } : { value: trimmed, changed: false, isReset: false };
    }
    if (len >= 7 && (first === 118 || first === 86) && parenIdx === 3 && lastChar === 41 &&
        (trimmed.charCodeAt(1) | 32) === 97 && (trimmed.charCodeAt(2) | 32) === 114 &&
        trimmed.indexOf(',', 4) === -1 && trimmed.indexOf('(', 4) === -1) {
      const varName = trimmed.slice(4, len - 1).trim();
      if (varName.charCodeAt(0) === 45 && varName.charCodeAt(1) === 45 && !isShadowVar(varName)) {
        if (onVarUse) onVarUse(varName, role);
        return { value: `var(${shadowVarName(varName, role)}, var(${varName}))`, changed: true, isReset: false };
      }
      return { value: trimmed, changed: false, isReset: false };
    }
    if (parenIdx === -1 && trimmed.indexOf(' ') === -1) {
      const lower = trimmed.toLowerCase();
      if (KEYWORD_PASSTHROUGH.has(lower)) {
        return { value: trimmed, changed: false, isReset: true };
      }
      const direct = transformer.transformCss(trimmed, role);
      return direct !== null
        ? { value: direct, changed: true, isReset: false }
        : { value: trimmed, changed: false, isReset: false };
    }
    if (parenIdx > 0 && lastChar === 41 && trimmed.indexOf('(', parenIdx + 1) === -1) {
      const fn = trimmed.slice(0, parenIdx).toLowerCase();
      if (fn !== 'light-dark' && COLOR_FN_SET.has(fn)) {
        const direct = transformer.transformCss(trimmed, role);
        if (direct !== null) {
          return { value: direct, changed: true, isReset: false };
        }
      }
    }
  } else if (parenIdx === -1 && trimmed.indexOf(' ') === -1) {
    if (KEYWORD_PASSTHROUGH.has(trimmed.toLowerCase())) {
      return { value: trimmed, changed: false, isReset: true };
    }
  }

  // Memoized 2-level cache for composite values (zero string-concat key allocation!)
  const isTextShadow = !!(opts && opts._isTextShadow);
  const thinBarShadow = !!(opts && opts._thinBarShadow);
  const hasSolidBorder = !!(opts && opts._hasSolidBorder);
  const smartIcons = opts ? opts.smartIcons !== false : true;
  const hasParen = parenIdx !== -1;
  const hasVar = hasParen && (trimmed.indexOf('var(') !== -1 || trimmed.indexOf('VAR(') !== -1 || ((trimmed.indexOf('v') !== -1 || trimmed.indexOf('V') !== -1) && /var\(/i.test(trimmed)));
  const hasUrlNoIcons = !smartIcons && hasParen && (trimmed.indexOf('url(') !== -1 || trimmed.indexOf('URL(') !== -1 || ((trimmed.indexOf('u') !== -1 || trimmed.indexOf('U') !== -1) && /url\(/i.test(trimmed)));
  const canMemo = !shadowColorTransform && len <= 384 && !hasVar && !hasUrlNoIcons && transformer.valCache;
  let memoBucket = null;
  if (canMemo) {
    const bKey = isTextShadow ? -1 : thinBarShadow ? -2 : (role === ROLE.SHADOW && hasSolidBorder ? -3 : role);
    memoBucket = getValCacheBucket(transformer, bKey);
    const hit = memoBucket.get(trimmed);
    if (hit !== undefined) return hit;
  }

  if (role === ROLE.SHADOW && !isTextShadow && !shadowColorTransform) {
    const bsRes = rewriteBoxShadowInternal(trimmed, transformer, onVarUse, opts, thinBarShadow, rewriteCssValue);
    if (memoBucket) memoStore(memoBucket, trimmed, bsRes);
    return bsRes;
  }

  const varRole = role === ROLE.BG_IMG ? ROLE.BG : role;
  if (
    len >= 7 && (first === 118 || first === 86) && parenIdx === 3 && lastChar === 41 &&
    (trimmed.charCodeAt(1) | 32) === 97 && (trimmed.charCodeAt(2) | 32) === 114 &&
    findMatchingParen(trimmed, 3) === len - 1
  ) {
    const rw = rewriteVarCall(trimmed.slice(4, -1), varRole, transformer, onVarUse, opts, rewriteCssValue);
    return rw ? { value: rw, changed: true, isReset: false } : { value: trimmed, changed: false, isReset: false };
  }

  // General single-pass scanner over tokens
  let out = '';
  let last = 0;
  let changed = false;
  let hasResetToken = false;
  const tokenRole = role;
  const namedColors = getNamedColors();
  let i = 0;
  while (i < len) {
    const c = trimmed.charCodeAt(i);
    if (c === 34 || c === 39) {
      const q = c;
      i++;
      while (i < len) {
        if (trimmed.charCodeAt(i) === 92) i += 2;
        else if (trimmed.charCodeAt(i) === q) { i++; break; }
        else i++;
      }
      continue;
    }
    if (c === 35) {
      let j = i + 1;
      while (j < len && isIdentChar(trimmed.charCodeAt(j))) j++;
      const tok = trimmed.slice(i, j);
      const t = shadowColorTransform ? shadowColorTransform(tok, transformer) : transformer.transformCss(tok, tokenRole);
      if (t !== null) {
        out += trimmed.slice(last, i) + t;
        last = j;
        changed = true;
      }
      i = j;
      continue;
    }
    if ((c >= 97 && c <= 122) || (c >= 65 && c <= 90) || c === 45 || c === 95) {
      const prev = i > 0 ? trimmed.charCodeAt(i - 1) : 32;
      if (prev >= 48 && prev <= 57) { i++; continue; }
      let j = i + 1;
      while (j < len && isIdentChar(trimmed.charCodeAt(j))) j++;
      const ident = trimmed.slice(i, j);
      const lident = ident.toLowerCase();
      if (j < len && trimmed.charCodeAt(j) === 40) {
        const close = findMatchingParen(trimmed, j);
        if (close === -1) { i = j + 1; continue; }
        const body = trimmed.slice(j + 1, close);
        if (lident === 'var') {
          const rw = rewriteVarCall(body, varRole, transformer, onVarUse, opts, rewriteCssValue);
          if (rw) { out += trimmed.slice(last, i) + rw; last = close + 1; changed = true; }
          i = close + 1; continue;
        }
        if (lident === 'url') {
          const rwSvg = rewriteSvgDataUri(body, transformer, smartIcons);
          if (rwSvg) { out += trimmed.slice(last, i) + rwSvg; last = close + 1; changed = true; }
          i = close + 1; continue;
        }
        if (lident === 'image-set' || lident === '-webkit-image-set') {
          const rwSet = rewriteCssValue(body, tokenRole, transformer, onVarUse, opts);
          if (rwSet.changed) { out += trimmed.slice(last, i) + `${ident}(${rwSet.value})`; last = close + 1; changed = true; }
          i = close + 1; continue;
        }
        if (lident === 'light-dark') {
          const parts = splitTopLevel(body, ',');
          if (parts.length === 2) {
            const lightBranch = parts[0].trim(), darkBranch = parts[1].trim(), lDark = darkBranch.toLowerCase();
            let resolved = darkBranch;
            const hasDyn = lDark.indexOf('var(') !== -1 || lDark.indexOf('light-dark(') !== -1;
            const same = lightBranch.toLowerCase() === lDark;
            const isTextLike = tokenRole === ROLE.TEXT || tokenRole === ROLE.LINK || tokenRole === ROLE.SVG_STROKE;
            const parsedDark = hasDyn ? null : parseColor(darkBranch);
            const keepVivid = same && !hasDyn && !isTextLike && parsedDark &&
              (Math.max(parsedDark[0], parsedDark[1], parsedDark[2]) - Math.min(parsedDark[0], parsedDark[1], parsedDark[2])) >= 60;
            let needsRewrite = hasDyn || (same && !keepVivid);
            if (!needsRewrite && !keepVivid && parsedDark) {
              const lum = relativeLuminance(parsedDark[0], parsedDark[1], parsedDark[2]);
              if (isTextLike ? lum < 0.15 : lum > 0.35) needsRewrite = true;
            }
            if (needsRewrite) {
              const rwDark = rewriteCssValue(darkBranch, tokenRole, transformer, onVarUse, opts);
              if (rwDark.changed) resolved = rwDark.value;
              else if (parsedDark) { const d = transformer.transformCss(darkBranch, tokenRole); if (d !== null) resolved = d; }
            }
            out += trimmed.slice(last, i) + resolved; last = close + 1; changed = true;
          }
          i = close + 1; continue;
        }
        if (lident === 'color-mix') {
          let direct = null;
          const lbody = body.toLowerCase();
          if (lbody.indexOf('var(') === -1 && lbody.indexOf('light-dark(') === -1) {
            const whole = trimmed.slice(i, close + 1);
            direct = shadowColorTransform ? shadowColorTransform(whole, transformer) : transformer.transformCss(whole, tokenRole);
          }
          if (direct !== null) {
            out += trimmed.slice(last, i) + direct; last = close + 1; changed = true;
          } else {
            const parts = splitTopLevel(body, ',');
            if (parts.length === 3) {
              const lifted = rewriteLowAlphaTransparentMix(parts, tokenRole, transformer, onVarUse, opts, rewriteCssValue);
              if (lifted !== null) { out += trimmed.slice(last, i) + lifted; last = close + 1; changed = true; }
              else {
                const r1 = rewriteCssValue(parts[1], tokenRole, transformer, onVarUse, opts);
                const r2 = rewriteCssValue(parts[2], tokenRole, transformer, onVarUse, opts);
                if (r1.changed || r2.changed) { out += trimmed.slice(last, i) + `color-mix(${parts[0]}, ${r1.value}, ${r2.value})`; last = close + 1; changed = true; }
              }
            }
          }
          i = close + 1; continue;
        }
        if (COLOR_FN_SET.has(lident)) {
          const bodyHasVar = body.indexOf('var(') !== -1;
          if (bodyHasVar) {
            const trRole = tripletRoleFor(lident, tokenRole);
            const inner = rewriteTripletVarInsideFn(lident, body, tokenRole, trRole, transformer, onVarUse, opts, rewriteCssValue);
            if (inner !== null) {
              out += trimmed.slice(last, i) + (inner[0] === '\x00' ? inner.slice(1) : `${ident}(${inner})`);
              last = close + 1; changed = true; i = close + 1; continue;
            }
          }
          if (FROM_REL_RE.test(body)) {
            const nextBody = rewriteRelativeColorBody(lident, body, tokenRole, transformer, onVarUse, opts);
            if (nextBody !== body) { out += trimmed.slice(last, i) + `${ident}(${nextBody})`; last = close + 1; changed = true; }
            i = close + 1; continue;
          }
          const whole = trimmed.slice(i, close + 1);
          const direct = bodyHasVar
            ? null
            : (shadowColorTransform ? shadowColorTransform(whole, transformer) : transformer.transformCss(whole, tokenRole));
          if (direct !== null) {
            out += trimmed.slice(last, i) + direct; last = close + 1; changed = true; i = close + 1; continue;
          }
          const dyn = rewriteStaticChannelsDynamicAlpha(lident, body, tokenRole, transformer, shadowColorTransform);
          if (dyn !== null) { out += trimmed.slice(last, i) + dyn; last = close + 1; changed = true; }
          i = close + 1; continue;
        }
        if (GRADIENT_FN_SET.has(lident)) {
          const gradRole = role === ROLE.TEXT ? ROLE.TEXT : ROLE.BG_IMG;
          const rwGrad = rewriteGradientBody(body, gradRole, transformer, onVarUse, opts);
          if (rwGrad.changed) { out += trimmed.slice(last, i) + `${ident}(${rwGrad.value})`; last = close + 1; changed = true; }
          i = close + 1; continue;
        }
        if ((role === ROLE.BG_IMG || role === ROLE.TEXT) && (lident === 'from' || lident === 'to' || lident === 'color-stop')) {
          const rwStop = rewriteCssValue(body, tokenRole, transformer, onVarUse, opts);
          if (rwStop.changed) { out += trimmed.slice(last, i) + `${ident}(${rwStop.value})`; last = close + 1; changed = true; }
          i = close + 1; continue;
        }
        i = close + 1; continue;
      }
      if (lident === 'none' || lident === 'transparent') {
        hasResetToken = true;
      } else if (namedColors.has(lident)) {
        const next = j < len ? trimmed.charCodeAt(j) : 32;
        if (next !== 45 && next !== 95 && next !== 40) {
          const direct = shadowColorTransform ? shadowColorTransform(lident, transformer) : transformer.transformCss(lident, tokenRole);
          if (direct !== null) { out += trimmed.slice(last, i) + direct; last = j; changed = true; }
        }
      }
      i = j; continue;
    }
    i++;
  }
  const finalRes = changed
    ? { value: out + trimmed.slice(last), changed: true, isReset: false }
    : { value: trimmed, changed: false, isReset: hasResetToken && (role === ROLE.BG || role === ROLE.BG_IMG || role === ROLE.SHADOW) };
  if (memoBucket) memoStore(memoBucket, trimmed, finalRes);
  return finalRes;
}

export function rewriteTextShadow(raw, transformer, onVarUse = null, opts = null) {
  return rewriteTextShadowInternal(raw, transformer, onVarUse, opts, rewriteCssValue);
}

export function rewriteScrollbarColor(raw, transformer, onVarUse, opts) {
  return rewriteScrollbarColorInternal(raw, transformer, onVarUse, opts, rewriteCssValue);
}

export function transformCustomPropValue(raw, role, transformer, onVarUse = null, opts = null) {
  return transformCustomPropValueInternal(raw, role, transformer, onVarUse, opts, rewriteCssValue);
}
