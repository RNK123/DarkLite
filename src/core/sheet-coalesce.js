// Safe adjacent rule-body coalescing for emitted delta CSS.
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
