// Shared DOM visual & contrast auditor for DarkLite.
// Reusable by both the automated multi-site CDP crawler and the live extension audit overlay.
import { parseColor, clamp, rgb255ToHsl, relativeLuminance, contrastRatio, formatCssColor, compositeOver } from './color-parse.js';
import { runExtraVisualChecks, auditSameOriginIframes, checkDarkSvgImg, checkExtraPseudos, checkExtraFrames, isThinGradientBar, isTextClipGradient } from './visual-audit-extra.js';

const SKIP_TEXT_TAGS = new Set([
  'SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'SVG', 'PATH', 'DEFS',
  'TITLE', 'META', 'LINK', 'HEAD', 'BR', 'HR', 'IMG', 'VIDEO', 'AUDIO', 'CANVAS',
]);

const SURFACE_TAGS = new Set([
  'DIV', 'SECTION', 'MAIN', 'ARTICLE', 'ASIDE', 'HEADER', 'FOOTER', 'NAV',
  'FORM', 'TABLE', 'THEAD', 'TBODY', 'TR', 'TD', 'TH', 'UL', 'OL', 'LI',
  'DL', 'DD', 'PRE', 'CODE', 'BLOCKQUOTE', 'FIGURE', 'FIELDSET', 'DETAILS',
  'DIALOG', 'INPUT', 'TEXTAREA', 'SELECT', 'BUTTON', 'A', 'SPAN', 'LABEL',
  'IFRAME', 'P', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6',
]);

const SVG_SHAPE_SELECTOR = 'path,circle,rect,polygon,line,polyline,ellipse';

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

function getParentAcrossShadow(el) {
  if (!el) return null;
  if (el.parentElement) return el.parentElement;
  const root = el.getRootNode && el.getRootNode();
  if (root && root.host && root.host !== el) return root.host;
  return null;
}

