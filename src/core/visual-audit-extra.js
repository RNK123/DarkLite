// Extra modern-web visual audit detectors for DarkLite:
// 1. Destructive mix-blend-mode on media/SVG on dark backgrounds (v1.4.15 class)
// 2. Dark / two-tone navy brand wordmark SVGs wider than 72px (v1.4.17 class)
// 3. Dark/collapsed chart legend swatches & colored dots (v1.4.7 / v1.4.10 / v1.4.11 class)
// 4. Same-origin <iframe> recursive visual audit (v1.4.17 subframe CSSOM class)
import { parseColor, clamp, rgb255ToHsl, relativeLuminance, contrastRatio, formatCssColor, compositeOver } from './color-parse.js';

export function isThinGradientBar(bgSize, bgRepeat) {
  if (!bgSize || bgSize === 'auto' || bgSize === 'cover' || bgSize === 'contain') return false;
  const sizes = bgSize.split(','), repeats = (bgRepeat || '').split(',');
  let matched = 0;
  for (let i = 0; i < sizes.length; i++) {
    const parts = sizes[i].trim().split(/\s+/);
    const rep = (repeats[i] || repeats[0] || '').trim().toLowerCase();
    const wTok = parts[0] || '', hTok = parts[1] || 'auto';
    const wPx = wTok.endsWith('px') ? parseFloat(wTok) : NaN;
    const hPx = hTok.endsWith('px') ? parseFloat(hTok) : NaN;
    const isThinH = Number.isFinite(hPx) && hPx <= 6 && (rep === 'no-repeat' || rep === 'repeat-x' || rep === '');
    const isThinW = Number.isFinite(wPx) && wPx <= 6 && (rep === 'no-repeat' || rep === 'repeat-y' || rep === '');
    if (!isThinH && !isThinW) return false;
    matched++;
  }
  return matched > 0;
}

export function isTextClipGradient(cs) {
  if (!cs) return false;
  const clipA = (cs.backgroundClip || '').trim().toLowerCase();
  const clipB = (cs.webkitBackgroundClip || '').trim().toLowerCase();
  if (clipA !== 'text' && clipB !== 'text') return false;
  const wtf = (cs.webkitTextFillColor || '').trim();
  if (wtf) {
    const fc = parseColor(wtf);
    if (fc) return fc[3] <= 0.1;
  }
  const col = (cs.color || '').trim();
  if (!col) return false;
  const cc = parseColor(col);
  return !!cc && cc[3] <= 0.1;
}

const EXTRA_DESTRUCTIVE_BLENDS = new Set(['multiply', 'darken', 'color-burn', 'difference', 'exclusion']);
const EXTRA_MEDIA_TAGS = new Set(['IMG', 'PICTURE', 'SVG', 'CANVAS', 'VIDEO']);
const EXTRA_SWATCH_TAGS = new Set(['SPAN', 'DIV', 'I', 'EM', 'B', 'LI']);
const EXTRA_WORDMARK_SHAPE_SEL = 'path,circle,rect,polygon,line,polyline,ellipse,text';

