// Inline SVG sizing, icon/diagram/illustration classification, and reversible SVG
// presentation attribute rewriting attached to InlineEngine.prototype.

import { ROLE } from './constants.js';
import { parseColor } from './color-parse.js';
import { relativeLuminance } from './color-math.js';
import { getElCS } from './inline-pseudo-icons.js';

const DIAGRAM_HINT_RE = /(?:mermaid|recharts|highcharts|plotly|echarts|vega|apexcharts|chart|graph|diagram|flowchart|excalidraw|graphviz|visx|cytoscape|d3-|nvd3|c3-)/i;
const NODE_BOX_CLASS_RE = /(?:node|box|card|panel|label|bg|backdrop|container|cluster)/i;
const MARKER_DOT_CLASS_RE = /(?:dot|point|marker|symbol|node|arrow)/i;
const BAR_SHAPE_CLASS_RE = /(?:recharts-rectangle|recharts-bar|highcharts-point|bar-rect|chart-bar|plot-bar)/i;
const PATH_TOKEN_RE = /[a-zA-Z]|[-+]?(?:\d*\.\d+|\d+)(?:[eE][-+]?\d+)?/g;

function estimateSvgPathBBoxSize(d) {
  if (!d) return null;
  const tokens = d.match(PATH_TOKEN_RE);
  if (!tokens || tokens.length < 2) return null;
  let i = 0, cmd = '', cx = 0, cy = 0, sx = 0, sy = 0;
  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
  const add = (x, y) => {
    if (x < minX) minX = x; if (x > maxX) maxX = x;
    if (y < minY) minY = y; if (y > maxY) maxY = y;
  };
  const num = () => (i < tokens.length ? parseFloat(tokens[i++]) : NaN);
  while (i < tokens.length) {
    if (/^[a-zA-Z]$/.test(tokens[i])) cmd = tokens[i++];
    if (!cmd) return null;
    const rel = cmd === cmd.toLowerCase();
    const u = cmd.toUpperCase();
    if (u === 'Z') { cx = sx; cy = sy; continue; }
    if (u === 'M' || u === 'L' || u === 'T') {
      const x = num(), y = num();
      if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
      cx = rel ? cx + x : x; cy = rel ? cy + y : y;
      add(cx, cy);
      if (u === 'M') { sx = cx; sy = cy; cmd = rel ? 'l' : 'L'; }
    } else if (u === 'H') {
      const x = num();
      if (!Number.isFinite(x)) return null;
      cx = rel ? cx + x : x; add(cx, cy);
    } else if (u === 'V') {
      const y = num();
      if (!Number.isFinite(y)) return null;
      cy = rel ? cy + y : y; add(cx, cy);
    } else if (u === 'C') {
      const x1 = num(), y1 = num(), x2 = num(), y2 = num(), x = num(), y = num();
      if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
      add(rel ? cx + x1 : x1, rel ? cy + y1 : y1);
      add(rel ? cx + x2 : x2, rel ? cy + y2 : y2);
      cx = rel ? cx + x : x; cy = rel ? cy + y : y; add(cx, cy);
    } else if (u === 'S' || u === 'Q') {
      const x1 = num(), y1 = num(), x = num(), y = num();
      if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
      add(rel ? cx + x1 : x1, rel ? cy + y1 : y1);
      cx = rel ? cx + x : x; cy = rel ? cy + y : y; add(cx, cy);
    } else if (u === 'A') {
      const rx = num(), ry = num(), xRot = num();
      const f1 = i < tokens.length ? tokens[i++] : '';
      const f2 = i < tokens.length ? tokens[i++] : '';
      if (!Number.isFinite(xRot) || (f1 !== '0' && f1 !== '1') || (f2 !== '0' && f2 !== '1')) return null;
      const x = num(), y = num();
      if (!Number.isFinite(rx) || !Number.isFinite(ry) || !Number.isFinite(x) || !Number.isFinite(y)) return null;
      const nx = rel ? cx + x : x, ny = rel ? cy + y : y;
      add(cx, cy); add(nx, ny);
      const r = Math.max(Math.abs(rx), Math.abs(ry));
      if (r > 12) return { w: r * 2, h: r * 2 };
      cx = nx; cy = ny;
    } else {
      return null;
    }
  }
  if (!Number.isFinite(minX) || !Number.isFinite(minY)) return null;
  return { w: maxX - minX, h: maxY - minY };
}

