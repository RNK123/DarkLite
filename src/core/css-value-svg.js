// Inline data:image/svg+xml URI rewriter for small monochrome dark icons/arrows/checkmarks.
import { ROLE } from './constants.js';
import { parseColor } from './color-parse.js';
import { relativeLuminance } from './color-math.js';

export function rewriteSvgDataUri(urlInner, transformer, smartIcons) {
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