export function runExtraVisualChecks(el, tag, cs, rect, rBox, env) {
  const { getCS, getVisualContext, parseFilterOps, applyFilterOps, buildSelector, getDlAttrs, hasText, pushIssue } = env;

  // 1. Destructive mix-blend-mode on media / SVG over dark surfaces
  if (EXTRA_MEDIA_TAGS.has(tag) && rect.width >= 20 && rect.height >= 20) {
    const blend = (cs.mixBlendMode || '').toLowerCase();
    if (EXTRA_DESTRUCTIVE_BLENDS.has(blend)) {
      const ctx = getVisualContext(el);
      if (ctx.visible && ctx.renderedBgLum < 0.22) {
        pushIssue({
          type: 'inverted-media',
          severity: 'high',
          pattern: 'destructive-blend-mode',
          selector: buildSelector(el),
          rect: rBox,
          details: {
            tag: tag.toLowerCase(),
            mixBlendMode: blend,
            bg: formatCssColor(ctx.renderedBg[0], ctx.renderedBg[1], ctx.renderedBg[2], 1),
            bgLum: +ctx.renderedBgLum.toFixed(3),
            dlAttrs: getDlAttrs(el),
          },
        });
      }
    }
  }

  // 2. Wide brand / wordmark SVGs (> 72px wide, skipped by the <= 72px icon check)
  if (
    tag === 'SVG' &&
    rect.width > 72 && rect.width <= 340 &&
    rect.height >= 12 && rect.height <= 96 &&
    (rect.width / rect.height) >= 1.4
  ) {
    const ctx = getVisualContext(el);
    if (ctx.visible && !ctx.overMedia && ctx.renderedBgLum < 0.20) {
      const shapes = el.querySelectorAll(EXTRA_WORDMARK_SHAPE_SEL);
      let sampled = 0;
      let darkCount = 0;
      let bestContrast = 0;
      let worstHex = null;
      let worstContrast = 99;
      for (let i = 0; i < shapes.length && sampled < 14; i++) {
        const scs = getCS(shapes[i]);
        if (!scs || scs.display === 'none' || scs.visibility === 'hidden') continue;
        const shapeOps = ctx.filterOps.concat(parseFilterOps(scs.filter));
        for (const prop of ['fill', 'stroke']) {
          const raw = scs[prop];
          if (!raw || raw === 'none' || raw === 'transparent' || raw.startsWith('url(')) continue;
          if (prop === 'stroke' && parseFloat(scs.strokeWidth) === 0) continue;
          const col = parseColor(raw);
          if (!col || col[3] < 0.2) continue;
          const rendered = applyFilterOps(compositeOver(col, ctx.rawBg), shapeOps);
          const cr = contrastRatio(rendered, ctx.renderedBg);
          sampled++;
          if (cr > bestContrast) bestContrast = cr;
          if (cr < 2.0) {
            darkCount++;
            if (cr < worstContrast) {
              worstContrast = cr;
              worstHex = formatCssColor(rendered[0], rendered[1], rendered[2], 1);
            }
          }
        }
      }
      if (sampled > 0 && bestContrast < 2.0) {
        pushIssue({
          type: 'invisible-icon',
          severity: 'high',
          pattern: 'dark-wordmark-svg',
          selector: buildSelector(el),
          rect: rBox,
          details: {
            tag: 'svg',
            fg: worstHex,
            bg: formatCssColor(ctx.renderedBg[0], ctx.renderedBg[1], ctx.renderedBg[2], 1),
            contrast: +bestContrast.toFixed(2),
            bgLum: +ctx.renderedBgLum.toFixed(3),
            dlAttrs: getDlAttrs(el),
          },
        });
      } else if (sampled >= 3 && darkCount >= 2 && (darkCount / sampled) >= 0.55) {
        pushIssue({
          type: 'invisible-icon',
          severity: 'high',
          pattern: 'two-tone-dark-wordmark-svg',
          selector: buildSelector(el),
          rect: rBox,
          details: {
            tag: 'svg',
            fg: worstHex,
            bg: formatCssColor(ctx.renderedBg[0], ctx.renderedBg[1], ctx.renderedBg[2], 1),
            contrast: +worstContrast.toFixed(2),
            darkShapes: `${darkCount}/${sampled}`,
            dlAttrs: getDlAttrs(el),
          },
        });
      }
    }
    return;
  }

  // 3. Collapsed dark chart/legend swatches & indicator dots
  if (
    EXTRA_SWATCH_TAGS.has(tag) &&
    rect.width >= 6 && rect.width <= 26 &&
    rect.height >= 6 && rect.height <= 26 &&
    (!cs.backgroundImage || cs.backgroundImage === 'none') &&
    !hasText(el) &&
    el.childElementCount === 0
  ) {
    const bgCol = cs.backgroundColor ? parseColor(cs.backgroundColor) : null;
    if (!bgCol || bgCol[3] < 0.45) return;
    const hasInlineBg = /background/i.test(el.getAttribute('style') || '');
    const rad = parseFloat(cs.borderTopLeftRadius) || 0;
    if (!hasInlineBg && rad <= 0) return;

    const parent = el.parentElement;
    if (!parent) return;
    const pCtx = getVisualContext(parent);
    if (!pCtx.visible || pCtx.overMedia || pCtx.renderedBgLum >= 0.18) return;
    const selfCtx = getVisualContext(el);
    if (!selfCtx.visible) return;
    const cr = contrastRatio(selfCtx.renderedBg, pCtx.renderedBg);
    if (cr < 1.55) {
      pushIssue({
        type: 'invisible-icon',
        severity: 'medium',
        pattern: 'dark-swatch-on-dark',
        selector: buildSelector(el),
        rect: rBox,
        details: {
          tag: tag.toLowerCase(),
          fg: formatCssColor(selfCtx.renderedBg[0], selfCtx.renderedBg[1], selfCtx.renderedBg[2], 1),
          bg: formatCssColor(pCtx.renderedBg[0], pCtx.renderedBg[1], pCtx.renderedBg[2], 1),
          contrast: +cr.toFixed(2),
          dlAttrs: getDlAttrs(el),
        },
      });
    }
  }
}

