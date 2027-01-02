// Unified SVG monochrome text and embedded raster analysis helpers for inline-logos.js.

import { parseColor } from './color-parse.js';
import { relativeLuminance } from './color-math.js';

function parseSvgAttrNum(tag, attr) {
  const m = new RegExp(`(?:^|\\s)${attr}\\s*=\\s*(?:"([\\d.]+)(?:px)?"|'([\\d.]+)(?:px)?'|([\\d.]+)(?:px)?(?=[\\s/>]))`, 'i').exec(tag);
  if (!m) return NaN;
  const n = parseFloat(m[1] || m[2] || m[3]);
  return Number.isFinite(n) && n > 0 ? n : NaN;
}

// Returns true if embedded `<image>` elements occupy >18% of the SVG canvas (or cannot be safely measured),
// so full-bleed raster wrappers are never inverted while badges with a small embedded mark (e.g. Alma 3.4%) are.
export function hasLargeEmbeddedImage(slice) {
  const svgOpen = /<svg\b[^>]*>/i.exec(slice);
  if (!svgOpen) return true;
  let vbW = NaN, vbH = NaN;
  const vb = /\bviewBox\s*=\s*["']\s*[-\d.]+[\s,]+[-\d.]+[\s,]+([\d.]+)[\s,]+([\d.]+)/i.exec(svgOpen[0]);
  if (vb) {
    vbW = parseFloat(vb[1]);
    vbH = parseFloat(vb[2]);
  } else {
    vbW = parseSvgAttrNum(svgOpen[0], 'width');
    vbH = parseSvgAttrNum(svgOpen[0], 'height');
  }
  const vbArea = vbW * vbH;
  if (!Number.isFinite(vbArea) || vbArea <= 0) return true;

  const imgIds = new Set();
  for (const m of slice.matchAll(/<image\b[^>]*\bid\s*=\s*["']([^"']+)["'][^>]*>/gi)) imgIds.add(m[1]);
  const imgPatIds = new Set();
  for (const m of slice.matchAll(/<pattern\b([^>]*)>([\s\S]*?)<\/pattern>/gi)) {
    const idm = /\bid\s*=\s*["']([^"']+)["']/i.exec(m[1]);
    if (!idm) continue;
    if (/<image\b/i.test(m[2])) {
      imgPatIds.add(idm[1]);
    } else if (imgIds.size > 0) {
      for (const um of m[2].matchAll(/\b(?:xlink:)?href\s*=\s*["']#([^"']+)["']/gi)) {
        if (imgIds.has(um[1])) { imgPatIds.add(idm[1]); break; }
      }
    }
  }

  const visible = slice.replace(/<defs\b[\s\S]*?<\/defs>/gi, '');
  let imgArea = 0;
  for (const m of visible.matchAll(/<image\b[^>]*>/gi)) {
    const w = parseSvgAttrNum(m[0], 'width'), h = parseSvgAttrNum(m[0], 'height');
    if (!Number.isFinite(w) || !Number.isFinite(h)) return true;
    imgArea += w * h;
  }
  if (imgIds.size > 0) {
    for (const m of visible.matchAll(/<use\b[^>]*>/gi)) {
      const hm = /\b(?:xlink:)?href\s*=\s*["']#([^"']+)["']/i.exec(m[0]);
      if (!hm || !imgIds.has(hm[1])) continue;
      const w = parseSvgAttrNum(m[0], 'width'), h = parseSvgAttrNum(m[0], 'height');
      if (!Number.isFinite(w) || !Number.isFinite(h)) return true;
      imgArea += w * h;
    }
  }
  if (imgPatIds.size > 0) {
    for (const m of visible.matchAll(/<([a-z][\w:-]*)\b[^>]*\bfill\s*[:=]\s*["']?\s*url\(\s*#([^)"'\s]+)\s*\)[^>]*>/gi)) {
      if (!imgPatIds.has(m[2])) continue;
      if (m[1].toLowerCase() !== 'rect') return true;
      const w = parseSvgAttrNum(m[0], 'width'), h = parseSvgAttrNum(m[0], 'height');
      if (!Number.isFinite(w) || !Number.isFinite(h)) return true;
      imgArea += w * h;
    }
  }
  return imgArea <= 0 || (imgArea / vbArea) > 0.18;
}

function sliceSvgSymbol(svgText, symbolId) {
  if (!symbolId) return svgText;
  const escaped = symbolId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const idRe = new RegExp(`<([a-z][\\w:-]*)\\b[^>]*\\bid\\s*=\\s*["']${escaped}["'][^>]*>`, 'i');
  const m = idRe.exec(svgText);
  if (!m) return null;
  const tag = m[1];
  const start = m.index;
  if (m[0].endsWith('/>')) return m[0];
  const closeTag = `</${tag}>`;
  const closeIdx = svgText.toLowerCase().indexOf(closeTag.toLowerCase(), start + m[0].length);
  return closeIdx !== -1 ? svgText.slice(start, closeIdx + closeTag.length) : svgText.slice(start, start + 4096);
}

/**
 * Single-pass SVG monochrome analyzer returning `{ isDark, isLight, hasLargeRaster }`.
 * Replaces duplicate regex stripping and color parsing loops across dark & light checks.
 */
export function analyzeMonochromeSvgText(svgText, symbolId = '') {
  const empty = { isDark: false, isLight: false, hasLargeRaster: false };
  if (!svgText || typeof svgText !== 'string') return empty;
  const slice = sliceSvgSymbol(svgText, symbolId);
  if (!slice || !/<(?:svg|symbol|path|rect|circle|ellipse|line|polyline|polygon|g)\b/i.test(slice)) return empty;
  const hasEmbeddedImg = /<image\b/i.test(slice);
  if (hasEmbeddedImg && hasLargeEmbeddedImage(slice)) {
    return { isDark: false, isLight: false, hasLargeRaster: true };
  }

  // Strip <clipPath>, <mask>, and zero-opacity gradient stops so white Figma clipPath rects
  // or transparent gradient fade-out stops never fool monochrome/wordmark detection.
  const clean = slice
    .replace(/<clipPath\b[\s\S]*?<\/clipPath>/gi, '')
    .replace(/<mask\b[\s\S]*?<\/mask>/gi, '')
    .replace(/<stop\b[^>]*\bstop-opacity\s*[:=]\s*["']?0(?:\.0+)?(?=["'\s;/>]|$)\b[^>]*\/?>/gi, '');

  const isSpriteSheet = !symbolId && slice.length > 16384;
  let totalDark = 0;
  let dark = 0;
  let lightDark = 0;
  let vivid = 0;
  let totalLight = 0;
  let lightOnly = 0;
  let lightDisqualified = false;
  let darkDisqualified = false;

  const matches = clean.matchAll(/\b(?:fill|stroke|stop-color)\s*[:=]\s*["']?([^"';>)\n]+)/gi);
  for (const m of matches) {
    const v = m[1].trim().toLowerCase();
    if (!v || v === 'none' || v === 'transparent' || v === 'inherit' || v.startsWith('url(')) continue;
    if (v === 'currentcolor') {
      if (!symbolId) { totalDark++; dark++; }
      continue;
    }
    const p = parseColor(v);
    if (!p || p[3] <= 0.05) continue;
    const lum = relativeLuminance(p[0], p[1], p[2]);
    const spread = Math.max(p[0], p[1], p[2]) - Math.min(p[0], p[1], p[2]);

    // Light monochrome tracking
    if (spread > 44 && lum < 0.92) lightDisqualified = true;
    totalLight++;
    if (lum >= 0.55 && spread <= 48) lightOnly++;

    // Dark monochrome tracking
    if (lum > 0.35 && spread <= 44) {
      if (!isSpriteSheet) darkDisqualified = true;
      lightDark++;
      continue;
    }
    if ((lum < 0.22 && spread < 45) || (lum < 0.065 && spread < 140)) {
      totalDark++;
      dark++;
      continue;
    }
    if (spread > 92 || (spread > 44 && lum > 0.08) || lum > 0.35) {
      vivid++;
      continue;
    }
    totalDark++;
    if ((lum < 0.22 && spread < 45) || (lum < 0.065 && spread < 110)) dark++;
  }

  const isLight = !lightDisqualified && totalLight > 0 && lightOnly === totalLight;

  let isDark = false;
  if (!darkDisqualified && !(lightDark > 0 && !(isSpriteSheet && dark >= 20 && lightDark / (dark + lightDark) <= 0.05))) {
    if (totalDark === 0 && vivid === 0) {
      isDark = !hasEmbeddedImg && /<(?:path|circle|rect|polygon|polyline|line|ellipse|text)\b/i.test(clean);
    } else if (vivid === 0) {
      isDark = dark > 0 && dark === totalDark && (!hasEmbeddedImg || dark >= 3);
    } else {
      const hasStyleBlock = /<style\b/i.test(clean);
      if ((dark >= 3 || (hasStyleBlock && dark >= 1)) && dark / totalDark >= 0.75 && vivid / (dark + vivid) <= 0.52) {
        const vb = /\bviewBox\s*=\s*["']\s*[-\d.]+\s+[-\d.]+\s+([\d.]+)\s+([\d.]+)/i.exec(clean);
        if (vb) {
          const vbW = parseFloat(vb[1]);
          const vbH = parseFloat(vb[2]);
          if (vbH > 0 && vbW >= vbH * 2.0) isDark = true;
        }
      }
    }
  }

  return { isDark, isLight, hasLargeRaster: false };
}

export function decodeSvgDataUri(src, allowRawSvgFallback = false) {
  const comma = src.indexOf(',');
  if (comma === -1) return null;
  const meta = src.slice(0, comma);
  const payload = src.slice(comma + 1);
  if (/;base64\b/i.test(meta)) {
    try { return atob(payload); } catch { return null; }
  }
  try {
    return decodeURIComponent(payload);
  } catch {
    if (allowRawSvgFallback && /<svg\b/i.test(payload)) return payload;
    return null;
  }
}
