// Single-pass zero-AST streaming CSS text scanner for cross-origin & large inline stylesheets.
// Strips comments on the fly, skips @font-face/@keyframes/@property/@page/@media print,
// preserves @media/@supports/@container/@layer/@scope wrappers and CSS nesting,
// and computes geometry & special-property bitmasks inline in a single O(1) Map lookup per declaration.

import { PROP_ROLE } from './constants.js';
import { mightBeColorVarValue } from './css-value.js';

const SKIP_AT_BLOCKS = new Set([
  'font-face', 'keyframes', '-webkit-keyframes', '-moz-keyframes',
  'page', 'counter-style', 'font-feature-values', 'font-palette-values',
  'property', 'position-try', 'view-transition',
]);

const WRAP_AT_BLOCKS = new Set([
  'media', 'supports', 'container', 'layer', 'scope', 'starting-style', 'document', '-moz-document',
]);

// Native Irregexp prefilter: skips ~75% of layout-only CSS blocks without scanning declarations!
const MAYBE_COLOR_BLOCK_RE = /(?:color|background|border|shadow|outline|fill|stroke|column-rule|text-decoration|text-emphasis|scrollbar|caret|accent|stop-|flood-|lighting-|--|\{)/i;
const DIM_DECL_RE = /(?:^|[;{\s])(width|height)\s*:\s*([+-]?(?:\d+\.?\d*|\.\d+))(px|rem|em|vw|vh|%)?\s*(?:;|!important|\s|$)/gi;
const SINGLE_DIM_RE = /^([+-]?(?:\d+\.?\d*|\.\d+))(px|rem|em|vw|vh|%)?$/i;
const MASK_ICON_VAL_RE = /\b(?:url|var)\(/i;
const PRINT_MEDIA_RE = /^(?:only\s+)?print\b/i;

// Declaration feature bitmask shared with sheet-engine.js
export const DF_BG_CLIP = 1;
export const DF_MASK = 2;
export const DF_SHADOW = 4;
export const DF_PAINT_ORDER = 8;
export const DF_STROKE = 16;
export const DF_FILL = 32;
export const DF_BORDER_SIDE = 64;
export const DF_BORDER_FULL = 128;
export const DF_BORDER_COLOR = 256;
export const DF_BG = 512;

// Unified O(1) property lookup table for flat scanner:
// positive = color decl (bits >> 4 = DF_* flag), -1 = width, -2 = height, -3 = meta prop
const SCAN_PROP = new Map();
const CANON_PROP = new Map();
for (const prop of PROP_ROLE.keys()) {
  let df = 0;
  if (prop === 'background' || prop === 'background-color') df = DF_BG;
  else if (prop === 'box-shadow' || prop === '-webkit-box-shadow') df = DF_SHADOW;
  else if (prop === 'stroke') df = DF_STROKE;
  else if (prop === 'fill') df = DF_FILL;
  else if (prop === 'border') df = DF_BORDER_FULL;
  else if (prop === 'border-color') df = DF_BORDER_COLOR;
  else if (prop === 'border-top' || prop === 'border-right' || prop === 'border-bottom' || prop === 'border-left' ||
           prop === 'border-top-color' || prop === 'border-right-color' || prop === 'border-bottom-color' || prop === 'border-left-color') {
    df = DF_BORDER_SIDE;
  }
  SCAN_PROP.set(prop, (df << 4) | 1);
  CANON_PROP.set(prop, prop);
}
SCAN_PROP.set('text-emphasis', 1);
CANON_PROP.set('text-emphasis', 'text-emphasis');
SCAN_PROP.set('width', -1);
SCAN_PROP.set('height', -2);
for (const mp of ['background-clip', '-webkit-background-clip', 'paint-order', 'color-scheme', 'mask', 'mask-image', '-webkit-mask', '-webkit-mask-image']) {
  SCAN_PROP.set(mp, -3);
  CANON_PROP.set(mp, mp);
}

// Detach V8 SlicedString (>= 13 chars) so cached AST nodes never pin a multi-MB source stylesheet in heap.
function detachSlice(s) {
  if (s.length < 13) return s;
  let out = '';
  for (let i = 0; i < s.length; i += 12) out += s.slice(i, i + 12);
  return out;
}

// Geometry hint bitmask shared with sheet-engine.js:
// 1=zero-box, 2=thin-h(0.5..4.5px), 4=thin-w(0.5..4.5px), 8=small-w(<=44px), 16=small-h(<=44px), 32=wide-w(>48px), 64=tall-h(>48px)
export function parseDimFlag(raw, isW, zeroState) {
  if (!raw) return 0;
  const m = SINGLE_DIM_RE.exec(raw.trim());
  if (!m) return 0;
  const num = parseFloat(m[1]);
  const u = m[2] ? m[2].toLowerCase() : '';
  if (u === '%') {
    if (num === 0) { if (isW) zeroState.w = true; else zeroState.h = true; }
    return 0;
  }
  if (u === 'vw' || u === 'vh') {
    return num > 0 ? (isW ? 32 : 64) : 0;
  }
  const px = (u === 'rem' || u === 'em') ? num * 16 : num;
  if (isW) {
    if (px === 0) { zeroState.w = true; return 0; }
    if (px > 0 && px <= 4.5) return 4 | 8;
    if (px > 0 && px <= 44) return 8;
    if (px > 48) return 32;
  } else {
    if (px === 0) { zeroState.h = true; return 0; }
    if (px > 0 && px <= 4.5) return 2 | 16;
    if (px > 0 && px <= 44) return 16;
    if (px > 48) return 64;
  }
  return 0;
}

function extractGeometryFlags(rawBody) {
  if (rawBody.indexOf('width') === -1 && rawBody.indexOf('height') === -1 &&
      rawBody.indexOf('WIDTH') === -1 && rawBody.indexOf('HEIGHT') === -1) {
    return 0;
  }
  let flags = 0;
  const zero = { w: false, h: false };
  DIM_DECL_RE.lastIndex = 0;
  let m;
  while ((m = DIM_DECL_RE.exec(rawBody)) !== null) {
    const isW = m[1].charCodeAt(0) === 119 || m[1].charCodeAt(0) === 87;
    const num = parseFloat(m[2]);
    const unit = m[3] ? m[3].toLowerCase() : '';
    if (unit === '%') {
      if (num === 0) { if (isW) zero.w = true; else zero.h = true; }
      continue;
    }
    if (unit === 'vw' || unit === 'vh') {
      if (num > 0) flags |= isW ? 32 : 64;
      continue;
    }
    const px = (unit === 'rem' || unit === 'em') ? num * 16 : num;
    if (isW) {
      if (px === 0) zero.w = true;
      else if (px > 0 && px <= 4.5) flags |= 4 | 8;
      else if (px > 0 && px <= 44) flags |= 8;
      else if (px > 48) flags |= 32;
    } else {
      if (px === 0) zero.h = true;
      else if (px > 0 && px <= 4.5) flags |= 2 | 16;
      else if (px > 0 && px <= 44) flags |= 16;
      else if (px > 48) flags |= 64;
    }
  }
  if (zero.w && zero.h) flags |= 1;
  return flags;
}

function isAtIdent(cc) {
  return (cc >= 97 && cc <= 122) || (cc >= 65 && cc <= 90) || (cc >= 48 && cc <= 57) || cc === 45 || cc === 95;
}

function skipCommentAndWs(css, i, n) {
  while (i < n) {
    const c = css.charCodeAt(i);
    if (c === 32 || c === 9 || c === 10 || c === 13 || c === 12) {
      i++;
    } else if (c === 47 && i + 1 < n && css.charCodeAt(i + 1) === 42) {
      const end = css.indexOf('*/', i + 2);
      if (end === -1) return n;
      i = end + 2;
    } else {
      break;
    }
  }
  return i;
}

function skipBalancedBlock(css, openBrace, n) {
  let depth = 1;
  let i = openBrace + 1;
  while (i < n && depth > 0) {
    const c = css.charCodeAt(i);
    if (c === 34 || c === 39) {
      const q = c;
      i++;
      while (i < n) {
        if (css.charCodeAt(i) === 92) i += 2;
        else if (css.charCodeAt(i) === q) { i++; break; }
        else i++;
      }
      continue;
    }
    if (c === 47 && i + 1 < n && css.charCodeAt(i + 1) === 42) {
      const end = css.indexOf('*/', i + 2);
      if (end === -1) return n;
      i = end + 2;
      continue;
    }
    if (c === 123) depth++;
    else if (c === 125) depth--;
    i++;
  }
  return i;
}

function findSelectorEndSlow(css, start, end) {
  let k = start;
  let paren = 0;
  let bracket = 0;
  while (k < end) {
    const ch = css.charCodeAt(k);
    if (ch === 34 || ch === 39) {
      const q = ch; k++;
      while (k < end) {
        if (css.charCodeAt(k) === 92) k += 2;
        else if (css.charCodeAt(k) === q) { k++; break; }
        else k++;
      }
      continue;
    }
    if (ch === 47 && k + 1 < end && css.charCodeAt(k + 1) === 42) {
      const ce = css.indexOf('*/', k + 2);
      k = ce === -1 ? end : ce + 2;
      continue;
    }
    if (ch === 40) paren++;
    else if (ch === 41 && paren > 0) paren--;
    else if (ch === 91) bracket++;
    else if (ch === 93 && bracket > 0) bracket--;
    else if (paren === 0 && bracket === 0 && (ch === 123 || ch === 59 || ch === 125)) break;
    k++;
  }
  return k;
}

function stripInlineComments(s) {
  if (s.indexOf('/*') === -1) return s;
  let out = '';
  let i = 0;
  const n = s.length;
  while (i < n) {
    const idx = s.indexOf('/*', i);
    if (idx === -1) { out += s.slice(i); break; }
    out += s.slice(i, idx);
    const end = s.indexOf('*/', idx + 2);
    if (end === -1) break;
    i = end + 2;
  }
  return out;
}

function pushMetaDecl(decls, prop, val, imp) {
  const lv = val.toLowerCase();
  if ((prop === 'background-clip' || prop === '-webkit-background-clip') && lv === 'text') {
    decls.push([prop, 'text', imp]);
    return DF_BG_CLIP;
  }
  if (prop === 'paint-order' && lv.indexOf('stroke') !== -1) {
    decls.push([prop, lv, imp]);
    return DF_PAINT_ORDER;
  }
  if (prop === 'color-scheme' && lv.indexOf('light') !== -1) {
    decls.push([prop, lv, imp]);
    return 0;
  }
  if ((prop === 'mask' || prop === 'mask-image' || prop === '-webkit-mask' || prop === '-webkit-mask-image') &&
      MASK_ICON_VAL_RE.test(val) && lv.indexOf('gradient(') === -1) {
    decls.push(['_mask-icon', '1', false]);
    return DF_MASK;
  }
  return 0;
}

export function scanCssText(css) {
  const imports = [];
  const layerStatements = [];
  const n = css.length;
  const isLarge = n >= 16384;
  const strIntern = isLarge ? new Map() : null;

  const flat = (s) => {
    if (!isLarge || s.length < 13) return s;
    let d = strIntern.get(s);
    if (d === undefined) {
      d = detachSlice(s);
      if (strIntern.size < 2048) strIntern.set(d, d);
    }
    return d;
  };

  const makeDecl = (prop, val, imp) => [
    prop.length < 13 ? prop : (CANON_PROP.get(prop) || flat(prop)),
    val.length < 13 ? val : flat(val),
    imp,
  ];

  let nextQ1 = css.indexOf('"');
  let nextQ2 = css.indexOf("'");
  let nextCm = css.indexOf('/*');
  if (nextQ1 === -1) nextQ1 = n;
  if (nextQ2 === -1) nextQ2 = n;
  if (nextCm === -1) nextCm = n;

  function hasSpecialBefore(from, limit) {
    if (nextQ1 < from) { const p = css.indexOf('"', from); nextQ1 = p === -1 ? n : p; }
    if (nextQ1 < limit) return true;
    if (nextQ2 < from) { const p = css.indexOf("'", from); nextQ2 = p === -1 ? n : p; }
    if (nextQ2 < limit) return true;
    if (nextCm < from) { const p = css.indexOf('/*', from); nextCm = p === -1 ? n : p; }
    return nextCm < limit;
  }

  function skipBlockFast(openBrace, end) {
    const firstClose = css.indexOf('}', openBrace + 1);
    if (firstClose === -1 || firstClose >= end) return end;
    const nextOpen = css.indexOf('{', openBrace + 1);
    if ((nextOpen === -1 || nextOpen > firstClose) && !hasSpecialBefore(openBrace + 1, firstClose)) {
      return firstClose + 1;
    }
    return skipBalancedBlock(css, openBrace, end);
  }

  function sliceClean(a, b) {
    return nextCm >= b ? css.slice(a, b).trim() : stripInlineComments(css.slice(a, b)).trim();
  }

  function findSelEndFast(start, end) {
    const brace = css.indexOf('{', start);
    if (brace === -1 || brace >= end) return end;
    let limit = brace;
    if (brace - start > 64) {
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
    if (!hasSpecialBefore(start, limit)) return limit;
    return findSelectorEndSlow(css, start, end);
  }

  function parseBlock(start, end) {
    const nodes = [];
    let i = start;

    while (i < end) {
      i = skipCommentAndWs(css, i, end);
      if (i >= end) break;
      const c = css.charCodeAt(i);
      if (c === 125) { i++; break; }
      if (c === 59) { i++; continue; }

      if (c === 64) {
        let j = i + 1;
        while (j < end && isAtIdent(css.charCodeAt(j))) j++;
        const name = css.slice(i + 1, j).toLowerCase();

        let k = j;
        let paren = 0;
        while (k < end) {
          const ch = css.charCodeAt(k);
          if (ch === 34 || ch === 39) {
            const q = ch; k++;
            while (k < end) {
              if (css.charCodeAt(k) === 92) k += 2;
              else if (css.charCodeAt(k) === q) { k++; break; }
              else k++;
            }
            continue;
          }
          if (ch === 47 && k + 1 < end && css.charCodeAt(k + 1) === 42) {
            const ce = css.indexOf('*/', k + 2);
            k = ce === -1 ? end : ce + 2;
            continue;
          }
          if (ch === 40) paren++;
          else if (ch === 41 && paren > 0) paren--;
          else if (paren === 0 && (ch === 59 || ch === 123)) break;
          k++;
        }

        const prelude = flat(stripInlineComments(css.slice(j, k)).trim());
        if (k >= end || css.charCodeAt(k) === 59) {
          if (name === 'import') {
            const m = prelude.match(/^(?:url\(\s*)?(?:["']([^"']+)["']|([^)"'\s]+))\s*\)?(.*)$/i);
            if (m) {
              const url = (m[1] || m[2] || '').trim();
              const rest = (m[3] || '').trim();
              if (url && !/\bprint\b/i.test(rest)) imports.push({ url, media: rest });
            }
          } else if (name === 'layer' && prelude) {
            layerStatements.push(`@layer ${prelude};`);
          }
          i = k + 1;
          continue;
        }

        const blockEnd = skipBalancedBlock(css, k, end);
        if (SKIP_AT_BLOCKS.has(name)) {
          i = blockEnd;
          continue;
        }
        if (name === 'media' && PRINT_MEDIA_RE.test(prelude) && prelude.indexOf(',') === -1) {
          i = blockEnd;
          continue;
        }
        if (WRAP_AT_BLOCKS.has(name)) {
          const inner = parseBlock(k + 1, blockEnd - 1);
          if (inner.length > 0) {
            nodes.push({ t: 'a', name, prelude, h: prelude ? `@${name} ${prelude}` : `@${name}`, c: inner });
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

      const blockEnd = skipBlockFast(k, end);
      if (blockEnd - k > 2) {
        const rawBody = css.slice(k + 1, blockEnd - 1);
        if (MAYBE_COLOR_BLOCK_RE.test(rawBody)) {
          const selector = flat(sliceClean(i, k));
          if (selector) {
            const parsed = parseStyleBody(k + 1, blockEnd - 1, rawBody);
            if (parsed.decls.length > 0 || (parsed.children && parsed.children.length > 0)) {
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
    return nodes;
  }

  function parseStyleBody(start, end, preSliced = null) {
    const decls = [];
    let children = null;
    let dFlags = 0;
    const raw = preSliced !== null ? preSliced : css.slice(start, end);

    if (
      !hasSpecialBefore(start, end) &&
      raw.indexOf('{') === -1 &&
      raw.indexOf('@') === -1 &&
      raw.indexOf('data:') === -1 &&
      raw.indexOf('DATA:') === -1
    ) {
      let gFlags = 0;
      const zero = { w: false, h: false };
      let pos = 0;
      const rlen = raw.length;
      while (pos < rlen) {
        let semi = raw.indexOf(';', pos);
        if (semi === -1) semi = rlen;
        const colon = raw.indexOf(':', pos);
        if (colon !== -1 && colon < semi) {
          // Fast inline trim of property name without extra slice when possible
          let ps = pos;
          let pe = colon;
          while (ps < pe && raw.charCodeAt(ps) <= 32) ps++;
          while (pe > ps && raw.charCodeAt(pe - 1) <= 32) pe--;
          if (pe > ps) {
            const rawProp = raw.slice(ps, pe);
            if (raw.charCodeAt(ps) === 45 && raw.charCodeAt(ps + 1) === 45) {
              let val = raw.slice(colon + 1, semi).trim();
              let imp = false;
              const vlen = val.length;
              if (vlen >= 10 && (val.charCodeAt(vlen - 1) === 116 || val.charCodeAt(vlen - 1) === 84)) {
                const bang = val.lastIndexOf('!');
                if (bang !== -1 && val.slice(bang + 1).trim().toLowerCase() === 'important') {
                  imp = true;
                  val = val.slice(0, bang).trim();
                }
              }
              if (val && mightBeColorVarValue(val)) {
                decls.push(makeDecl(rawProp, val, imp));
              }
            } else {
              let kind = SCAN_PROP.get(rawProp);
              let prop = rawProp;
              if (kind === undefined) {
                // Only allocate .toLowerCase() if property contains an uppercase ASCII letter (rare!)
                for (let u = ps; u < pe; u++) {
                  const uc = raw.charCodeAt(u);
                  if (uc >= 65 && uc <= 90) {
                    prop = rawProp.toLowerCase();
                    kind = SCAN_PROP.get(prop);
                    break;
                  }
                }
              }
              if (kind !== undefined) {
                if (kind === -1 || kind === -2) {
                  gFlags |= parseDimFlag(raw.slice(colon + 1, semi), kind === -1, zero);
                } else {
                  let val = raw.slice(colon + 1, semi).trim();
                  let imp = false;
                  const vlen = val.length;
                  if (vlen >= 10 && (val.charCodeAt(vlen - 1) === 116 || val.charCodeAt(vlen - 1) === 84)) {
                    const bang = val.lastIndexOf('!');
                    if (bang !== -1 && val.slice(bang + 1).trim().toLowerCase() === 'important') {
                      imp = true;
                      val = val.slice(0, bang).trim();
                    }
                  }
                  if (kind > 0) {
                    if (val) {
                      decls.push(makeDecl(prop, val, imp));
                      dFlags |= kind >> 4;
                    }
                  } else {
                    dFlags |= pushMetaDecl(decls, CANON_PROP.get(prop) || prop, flat(val), imp);
                  }
                }
              }
            }
          }
        }
        pos = semi + 1;
      }
      if (zero.w && zero.h) gFlags |= 1;
      return { decls, children, dFlags, gFlags };
    }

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
          const ch = css.charCodeAt(k);
          if (ch === 34 || ch === 39) {
            const q = ch; k++;
            while (k < end) {
              if (css.charCodeAt(k) === 92) k += 2;
              else if (css.charCodeAt(k) === q) { k++; break; }
              else k++;
            }
            continue;
          }
          if (ch === 47 && k + 1 < end && css.charCodeAt(k + 1) === 42) {
            const ce = css.indexOf('*/', k + 2);
            k = ce === -1 ? end : ce + 2;
            continue;
          }
          if (ch === 40) paren++;
          else if (ch === 41 && paren > 0) paren--;
          else if (paren === 0 && (ch === 123 || ch === 59)) break;
          k++;
        }
        if (k < end && css.charCodeAt(k) === 123) {
          const blockEnd = skipBalancedBlock(css, k, end);
          const prelude = flat(stripInlineComments(css.slice(j, k)).trim());
          const skipPrint = name === 'media' && PRINT_MEDIA_RE.test(prelude) && prelude.indexOf(',') === -1;
          if (!skipPrint && WRAP_AT_BLOCKS.has(name)) {
            const sub = parseStyleBody(k + 1, blockEnd - 1);
            const subNodes = [];
            if (sub.decls.length > 0) subNodes.push({ t: 'd', d: sub.decls, f: sub.dFlags });
            if (sub.children) subNodes.push(...sub.children);
            if (subNodes.length > 0) {
              if (!children) children = [];
              children.push({ t: 'a', name, prelude, h: prelude ? `@${name} ${prelude}` : `@${name}`, c: subNodes });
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
        const ch = css.charCodeAt(k);
        if (ch === 34 || ch === 39) {
          const q = ch; k++;
          while (k < end) {
            if (css.charCodeAt(k) === 92) k += 2;
            else if (css.charCodeAt(k) === q) { k++; break; }
            else k++;
          }
          continue;
        }
        if (ch === 47 && k + 1 < end && css.charCodeAt(k + 1) === 42) {
          const ce = css.indexOf('*/', k + 2);
          k = ce === -1 ? end : ce + 2;
          continue;
        }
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
        const subSel = flat(stripInlineComments(css.slice(i, k)).trim());
        const blockEnd = skipBalancedBlock(css, k, end);
        if (subSel) {
          const subRaw = css.slice(k + 1, blockEnd - 1);
          const sub = parseStyleBody(k + 1, blockEnd - 1, subRaw);
          if (sub.decls.length > 0 || (sub.children && sub.children.length > 0)) {
            if (!children) children = [];
            const node = { t: 'r', s: subSel, d: sub.decls };
            if (sub.dFlags) node.f = sub.dFlags;
            if (sub.gFlags) node.g = sub.gFlags;
            if (sub.children && sub.children.length > 0) node.c = sub.children;
            children.push(node);
          }
        }
        i = blockEnd;
        continue;
      }

      if (colon !== -1 && colon > i) {
        const rawProp = stripInlineComments(css.slice(i, colon)).trim();
        const isCustom = rawProp.charCodeAt(0) === 45 && rawProp.charCodeAt(1) === 45;
        const prop = isCustom ? rawProp : rawProp.toLowerCase();
        const kind = isCustom ? 0 : SCAN_PROP.get(prop);

        if (isCustom || (kind !== undefined && kind !== -1 && kind !== -2)) {
          let val = stripInlineComments(css.slice(colon + 1, k)).trim();
          let imp = false;
          if (val.length >= 10 && /!\s*important$/i.test(val)) {
            imp = true;
            val = val.replace(/!\s*important$/i, '').trim();
          }
          if (kind === -3) {
            dFlags |= pushMetaDecl(decls, CANON_PROP.get(prop) || prop, flat(val), imp);
          } else if (val && (!isCustom || mightBeColorVarValue(val))) {
            decls.push(makeDecl(prop, val, imp));
            if (!isCustom) dFlags |= kind >> 4;
          }
        }
      }
      i = k + 1;
    }

    const gFlags = decls.length > 0 ? extractGeometryFlags(raw) : 0;
    return { decls, children, dFlags, gFlags };
  }

  return { imports, layerStatements, nodes: parseBlock(0, n) };
}
