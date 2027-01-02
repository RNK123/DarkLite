// Pure helpers extracted from src/core/color-parse.js
// Fast CSS Color Level 4 parser helpers: LUTs, regexes, math, conversion, calc().

export const SRGB_LUT = new Float64Array(256);
for (let i = 0; i < 256; i++) {
  const x = i / 255;
  SRGB_LUT[i] = x <= 0.04045 ? x / 12.92 : Math.pow((x + 0.055) / 1.055, 2.4);
}

export const NUM_RE = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i;
export const FROM_RE = /^from\s+/i;
export const IN_RE = /^in\s+/i;
export const WS_RE = /\s+/;

export function clamp(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v;
}

export function srgb255ToLinear(c) {
  if (c <= 0) return 0;
  if (c >= 255) return 1;
  const ri = c | 0;
  if (ri === c) return SRGB_LUT[ri];
  const x = c / 255;
  return x <= 0.04045 ? x / 12.92 : Math.pow((x + 0.055) / 1.055, 2.4);
}

export function linearToSrgb255(x) {
  if (x <= 0) return 0;
  if (x >= 1) return 255;
  return (x <= 0.0031308 ? 12.92 * x : 1.055 * Math.pow(x, 1 / 2.4) - 0.055) * 255;
}

const HEX_LUT = new Int8Array(128).fill(-1);
for (let i = 0; i < 10; i++) HEX_LUT[48 + i] = i;
for (let i = 0; i < 6; i++) {
  HEX_LUT[65 + i] = 10 + i;
  HEX_LUT[97 + i] = 10 + i;
}

export function hexVal(cc) {
  return cc < 128 ? HEX_LUT[cc] : -1;
}

export function findMatchingParen(str, openIdx) {
  let depth = 1;
  let quote = 0;
  for (let i = openIdx + 1, n = str.length; i < n; i++) {
    const c = str.charCodeAt(i);
    if (quote) {
      if (c === 92) { i++; continue; }
      if (c === quote) quote = 0;
      continue;
    }
    if (c === 34 || c === 39) quote = c;
    else if (c === 40) depth++;
    else if (c === 41 && --depth === 0) return i;
  }
  return -1;
}

export function splitTopLevel(str, sepChar = ',') {
  const sep = sepChar.charCodeAt(0);
  const out = [];
  let depth = 0;
  let quote = 0;
  let start = 0;
  for (let i = 0, n = str.length; i < n; i++) {
    const c = str.charCodeAt(i);
    if (quote) {
      if (c === 92) { i++; continue; }
      if (c === quote) quote = 0;
      continue;
    }
    if (c === 34 || c === 39) quote = c;
    else if (c === 40) depth++;
    else if (c === 41) depth = depth > 0 ? depth - 1 : 0;
    else if (depth === 0 && c === sep) {
      out.push(str.slice(start, i).trim());
      start = i + 1;
    }
  }
  out.push(str.slice(start).trim());
  return out;
}

export function splitWhitespaceTopLevel(str) {
  const out = [];
  let depth = 0;
  let quote = 0;
  let start = -1;
  for (let i = 0, n = str.length; i < n; i++) {
    const c = str.charCodeAt(i);
    if (quote) {
      if (c === 92) { i++; continue; }
      if (c === quote) quote = 0;
      continue;
    }
    if (c === 34 || c === 39) {
      if (start === -1) start = i;
      quote = c;
    } else if (c === 40) {
      if (start === -1) start = i;
      depth++;
    } else if (c === 41) {
      depth = depth > 0 ? depth - 1 : 0;
    } else if (depth === 0 && (c === 32 || c === 9 || c === 10 || c === 13 || c === 12)) {
      if (start !== -1) {
        out.push(str.slice(start, i));
        start = -1;
      }
    } else if (start === -1) {
      start = i;
    }
  }
  if (start !== -1) out.push(str.slice(start));
  return out;
}

