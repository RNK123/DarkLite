// Pure DOM, filter, gradient, selector, and Markdown formatting helpers for visual-audit.js.
import { parseColor, clamp } from './color-parse.js';

/**
 * Parse a CSS `filter` string into an ordered list of simple tonal ops.
 */
export function parseCssFilterOps(filterStr) {
  if (!filterStr || filterStr === 'none') return [];
  const ops = [];
  const re = /(invert|brightness|contrast|grayscale|opacity|hue-rotate)\(([^)]+)\)/gi;
  let m;
  while ((m = re.exec(filterStr)) !== null) {
    const fn = m[1].toLowerCase();
    const raw = m[2].trim();
    if (fn === 'hue-rotate') {
      const deg = parseFloat(raw);
      if (Number.isFinite(deg)) ops.push({ fn, val: deg });
      continue;
    }
    let val = parseFloat(raw);
    if (!Number.isFinite(val)) continue;
    if (raw.endsWith('%')) val /= 100;
    ops.push({ fn, val });
  }
  return ops;
}

/**
 * Apply parsed CSS filter ops to an sRGB color (0..255) to estimate rendered color.
 */
export function applyFilterOpsToRgb(rgb, ops) {
  if (!ops || ops.length === 0) return rgb;
  let r = rgb[0];
  let g = rgb[1];
  let b = rgb[2];
  let a = rgb[3] === undefined ? 1 : rgb[3];
  for (let i = 0; i < ops.length; i++) {
    const { fn, val } = ops[i];
    if (fn === 'invert') {
      const p = clamp(val, 0, 1);
      r = r * (1 - p) + (255 - r) * p;
      g = g * (1 - p) + (255 - g) * p;
      b = b * (1 - p) + (255 - b) * p;
    } else if (fn === 'brightness') {
      const k = Math.max(0, val);
      r = clamp(r * k, 0, 255);
      g = clamp(g * k, 0, 255);
      b = clamp(b * k, 0, 255);
    } else if (fn === 'contrast') {
      const k = Math.max(0, val);
      r = clamp((r - 127.5) * k + 127.5, 0, 255);
      g = clamp((g - 127.5) * k + 127.5, 0, 255);
      b = clamp((b - 127.5) * k + 127.5, 0, 255);
    } else if (fn === 'grayscale') {
      const p = clamp(val, 0, 1);
      const y = 0.2126 * r + 0.7152 * g + 0.0722 * b;
      r = r * (1 - p) + y * p;
      g = g * (1 - p) + y * p;
      b = b * (1 - p) + y * p;
    } else if (fn === 'opacity') {
      a *= clamp(val, 0, 1);
    }
  }
  return [r, g, b, a];
}

/**
 * Estimate average color of a CSS linear/radial/conic gradient from its color stops.
 */
export function estimateGradientColor(bgImage) {
  if (!bgImage || !/gradient\(/i.test(bgImage)) return null;
  const matches = bgImage.match(/rgba?\([^)]+\)|hsla?\([^)]+\)|oklch\([^)]+\)|#[0-9a-f]{3,8}\b/gi);
  if (!matches || matches.length === 0) return null;
  let r = 0, g = 0, b = 0, a = 0, count = 0;
  for (let i = 0; i < matches.length; i++) {
    const c = parseColor(matches[i]);
    if (!c) continue;
    r += c[0];
    g += c[1];
    b += c[2];
    a += c[3];
    count++;
  }
  if (count === 0) return null;
  return [r / count, g / count, b / count, a / count];
}

export function getParentAcrossShadow(el) {
  if (!el) return null;
  if (el.parentElement) return el.parentElement;
  const root = el.getRootNode && el.getRootNode();
  if (root && root.host && root.host !== el) return root.host;
  return null;
}

export function buildReadableSelector(el) {
  if (!el || el.nodeType !== 1) return '';
  const parts = [];
  let cur = el;
  for (let depth = 0; depth < 4 && cur && cur.nodeType === 1; depth++) {
    const tag = (cur.tagName || '').toLowerCase();
    if (!tag) break;
    if (cur.id && cur.id.length <= 48 && !/^\d/.test(cur.id)) {
      parts.unshift(`${tag}#${cur.id}`);
      break;
    }
    const cls = typeof cur.className === 'string'
      ? cur.className.trim().split(/\s+/).filter((c) => c.length >= 2 && c.length <= 32).slice(0, 2)
      : [];
    parts.unshift(cls.length ? `${tag}.${cls.join('.')}` : tag);
    if (tag === 'body' || tag === 'html') break;
    cur = getParentAcrossShadow(cur);
  }
  return parts.join(' > ');
}

