// Custom-property / var() / dynamic-alpha / color-mix helpers extracted from css-value.js.
import { ROLE, shadowVarName, isShadowVar } from './constants.js';
import {
  getNamedColors, parseColor, findMatchingParen, splitTopLevel, splitWhitespaceTopLevel,
  parseBareRgbTriplet, parseBareHslTriplet, parseBareOklchTriplet, parseLowAlphaTransparentMix,
} from './color-parse.js';
import { formatCssColor, formatTriplet } from './color-math.js';

const COLOR_FN_HINT_RE = /(?:hsl|okl|(?:lab|lch|hwb|color|color-mix|light-dark|gradient)\(|data:image\/svg)/;
const FROM_REL_RE = /^\s*from\s+/i;
const NON_COLOR_UNIT_RE = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:px|rem|em|vh|vw|dvh|svh|lvh|ch|ex|vmin|vmax|ms|s|fr|%|deg|rad|turn|pt|cm|mm|in)?$/i;
const NON_TRIPLET_UNIT_RE = /(?:px|rem|em|vh|vw|ch|ex|vmin|vmax|ms|fr)\b/i;
const SCALAR_PCT_RE = /^(?:100(?:\.0+)?|\d{1,2}(?:\.\d+)?|\.\d+)%$/;
const SCALAR_UNIT_RE = /^(?:0?\.\d+|1(?:\.0+)?)$/;

export function rewriteLowAlphaTransparentMix(parts, tokenRole, transformer, onVarUse, opts, rewriteFn) {
  if (tokenRole !== ROLE.BG && tokenRole !== ROLE.BORDER && tokenRole !== ROLE.TEXT) return null;
  const mode = tokenRole === ROLE.TEXT ? 'text' : (tokenRole === ROLE.BG);
  const info = parseLowAlphaTransparentMix(parts, mode);
  if (!info) return null;
  const rw = rewriteFn(info.colorArg, ROLE.TEXT, transformer, onVarUse, opts);
  if (!rw.changed && !info.lifted) return null;
  const [cOut, tOut] = info.applyPct(rw.value);
  return info.colorIdx === 1 ? `color-mix(${parts[0]}, ${cOut}, ${tOut})` : `color-mix(${parts[0]}, ${tOut}, ${cOut})`;
}

export function rewriteVarCall(body, role, transformer, onVarUse, opts, rewriteFn) {
  const commaIdx = body.indexOf(',');
  if (commaIdx === -1) {
    const varName = body.trim();
    if (varName.charCodeAt(0) !== 45 || varName.charCodeAt(1) !== 45 || isShadowVar(varName)) return null;
    if (onVarUse) onVarUse(varName, role);
    return `var(${shadowVarName(varName, role)}, var(${varName}))`;
  }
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
    const fallbackRes = rewriteFn(fallbackRaw, role, transformer, onVarUse, opts);
    return `var(${shadow}, var(${varName}, ${fallbackRes.changed ? fallbackRes.value : fallbackRaw}))`;
  }
  return `var(${shadow}, var(${varName}))`;
}

function wrapSingleChannelVar(tok, tripletRole, transformer, onVarUse, rewriteFn) {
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
    fb = `var(${varName}, ${(transformer ? transformCustomPropValueInternal(rawFb, tripletRole, transformer, onVarUse, null, rewriteFn) : null) || rawFb})`;
  }
  return `var(${shadowVarName(varName, tripletRole)}, ${fb})`;
}

