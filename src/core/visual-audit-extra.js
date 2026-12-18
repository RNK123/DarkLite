// Extra modern-web visual audit detectors for DarkLite:
// 1. Destructive mix-blend-mode on media/SVG on dark backgrounds (v1.4.15 class)
// 2. Dark / two-tone navy brand wordmark SVGs wider than 72px (v1.4.17 class)
// 3. Dark/collapsed chart legend swatches & colored dots (v1.4.7 / v1.4.10 / v1.4.11 class)
// 4. Same-origin <iframe> recursive visual audit (v1.4.17 subframe CSSOM class)
import { parseColor, contrastRatio, formatCssColor, compositeOver } from './color-parse.js';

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

export function auditSameOriginIframes(doc, runAuditFn, options, pushIssue) {
  if (options && options._inIframe) return;
  let iframes;
  try {
    iframes = doc.querySelectorAll('iframe');
  } catch {
    return;
  }
  let checked = 0;
  for (let i = 0; i < iframes.length && checked < 6; i++) {
    const frame = iframes[i];
    let fDoc = null;
    try {
      fDoc = frame.contentDocument;
    } catch {
      continue;
    }
    if (!fDoc || !fDoc.body) continue;
    let fRect;
    try {
      fRect = frame.getBoundingClientRect();
    } catch {
      continue;
    }
    if (fRect.width < 40 || fRect.height < 40) continue;
    checked++;
    try {
      const sub = runAuditFn(fDoc, { ...options, _inIframe: true, maxElements: 400 });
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
}