const BORDER_SIDES = ['Top', 'Right', 'Bottom', 'Left'];

export function findVisibleBorders(cs) {
  const out = [];
  if (!cs) return out;
  for (let i = 0; i < BORDER_SIDES.length; i++) {
    const side = BORDER_SIDES[i];
    const style = cs[`border${side}Style`] || 'none';
    if (style === 'none' || style === 'hidden') continue;
    const width = parseFloat(cs[`border${side}Width`]) || 0;
    if (width < 0.5) continue;
    const rawCol = cs[`border${side}Color`];
    const col = rawCol ? parseColor(rawCol) : null;
    if (col && col[3] >= 0.12) out.push({ side: side.toLowerCase(), style, width, col });
  }
  return out;
}

export function checkDarkSvgImg(el, src, rBox, env) {
  if (!src || !src.startsWith('data:image/svg+xml') || el.getAttribute('data-dl-inv') === '1') return;
  const { getVisualContext, buildSelector, getDlAttrs, pushIssue } = env;
  const comma = src.indexOf(',');
  if (comma === -1) return;
  let svgText = src.slice(comma + 1);
  try {
    if (/;base64/i.test(src.slice(0, comma))) {
      svgText = typeof atob === 'function' ? atob(svgText) : Buffer.from(svgText, 'base64').toString('utf8');
    } else {
      svgText = decodeURIComponent(svgText);
    }
  } catch {
    return;
  }
  let darkPaints = 0;
  let lightPaints = 0;
  const re = /\b(?:fill|stroke)\s*[:=]\s*["']?([^"';>)\n]+)/gi;
  let m;
  while ((m = re.exec(svgText)) !== null) {
    const v = m[1].trim().toLowerCase();
    if (!v || v === 'none' || v === 'transparent' || v.startsWith('url(')) continue;
    if (v === 'currentcolor') { darkPaints++; continue; }
    const c = parseColor(v);
    if (!c || c[3] < 0.25) continue;
    const lum = relativeLuminance(c[0], c[1], c[2]);
    if (lum < 0.18) darkPaints++;
    else if (lum > 0.35) lightPaints++;
  }
  if (darkPaints === 0 && lightPaints === 0 && /<(?:path|circle|rect|polygon|line|polyline|ellipse)\b/i.test(svgText)) {
    darkPaints = 1; // Implicit black SVG fill
  }
  if (darkPaints === 0 || lightPaints > 0) return;
  const ctx = getVisualContext(el);
  if (!ctx.visible || ctx.overMedia || ctx.renderedBgLum >= 0.18) return;
  let netInvert = 0;
  for (let k = 0; k < ctx.filterOps.length; k++) {
    if (ctx.filterOps[k].fn === 'invert') netInvert = Math.abs(netInvert - clamp(ctx.filterOps[k].val, 0, 1));
  }
  if (netInvert >= 0.45) return;
  pushIssue({
    type: 'invisible-icon',
    severity: 'medium',
    pattern: 'dark-svg-img-on-dark',
    selector: buildSelector(el),
    rect: rBox,
    details: {
      tag: 'img',
      bg: formatCssColor(ctx.renderedBg[0], ctx.renderedBg[1], ctx.renderedBg[2], 1),
      bgLum: +ctx.renderedBgLum.toFixed(3),
      src: src.slice(0, 120),
      dlAttrs: getDlAttrs(el),
    },
  });
}

export function checkExtraPseudos(el, tag, rect, rBox, win, env) {
  if (!win || typeof win.getComputedStyle !== 'function') return;
  const { getVisualContext, applyFilterOps, buildSelector, pushIssue } = env;
  if ((tag === 'INPUT' || tag === 'TEXTAREA') && el.getAttribute && el.getAttribute('placeholder') && !el.value) {
    let pcs = null;
    try { pcs = win.getComputedStyle(el, '::placeholder'); } catch {}
    if (pcs && pcs.color) {
      const pCol = parseColor(pcs.color);
      const pOp = parseFloat(pcs.opacity);
      const effAlpha = pCol ? pCol[3] * (Number.isFinite(pOp) ? pOp : 1) : 0;
      if (pCol && effAlpha >= 0.15) {
        const ctx = getVisualContext(el);
        if (ctx.visible && !ctx.overMedia && !ctx.inactiveSubtree) {
          const effFg = applyFilterOps(compositeOver([pCol[0], pCol[1], pCol[2], effAlpha], ctx.rawBg), ctx.filterOps);
          const cr = contrastRatio(effFg, ctx.renderedBg);
          if (cr < 2.2) {
            pushIssue({
              type: 'low-contrast-text',
              severity: cr < 1.5 ? 'high' : 'medium',
              pattern: 'low-contrast-placeholder',
              selector: `${buildSelector(el)}::placeholder`,
              rect: rBox,
              details: {
                tag: tag.toLowerCase(),
                fg: formatCssColor(effFg[0], effFg[1], effFg[2], 1),
                bg: formatCssColor(ctx.renderedBg[0], ctx.renderedBg[1], ctx.renderedBg[2], 1),
                contrast: +cr.toFixed(2),
              },
            });
          }
        }
      }
    }
  }
  if ((tag === 'DIALOG' && (el.open || rect.width >= 60)) || (el.hasAttribute && el.hasAttribute('popover'))) {
    let bcs = null;
    try { bcs = win.getComputedStyle(el, '::backdrop'); } catch {}
    if (bcs && bcs.display !== 'none' && bcs.visibility !== 'hidden') {
      const bCol = parseColor(bcs.backgroundColor);
      if (bCol && bCol[3] >= 0.45) {
        const bLum = relativeLuminance(bCol[0], bCol[1], bCol[2]);
        const bHsl = rgb255ToHsl(bCol[0], bCol[1], bCol[2]);
        if (bLum >= 0.72 && bHsl[1] <= 30) {
          pushIssue({
            type: 'bright-surface',
            severity: 'medium',
            pattern: 'bright-pseudo-backdrop',
            selector: `${buildSelector(el)}::backdrop`,
            rect: rBox,
            details: {
              tag: tag.toLowerCase(),
              bg: formatCssColor(bCol[0], bCol[1], bCol[2], bCol[3]),
              bgLum: +bLum.toFixed(3),
            },
          });
        }
      }
    }
  }
}

export function checkExtraFrames(el, tag, cs, rect, rBox, pageBgLum, synthRimRe, nonCardFrameTags, env) {
  if (rect.width < 32 || rect.height < 16) return;
  const { getVisualContext, buildSelector, pushIssue } = env;
  const bs = cs.boxShadow || '';
  const rimM = bs && bs !== 'none' ? synthRimRe.exec(bs) : null;
  const borders = findVisibleBorders(cs);
  const hasVisibleBorder = borders.length > 0;
  if (rimM) {
    const rimAlpha = parseFloat(rimM[1] || rimM[2] || '0');
    if (hasVisibleBorder) {
      const bCol = borders[0].col;
      pushIssue({
        type: 'extra-frame',
        severity: 'medium',
        pattern: 'double-frame',
        selector: buildSelector(el),
        rect: rBox,
        details: { tag: tag.toLowerCase(), side: borders[0].side, border: formatCssColor(bCol[0], bCol[1], bCol[2], 1), rimAlpha, boxShadow: bs.slice(0, 100) },
      });
    } else if (nonCardFrameTags.has(tag) || rimAlpha >= 0.13) {
      pushIssue({
        type: 'extra-frame',
        severity: 'medium',
        pattern: 'harsh-synthetic-rim',
        selector: buildSelector(el),
        rect: rBox,
        details: { tag: tag.toLowerCase(), rimAlpha, boxShadow: bs.slice(0, 100) },
      });
    }
  } else if (hasVisibleBorder && rect.width * rect.height >= 1600 && el.getAttribute('data-dl-inv-ctrl') !== '1' && pageBgLum < 0.15) {
    const fgCol = cs.color ? parseColor(cs.color) : null;
    for (let bi = 0; bi < borders.length; bi++) {
      const bCol = borders[bi].col;
      if (bCol[3] < 0.8) continue;
      const bLum = relativeLuminance(bCol[0], bCol[1], bCol[2]);
      const bHsl = rgb255ToHsl(bCol[0], bCol[1], bCol[2]);
      const isCurrentColorOutline = !!(fgCol && (tag === 'BUTTON' || tag === 'A' || cs.cursor === 'pointer') &&
        Math.abs(fgCol[0] - bCol[0]) <= 2 && Math.abs(fgCol[1] - bCol[1]) <= 2 && Math.abs(fgCol[2] - bCol[2]) <= 2);
      if (!isCurrentColorOutline && bLum >= 0.78 && bHsl[1] <= 20) {
        const ctx = getVisualContext(el);
        if (ctx.visible && !ctx.overMedia && ctx.renderedBgLum < 0.20) {
          pushIssue({
            type: 'extra-frame',
            severity: 'medium',
            pattern: 'phantom-white-border',
            selector: buildSelector(el),
            rect: rBox,
            details: { tag: tag.toLowerCase(), side: borders[bi].side, border: formatCssColor(bCol[0], bCol[1], bCol[2], 1), borderLum: +bLum.toFixed(3), bg: formatCssColor(ctx.renderedBg[0], ctx.renderedBg[1], ctx.renderedBg[2], 1) },
          });
          break;
        }
      }
    }
  }
}

export function auditSameOriginIframes(doc, runAuditFn, options, pushIssue) {
  const stats = { sameOrigin: 0, crossOrigin: 0 };
  if (options && options._inIframe) return stats;
  let iframes;
  try {
    iframes = doc.querySelectorAll('iframe');
  } catch {
    return stats;
  }
  const now = () => (typeof performance !== 'undefined' && performance.now ? performance.now() : Date.now());
  const maxMs = options && typeof options.maxMs === 'number' && options.maxMs > 0 ? options.maxMs : 0;
  const deadline = maxMs > 0 ? now() + maxMs : Infinity;
  let checked = 0;
  for (let i = 0; i < iframes.length; i++) {
    if (now() >= deadline) break;
    const frame = iframes[i];
    let fRect;
    try {
      fRect = frame.getBoundingClientRect();
    } catch {
      continue;
    }
    if (fRect.width < 40 || fRect.height < 40) continue;
    let fDoc = null;
    try {
      fDoc = frame.contentDocument;
    } catch {
      stats.crossOrigin++;
      continue;
    }
    if (!fDoc || !fDoc.body) {
      stats.crossOrigin++;
      continue;
    }
    if (checked >= 6) continue;
    checked++;
    try {
      const remMs = Number.isFinite(deadline) ? Math.max(50, deadline - now()) : (options && options.maxMs);
      const sub = runAuditFn(fDoc, { ...options, _inIframe: true, maxElements: 400, maxMs: remMs });
      for (const it of (sub && sub.issues) || []) {
        pushIssue({
          ...it,
          selector: `iframe > ${it.selector}`,
          rect: {
            x: Math.round(fRect.left + (it.rect?.x || 0)),
            y: Math.round(fRect.top + (it.rect?.y || 0)),
            w: it.rect?.w || 0,
            h: it.rect?.h || 0,
          },
        });
      }
    } catch {}
  }
  stats.sameOrigin = checked;
  return stats;
}
