// Helpers for bright decorative <canvas> hero backdrops (e.g. sky/mesh/shader canvases):
// detects interactive maps/charts to exclude, darkens bright backdrops with hue-preserving
// inversion, and watches unpainted/hydrating canvases with bounded ResizeObserver + timers.

import { parseColor } from './color-parse.js';
import { relativeLuminance } from './color-math.js';

const EXCLUDED_CANVAS_RE = /(?:^|[\s_-])(?:map|mapbox|mapboxgl|leaflet|gm-style|ol-viewport|cesium|deckgl|widget-scene-canvas|echarts|highcharts|plotly|recharts|chartjs|canvasjs|chart|webgl|three|pixi|phaser|unity|godot|babylon|konva|fabric|game|arcade|emulator|whiteboard|excalidraw|figma|tldraw|signature|pdf-viewer|pdfviewer)(?:$|[\s_-])/i;
const CHART_CANVAS_RE = /(?:^|[\s_-])(?:echarts|highcharts|plotly|recharts|chartjs|chart-js|canvasjs|cherry-echarts|apexcharts)(?:$|[\s_-])/i;
export const CANVAS_DARK_FILTER = 'invert(0.88) hue-rotate(180deg) brightness(0.85)';
const CANVAS_RETRY_DELAYS = [120, 260, 450, 750, 1100, 1500];
const CHART_PROBE_SIZE = 48;

function hasChartJsSizeMonitor(el) {
  const parent = el && el.parentElement;
  if (!parent || typeof parent.querySelector !== 'function') return false;
  try {
    return !!parent.querySelector(':scope > .chartjs-size-monitor, :scope > .chartjs-render-monitor');
  } catch {
    return !!parent.querySelector('.chartjs-size-monitor, .chartjs-render-monitor');
  }
}

export function isChartCanvas(el) {
  if (!el || el.tagName !== 'CANVAS') return false;
  if (el.hasAttribute('data-zr-dom-id') || el.hasAttribute('data-highcharts-chart')) return true;
  if (hasChartJsSizeMonitor(el)) return true;
  const selfSig =
    (el.getAttribute('aria-label') || '') + ' ' +
    (el.id || '') + ' ' +
    (typeof el.className === 'string' ? el.className : '');
  if (selfSig.trim() && CHART_CANVAS_RE.test(selfSig)) return true;
  let cur = el.parentElement;
  for (let d = 0; d < 8 && cur && cur.nodeType === 1 && cur.tagName !== 'BODY'; d++) {
    if (cur.hasAttribute('data-highcharts-chart') || cur.hasAttribute('data-zr-dom-id')) return true;
    const pSig =
      (cur.getAttribute('aria-label') || '') + ' ' +
      (cur.id || '') + ' ' +
      (typeof cur.className === 'string' ? cur.className : '');
    if (pSig.trim() && CHART_CANVAS_RE.test(pSig)) return true;
    cur = cur.parentElement;
  }
  return false;
}

/**
 * Classify a downsampled chart canvas:
 *   'unpainted' — retry later
 *   'invert'    — light-theme chart ink/background that is unreadable on a dark page
 *   'keep'      — already dark, photographic, or not a light-theme chart
 */
export function classifyChartCanvasPixels(data) {
  if (!data || data.length < 16) return 'unpainted';
  let transparent = 0;
  let visible = 0;
  let dark = 0;
  let sumL = 0;
  for (let i = 0; i < data.length; i += 4) {
    const a = data[i + 3];
    if (a < 24) {
      transparent++;
      continue;
    }
    visible++;
    const lum = relativeLuminance(data[i], data[i + 1], data[i + 2]);
    sumL += lum;
    if (lum < 0.30) dark++;
  }
  const total = transparent + visible;
  if (total === 0 || visible < 4) return 'unpainted';
  const visMean = sumL / visible;
  const coverage = visible / total;
  // Opaque light-theme chart (white/near-white plot background).
  if (coverage >= 0.82 && visMean >= 0.45) return 'invert';
  // Transparent / mostly transparent chart with dark or saturated series ink.
  // Dark-theme charts draw light labels (high visMean) and are left alone.
  if (coverage < 0.82 && visMean < 0.55 && (dark / visible >= 0.18 || visMean < 0.42)) return 'invert';
  return 'keep';
}