export const inlineSvgMethods = {
  _getSvgRenderedSize(svgRoot) {
    if (!svgRoot) return { w: 0, h: 0 };
    // Check explicit numeric HTML width/height attributes first to avoid forcing a synchronous layout reflow!
    const wAttr = (svgRoot.getAttribute('width') || '').trim();
    const hAttr = (svgRoot.getAttribute('height') || '').trim();
    const aw = wAttr && !wAttr.endsWith('%') ? parseFloat(wAttr) : 0;
    const ah = hAttr && !hAttr.endsWith('%') ? parseFloat(hAttr) : 0;
    if (aw > 0 && ah > 0) return { w: aw, h: ah };
    if (!this.svgSizeCache) this.svgSizeCache = new WeakMap();
    const styleAttr = svgRoot.getAttribute('style') || '';
    const clsAttr = typeof svgRoot.className === 'string' ? svgRoot.className : (svgRoot.getAttribute('class') || '');
    const win = (svgRoot.ownerDocument && svgRoot.ownerDocument.defaultView) || (typeof window !== 'undefined' ? window : null);
    const vpKey = win ? `${win.innerWidth || 0}x${win.innerHeight || 0}` : '';
    const key = `${wAttr}|${hAttr}|${styleAttr}|${clsAttr}|${this.sheetGen || 0}|${this._svgLayoutEpoch || 0}|${vpKey}`;
    const cached = this.svgSizeCache.get(svgRoot);
    if (cached && cached.key === key) return cached.size;
    const rect = svgRoot.getBoundingClientRect ? svgRoot.getBoundingClientRect() : null;
    let size;
    if (rect && rect.width > 0 && rect.height > 0) {
      size = { w: rect.width, h: rect.height };
    } else {
      const vb = svgRoot.viewBox && svgRoot.viewBox.baseVal;
      size = (vb && vb.width > 0 && vb.height > 0) ? { w: vb.width, h: vb.height } : { w: 0, h: 0 };
    }
    this.svgSizeCache.set(svgRoot, { key, size });
    return size;
  },

  _getSvgCoordSize(svgRoot) {
    if (!svgRoot) return { w: 0, h: 0 };
    const vb = svgRoot.viewBox && svgRoot.viewBox.baseVal;
    if (vb && vb.width > 0 && vb.height > 0) return { w: vb.width, h: vb.height };
    const wAttr = (svgRoot.getAttribute('width') || '').trim();
    const hAttr = (svgRoot.getAttribute('height') || '').trim();
    const aw = wAttr && !wAttr.endsWith('%') ? parseFloat(wAttr) : 0;
    const ah = hAttr && !hAttr.endsWith('%') ? parseFloat(hAttr) : 0;
    if (aw > 0 && ah > 0) return { w: aw, h: ah };
    const rect = svgRoot.getBoundingClientRect ? svgRoot.getBoundingClientRect() : null;
    if (rect && rect.width > 0 && rect.height > 0) return { w: rect.width, h: rect.height };
    return { w: 0, h: 0 };
  },

  _classifySvg(svgRoot) {
    if (!svgRoot) return 'icon';
    const childCount = svgRoot.childElementCount || 0;
    const clsKey = typeof svgRoot.className === 'string'
      ? svgRoot.className
      : ((svgRoot.className && svgRoot.className.baseVal) || '');
    const cached = this.svgKindCache.get(svgRoot);
    if (cached && cached.count === childCount && cached.cls === clsKey && childCount > 0) {
      return cached.kind;
    }

    // Check cheap zero-layout HTML width/height attributes first; defer `getBoundingClientRect()`
    // until DOM predicates actually require rendered dimensions (eliminates forced layout on ~98% of CSS-sized UI icons!).
    const wAttr = (svgRoot.getAttribute('width') || '').trim();
    const hAttr = (svgRoot.getAttribute('height') || '').trim();
    let w = wAttr && !wAttr.endsWith('%') ? parseFloat(wAttr) : 0;
    let h = hAttr && !hAttr.endsWith('%') ? parseFloat(hAttr) : 0;
    let measured = w > 0 && h > 0;
    const ensureSize = () => {
      if (!measured) {
        const sz = this._getSvgRenderedSize(svgRoot);
        w = sz.w;
        h = sz.h;
        measured = true;
      }
    };

    const hasDiagramChild = !!svgRoot.querySelector('marker,foreignObject');

    let kind = 'icon';
    const isKnownTinyIcon = measured && w <= 64 && h <= 64 && !hasDiagramChild;
    if (!isKnownTinyIcon) {
      const hintStr =
        clsKey + ' ' +
        (svgRoot.id || '') + ' ' +
        (svgRoot.getAttribute('aria-roledescription') || '');
      const isGraphicDoc = (svgRoot.getAttribute('role') || '').toLowerCase() === 'graphics-document';
      const textCount = svgRoot.querySelectorAll('text').length;
      const hasDiagramHint = DIAGRAM_HINT_RE.test(hintStr);
      const shapeNodes = svgRoot.querySelectorAll('path,rect,circle,ellipse,polygon,polyline,line');
      let hasChartShape = false;
      let hasGeoShape = false;
      let paintedCount = 0;
      for (let i = 0; i < shapeNodes.length; i++) {
        const n = shapeNodes[i];
        const tl = n.tagName ? n.tagName.toLowerCase() : '';
        if (tl === 'path' || tl === 'line' || tl === 'polyline') hasChartShape = true;
        if (tl === 'rect' || tl === 'line' || tl === 'polyline' || tl === 'polygon') hasGeoShape = true;
        if (n.hasAttribute && (n.hasAttribute('fill') || n.hasAttribute('stroke'))) paintedCount++;
      }
      const hasChartMedia = !!svgRoot.querySelector('image') && hasChartShape;
      hasGeoShape = textCount >= 2 && hasGeoShape;

      if (hasDiagramChild || isGraphicDoc || textCount >= 3 ||
          hasGeoShape ||
          hasDiagramHint || hasChartMedia) {
        ensureSize();
        const isTinyIcon = w > 0 && h > 0 && w <= 64 && h <= 64 && !hasDiagramChild;
        if (!isTinyIcon && (
          hasDiagramChild ||
          isGraphicDoc ||
          textCount >= 3 ||
          hasGeoShape ||
          ((hasDiagramHint || hasChartMedia) && (textCount > 0 || w > 80 || h > 80))
        )) {
          kind = 'diagram';
        }
      }

      if (kind === 'icon') {
        // Only check illustration (> 25 shapes + >= 5 chroma colors + w > 240 && h > 180)
        // when the SVG actually has > 25 painted shapes (skips layout on all small UI icons!).
        if (paintedCount > 25) {
          ensureSize();
          if (w > 240 && h > 180) {
            const chromaColors = new Set();
            for (let i = 0; i < Math.min(shapeNodes.length, 60); i++) {
              const f = shapeNodes[i].getAttribute('fill');
              if (!f || f === 'none' || f === 'currentColor' || f.startsWith('url(')) continue;
              const p = parseColor(f);
              if (p) {
                const spread = Math.max(p[0], p[1], p[2]) - Math.min(p[0], p[1], p[2]);
                if (spread > 28) chromaColors.add((p[0] >> 4) + ',' + (p[1] >> 4) + ',' + (p[2] >> 4));
                if (chromaColors.size >= 5) {
                  kind = 'illustration';
                  break;
                }
              }
            }
          }
        }
      }
    }

    if (childCount > 0) {
      this.svgKindCache.set(svgRoot, { kind, count: childCount, cls: clsKey });
    }
    return kind;
  },

  _getBackdropSvgInfo(svgRoot) {
    if (!svgRoot) return null;
    if (!this.svgBackdropCache) this.svgBackdropCache = new WeakMap();
    let rec = this.svgBackdropCache.get(svgRoot);
    if (rec) return rec;
    let isBackdrop = false;
    const par = (svgRoot.getAttribute('preserveAspectRatio') || '').toLowerCase();
    if (par.includes('slice')) isBackdrop = true;
    else {
      const cls = svgRoot.getAttribute('class') || '';
      if (/(?:^|\s)(?:-z-\d+|z-\[-\d+|backdrop|bg-pattern|hero-bg)(?:\s|$)/i.test(cls)) isBackdrop = true;
      else if (/(?:^|\s)pointer-events-none(?:\s|$)/i.test(cls) && /(?:^|\s)inset-0(?:\s|$)/i.test(cls)) isBackdrop = true;
      else {
        const st = svgRoot.getAttribute('style') || '';
        if (/z-index\s*:\s*-/i.test(st)) isBackdrop = true;
      }
    }
    rec = { isBackdrop, isTonal: null };
    this.svgBackdropCache.set(svgRoot, rec);
    return rec;
  },

  _isBackdropSvgRoot(svgRoot) {
    const rec = this._getBackdropSvgInfo(svgRoot);
    return !!(rec && rec.isBackdrop);
  },

  _isTonalBackdropSvg(svgRoot) {
    const rec = this._getBackdropSvgInfo(svgRoot);
    if (!rec) return false;
    if (rec.isTonal !== null) return rec.isTonal;
    let tonal = false;
    if (svgRoot.querySelector && svgRoot.querySelector('filter,linearGradient,radialGradient')) {
      tonal = true;
    } else {
      const parent = svgRoot.parentElement;
      if (parent) {
        const pcs = getElCS(parent);
        const bg = pcs && pcs.backgroundColor;
        const p = bg ? parseColor(bg) : null;
        if (p && p[3] >= 0.5) {
          const spread = Math.max(p[0], p[1], p[2]) - Math.min(p[0], p[1], p[2]);
          if (spread >= 24 && relativeLuminance(p[0], p[1], p[2]) < 0.25) tonal = true;
        }
      }
    }
    rec.isTonal = tonal;
    return tonal;
  },

  _isBackdropShape(el, svgRoot) {
    const tagLower = el.tagName.toLowerCase();
    const { w: sw, h: sh } = this._getSvgCoordSize(svgRoot);

    if (tagLower === 'rect') {
      const wAttr = (el.getAttribute('width') || '').trim();
      const hAttr = (el.getAttribute('height') || '').trim();
      if (wAttr.endsWith('%') && hAttr.endsWith('%')) {
        return parseFloat(wAttr) >= 85 && parseFloat(hAttr) >= 85;
      }
      const rw = parseFloat(wAttr);
      const rh = parseFloat(hAttr);
      if (rw > 0 && rh > 0) {
        if (sw > 0 && sh > 0) return rw >= sw * 0.72 && rh >= sh * 0.72;
        return rw >= 200 && rh >= 120;
      }
      return false;
    }

    if (tagLower === 'polygon') {
      // Graphviz full-canvas backdrop (<polygon fill="white" stroke="none" points="..."/>)
      const st = (el.getAttribute('stroke') || '').trim().toLowerCase();
      if (st && st !== 'none' && st !== 'transparent') return false;
      const pts = (el.getAttribute('points') || '').trim();
      if (!pts) return false;
      const nums = pts.match(/-?\d*\.?\d+(?:e[+-]?\d+)?/gi);
      if (!nums || nums.length < 6) return false;
      let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
      for (let i = 0; i + 1 < nums.length; i += 2) {
        const x = parseFloat(nums[i]);
        const y = parseFloat(nums[i + 1]);
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
      const pw = maxX - minX;
      const ph = maxY - minY;
      if (sw > 0 && sh > 0) return pw >= sw * 0.72 && ph >= sh * 0.72;
      return pw >= 200 && ph >= 120;
    }

    return false;
  },

  _classifySvgColorRole(el, attr, parsed, svgKind, svgRoot, hadLightStrokeHalo) {
    const tagLower = el.tagName.toLowerCase();
    const isText = tagLower === 'text' || tagLower === 'tspan';
    const isTextGroup = tagLower === 'g' &&
      !el.querySelector('path,circle,rect,polygon,ellipse,line,polyline') && !!el.querySelector('text');
    const inMarker = tagLower === 'marker' || !!(el.closest && el.closest('marker'));
    // Shapes inside SVG <symbol> sprite sheets are standalone UI icons regardless of sprite sheet size!
    const effKind = (el.closest && el.closest('symbol')) ? 'icon' : svgKind;

    const lum = relativeLuminance(parsed[0], parsed[1], parsed[2]);
    const spread = Math.max(parsed[0], parsed[1], parsed[2]) - Math.min(parsed[0], parsed[1], parsed[2]);
    const isDarkNeutral = (lum < 0.22 && spread < 45) || (lum < 0.065 && spread < 110);
    const isLightNeutral = lum > 0.75 && spread < 30;
    const isVeryLightPastel = lum > 0.78 && spread < 65;

    // 1. SVG text & white text-knockout halos (safe across ALL SVG kinds including illustrations)
    if (isText || isTextGroup) {
      if (attr === 'stroke' && lum > 0.65 && spread < 36) return ROLE.BG;
      if (isText && attr === 'fill' && hadLightStrokeHalo && lum > 0.72 && spread < 32) return ROLE.BG;
      if (attr === 'fill') {
        if (effKind === 'diagram' && lum < 0.28) return ROLE.TEXT;
        if ((lum < 0.25 && spread < 45) || lum < 0.14) return ROLE.TEXT;
      }
      return 0;
    }

    // 1b. Decorative full-bleed / negative-z-index backdrop SVGs (e.g. Optima terrace card waves):
    // preserve chromatic / tonal artwork fills untouched (avoid bleaching via ROLE.TEXT or crushing
    // multi-layer waves into flat mud via ROLE.BG), while darkening plain light-neutral paper backdrops.
    if (attr === 'fill' && this._isBackdropSvgRoot(svgRoot)) {
      return isLightNeutral && !this._isTonalBackdropSvg(svgRoot) ? ROLE.BG : 0;
    }

    // 2. Preserve complex colorful artistic illustrations untouched
    if (effKind === 'illustration') return 0;

    // 3. Arrowheads & markers inside <defs><marker>
    if (inMarker) {
      return isDarkNeutral ? ROLE.TEXT : 0;
    }

    // 4. Charts, flowcharts & diagrams (Mermaid / D3 / Recharts / Plotly / Excalidraw / Graphviz)
    if (effKind === 'diagram') {
      // Shapes inside `<pattern>` are tiling fill textures for bars/areas — never scatter dots!
      // Light neutral/pastel hatches (e.g. `#ddd`, `#f7eae6`) must darken to `ROLE.BG` so inverted
      // white labels on top stay readable; near-black neutral textures (`#1f1f1f` + `#444` crosshatch)
      // lift monotonically to dark charcoal so both the bar, texture, and white labels stay legible.
      const inPattern = tagLower === 'pattern' || !!(el.closest && el.closest('pattern'));
      if (inPattern) {
        if (attr === 'fill' || attr === 'stroke') {
          if ((lum > 0.55 && spread < 30) || isVeryLightPastel) return ROLE.BG;
          if (isDarkNeutral && lum < 0.08) return 'DARK_BAR';
        }
        return 0;
      }

      if (attr === 'fill') {
        if ((tagLower === 'rect' || tagLower === 'polygon') && isLightNeutral && this._isBackdropShape(el, svgRoot)) {
          return ROLE.BG;
        }
        const cls = el.getAttribute('class') || '';
        const isBarShape = BAR_SHAPE_CLASS_RE.test(cls) ||
          !!(el.parentElement && BAR_SHAPE_CLASS_RE.test(el.parentElement.getAttribute('class') || ''));
        const isBoxCandidate =
          tagLower === 'rect' ||
          tagLower === 'polygon' ||
          tagLower === 'ellipse' ||
          (tagLower === 'circle' && parseFloat(el.getAttribute('r') || '0') > 14) ||
          (tagLower === 'path' && (isBarShape || NODE_BOX_CLASS_RE.test(cls) || /[zZ]\s*$/.test(el.getAttribute('d') || '')));
        if (isBoxCandidate) {
          if (isLightNeutral) return lum > 0.94 ? 'ELEVATED' : ROLE.BG;
          if (isBarShape && lum > 0.55 && spread < 30) return ROLE.BG;
          if (isVeryLightPastel) return ROLE.BG;
        }
        // Strokeless light-neutral circles in charts/diagrams (e.g. white knockout halos behind chart
        // icons or hollow-ring inner cutouts like `<circle r="10" fill="white">`) blend into a light
        // canvas; darken them to `ROLE.BG` so they don't render as bright white blobs on dark charts.
        if (tagLower === 'circle' && isLightNeutral) {
          const st = (el.getAttribute('stroke') || '').trim().toLowerCase();
          if (!st || st === 'none' || st === 'transparent') return ROLE.BG;
        }
        // Small dark neutral chart markers (scatter dots, OpenAI markers, small polygons, arrowhead paths).
        // Exclude bar-chart rectangles (`recharts-rectangle`, explicit width/height > 20, or large closed
        // paths) so dark brand bars (`#1f1f1f`) are never bleached to light gray behind white `%` labels!
        let isSmallPath = false;
        if (tagLower === 'path' && isDarkNeutral && !isBarShape) {
          const pw = parseFloat(el.getAttribute('width') || '0');
          const ph = parseFloat(el.getAttribute('height') || '0');
          if (pw <= 20 && ph <= 20) {
            const isMarkerCls = MARKER_DOT_CLASS_RE.test(cls);
            if (isMarkerCls) {
              isSmallPath = true;
            } else if ((el.getAttribute('d') || '').length <= 140) {
              const est = estimateSvgPathBBoxSize(el.getAttribute('d') || '');
              if (est) {
                let sw = est.w, sh = est.h;
                const vb = svgRoot && svgRoot.viewBox && svgRoot.viewBox.baseVal;
                if (vb && vb.width > 0 && vb.height > 0) {
                  const sz = this._getSvgRenderedSize(svgRoot);
                  if (sz.w > 0 && sz.h > 0) {
                    sw *= sz.w / vb.width;
                    sh *= sz.h / vb.height;
                  }
                }
                isSmallPath = sw <= 24 && sh <= 24;
              }
            }
          }
        }
        const isSmallDot = !isBarShape && (
          (tagLower === 'circle' && parseFloat(el.getAttribute('r') || '0') <= 14) ||
          (tagLower === 'ellipse' && parseFloat(el.getAttribute('rx') || '0') <= 14 && parseFloat(el.getAttribute('ry') || '0') <= 14) ||
          tagLower === 'polygon' ||
          (tagLower === 'rect' && parseFloat(el.getAttribute('width') || '99') <= 20 && parseFloat(el.getAttribute('height') || '99') <= 20) ||
          isSmallPath
        );
        if (isSmallDot && isDarkNeutral) return ROLE.TEXT;
        // Large dark-neutral chart bars (`#1f1f1f` OpenAI bars, etc.): lift monotonically into
        // visible dark charcoal instead of bleaching to light gray or vanishing into the dark canvas.
        if (isDarkNeutral && lum < 0.08 && (
          isBarShape ||
          (tagLower === 'rect' && !this._isBackdropShape(el, svgRoot)) ||
          (tagLower === 'path' && /[zZ]\s*$/.test(el.getAttribute('d') || ''))
        )) {
          return 'DARK_BAR';
        }
        // Inherited dark fill on <g> or <svg> wrapping chart labels/ticks
        if ((tagLower === 'g' || tagLower === 'svg') && isDarkNeutral && (el.querySelector('text') || !el.querySelector('rect,circle,ellipse,polygon'))) {
          return ROLE.TEXT;
        }
        return 0;
      }

      if (attr === 'stroke') {
        if (tagLower === 'line' || tagLower === 'polyline' || tagLower === 'path' || tagLower === 'g' || tagLower === 'svg') {
          if (isDarkNeutral) return ROLE.TEXT;
          if (lum > 0.65 && spread < 30) return ROLE.BORDER;
          return 0;
        }
        if (tagLower === 'rect' || tagLower === 'polygon' || tagLower === 'ellipse' || tagLower === 'circle') {
          const f = (el.getAttribute('fill') || '').trim().toLowerCase();
          const isHollowDot = (tagLower === 'circle' || tagLower === 'ellipse') &&
            (!f || f === 'none') &&
            parseFloat(el.getAttribute('r') || el.getAttribute('rx') || '99') <= 14;
          if (isHollowDot && isDarkNeutral) return ROLE.TEXT;
          if (isDarkNeutral || (lum > 0.65 && spread < 30)) return ROLE.BORDER;
        }
        return 0;
      }
      return 0;
    }

    // 5. Simple icons & monochrome/dark brand wordmark SVGs
    if (tagLower === 'rect' && attr === 'fill' && isLightNeutral && this._isBackdropShape(el, svgRoot)) {
      const { w, h } = this._getSvgRenderedSize(svgRoot);
      if (w > 64 || h > 64) return ROLE.BG;
      return 0;
    }
    if (isDarkNeutral || lum < 0.13) return ROLE.TEXT;
    return 0;
  },

  _liftDarkBarColor(parsed) {
    const r = Math.max(56, Math.min(118, Math.round(parsed[0] + 40)));
    const g = Math.max(56, Math.min(118, Math.round(parsed[1] + 40)));
    const b = Math.max(56, Math.min(118, Math.round(parsed[2] + 40)));
    const a = parsed[3];
    if (a != null && a < 0.995) return `rgba(${r}, ${g}, ${b}, ${+a.toFixed(3)})`;
    return '#' + ((1 << 24) | (r << 16) | (g << 8) | b).toString(16).slice(1);
  },

  _setSvgAttr(el, attr, out, origVal) {
    let map = this.origSvgAttrs.get(el);
    if (!map) {
      map = new Map();
      this.origSvgAttrs.set(el, map);
      if (!this._inRetheme) this.touchedRefs.add(new WeakRef(el));
    }
    const existing = map.get(attr);
    if (!existing) {
      map.set(attr, { orig: origVal, written: out });
    } else if (existing.written === origVal) {
      // Re-theming our own written value: preserve true original attribute!
      existing.written = out;
    } else {
      existing.orig = origVal;
      existing.written = out;
    }
    el.setAttribute(attr, out);
    if ((attr === 'fill' || attr === 'stroke') && this.svgExplicitPaintCache) {
      const root = el.ownerSVGElement || (el.tagName && el.tagName.toLowerCase() === 'svg' ? el : null);
      if (root) this.svgExplicitPaintCache.delete(root);
    }
  },

  _hasAncestorSvgFill(el, svgRoot) {
    let cur = el.parentElement;
    while (cur && cur.namespaceURI === 'http://www.w3.org/2000/svg') {
      if (cur.hasAttribute('fill') || (cur.style && cur.style.fill)) return true;
      if (cur === svgRoot) break;
      cur = cur.parentElement;
    }
    return false;
  },

  _svgHasExplicitPaint(svgEl) {
    if (!this.svgExplicitPaintCache) this.svgExplicitPaintCache = new WeakMap();
    const childCount = svgEl.childElementCount || 0;
    const cached = this.svgExplicitPaintCache.get(svgEl);
    if (cached && cached.count === childCount) return cached.value;
    const painted = svgEl.querySelectorAll('[fill],[stroke]');
    let has = false;
    for (let i = 0; i < painted.length; i++) {
      const n = painted[i];
      if (n.closest && n.closest('clipPath,mask')) continue;
      for (const a of ['fill', 'stroke']) {
        const v = (n.getAttribute(a) || '').trim().toLowerCase();
        if (v && v !== 'none' && v !== 'transparent' && v !== 'currentcolor') { has = true; break; }
      }
      if (has) break;
    }
    this.svgExplicitPaintCache.set(svgEl, { count: childCount, value: has });
    return has;
  },

  _processSvgElement(el) {
    // Never alter geometry inside SVG <mask> or <clipPath>, and never re-lift SVGs already
    // sitting inside light zones (`data-dl-on-light="1"` or `data-dl-inv-ctrl="1"`).
    if (el.closest && el.closest('mask,clipPath,[data-dl-on-light="1"],[data-dl-inv-ctrl="1"]')) return;

    const tagLower = el.tagName.toLowerCase();

    // SVG `<image href="*.svg">` or `data:image/svg+xml` icons (e.g. chart series markers):
    // inspect external/data-URI SVG text and invert dark monochrome icons on dark surfaces.
    if (tagLower === 'image') {
      if (this.smartIcons && !this.probedImgs.has(el)) {
        const href = (el.getAttribute('href') || el.getAttribute('xlink:href') || '').trim();
        if (href) {
          if (/^data:image\/svg\+xml/i.test(href) && href.length < 8192) {
            this.probedImgs.add(el);
            this._ensureLogoMixin();
            if (this._isDarkMonochromeSvgDataUri(href)) this._markInverted(el);
          } else if (/\.svg(?:[?#]|$)/i.test(href)) {
            this.probedImgs.add(el);
            this._ensureLogoMixin();
            this._ensurePostPaintMixins();
            this._inspectExternalSvgAndInvert(el, href, '');
          }
        }
      }
      return;
    }

    // SVG `color` presentation attribute (`<svg color="#000"><path fill="currentColor"/></svg>`)
    if (el.hasAttribute('color')) {
      const curCol = el.getAttribute('color');
      const map = this.origSvgAttrs.get(el);
      if (curCol && (!map || map.get('color')?.written !== curCol)) {
        const outCol = this.transformer.transformCss(curCol.trim(), ROLE.TEXT);
        if (outCol && outCol !== curCol) this._setSvgAttr(el, 'color', outCol, curCol);
      }
    }

    // Rescue small attribute-less monochrome black `<svg>` icons (including `<use>` sprites and Material/Figma
    // exports with `fill="none"` bounding boxes or `<clipPath>` rects — default SVG fill is black!).
    // SVG `fill` presentation attribute has lower specificity than ANY author CSS rule.
    if (tagLower === 'svg' && this.smartIcons && !el.hasAttribute('fill') && !el.hasAttribute('stroke') && !this._isBackdropSvgRoot(el)) {
      const prev = this.origSvgAttrs.get(el);
      if (!prev || !prev.has('fill')) {
        if (
          el.childElementCount > 0 &&
          el.childElementCount <= 48 &&
          !el.querySelector('style,linearGradient,radialGradient,image,marker,foreignObject') &&
          !this._svgHasExplicitPaint(el) &&
          el.querySelector('path,circle,rect,polygon,polyline,ellipse,line,text,use')
        ) {
          this._setSvgAttr(el, 'fill', 'currentColor', null);
        }
      }
      return;
    }

    // SVG filter halo (<feFlood flood-color="#ffffff"> / <feDropShadow flood-color="#ffffff">)
    if ((tagLower === 'feflood' || tagLower === 'fedropshadow') && el.hasAttribute('flood-color')) {
      const cur = el.getAttribute('flood-color');
      const map = this.origSvgAttrs.get(el);
      if (cur && (!map || map.get('flood-color')?.written !== cur)) {
        const parsed = parseColor(cur.trim().toLowerCase());
        if (parsed) {
          const lum = relativeLuminance(parsed[0], parsed[1], parsed[2]);
          const spread = Math.max(parsed[0], parsed[1], parsed[2]) - Math.min(parsed[0], parsed[1], parsed[2]);
          if (lum > 0.72 && spread < 28) {
            const out = this.transformer.transformCss(cur.trim(), ROLE.BG);
            if (out && out !== cur) this._setSvgAttr(el, 'flood-color', out, cur);
          }
        }
      }
      return;
    }

    // Rescue default-black arrowhead shapes inside `<defs><marker>` that lack explicit `fill`/`stroke`!
    if (tagLower === 'marker') {
      const markerHasPaint = el.hasAttribute('fill') || el.hasAttribute('stroke') ||
        !!(el.style && (el.style.fill || el.style.stroke));
      if (!markerHasPaint) {
        const shapes = el.querySelectorAll('path,polygon,circle,rect,polyline,line');
        for (let i = 0; i < shapes.length; i++) {
          const sh = shapes[i];
          const prev = this.origSvgAttrs.get(sh);
          if (prev && prev.has('fill')) continue;
          if (!sh.hasAttribute('fill') && !sh.hasAttribute('stroke') &&
              !(sh.style && (sh.style.fill || sh.style.stroke))) {
            this._setSvgAttr(sh, 'fill', this.transformer.textCss, null);
          }
        }
      }
    }

    const isText = tagLower === 'text' || tagLower === 'tspan';
    const isTextGroup = tagLower === 'g' &&
      !el.querySelector('path,circle,rect,polygon,ellipse,line,polyline') && !!el.querySelector('text');

    const svgRoot = el.ownerSVGElement || (tagLower === 'svg' ? el : null);
    const svgKind = this._classifySvg(svgRoot);

    // Detect light neutral text-knockout halo (`stroke="#ffffff"` with `paint-order="stroke"` or cloned halo <text>/<tspan>)
    let hadLightStrokeHalo = false;
    if (isText || isTextGroup) {
      const origStroke = this.origSvgAttrs.get(el)?.get('stroke')?.orig ??
        this.origStyles.get(el)?.get('stroke')?.value ??
        el.getAttribute('stroke') ??
        (el.style && el.style.stroke);
      if (origStroke) {
        const sp = parseColor(origStroke.trim().toLowerCase());
        if (sp && sp[3] > 0.05) {
          const sLum = relativeLuminance(sp[0], sp[1], sp[2]);
          const sSpread = Math.max(sp[0], sp[1], sp[2]) - Math.min(sp[0], sp[1], sp[2]);
          if (sLum > 0.65 && sSpread < 36) hadLightStrokeHalo = true;
        }
      }
    }

    // Process `stroke` before `fill` so text knockout halos resolve cleanly
    for (const attr of ['stroke', 'fill']) {
      if (!el.hasAttribute(attr)) continue;
      const cur = el.getAttribute(attr);
      if (!cur) continue;
      const lc = cur.trim().toLowerCase();
      if (lc === 'none' || lc === 'transparent' || lc === 'currentcolor' || lc.startsWith('url(')) continue;

      const map = this.origSvgAttrs.get(el);
      if (map && map.get(attr)?.written === cur) continue;

      const parsed = parseColor(lc);
      if (!parsed) continue;

      const targetRole = this._classifySvgColorRole(el, attr, parsed, svgKind, svgRoot, hadLightStrokeHalo);
      if (!targetRole) continue;
      const out = targetRole === 'ELEVATED'
        ? this.transformer.elevatedCss
        : targetRole === 'DARK_BAR'
          ? this._liftDarkBarColor(parsed)
          : this.transformer.transformCss(lc, targetRole);
      if (!out || out === cur) continue;

      this._setSvgAttr(el, attr, out, cur);
    }

    // Rescue `<text>` that relies on default SVG black fill (either with white halo OR inside any chart/diagram SVG)!
    // Lower specificity than author CSS rules, and 100% reversible (`orig: null`).
    if (
      (isText && hadLightStrokeHalo || (tagLower === 'text' && (svgKind === 'diagram' || svgKind === 'icon' || svgKind === 'illustration'))) &&
      !el.hasAttribute('fill') &&
      !(el.style && el.style.fill)
    ) {
      const prev = this.origSvgAttrs.get(el);
      if (!prev || !prev.has('fill')) {
        const nextEl = el.nextElementSibling;
        const isDuplicateHalo = !!(
          hadLightStrokeHalo &&
          nextEl &&
          nextEl.tagName.toLowerCase() === tagLower &&
          nextEl.textContent === el.textContent &&
          !(el.getAttribute('paint-order') || '').includes('stroke')
        );
        if (!isDuplicateHalo && (hadLightStrokeHalo || !this._hasAncestorSvgFill(el, svgRoot))) {
          this._setSvgAttr(el, 'fill', this.transformer.textCss, null);
        }
      }
    }
  },
};