export function collectDlAttrs(el) {
  const out = {};
  if (!el || !el.attributes) return out;
  for (let i = 0; i < el.attributes.length; i++) {
    const attr = el.attributes[i];
    if (attr.name.startsWith('data-dl-')) out[attr.name] = attr.value;
  }
  return out;
}

export function hasDirectText(el) {
  for (let n = el.firstChild; n; n = n.nextSibling) {
    if (n.nodeType === 3 && n.nodeValue && n.nodeValue.trim().length > 0) return true;
  }
  return false;
}

export function getDirectTextSample(el, maxLen = 64) {
  let s = '';
  for (let n = el.firstChild; n; n = n.nextSibling) {
    if (n.nodeType === 3 && n.nodeValue) {
      const t = n.nodeValue.replace(/\s+/g, ' ').trim();
      if (t) s += (s ? ' ' : '') + t;
      if (s.length >= maxLen) break;
    }
  }
  return s.slice(0, maxLen);
}

export function getRect(el) {
  if (!el || typeof el.getBoundingClientRect !== 'function') return null;
  try { return el.getBoundingClientRect() || null; } catch { return null; }
}

export function isVisuallyHidden(cs, rect) {
  if (!cs || !rect) return true;
  if (cs.display === 'none' || cs.visibility === 'hidden' || cs.visibility === 'collapse') return true;
  if (parseFloat(cs.opacity) < 0.05) return true;
  if (rect.width < 1 || rect.height < 1) return true;
  if (rect.width <= 2 && rect.height <= 2 && cs.overflow === 'hidden') return true;
  if (cs.clip === 'rect(0px, 0px, 0px, 0px)' || cs.clipPath === 'inset(50%)') return true;
  const ti = parseFloat(cs.textIndent);
  if (Number.isFinite(ti) && ti <= -500) return true;
  return false;
}

export function rectIntersects(a, b, minOverlap = 0.35) {
  const x1 = Math.max(a.left, b.left);
  const y1 = Math.max(a.top, b.top);
  const x2 = Math.min(a.right, b.right);
  const y2 = Math.min(a.bottom, b.bottom);
  if (x2 <= x1 || y2 <= y1) return false;
  const inter = (x2 - x1) * (y2 - y1);
  const areaA = Math.max(1, a.width * a.height);
  return inter / areaA >= minOverlap;
}

export function hasStrongTextShadow(cs) {
  const ts = cs.textShadow;
  if (!ts || ts === 'none') return false;
  return /rgba?\(|#[0-9a-f]/i.test(ts);
}

/**
 * Format an audit result as concise Markdown suitable for bug reports or pasting into chat.
 */
export function formatAuditReport(result) {
  const lines = [
    `## DarkLite Visual Audit — ${result.host || result.url}`,
    `- **Score**: ${result.score}/100 | **Page BG**: \`${result.pageBg}\` (lum ${result.pageBgLum})`,
    `- **Issues**: ${result.counts.total} (${result.counts.high} high, ${result.counts.medium} medium) — text: ${result.counts['low-contrast-text']}, bright: ${result.counts['bright-surface']}, icons: ${result.counts['invisible-icon']}, media: ${result.counts['inverted-media']}, frames: ${result.counts['extra-frame'] || 0}`,
  ];
  const patterns = Object.entries(result.byPattern).sort((a, b) => b[1] - a[1]);
  if (patterns.length) {
    lines.push(`- **Patterns**: ${patterns.map(([k, v]) => `\`${k}\` (${v})`).join(', ')}`);
  }
  if (result.issues.length) {
    lines.push('', '### Top Findings');
    const sorted = [...result.issues].sort((a, b) => (a.severity === b.severity ? 0 : a.severity === 'high' ? -1 : 1));
    for (const it of sorted.slice(0, 15)) {
      const d = it.details || {};
      const extra = it.type === 'low-contrast-text'
        ? `fg=${d.fg} bg=${d.bg} cr=${d.contrast}:1 "${d.text || ''}"`
        : it.type === 'bright-surface'
          ? `bg=${d.bg} lum=${d.bgLum} ${it.rect.w}x${it.rect.h}`
          : it.type === 'invisible-icon'
            ? `fg=${d.fg || '?'} bg=${d.bg} cr=${d.contrast ?? '?'}`
            : it.type === 'extra-frame'
              ? `border=${d.border || '-'} rimA=${d.rimAlpha ?? '-'}`
              : `netInvert=${d.netInvert} src=${d.src || ''}`;
      lines.push(`- **[${it.severity.toUpperCase()}] \`${it.pattern}\`** \`${it.selector}\` — ${extra}`);
    }
  }
  return lines.join('\n');
}
