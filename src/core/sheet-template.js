// Universal CompiledTemplate re-compiler and cascade-safe selector grouping.
// Keeps `sheet-text.js` and `sheet-engine.js` modular and enables O(uniqueBodies)
// live theme slider re-theming across flat, non-flat, and CSSOM stylesheets.

// 10-bit emitted-property collision mask for cascade-safe commutative grouping:
const P_BG_COLOR = 1;
const P_BG_IMG = 2;
const P_COLOR = 4;
const P_BORDER = 8;
const P_SHADOW = 16;
const P_OUTLINE = 32;
const P_FILL = 64;
const P_STROKE = 128;
const P_FILTER = 256;
const P_OTHER = 512;

export function computeEmittedPropMask(body) {
  let mask = 0;
  let pos = 0;
  const len = body.length;
  while (pos < len) {
    const colon = body.indexOf(':', pos);
    if (colon === -1) break;
    const prop = body.slice(pos, colon);
    if (prop === 'background-color') mask |= P_BG_COLOR;
    else if (prop === 'background-image') mask |= P_BG_IMG;
    else if (prop === 'background') mask |= P_BG_COLOR | P_BG_IMG;
    else if (prop === 'color') mask |= P_COLOR;
    else if (prop === 'box-shadow') mask |= P_SHADOW;
    else if (prop === 'filter') mask |= P_FILTER;
    else if (prop === 'fill') mask |= P_FILL;
    else if (prop === 'stroke') mask |= P_STROKE;
    else if (prop.startsWith('border')) mask |= P_BORDER;
    else if (prop.startsWith('outline')) mask |= P_OUTLINE;
    else mask |= P_OTHER;
    const semi = body.indexOf(';', colon + 1);
    if (semi === -1) break;
    pos = semi + 1;
  }
  return mask;
}

function isSafeGroupSelector(sel) {
  // Never merge selectors with vendor/shadow pseudos into a comma list:
  // CSS Selectors L4 invalidates the entire list if any selector is unrecognized.
  return sel.indexOf(':-') === -1 &&
    sel.indexOf('::-') === -1 &&
    sel.indexOf(':host') === -1 &&
    sel.indexOf(':slotted') === -1 &&
    sel.indexOf('::part') === -1;
}

/**
 * Re-compile a deduplicated `CompiledTemplate` in O(uniqueBodies) time.
 * `ops` is a flat array of:
 *   - `[sel, bodyIdx]` (bodyIdx >= 0 -> uniqueBodies[bodyIdx], bodyIdx < 0 -> complexRules[~bodyIdx])
 *   - string wrapper open/close markers (e.g. `'@media (min-width:600px){'`, `'}'`)
 */
export function compileFromTemplate(template, emitBodyFn, stats) {
  const { uniqueBodies, complexRules, ops } = template;
  const nUniq = uniqueBodies.length;
  const compiledBodies = new Array(nUniq);
  for (let u = 0; u < nUniq; u++) {
    const ub = uniqueBodies[u];
    compiledBodies[u] = emitBodyFn(ub.decls, ub.sel || '', ub.gFlags || 0, ub.dFlags);
  }
  const parts = [];
  for (let i = 0; i < ops.length; i++) {
    const op = ops[i];
    if (typeof op === 'string') {
      parts.push(op);
      continue;
    }
    const sel = op[0];
    const idx = op[1];
    stats.totalRules++;
    let body;
    if (idx >= 0) {
      body = compiledBodies[idx];
    } else {
      const cr = complexRules[~idx];
      body = emitBodyFn(cr.decls, sel, cr.gFlags || 0, cr.dFlags);
    }
    if (body) {
      stats.rewrittenRules++;
      parts.push(`${sel}{${body}}`);
    } else {
      stats.skippedRules++;
    }
  }
  return parts.join('');
}

/**
 * 100% cascade-safe selector grouping for large stylesheets (>= 64 rewritten rules).
 * Collapses strictly adjacent identical bodies and commutative property-disjoint
 * windows (up to 16 rules) while preserving exact CSS cascade order.
 */
export function groupEmittedRules(rules, masks) {
  const n = rules.length;
  if (n < 64) {
    const out = new Array(n);
    for (let i = 0; i < n; i++) out[i] = `${rules[i][0]}{${rules[i][1]}}`;
    return out.join('');
  }
  const out = [];
  const used = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    if (used[i]) continue;
    const sel0 = rules[i][0];
    const body0 = rules[i][1];
    if (!isSafeGroupSelector(sel0)) {
      out.push(`${sel0}{${body0}}`);
      continue;
    }
    const mask0 = masks[i];
    let combinedSels = sel0;
    let blockingMask = 0;
    const limit = Math.min(n, i + 16);
    for (let j = i + 1; j < limit; j++) {
      if (used[j]) continue;
      const mj = masks[j];
      if (rules[j][1] === body0 && (blockingMask & mask0) === 0 && isSafeGroupSelector(rules[j][0])) {
        combinedSels += ',' + rules[j][0];
        used[j] = 1;
      } else {
        blockingMask |= mj;
        if ((blockingMask & mask0) !== 0) break;
      }
    }
    out.push(`${combinedSels}{${body0}}`);
  }
  return out.join('');
}
