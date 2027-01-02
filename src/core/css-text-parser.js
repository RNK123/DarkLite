// Single-pass zero-AST streaming CSS text scanner for cross-origin & large inline stylesheets.
// Strips comments on the fly, skips @font-face/@keyframes/@property/@page/@media print,
// preserves @media/@supports/@container/@layer/@scope wrappers and CSS nesting.
// Flat scanning primitives & DF_* flags live in ./css-text-flat.js.
import { PROP_ROLE } from './constants.js';
import { mightBeColorVarValue } from './css-value.js';
import { parseDimFlag, isPrefersDarkMedia, isForcedColorsOnlyMedia } from './sheet-decl.js';
import { stripPrintFromMedia } from './sheet-decl-helpers.js';
import {
  DF_BG_CLIP, DF_MASK, DF_SHADOW, DF_PAINT_ORDER, DF_STROKE,
  DF_FILL, DF_BORDER_SIDE, DF_BORDER_FULL, DF_BORDER_COLOR, DF_BG, DF_BORDER_SIDE_MULTI,
  DF_COLOR_SCHEME, DF_URL, DF_BLEND, DF_BG_IMG,
  COLOR_JUMP_SRC, SCAN_PROP, CANON_PROP,
  skipStrOrComment, isAtIdent, skipCommentAndWs, skipBalancedBlock, findSelectorEndSlow,
  detachSlice, stripImportant, hasDimKeyword, extractGeometryFlags,
  stripInlineComments, pushMetaDecl, hasColorPropFast, scanFlatBodySlice,
} from './css-text-flat.js';

export {
  DF_BG_CLIP, DF_MASK, DF_SHADOW, DF_PAINT_ORDER, DF_STROKE,
  DF_FILL, DF_BORDER_SIDE, DF_BORDER_FULL, DF_BORDER_COLOR, DF_BG, DF_BORDER_SIDE_MULTI,
  DF_COLOR_SCHEME, DF_URL, DF_BLEND, DF_BG_IMG,
  detachSlice, parseDimFlag, stripInlineComments, scanFlatBodySlice,
};

const SKIP_AT_BLOCKS = new Set(['font-face', 'page', 'counter-style', 'font-feature-values', 'font-palette-values', 'position-try', 'view-transition']);
const KEYFRAMES_AT_BLOCKS = new Set(['keyframes', '-webkit-keyframes', '-moz-keyframes']);
const WRAP_AT_BLOCKS = new Set(['media', 'supports', 'container', 'layer', 'scope', 'starting-style', 'document', '-moz-document']);
const COLOR_JUMP_RE = new RegExp(COLOR_JUMP_SRC, 'gi');