function rewriteLightnessChannel(tok, role, tripletRole, isHsl, transformer, onVarUse, rewriteFn) {
  const rwVar = wrapSingleChannelVar(tok, tripletRole, transformer, onVarUse, rewriteFn);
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

export function rewriteTripletVarInsideFn(fn, body, role, tripletRole, transformer, onVarUse, opts, rewriteFn) {
  const trimmed = body.trim(), isHsl = fn === 'hsl' || fn === 'hsla';
  if (FROM_REL_RE.test(trimmed)) return null;
  if (isHsl) {
    const cParts = splitTopLevel(trimmed, ',');
    if (cParts.length >= 3) {
      const rwL = rewriteLightnessChannel(cParts[2], role, tripletRole, true, transformer, onVarUse, rewriteFn);
      return rwL ? (cParts[2] = rwL, cParts.map((p) => p.trim()).join(', ')) : null;
    }
  }
  if (isHsl || fn === 'oklch' || fn === 'oklab') {
    const sParts = splitTopLevel(trimmed, '/'), wParts = splitWhitespaceTopLevel(sParts[0].trim());
    if (wParts.length === 3) {
      const idx = isHsl ? 2 : 0, rwL = rewriteLightnessChannel(wParts[idx], role, tripletRole, isHsl, transformer, onVarUse, rewriteFn);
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
  if (parts.length >= 2) { const rawFb = parts.slice(1).join(',').trim(); fallback = `var(${varName}, ${(transformer ? transformCustomPropValueInternal(rawFb, tripletRole, transformer, onVarUse, null, rewriteFn) : null) || rawFb})`; }
  return `var(${shadow}, ${fallback})${rest ? (rest[0] === ',' ? rest : ' ' + rest) : ''}`;
}

export function rewriteStaticChannelsDynamicAlpha(fn, body, role, transformer, shadowColorTransform = null) {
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

const SHADOW_PROP_OPTS = { _hasSolidBorder: true };
let _lastShadowBaseOpts = null;
let _lastShadowPropOpts = null;

export function transformCustomPropValueInternal(raw, role, transformer, onVarUse, opts, rewriteFn) {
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
    if (trimmed.toLowerCase().startsWith('var(')) { const rw = rewriteFn(trimmed, role, transformer, onVarUse, opts); return rw.changed ? rw.value : null; }
    return null;
  }
  if (role <= ROLE.BG_IMG && trimmed.charCodeAt(0) === 35 && trimmed.length <= 9) {
    const direct = transformer.transformCss(trimmed, role);
    if (direct !== null) return direct;
  }
  let propOpts = opts;
  if (role === ROLE.SHADOW && !(opts && opts._hasSolidBorder)) {
    propOpts = !opts ? SHADOW_PROP_OPTS
      : opts === _lastShadowBaseOpts ? _lastShadowPropOpts
      : (_lastShadowBaseOpts = opts, _lastShadowPropOpts = { ...opts, _hasSolidBorder: true });
  }
  const res = rewriteFn(trimmed, role, transformer, onVarUse, propOpts);
  return res.changed ? res.value : null;
}

/**
 * Fast heuristic check whether a custom property declaration could possibly contain a color,
 * triplet, gradient, or var() reference (skips ~85% of spacing/font/z-index tokens immediately).
 */
export function mightBeColorVarValue(val) {
  if (!val) return false;
  const vLen = val.length;
  const s = (val.charCodeAt(0) <= 32 || val.charCodeAt(vLen - 1) <= 32) ? val.trim() : val;
  const len = s.length;
  if (len < 2) return false;
  const c0 = s.charCodeAt(0);
  if (c0 === 35) return len >= 3; // #hex
  // Fast charCode rejection for single numeric/length tokens without '(' or space/comma
  const hasParen = s.indexOf('(') !== -1;
  const hasSpace = s.indexOf(' ') !== -1;
  const hasComma = s.indexOf(',') !== -1;
  if (!hasParen && !hasSpace && !hasComma && ((c0 >= 48 && c0 <= 57) || c0 === 45 || c0 === 43 || c0 === 46)) {
    const last = s.charCodeAt(len - 1);
    if (last === 37) return SCALAR_PCT_RE.test(s);
    if (last >= 48 && last <= 57) return SCALAR_UNIT_RE.test(s);
    if (NON_COLOR_UNIT_RE.test(s)) return false;
  }
  if (len < 3) return false;
  if (s.indexOf('#') !== -1) return true;
  if (hasParen) {
    const sl = s.toLowerCase();
    if (sl.includes('var(') || sl.includes('rgb') || COLOR_FN_HINT_RE.test(sl)) return true;
  }
  if (((c0 >= 48 && c0 <= 57) || c0 === 46) && !hasParen && !NON_TRIPLET_UNIT_RE.test(s) &&
      (hasSpace || hasComma) &&
      (parseBareRgbTriplet(s) || parseBareHslTriplet(s) || parseBareOklchTriplet(s))) return true;
  if (!hasSpace && !hasParen) {
    if (len <= 24) {
      const sl = s.toLowerCase();
      if (sl === 'transparent' || sl === 'currentcolor' || sl === 'none' || sl === 'inherit' || sl === 'initial' || sl === 'unset' || getNamedColors().has(sl)) return true;
    }
    return false;
  }
  // Scan ASCII-letter tokens for named colors without lowercasing unless an uppercase char exists
  let sl = s;
  for (let i = 0; i < len; i++) {
    const cc = s.charCodeAt(i);
    if (cc >= 65 && cc <= 90) { sl = s.toLowerCase(); break; }
  }
  const named = getNamedColors();
  let start = -1;
  for (let i = 0; i <= len; i++) {
    const cc = i < len ? sl.charCodeAt(i) : 32;
    if (cc >= 97 && cc <= 122) {
      if (start === -1) start = i;
    } else if (start !== -1) {
      const wLen = i - start;
      if (wLen >= 3 && wLen <= 20 && cc !== 45 && (start === 0 || (sl.charCodeAt(start - 1) <= 44 || sl.charCodeAt(start - 1) === 47))) {
        if (named.has(sl.slice(start, i))) return true;
      }
      start = -1;
    }
  }
  return false;
}
