// Shared cache + box-shadow, text-shadow, and scrollbar-color rewriters extracted from css-value.js.
import { ROLE, KEYWORD_PASSTHROUGH } from './constants.js';
import { parseColor, splitTopLevel, splitWhitespaceTopLevel } from './color-parse.js';
import { formatCssColor, relativeLuminance } from './color-math.js';

const SHADOW_LEN_RE = /^([+-]?(?:\d+\.?\d*|\.\d+))(px|rem|em|pt|cm|mm|in|vw|vh|%)?$/i;

export function getValCacheBucket(transformer, key) {
  let b = transformer.valCache.get(key);
  if (!b) { b = new Map(); transformer.valCache.set(key, b); }
  return b;
}

export function memoStore(cache, key, val) {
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
    if (state && isElevatedDropGeo && lum < 0.55 && spreadCh <= 68 && (channelsOnly || a >= 0.08)) {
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

const LAYER_SHADOW_OPTS = { _shadowColorTransform: null };
let _layerOptsBase = null, _layerOptsCache = null;

export function rewriteBoxShadowInternal(trimmed, transformer, onVarUse, opts, thinBarShadow, rewriteFn) {
  const layers = splitTopLevel(trimmed, ',');
  let changed = false;
  let hasReset = false;
  const state = { hasElevatedDrop: false, hasRing: false };
  const out = new Array(layers.length);
  const layerOpts = opts ? (opts === _layerOptsBase ? _layerOptsCache : (_layerOptsBase = opts, _layerOptsCache = { ...opts, _shadowColorTransform: null })) : LAYER_SHADOW_OPTS;
  const prevTransform = layerOpts._shadowColorTransform;
  for (let i = 0; i < layers.length; i++) {
    const layer = layers[i];
    layerOpts._shadowColorTransform = makeBoxShadowColorTransform(layer, thinBarShadow, state);
    const r = rewriteFn(layer, ROLE.SHADOW, transformer, onVarUse, layerOpts);
    if (r.changed) changed = true;
    if (r.isReset) hasReset = true;
    out[i] = r.value;
  }
  layerOpts._shadowColorTransform = prevTransform;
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

const TS_BASE_OPTS = { _isTextShadow: true, _shadowColorTransform: transformTextShadowColor };
let _tsOptsBase = null, _tsOptsCache = null;

export function rewriteTextShadowInternal(raw, transformer, onVarUse, opts, rewriteFn) {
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
  const res = rewriteFn(trimmed, ROLE.SHADOW, transformer, onVarUse, tsOpts);
  if (tsBucket) memoStore(tsBucket, trimmed, res);
  return res;
}

export function rewriteScrollbarColorInternal(raw, transformer, onVarUse, opts, rewriteFn) {
  const toks = splitWhitespaceTopLevel(raw.trim());
  if (toks.length !== 2) return { value: raw, changed: false, isReset: false };
  const t1 = rewriteFn(toks[0], ROLE.BORDER, transformer, onVarUse, opts);
  const t2 = rewriteFn(toks[1], ROLE.BG, transformer, onVarUse, opts);
  if (!t1.changed && !t2.changed) return { value: raw, changed: false, isReset: false };
  return { value: `${t1.value} ${t2.value}`, changed: true, isReset: false };
}