export function sampleChartCanvas(engine, canvasEl) {
  if (!engine || !canvasEl) return 'keep';
  const nw = canvasEl.width;
  const nh = canvasEl.height;
  if (!nw || !nh) return 'unpainted';
  try {
    if (!engine.backdropCanvas) {
      engine.backdropCanvas = document.createElement('canvas');
      engine.backdropCanvas.width = CHART_PROBE_SIZE;
      engine.backdropCanvas.height = CHART_PROBE_SIZE;
      engine.backdropCtx = engine.backdropCanvas.getContext('2d', { willReadFrequently: true });
    }
    const ctx = engine.backdropCtx;
    if (!ctx) return 'keep';
    if (engine.backdropCanvas.width !== CHART_PROBE_SIZE || engine.backdropCanvas.height !== CHART_PROBE_SIZE) {
      engine.backdropCanvas.width = CHART_PROBE_SIZE;
      engine.backdropCanvas.height = CHART_PROBE_SIZE;
    }
    ctx.clearRect(0, 0, CHART_PROBE_SIZE, CHART_PROBE_SIZE);
    ctx.drawImage(canvasEl, 0, 0, CHART_PROBE_SIZE, CHART_PROBE_SIZE);
    const data = ctx.getImageData(0, 0, CHART_PROBE_SIZE, CHART_PROBE_SIZE).data;
    return classifyChartCanvasPixels(data);
  } catch {
    return 'keep';
  }
}

export function isExcludedCanvasBackdrop(el) {
  if (!el) return true;
  if (
    el.getAttribute('role') === 'application' ||
    el.hasAttribute('tabindex') ||
    el.isContentEditable ||
    el.getAttribute('contenteditable') === 'true' ||
    el.hasAttribute('data-engine') ||
    el.hasAttribute('data-zr-dom-id') ||
    el.hasAttribute('data-highcharts-chart')
  ) {
    return true;
  }
  const label =
    (el.getAttribute('aria-label') || '') + ' ' +
    (el.id || '') + ' ' +
    (typeof el.className === 'string' ? el.className : '');
  if (label.trim() && EXCLUDED_CANVAS_RE.test(label)) return true;
  let cur = el.parentElement;
  for (let d = 0; d < 8 && cur && cur.nodeType === 1 && cur.tagName !== 'BODY'; d++) {
    if (
      cur.getAttribute('role') === 'application' ||
      cur.hasAttribute('data-highcharts-chart') ||
      cur.hasAttribute('data-zr-dom-id')
    ) {
      return true;
    }
    const pSig =
      (cur.getAttribute('aria-label') || '') + ' ' +
      (cur.id || '') + ' ' +
      (typeof cur.className === 'string' ? cur.className : '');
    if (pSig.trim() && EXCLUDED_CANVAS_RE.test(pSig)) return true;
    cur = cur.parentElement;
  }
  return false;
}

export function pruneObservedCanvases(engine) {
  if (!engine || !engine._observedCanvasSet || engine._observedCanvasSet.size === 0) return;
  for (const el of engine._observedCanvasSet) {
    if (!el || !el.isConnected || el.getAttribute('data-dl-dim') === '1') {
      if (engine.canvasObserver && el) {
        try { engine.canvasObserver.unobserve(el); } catch {}
      }
      engine._observedCanvasSet.delete(el);
      if (engine.observedCanvases && el) engine.observedCanvases.delete(el);
    }
  }
}

export function observeCanvasResize(engine, el) {
  if (!el || !el.isConnected || el.getAttribute('data-dl-dim') === '1') return;
  if (typeof ResizeObserver !== 'function') return;
  pruneObservedCanvases(engine);
  if (engine.observedCanvases.has(el)) return;
  engine.observedCanvases.add(el);
  if (!engine._observedCanvasSet) engine._observedCanvasSet = new Set();
  engine._observedCanvasSet.add(el);
  if (!engine.canvasObserver) {
    engine.canvasObserver = new ResizeObserver((entries) => {
      if (!engine.transformer) return;
      for (let i = 0; i < entries.length; i++) {
        const t = entries[i].target;
        if (!t || !t.isConnected || t.getAttribute('data-dl-dim') === '1') {
          if (t) {
            try { engine.canvasObserver.unobserve(t); } catch {}
            if (engine._observedCanvasSet) engine._observedCanvasSet.delete(t);
            if (engine.observedCanvases) engine.observedCanvases.delete(t);
          }
          continue;
        }
        engine.canvasRetryCount.set(t, 0);
        engine.checkedBackdropSig.delete(t);
        engine.scheduleUiIconScan(t.parentElement || t);
      }
    });
  }
  try { engine.canvasObserver.observe(el); } catch {}
}

