// Border / outline / column-rule / text-decoration shorthand narrowing helpers extracted from sheet-decl.js.
import { parseColor, splitWhitespaceTopLevel, findMatchingParen } from './color-parse.js';
import { rewriteCssValue } from './css-value.js';

export const BORDER_SHORTHAND_COLOR_PROP = new Map([
  ['border', 'border-color'],
  ['border-top', 'border-top-color'],
  ['border-right', 'border-right-color'],
  ['border-bottom', 'border-bottom-color'],
  ['border-left', 'border-left-color'],
  ['border-block', 'border-block-color'],
  ['border-block-start', 'border-block-start-color'],
  ['border-block-end', 'border-block-end-color'],
  ['border-inline', 'border-inline-color'],
  ['border-inline-start', 'border-inline-start-color'],
  ['border-inline-end', 'border-inline-end-color'],
  ['outline', 'outline-color'],
  ['column-rule', 'column-rule-color'],
]);
const BORDER_STYLE_VISIBLE = new Set([
  'solid', 'dashed', 'dotted', 'double', 'groove', 'ridge', 'inset', 'outset', 'hidden',
]);
const BORDER_WIDTH_RE = /^(?:0|(?:\d*\.?\d+)(?:px|em|rem|pt|%|cm|mm|in|ch|ex)|thin|medium|thick)$/i;
const BORDER_WIDTH_FN_RE = /^(?:calc|min|max|clamp)\(/i;
export const COLOR_FN_PREFIX_RE = /^(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch|color|color-mix|light-dark)\(/i;
const BORDER_RESET_KW = new Set(['none', 'transparent', 'currentcolor', 'inherit', 'initial', 'unset', 'revert']);
const TEXT_DEC_NON_COLOR_KW = new Set([
  'underline', 'overline', 'line-through', 'blink',
  'solid', 'double', 'dotted', 'dashed', 'wavy',
  'auto', 'from-font',
]);

function extractBorderColorToken(prop, val) {
  if (!val) return '';
  const trimmed = val.trim();
  if (!trimmed) return '';
  if (!BORDER_SHORTHAND_COLOR_PROP.has(prop)) return trimmed;
  const toks = splitWhitespaceTopLevel(trimmed);
  let colorTok = '';
  for (let i = 0; i < toks.length; i++) {
    const lt = toks[i].toLowerCase();
    if (BORDER_STYLE_VISIBLE.has(lt) || BORDER_WIDTH_RE.test(lt) || BORDER_WIDTH_FN_RE.test(lt)) continue;
    if (BORDER_RESET_KW.has(lt)) return '';
    if (colorTok) return '';
    colorTok = toks[i];
  }
  return colorTok;
}

export function doesBorderMatchBg(bgVal, bgRgb, borderProp, borderVal) {
  if (!bgVal || !borderVal) return false;
  const cTok = extractBorderColorToken(borderProp, borderVal);
  if (!cTok) return false;
  if (cTok.toLowerCase() === bgVal) return true;
  if (!bgRgb || cTok.indexOf('var(') !== -1 || cTok.indexOf('VAR(') !== -1) return false;
  const bp = parseColor(cTok);
  return !!bp && bp[3] >= 0.85 &&
    Math.abs(bp[0] - bgRgb[0]) <= 2 &&
    Math.abs(bp[1] - bgRgb[1]) <= 2 &&
    Math.abs(bp[2] - bgRgb[2]) <= 2;
}

export function tryNarrowBorderColor(val, role, transformer, onVarUse, opts) {
  const hasVar = val.indexOf('var(') !== -1 || val.indexOf('VAR(') !== -1;
  const hasMathFn = !hasVar && (val.indexOf('calc(') !== -1 || val.indexOf('min(') !== -1 || val.indexOf('max(') !== -1 || val.indexOf('clamp(') !== -1);
  if (!hasVar && !hasMathFn) {
    const sp1 = val.indexOf(' ');
    if (sp1 > 0) {
      const t0 = val.slice(0, sp1);
      const sp2 = val.indexOf(' ', sp1 + 1);
      if (sp2 > sp1 + 1 && BORDER_WIDTH_RE.test(t0)) {
        const t1 = val.slice(sp1 + 1, sp2).toLowerCase();
        if (BORDER_STYLE_VISIBLE.has(t1)) {
          const rest = val.slice(sp2 + 1).trim();
          if (rest) {
            const lrest = rest.toLowerCase();
            if (lrest === 'transparent' || lrest === 'currentcolor') return '\x02' + lrest;
            if (!BORDER_RESET_KW.has(lrest) &&
                (rest.indexOf(' ') === -1 || (rest.indexOf('(') !== -1 && findMatchingParen(rest, rest.indexOf('(')) === rest.length - 1))) {
              return transformer.transformCss(rest, role);
            }
          }
        }
      }
    }
  }
  const toks = splitWhitespaceTopLevel(val);
  const n = toks.length;
  if (n < 1 || n > 3) return null;
  let colorTok = null;
  let resetColor = null;
  let hasStyle = false;
  for (let i = 0; i < n; i++) {
    const tk = toks[i];
    const lt = tk.toLowerCase();
    if (BORDER_STYLE_VISIBLE.has(lt)) { hasStyle = true; continue; }
    if (BORDER_WIDTH_RE.test(lt) || BORDER_WIDTH_FN_RE.test(lt)) continue;
    if (lt === 'transparent' || lt === 'currentcolor') {
      if (colorTok !== null || resetColor !== null) return null;
      resetColor = lt;
      continue;
    }
    if (BORDER_RESET_KW.has(lt) || colorTok !== null || resetColor !== null) return null;
    colorTok = tk;
  }
  if (resetColor !== null) return '\x02' + resetColor;
  if (!colorTok) return null;
  if (colorTok.indexOf('var(') !== -1 || colorTok.indexOf('VAR(') !== -1) {
    if (!hasStyle && !COLOR_FN_PREFIX_RE.test(colorTok)) return null;
    const res = rewriteCssValue(colorTok, role, transformer, onVarUse, opts);
    return res.changed ? { v: res.value } : null;
  }
  return transformer.transformCss(colorTok, role);
}

export function tryNarrowTextDecorationColor(val, role, transformer, onVarUse, opts) {
  const toks = splitWhitespaceTopLevel(val);
  const n = toks.length;
  if (n < 2 || n > 4) return null;
  let colorTok = null;
  let hasKw = false;
  for (let i = 0; i < n; i++) {
    const tk = toks[i];
    const lt = tk.toLowerCase();
    if (TEXT_DEC_NON_COLOR_KW.has(lt)) { hasKw = true; continue; }
    if (BORDER_WIDTH_RE.test(lt) || BORDER_WIDTH_FN_RE.test(lt)) continue;
    if (BORDER_RESET_KW.has(lt) || colorTok !== null) return null;
    colorTok = tk;
  }
  if (!colorTok) return null;
  if (colorTok.indexOf('var(') !== -1 || colorTok.indexOf('VAR(') !== -1) {
    if (!hasKw && !COLOR_FN_PREFIX_RE.test(colorTok)) return null;
    const res = rewriteCssValue(colorTok, role, transformer, onVarUse, opts);
    return res.changed ? { v: res.value } : null;
  }
  return transformer.transformCss(colorTok, role);
}