export function scanCssText(css, streamHooks = null) {
  const imports = [];
  const layerStatements = [];
  const n = css.length;
  const isLarge = !streamHooks && n >= 16384;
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
    if (nextCol < from) {
      COLOR_JUMP_RE.lastIndex = from;
      const m = COLOR_JUMP_RE.exec(css);
      nextCol = m ? m.index : n;
    }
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
    let depth = 1, pos = openBrace + 1;
    let nextO = css.indexOf('{', pos);
    let nextC = css.indexOf('}', pos);
    while (depth > 0) {
      if (nextC === -1 || nextC >= limit) return limit;
      if (nextO !== -1 && nextO < nextC) {
        if (css.charCodeAt(nextO - 1) === 92 || hasSpecialBefore(pos, nextO)) return skipBalancedBlock(css, openBrace, limit);
        depth++; pos = nextO + 1; nextO = css.indexOf('{', pos);
      } else {
        if (css.charCodeAt(nextC - 1) === 92 || hasSpecialBefore(pos, nextC)) return skipBalancedBlock(css, openBrace, limit);
        depth--; pos = nextC + 1;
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
  function readAtHeader(i, end) {
    let j = i + 1;
    while (j < end && isAtIdent(css.charCodeAt(j))) j++;
    const name = css.slice(i + 1, j).toLowerCase();
    let k = j, paren = 0;
    while (k < end) {
      const skipped = skipStrOrComment(css, k, end);
      if (skipped !== -1) { k = skipped; continue; }
      const ch = css.charCodeAt(k);
      if (ch === 40) paren++;
      else if (ch === 41 && paren > 0) paren--;
      else if (paren === 0 && (ch === 59 || ch === 123)) break;
      k++;
    }
    return { name, prelude: flatVal(sliceClean(j, k)), k };
  }
  function parseKeyframesBlock(start, end) {
    if (!hasSpecialBefore(start, end) && peekColorHit(start) >= end) return null;
    const frames = [];
    let anyColorProp = false;
    let i = start;
    while (i < end) {
      i = skipCommentAndWs(css, i, end);
      if (i >= end) break;
      const c = css.charCodeAt(i);
      if (c === 125 || c === 59) { i++; continue; }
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
          let q = p, colon = -1, paren = 0;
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
              const [val, imp] = stripImportant(sliceClean(colon + 1, q));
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
      if (nextAt < i) { const p = css.indexOf('@', i); nextAt = p === -1 ? n : p; }
      if (nextCm < i) { const p = css.indexOf('/*', i); nextCm = p === -1 ? n : p; }
      if (nextQ1 < i) { const p = css.indexOf('"', i); nextQ1 = p === -1 ? n : p; }
      if (nextQ2 < i) { const p = css.indexOf("'", i); nextQ2 = p === -1 ? n : p; }
      const segEnd = Math.min(end, nextAt, nextCm, nextQ1, nextQ2);
      let nextO = -1;
      let nextSemi = -1;
      while (i < segEnd) {
        while (i < segEnd && (css.charCodeAt(i) <= 32 || css.charCodeAt(i) === 59 || css.charCodeAt(i) === 125)) i++;
        if (i >= segEnd) break;
        const brace = nextO >= i ? nextO : css.indexOf('{', i);
        if (brace === -1 || brace >= segEnd || (brace > i && css.charCodeAt(brace - 1) === 92)) break;
        const close = css.indexOf('}', i);
        if (close === -1 || close >= segEnd || (close > i && css.charCodeAt(close - 1) === 92)) break;
        if (close < brace) { nextO = brace; i = close + 1; continue; }
        const semi = nextSemi >= i ? nextSemi : (nextSemi = css.indexOf(';', i), nextSemi === -1 ? n : nextSemi);
        if (semi < brace) { if (semi > i && css.charCodeAt(semi - 1) === 92) break; nextO = brace; i = semi + 1; continue; }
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
      if (c === 125 || c === 59) { i++; continue; }
      if (c === 64) {
        const { name, prelude, k } = readAtHeader(i, end);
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
            const ivm = sliceClean(k + 1, blockEnd - 1).match(/(?:^|;)\s*initial-value\s*:\s*([^;]+)/i);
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
      if (k >= end || css.charCodeAt(k) !== 123) { i = k + 1; continue; }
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
          if (peekColorHit(k) >= bodyEnd) { i = blockEnd; continue; }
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
      if (css.charCodeAt(i) === 59) { i++; continue; }
      if (css.charCodeAt(i) === 64) {
        const { name, prelude, k } = readAtHeader(i, end);
        if (k < end && css.charCodeAt(k) === 123) {
          const blockEnd = skipBalancedFast(k, end);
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
      let k = i, colon = -1, paren = 0, bracket = 0;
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
        const subSel = flatSel(sliceClean(i, k));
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
        const rawProp = sliceClean(i, colon);
        const isCustom = rawProp.charCodeAt(0) === 45 && rawProp.charCodeAt(1) === 45;
        const prop = isCustom ? rawProp : rawProp.toLowerCase();
        const kind = isCustom ? 0 : SCAN_PROP.get(prop);
        if (isCustom || (kind !== undefined && kind !== -1 && kind !== -2)) {
          const [val, imp] = stripImportant(sliceClean(colon + 1, k));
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
