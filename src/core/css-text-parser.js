// Single-pass zero-AST streaming CSS text scanner for cross-origin & large inline stylesheets.
// Strips comments on the fly, skips @font-face/@keyframes/@property/@page/@media print,
// preserves @media/@supports/@container/@layer/@scope wrappers and CSS nesting,
// and computes geometry & special-property bitmasks inline in a single O(1) Map lookup per declaration.
import { PROP_ROLE } from './constants.js';
import { mightBeColorVarValue } from './css-value.js';
import { parseDimFlag, isPrefersDarkMedia, isForcedColorsOnlyMedia, MASK_ICON_VAL_RE, trimImpEnd } from './sheet-decl.js';
import { stripPrintFromMedia } from './sheet-decl-helpers.js';
import { isDarkDestructiveBlend } from './sheet-blend.js';
function skipStrOrComment(css, q, limit) {
  const ch = css.charCodeAt(q);
  if (ch === 92) return q + 2 <= limit ? q + 2 : limit; // CSS escape (\', \", \{, \})
  if (ch === 34 || ch === 39) {
    q++;
    while (q < limit) {
      if (css.charCodeAt(q) === 92) q += 2;
      else if (css.charCodeAt(q) === ch) return q + 1;
      else q++;
    }
    return limit;
  }
  if (ch === 47 && q + 1 < limit && css.charCodeAt(q + 1) === 42) {
    const ce = css.indexOf('*/', q + 2);
    return ce === -1 || ce + 2 > limit ? limit : ce + 2;
  }
  return -1;
}
const SKIP_AT_BLOCKS = new Set(['font-face', 'page', 'counter-style', 'font-feature-values', 'font-palette-values', 'position-try', 'view-transition']);
const KEYFRAMES_AT_BLOCKS = new Set(['keyframes', '-webkit-keyframes', '-moz-keyframes']);
const WRAP_AT_BLOCKS = new Set(['media', 'supports', 'container', 'layer', 'scope', 'starting-style', 'document', '-moz-document']);
// Native Irregexp prefilter (used only for non-flat/nested fallback blocks).
const DIM_DECL_RE = /(?:^|[;{\s])(width|height)\s*:\s*([+-]?(?:\d+\.?\d*|\.\d+))(px|rem|em|vw|vh|%)?\s*(?:;|!important|\s|$)/gi;
// Declaration feature bitmask shared with sheet-engine.js
export const DF_BG_CLIP = 1, DF_MASK = 2, DF_SHADOW = 4, DF_PAINT_ORDER = 8, DF_STROKE = 16;
export const DF_FILL = 32, DF_BORDER_SIDE = 64, DF_BORDER_FULL = 128, DF_BORDER_COLOR = 256, DF_BG = 512, DF_BORDER_SIDE_MULTI = 1024;
export const DF_COLOR_SCHEME = 2048, DF_URL = 4096, DF_BLEND = 8192, DF_BG_IMG = 16384;
// Unified O(1) property lookup table for flat scanner:
// positive = color decl (bits >> 4 = DF_* flag), -1 = width, -2 = height, -3 = meta prop
const SCAN_PROP = new Map();
const CANON_PROP = new Map();
const BORDER_SIDES = new Set([
  'border-top', 'border-right', 'border-bottom', 'border-left',
  'border-top-color', 'border-right-color', 'border-bottom-color', 'border-left-color',
]);
for (const prop of PROP_ROLE.keys()) {
  const df = (prop === 'background' || prop === 'background-color') ? DF_BG
    : prop === 'background-image' ? DF_BG_IMG
    : (prop === 'box-shadow' || prop === '-webkit-box-shadow') ? DF_SHADOW
    : prop === 'stroke' ? DF_STROKE : prop === 'fill' ? DF_FILL
    : prop === 'border' ? DF_BORDER_FULL : prop === 'border-color' ? DF_BORDER_COLOR
    : BORDER_SIDES.has(prop) ? DF_BORDER_SIDE : 0;
  SCAN_PROP.set(prop, (df << 4) | 1);
  CANON_PROP.set(prop, prop);
}
SCAN_PROP.set('text-emphasis', 1);
CANON_PROP.set('text-emphasis', 'text-emphasis');
SCAN_PROP.set('width', -1);
SCAN_PROP.set('height', -2);
for (const mp of ['background-clip', '-webkit-background-clip', 'background-repeat', 'background-position', 'background-size', 'background-attachment', 'background-origin', 'paint-order', 'color-scheme', 'mix-blend-mode', 'background-blend-mode', 'mask', 'mask-image', '-webkit-mask', '-webkit-mask-image']) {
  SCAN_PROP.set(mp, -3); CANON_PROP.set(mp, mp);
}
// Fast 0-slice property-name prefilter for ASCII flat declarations:
// rejects ~80% of layout properties (`display`, `margin`, `padding`, `flex`, `gap`, `font`,
// `position`, `border-radius`, `opacity`, `overflow`, `transition`, `transform`, ...) before slicing!
function maybeScanProp(css, ps, pe) {
  const len = pe - ps;
  if (len < 4) return false;
  const c0 = css.charCodeAt(ps) | 32;
  if (c0 === 98) { // 'b': background*, border*, box-shadow
    if (len < 6) return false;
    const c1 = css.charCodeAt(ps + 1) | 32;
    if (c1 === 111) { // 'bo': border* / box-shadow
      // Reject ultra-common `border-radius`, `border-width`, `border-style`, `border-collapse`, `border-spacing`, `box-sizing`
      if (len === 10 && (css.charCodeAt(ps + 2) | 32) === 120) return (css.charCodeAt(ps + 4) | 32) === 115 && (css.charCodeAt(ps + 5) | 32) === 104;
      if (len === 13 && (css.charCodeAt(ps + 7) | 32) === 114 && (css.charCodeAt(ps + 8) | 32) === 97) return false; // border-radius
      if (len === 12 && ((css.charCodeAt(ps + 7) | 32) === 119 || (css.charCodeAt(ps + 7) | 32) === 115)) return false; // border-width/style
      if (len >= 14 && (css.charCodeAt(ps + 7) | 32) === 99 && (css.charCodeAt(ps + 8) | 32) === 111 && len !== 12) return false; // border-collapse
      if (len === 14 && (css.charCodeAt(ps + 7) | 32) === 115) return false; // border-spacing
      return (css.charCodeAt(ps + 2) | 32) === 114; // 'bor...'
    }
    return c1 === 97 && len >= 10 && len <= 21; // 'ba': background*
  }
  if (c0 === 99) { // 'c': color(5), color-scheme(12), caret-color(11), column-rule(11), column-rule-color(17)
    if (len !== 5 && len !== 11 && len !== 12 && len !== 17) return false;
    const c1 = css.charCodeAt(ps + 1) | 32;
    return c1 === 111 || c1 === 97;
  }
  if (c0 === 119) return len === 5 && (css.charCodeAt(ps + 1) | 32) === 105; // width
  if (c0 === 104) return len === 6 && (css.charCodeAt(ps + 1) | 32) === 101; // height
  if (c0 === 116) return len >= 11 && (css.charCodeAt(ps + 1) | 32) === 101 && (css.charCodeAt(ps + 2) | 32) === 120; // text-*
  if (c0 === 115) return (len === 6 || len === 10 || len === 15) && ((css.charCodeAt(ps + 1) | 32) === 116 || (css.charCodeAt(ps + 1) | 32) === 99); // stroke, stop-color, scrollbar-color
  if (c0 === 102) return (len === 4 && (css.charCodeAt(ps + 1) | 32) === 105) || (len === 11 && (css.charCodeAt(ps + 1) | 32) === 108); // fill, flood-color
  if (c0 === 111) return (len === 7 || len === 13) && (css.charCodeAt(ps + 1) | 32) === 117; // outline, outline-color
  if (c0 === 109) return ((len === 4 || len === 10) && (css.charCodeAt(ps + 1) | 32) === 97 && (css.charCodeAt(ps + 2) | 32) === 115) || (len === 14 && (css.charCodeAt(ps + 1) | 32) === 105 && (css.charCodeAt(ps + 2) | 32) === 120); // mask*, mix-blend-mode
  if (c0 === 112) return len === 11 && (css.charCodeAt(ps + 1) | 32) === 97; // paint-order
  if (c0 === 97) return len === 12 && (css.charCodeAt(ps + 1) | 32) === 99; // accent-color
  if (c0 === 108) return len === 14 && (css.charCodeAt(ps + 1) | 32) === 105; // lighting-color
  if (c0 === 45) return len >= 12; // -webkit-*
  return false;
}
// Inline charCode prefilter for flat rule bodies (no @, /*, ", ', {): rejects layout-only rules with zero regex/slicing.
// Checks first 2-3 lowercased charCodes BEFORE calling indexOf(':') so layout properties skip indexOf(':') completely.
function hasColorPropFast(css, start, end) {
  for (let pos = start; pos < end; ) {
    while (pos < end && (css.charCodeAt(pos) <= 32 || css.charCodeAt(pos) === 59)) pos++;
    if (pos + 2 >= end) return false;
    const raw0 = css.charCodeAt(pos);
    const raw1 = css.charCodeAt(pos + 1);
    let hit = false;
    if (raw0 === 45) hit = raw1 === 45 || (raw1 | 32) === 119; // --* or -webkit-*
    else {
      const c0 = raw0 | 32, c1 = raw1 | 32;
      if (c0 === 98) hit = c1 === 97 || c1 === 111; // background*, border*, box-shadow
      else if (c0 === 99) hit = c1 === 111 || c1 === 97; // color*, caret-color, column-rule*
      else if (c0 === 116) hit = c1 === 101 && (css.charCodeAt(pos + 2) | 32) === 120; // text-*
      else if (c0 === 115) hit = c1 === 116 || c1 === 99; // stroke, stop-color, scrollbar-color
      else if (c0 === 102) hit = c1 === 105 || (c1 === 108 && (css.charCodeAt(pos + 2) | 32) === 111); // fill, flood-color
      else if (c0 === 111) hit = c1 === 117; // outline*
      else if (c0 === 109) hit = (c1 === 97 && (css.charCodeAt(pos + 2) | 32) === 115) || (c1 === 105 && (css.charCodeAt(pos + 2) | 32) === 120); // mask*, mix-blend-mode
      else if (c0 === 112) hit = c1 === 97 && (css.charCodeAt(pos + 2) | 32) === 105; // paint-order
      else if (c0 === 97) hit = c1 === 99; // accent-color
      else if (c0 === 108) hit = c1 === 105 && (css.charCodeAt(pos + 2) | 32) === 103; // lighting-color
    }
    const semi = css.indexOf(';', pos);
    const declEnd = (semi === -1 || semi >= end) ? end : semi;
    if (hit) {
      const colon = css.indexOf(':', pos);
      if (colon !== -1 && colon < declEnd) {
        let pe = colon;
        while (pe > pos && css.charCodeAt(pe - 1) <= 32) pe--;
        if ((raw0 === 45 && raw1 === 45) || maybeScanProp(css, pos, pe)) return true;
      }
    }
    if (declEnd >= end) return false;
    pos = declEnd + 1;
  }
  return false;
}
// Detach V8 SlicedString (>= 13 chars) so cached AST nodes never pin a multi-MB source stylesheet in heap.
export function detachSlice(s) {
  if (s.length < 13) return s;
  let out = '';
  for (let i = 0; i < s.length; i += 12) out += s.slice(i, i + 12);
  return out;
}
export { parseDimFlag };
function hasDimKeyword(css, start, end) {
  const w = css.indexOf('width', start);
  if (w !== -1 && w < end) return true;
  const h = css.indexOf('height', start);
  if (h !== -1 && h < end) return true;
  const W = css.indexOf('WIDTH', start);
  if (W !== -1 && W < end) return true;
  const H = css.indexOf('HEIGHT', start);
  return H !== -1 && H < end;
}
function extractGeometryFlags(rawBody) {
  let flags = 0;
  _dimZeroScratch.w = false;
  _dimZeroScratch.h = false;
  DIM_DECL_RE.lastIndex = 0;
  let m;
  while ((m = DIM_DECL_RE.exec(rawBody)) !== null) {
    const isW = m[1].charCodeAt(0) === 119 || m[1].charCodeAt(0) === 87;
    flags |= parseDimFlag(m[2] + (m[3] || ''), isW, _dimZeroScratch);
  }
  if (_dimZeroScratch.w && _dimZeroScratch.h) flags |= 1;
  return flags;
}
function isAtIdent(cc) {
  return (cc >= 97 && cc <= 122) || (cc >= 65 && cc <= 90) || (cc >= 48 && cc <= 57) || cc === 45 || cc === 95;
}
function skipCommentAndWs(css, i, n) {
  while (i < n) {
    const c = css.charCodeAt(i);
    if (c === 32 || c === 9 || c === 10 || c === 13 || c === 12) i++;
    else if (c === 47 && i + 1 < n && css.charCodeAt(i + 1) === 42) {
      const end = css.indexOf('*/', i + 2);
      if (end === -1) return n;
      i = end + 2;
    } else break;
  }
  return i;
}
function skipBalancedBlock(css, openBrace, n) {
  let depth = 1, i = openBrace + 1;
  while (i < n && depth > 0) {
    const skipped = skipStrOrComment(css, i, n);
    if (skipped !== -1) { i = skipped; continue; }
    const c = css.charCodeAt(i);
    if (c === 123) depth++; else if (c === 125) depth--;
    i++;
  }
  return i;
}
function findSelectorEndSlow(css, start, end) {
  let k = start, paren = 0, bracket = 0;
  while (k < end) {
    const skipped = skipStrOrComment(css, k, end);
    if (skipped !== -1) { k = skipped; continue; }
    const ch = css.charCodeAt(k);
    if (ch === 40) paren++; else if (ch === 41 && paren > 0) paren--;
    else if (ch === 91) bracket++; else if (ch === 93 && bracket > 0) bracket--;
    else if (paren === 0 && bracket === 0 && (ch === 123 || ch === 59 || ch === 125)) break;
    k++;
  }
  return k;
}
export function stripInlineComments(s) {
  if (s.indexOf('/*') === -1) return s;
  let out = '', i = 0, runStart = 0;
  const n = s.length;
  while (i < n) {
    const ch = s.charCodeAt(i);
    if (ch === 34 || ch === 39) {
      if (i > runStart) out += s.slice(runStart, i);
      const start = i++;
      while (i < n) {
        const c = s.charCodeAt(i);
        if (c === 92) { i += 2; continue; }
        i++;
        if (c === ch) break;
      }
      out += s.slice(start, i);
      runStart = i;
      continue;
    }
    if ((ch === 117 || ch === 85) && i + 3 < n &&
        (s.charCodeAt(i + 1) === 114 || s.charCodeAt(i + 1) === 82) &&
        (s.charCodeAt(i + 2) === 108 || s.charCodeAt(i + 2) === 76) &&
        s.charCodeAt(i + 3) === 40) {
      const p = s.charCodeAt(i - 1);
      if (!((p >= 97 && p <= 122) || (p >= 65 && p <= 90) || (p >= 48 && p <= 57) || p === 95 || p === 45)) {
        if (i > runStart) out += s.slice(runStart, i);
        const start = i;
        i += 4;
        while (i < n) {
          const c = s.charCodeAt(i);
          if (c === 34 || c === 39) {
            i++;
            while (i < n) {
              const q = s.charCodeAt(i);
              if (q === 92) { i += 2; continue; }
              i++;
              if (q === c) break;
            }
            continue;
          }
          if (c === 92) { i += 2; continue; }
          i++;
          if (c === 41) break;
        }
        out += s.slice(start, i);
        runStart = i;
        continue;
      }
    }
    if (ch === 47 && i + 1 < n && s.charCodeAt(i + 1) === 42) {
      if (i > runStart) out += s.slice(runStart, i);
      const end = s.indexOf('*/', i + 2);
      if (end === -1) { runStart = n; break; }
      i = end + 2;
      runStart = i;
      continue;
    }
    i++;
  }
  if (runStart < n) out += s.slice(runStart);
  return out;
}
function pushMetaDecl(decls, prop, val, imp) {
  const lv = val.toLowerCase();
  if ((prop === 'background-clip' || prop === '-webkit-background-clip') && lv === 'text') { decls.push([prop, 'text', imp]); return DF_BG_CLIP; }
  if (prop === 'background-repeat' || prop === 'background-position' || prop === 'background-size' || prop === 'background-attachment' || prop === 'background-origin') {
    if (lv && lv !== 'initial') decls.push([prop, val, imp]);
    return 0;
  }
  if (prop === 'paint-order' && lv.indexOf('stroke') !== -1) { decls.push([prop, lv, imp]); return DF_PAINT_ORDER; }
  if (prop === 'color-scheme') { if (lv.indexOf('light') !== -1) decls.push([prop, lv, imp]); return DF_COLOR_SCHEME; }
  if (prop === 'mix-blend-mode' || prop === 'background-blend-mode') { if (isDarkDestructiveBlend(lv)) decls.push([prop, lv, imp]); return DF_BLEND; }
  if ((prop === 'mask' || prop === 'mask-image' || prop === '-webkit-mask' || prop === '-webkit-mask-image') &&
      MASK_ICON_VAL_RE.test(val) && lv.indexOf('gradient(') === -1) { decls.push(['_mask-icon', '1', false]); return DF_MASK; }
  return 0;
}
// Fast C++ Irregexp jump scanner for clean flat CSS segments (skips 100% of layout-only rules in native C++!).
const COLOR_JUMP_RE = /(?:[{;]\s*)(?:color(?:-scheme)?\s*:|background(?:-color|-image|-clip|-blend-mode)?\s*:|border-(?:top|right|bottom|left|block|inline)(?:-(?:start|end))?(?:-color)?\s*:|border(?:-color|-image-source)?\s*:|box-shadow\s*:|text-shadow\s*:|outline(?:-color)?\s*:|fill\s*:|stroke\s*:|paint-order\s*:|column-rule(?:-color)?\s*:|text-decoration(?:-color)?\s*:|text-emphasis(?:-color)?\s*:|scrollbar-color\s*:|caret-color\s*:|accent-color\s*:|stop-color\s*:|flood-color\s*:|lighting-color\s*:|mask(?:-image)?\s*:|mix-blend-mode\s*:|-webkit-(?:text-fill-color|text-stroke|text-stroke-color|box-shadow|tap-highlight-color|background-clip|mask|mask-image)\s*:|--)/gi;
function stripImportant(val) {
  const nve = trimImpEnd(val, 0, val.length);
  return nve !== -1 ? [val.slice(0, nve), true] : [val, false];
}
// Reusable scratch object for parseDimFlag (zero per-block alloc!)
const _dimZeroScratch = { w: false, h: false };
function scanToSemi(css, i, end) {
  let depth = 0, quote = 0;
  for (; i < end; i++) {
    const sc = css.charCodeAt(i);
    if (quote !== 0) {
      if (sc === 92) { i++; continue; }
      if (sc === quote) quote = 0;
    } else if (sc === 92) { i++; continue; }
    else if (sc === 59 && depth === 0) return i;
    else if (sc === 40) depth++;
    else if (sc === 41) { if (depth > 0) depth--; }
    else if (sc === 34 || sc === 39) quote = sc;
  }
  return end;
}
// Single-pass zero-slice flat declaration scanner operating directly on `css[start..end]`.
export function scanFlatBodySlice(css, start, end, makeDecl, flatVal) {
  let decls = null, dFlags = 0, hasVarDef = false, borderSideCount = 0;
  let wStart = -1, wEnd = -1, hStart = -1, hEnd = -1, extraDims = null, pos = start;
  while (pos < end) {
    let ps = pos;
    while (ps < end && css.charCodeAt(ps) <= 32) ps++;
    if (ps >= end) break;
    let colon = -1, semi = end, scan = ps;
    for (; scan < end; scan++) {
      const sc = css.charCodeAt(scan);
      if (sc === 58) { colon = scan; break; }
      if (sc === 59) { semi = scan; break; }
      if (sc === 34 || sc === 39 || sc === 40) break;
    }
    if (colon !== -1) {
      semi = scanToSemi(css, colon + 1, end);
      let pe = colon;
      while (pe > ps && css.charCodeAt(pe - 1) <= 32) pe--;
      if (pe > ps) {
        const c0 = css.charCodeAt(ps);
        const isCustom = c0 === 45 && ps + 1 < pe && css.charCodeAt(ps + 1) === 45;
        let kind = 0;
        let prop = '';
        if (isCustom) {
          prop = css.slice(ps, pe);
        } else if (maybeScanProp(css, ps, pe)) {
          const rawProp = css.slice(ps, pe);
          kind = SCAN_PROP.get(rawProp);
          prop = rawProp;
          if (kind === undefined) {
            for (let u = ps; u < pe; u++) {
              const uc = css.charCodeAt(u);
              if (uc >= 65 && uc <= 90) { prop = rawProp.toLowerCase(); kind = SCAN_PROP.get(prop); break; }
            }
          }
          if (kind === -1) {
            if (wStart === -1) { wStart = colon + 1; wEnd = semi; }
            else { if (!extraDims) extraDims = []; extraDims.push(1, colon + 1, semi); }
          } else if (kind === -2) {
            if (hStart === -1) { hStart = colon + 1; hEnd = semi; }
            else { if (!extraDims) extraDims = []; extraDims.push(0, colon + 1, semi); }
          }
        } else {
          kind = undefined;
        }
        if (isCustom || (kind !== undefined && kind !== -1 && kind !== -2)) {
          let vs = colon + 1;
          let ve = semi;
          while (vs < ve && css.charCodeAt(vs) <= 32) vs++;
          while (ve > vs && css.charCodeAt(ve - 1) <= 32) ve--;
          if (ve > vs) {
            const nve = trimImpEnd(css, vs, ve);
            const imp = nve !== -1;
            if (imp) ve = nve;
            if (ve > vs) {
              const val = css.slice(vs, ve);
              if (isCustom) {
                if (mightBeColorVarValue(val)) {
                  if (!decls) decls = [];
                  hasVarDef = true;
                  decls.push(makeDecl ? makeDecl(prop, val, imp) : [prop, val, imp]);
                }
              } else if (kind > 0) {
                if (!decls) decls = [];
                decls.push(makeDecl ? makeDecl(prop, val, imp) : [prop, val, imp]);
                const df = kind >> 4;
                if (df === DF_BORDER_SIDE && ++borderSideCount >= 2) dFlags |= DF_BORDER_SIDE_MULTI;
                if (val.length >= 4 && val.indexOf('(') !== -1 && (val.indexOf('url(') !== -1 || val.indexOf('URL(') !== -1)) {
                  dFlags |= DF_URL;
                }
                dFlags |= df;
              } else {
                if (!decls) decls = [];
                dFlags |= pushMetaDecl(decls, CANON_PROP.get(prop) || prop, flatVal ? flatVal(val) : val, imp);
              }
            }
          }
        }
      }
    } else if (semi === end && scan < end) {
      semi = scanToSemi(css, scan, end);
    }
    pos = semi + 1;
  }
  if (!decls || decls.length === 0) return null;
  let gFlags = 0;
  if (wStart !== -1 || hStart !== -1) {
    _dimZeroScratch.w = false;
    _dimZeroScratch.h = false;
    if (wStart !== -1) gFlags |= parseDimFlag(css.slice(wStart, wEnd), true, _dimZeroScratch);
    if (hStart !== -1) gFlags |= parseDimFlag(css.slice(hStart, hEnd), false, _dimZeroScratch);
    if (extraDims) {
      for (let e = 0; e < extraDims.length; e += 3) {
        gFlags |= parseDimFlag(css.slice(extraDims[e + 1], extraDims[e + 2]), extraDims[e] === 1, _dimZeroScratch);
      }
    }
    if (_dimZeroScratch.w && _dimZeroScratch.h) gFlags |= 1;
  }
  return { decls, dFlags, gFlags, hasVarDef };
}
export function scanCssText(css, streamHooks = null) {
  const imports = [];
  const layerStatements = [];
  const n = css.length;
  const isLarge = !streamHooks && n >= 16384;
  // Separate value intern table so unique selectors never evict/block repeated declaration values
  const valIntern = isLarge ? new Map() : null;
  const flatVal = (s) => {
    if (!isLarge || s.length < 13) return s;
    let d = valIntern.get(s);
    if (d === undefined) {
      d = detachSlice(s);
      if (valIntern.size < 2048) valIntern.set(d, d);
    }
    return d;
  };
  const flatSel = (s) => (isLarge && s.length >= 13 ? detachSlice(s) : s);
  const makeDecl = (prop, val, imp) => [
    prop.length < 13 ? prop : (CANON_PROP.get(prop) || flatVal(prop)),
    val.length < 13 ? val : flatVal(val),
    imp,
  ];
  let nextQ1 = css.indexOf('"'); if (nextQ1 === -1) nextQ1 = n;
  let nextQ2 = css.indexOf("'"); if (nextQ2 === -1) nextQ2 = n;
  let nextCm = css.indexOf('/*'); if (nextCm === -1) nextCm = n;
  let nextAt = css.indexOf('@'); if (nextAt === -1) nextAt = n;
  let nextCol = -1;
  let nextOpenBrace = -1;
  function peekColorHit(from) {
    if (nextCol < from) { COLOR_JUMP_RE.lastIndex = from; const m = COLOR_JUMP_RE.exec(css); nextCol = m ? m.index : n; }
    return nextCol;
  }
  function hasCommentBefore(from, limit) {
    if (nextCm < from) { const p = css.indexOf('/*', from); nextCm = p === -1 ? n : p; }
    return nextCm < limit;
  }
  function hasAtBefore(from, limit) {
    if (nextAt < from) { const p = css.indexOf('@', from); nextAt = p === -1 ? n : p; }
    return nextAt < limit;
  }
  function hasSpecialBefore(from, limit) {
    if (nextQ1 < from) { const p = css.indexOf('"', from); nextQ1 = p === -1 ? n : p; }
    if (nextQ1 < limit) return true;
    if (nextQ2 < from) { const p = css.indexOf("'", from); nextQ2 = p === -1 ? n : p; }
    if (nextQ2 < limit) return true;
    return hasCommentBefore(from, limit);
  }
  function skipBalancedFast(openBrace, limit) {
    let depth = 1;
    let pos = openBrace + 1;
    let nextO = css.indexOf('{', pos);
    let nextC = css.indexOf('}', pos);
    while (depth > 0) {
      if (nextC === -1 || nextC >= limit) return limit;
      if (nextO !== -1 && nextO < nextC) {
        if (css.charCodeAt(nextO - 1) === 92 || hasSpecialBefore(pos, nextO)) return skipBalancedBlock(css, openBrace, limit);
        depth++;
        pos = nextO + 1;
        nextO = css.indexOf('{', pos);
      } else {
        if (css.charCodeAt(nextC - 1) === 92 || hasSpecialBefore(pos, nextC)) return skipBalancedBlock(css, openBrace, limit);
        depth--;
        pos = nextC + 1;
        if (depth === 0) return pos;
        nextC = css.indexOf('}', pos);
      }
    }
    return pos;
  }
  let _lastBlockFlat = false;
  function skipBlockFast(openBrace, end) {
    const firstClose = css.indexOf('}', openBrace + 1);
    if (firstClose === -1 || firstClose >= end) { _lastBlockFlat = false; return end; }
    if (nextOpenBrace <= openBrace) {
      const b = css.indexOf('{', openBrace + 1);
      nextOpenBrace = b === -1 ? n : b;
    }
    if (nextOpenBrace > firstClose && css.charCodeAt(firstClose - 1) !== 92 && !hasSpecialBefore(openBrace + 1, firstClose)) {
      _lastBlockFlat = true;
      return firstClose + 1;
    }
    _lastBlockFlat = false;
    return skipBalancedBlock(css, openBrace, end);
  }
  function sliceClean(a, b) {
    return stripInlineComments(css.slice(a, b)).trim();
  }
  function findSelEndFast(start, end) {
    if (nextOpenBrace < start) {
      const b = css.indexOf('{', start);
      nextOpenBrace = b === -1 ? n : b;
    }
    const brace = nextOpenBrace;
    if (brace >= end) return end;
    let limit = brace;
    if (brace - start > 96) {
      const semi = css.indexOf(';', start);
      if (semi !== -1 && semi < limit) limit = semi;
      const close = css.indexOf('}', start);
      if (close !== -1 && close < limit) limit = close;
    } else {
      for (let p = start; p < brace; p++) {
        const cc = css.charCodeAt(p);
        if (cc === 59 || cc === 125) { limit = p; break; }
      }
    }
    return css.charCodeAt(limit - 1) !== 92 && !hasSpecialBefore(start, limit) ? limit : findSelectorEndSlow(css, start, end);
  }
  function scanFlatBodyDirect(start, end) {
    return scanFlatBodySlice(css, start, end, makeDecl, flatVal);
  }
  function parseKeyframesBlock(start, end) {
    // Fast prefilter: skip ~95%+ of @keyframes that animate only transform/opacity/layout
    if (!hasSpecialBefore(start, end)) {
      COLOR_JUMP_RE.lastIndex = start;
      const m = COLOR_JUMP_RE.exec(css);
      if (!m || m.index >= end) return null;
    }
    const frames = [];
    let anyColorProp = false;
    let i = start;
    while (i < end) {
      i = skipCommentAndWs(css, i, end);
      if (i >= end) break;
      const c = css.charCodeAt(i);
      if (c === 125) { i++; continue; }
      if (c === 59) { i++; continue; }
      const k = findSelEndFast(i, end);
      if (k >= end || css.charCodeAt(k) !== 123) { i = k + 1; continue; }
      const frameEnd = skipBlockFast(k, end);
      const sel = flatSel(sliceClean(i, k));
      if (sel) {
        const decls = [];
        let p = k + 1;
        const limit = frameEnd - 1;
        while (p < limit) {
          p = skipCommentAndWs(css, p, limit);
          if (p >= limit) break;
          if (css.charCodeAt(p) === 59) { p++; continue; }
          let q = p;
          let colon = -1;
          let paren = 0;
          while (q < limit) {
            const skipped = skipStrOrComment(css, q, limit);
            if (skipped !== -1) { q = skipped; continue; }
            const ch = css.charCodeAt(q);
            if (ch === 40) paren++;
            else if (ch === 41 && paren > 0) paren--;
            else if (paren === 0) {
              if (ch === 58 && colon === -1) colon = q;
              else if (ch === 59) break;
            }
            q++;
          }
          if (colon !== -1 && colon > p) {
            let prop = sliceClean(p, colon);
            if (prop) {
              if (!prop.startsWith('--')) prop = prop.toLowerCase();
              let [val, imp] = stripImportant(sliceClean(colon + 1, q));
              if (val) {
                if (PROP_ROLE.has(prop) || prop === 'text-emphasis') anyColorProp = true;
                decls.push(makeDecl(prop, val, imp));
              }
            }
          }
          p = q + 1;
        }
        if (decls.length > 0) frames.push({ s: sel, d: decls });
      }
      i = frameEnd;
    }
    return anyColorProp && frames.length > 0 ? frames : null;
  }
  function parseBlock(start, end, wrappers = null, out = null) {
    const nodes = streamHooks ? null : [];
    const coal = streamHooks && streamHooks.createCoalescer ? streamHooks.createCoalescer(out) : null;
    let openAtHdr = '';
    let openAtBody = '';
    const flushAt = () => {
      if (coal) coal.flush();
      if (openAtHdr) {
        out.push(`${openAtHdr}{${openAtBody}}`);
        openAtHdr = '';
        openAtBody = '';
      }
    };
    const pushFlat = (rCss) => {
      if (streamHooks._body) {
        if (openAtHdr) { out.push(`${openAtHdr}{${openAtBody}}`); openAtHdr = ''; openAtBody = ''; }
        coal.push(streamHooks._sel, streamHooks._body);
        streamHooks._sel = ''; streamHooks._body = '';
      }
      if (rCss) { flushAt(); out.push(rCss); }
    };
    let i = start;
    while (i < end) {
      // Fast-segment flat scanner: tight indexOf('{')/indexOf('}') loop + inline charCode prefilter
      // between `i` and the next @, /*, ", or '; nested `{` detected inline with zero extra indexOf('{') calls.
      if (nextAt < i) { const p = css.indexOf('@', i); nextAt = p === -1 ? n : p; }
      if (nextCm < i) { const p = css.indexOf('/*', i); nextCm = p === -1 ? n : p; }
      if (nextQ1 < i) { const p = css.indexOf('"', i); nextQ1 = p === -1 ? n : p; }
      if (nextQ2 < i) { const p = css.indexOf("'", i); nextQ2 = p === -1 ? n : p; }
      const segEnd = Math.min(end, nextAt, nextCm, nextQ1, nextQ2);
      let nextO = -1;
      while (i < segEnd) {
        while (i < segEnd && (css.charCodeAt(i) <= 32 || css.charCodeAt(i) === 59 || css.charCodeAt(i) === 125)) i++;
        if (i >= segEnd) break;
        const brace = nextO >= i ? nextO : css.indexOf('{', i);
        if (brace === -1 || brace >= segEnd || (brace > i && css.charCodeAt(brace - 1) === 92)) break;
        const close = css.indexOf('}', i);
        if (close === -1 || close >= segEnd || (close > i && css.charCodeAt(close - 1) === 92)) break;
        if (close < brace) { nextO = brace; i = close + 1; continue; }
        const semi = css.indexOf(';', i);
        if (semi !== -1 && semi < brace) { if (semi > i && css.charCodeAt(semi - 1) === 92) break; nextO = brace; i = semi + 1; continue; }
        const no = css.indexOf('{', brace + 1);
        nextO = no === -1 ? n : no;
        if (nextO < close) break;
        if (close > brace + 1 && hasColorPropFast(css, brace + 1, close)) {
          if (streamHooks) {
            pushFlat(streamHooks.emitFlatRule(css, i, brace, true, brace + 1, close, wrappers));
          } else {
            const flatRes = scanFlatBodyDirect(brace + 1, close);
            const selector = flatRes ? flatSel(css.slice(i, brace).trim()) : '';
            if (selector) {
              const node = { t: 'r', s: selector, d: flatRes.decls };
              if (flatRes.dFlags) node.f = flatRes.dFlags;
              if (flatRes.gFlags) node.g = flatRes.gFlags;
              nodes.push(node);
            }
          }
        }
        i = close + 1;
      }
      if (i >= end) break;
      i = skipCommentAndWs(css, i, end);
      if (i >= end) break;
      const c = css.charCodeAt(i);
      if (c === 125) { i++; continue; }
      if (c === 59) { i++; continue; }
      if (c === 64) {
        let j = i + 1;
        while (j < end && isAtIdent(css.charCodeAt(j))) j++;
        const name = css.slice(i + 1, j).toLowerCase();
        let k = j;
        let paren = 0;
        while (k < end) {
          const skipped = skipStrOrComment(css, k, end);
          if (skipped !== -1) { k = skipped; continue; }
          const ch = css.charCodeAt(k);
          if (ch === 40) paren++;
          else if (ch === 41 && paren > 0) paren--;
          else if (paren === 0 && (ch === 59 || ch === 123)) break;
          k++;
        }
        const prelude = flatVal(stripInlineComments(css.slice(j, k)).trim());
        if (k >= end || css.charCodeAt(k) === 59) {
          if (name === 'import') {
            const m = prelude.match(/^(?:url\(\s*)?(?:["']([^"']+)["']|([^)"'\s]+))\s*\)?(.*)$/i);
            if (m) {
              const url = (m[1] || m[2] || '').trim();
              const rest = (m[3] || '').trim();
              if (url && stripPrintFromMedia(rest) !== null) imports.push({ url, media: rest });
            }
          } else if (name === 'layer' && prelude) {
            layerStatements.push(`@layer ${prelude};`);
          }
          i = k + 1;
          continue;
        }
        const blockEnd = skipBalancedFast(k, end);
        if (name === 'property') {
          if (prelude.startsWith('--')) {
            const ivm = stripInlineComments(css.slice(k + 1, blockEnd - 1)).match(/(?:^|;)\s*initial-value\s*:\s*([^;]+)/i);
            const iv = ivm ? flatVal(ivm[1].trim()) : '';
            if (iv && mightBeColorVarValue(iv)) {
              if (streamHooks) streamHooks.onProperty(prelude, iv, wrappers);
              else nodes.push({ t: 'p', n: prelude, v: iv });
            }
          }
          i = blockEnd;
          continue;
        }
        if (SKIP_AT_BLOCKS.has(name)) { i = blockEnd; continue; }
        let effPrelude = name === 'media' ? stripPrintFromMedia(prelude) : prelude;
        if (name === 'media' && (effPrelude === null || (streamHooks && (isPrefersDarkMedia(effPrelude) || (streamHooks.skipForcedColors && isForcedColorsOnlyMedia(effPrelude)))))) { i = blockEnd; continue; }
        if (name === 'scope' && !effPrelude && streamHooks) {
          if (streamHooks.scopeAttr) effPrelude = `([${streamHooks.scopeAttr}])`;
          else { i = blockEnd; continue; }
        }
        if (KEYFRAMES_AT_BLOCKS.has(name)) {
          if (prelude) {
            const kfFrames = parseKeyframesBlock(k + 1, blockEnd - 1);
            if (kfFrames) {
              if (streamHooks) {
                const kfCss = streamHooks.emitKeyframes(`@${name} ${prelude}`, kfFrames);
                if (kfCss) { flushAt(); out.push(kfCss); }
              } else nodes.push({ t: 'k', h: `@${name} ${prelude}`, c: kfFrames });
            }
          }
          i = blockEnd; continue;
        }
        if (WRAP_AT_BLOCKS.has(name)) {
          if (peekColorHit(k) >= blockEnd && !hasCommentBefore(k, blockEnd) && !hasAtBefore(k + 1, blockEnd)) { i = blockEnd; continue; }
          const h = effPrelude ? `@${name} ${effPrelude}` : `@${name}`;
          if (streamHooks) {
            const innerOut = [];
            parseBlock(k + 1, blockEnd - 1, [...wrappers, h], innerOut);
            if (innerOut.length > 0) {
              const innerCss = innerOut.length === 1 ? innerOut[0] : innerOut.join('');
              if (h === openAtHdr && h !== '@layer') openAtBody += innerCss;
              else { flushAt(); openAtHdr = h; openAtBody = innerCss; }
            }
          } else {
            const inner = parseBlock(k + 1, blockEnd - 1);
            if (inner.length > 0) nodes.push({ t: 'a', name, prelude: effPrelude, h, c: inner });
          }
        }
        i = blockEnd;
        continue;
      }
      const k = findSelEndFast(i, end);
      if (k >= end || css.charCodeAt(k) !== 123) {
        i = k + 1;
        continue;
      }
      const noCmInSel = !hasCommentBefore(i, k);
      const blockEnd = skipBlockFast(k, end);
      const bodyStart = k + 1;
      const bodyEnd = blockEnd - 1;
      if (bodyEnd > bodyStart) {
        let isFlat = _lastBlockFlat;
        if (!isFlat) {
          const nextBrace = css.indexOf('{', bodyStart);
          isFlat = (nextBrace === -1 || nextBrace >= bodyEnd) && !hasCommentBefore(k, bodyEnd);
        }
        if (isFlat) {
          if (peekColorHit(k) >= bodyEnd) {
            i = blockEnd;
            continue;
          }
          if (!hasAtBefore(bodyStart, bodyEnd)) {
            if (streamHooks) {
              pushFlat(streamHooks.emitFlatRule(css, i, k, noCmInSel, bodyStart, bodyEnd, wrappers));
            } else {
              const flatRes = scanFlatBodyDirect(bodyStart, bodyEnd);
              if (flatRes) {
                const selector = flatSel(sliceClean(i, k));
                if (selector) {
                  const node = { t: 'r', s: selector, d: flatRes.decls };
                  if (flatRes.dFlags) node.f = flatRes.dFlags;
                  if (flatRes.gFlags) node.g = flatRes.gFlags;
                  nodes.push(node);
                }
              }
            }
            i = blockEnd;
            continue;
          }
        }
        const parsed = parseStyleBody(bodyStart, bodyEnd);
        if (parsed.decls.length > 0 || (parsed.children && parsed.children.length > 0)) {
          const selector = flatSel(sliceClean(i, k));
          if (selector) {
            if (streamHooks) {
              const rCss = streamHooks.emitParsedRule(selector, parsed, wrappers);
              if (rCss) { flushAt(); out.push(rCss); }
            } else {
              const node = { t: 'r', s: selector, d: parsed.decls };
              if (parsed.dFlags) node.f = parsed.dFlags;
              if (parsed.gFlags) node.g = parsed.gFlags;
              if (parsed.children && parsed.children.length > 0) node.c = parsed.children;
              nodes.push(node);
            }
          }
        }
      }
      i = blockEnd;
    }
    if (streamHooks) flushAt();
    return nodes;
  }
  function parseStyleBody(start, end) {
    const decls = [];
    let children = null;
    let dFlags = 0;
    let borderSideCount = 0;
    let i = start;
    while (i < end) {
      i = skipCommentAndWs(css, i, end);
      if (i >= end) break;
      const c = css.charCodeAt(i);
      if (c === 59) { i++; continue; }
      if (c === 64) {
        let j = i + 1;
        while (j < end && isAtIdent(css.charCodeAt(j))) j++;
        const name = css.slice(i + 1, j).toLowerCase();
        let k = j;
        let paren = 0;
        while (k < end) {
          const skipped = skipStrOrComment(css, k, end);
          if (skipped !== -1) { k = skipped; continue; }
          const ch = css.charCodeAt(k);
          if (ch === 40) paren++;
          else if (ch === 41 && paren > 0) paren--;
          else if (paren === 0 && (ch === 123 || ch === 59)) break;
          k++;
        }
        if (k < end && css.charCodeAt(k) === 123) {
          const blockEnd = skipBalancedFast(k, end);
          const prelude = flatVal(stripInlineComments(css.slice(j, k)).trim());
          const effPrelude = name === 'media' ? stripPrintFromMedia(prelude) : prelude;
          if (effPrelude !== null && WRAP_AT_BLOCKS.has(name)) {
            const sub = parseStyleBody(k + 1, blockEnd - 1);
            const subNodes = [];
            if (sub.decls.length > 0) subNodes.push({ t: 'd', d: sub.decls, f: sub.dFlags });
            if (sub.children) subNodes.push(...sub.children);
            if (subNodes.length > 0) {
              if (!children) children = [];
              children.push({ t: 'a', name, prelude: effPrelude, h: effPrelude ? `@${name} ${effPrelude}` : `@${name}`, c: subNodes });
            }
          }
          i = blockEnd;
          continue;
        }
        i = k + 1;
        continue;
      }
      let k = i;
      let colon = -1;
      let paren = 0;
      let bracket = 0;
      while (k < end) {
        const skipped = skipStrOrComment(css, k, end);
        if (skipped !== -1) { k = skipped; continue; }
        const ch = css.charCodeAt(k);
        if (ch === 40) paren++;
        else if (ch === 41 && paren > 0) paren--;
        else if (ch === 91) bracket++;
        else if (ch === 93 && bracket > 0) bracket--;
        else if (paren === 0 && bracket === 0) {
          if (ch === 58 && colon === -1) colon = k;
          else if (ch === 59 || ch === 123) break;
        }
        k++;
      }
      if (k < end && css.charCodeAt(k) === 123) {
        const subSel = flatSel(stripInlineComments(css.slice(i, k)).trim());
        const blockEnd = skipBalancedFast(k, end);
        if (subSel) {
          const sub = parseStyleBody(k + 1, blockEnd - 1);
          if (sub.decls.length > 0 || (sub.children && sub.children.length > 0)) {
            if (!children) children = [];
            const node = { t: 'r', s: subSel, d: sub.decls };
            if (sub.dFlags) node.f = sub.dFlags;
            if (sub.gFlags) node.g = sub.gFlags;
            if (sub.children && sub.children.length > 0) node.c = sub.children;
            children.push(node);
          }
        }
        i = blockEnd; continue;
      }
      if (colon !== -1 && colon > i) {
        const rawProp = stripInlineComments(css.slice(i, colon)).trim();
        const isCustom = rawProp.charCodeAt(0) === 45 && rawProp.charCodeAt(1) === 45;
        const prop = isCustom ? rawProp : rawProp.toLowerCase();
        const kind = isCustom ? 0 : SCAN_PROP.get(prop);
        if (isCustom || (kind !== undefined && kind !== -1 && kind !== -2)) {
          let [val, imp] = stripImportant(stripInlineComments(css.slice(colon + 1, k)).trim());
          if (kind === -3) {
            dFlags |= pushMetaDecl(decls, CANON_PROP.get(prop) || prop, flatVal(val), imp);
          } else if (val && (!isCustom || mightBeColorVarValue(val))) {
            decls.push(makeDecl(prop, val, imp));
            if (!isCustom) {
              const df = kind >> 4;
              if (df === DF_BORDER_SIDE && ++borderSideCount >= 2) dFlags |= DF_BORDER_SIDE_MULTI;
              dFlags |= df;
            }
          }
        }
      }
      i = k + 1;
    }
    const gFlags = (decls.length > 0 && hasDimKeyword(css, start, end)) ? extractGeometryFlags(css.slice(start, end)) : 0;
    return { decls, children, dFlags, gFlags };
  }
  if (streamHooks) { const out = []; parseBlock(0, n, [], out); return { imports, layerStatements, css: out.join('') }; }
  return { imports, layerStatements, nodes: parseBlock(0, n) };
}
