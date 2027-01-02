// Safe adjacent rule-body coalescing and duplicate-property stripping for emitted delta CSS.
// Merges strictly adjacent rules with identical emitted declaration bodies (`sel1,sel2{body}`)
// while preserving exact CSS cascade order and guarding against vendor/fragile/unknown pseudo-elements
// (which would invalidate the entire comma-separated selector list in browsers).

const UNSAFE_COALESCE_RE =
  /::?-(?:webkit|moz|ms|o)-|::(?:part|slotted)\(|:has\(|:host-context\(|:-internal-|:state\(|:popover-open\b|:open\b|::(?!(?:before|after|first-line|first-letter|selection)(?:$|[^a-z0-9_-]))/i;

export function isUnsafeCoalesceSelector(sel) {
  if (!sel) return true;
  let hasColon = false;
  for (let i = 0, n = sel.length; i < n; i++) {
    const ch = sel.charCodeAt(i);
    if (ch === 123 || ch === 125) return true;
    if (ch === 58) hasColon = true;
  }
  return hasColon ? UNSAFE_COALESCE_RE.test(sel) : false;
}

/**
 * Strip overridden duplicate properties within a single emitted declaration body.
 * Zero-allocation fast path when no duplicate property exists (the common case).
 * Respects `!important` precedence: a later non-important declaration never overrides
 * an earlier `!important` declaration for the same property.
 */
export function dedupeDeclBody(body) {
  const n = body.length;
  const firstSemi = body.indexOf(';');
  if (firstSemi === -1 || firstSemi === n - 1) return body;

  let props = null;
  let decls = null;
  let pMap = null;
  let hasDup = false;
  let pos = 0;

  while (pos < n) {
    let ps = pos;
    while (ps < n && body.charCodeAt(ps) <= 32) ps++;
    if (ps >= n) break;
    // Scan to ';' at paren/quote depth 0.
    let semi = n;
    let colon = -1;
    let depth = 0;
    let quote = 0;
    for (let i = ps; i < n; i++) {
      const ch = body.charCodeAt(i);
      if (quote !== 0) {
        if (ch === 92) { i++; continue; }
        if (ch === quote) quote = 0;
      } else if (ch === 92) {
        i++;
      } else if (ch === 34 || ch === 39) {
        quote = ch;
      } else if (ch === 40) {
        depth++;
      } else if (ch === 41) {
        if (depth > 0) depth--;
      } else if (depth === 0) {
        if (ch === 58 && colon === -1) colon = i;
        else if (ch === 59) { semi = i; break; }
      }
    }
    if (colon !== -1 && colon > ps) {
      const prop = body.slice(ps, colon);
      if (props === null) {
        props = prop;
      } else if (pMap === null) {
        if (prop === props) { hasDup = true; }
        else {
          pMap = new Map();
          pMap.set(props, 0);
          pMap.set(prop, 1);
        }
      } else if (pMap.has(prop)) {
        hasDup = true;
      } else {
        pMap.set(prop, pMap.size);
      }
    }
    pos = semi + 1;
  }

  if (!hasDup) return body;

  // Slow path: actually rebuild keeping winning declaration per property.
  decls = [];
  const winIdx = new Map();
  pos = 0;
  while (pos < n) {
    let ps = pos;
    while (ps < n && body.charCodeAt(ps) <= 32) ps++;
    if (ps >= n) break;
    let semi = n;
    let colon = -1;
    let depth = 0;
    let quote = 0;
    for (let i = ps; i < n; i++) {
      const ch = body.charCodeAt(i);
      if (quote !== 0) {
        if (ch === 92) { i++; continue; }
        if (ch === quote) quote = 0;
      } else if (ch === 92) {
        i++;
      } else if (ch === 34 || ch === 39) {
        quote = ch;
      } else if (ch === 40) {
        depth++;
      } else if (ch === 41) {
        if (depth > 0) depth--;
      } else if (depth === 0) {
        if (ch === 58 && colon === -1) colon = i;
        else if (ch === 59) { semi = i; break; }
      }
    }
    const raw = body.slice(ps, semi < n ? semi + 1 : n);
    if (colon !== -1 && colon > ps) {
      const prop = body.slice(ps, colon);
      const isImp = body.indexOf('!important', colon + 1) !== -1 && body.indexOf('!important', colon + 1) < semi;
      const prev = winIdx.get(prop);
      if (prev !== undefined) {
        if (!decls[prev].imp || isImp) {
          decls[prev].raw = '';
          winIdx.set(prop, decls.length);
          decls.push({ raw, imp: isImp });
        }
      } else {
        winIdx.set(prop, decls.length);
        decls.push({ raw, imp: isImp });
      }
    } else {
      decls.push({ raw, imp: false });
    }
    pos = semi + 1;
  }

  let out = '';
  for (let i = 0; i < decls.length; i++) {
    if (decls[i].raw) out += decls[i].raw;
  }
  return out;
}

export function createRuleCoalescer(targetOut) {
  let pendingBody = '';
  let pendingSels = '';
  return {
    push(sel, body) {
      if (!sel || !body) return;
      if (isUnsafeCoalesceSelector(sel)) {
        if (pendingBody) {
          targetOut.push(`${pendingSels}{${pendingBody}}`);
          pendingBody = '';
          pendingSels = '';
        }
        targetOut.push(`${sel}{${body}}`);
        return;
      }
      if (pendingBody === body) {
        pendingSels += ',' + sel;
      } else {
        if (pendingBody) targetOut.push(`${pendingSels}{${pendingBody}}`);
        pendingBody = body;
        pendingSels = sel;
      }
    },
    flush() {
      if (pendingBody) {
        targetOut.push(`${pendingSels}{${pendingBody}}`);
        pendingBody = '';
        pendingSels = '';
      }
    },
  };
}
