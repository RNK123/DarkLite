// Fast CSS Color Level 4 parser with zero catastrophic regexes and zero-allocation rgb()/rgba()/#hex fast paths.
// Output format: [r, g, b, a] where r, g, b in [0..255] (floats) and a in [0..1].

import { getNamedColors } from './constants.js';

const SRGB_LUT = new Float64Array(256);
for (let i = 0; i < 256; i++) {
  const x = i / 255;
  SRGB_LUT[i] = x <= 0.04045 ? x / 12.92 : Math.pow((x + 0.055) / 1.055, 2.4);
}

const NUM_RE = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i;
const FROM_RE = /^from\s+/i;
const IN_RE = /^in\s+/i;
const WS_RE = /\s+/;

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

function hexVal(cc) {
  if (cc >= 48 && cc <= 57) return cc - 48;
  if (cc >= 97 && cc <= 102) return cc - 87;
  if (cc >= 65 && cc <= 70) return cc - 55;
  return -1;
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

function parseNumberOrPercent(tok, pctScale, noneVal = 0) {
  if (!tok) return NaN;
  if (tok === 'none') return noneVal;
  const last = tok.charCodeAt(tok.length - 1);
  if (last === 37) { // '%'
    const v = parseFloat(tok.slice(0, -1));
    return Number.isFinite(v) ? (v / 100) * pctScale : NaN;
  }
  return NUM_RE.test(tok) ? parseFloat(tok) : NaN;
}

function parseAngleDeg(tok) {
  if (!tok) return NaN;
  if (tok === 'none') return 0;
  const lower = tok.toLowerCase();
  let mul = 1;
  let numStr = lower;
  if (lower.endsWith('deg')) numStr = lower.slice(0, -3);
  else if (lower.endsWith('turn')) { mul = 360; numStr = lower.slice(0, -4); }
  else if (lower.endsWith('grad')) { mul = 0.9; numStr = lower.slice(0, -4); }
  else if (lower.endsWith('rad')) { mul = 180 / Math.PI; numStr = lower.slice(0, -3); }
  if (!NUM_RE.test(numStr)) return NaN;
  const v = parseFloat(numStr) * mul;
  return ((v % 360) + 360) % 360;
}

function parseAlpha(tok) {
  if (tok === undefined || tok === '') return 1;
  const v = parseNumberOrPercent(tok, 1, 0);
  return Number.isFinite(v) ? clamp(v, 0, 1) : NaN;
}

function splitFnArgs(body) {
  const trimmed = body.trim();
  if (!trimmed || trimmed.indexOf('(') !== -1 || FROM_RE.test(trimmed)) return null;
  if (trimmed.indexOf(',') !== -1) {
    const parts = trimmed.split(',');
    if (parts.length !== 3 && parts.length !== 4) return null;
    return [parts[0].trim(), parts[1].trim(), parts[2].trim(), parts[3] !== undefined ? parts[3].trim() : undefined];
  }
  const slashIdx = trimmed.indexOf('/');
  let main = trimmed;
  let alphaTok;
  if (slashIdx !== -1) {
    if (trimmed.indexOf('/', slashIdx + 1) !== -1) return null;
    main = trimmed.slice(0, slashIdx).trim();
    alphaTok = trimmed.slice(slashIdx + 1).trim();
  }
  const parts = main.split(WS_RE);
  if (parts.length !== 3) return null;
  return [parts[0], parts[1], parts[2], alphaTok];
}

// Zero-allocation charCode parser for standard `rgb(r, g, b)` / `rgba(r, g, b, a)` / `rgb(r g b / a)`
// without percentages or scientific notation. Returns null on edge syntax to fall back cleanly.
function parseFastRgb(s, start, end) {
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

function hslToRgb255(hDeg, s, l) {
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

function oklabToRgb255(L, a, b) {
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

function xyzD65ToRgb255(X, Y, Z) {
  return [
    linearToSrgb255(3.2409699419045213 * X - 1.5373831775700935 * Y - 0.4986107602930033 * Z),
    linearToSrgb255(-0.9692436362808798 * X + 1.8759675015077206 * Y + 0.0415550574071756 * Z),
    linearToSrgb255(0.0556300796969936 * X - 0.2039769588889766 * Y + 1.0569715142428786 * Z),
  ];
}

function xyzD50ToRgb255(X, Y, Z) {
  return xyzD65ToRgb255(
    0.9554734527042182 * X - 0.0230985368742614 * Y + 0.0632593086610217 * Z,
    -0.0283697069632081 * X + 1.0099954580058226 * Y + 0.0210413989669430 * Z,
    0.0123140016883199 * X - 0.0205076964334779 * Y + 1.3303659366080753 * Z
  );
}

// CIE Lab (D50) -> XYZ D50 -> Bradford D65 -> linear sRGB
function labToRgb255(L, a, b) {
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

function parseColorFunction(body) {
  const trimmed = body.trim();
  if (!trimmed || trimmed.indexOf('(') !== -1) return null;
  const slashIdx = trimmed.indexOf('/');
  let main = trimmed;
  let alphaTok;
  if (slashIdx !== -1) {
    main = trimmed.slice(0, slashIdx).trim();
    alphaTok = trimmed.slice(slashIdx + 1).trim();
  }
  const parts = main.split(WS_RE);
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

function parseColorMixPart(part) {
  const toks = splitWhitespaceTopLevel(part);
  if (toks.length === 1) {
    const col = parseColor(toks[0]);
    return col ? [col, null] : null;
  }
  if (toks.length === 2) {
    if (toks[0].charCodeAt(toks[0].length - 1) === 37) {
      const p = parseFloat(toks[0].slice(0, -1));
      const col = parseColor(toks[1]);
      return col && Number.isFinite(p) ? [col, p] : null;
    }
    if (toks[1].charCodeAt(toks[1].length - 1) === 37) {
      const p = parseFloat(toks[1].slice(0, -1));
      const col = parseColor(toks[0]);
      return col && Number.isFinite(p) ? [col, p] : null;
    }
  }
  return null;
}

function parseColorMix(body) {
  const args = splitTopLevel(body, ',');
  if (args.length !== 3 || !IN_RE.test(args[0])) return null;
  const p1 = parseColorMixPart(args[1]);
  const p2 = parseColorMixPart(args[2]);
  if (!p1 || !p2) return null;

  let w1 = p1[1], w2 = p2[1];
  if (w1 === null && w2 === null) { w1 = 50; w2 = 50; }
  else if (w1 === null) w1 = clamp(100 - w2, 0, 100);
  else if (w2 === null) w2 = clamp(100 - w1, 0, 100);
  const sum = w1 + w2;
  if (sum <= 0) return null;
  const alphaMul = sum < 100 ? sum / 100 : 1;
  const f1 = w1 / sum;
  const f2 = w2 / sum;

  const c1 = p1[0], c2 = p2[0];
  const a1 = c1[3], a2 = c2[3];
  const space = args[0].slice(2).trim().split(WS_RE)[0].toLowerCase();
  const denom = a1 * f1 + a2 * f2;
  const outA = denom * alphaMul;
  if (outA <= 0.0001) return [0, 0, 0, 0];

  const k1 = a1 * f1 / denom;
  const k2 = a2 * f2 / denom;
  if (space === 'srgb') {
    return [c1[0] * k1 + c2[0] * k2, c1[1] * k1 + c2[1] * k2, c1[2] * k1 + c2[2] * k2, clamp(outA, 0, 1)];
  }
  return [
    linearToSrgb255(srgb255ToLinear(c1[0]) * k1 + srgb255ToLinear(c2[0]) * k2),
    linearToSrgb255(srgb255ToLinear(c1[1]) * k1 + srgb255ToLinear(c2[1]) * k2),
    linearToSrgb255(srgb255ToLinear(c1[2]) * k1 + srgb255ToLinear(c2[2]) * k2),
    clamp(outA, 0, 1),
  ];
}

function parseHex(str) {
  const len = str.length;
  if (len === 7 || len === 9) {
    const r1 = hexVal(str.charCodeAt(1)), r2 = hexVal(str.charCodeAt(2));
    const g1 = hexVal(str.charCodeAt(3)), g2 = hexVal(str.charCodeAt(4));
    const b1 = hexVal(str.charCodeAt(5)), b2 = hexVal(str.charCodeAt(6));
    if ((r1 | r2 | g1 | g2 | b1 | b2) < 0) return null;
    let a = 1;
    if (len === 9) {
      const a1 = hexVal(str.charCodeAt(7)), a2 = hexVal(str.charCodeAt(8));
      if ((a1 | a2) < 0) return null;
      a = ((a1 << 4) | a2) / 255;
    }
    return [(r1 << 4) | r2, (g1 << 4) | g2, (b1 << 4) | b2, a];
  }
  if (len === 4 || len === 5) {
    const r = hexVal(str.charCodeAt(1));
    const g = hexVal(str.charCodeAt(2));
    const b = hexVal(str.charCodeAt(3));
    if ((r | g | b) < 0) return null;
    let a = 1;
    if (len === 5) {
      const av = hexVal(str.charCodeAt(4));
      if (av < 0) return null;
      a = (av * 17) / 255;
    }
    return [r * 17, g * 17, b * 17, a];
  }
  return null;
}

/**
 * Parse a CSS Color Level 4 string into [r, g, b, a] (r,g,b in 0..255, a in 0..1),
 * or null if not a standalone static color.
 */
export function parseColor(input) {
  if (!input) return null;
  let len = input.length;
  if (len < 3) return null;
  const s = (input.charCodeAt(0) <= 32 || input.charCodeAt(len - 1) <= 32) ? input.trim() : input;
  len = s.length;
  if (len < 3) return null;

  const first = s.charCodeAt(0);
  // Fast path 1: #hex
  if (first === 35) return parseHex(s);

  const paren = s.indexOf('(');
  if (paren === -1) {
    if (s === 'transparent') return [0, 0, 0, 0];
    if (s === 'white') return [255, 255, 255, 1];
    if (s === 'black') return [0, 0, 0, 1];
    const named = getNamedColors();
    let packed = named.get(s);
    if (packed === undefined) {
      const lower = s.toLowerCase();
      if (lower === s) return null;
      if (lower === 'transparent') return [0, 0, 0, 0];
      packed = named.get(lower);
      if (packed === undefined) return null;
    }
    return [(packed >> 16) & 255, (packed >> 8) & 255, packed & 255, 1];
  }

  if (s.charCodeAt(len - 1) !== 41) return null;

  // Fast path 2: rgb(...) / rgba(...) — avoids regexes, split(), and findMatchingParen() for 99% of CSSOM & style colors!
  if ((first === 114 || first === 82) && (paren === 3 || paren === 4)) {
    const c1 = s.charCodeAt(1) | 32;
    const c2 = s.charCodeAt(2) | 32;
    if (c1 === 103 && c2 === 98 && (paren === 3 || (s.charCodeAt(3) | 32) === 97)) {
      const fast = parseFastRgb(s, paren + 1, len - 1);
      if (fast !== null) return fast;
    }
  }

  if (findMatchingParen(s, paren) !== len - 1) return null;

  const fn = s.slice(0, paren).toLowerCase();
  const body = s.slice(paren + 1, len - 1);

  if (fn === 'rgb' || fn === 'rgba') {
    const args = splitFnArgs(body);
    if (!args) return null;
    const r = parseNumberOrPercent(args[0], 255, 0);
    const g = parseNumberOrPercent(args[1], 255, 0);
    const b = parseNumberOrPercent(args[2], 255, 0);
    const a = parseAlpha(args[3]);
    if (!Number.isFinite(r) || !Number.isFinite(g) || !Number.isFinite(b) || !Number.isFinite(a)) return null;
    return [clamp(r, 0, 255), clamp(g, 0, 255), clamp(b, 0, 255), a];
  }

  if (fn === 'hsl' || fn === 'hsla') {
    const args = splitFnArgs(body);
    if (!args) return null;
    const h = parseAngleDeg(args[0]);
    const sat = parseNumberOrPercent(args[1], 100, 0);
    const lig = parseNumberOrPercent(args[2], 100, 0);
    const a = parseAlpha(args[3]);
    if (!Number.isFinite(h) || !Number.isFinite(sat) || !Number.isFinite(lig) || !Number.isFinite(a)) return null;
    const rgb = hslToRgb255(h, clamp(sat, 0, 100) / 100, clamp(lig, 0, 100) / 100);
    return [rgb[0], rgb[1], rgb[2], a];
  }

  if (fn === 'hwb') {
    const args = splitFnArgs(body);
    if (!args) return null;
    const h = parseAngleDeg(args[0]);
    let w = parseNumberOrPercent(args[1], 100, 0) / 100;
    let bk = parseNumberOrPercent(args[2], 100, 0) / 100;
    const a = parseAlpha(args[3]);
    if (!Number.isFinite(h) || !Number.isFinite(w) || !Number.isFinite(bk) || !Number.isFinite(a)) return null;
    w = clamp(w, 0, 1);
    bk = clamp(bk, 0, 1);
    if (w + bk >= 1) {
      const gray = (w / (w + bk)) * 255;
      return [gray, gray, gray, a];
    }
    const rgb0 = hslToRgb255(h, 1, 0.5);
    const f = 1 - w - bk;
    return [rgb0[0] * f + w * 255, rgb0[1] * f + w * 255, rgb0[2] * f + w * 255, a];
  }

  if (fn === 'oklab') {
    const args = splitFnArgs(body);
    if (!args) return null;
    const L = clamp(parseNumberOrPercent(args[0], 1, 0), 0, 1);
    const ca = parseNumberOrPercent(args[1], 0.4, 0);
    const cb = parseNumberOrPercent(args[2], 0.4, 0);
    const a = parseAlpha(args[3]);
    if (!Number.isFinite(L) || !Number.isFinite(ca) || !Number.isFinite(cb) || !Number.isFinite(a)) return null;
    const rgb = oklabToRgb255(L, ca, cb);
    return [rgb[0], rgb[1], rgb[2], a];
  }

  if (fn === 'oklch') {
    const args = splitFnArgs(body);
    if (!args) return null;
    const L = clamp(parseNumberOrPercent(args[0], 1, 0), 0, 1);
    const C = Math.max(0, parseNumberOrPercent(args[1], 0.4, 0));
    const h = parseAngleDeg(args[2]);
    const a = parseAlpha(args[3]);
    if (!Number.isFinite(L) || !Number.isFinite(C) || !Number.isFinite(h) || !Number.isFinite(a)) return null;
    const rad = (h * Math.PI) / 180;
    const rgb = oklabToRgb255(L, C * Math.cos(rad), C * Math.sin(rad));
    return [rgb[0], rgb[1], rgb[2], a];
  }

  if (fn === 'lab') {
    const args = splitFnArgs(body);
    if (!args) return null;
    const L = clamp(parseNumberOrPercent(args[0], 100, 0), 0, 100);
    const ca = parseNumberOrPercent(args[1], 125, 0);
    const cb = parseNumberOrPercent(args[2], 125, 0);
    const a = parseAlpha(args[3]);
    if (!Number.isFinite(L) || !Number.isFinite(ca) || !Number.isFinite(cb) || !Number.isFinite(a)) return null;
    const rgb = labToRgb255(L, ca, cb);
    return [rgb[0], rgb[1], rgb[2], a];
  }

  if (fn === 'lch') {
    const args = splitFnArgs(body);
    if (!args) return null;
    const L = clamp(parseNumberOrPercent(args[0], 100, 0), 0, 100);
    const C = Math.max(0, parseNumberOrPercent(args[1], 150, 0));
    const h = parseAngleDeg(args[2]);
    const a = parseAlpha(args[3]);
    if (!Number.isFinite(L) || !Number.isFinite(C) || !Number.isFinite(h) || !Number.isFinite(a)) return null;
    const rad = (h * Math.PI) / 180;
    const rgb = labToRgb255(L, C * Math.cos(rad), C * Math.sin(rad));
    return [rgb[0], rgb[1], rgb[2], a];
  }

  if (fn === 'color') return parseColorFunction(body);
  if (fn === 'color-mix') return parseColorMix(body);
  if (fn === 'light-dark') {
    const args = splitTopLevel(body, ',');
    if (args.length === 2) return parseColor(args[1]);
    return null;
  }

  return null;
}

function isPossibleTripletStart(c) {
  return (c >= 48 && c <= 57) || c === 46 || c === 43 || c === 45 || c === 110 || c === 78;
}

/**
 * Bare Tailwind / shadcn/ui RGB triplet: "255 255 255" or "255, 255, 255"
 */
export function parseBareRgbTriplet(input) {
  if (!input) return null;
  const s = (input.charCodeAt(0) <= 32 || input.charCodeAt(input.length - 1) <= 32) ? input.trim() : input;
  if (s.length < 5 || !isPossibleTripletStart(s.charCodeAt(0))) return null;
  const isComma = s.indexOf(',') !== -1;
  if (!isComma && s.indexOf(' ') === -1 && s.indexOf('\t') === -1) return null;
  const parts = isComma ? s.split(',') : s.split(WS_RE);
  if (parts.length !== 3) return null;
  const p0 = isComma ? parts[0].trim() : parts[0];
  const p1 = isComma ? parts[1].trim() : parts[1];
  const p2 = isComma ? parts[2].trim() : parts[2];
  const r = parseNumberOrPercent(p0, 255, 0);
  const g = parseNumberOrPercent(p1, 255, 0);
  const b = parseNumberOrPercent(p2, 255, 0);
  if (!Number.isFinite(r) || !Number.isFinite(g) || !Number.isFinite(b)) return null;
  if (r < 0 || r > 255 || g < 0 || g > 255 || b < 0 || b > 255) return null;
  const pctCount = (p0.endsWith('%') ? 1 : 0) + (p1.endsWith('%') ? 1 : 0) + (p2.endsWith('%') ? 1 : 0);
  if (pctCount !== 0 && pctCount !== 3) return null;
  return { rgb: [r, g, b, 1], comma: isComma };
}

/**
 * Bare shadcn/ui HSL triplet: "222.2 84% 4.9%" or "0, 0%, 100%"
 */
export function parseBareHslTriplet(input) {
  if (!input) return null;
  const s = (input.charCodeAt(0) <= 32 || input.charCodeAt(input.length - 1) <= 32) ? input.trim() : input;
  if (s.length < 5 || s.charCodeAt(s.length - 1) !== 37 || !isPossibleTripletStart(s.charCodeAt(0))) return null;
  const isComma = s.indexOf(',') !== -1;
  const parts = isComma ? s.split(',') : s.split(WS_RE);
  if (parts.length !== 3) return null;
  const p0 = isComma ? parts[0].trim() : parts[0];
  const p1 = isComma ? parts[1].trim() : parts[1];
  const p2 = isComma ? parts[2].trim() : parts[2];
  if (!p1.endsWith('%') || !p2.endsWith('%')) return null;
  const h = parseAngleDeg(p0);
  const sat = parseNumberOrPercent(p1, 100, 0);
  const lig = parseNumberOrPercent(p2, 100, 0);
  if (!Number.isFinite(h) || !Number.isFinite(sat) || !Number.isFinite(lig)) return null;
  const rgb = hslToRgb255(h, clamp(sat, 0, 100) / 100, clamp(lig, 0, 100) / 100);
  return { rgb: [rgb[0], rgb[1], rgb[2], 1], comma: isComma };
}

/**
 * Bare OKLCH triplet: "0.985 0.002 247.8" or "98.5% 0.002 247.8"
 */
export function parseBareOklchTriplet(input) {
  if (!input) return null;
  const s = (input.charCodeAt(0) <= 32 || input.charCodeAt(input.length - 1) <= 32) ? input.trim() : input;
  if (s.length < 5 || !isPossibleTripletStart(s.charCodeAt(0)) || (s.indexOf(' ') === -1 && s.indexOf('\t') === -1)) return null;
  const parts = s.split(WS_RE);
  if (parts.length !== 3) return null;
  const L = parseNumberOrPercent(parts[0], 1, 0);
  const C = parseNumberOrPercent(parts[1], 0.4, 0);
  const h = parseAngleDeg(parts[2]);
  if (!Number.isFinite(L) || !Number.isFinite(C) || !Number.isFinite(h)) return null;
  if (L < 0 || L > 1.001 || C < 0 || C > 0.5) return null;
  const rad = (h * Math.PI) / 180;
  const rgb = oklabToRgb255(clamp(L, 0, 1), C * Math.cos(rad), C * Math.sin(rad));
  return { rgb: [rgb[0], rgb[1], rgb[2], 1] };
}

const HEX_BYTE = new Array(256);
for (let i = 0; i < 256; i++) {
  HEX_BYTE[i] = i < 16 ? '0' + i.toString(16) : i.toString(16);
}

export function relativeLuminance(r, g, b) {
  return 0.2126 * srgb255ToLinear(r) + 0.7152 * srgb255ToLinear(g) + 0.0722 * srgb255ToLinear(b);
}

export function contrastRatio(rgb1, rgb2) {
  const l1 = relativeLuminance(rgb1[0], rgb1[1], rgb1[2]);
  const l2 = relativeLuminance(rgb2[0], rgb2[1], rgb2[2]);
  return l1 > l2 ? (l1 + 0.05) / (l2 + 0.05) : (l2 + 0.05) / (l1 + 0.05);
}

export function formatCssColor(r, g, b, a = 1) {
  const ri = r <= 0 ? 0 : r >= 255 ? 255 : (r + 0.5) | 0;
  const gi = g <= 0 ? 0 : g >= 255 ? 255 : (g + 0.5) | 0;
  const bi = b <= 0 ? 0 : b >= 255 ? 255 : (b + 0.5) | 0;
  if (a >= 0.996) {
    return '#' + HEX_BYTE[ri] + HEX_BYTE[gi] + HEX_BYTE[bi];
  }
  if (a <= 0.002) return 'transparent';
  const af = Math.round(clamp(a, 0, 1) * 1000) / 1000;
  return `rgba(${ri},${gi},${bi},${af})`;
}

export function compositeOver(fg, bg) {
  const a = fg[3] === undefined ? 1 : clamp(fg[3], 0, 1);
  if (a >= 0.995) return [fg[0], fg[1], fg[2], 1];
  if (a <= 0.005) return bg;
  const inv = 1 - a;
  return [fg[0] * a + bg[0] * inv, fg[1] * a + bg[1] * inv, fg[2] * a + bg[2] * inv, 1];
}