// ---- calc() support ----
function evalCalc(str, valueOfUnit) {
  let i = 0;
  const n = str.length;
  function skipWs() { while (i < n && (str.charCodeAt(i) === 32 || str.charCodeAt(i) === 9 || str.charCodeAt(i) === 10 || str.charCodeAt(i) === 13 || str.charCodeAt(i) === 12)) i++; }
  function parseExpr() {
    let val = parseTerm();
    while (true) {
      skipWs();
      if (i < n && (str[i] === '+' || str[i] === '-')) {
        const op = str[i++];
        const rhs = parseTerm();
        val = op === '+' ? val + rhs : val - rhs;
      } else break;
    }
    return val;
  }
  function parseTerm() {
    let val = parseFactor();
    while (true) {
      skipWs();
      if (i < n && (str[i] === '*' || str[i] === '/')) {
        const op = str[i++];
        const rhs = parseFactor();
        val = op === '*' ? val * rhs : val / rhs;
      } else break;
    }
    return val;
  }
  function parseFactor() {
    skipWs();
    if (i < n && str[i] === '(') {
      i++;
      const v = parseExpr();
      skipWs();
      if (i < n && str[i] === ')') i++;
      return v;
    }
    // nested calc(...)
    const calcMatch = str.slice(i).match(/^calc\s*\(/i);
    if (calcMatch) {
      i += calcMatch[0].length;
      const v = parseExpr();
      skipWs();
      if (i < n && str[i] === ')') i++;
      return v;
    }
    const start = i;
    if (i < n && (str[i] === '+' || str[i] === '-')) i++;
    while (i < n && (str.charCodeAt(i) >= 48 && str.charCodeAt(i) <= 57 || str[i] === '.')) i++;
    // exponent
    if (i < n && (str[i] === 'e' || str[i] === 'E')) {
      i++;
      if (i < n && (str[i] === '+' || str[i] === '-')) i++;
      while (i < n && str.charCodeAt(i) >= 48 && str.charCodeAt(i) <= 57) i++;
    }
    const numStr = str.slice(start, i).trim();
    // unit (letters or %)
    const unitStart = i;
    while (i < n && ((str.charCodeAt(i) >= 65 && str.charCodeAt(i) <= 90) || (str.charCodeAt(i) >= 97 && str.charCodeAt(i) <= 122) || str[i] === '%')) i++;
    const unit = str.slice(unitStart, i).trim();
    const num = parseFloat(numStr);
    if (!Number.isFinite(num)) throw new Error('bad number');
    const v = valueOfUnit(num, unit);
    if (!Number.isFinite(v)) throw new Error('bad unit');
    return v;
  }
  const result = parseExpr();
  skipWs();
  if (i !== n) throw new Error('trailing');
  return result;
}

function numberValueOfUnit(num, unit, pctScale) {
  const u = (unit || '').toLowerCase();
  if (u === '' ) return num;
  if (u === '%') return (num / 100) * pctScale;
  if (u === 'deg') return num;
  if (u === 'rad') return num * 180 / Math.PI;
  if (u === 'grad') return num * 0.9;
  if (u === 'turn') return num * 360;
  return NaN;
}

function angleValueOfUnit(num, unit) {
  const u = (unit || '').toLowerCase();
  if (u === '' || u === 'deg') return num;
  if (u === '%') return (num / 100) * 360;
  if (u === 'rad') return num * 180 / Math.PI;
  if (u === 'grad') return num * 0.9;
  if (u === 'turn') return num * 360;
  return NaN;
}

export function parseNumberOrPercent(tok, pctScale, noneVal = 0) {
  if (!tok) return NaN;
  tok = String(tok).trim();
  if (tok === 'none') return noneVal;
  // calc(...) support (prefix-guarded to skip regex on normal numbers/percentages)
  if (tok.length >= 6 && (tok.charCodeAt(0) | 32) === 99 && (tok.charCodeAt(1) | 32) === 97 && /^calc\s*\(/i.test(tok)) {
    const openIdx = tok.indexOf('(');
    const closeIdx = findMatchingParen(tok, openIdx);
    if (closeIdx !== -1 && closeIdx === tok.length - 1) {
      try {
        const inner = tok.slice(openIdx + 1, closeIdx);
        const val = evalCalc(inner, (num, unit) => numberValueOfUnit(num, unit, pctScale));
        return Number.isFinite(val) ? val : NaN;
      } catch (e) {
        return NaN;
      }
    }
  }
  const last = tok.charCodeAt(tok.length - 1);
  if (last === 37) { // '%'
    const v = parseFloat(tok.slice(0, -1));
    return Number.isFinite(v) ? (v / 100) * pctScale : NaN;
  }
  return NUM_RE.test(tok) ? parseFloat(tok) : NaN;
}

export function parseAngleDeg(tok) {
  if (!tok) return NaN;
  tok = String(tok).trim();
  if (tok === 'none') return 0;
  // calc(...) support (prefix-guarded to skip regex on normal angles)
  if (tok.length >= 6 && (tok.charCodeAt(0) | 32) === 99 && (tok.charCodeAt(1) | 32) === 97 && /^calc\s*\(/i.test(tok)) {
    const openIdx = tok.indexOf('(');
    const closeIdx = findMatchingParen(tok, openIdx);
    if (closeIdx !== -1 && closeIdx === tok.length - 1) {
      try {
        const inner = tok.slice(openIdx + 1, closeIdx);
        const val = evalCalc(inner, angleValueOfUnit);
        if (!Number.isFinite(val)) return NaN;
        return ((val % 360) + 360) % 360;
      } catch (e) {
        return NaN;
      }
    }
  }
  const len = tok.length;
  let mul = 1;
  let numStr = tok;
  if (len > 3) {
    const c1 = tok.charCodeAt(len - 3) | 32;
    const c2 = tok.charCodeAt(len - 2) | 32;
    const c3 = tok.charCodeAt(len - 1) | 32;
    if (c1 === 100 && c2 === 101 && c3 === 103) { // 'deg'
      numStr = tok.slice(0, len - 3);
    } else if (c1 === 114 && c2 === 97 && c3 === 100) { // 'rad' or 'grad'
      if (len > 4 && (tok.charCodeAt(len - 4) | 32) === 103) {
        mul = 0.9;
        numStr = tok.slice(0, len - 4);
      } else {
        mul = 180 / Math.PI;
        numStr = tok.slice(0, len - 3);
      }
    } else if (len > 4 && c1 === 117 && c2 === 114 && c3 === 110 && (tok.charCodeAt(len - 4) | 32) === 116) { // 'turn'
      mul = 360;
      numStr = tok.slice(0, len - 4);
    }
  }
  if (!NUM_RE.test(numStr)) return NaN;
  const v = parseFloat(numStr) * mul;
  return ((v % 360) + 360) % 360;
}

export function parseAlpha(tok) {
  if (tok === undefined || tok === '') return 1;
  const v = parseNumberOrPercent(tok, 1, 0);
  return Number.isFinite(v) ? clamp(v, 0, 1) : NaN;
}

export function splitFnArgs(body) {
  const trimmed = body.trim();
  if (!trimmed) return null;
  if (FROM_RE.test(trimmed)) return null;
  // comma syntax
  if (trimmed.indexOf(',') !== -1) {
    const parts = splitTopLevel(trimmed, ',');
    if (parts.length !== 3 && parts.length !== 4) return null;
    return [parts[0].trim(), parts[1].trim(), parts[2].trim(), parts[3] !== undefined ? parts[3].trim() : undefined];
  }
  // slash at top level
  let slashIdx = -1;
  let depth = 0;
  let quote = 0;
  for (let i = 0; i < trimmed.length; i++) {
    const c = trimmed.charCodeAt(i);
    if (quote) {
      if (c === 92) { i++; continue; }
      if (c === quote) quote = 0;
      continue;
    }
    if (c === 34 || c === 39) quote = c;
    else if (c === 40) depth++;
    else if (c === 41) depth = depth > 0 ? depth - 1 : 0;
    else if (depth === 0 && c === 47) { slashIdx = i; break; }
  }
  // ensure only one top-level slash
  if (slashIdx !== -1) {
    let second = -1;
    let d2 = 0;
    let q2 = 0;
    for (let i = slashIdx + 1; i < trimmed.length; i++) {
      const c = trimmed.charCodeAt(i);
      if (q2) {
        if (c === 92) { i++; continue; }
        if (c === q2) q2 = 0;
        continue;
      }
      if (c === 34 || c === 39) q2 = c;
      else if (c === 40) d2++;
      else if (c === 41) d2 = d2 > 0 ? d2 - 1 : 0;
      else if (d2 === 0 && c === 47) { second = i; break; }
    }
    if (second !== -1) return null;
  }
  let main = trimmed;
  let alphaTok;
  if (slashIdx !== -1) {
    main = trimmed.slice(0, slashIdx).trim();
    alphaTok = trimmed.slice(slashIdx + 1).trim();
  }
  const parts = splitWhitespaceTopLevel(main);
  if (parts.length !== 3) return null;
  return [parts[0], parts[1], parts[2], alphaTok];
}

// Zero-allocation charCode parser for standard rgb()/rgba()
export function parseFastRgb(s, start, end) {
  let i = start;
  let n0 = 0, n1 = 0, n2 = 0, n3 = 1;
  let count = 0;
  let sepMode = 0; // 0=unknown, 1=comma, 2=space

  while (i < end) {
    while (i < end && s.charCodeAt(i) <= 32) i++;
    if (i >= end) break;
    if (count === 4) return null;

    let c = s.charCodeAt(i);
    // Slash separator before alpha in modern space syntax
    if (count === 3 && c === 47) {
      if (sepMode === 1) return null;
      sepMode = 2;
      i++;
      while (i < end && s.charCodeAt(i) <= 32) i++;
      if (i >= end) return null;
      c = s.charCodeAt(i);
    }

    let neg = false;
    if (c === 45) { neg = true; i++; c = i < end ? s.charCodeAt(i) : 0; }
    else if (c === 43) { i++; c = i < end ? s.charCodeAt(i) : 0; }

    let val = 0;
    let hasDigits = false;
    while (i < end) {
      c = s.charCodeAt(i);
      if (c >= 48 && c <= 57) {
        val = val * 10 + (c - 48);
        hasDigits = true;
        i++;
      } else {
        break;
      }
    }
    if (i < end && s.charCodeAt(i) === 46) {
      i++;
      let scale = 0.1;
      while (i < end) {
        c = s.charCodeAt(i);
        if (c >= 48 && c <= 57) {
          val += (c - 48) * scale;
          scale *= 0.1;
          hasDigits = true;
          i++;
        } else {
          break;
        }
      }
    }
    if (!hasDigits) return null;
    if (i < end) {
      const next = s.charCodeAt(i);
      // Percentage, exponent, or unexpected char -> delegate to full CSS Color 4 parser
      if (next > 32 && next !== 44 && next !== 47) return null;
    }
    const signed = neg ? -val : val;
    if (count === 0) n0 = signed;
    else if (count === 1) n1 = signed;
    else if (count === 2) n2 = signed;
    else n3 = signed;
    count++;

    while (i < end && s.charCodeAt(i) <= 32) i++;
    if (i < end && s.charCodeAt(i) === 44) {
      if (sepMode === 2) return null;
      sepMode = 1;
      i++;
    } else if (count < 3 && sepMode === 0) {
      sepMode = 2;
    }
  }

  if (count !== 3 && count !== 4) return null;
  return [
    clamp(n0, 0, 255),
    clamp(n1, 0, 255),
    clamp(n2, 0, 255),
    count === 4 ? clamp(n3, 0, 1) : 1,
  ];
}

export function hslToRgb255(hDeg, s, l) {
  const h = ((hDeg % 360) + 360) % 360;
  const c = (1 - Math.abs(2 * l - 1)) * s;
  const x = c * (1 - Math.abs(((h / 60) % 2) - 1));
  const m = l - c * 0.5;
  let r = 0, g = 0, b = 0;
  if (h < 60) { r = c; g = x; }
  else if (h < 120) { r = x; g = c; }
  else if (h < 180) { g = c; b = x; }
  else if (h < 240) { g = x; b = c; }
  else if (h < 300) { r = x; b = c; }
  else { r = c; b = x; }
  return [(r + m) * 255, (g + m) * 255, (b + m) * 255];
}

export function rgb255ToHsl(r255, g255, b255) {
  const r = clamp(r255 / 255, 0, 1);
  const g = clamp(g255 / 255, 0, 1);
  const b = clamp(b255 / 255, 0, 1);
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const l = (max + min) * 0.5;
  const d = max - min;
  if (d === 0) return [0, 0, l * 100];
  const s = d / (1 - Math.abs(2 * l - 1));
  let h;
  if (max === r) h = ((g - b) / d) % 6;
  else if (max === g) h = (b - r) / d + 2;
  else h = (r - g) / d + 4;
  h *= 60;
  if (h < 0) h += 360;
  return [h, s * 100, l * 100];
}

export function oklabToRgb255(L, a, b) {
  const l_ = L + 0.3963377774 * a + 0.2158037573 * b;
  const m_ = L - 0.1055613458 * a - 0.0638541728 * b;
  const s_ = L - 0.0894841775 * a - 1.2914855480 * b;
  const l = l_ * l_ * l_;
  const m = m_ * m_ * m_;
  const s = s_ * s_ * s_;
  return [
    linearToSrgb255(+4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s),
    linearToSrgb255(-1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s),
    linearToSrgb255(-0.0041960863 * l - 0.7034186147 * m + 1.7076147010 * s),
  ];
}

export function xyzD65ToRgb255(X, Y, Z) {
  return [
    linearToSrgb255(3.2409699419045213 * X - 1.5373831775700935 * Y - 0.4986107602930033 * Z),
    linearToSrgb255(-0.9692436362808798 * X + 1.8759675015077206 * Y + 0.0415550574071756 * Z),
    linearToSrgb255(0.0556300796969936 * X - 0.2039769588889766 * Y + 1.0569715142428786 * Z),
  ];
}

export function xyzD50ToRgb255(X, Y, Z) {
  return xyzD65ToRgb255(
    0.9554734527042182 * X - 0.0230985368742614 * Y + 0.0632593086610217 * Z,
    -0.0283697069632081 * X + 1.0099954580058226 * Y + 0.0210413989669430 * Z,
    0.0123140016883199 * X - 0.0205076964334779 * Y + 1.3303659366080753 * Z
  );
}

export function labToRgb255(L, a, b) {
  const fy = (L + 16) / 116;
  const fx = a / 500 + fy;
  const fz = fy - b / 200;
  const eps = 216 / 24389;
  const kappa = 24389 / 27;
  const fx3 = fx * fx * fx;
  const fz3 = fz * fz * fz;
  const xr = fx3 > eps ? fx3 : (116 * fx - 16) / kappa;
  const yr = L > kappa * eps ? fy * fy * fy : L / kappa;
  const zr = fz3 > eps ? fz3 : (116 * fz - 16) / kappa;
  return xyzD50ToRgb255(xr * 0.9642956764295677, yr, zr * 0.8251046025104602);
}

// Zero-allocation OKLab out-buffer for transformRgba hot path (const array ref for IIFE bundler compatibility)
export const _okOut = [0, 0, 0];
export function rgb255ToOklabInto(r, g, b) {
  const lr = srgb255ToLinear(r), lg = srgb255ToLinear(g), lb = srgb255ToLinear(b);
  const l = Math.cbrt(0.4122214708 * lr + 0.5363325363 * lg + 0.0514459929 * lb);
  const m = Math.cbrt(0.2119034982 * lr + 0.6806995451 * lg + 0.1073969566 * lb);
  const s = Math.cbrt(0.0883024619 * lr + 0.2817188376 * lg + 0.6299787005 * lb);
  _okOut[0] = 0.2104542553 * l + 0.7936177850 * m - 0.0040720468 * s;
  _okOut[1] = 1.9779984951 * l - 2.4285922050 * m + 0.4505937099 * s;
  _okOut[2] = 0.0259040371 * l + 0.7827717662 * m - 0.8086757660 * s;
}

export function rgb255ToOklab(r, g, b) {
  rgb255ToOklabInto(r, g, b);
  return [_okOut[0], _okOut[1], _okOut[2]];
}
export { rgb255ToOklab as rgb255ToOklabLocal };

export function parseColorFunction(body) {
  const trimmed = body.trim();
  if (!trimmed || FROM_RE.test(trimmed)) return null;
  const slashParts = splitTopLevel(trimmed, '/');
  if (slashParts.length > 2) return null;
  const main = slashParts[0];
  const alphaTok = slashParts.length === 2 ? slashParts[1] : undefined;
  const parts = splitWhitespaceTopLevel(main);
  if (parts.length !== 4) return null;
  const space = parts[0].toLowerCase();
  const c1 = parseNumberOrPercent(parts[1], 1, 0);
  const c2 = parseNumberOrPercent(parts[2], 1, 0);
  const c3 = parseNumberOrPercent(parts[3], 1, 0);
  const a = parseAlpha(alphaTok);
  if (!Number.isFinite(c1) || !Number.isFinite(c2) || !Number.isFinite(c3) || !Number.isFinite(a)) return null;

  if (space === 'srgb') return [clamp(c1, 0, 1) * 255, clamp(c2, 0, 1) * 255, clamp(c3, 0, 1) * 255, a];
  if (space === 'srgb-linear') return [linearToSrgb255(c1), linearToSrgb255(c2), linearToSrgb255(c3), a];
  if (space === 'display-p3') {
    const lin = (v) => {
      const av = Math.abs(v);
      return (v < 0 ? -1 : 1) * (av <= 0.04045 ? av / 12.92 : Math.pow((av + 0.055) / 1.055, 2.4));
    };
    const lr = lin(c1), lg = lin(c2), lb = lin(c3);
    return [
      linearToSrgb255(1.2249401762805588 * lr - 0.2249401762805588 * lg),
      linearToSrgb255(-0.0420569547096883 * lr + 1.0420569547096883 * lg),
      linearToSrgb255(-0.0196375545903344 * lr - 0.0786360455506323 * lg + 1.0982736001409667 * lb),
      a,
    ];
  }
  if (space === 'a98-rgb') {
    const lin = (v) => Math.sign(v) * Math.pow(Math.abs(v), 563 / 256);
    const lr = lin(c1), lg = lin(c2), lb = lin(c3);
    const rgb = xyzD65ToRgb255(
      0.5766690429101305 * lr + 0.1855582379065463 * lg + 0.1882286462349947 * lb,
      0.2973449752505360 * lr + 0.6273635662554661 * lg + 0.0752914584939979 * lb,
      0.0270313613864123 * lr + 0.0706888525358272 * lg + 0.9913375368376388 * lb
    );
    return [rgb[0], rgb[1], rgb[2], a];
  }
  if (space === 'prophoto-rgb') {
    const lin = (v) => { const av = Math.abs(v); return Math.sign(v) * (av <= 16 / 512 ? av / 16 : Math.pow(av, 1.8)); };
    const lr = lin(c1), lg = lin(c2), lb = lin(c3);
    const rgb = xyzD50ToRgb255(
      0.7977604896723027 * lr + 0.1351858371757403 * lg + 0.0313493495815248 * lb,
      0.2880711282292934 * lr + 0.7118432178101014 * lg + 0.0000856539606052 * lb,
      0.8251046025104602 * lb
    );
    return [rgb[0], rgb[1], rgb[2], a];
  }
  if (space === 'rec2020') {
    const al = 1.09929682680944, be = 0.018053968510807;
    const lin = (v) => { const av = Math.abs(v); return Math.sign(v) * (av < be * 4.5 ? av / 4.5 : Math.pow((av + al - 1) / al, 1 / 0.45)); };
    const lr = lin(c1), lg = lin(c2), lb = lin(c3);
    const rgb = xyzD65ToRgb255(
      0.6369580483012914 * lr + 0.1446169035862083 * lg + 0.1688809751641721 * lb,
      0.2627002120112671 * lr + 0.6779980715188708 * lg + 0.0593017164698619 * lb,
      0.0280726930490874 * lg + 1.0609850577107910 * lb
    );
    return [rgb[0], rgb[1], rgb[2], a];
  }
  if (space === 'xyz' || space === 'xyz-d65') {
    const rgb = xyzD65ToRgb255(c1, c2, c3);
    return [rgb[0], rgb[1], rgb[2], a];
  }
  if (space === 'xyz-d50') {
    const rgb = xyzD50ToRgb255(c1, c2, c3);
    return [rgb[0], rgb[1], rgb[2], a];
  }
  return null;
}

export function parseHex(str) {
  const len = str.length;
  if (len === 7 || len === 9) {
    const c1 = str.charCodeAt(1), c2 = str.charCodeAt(2);
    const c3 = str.charCodeAt(3), c4 = str.charCodeAt(4);
    const c5 = str.charCodeAt(5), c6 = str.charCodeAt(6);
    if ((c1 | c2 | c3 | c4 | c5 | c6) >= 128) return null;
    const r1 = HEX_LUT[c1], r2 = HEX_LUT[c2];
    const g1 = HEX_LUT[c3], g2 = HEX_LUT[c4];
    const b1 = HEX_LUT[c5], b2 = HEX_LUT[c6];
    if ((r1 | r2 | g1 | g2 | b1 | b2) < 0) return null;
    let a = 1;
    if (len === 9) {
      const c7 = str.charCodeAt(7), c8 = str.charCodeAt(8);
      if ((c7 | c8) >= 128) return null;
      const a1 = HEX_LUT[c7], a2 = HEX_LUT[c8];
      if ((a1 | a2) < 0) return null;
      a = ((a1 << 4) | a2) / 255;
    }
    return [(r1 << 4) | r2, (g1 << 4) | g2, (b1 << 4) | b2, a];
  }
  if (len === 4 || len === 5) {
    const c1 = str.charCodeAt(1), c2 = str.charCodeAt(2), c3 = str.charCodeAt(3);
    if ((c1 | c2 | c3) >= 128) return null;
    const r = HEX_LUT[c1], g = HEX_LUT[c2], b = HEX_LUT[c3];
    if ((r | g | b) < 0) return null;
    let a = 1;
    if (len === 5) {
      const c4 = str.charCodeAt(4);
      if (c4 >= 128) return null;
      const av = HEX_LUT[c4];
      if (av < 0) return null;
      a = (av * 17) / 255;
    }
    return [r * 17, g * 17, b * 17, a];
  }
  return null;
}

// Conceptual aliases