export function observeCanvasIntersection(engine, el) {
  if (!el || !el.isConnected || el.getAttribute('data-dl-dim') === '1') return;
  if (typeof IntersectionObserver !== 'function') return;
  if (!engine.observedIntersectCanvases) engine.observedIntersectCanvases = new WeakSet();
  if (engine.observedIntersectCanvases.has(el)) return;
  engine.observedIntersectCanvases.add(el);
  if (!engine.canvasIntersectObserver) {
    engine.canvasIntersectObserver = new IntersectionObserver((entries) => {
      if (!engine.transformer) return;
      for (let i = 0; i < entries.length; i++) {
        if (!entries[i].isIntersecting) continue;
        const t = entries[i].target;
        try { engine.canvasIntersectObserver.unobserve(t); } catch {}
        if (!t || !t.isConnected || t.getAttribute('data-dl-dim') === '1') continue;
        engine.checkedBackdropSig.delete(t);
        engine.scheduleUiIconScan(t.parentElement || t);
      }
    }, { threshold: 0.05 });
  }
  try { engine.canvasIntersectObserver.observe(el); } catch {}
}

export function watchPendingCanvasBackdrop(engine, el, container) {
  if (!el || !el.isConnected || el.getAttribute('data-dl-dim') === '1') return;
  observeCanvasResize(engine, el);
  if (engine.pendingCanvases.has(el)) return;
  const prev = engine.canvasRetryCount.get(el) || 0;
  if (prev >= CANVAS_RETRY_DELAYS.length) {
    engine.checkedBackdropSig.set(el, `${el.width}x${el.height}`);
    observeCanvasIntersection(engine, el);
    return;
  }
  const delay = CANVAS_RETRY_DELAYS[prev];
  engine.canvasRetryCount.set(el, prev + 1);
  engine.pendingCanvases.add(el);
  const gen = engine._gen;
  const tid = setTimeout(() => {
    engine.canvasTimers.delete(tid);
    engine.pendingCanvases.delete(el);
    if (gen !== engine._gen || !engine.transformer || !el.isConnected || el.getAttribute('data-dl-dim') === '1') return;
    if (engine.isVeilActive && engine.isVeilActive()) {
      engine.canvasRetryCount.set(el, prev);
      watchPendingCanvasBackdrop(engine, el, container);
      return;
    }
    engine.scanBrightBackdrops(container || el.parentElement || el);
  }, delay);
  engine.canvasTimers.add(tid);
}

export function applyBackdropFilterClause(engine, el, clause) {
  let existing = '';
  try {
    const inlineF = (el.style && el.style.getPropertyValue('filter') || '').trim();
    const compF = window.getComputedStyle(el).filter || '';
    if (inlineF && inlineF !== 'none') existing = inlineF;
    else if (compF && compF !== 'none') existing = compF;
  } catch {}
  if (existing) {
    const stripped = existing
      .replace(clause, '')
      .replace(CANVAS_DARK_FILTER, '')
      .replace(/invert\(\s*0\.88\s*\)\s*hue-rotate\(\s*180deg\s*\)\s*brightness\(\s*0\.85\s*\)/gi, '')
      .replace(/\s+/g, ' ')
      .trim();
    existing = stripped === 'none' ? '' : stripped;
  }
  const fullFilter = existing ? `${existing} ${clause}` : clause;
  engine._writeInlineProp(el, 'filter', fullFilter, 'important');
  engine._markDimmed(el);
}

/**
 * Returns true if `urlVal` (`url(#id)`) references an SVG `<pattern>` inside `svg`
 * that has no opaque covering `<rect>` (e.g. subtle low-opacity dot/grid textures).
 */
export function isTransparentSvgPatternUrl(svg, urlVal) {
  const m = /url\(\s*['"]?#([^'")\s]+)['"]?\s*\)/i.exec(urlVal);
  if (!m) return false;
  const targetId = m[1];
  const pats = svg.querySelectorAll('pattern');
  for (let pi = 0; pi < pats.length; pi++) {
    if (pats[pi].getAttribute('id') !== targetId) continue;
    const pShapes = pats[pi].querySelectorAll('rect,path,circle,polygon,ellipse');
    for (let si = 0; si < Math.min(pShapes.length, 16); si++) {
      const ps = pShapes[si];
      const opA = parseFloat(ps.getAttribute('opacity'));
      const fOpA = parseFloat(ps.getAttribute('fill-opacity'));
      const effOp = (Number.isFinite(opA) ? opA : 1) * (Number.isFinite(fOpA) ? fOpA : 1);
      if (effOp < 0.25) continue;
      const pf = (ps.getAttribute('fill') || (ps.style && ps.style.fill) || '').trim().toLowerCase();
      if (!pf || pf === 'none' || pf === 'transparent') continue;
      const pp = parseColor(pf);
      if (pp && pp[3] * effOp >= 0.25 && ps.tagName.toLowerCase() === 'rect') return false;
    }
    return true;
  }
  return false;
}
