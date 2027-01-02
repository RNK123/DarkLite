// Shared flat-body CSS scanning primitives, feature flags, and comment stripping
// extracted from css-text-parser.js (zero circular deps, zero mutable global regexes).
import { PROP_ROLE } from './constants.js';
import { mightBeColorVarValue } from './css-value.js';
import { parseDimFlag, MASK_ICON_VAL_RE, trimImpEnd } from './sheet-decl.js';
import { isDarkDestructiveBlend } from './sheet-blend.js';

export const DF_BG_CLIP = 1, DF_MASK = 2, DF_SHADOW = 4, DF_PAINT_ORDER = 8, DF_STROKE = 16;
export const DF_FILL = 32, DF_BORDER_SIDE = 64, DF_BORDER_FULL = 128, DF_BORDER_COLOR = 256, DF_BG = 512, DF_BORDER_SIDE_MULTI = 1024;
export const DF_COLOR_SCHEME = 2048, DF_URL = 4096, DF_BLEND = 8192, DF_BG_IMG = 16384;

export const COLOR_JUMP_SRC = '(?:[{;]\\s*)(?:color(?:-scheme)?\\s*:|background(?:-color|-image|-clip|-blend-mode)?\\s*:|border-(?:top|right|bottom|left|block|inline)(?:-(?:start|end))?(?:-color)?\\s*:|border(?:-color|-image-source)?\\s*:|box-shadow\\s*:|text-shadow\\s*:|outline(?:-color)?\\s*:|fill\\s*:|stroke\\s*:|paint-order\\s*:|column-rule(?:-color)?\\s*:|text-decoration(?:-color)?\\s*:|text-emphasis(?:-color)?\\s*:|scrollbar-color\\s*:|caret-color\\s*:|accent-color\\s*:|stop-color\\s*:|flood-color\\s*:|lighting-color\\s*:|mask(?:-image)?\\s*:|mix-blend-mode\\s*:|-webkit-(?:text-fill-color|text-stroke|text-stroke-color|box-shadow|tap-highlight-color|background-clip|mask|mask-image)\\s*:|--)';
const DIM_DECL_RE = /(?:^|[;{\s])(width|height)\s*:\s*([+-]?(?:\d+\.?\d*|\.\d+))(px|rem|em|vw|vh|%)?\s*(?:;|!important|\s|$)/gi;

export const SCAN_PROP = new Map();
export const CANON_PROP = new Map();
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

export function skipStrOrComment(css, q, limit) {
  const ch = css.charCodeAt(q);
  if (ch === 92) return q + 2 <= limit ? q + 2 : limit;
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

export function isAtIdent(cc) {
  return (cc >= 97 && cc <= 122) || (cc >= 65 && cc <= 90) || (cc >= 48 && cc <= 57) || cc === 45 || cc === 95;
}

export function skipCommentAndWs(css, i, n) {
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

export function skipBalancedBlock(css, openBrace, n) {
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

export function findSelectorEndSlow(css, start, end) {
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

export function detachSlice(s) {
  if (s.length < 13) return s;
  let out = '';
  for (let i = 0; i < s.length; i += 12) out += s.slice(i, i + 12);
  return out;
}

export function stripImportant(val) {
  const nve = trimImpEnd(val, 0, val.length);
  return nve !== -1 ? [val.slice(0, nve), true] : [val, false];
}

export function hasDimKeyword(css, start, end) {
  const w = css.indexOf('width', start);
  if (w !== -1 && w < end) return true;
  const h = css.indexOf('height', start);
  if (h !== -1 && h < end) return true;
  const W = css.indexOf('WIDTH', start);
  if (W !== -1 && W < end) return true;
  const H = css.indexOf('HEIGHT', start);
  return H !== -1 && H < end;
}

const _geomZero = { w: false, h: false };
export function extractGeometryFlags(rawBody) {
  let flags = 0;
  _geomZero.w = false;
  _geomZero.h = false;
  DIM_DECL_RE.lastIndex = 0;
  let m;
  while ((m = DIM_DECL_RE.exec(rawBody)) !== null) {
    const isW = m[1].charCodeAt(0) === 119 || m[1].charCodeAt(0) === 87;
    flags |= parseDimFlag(m[2] + (m[3] || ''), isW, _geomZero);
  }
  if (_geomZero.w && _geomZero.h) flags |= 1;
  return flags;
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

export function pushMetaDecl(decls, prop, val, imp) {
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

function maybeScanProp(css, ps, pe) {
  const len = pe - ps;
  if (len < 4) return false;
  const c0 = css.charCodeAt(ps) | 32;
  if (c0 === 98) {
    if (len < 6) return false;
    const c1 = css.charCodeAt(ps + 1) | 32;
    if (c1 === 111) {
      if (len === 10 && (css.charCodeAt(ps + 2) | 32) === 120) return (css.charCodeAt(ps + 4) | 32) === 115 && (css.charCodeAt(ps + 5) | 32) === 104;
      if (len === 13 && (css.charCodeAt(ps + 7) | 32) === 114 && (css.charCodeAt(ps + 8) | 32) === 97) return false;
      if (len === 12 && ((css.charCodeAt(ps + 7) | 32) === 119 || (css.charCodeAt(ps + 7) | 32) === 115)) return false;
      if (len >= 14 && (css.charCodeAt(ps + 7) | 32) === 99 && (css.charCodeAt(ps + 8) | 32) === 111 && len !== 12) return false;
      if (len === 14 && (css.charCodeAt(ps + 7) | 32) === 115) return false;
      return (css.charCodeAt(ps + 2) | 32) === 114;
    }
    return c1 === 97 && len >= 10 && len <= 21;
  }
  if (c0 === 99) {
    if (len !== 5 && len !== 11 && len !== 12 && len !== 17) return false;
    const c1 = css.charCodeAt(ps + 1) | 32;
    return c1 === 111 || c1 === 97;
  }
  if (c0 === 119) return len === 5 && (css.charCodeAt(ps + 1) | 32) === 105;
  if (c0 === 104) return len === 6 && (css.charCodeAt(ps + 1) | 32) === 101;
  if (c0 === 116) return len >= 11 && (css.charCodeAt(ps + 1) | 32) === 101 && (css.charCodeAt(ps + 2) | 32) === 120;
  if (c0 === 115) return (len === 6 || len === 10 || len === 15) && ((css.charCodeAt(ps + 1) | 32) === 116 || (css.charCodeAt(ps + 1) | 32) === 99);
  if (c0 === 102) return (len === 4 && (css.charCodeAt(ps + 1) | 32) === 105) || (len === 11 && (css.charCodeAt(ps + 1) | 32) === 108);
  if (c0 === 111) return (len === 7 || len === 13) && (css.charCodeAt(ps + 1) | 32) === 117;
  if (c0 === 109) return ((len === 4 || len === 10) && (css.charCodeAt(ps + 1) | 32) === 97 && (css.charCodeAt(ps + 2) | 32) === 115) || (len === 14 && (css.charCodeAt(ps + 1) | 32) === 105 && (css.charCodeAt(ps + 2) | 32) === 120);
  if (c0 === 112) return len === 11 && (css.charCodeAt(ps + 1) | 32) === 97;
  if (c0 === 97) return len === 12 && (css.charCodeAt(ps + 1) | 32) === 99;
  if (c0 === 108) return len === 14 && (css.charCodeAt(ps + 1) | 32) === 105;
  if (c0 === 45) return len >= 12;
  return false;
}

export function hasColorPropFast(css, start, end) {
  let pos = start;
  while (pos < end) {
    let raw0 = 0;
    while (pos < end) {
      raw0 = css.charCodeAt(pos);
      if (raw0 > 32 && raw0 !== 59) break;
      pos++;
    }
    if (pos + 2 >= end) return false;
    const raw1 = css.charCodeAt(pos + 1);
    let hit = false;
    if (raw0 === 45) hit = raw1 === 45 || (raw1 | 32) === 119;
    else {
      const c0 = raw0 | 32, c1 = raw1 | 32;
      if (c0 === 98) hit = c1 === 97 || c1 === 111;
      else if (c0 === 99) hit = c1 === 111 || c1 === 97;
      else if (c0 === 116) hit = c1 === 101 && (css.charCodeAt(pos + 2) | 32) === 120;
      else if (c0 === 115) hit = c1 === 116 || c1 === 99;
      else if (c0 === 102) hit = c1 === 105 || (c1 === 108 && (css.charCodeAt(pos + 2) | 32) === 111);
      else if (c0 === 111) hit = c1 === 117;
      else if (c0 === 109) hit = (c1 === 97 && (css.charCodeAt(pos + 2) | 32) === 115) || (c1 === 105 && (css.charCodeAt(pos + 2) | 32) === 120);
      else if (c0 === 112) hit = c1 === 97 && (css.charCodeAt(pos + 2) | 32) === 105;
      else if (c0 === 97) hit = c1 === 99;
      else if (c0 === 108) hit = c1 === 105 && (css.charCodeAt(pos + 2) | 32) === 103;
    }
    if (hit) {
      let colon = -1, declEnd = end;
      for (let p = pos + 2; p < end; p++) {
        const ch = css.charCodeAt(p);
        if (ch === 58) { colon = p; break; }
        if (ch === 59) { declEnd = p; break; }
      }
      if (colon !== -1) {
        let pe = colon;
        while (pe > pos && css.charCodeAt(pe - 1) <= 32) pe--;
        if ((raw0 === 45 && raw1 === 45) || maybeScanProp(css, pos, pe)) return true;
        declEnd = css.indexOf(';', colon + 1);
        if (declEnd === -1 || declEnd >= end) return false;
      }
      if (declEnd >= end) return false;
      pos = declEnd + 1;
      continue;
    }
    const semi = css.indexOf(';', pos);
    if (semi === -1 || semi >= end) return false;
    pos = semi + 1;
  }
  return false;
}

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
    const zero = { w: false, h: false };
    if (wStart !== -1) gFlags |= parseDimFlag(css.slice(wStart, wEnd), true, zero);
    if (hStart !== -1) gFlags |= parseDimFlag(css.slice(hStart, hEnd), false, zero);
    if (extraDims) {
      for (let e = 0; e < extraDims.length; e += 3) {
        gFlags |= parseDimFlag(css.slice(extraDims[e + 1], extraDims[e + 2]), extraDims[e] === 1, zero);
      }
    }
    if (zero.w && zero.h) gFlags |= 1;
  }
  return { decls, dFlags, gFlags, hasVarDef };
}
