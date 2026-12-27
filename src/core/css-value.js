// CSS declaration value rewriter: colors, gradients, box/text shadows, shorthands,
// var() with demand-driven role tracking, light-dark(), color-mix(), and SVG data URIs.
import { ROLE, KEYWORD_PASSTHROUGH, shadowVarName, isShadowVar } from './constants.js';
import {
  getNamedColors, parseColor, findMatchingParen, splitTopLevel, splitWhitespaceTopLevel,
  parseBareRgbTriplet, parseBareHslTriplet, parseBareOklchTriplet, parseLowAlphaTransparentMix,
} from './color-parse.js';
import { formatCssColor, formatTriplet, relativeLuminance } from './color-math.js';
const COLOR_FN_HINT_RE = /(?:hsl|okl|(?:lab|lch|hwb|color|color-mix|light-dark|gradient)\(|data:image\/svg)/;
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
const SHADOW_LEN_RE = /^([+-]?(?:\d+\.?\d*|\.\d+))(px|rem|em|pt|cm|mm|in|vw|vh|%)?$/i;
const GRAD_DIR_RE = /^(?:to\s+|in\s+|circle\b|ellipse\b|closest-|farthest-|at\s+|from\s+|[+-]?(?:\d+\.?\d*|\.\d+)(?:deg|rad|grad|turn)\b)/i;
const FROM_REL_RE = /^\s*from\s+/i;
const NON_COLOR_UNIT_RE = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:px|rem|em|vh|vw|dvh|svh|lvh|ch|ex|vmin|vmax|ms|s|fr|%|deg|rad|turn|pt|cm|mm|in)?$/i;
const NON_TRIPLET_UNIT_RE = /(?:px|rem|em|vh|vw|ch|ex|vmin|vmax|ms|fr)\b/i;
// Lift low-alpha `color-mix(..., transparent)` tints, hairline borders, and translucent var() text
function rewriteLowAlphaTransparentMix(parts, tokenRole, transformer, onVarUse, opts) {
  if (tokenRole !== ROLE.BG && tokenRole !== ROLE.BORDER && tokenRole !== ROLE.TEXT) return null;
  const mode = tokenRole === ROLE.TEXT ? 'text' : (tokenRole === ROLE.BG);
  const info = parseLowAlphaTransparentMix(parts, mode);
  if (!info) return null;
  const rw = rewriteCssValue(info.colorArg, ROLE.TEXT, transformer, onVarUse, opts);
  if (!rw.changed && !info.lifted) return null;
  const [cOut, tOut] = info.applyPct(rw.value);
  return info.colorIdx === 1 ? `color-mix(${parts[0]}, ${cOut}, ${tOut})` : `color-mix(${parts[0]}, ${tOut}, ${cOut})`;
}
function isIdentChar(cc) { return (cc >= 97 && cc <= 122) || (cc >= 65 && cc <= 90) || (cc >= 48 && cc <= 57) || cc === 45 || cc === 95; }
function getValCacheBucket(transformer, key) {
  let b = transformer.valCache.get(key);
  if (!b) { b = new Map(); transformer.valCache.set(key, b); }
  return b;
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
/**
 * Rewrite an inline data:image/svg+xml URI if it is a small monochrome dark icon/arrow/checkmark.
 */
function rewriteSvgDataUri(urlInner, transformer, smartIcons) {
  if (!smartIcons) return null;
  const trimmed = urlInner.trim();
  const svgCache = transformer.svgUriCache;
  if (svgCache) {
    const cached = svgCache.get(trimmed);
    if (cached !== undefined) return cached || null;
  }
  let quote = '';
  let raw = trimmed;
  if ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'"))) {
    quote = trimmed[0];
    raw = trimmed.slice(1, -1);
  }
  if (raw.length > 6144 || raw.slice(0, 18).toLowerCase() !== 'data:image/svg+xml') return null;
  const comma = raw.indexOf(',');
  if (comma === -1) return null;
  const meta = raw.slice(0, comma);
  const payload = raw.slice(comma + 1);
  const isBase64 = /;base64$/i.test(meta);
  let svgText;
  try {
    svgText = isBase64 ? atob(payload) : decodeURIComponent(payload);
  } catch {
    return null;
  }
  if (!/<svg\b/i.test(svgText)) return null;
  let changed = false;
  let colorCount = 0;
  const seen = new Set();
  let hasLightSvgColor = false;
  const svgColorMatch = svgText.match(/<svg\b[^>]*\bcolor\s*[:=]\s*["']?([^;"'>\s]+)/i);
  if (svgColorMatch) {
    const cp = parseColor(svgColorMatch[1].trim().toLowerCase());
    if (cp && relativeLuminance(cp[0], cp[1], cp[2]) > 0.35) hasLightSvgColor = true;
  }
  function rewriteSvgColor(attr, val) {
    const lv = val.trim().toLowerCase();
    if (!lv || lv === 'none' || lv === 'transparent' || lv.startsWith('url(')) return null;
    if (lv === 'currentcolor') {
      if (hasLightSvgColor) return null;
      seen.add('currentcolor');
      colorCount = seen.size;
      changed = true;
      return transformer.textCss;
    }
    const parsed = parseColor(lv);
    if (!parsed) return null;
    seen.add(lv);
    colorCount = seen.size;
    const isFill = attr.toLowerCase() === 'fill';
    let svgRole = isFill ? ROLE.TEXT : ROLE.BORDER;
    if (!isFill && parsed[3] >= 0.45) {
      const lum = relativeLuminance(parsed[0], parsed[1], parsed[2]);
      const spread = Math.max(parsed[0], parsed[1], parsed[2]) - Math.min(parsed[0], parsed[1], parsed[2]);
      if ((lum < 0.20 && spread < 40) || (lum < 0.055 && spread < 92)) {
        svgRole = ROLE.TEXT;
      }
    }
    const out = transformer.transformCss(lv, svgRole);
    if (out && out !== lv) {
      changed = true;
      return out;
    }
    return null;
  }
  let replaced = svgText.replace(/\b(fill|stroke)\s*=\s*(["'])([^"']+)\2/gi, (m, attr, q, val) => {
    const out = rewriteSvgColor(attr, val);
    return out ? `${attr}=${q}${out}${q}` : m;
  });
  if (/\b(?:fill|stroke)\s*:/i.test(replaced)) {
    replaced = replaced.replace(/\b(fill|stroke)\s*:\s*([^;}"']+)/gi, (m, attr, val) => {
      const out = rewriteSvgColor(attr, val);
      return out ? `${attr}:${out}` : m;
    });
  }
  let finalSvg = replaced;
  if (!changed && colorCount === 0 && !/<feTurbulence\b/i.test(svgText) && /<(?:path|rect|circle|ellipse|polygon|polyline|line|text)\b/i.test(svgText)) {
    const openSvg = svgText.match(/<svg\b[^>]*>/i);
    if (openSvg && !/\bfill\s*[:=]/i.test(openSvg[0])) {
      finalSvg = svgText.replace(/<svg\b/i, `<svg fill="${transformer.textCss}"`);
      changed = finalSvg !== svgText;
    }
  }
  let result = null;
  if (changed && colorCount < 6) {
    try {
      const encoded = isBase64
        ? btoa(finalSvg)
        : encodeURIComponent(finalSvg).replace(/[()'"]/g, (ch) => '%' + ch.charCodeAt(0).toString(16).toUpperCase());
      if (encoded.length <= 8192) {
        const outQuote = quote || (/['"()\s]/.test(meta) ? (meta.indexOf('"') === -1 ? '"' : "'") : '');
        result = `url(${outQuote}${meta},${encoded}${outQuote})`;
      }
    } catch {
      result = null;
    }
  }
  if (svgCache) {
    if (svgCache.size >= 512) {
      let drop = 64;
      for (const k of svgCache.keys()) { svgCache.delete(k); if (--drop <= 0) break; }
    }
    svgCache.set(trimmed, result || '');
  }
  return result;
}
/**
 * Rewrite `var(--name[, fallback])` for a given semantic role, recording dependency in onVarUse.
 */
function rewriteVarCall(body, role, transformer, onVarUse, opts) {
  // Fast path: no comma (no fallback) — covers ~85% of CSS var() calls with zero array allocation!
  const commaIdx = body.indexOf(',');
  if (commaIdx === -1) {
    const varName = body.trim();
    if (varName.charCodeAt(0) !== 45 || varName.charCodeAt(1) !== 45 || isShadowVar(varName)) return null;
    if (onVarUse) onVarUse(varName, role);
    return `var(${shadowVarName(varName, role)}, var(${varName}))`;
  }
  // Single-pass scan for the first top-level comma (zero array/join allocation).
  let depth = 0, firstComma = -1;
  for (let i = 0, bLen = body.length; i < bLen; i++) {
    const ch = body.charCodeAt(i);
    if (ch === 34 || ch === 39) {
      for (i++; i < bLen; i++) {
        const sc = body.charCodeAt(i);
        if (sc === 92) i++;
        else if (sc === ch) break;
      }
    } else if (ch === 40) depth++;
    else if (ch === 41 && depth > 0) depth--;
    else if (ch === 44 && depth === 0) { firstComma = i; break; }
  }
  const varName = (firstComma === -1 ? body : body.slice(0, firstComma)).trim();
  if (varName.charCodeAt(0) !== 45 || varName.charCodeAt(1) !== 45 || isShadowVar(varName)) return null;
  if (onVarUse) onVarUse(varName, role);
  const shadow = shadowVarName(varName, role);
  if (firstComma !== -1) {
    const fallbackRaw = body.slice(firstComma + 1).trim();
    const fallbackRes = rewriteCssValue(fallbackRaw, role, transformer, onVarUse, opts);
    return `var(${shadow}, var(${varName}, ${fallbackRes.changed ? fallbackRes.value : fallbackRaw}))`;
  }
  return `var(${shadow}, var(${varName}))`;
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
  // Ultra-fast single-color path FIRST (1 Map lookup instead of 2; covers ~80% of all CSS color declarations!)
  if (role !== ROLE.SHADOW && role !== ROLE.BG_IMG && !shadowColorTransform) {
    if (first === 35 && trimmed.indexOf(' ') === -1) {
      const direct = transformer.transformCss(trimmed, role);
      return direct !== null ? { value: direct, changed: true, isReset: false } : { value: trimmed, changed: false, isReset: false };
    }
    // Single-token `var(--name)` without fallback (covers Tailwind/CSS-var heavy themes!)
    if (len >= 7 && (first === 118 || first === 86) && trimmed.charCodeAt(3) === 40 && lastChar === 41 && (trimmed.charCodeAt(1) | 32) === 97 && (trimmed.charCodeAt(2) | 32) === 114 && trimmed.indexOf(',', 4) === -1 && trimmed.indexOf('(', 4) === -1) {
      const varName = trimmed.slice(4, len - 1).trim();
      if (varName.charCodeAt(0) === 45 && varName.charCodeAt(1) === 45 && !isShadowVar(varName)) {
        if (onVarUse) onVarUse(varName, role);
        return { value: `var(${shadowVarName(varName, role)}, var(${varName}))`, changed: true, isReset: false };
      }
      return { value: trimmed, changed: false, isReset: false };
    }
    const parenIdx = trimmed.indexOf('(');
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
    // Single static color function without nested var() (e.g. `rgb(220,220,225)`, `rgba(0,0,0,0.1)`)
    if (parenIdx > 0 && lastChar === 41 && trimmed.indexOf('(', parenIdx + 1) === -1) {
      const fn = trimmed.slice(0, parenIdx).toLowerCase();
      if (fn !== 'light-dark' && COLOR_FN_SET.has(fn)) {
        const direct = transformer.transformCss(trimmed, role);
        if (direct !== null) {
          return { value: direct, changed: true, isReset: false };
        }
      }
    }
  } else if (trimmed.indexOf(' ') === -1 && trimmed.indexOf('(') === -1) {
    if (KEYWORD_PASSTHROUGH.has(trimmed.toLowerCase())) {
      return { value: trimmed, changed: false, isReset: true };
    }
  }
  // Memoized 2-level cache for composite values (zero string-concat key allocation!)
  const isTextShadow = !!(opts && opts._isTextShadow);
  const thinBarShadow = !!(opts && opts._thinBarShadow);
  const hasSolidBorder = !!(opts && opts._hasSolidBorder);
  const smartIcons = opts ? opts.smartIcons !== false : true;
  const hasParen = trimmed.indexOf('(') !== -1;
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
  // Smart box-shadow layer analyzer
  if (role === ROLE.SHADOW && !isTextShadow && !shadowColorTransform) {
    const bsRes = rewriteBoxShadowInternal(trimmed, transformer, onVarUse, opts, thinBarShadow);
    if (memoBucket) memoStore(memoBucket, trimmed, bsRes);
    return bsRes;
  }
  // Single token `var(...)` with fallback fast path
  const varRole = role === ROLE.BG_IMG ? ROLE.BG : role;
  if (
    len >= 7 && (first === 118 || first === 86) && trimmed.charCodeAt(3) === 40 && lastChar === 41 &&
    (trimmed.charCodeAt(1) | 32) === 97 && (trimmed.charCodeAt(2) | 32) === 114 &&
    findMatchingParen(trimmed, 3) === len - 1
  ) {
    const rw = rewriteVarCall(trimmed.slice(4, -1), varRole, transformer, onVarUse, opts);
    return rw ? { value: rw, changed: true, isReset: false } : { value: trimmed, changed: false, isReset: false };
  }
  // General single-pass scanner over tokens (handles shorthands, gradients, shadows, multiple layers, var())
  let out = '';
  let last = 0;
  let changed = false;
  let hasResetToken = false;
  const tokenRole = role;
  let i = 0;
  while (i < len) {
    const c = trimmed.charCodeAt(i);
    // Skip quoted strings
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
    // Hex color: #rgb / #rgba / #rrggbb / #rrggbbaa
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
    // Identifiers and function calls
    if ((c >= 97 && c <= 122) || (c >= 65 && c <= 90) || c === 45 || c === 95) {
      const prev = i > 0 ? trimmed.charCodeAt(i - 1) : 32;
      if (prev >= 48 && prev <= 57) {
        i++;
        continue;
      }
      let j = i + 1;
      while (j < len && isIdentChar(trimmed.charCodeAt(j))) j++;
      const ident = trimmed.slice(i, j);
      const lident = ident.toLowerCase();
      if (j < len && trimmed.charCodeAt(j) === 40) {
        const close = findMatchingParen(trimmed, j);
        if (close === -1) { i = j + 1; continue; }
        const body = trimmed.slice(j + 1, close);
        if (lident === 'var') {
          const rw = rewriteVarCall(body, varRole, transformer, onVarUse, opts);
          if (rw) {
            out += trimmed.slice(last, i) + rw;
            last = close + 1;
            changed = true;
          }
          i = close + 1;
          continue;
        }
        if (lident === 'url') {
          const rwSvg = rewriteSvgDataUri(body, transformer, smartIcons);
          if (rwSvg) {
            out += trimmed.slice(last, i) + rwSvg;
            last = close + 1;
            changed = true;
          }
          i = close + 1;
          continue;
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
            out += trimmed.slice(last, i) + direct;
            last = close + 1;
            changed = true;
          } else {
            const parts = splitTopLevel(body, ',');
            if (parts.length === 3) {
              const lifted = rewriteLowAlphaTransparentMix(parts, tokenRole, transformer, onVarUse, opts);
              if (lifted !== null) { out += trimmed.slice(last, i) + lifted; last = close + 1; changed = true; }
              else {
                const r1 = rewriteCssValue(parts[1], tokenRole, transformer, onVarUse, opts);
                const r2 = rewriteCssValue(parts[2], tokenRole, transformer, onVarUse, opts);
                if (r1.changed || r2.changed) { out += trimmed.slice(last, i) + `color-mix(${parts[0]}, ${r1.value}, ${r2.value})`; last = close + 1; changed = true; }
              }
            }
          }
          i = close + 1;
          continue;
        }
        if (COLOR_FN_SET.has(lident)) {
          const bodyHasVar = body.indexOf('var(') !== -1;
          if (bodyHasVar) {
            const trRole = tripletRoleFor(lident, tokenRole);
            const inner = rewriteTripletVarInsideFn(lident, body, tokenRole, trRole, transformer, onVarUse, opts);
            if (inner !== null) {
              out += trimmed.slice(last, i) + (inner[0] === '\x00' ? inner.slice(1) : `${ident}(${inner})`);
              last = close + 1;
              changed = true;
              i = close + 1;
              continue;
            }
          }
          if (FROM_REL_RE.test(body)) {
            if (!/\bcalc\s*\(\s*(?:1(?:\.0+)?|100%)\s*-\s*l\b/i.test(body)) {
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
              if (nextBody !== body) { out += trimmed.slice(last, i) + `${ident}(${nextBody})`; last = close + 1; changed = true; }
            }
            i = close + 1; continue;
          }
          const whole = trimmed.slice(i, close + 1);
          const direct = bodyHasVar
            ? null
            : (shadowColorTransform ? shadowColorTransform(whole, transformer) : transformer.transformCss(whole, tokenRole));
          if (direct !== null) {
            out += trimmed.slice(last, i) + direct;
            last = close + 1;
            changed = true;
            i = close + 1;
            continue;
          }
          const dyn = rewriteStaticChannelsDynamicAlpha(lident, body, tokenRole, transformer, shadowColorTransform);
          if (dyn !== null) {
            out += trimmed.slice(last, i) + dyn;
            last = close + 1;
            changed = true;
          }
          i = close + 1;
          continue;
        }
        if (GRADIENT_FN_SET.has(lident)) {
          const gradRole = role === ROLE.TEXT ? ROLE.TEXT : ROLE.BG_IMG;
          const rwGrad = rewriteGradientBody(body, gradRole, transformer, onVarUse, opts);
          if (rwGrad.changed) {
            out += trimmed.slice(last, i) + `${ident}(${rwGrad.value})`;
            last = close + 1;
            changed = true;
          }
          i = close + 1;
          continue;
        }
        if ((role === ROLE.BG_IMG || role === ROLE.TEXT) && (lident === 'from' || lident === 'to' || lident === 'color-stop')) {
          const rwStop = rewriteCssValue(body, tokenRole, transformer, onVarUse, opts);
          if (rwStop.changed) {
            out += trimmed.slice(last, i) + `${ident}(${rwStop.value})`;
            last = close + 1;
            changed = true;
          }
          i = close + 1;
          continue;
        }
        i = close + 1;
        continue;
      }
      if (lident === 'none' || lident === 'transparent') {
        hasResetToken = true;
      } else if (getNamedColors().has(lident)) {
        const next = j < len ? trimmed.charCodeAt(j) : 32;
        if (next !== 45 && next !== 95 && next !== 40) {
          const direct = shadowColorTransform ? shadowColorTransform(lident, transformer) : transformer.transformCss(lident, tokenRole);
          if (direct !== null) {
            out += trimmed.slice(last, i) + direct;
            last = j;
            changed = true;
          }
        }
      }
      i = j;
      continue;
    }
    i++;
  }
  const finalRes = changed
    ? { value: out + trimmed.slice(last), changed: true, isReset: false }
    : { value: trimmed, changed: false, isReset: hasResetToken && (role === ROLE.BG || role === ROLE.BG_IMG || role === ROLE.SHADOW) };
  if (memoBucket) {
    memoStore(memoBucket, trimmed, finalRes);
  }
  return finalRes;
}
function memoStore(cache, key, val) {
  if (cache.size >= 2048) {
    let drop = 512;
    for (const k of cache.keys()) {
      cache.delete(k);
      if (--drop <= 0) break;
    }
  }
  cache.set(key, val);
}
function parseShadowLengthPx(tok) {
  const m = SHADOW_LEN_RE.exec(tok);
  if (!m) return NaN;
  const v = parseFloat(m[1]);
  if (v === 0) return 0;
  const u = m[2] ? m[2].toLowerCase() : '';
  if (!u || u === 'px') return v;
  if (u === 'rem' || u === 'em') return v * 16;
  if (u === 'pt') return v * 1.333;
  return v;
}
function makeBoxShadowColorTransform(layer, thinBarShadow = false, state = null) {
  const toks = splitWhitespaceTopLevel(layer);
  let isInset = false;
  const lens = [];
  for (let i = 0; i < toks.length; i++) {
    const tk = toks[i];
    const ltk = tk.toLowerCase();
    if (ltk === 'inset') {
      isInset = true;
      continue;
    }
    const px = parseShadowLengthPx(tk);
    if (!Number.isNaN(px)) {
      lens.push(px);
    } else if (ltk.startsWith('calc(')) {
      lens.push(NaN);
    }
  }
  const hasGeo = lens.length >= 2;
  const x = hasGeo ? lens[0] : 0;
  const y = hasGeo ? lens[1] : 0;
  const blur = lens.length >= 3 ? lens[2] : 0;
  const spread = lens.length >= 4 ? lens[3] : 0;
  const isOuterRing = hasGeo && !isInset && blur === 0 && spread > 0;
  const isInsetRing = hasGeo && isInset && x === 0 && y === 0 && blur === 0 && spread > 0;
  const isInsetHighlight = hasGeo && isInset && !isInsetRing;
  const isBarClone = thinBarShadow && hasGeo && !isInset && blur === 0 && (x !== 0 || y !== 0);
  // Only genuine non-directional card elevation drop shadows qualify for an outer rim:
  // skip tiny 1-2px button/input shadows and negative-spread directional edge shadows (e.g. sticky headers).
  const isElevatedDropGeo = hasGeo && !isInset && spread >= 0 && (blur >= 4 || (blur >= 3 && (Math.abs(y) >= 1 || spread > 0)));
  const isRingSlot = /ring/i.test(layer) ||
    (hasGeo && !isInset && blur === 0 && x === 0 && y === 0 && (spread >= 0 || /(?:transparent|#0000|rgba\(\s*0\s*,\s*0\s*,\s*0\s*,\s*0\s*\))/i.test(layer)));
  if (state && (isOuterRing || isInsetRing || isRingSlot)) {
    state.hasRing = true;
  }
  return function transformBoxShadowColor(rawColor, transformer, channelsOnly = false) {
    const parsed = parseColor(rawColor);
    if (!parsed) return null;
    const [r, g, b, a] = parsed;
    if (!channelsOnly && a <= 0.002) return 'transparent';
    const spreadCh = Math.max(r, g, b) - Math.min(r, g, b);
    const lum = relativeLuminance(r, g, b);
    if (state && isElevatedDropGeo && lum < 0.55 && spreadCh <= 68 && (channelsOnly || a >= 0.04)) {
      state.hasElevatedDrop = true;
    }
    let outRgba;
    if (isBarClone && a >= 0.55 && ((lum < 0.18 && spreadCh <= 40) || (lum < 0.055 && spreadCh <= 92))) {
      outRgba = transformer.transformRgba(r, g, b, channelsOnly ? 1 : a, ROLE.TEXT);
    } else if (isOuterRing && lum >= 0.88 && spreadCh <= 24) {
      outRgba = transformer.transformRgba(r, g, b, channelsOnly ? 1 : a, ROLE.BG);
    } else if ((isOuterRing || isInsetRing) && lum >= 0.45 && spreadCh <= 36) {
      const ringRole = isInsetRing && lum >= 0.92 && spreadCh <= 20 && spread >= 2 ? ROLE.BG : ROLE.BORDER;
      outRgba = transformer.transformRgba(r, g, b, channelsOnly ? 1 : a, ringRole);
    } else if (isInsetHighlight && lum >= 0.45 && spreadCh <= 36) {
      outRgba = transformer.transformRgba(r, g, b, channelsOnly ? 1 : Math.min(a * 0.45, 0.42), ROLE.BORDER);
    } else if (!isInset && !isOuterRing && lum >= 0.60 && spreadCh <= 32) {
      outRgba = transformer.transformRgba(r, g, b, channelsOnly ? 1 : Math.min(a, 0.75), ROLE.BG);
    } else {
      outRgba = transformer.transformRgba(r, g, b, channelsOnly ? 1 : a, ROLE.SHADOW);
    }
    return channelsOnly
      ? [outRgba[0], outRgba[1], outRgba[2]]
      : formatCssColor(outRgba[0], outRgba[1], outRgba[2], outRgba[3]);
  };
}
function rewriteBoxShadowInternal(trimmed, transformer, onVarUse, opts, thinBarShadow = false) {
  const layers = splitTopLevel(trimmed, ',');
  let changed = false;
  let hasReset = false;
  const state = { hasElevatedDrop: false, hasRing: false };
  const out = new Array(layers.length);
  const layerOpts = opts ? (opts === _layerOptsBase ? _layerOptsCache : (_layerOptsBase = opts, _layerOptsCache = { ...opts, _shadowColorTransform: null })) : LAYER_SHADOW_OPTS;
  for (let i = 0; i < layers.length; i++) {
    const layer = layers[i];
    layerOpts._shadowColorTransform = makeBoxShadowColorTransform(layer, thinBarShadow, state);
    const r = rewriteCssValue(layer, ROLE.SHADOW, transformer, onVarUse, layerOpts);
    if (r.changed) changed = true;
    if (r.isReset) hasReset = true;
    out[i] = r.value;
  }
  if (!thinBarShadow && !(opts && opts._hasSolidBorder) && state.hasElevatedDrop && !state.hasRing && transformer.elevatedRimCss) {
    out.unshift(`0 0 0 1px ${transformer.elevatedRimCss}`);
    changed = true;
  }
  return {
    value: changed ? out.join(', ') : trimmed,
    changed,
    isReset: !changed && hasReset,
  };
}
function transformTextShadowColor(rawColor, transformer, channelsOnly = false) {
  const parsed = parseColor(rawColor);
  if (!parsed) return null;
  const [r, g, b, a] = parsed;
  if (!channelsOnly && a <= 0.002) return 'transparent';
  const spreadCh = Math.max(r, g, b) - Math.min(r, g, b);
  const lum = relativeLuminance(r, g, b);
  if (lum >= 0.35 && spreadCh <= 38) {
    const bg = transformer.bgRgb;
    const dr = bg[0] * 0.72, dg = bg[1] * 0.72, db = bg[2] * 0.72;
    return channelsOnly ? [dr, dg, db] : formatCssColor(dr, dg, db, a);
  }
  const outRgba = transformer.transformRgba(r, g, b, channelsOnly ? 1 : a, ROLE.SHADOW);
  return channelsOnly
    ? [outRgba[0], outRgba[1], outRgba[2]]
    : formatCssColor(outRgba[0], outRgba[1], outRgba[2], outRgba[3]);
}
export function rewriteTextShadow(raw, transformer, onVarUse = null, opts = null) {
  if (!raw) return { value: raw, changed: false, isReset: false };
  const trimmed = raw.trim();
  if (!trimmed) return { value: raw, changed: false, isReset: false };
  if (KEYWORD_PASSTHROUGH.has(trimmed.toLowerCase())) {
    return { value: trimmed, changed: false, isReset: true };
  }
  const canMemo = trimmed.length <= 384 && trimmed.indexOf('var(') === -1 && transformer.valCache;
  let tsBucket = null;
  if (canMemo) {
    tsBucket = getValCacheBucket(transformer, -1);
    const hit = tsBucket.get(trimmed);
    if (hit !== undefined) return hit;
  }
  const tsOpts = opts ? (opts === _tsOptsBase ? _tsOptsCache : (_tsOptsBase = opts, _tsOptsCache = { ...opts, _isTextShadow: true, _shadowColorTransform: transformTextShadowColor })) : TS_BASE_OPTS;
  const res = rewriteCssValue(trimmed, ROLE.SHADOW, transformer, onVarUse, tsOpts);
  if (tsBucket) memoStore(tsBucket, trimmed, res);
  return res;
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
const SCALAR_PCT_RE = /^(?:100(?:\.0+)?|\d{1,2}(?:\.\d+)?|\.\d+)%$/;
const SCALAR_UNIT_RE = /^(?:0?\.\d+|1(?:\.0+)?)$/;

function wrapSingleChannelVar(tok, tripletRole, transformer, onVarUse) {
  const t = tok.trim();
  if (!t.toLowerCase().startsWith('var(')) return null;
  const close = findMatchingParen(t, 3);
  if (close !== t.length - 1) return null;
  const parts = splitTopLevel(t.slice(4, close), ','), varName = parts[0].trim();
  if (!varName.startsWith('--') || isShadowVar(varName)) return null;
  if (onVarUse) onVarUse(varName, tripletRole);
  let fb = `var(${varName})`;
  if (parts.length >= 2) {
    const rawFb = parts.slice(1).join(',').trim();
    fb = `var(${varName}, ${(transformer ? transformCustomPropValue(rawFb, tripletRole, transformer, onVarUse) : null) || rawFb})`;
  }
  return `var(${shadowVarName(varName, tripletRole)}, ${fb})`;
}

function rewriteLightnessChannel(tok, role, tripletRole, isHsl, transformer, onVarUse) {
  const rwVar = wrapSingleChannelVar(tok, tripletRole, transformer, onVarUse);
  if (rwVar) return rwVar;
  const t = tok.trim();
  if (t.length <= 6 || !t.toLowerCase().startsWith('calc(') || findMatchingParen(t, 4) !== t.length - 1) return null;
  const inner = t.slice(5, -1).trim();
  if (!inner || /(?:^|[\s(])(?:1(?:\.0+)?|100%)\s*-\s*\(/i.test(inner)) return null;
  const pct = isHsl || inner.indexOf('%') !== -1;
  if (role === ROLE.TEXT || role === ROLE.LINK || role === ROLE.SVG_STROKE) return pct ? `clamp(68%, max(${t}, calc(100% - (${inner}))), 94%)` : `clamp(0.68, max(${t}, calc(1 - (${inner}))), 0.94)`;
  if (isHsl) return null;
  if (role === ROLE.BG || role === ROLE.BG_IMG) return pct ? `clamp(14%, min(${t}, calc(108% - (${inner}))), 30%)` : `clamp(0.16, min(${t}, calc(1.12 - (${inner}))), 0.34)`;
  return role === ROLE.BORDER ? (pct ? `clamp(24%, min(${t}, calc(104% - (${inner}))), 42%)` : `clamp(0.26, min(${t}, calc(1.08 - (${inner}))), 0.45)`) : null;
}
function rewriteTripletVarInsideFn(fn, body, role, tripletRole, transformer, onVarUse, opts) {
  const trimmed = body.trim(), isHsl = fn === 'hsl' || fn === 'hsla';
  if (FROM_REL_RE.test(trimmed)) return null;
  if (isHsl) {
    const cParts = splitTopLevel(trimmed, ',');
    if (cParts.length >= 3) {
      const rwL = rewriteLightnessChannel(cParts[2], role, tripletRole, true, transformer, onVarUse);
      return rwL ? (cParts[2] = rwL, cParts.map((p) => p.trim()).join(', ')) : null;
    }
  }
  if (isHsl || fn === 'oklch' || fn === 'oklab') {
    const sParts = splitTopLevel(trimmed, '/'), wParts = splitWhitespaceTopLevel(sParts[0].trim());
    if (wParts.length === 3) {
      const idx = isHsl ? 2 : 0, rwL = rewriteLightnessChannel(wParts[idx], role, tripletRole, isHsl, transformer, onVarUse);
      return rwL ? (wParts[idx] = rwL, wParts.join(' ') + (sParts.length > 1 ? ` / ${sParts.slice(1).join('/').trim()}` : '')) : null;
    }
  }
  if (!trimmed.toLowerCase().startsWith('var(')) return null;
  const close = findMatchingParen(trimmed, 3);
  if (close === -1) return null;
  const rest = trimmed.slice(close + 1).trim();
  if (rest && rest[0] !== '/' && rest[0] !== ',') return null;
  const parts = splitTopLevel(trimmed.slice(4, close), ','), varName = parts[0].trim();
  if (!varName.startsWith('--') || isShadowVar(varName)) return null;
  if (rest && opts && opts.varGraph && transformer && (role === ROLE.BORDER || role === ROLE.BG || role === ROLE.BG_IMG)) {
    const aRaw = rest.slice(1).trim(), alpha = aRaw.endsWith('%') ? parseFloat(aRaw.slice(0, -1)) / 100 : (/^(?:\d+\.?\d*|\.\d+)$/.test(aRaw) ? parseFloat(aRaw) : NaN);
    if (alpha > 0.002 && alpha < (role === ROLE.BORDER ? 0.52 : 0.22)) {
      const rawDef = opts.varGraph.getSingleRootDef(varName);
      const parsed = rawDef && (fn === 'rgb' || fn === 'rgba' ? parseBareRgbTriplet(rawDef) : isHsl ? parseBareHslTriplet(rawDef) : fn === 'oklch' ? parseBareOklchTriplet(rawDef) : null);
      if (parsed) { const [r, g, b, outA] = transformer.transformRgba(parsed.rgb[0], parsed.rgb[1], parsed.rgb[2], alpha, role); return '\x00' + formatCssColor(r, g, b, outA); }
    }
  }
  if (onVarUse) onVarUse(varName, tripletRole);
  const shadow = shadowVarName(varName, tripletRole);
  let fallback = `var(${varName})`;
  if (parts.length >= 2) { const rawFb = parts.slice(1).join(',').trim(); fallback = `var(${varName}, ${(transformer ? transformCustomPropValue(rawFb, tripletRole, transformer, onVarUse) : null) || rawFb})`; }
  return `var(${shadow}, ${fallback})${rest ? (rest[0] === ',' ? rest : ' ' + rest) : ''}`;
}
function rewriteStaticChannelsDynamicAlpha(fn, body, role, transformer, shadowColorTransform = null) {
  const resolveBaseRgb = (baseStr) => shadowColorTransform ? shadowColorTransform(baseStr, transformer, true)
    : ((p) => p ? transformer.transformRgba(p[0], p[1], p[2], 1, role) : null)(parseColor(baseStr));
  const slashParts = splitTopLevel(body, '/');
  if (slashParts.length === 2) {
    const channels = slashParts[0].trim(), alphaExpr = slashParts[1].trim();
    if (!channels || !alphaExpr || channels.indexOf('var(') !== -1) return null;
    const rgb = resolveBaseRgb(`${fn}(${channels})`);
    return rgb ? `rgb(${Math.round(rgb[0])} ${Math.round(rgb[1])} ${Math.round(rgb[2])} / ${alphaExpr})` : null;
  }
  if (fn === 'rgb' || fn === 'rgba' || fn === 'hsl' || fn === 'hsla') {
    const commaParts = splitTopLevel(body, ',');
    if (commaParts.length === 4) {
      const ch = `${commaParts[0].trim()}, ${commaParts[1].trim()}, ${commaParts[2].trim()}`, alphaExpr = commaParts[3].trim();
      if (!alphaExpr || ch.indexOf('var(') !== -1) return null;
      const rgb = resolveBaseRgb(`${fn.startsWith('hsl') ? 'hsl' : 'rgb'}(${ch})`);
      return rgb ? `rgba(${Math.round(rgb[0])}, ${Math.round(rgb[1])}, ${Math.round(rgb[2])}, ${alphaExpr})` : null;
    }
  }
  return null;
}
export function rewriteScrollbarColor(raw, transformer, onVarUse, opts) {
  const toks = splitWhitespaceTopLevel(raw.trim());
  if (toks.length !== 2) return { value: raw, changed: false, isReset: false };
  const t1 = rewriteCssValue(toks[0], ROLE.BORDER, transformer, onVarUse, opts);
  const t2 = rewriteCssValue(toks[1], ROLE.BG, transformer, onVarUse, opts);
  if (!t1.changed && !t2.changed) return { value: raw, changed: false, isReset: false };
  return { value: `${t1.value} ${t2.value}`, changed: true, isReset: false };
}
const SHADOW_PROP_OPTS = { _hasSolidBorder: true };
let _lastShadowBaseOpts = null;
let _lastShadowPropOpts = null;
const LAYER_SHADOW_OPTS = { _shadowColorTransform: null };
let _layerOptsBase = null, _layerOptsCache = null;
const TS_BASE_OPTS = { _isTextShadow: true, _shadowColorTransform: transformTextShadowColor };
let _tsOptsBase = null, _tsOptsCache = null;
export function transformCustomPropValue(raw, role, transformer, onVarUse = null, opts = null) {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const isRgb = role === ROLE.RGB_BG || role === ROLE.RGB_TEXT || role === ROLE.RGB_BORDER || role === ROLE.RGB_SHADOW;
  const isHsl = !isRgb && (role === ROLE.HSL_BG || role === ROLE.HSL_TEXT || role === ROLE.HSL_BORDER || role === ROLE.HSL_SHADOW);
  const isOklch = !isRgb && !isHsl && (role === ROLE.OKLCH_BG || role === ROLE.OKLCH_TEXT || role === ROLE.OKLCH_BORDER || role === ROLE.OKLCH_SHADOW);
  if (isRgb || isHsl || isOklch) {
    const parsed = isRgb ? parseBareRgbTriplet(trimmed) : isHsl ? parseBareHslTriplet(trimmed) : parseBareOklchTriplet(trimmed);
    if (parsed) {
      const [r, g, b] = transformer.transformRgba(parsed.rgb[0], parsed.rgb[1], parsed.rgb[2], 1, role);
      if (isRgb) { const sep = parsed.comma ? ', ' : ' '; return `${Math.round(r)}${sep}${Math.round(g)}${sep}${Math.round(b)}`; }
      const out = formatTriplet(r, g, b, role);
      return isHsl && parsed.comma ? out.replace(/ /g, ', ') : out;
    }
    if (isHsl && SCALAR_PCT_RE.test(trimmed)) {
      const v = Math.round((parseFloat(trimmed) / 100) * 255);
      const [r, g, b] = transformer.transformRgba(v, v, v, 1, role);
      return `${(((Math.max(r, g, b) + Math.min(r, g, b)) / 510) * 100).toFixed(1).replace(/\.0$/, '')}%`;
    }
    if (isOklch && (SCALAR_PCT_RE.test(trimmed) || SCALAR_UNIT_RE.test(trimmed))) {
      const isPct = trimmed.endsWith('%');
      const L = isPct ? parseFloat(trimmed) / 100 : parseFloat(trimmed);
      const gray = parseColor(`oklch(${L} 0 0)`);
      if (gray) {
        const [r, g, b] = transformer.transformRgba(gray[0], gray[1], gray[2], 1, role);
        const outL = parseFloat(formatTriplet(r, g, b, role).split(' ')[0]);
        if (Number.isFinite(outL)) return isPct ? `${(outL * 100).toFixed(1)}%` : outL.toFixed(3);
      }
    }
    if (trimmed.toLowerCase().startsWith('var(')) { const rw = rewriteCssValue(trimmed, role, transformer, onVarUse, opts); return rw.changed ? rw.value : null; }
    return null;
  }
  if (role <= ROLE.BG_IMG && trimmed.charCodeAt(0) === 35 && trimmed.length <= 9) {
    const direct = transformer.transformCss(trimmed, role);
    if (direct !== null) return direct;
  }
  // Reusable `--shadow-*` custom properties: rewrite shadow colors without baking a 1px synthetic rim.
  let propOpts = opts;
  if (role === ROLE.SHADOW && !(opts && opts._hasSolidBorder)) {
    propOpts = !opts ? SHADOW_PROP_OPTS
      : opts === _lastShadowBaseOpts ? _lastShadowPropOpts
      : (_lastShadowBaseOpts = opts, _lastShadowPropOpts = { ...opts, _hasSolidBorder: true });
  }
  const res = rewriteCssValue(trimmed, role, transformer, onVarUse, propOpts);
  return res.changed ? res.value : null;
}
/**
 * Fast heuristic check whether a custom property declaration could possibly contain a color,
 * triplet, gradient, or var() reference (skips ~85% of spacing/font/z-index tokens immediately).
 */
export function mightBeColorVarValue(val) {
  const s = (val.charCodeAt(0) <= 32 || val.charCodeAt(val.length - 1) <= 32) ? val.trim() : val;
  const len = s.length;
  if (len < 2) return false;
  const c0 = s.charCodeAt(0);
  if (c0 === 35) return len >= 3; // #hex
  const hasParen = s.indexOf('(') !== -1;
  if (!hasParen && ((c0 >= 48 && c0 <= 57) || c0 === 45 || c0 === 43 || c0 === 46) && s.indexOf(' ') === -1 && s.indexOf(',') === -1) {
    if (SCALAR_PCT_RE.test(s) || SCALAR_UNIT_RE.test(s)) return true;
    if (NON_COLOR_UNIT_RE.test(s)) return false;
  }
  if (len < 3) return false;
  if (s.indexOf('#') !== -1) return true;
  if (hasParen) {
    const sl = s.toLowerCase();
    if (sl.includes('var(') || sl.includes('rgb') || COLOR_FN_HINT_RE.test(sl)) return true;
  }
  if (((c0 >= 48 && c0 <= 57) || c0 === 46) && !hasParen && !NON_TRIPLET_UNIT_RE.test(s) &&
      (s.indexOf(' ') !== -1 || s.indexOf(',') !== -1) &&
      (parseBareRgbTriplet(s) || parseBareHslTriplet(s) || parseBareOklchTriplet(s))) return true;
  const hasSpace = s.indexOf(' ') !== -1;
  if (!hasSpace && !hasParen) {
    if (len <= 24) {
      const sl = s.toLowerCase();
      if (sl === 'transparent' || sl === 'currentcolor' || sl === 'none' || sl === 'inherit' || sl === 'initial' || sl === 'unset' || getNamedColors().has(sl)) return true;
    }
    return false;
  }
  // Scan ASCII-letter tokens for named colors without splitting whole string into an array
  const sl = s.toLowerCase();
  const named = getNamedColors();
  let start = -1;
  for (let i = 0; i <= len; i++) {
    const cc = i < len ? sl.charCodeAt(i) : 32;
    if (cc >= 97 && cc <= 122) {
      if (start === -1) start = i;
    } else if (start !== -1) {
      const wLen = i - start;
      // Ensure word wasn't part of a dashed/numeric token (e.g. `px`, `sans-serif`)
      if (wLen >= 3 && wLen <= 20 && cc !== 45 && (start === 0 || (sl.charCodeAt(start - 1) <= 44 || sl.charCodeAt(start - 1) === 47))) {
        if (named.has(sl.slice(start, i))) return true;
      }
      start = -1;
    }
  }
  return false;
}