function buildReadableSelector(el) {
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

function collectDlAttrs(el) {
  const out = {};
  if (!el || !el.attributes) return out;
  for (let i = 0; i < el.attributes.length; i++) {
    const attr = el.attributes[i];
    if (attr.name.startsWith('data-dl-')) out[attr.name] = attr.value;
  }
  return out;
}

function hasDirectText(el) {
  for (let n = el.firstChild; n; n = n.nextSibling) {
    if (n.nodeType === 3 && n.nodeValue && n.nodeValue.trim().length > 0) return true;
  }
  return false;
}

function getDirectTextSample(el, maxLen = 64) {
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

function getRect(el) {
  if (!el || typeof el.getBoundingClientRect !== 'function') return null;
  try { return el.getBoundingClientRect() || null; } catch { return null; }
}

function isVisuallyHidden(cs, rect) {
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

function rectIntersects(a, b, minOverlap = 0.35) {
  const x1 = Math.max(a.left, b.left);
  const y1 = Math.max(a.top, b.top);
  const x2 = Math.min(a.right, b.right);
  const y2 = Math.min(a.bottom, b.bottom);
  if (x2 <= x1 || y2 <= y1) return false;
  const inter = (x2 - x1) * (y2 - y1);
  const areaA = Math.max(1, a.width * a.height);
  return inter / areaA >= minOverlap;
}

function hasStrongTextShadow(cs) {
  const ts = cs.textShadow;
  if (!ts || ts === 'none') return false;
  return /rgba?\(|#[0-9a-f]/i.test(ts);
}

/**
 * Run a comprehensive DOM + style visual audit on a document.
 * Works inside any browser window (Chromium, Firefox, JSDOM/mock).
 */
export function runVisualAudit(doc = document, options = {}) {
  const win = doc.defaultView || globalThis;
  const vw = win.innerWidth || 1280;
  const vh = win.innerHeight || 820;
  const maxY = options.viewportOnly ? vh : Math.max(vh * (options.maxViewports || 3), 2400);
  const maxElements = options.maxElements || 4500;
  const maxIssuesPerType = options.maxIssuesPerType || 40;
  const maxMs = options.maxMs === undefined ? 2500 : options.maxMs;
  const now = () => (typeof performance !== 'undefined' && performance.now ? performance.now() : Date.now());
  const auditStart = now();
  const deadline = maxMs > 0 ? auditStart + maxMs : Infinity;
  let timedOut = false;

  const csCache = new WeakMap();
  const getCS = (el) => {
    let cs = csCache.get(el);
    if (!cs) {
      try { cs = win.getComputedStyle(el); } catch { cs = null; }
      if (cs) csCache.set(el, cs);
    }
    return cs;
  };

  // Determine canvas fallback color (dark if color-scheme includes dark, else white)
  const htmlEl = doc.documentElement;
  const bodyEl = doc.body;
  const htmlCS = htmlEl ? getCS(htmlEl) : null;
  const bodyCS = bodyEl ? getCS(bodyEl) : null;
  const rootScheme = (htmlCS && htmlCS.colorScheme) || '';
  const canvasBase = /\bdark\b/.test(rootScheme)
    ? [24, 26, 27, 1]
    : [255, 255, 255, 1];

  const resolveCanvas = () => {
    let base = canvasBase;
    const htmlBg = htmlCS ? parseColor(htmlCS.backgroundColor) : null;
    if (htmlBg && htmlBg[3] > 0.01) base = compositeOver(htmlBg, base);
    const bodyBg = bodyCS ? parseColor(bodyCS.backgroundColor) : null;
    if (bodyBg && bodyBg[3] > 0.01) base = compositeOver(bodyBg, base);
    return base;
  };
  const pageBg = resolveCanvas();
  const pageBgLum = relativeLuminance(pageBg[0], pageBg[1], pageBg[2]);

  // Collect elements across light DOM and open Shadow DOMs
  const elements = [];
  const walkRoot = (root) => {
    if (!root || elements.length >= maxElements || timedOut) return;
    const iter = root.querySelectorAll ? root.querySelectorAll('*') : [];
    for (let i = 0; i < iter.length && elements.length < maxElements; i++) {
      if ((i & 63) === 63 && now() >= deadline) { timedOut = true; break; }
      const el = iter[i];
      if (el.hasAttribute && el.hasAttribute('data-dl-audit-ui')) continue;
      elements.push(el);
      if (el.shadowRoot) walkRoot(el.shadowRoot);
    }
  };
  if (bodyEl) walkRoot(bodyEl);
  else if (htmlEl) walkRoot(htmlEl);

  // Pre-collect visible media rectangles with Y-range spatial bucketing (avoids O(E*M) scans)
  const MEDIA_BUCKET_H = 256;
  const mediaRects = [];
  const mediaBuckets = new Map();
  const photoRects = [];
  for (let i = 0; i < elements.length && !timedOut; i++) {
    if ((i & 63) === 63 && now() >= deadline) { timedOut = true; break; }
    const el = elements[i];
    const tag = el.tagName;
    if (tag !== 'IMG' && tag !== 'VIDEO' && tag !== 'CANVAS' && tag !== 'PICTURE') continue;
    const cs = getCS(el);
    if (!cs) continue;
    const rect = getRect(el);
    if (isVisuallyHidden(cs, rect)) continue;
    if (rect.bottom < 0 || rect.top > maxY || rect.right < 0 || rect.left > vw) continue;
    if (rect.width >= 40 && rect.height >= 40) {
      const m = { id: mediaRects.length, el, rect };
      mediaRects.push(m);
      const b0 = Math.floor(rect.top / MEDIA_BUCKET_H);
      const b1 = Math.floor(rect.bottom / MEDIA_BUCKET_H);
      for (let b = b0; b <= b1; b++) {
        let arr = mediaBuckets.get(b);
        if (!arr) { arr = []; mediaBuckets.set(b, arr); }
        arr.push(m);
      }
      const src = (el.currentSrc || el.getAttribute('src') || '').toLowerCase();
      const isSvgOrDataIcon = /\.svg(?:[?#]|$)|^data:image\/svg/.test(src);
      const isLoadedImg = tag !== 'IMG' || (el.complete !== false && (el.naturalWidth === undefined || el.naturalWidth > 0));
      if (!isSvgOrDataIcon && isLoadedImg && rect.width >= 64 && rect.height >= 64) {
        photoRects.push({
          x: Math.round(rect.left),
          y: Math.round(rect.top),
          w: Math.round(rect.width),
          h: Math.round(rect.height),
          tag: tag.toLowerCase(),
          src: src.slice(0, 120),
        });
      }
    }
  }

  // Helper: compute ancestor chain filters, opacity, effective background, and image overlay flag
  const getVisualContext = (el) => {
    const ancestorLayers = [];
    const ownLayers = [];
    const ownFilterOps = [];
    const ancestorFilterOps = [];
    let opacity = 1;
    let ownOpacity = 1;
    let inactiveSubtree = false;
    let overBgImage = false;
    let hasGradient = false;
    let hasOpaqueGradient = false;
    let hasSolidOwnBg = false;
    let clippedOut = false;
    let cur = el;
    let depth = 0;
    const elRect = getRect(el);
    if (!elRect) return { visible: false, overMedia: false, inactiveSubtree: false, opacity: 0, ownOpacity: 0, hasGradient: false, hasOpaqueGradient: false, hasSolidOwnBg: false, rawBg: [0, 0, 0, 1], renderedBg: [0, 0, 0, 1], renderedBgLum: 0, filterOps: [] };

    while (cur && cur.nodeType === 1 && depth < 40) {
      if (cur.getAttribute && (cur.getAttribute('aria-hidden') === 'true' || cur.hasAttribute('inert'))) {
        inactiveSubtree = true;
      }
      const cs = getCS(cur);
      if (cs) {
        const op = parseFloat(cs.opacity);
        if (Number.isFinite(op)) {
          const clampedOp = clamp(op, 0, 1);
          opacity *= clampedOp;
          if (cur === el) ownOpacity = clampedOp;
        }

        const fOps = parseCssFilterOps(cs.filter);
        if (fOps.length) {
          // Skip intentional CSS skeleton/placeholder filters (e.g. `contrast(0)` flattening everything to mid-gray)
          if (fOps.some((op) => op.fn === 'contrast' && op.val <= 0.05)) {
            clippedOut = true;
            break;
          }
          const targetOps = cur === el ? ownFilterOps : ancestorFilterOps;
          for (let k = 0; k < fOps.length; k++) targetOps.push(fOps[k]);
        }

        // Check ancestor overflow clipping to zero size
        if (cur !== el && (cs.overflow === 'hidden' || cs.overflow === 'clip')) {
          const cr = getRect(cur);
          if (cr && (cr.width <= 1 || cr.height <= 1)) {
            clippedOut = true;
            break;
          }
        }

        const targetLayers = cur === el ? ownLayers : ancestorLayers;
        const bg = parseColor(cs.backgroundColor);
        const bgImg = cs.backgroundImage;
        if (bgImg && bgImg !== 'none') {
          const skipClipGrad = cur === el && isTextClipGradient(cs);
          if (/url\(/i.test(bgImg) && !hasSolidOwnBg && !skipClipGrad) overBgImage = true;
          if (/gradient\(/i.test(bgImg) && !skipClipGrad && !isThinGradientBar(cs.backgroundSize, cs.backgroundRepeat)) {
            const gCol = estimateGradientColor(bgImg);
            if (gCol && gCol[3] > 0.05) {
              targetLayers.push({ color: gCol, isGradient: true, el: cur });
              hasGradient = true;
              if (gCol[3] >= 0.75) {
                hasOpaqueGradient = true;
                if (cur === el) hasSolidOwnBg = true;
              }
            }
          }
        }
        if (bg && bg[3] > 0.01) {
          targetLayers.push({ color: bg, isGradient: false, el: cur });
          if (cur === el && bg[3] >= 0.75) hasSolidOwnBg = true;
        }
      }
      cur = getParentAcrossShadow(cur);
      depth++;
    }

    if (clippedOut || opacity < 0.05) return { visible: false };

    const filterOps = ownFilterOps.concat(ancestorFilterOps);

    // Composite ancestor backdrop first (filtered only by ancestor filters, NOT el's own filter)
    let ancestorBg = canvasBase;
    for (let i = ancestorLayers.length - 1; i >= 0; i--) {
      ancestorBg = compositeOver(ancestorLayers[i].color, ancestorBg);
    }
    const renderedBackdrop = applyFilterOpsToRgb(ancestorBg, ancestorFilterOps);

    // Composite el's own background layers (filtered by el's own + ancestor filters) over backdrop
    let effBg = ancestorBg;
    let renderedBg = renderedBackdrop;
    if (ownLayers.length > 0) {
      for (let i = ownLayers.length - 1; i >= 0; i--) {
        const layerCol = ownLayers[i].color;
        effBg = compositeOver(layerCol, effBg);
        const filteredLayer = applyFilterOpsToRgb(layerCol, filterOps);
        renderedBg = compositeOver(filteredLayer, renderedBg);
      }
    }

    // Check if sitting directly over an overlapping media element without an opaque backing layer above that media
    let overMedia = overBgImage;
    if (!overMedia && !hasSolidOwnBg && mediaRects.length > 0) {
      const b0 = Math.floor(elRect.top / MEDIA_BUCKET_H);
      const b1 = Math.floor(elRect.bottom / MEDIA_BUCKET_H);
      const seen = b1 > b0 ? new Set() : null;
      outer: for (let b = b0; b <= b1; b++) {
        const bucket = mediaBuckets.get(b);
        if (!bucket) continue;
        for (let i = 0; i < bucket.length; i++) {
          const m = bucket[i];
          if (seen) {
            if (seen.has(m.id)) continue;
            seen.add(m.id);
          }
          if (m.el === el || el.contains(m.el) || !rectIntersects(elRect, m.rect, 0.4)) continue;
          let hasOpaqueBgAboveMedia = false;
          for (let k = 0; k < ancestorLayers.length; k++) {
            const layer = ancestorLayers[k];
            if (layer.el === htmlEl || layer.el === bodyEl) continue;
            if (layer.color[3] >= 0.75 && (!layer.el.contains || !layer.el.contains(m.el))) {
              hasOpaqueBgAboveMedia = true;
              break;
            }
          }
          if (!hasOpaqueBgAboveMedia) {
            overMedia = true;
            break outer;
          }
        }
      }
    }

    return {
      visible: true,
      opacity,
      ownOpacity,
      inactiveSubtree,
      hasSolidOwnBg,
      filterOps,
      rawBg: effBg,
      renderedBg,
      renderedBgLum: relativeLuminance(renderedBg[0], renderedBg[1], renderedBg[2]),
      overMedia,
      hasGradient,
      hasOpaqueGradient,
    };
  };

  const issues = [];
  const countsByType = {
    'low-contrast-text': 0,
    'bright-surface': 0,
    'invisible-icon': 0,
    'inverted-media': 0,
    'extra-frame': 0,
  };
  const SYNTH_RIM_RE = /(?:rgba\(\s*255\s*,\s*255\s*,\s*255\s*,\s*([0-9.]+)\s*\)\s+0(?:px)?\s+0(?:px)?\s+0(?:px)?\s+1px|0(?:px)?\s+0(?:px)?\s+0(?:px)?\s+1px\s+rgba\(\s*255\s*,\s*255\s*,\s*255\s*,\s*([0-9.]+)\s*\))/i;
  const NON_CARD_FRAME_TAGS = new Set(['HEADER', 'NAV', 'FOOTER', 'IMG', 'SVG', 'VIDEO', 'PICTURE']);
  const flaggedBrightEls = new Set();

  const pushIssue = (issue) => {
    if (countsByType[issue.type] >= maxIssuesPerType) return;
    countsByType[issue.type]++;
    issues.push(issue);
  };

  let checkedText = 0;
  let checkedSurfaces = 0;
  let checkedIcons = 0;
  let checkedMedia = 0;
  const wcag = { checked: 0, aaPass: 0, aaFail: 0, aaaPass: 0, aaaFail: 0 };

  const extraEnv = {
    getCS,
    getVisualContext,
    parseFilterOps: parseCssFilterOps,
    applyFilterOps: applyFilterOpsToRgb,
    buildSelector: buildReadableSelector,
    getDlAttrs: collectDlAttrs,
    hasText: hasDirectText,
    pushIssue,
  };

  for (let i = 0; i < elements.length && !timedOut; i++) {
    if ((i & 15) === 15 && now() >= deadline) { timedOut = true; break; }
    const el = elements[i];
    const tag = el.tagName;
    const cs = getCS(el);
    if (!cs) continue;
    const rect = getRect(el);
    if (isVisuallyHidden(cs, rect)) continue;
    if (rect.bottom < 0 || rect.top > maxY || rect.right < 0 || rect.left > vw) continue;

    const rBox = {
      x: Math.round(rect.left),
      y: Math.round(rect.top),
      w: Math.round(rect.width),
      h: Math.round(rect.height),
    };

    runExtraVisualChecks(el, tag, cs, rect, rBox, extraEnv);

    // ------------------------------------------------------------------
    // 1. CORRUPTED / INVERTED MEDIA CHECK
    // ------------------------------------------------------------------
    if (tag === 'IMG' && rect.width >= 12 && rect.height >= 12) {
      const imgSrc = (el.currentSrc || el.getAttribute('src') || '');
      if (/^data:image\/svg\+xml/i.test(imgSrc)) checkDarkSvgImg(el, imgSrc, rBox, extraEnv);
    }
    if ((tag === 'IMG' || tag === 'VIDEO' || tag === 'CANVAS') && rect.width >= 64 && rect.height >= 64) {
      const src = (el.currentSrc || el.getAttribute('src') || '').toLowerCase();
      const isSvg = /\.svg(?:[?#]|$)|^data:image\/svg/.test(src);
      const isMathOrLogo = el.getAttribute('data-dl-inv') === '1' && (isSvg || /logo|wordmark|brand|math|tex|formula/i.test(src + ' ' + (el.alt || '') + ' ' + (el.className || '')));
      if (!isSvg && !isMathOrLogo) {
        checkedMedia++;
        const ctx = getVisualContext(el);
        if (ctx.visible) {
          // Track parity of invert() filters along the chain
          let netInvert = 0;
          for (let k = 0; k < ctx.filterOps.length; k++) {
            if (ctx.filterOps[k].fn === 'invert') {
              const p = clamp(ctx.filterOps[k].val, 0, 1);
              netInvert = Math.abs(netInvert - p);
            }
          }
          if (netInvert >= 0.45) {
            pushIssue({
              type: 'inverted-media',
              severity: 'high',
              pattern: el.getAttribute('data-dl-inv') === '1' ? 'false-positive-logo-invert' : 'ancestor-filter-invert',
              selector: buildReadableSelector(el),
              rect: rBox,
              details: {
                tag: tag.toLowerCase(),
                netInvert: +netInvert.toFixed(2),
                src: src.slice(0, 120),
                dlAttrs: collectDlAttrs(el),
              },
            });
          }
        }
      }
      continue;
    }

    // ------------------------------------------------------------------
    // 2. INVISIBLE / LOW-CONTRAST SVG ICON CHECK
    // ------------------------------------------------------------------
    if (tag === 'SVG' && rect.width >= 10 && rect.height >= 10 && rect.width <= 72 && rect.height <= 72) {
      checkedIcons++;
      const ctx = getVisualContext(el);
      if (ctx.visible && !ctx.overMedia) {
        const shapes = el.querySelectorAll(SVG_SHAPE_SELECTOR);
        let bestContrast = 0;
        let sampled = 0;
        let sampleHex = null;
        for (let s = 0; s < shapes.length && sampled < 8; s++) {
          const scs = getCS(shapes[s]);
          if (!scs || scs.display === 'none' || scs.visibility === 'hidden') continue;
          const shapeOps = ctx.filterOps.concat(parseCssFilterOps(scs.filter));
          for (const prop of ['fill', 'stroke']) {
            const raw = scs[prop];
            if (!raw || raw === 'none' || raw === 'transparent' || raw.startsWith('url(')) continue;
            if (prop === 'stroke' && parseFloat(scs.strokeWidth) === 0) continue;
            const col = parseColor(raw);
            if (!col || col[3] < 0.15) continue;
            const rendered = applyFilterOpsToRgb(compositeOver(col, ctx.rawBg), shapeOps);
            const cr = contrastRatio(rendered, ctx.renderedBg);
            sampled++;
            if (cr > bestContrast) {
              bestContrast = cr;
              sampleHex = formatCssColor(rendered[0], rendered[1], rendered[2], 1);
            }
          }
        }
        if (sampled > 0 && bestContrast < 1.8) {
          const darkOnDark = ctx.renderedBgLum < 0.18;
          pushIssue({
            type: 'invisible-icon',
            severity: 'high',
            pattern: darkOnDark ? 'dark-svg-on-dark-bg' : 'light-svg-on-light-bg',
            selector: buildReadableSelector(el),
            rect: rBox,
            details: {
              tag: 'svg',
              fg: sampleHex,
              bg: formatCssColor(ctx.renderedBg[0], ctx.renderedBg[1], ctx.renderedBg[2], 1),
              contrast: +bestContrast.toFixed(2),
              bgLum: +ctx.renderedBgLum.toFixed(3),
              filter: cs.filter,
              dlAttrs: collectDlAttrs(el),
            },
          });
        }
      }
      continue;
    }

    // Check small CSS background-image icons that look like un-inverted dark Material/UI icons
    if (
      rect.width >= 12 && rect.width <= 48 && rect.height >= 12 && rect.height <= 48 &&
      cs.backgroundImage && /url\(/i.test(cs.backgroundImage) && !hasDirectText(el)
    ) {
      const bgImg = cs.backgroundImage;
      const looksDarkUrl = /(?:_black_|_nv700_|_p900_|_gm_grey_|dark[-_]?icon|black[-_]?icon)/i.test(bgImg)
        || (/data:image\/svg\+xml/i.test(bgImg) && /fill(?:%3D|=)(?:%22|'|")?(?:%23|#)(?:000|111|222|333|202124|3c4043)/i.test(bgImg));
      if (looksDarkUrl) {
        checkedIcons++;
        const ctx = getVisualContext(el);
        if (ctx.visible && ctx.renderedBgLum < 0.18) {
          const hasInv = ctx.filterOps.some((op) => op.fn === 'invert' && op.val >= 0.5);
          if (!hasInv) {
            pushIssue({
              type: 'invisible-icon',
              severity: 'high',
              pattern: 'dark-bg-image-icon',
              selector: buildReadableSelector(el),
              rect: rBox,
              details: {
                tag: tag.toLowerCase(),
                bg: formatCssColor(ctx.renderedBg[0], ctx.renderedBg[1], ctx.renderedBg[2], 1),
                bgLum: +ctx.renderedBgLum.toFixed(3),
                bgImage: bgImg.slice(0, 140),
                dlAttrs: collectDlAttrs(el),
              },
            });
          }
        }
      }
    }

    // ------------------------------------------------------------------
    // 3. TEXT WCAG CONTRAST CHECK (incl. inline SVG <text>/<tspan> & gradient-backed overlays)
    // ------------------------------------------------------------------
    if (!SKIP_TEXT_TAGS.has(tag) && hasDirectText(el)) {
      const fontSize = parseFloat(cs.fontSize) || 14;
      if (fontSize >= 8) {
        checkedText++;
        const ctx = getVisualContext(el);
        if (ctx.visible && (!ctx.overMedia || ctx.hasOpaqueGradient) && !ctx.inactiveSubtree && ctx.opacity >= 0.55) {
          const isSvgText = (tag === 'TEXT' || tag === 'TSPAN') && (el.namespaceURI === 'http://www.w3.org/2000/svg' || (el.closest && !!el.closest('svg')));
          const isClipGrad = !isSvgText && isTextClipGradient(cs);
          const fgCol = isClipGrad
            ? estimateGradientColor(cs.backgroundImage)
            : parseColor(isSvgText && cs.fill && cs.fill !== 'none' ? cs.fill : cs.color);
          if (fgCol && fgCol[3] > 0.1) {
            const fgAlpha = fgCol[3] * (ctx.hasSolidOwnBg ? ctx.ownOpacity : ctx.opacity);
            const effFgRaw = compositeOver([fgCol[0], fgCol[1], fgCol[2], fgAlpha], ctx.rawBg);
            const effFg = applyFilterOpsToRgb(effFgRaw, ctx.filterOps);
            const cr = contrastRatio(effFg, ctx.renderedBg);
            const fgLum = relativeLuminance(effFg[0], effFg[1], effFg[2]);
            const fw = parseInt(cs.fontWeight, 10) || 400;
            const isLarge = fontSize >= 24 || (fontSize >= 18.66 && fw >= 600);
            wcag.checked++;
            if (cr >= (isLarge ? 3.0 : 4.5)) wcag.aaPass++; else wcag.aaFail++;
            if (cr >= (isLarge ? 4.5 : 7.0)) wcag.aaaPass++; else wcag.aaaFail++;
            const shadowBonus = hasStrongTextShadow(cs) ? 0.8 : 0;
            const highThresh = (isLarge ? 2.0 : 2.5) - shadowBonus;
            const medThresh = (isLarge ? 2.8 : 3.8) - shadowBonus;

            if (cr < medThresh) {
              const sameDark = ctx.renderedBgLum < 0.16 && fgLum < 0.14;
              const sameLight = ctx.renderedBgLum > 0.72 && fgLum > 0.68;
              const severity = (cr < highThresh || sameDark || sameLight) ? 'high' : 'medium';
              let pattern = 'low-contrast-text';
              if (sameDark) pattern = 'dark-on-dark-text';
              else if (sameLight) pattern = 'light-on-light-text';
              else if (tag === 'A') pattern = 'low-contrast-link';
              else if (tag === 'BUTTON' || tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA') pattern = 'low-contrast-control';
              else if (ctx.hasGradient) pattern = 'low-contrast-on-gradient';
              else if (el.getAttribute('style')) pattern = 'low-contrast-inline-style';

              pushIssue({
                type: 'low-contrast-text',
                severity,
                pattern,
                selector: buildReadableSelector(el),
                rect: rBox,
                details: {
                  tag: tag.toLowerCase(),
                  text: getDirectTextSample(el),
                  fg: formatCssColor(effFg[0], effFg[1], effFg[2], 1),
                  bg: formatCssColor(ctx.renderedBg[0], ctx.renderedBg[1], ctx.renderedBg[2], 1),
                  contrast: +cr.toFixed(2),
                  fgLum: +fgLum.toFixed(3),
                  bgLum: +ctx.renderedBgLum.toFixed(3),
                  fontSize: Math.round(fontSize),
                  inlineStyle: (el.getAttribute('style') || '').slice(0, 120) || undefined,
                  dlAttrs: collectDlAttrs(el),
                },
              });
            }
          }
        }
      }
    }

    // ------------------------------------------------------------------
    // 4. FORGOTTEN BRIGHT SURFACES / WHITE BLOCKS CHECK
    // ------------------------------------------------------------------
    if (SURFACE_TAGS.has(tag) || tag.includes('-')) {
      const area = rect.width * rect.height;
      if (rect.width >= 44 && rect.height >= 22 && area >= 1200) {
        // Skip if an ancestor was already flagged as a bright surface (prevents nested duplicates)
        let ancestorFlagged = false;
        let p = getParentAcrossShadow(el);
        while (p && p.nodeType === 1) {
          if (flaggedBrightEls.has(p)) { ancestorFlagged = true; break; }
          p = getParentAcrossShadow(p);
        }
        if (!ancestorFlagged) {
          const ownBg = parseColor(cs.backgroundColor);
          const ownGrad = estimateGradientColor(cs.backgroundImage);
          const hasOwnPaint = (ownBg && ownBg[3] >= 0.45) || (ownGrad && ownGrad[3] >= 0.45) || tag === 'IFRAME';
          if (hasOwnPaint) {
            checkedSurfaces++;
            const ctx = getVisualContext(el);
            if (ctx.visible && !ctx.overMedia) {
              const hsl = rgb255ToHsl(ctx.renderedBg[0], ctx.renderedBg[1], ctx.renderedBg[2]);
              // Low-saturation bright surface (white / off-white / light gray)
              const isBrightNeutral = ctx.renderedBgLum >= 0.72 && hsl[1] <= 30;
              // Or ultra-bright tinted surface (pastel wash > 0.84 lum)
              const isBrightWash = ctx.renderedBgLum >= 0.84;
              if (isBrightNeutral || isBrightWash) {
                flaggedBrightEls.add(el);
                const isLarge = area >= 12000 || tag === 'IFRAME';
                let pattern = 'bright-css-surface';
                if (tag === 'IFRAME') pattern = 'bright-iframe';
                else if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || tag === 'BUTTON') pattern = 'bright-form-control';
                else if (ownGrad && ownGrad[3] >= 0.45 && (!ownBg || ownBg[3] < 0.45)) pattern = 'bright-gradient-surface';
                else if (el.getAttribute('style') && /background/i.test(el.getAttribute('style'))) pattern = 'bright-inline-surface';
                else if (el.getRootNode && el.getRootNode() !== doc) pattern = 'bright-shadow-dom-surface';

                pushIssue({
                  type: 'bright-surface',
                  severity: isLarge ? 'high' : 'medium',
                  pattern,
                  selector: buildReadableSelector(el),
                  rect: rBox,
                  details: {
                    tag: tag.toLowerCase(),
                    bg: formatCssColor(ctx.renderedBg[0], ctx.renderedBg[1], ctx.renderedBg[2], 1),
                    bgLum: +ctx.renderedBgLum.toFixed(3),
                    area: Math.round(area),
                    inlineStyle: (el.getAttribute('style') || '').slice(0, 120) || undefined,
                    bgImage: cs.backgroundImage && cs.backgroundImage !== 'none' ? cs.backgroundImage.slice(0, 100) : undefined,
                    dlAttrs: collectDlAttrs(el),
                  },
                });
              }
            }
          }
        }
      }

      // Check ::before and ::after pseudo-elements for un-darkened white gradient fade bars / bright overlays
      if (rect.width >= 60 && rect.height >= 10 && typeof win.getComputedStyle === 'function') {
        for (const pseudo of ['::before', '::after']) {
          let pcs = null;
          try { pcs = win.getComputedStyle(el, pseudo); } catch {}
          if (!pcs || !pcs.content || pcs.content === 'none' || pcs.content === 'normal' || pcs.display === 'none' || pcs.visibility === 'hidden') continue;
          if (parseFloat(pcs.opacity) < 0.1) continue;
          const pBg = parseColor(pcs.backgroundColor);
          const pGrad = estimateGradientColor(pcs.backgroundImage);
          const paint = (pGrad && pGrad[3] >= 0.25) ? pGrad : (pBg && pBg[3] >= 0.45 ? pBg : null);
          if (!paint) continue;
          const pLum = relativeLuminance(paint[0], paint[1], paint[2]);
          const pHsl = rgb255ToHsl(paint[0], paint[1], paint[2]);
          if (pLum >= 0.72 && pHsl[1] <= 30) {
            const pw = parseFloat(pcs.width) || rect.width;
            const ph = parseFloat(pcs.height) || 16;
            if (pw >= 50 && ph >= 8) {
              pushIssue({
                type: 'bright-surface',
                severity: (pw * ph >= 2400) ? 'high' : 'medium',
                pattern: pGrad ? 'bright-pseudo-gradient' : 'bright-pseudo-surface',
                selector: `${buildReadableSelector(el)}${pseudo}`,
                rect: {
                  x: rBox.x,
                  y: Math.max(rBox.y, rBox.y + rBox.h - Math.round(ph)),
                  w: Math.min(rBox.w, Math.round(pw)),
                  h: Math.min(rBox.h, Math.round(ph)),
                },
                details: {
                  tag: `${tag.toLowerCase()}${pseudo}`,
                  bg: formatCssColor(paint[0], paint[1], paint[2], 1),
                  bgLum: +pLum.toFixed(3),
                  area: Math.round(pw * ph),
                  bgImage: pcs.backgroundImage && pcs.backgroundImage !== 'none' ? pcs.backgroundImage.slice(0, 120) : undefined,
                },
              });
            }
          }
        }
      }
    }

    checkExtraPseudos(el, tag, rect, rBox, win, extraEnv);
    checkExtraFrames(el, tag, cs, rect, rBox, pageBgLum, SYNTH_RIM_RE, NON_CARD_FRAME_TAGS, extraEnv);
  }

  const iframeStats = timedOut
    ? { sameOrigin: 0, crossOrigin: 0 }
    : auditSameOriginIframes(doc, runVisualAudit, { ...options, maxMs: Number.isFinite(deadline) ? Math.max(50, deadline - now()) : options.maxMs }, pushIssue);

  // Group issues by root-cause pattern
  const byPattern = {};
  let highCount = 0;
  let mediumCount = 0;
  for (let i = 0; i < issues.length; i++) {
    const it = issues[i];
    if (it.severity === 'high') highCount++;
    else mediumCount++;
    byPattern[it.pattern] = (byPattern[it.pattern] || 0) + 1;
  }

  // Compute health score 0..100 (100 = spotless)
  const penalty = Math.min(100, highCount * 7 + mediumCount * 2.5);
  const score = Math.max(0, Math.round(100 - penalty));

  return {
    url: (win.location && win.location.href) || '',
    host: (win.location && win.location.hostname) || '',
    viewport: { width: vw, height: vh },
    pageBg: formatCssColor(pageBg[0], pageBg[1], pageBg[2], 1),
    pageBgLum: +pageBgLum.toFixed(3),
    score,
    counts: {
      total: issues.length,
      high: highCount,
      medium: mediumCount,
      ...countsByType,
    },
    scanned: {
      elements: elements.length,
      text: checkedText,
      surfaces: checkedSurfaces,
      icons: checkedIcons,
      media: checkedMedia,
    },
    byPattern,
    wcag,
    iframes: iframeStats,
    timedOut,
    elapsedMs: Math.round(now() - auditStart),
    photoRects: photoRects.slice(0, 40),
    issues,
  };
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
