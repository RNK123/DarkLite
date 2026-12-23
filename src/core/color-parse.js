// Fast CSS Color Level 4 parser with zero catastrophic regexes and zero-allocation rgb()/rgba()/#hex fast paths.
// Output format: [r, g, b, a] where r, g, b in [0..255] (floats) and a in [0..1].

const PACKED_COLORS =
  'aliceblue:f0f8ff antiquewhite:faebd7 aqua:00ffff aquamarine:7fffd4 azure:f0ffff ' +
  'beige:f5f5dc bisque:ffe4c4 black:000000 blanchedalmond:ffebcd blue:0000ff ' +
  'blueviolet:8a2be2 brown:a52a2a burlywood:deb887 cadetblue:5f9ea0 chartreuse:7fff00 ' +
  'chocolate:d2691e coral:ff7f50 cornflowerblue:6495ed cornsilk:fff8dc crimson:dc143c ' +
  'cyan:00ffff darkblue:00008b darkcyan:008b8b darkgoldenrod:b8860b darkgray:a9a9a9 ' +
  'darkgreen:006400 darkgrey:a9a9a9 darkkhaki:bdb76b darkmagenta:8b008b darkolivegreen:556b2f ' +
  'darkorange:ff8c00 darkorchid:9932cc darkred:8b0000 darksalmon:e9967a darkseagreen:8fbc8f ' +
  'darkslateblue:483d8b darkslategray:2f4f4f darkslategrey:2f4f4f darkturquoise:00ced1 darkviolet:9400d3 ' +
  'deeppink:ff1493 deepskyblue:00bfff dimgray:696969 dimgrey:696969 dodgerblue:1e90ff ' +
  'firebrick:b22222 floralwhite:fffaf0 forestgreen:228b22 fuchsia:ff00ff gainsboro:dcdcdc ' +
  'ghostwhite:f8f8ff gold:ffd700 goldenrod:daa520 gray:808080 green:008000 ' +
  'greenyellow:adff2f grey:808080 honeydew:f0fff0 hotpink:ff69b4 indianred:cd5c5c ' +
  'indigo:4b0082 ivory:fffff0 khaki:f0e68c lavender:e6e6fa lavenderblush:fff0f5 ' +
  'lawngreen:7cfc00 lemonchiffon:fffacd lightblue:add8e6 lightcoral:f08080 lightcyan:e0ffff ' +
  'lightgoldenrodyellow:fafad2 lightgray:d3d3d3 lightgreen:90ee90 lightgrey:d3d3d3 lightpink:ffb6c1 ' +
  'lightsalmon:ffa07a lightseagreen:20b2aa lightskyblue:87cefa lightslategray:778899 lightslategrey:778899 ' +
  'lightsteelblue:b0c4de lightyellow:ffffe0 lime:00ff00 limegreen:32cd32 linen:faf0e6 ' +
  'magenta:ff00ff maroon:800000 mediumaquamarine:66cdaa mediumblue:0000cd mediumorchid:ba55d3 ' +
  'mediumpurple:9370db mediumseagreen:3cb371 mediumslateblue:7b68ee mediumspringgreen:00fa9a mediumturquoise:48d1cc ' +
  'mediumvioletred:c71585 midnightblue:191970 mintcream:f5fffa mistyrose:ffe4e1 moccasin:ffe4b5 ' +
  'navajowhite:ffdead navy:000080 oldlace:fdf5e6 olive:808000 olivedrab:6b8e23 ' +
  'orange:ffa500 orangered:ff4500 orchid:da70d6 palegoldenrod:eee8aa palegreen:98fb98 ' +
  'paleturquoise:afeeee palevioletred:db7093 papayawhip:ffefd5 peachpuff:ffdab9 peru:cd853f ' +
  'pink:ffc0cb plum:dda0dd powderblue:b0e0e6 purple:800080 rebeccapurple:663399 ' +
  'red:ff0000 rosybrown:bc8f8f royalblue:4169e1 saddlebrown:8b4513 salmon:fa8072 ' +
  'sandybrown:f4a460 seagreen:2e8b57 seashell:fff5ee sienna:a0522d silver:c0c0c0 ' +
  'skyblue:87ceeb slateblue:6a5acd slategray:708090 slategrey:708090 snow:fffafa ' +
  'springgreen:00ff7f steelblue:4682b4 tan:d2b48c teal:008080 thistle:d8bfd8 ' +
  'tomato:ff6347 turquoise:40e0d0 violet:ee82ee wheat:f5deb3 white:ffffff ' +
  'whitesmoke:f5f5f5 yellow:ffff00 yellowgreen:9acd32 ' +
  'window:ffffff windowtext:000000 buttonface:efefef buttontext:000000 buttonborder:767676 ' +
  'field:ffffff fieldtext:000000 infobackground:ffffe1 infotext:000000 ' +
  'threedface:efefef threedhighlight:ffffff threedshadow:a0a0a0 threeddarkshadow:696969 ' +
  'threedlightshadow:e3e3e3 appworkspace:ababab menu:f0f0f0 menutext:000000 ' +
  'activeborder:b4b4b4 inactiveborder:f4f7fc scrollbar:c8c8c8 ' +
  'linktext:0000ee visitedtext:551a8b activetext:ff0000 graytext:6d6d6d ' +
  'mark:ffff00 marktext:000000 highlight:0078d7 highlighttext:ffffff ' +
  'canvas:ffffff canvastext:000000 accentcolor:0078d7 accentcolortext:ffffff ' +
  'selecteditem:0078d7 selecteditemtext:ffffff';

let _namedColors = null;
export function getNamedColors() {
  if (!_namedColors) {
    _namedColors = new Map();
    const entries = PACKED_COLORS.split(' ');
    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i], sep = entry.indexOf(':');
      _namedColors.set(entry.slice(0, sep), parseInt(entry.slice(sep + 1), 16));
    }
  }
  return _namedColors;
}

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

function rgb255ToOklabLocal(r, g, b) {
  const lr = srgb255ToLinear(r), lg = srgb255ToLinear(g), lb = srgb255ToLinear(b);
  const l = Math.cbrt(0.4122214708 * lr + 0.5363325363 * lg + 0.0514459929 * lb);
  const m = Math.cbrt(0.2119034982 * lr + 0.6806995451 * lg + 0.1073969566 * lb);
  const s = Math.cbrt(0.0883024619 * lr + 0.2817188376 * lg + 0.6299787005 * lb);
  return [
    0.2104542553 * l + 0.7936177850 * m - 0.0040720468 * s,
    1.9779984951 * l - 2.4285922050 * m + 0.4505937099 * s,
    0.0259040371 * l + 0.7827717662 * m - 0.8086757660 * s,
  ];
}

function interpHue(h1, h2, k2, mode) {
  let a = ((h1 % 360) + 360) % 360, b = ((h2 % 360) + 360) % 360;
  const d = b - a;
  if (mode === 'longer') {
    if (d > 0 && d < 180) a += 360;
    else if (d >= -180 && d <= 0) b += 360;
  } else if (mode === 'increasing') {
    if (b < a) b += 360;
  } else if (mode === 'decreasing') {
    if (a < b) a += 360;
  } else {
    if (d > 180) a += 360;
    else if (d < -180) b += 360;
  }
  return (((a + (b - a) * k2) % 360) + 360) % 360;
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
  const spaceToks = args[0].slice(2).trim().toLowerCase().split(WS_RE);
  const space = spaceToks[0];
  const hueMode = (spaceToks[1] && spaceToks[2] === 'hue') ? spaceToks[1] : 'shorter';
  const denom = a1 * f1 + a2 * f2;
  const outA = denom * alphaMul;
  if (outA <= 0.0001) return [0, 0, 0, 0];

  const k1 = a1 * f1 / denom;
  const k2 = a2 * f2 / denom;
  const clampedA = clamp(outA, 0, 1);
  if (space === 'srgb') {
    return [c1[0] * k1 + c2[0] * k2, c1[1] * k1 + c2[1] * k2, c1[2] * k1 + c2[2] * k2, clampedA];
  }
  if (space === 'oklab' || space === 'oklch') {
    const o1 = rgb255ToOklabLocal(c1[0], c1[1], c1[2]);
    const o2 = rgb255ToOklabLocal(c2[0], c2[1], c2[2]);
    let rgb;
    if (space === 'oklab') {
      rgb = oklabToRgb255(o1[0] * k1 + o2[0] * k2, o1[1] * k1 + o2[1] * k2, o1[2] * k1 + o2[2] * k2);
    } else {
      const C1 = Math.hypot(o1[1], o1[2]), C2 = Math.hypot(o2[1], o2[2]);
      let rad;
      if (C1 < 1e-4) rad = Math.atan2(o2[2], o2[1]);
      else if (C2 < 1e-4) rad = Math.atan2(o1[2], o1[1]);
      else {
        const h1 = Math.atan2(o1[2], o1[1]) * 180 / Math.PI;
        const h2 = Math.atan2(o2[2], o2[1]) * 180 / Math.PI;
        rad = interpHue(h1, h2, k2, hueMode) * Math.PI / 180;
      }
      const L = o1[0] * k1 + o2[0] * k2;
      const C = C1 * k1 + C2 * k2;
      rgb = oklabToRgb255(L, C * Math.cos(rad), C * Math.sin(rad));
    }
    return [rgb[0], rgb[1], rgb[2], clampedA];
  }
  if (space === 'hsl') {
    const h1 = rgb255ToHsl(c1[0], c1[1], c1[2]);
    const h2 = rgb255ToHsl(c2[0], c2[1], c2[2]);
    const hue = h1[1] < 1e-3 ? h2[0] : (h2[1] < 1e-3 ? h1[0] : interpHue(h1[0], h2[0], k2, hueMode));
    const rgb = hslToRgb255(hue, (h1[1] * k1 + h2[1] * k2) / 100, (h1[2] * k1 + h2[2] * k2) / 100);
    return [rgb[0], rgb[1], rgb[2], clampedA];
  }
  if (space === 'display-p3') {
    const r1 = srgb255ToLinear(c1[0]), g1 = srgb255ToLinear(c1[1]), b1 = srgb255ToLinear(c1[2]);
    const r2 = srgb255ToLinear(c2[0]), g2 = srgb255ToLinear(c2[1]), b2 = srgb255ToLinear(c2[2]);
    const p1r = linearToSrgb255(0.8224621 * r1 + 0.1775380 * g1);
    const p1g = linearToSrgb255(0.0331941 * r1 + 0.9668058 * g1);
    const p1b = linearToSrgb255(0.0170827 * r1 + 0.0723974 * g1 + 0.9105199 * b1);
    const p2r = linearToSrgb255(0.8224621 * r2 + 0.1775380 * g2);
    const p2g = linearToSrgb255(0.0331941 * r2 + 0.9668058 * g2);
    const p2b = linearToSrgb255(0.0170827 * r2 + 0.0723974 * g2 + 0.9105199 * b2);
    const pr = srgb255ToLinear(p1r * k1 + p2r * k2);
    const pg = srgb255ToLinear(p1g * k1 + p2g * k2);
    const pb = srgb255ToLinear(p1b * k1 + p2b * k2);
    return [
      linearToSrgb255(1.2249401 * pr - 0.2249404 * pg),
      linearToSrgb255(-0.0420569 * pr + 1.0420571 * pg),
      linearToSrgb255(-0.0196376 * pr - 0.0786361 * pg + 1.0982735 * pb),
      clampedA,
    ];
  }
  return [
    linearToSrgb255(srgb255ToLinear(c1[0]) * k1 + srgb255ToLinear(c2[0]) * k2),
    linearToSrgb255(srgb255ToLinear(c1[1]) * k1 + srgb255ToLinear(c2[1]) * k2),
    linearToSrgb255(srgb255ToLinear(c1[2]) * k1 + srgb255ToLinear(c2[2]) * k2),
    clampedA,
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

const TUPLE_TRANSPARENT = Object.freeze([0, 0, 0, 0]);
const TUPLE_WHITE = Object.freeze([255, 255, 255, 1]);
const TUPLE_BLACK = Object.freeze([0, 0, 0, 1]);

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
    if (s === 'transparent') return TUPLE_TRANSPARENT;
    if (s === 'white') return TUPLE_WHITE;
    if (s === 'black') return TUPLE_BLACK;
    const named = getNamedColors();
    let packed = named.get(s);
    if (packed === undefined) {
      const lower = s.toLowerCase();
      if (lower === s) return null;
      if (lower === 'transparent') return TUPLE_TRANSPARENT;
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

  if (fn === 'color') return parseColorFunction(body);
  if (fn === 'color-mix') return parseColorMix(body);
  if (fn === 'light-dark') {
    const args = splitTopLevel(body, ',');
    return args.length === 2 ? parseColor(args[1]) : null;
  }

  const args = splitFnArgs(body);
  if (!args) return null;
  const a = parseAlpha(args[3]);
  if (!Number.isFinite(a)) return null;

  if (fn === 'rgb' || fn === 'rgba') {
    const r = parseNumberOrPercent(args[0], 255, 0);
    const g = parseNumberOrPercent(args[1], 255, 0);
    const b = parseNumberOrPercent(args[2], 255, 0);
    if (!Number.isFinite(r) || !Number.isFinite(g) || !Number.isFinite(b)) return null;
    return [clamp(r, 0, 255), clamp(g, 0, 255), clamp(b, 0, 255), a];
  }
  if (fn === 'hsl' || fn === 'hsla') {
    const h = parseAngleDeg(args[0]);
    const sat = parseNumberOrPercent(args[1], 100, 0);
    const lig = parseNumberOrPercent(args[2], 100, 0);
    if (!Number.isFinite(h) || !Number.isFinite(sat) || !Number.isFinite(lig)) return null;
    const rgb = hslToRgb255(h, clamp(sat, 0, 100) / 100, clamp(lig, 0, 100) / 100);
    return [rgb[0], rgb[1], rgb[2], a];
  }
  if (fn === 'hwb') {
    const h = parseAngleDeg(args[0]);
    let w = parseNumberOrPercent(args[1], 100, 0) / 100;
    let bk = parseNumberOrPercent(args[2], 100, 0) / 100;
    if (!Number.isFinite(h) || !Number.isFinite(w) || !Number.isFinite(bk)) return null;
    w = clamp(w, 0, 1); bk = clamp(bk, 0, 1);
    if (w + bk >= 1) { const gray = (w / (w + bk)) * 255; return [gray, gray, gray, a]; }
    const rgb0 = hslToRgb255(h, 1, 0.5), f = 1 - w - bk;
    return [rgb0[0] * f + w * 255, rgb0[1] * f + w * 255, rgb0[2] * f + w * 255, a];
  }
  if (fn === 'oklab' || fn === 'oklch') {
    const L = clamp(parseNumberOrPercent(args[0], 1, 0), 0, 1);
    let ca, cb;
    if (fn === 'oklab') { ca = parseNumberOrPercent(args[1], 0.4, 0); cb = parseNumberOrPercent(args[2], 0.4, 0); }
    else {
      const C = Math.max(0, parseNumberOrPercent(args[1], 0.4, 0)), rad = (parseAngleDeg(args[2]) * Math.PI) / 180;
      ca = C * Math.cos(rad); cb = C * Math.sin(rad);
    }
    if (!Number.isFinite(L) || !Number.isFinite(ca) || !Number.isFinite(cb)) return null;
    const rgb = oklabToRgb255(L, ca, cb);
    return [rgb[0], rgb[1], rgb[2], a];
  }
  if (fn === 'lab' || fn === 'lch') {
    const L = clamp(parseNumberOrPercent(args[0], 100, 0), 0, 100);
    let ca, cb;
    if (fn === 'lab') { ca = parseNumberOrPercent(args[1], 125, 0); cb = parseNumberOrPercent(args[2], 125, 0); }
    else {
      const C = Math.max(0, parseNumberOrPercent(args[1], 150, 0)), rad = (parseAngleDeg(args[2]) * Math.PI) / 180;
      ca = C * Math.cos(rad); cb = C * Math.sin(rad);
    }
    if (!Number.isFinite(L) || !Number.isFinite(ca) || !Number.isFinite(cb)) return null;
    const rgb = labToRgb255(L, ca, cb);
    return [rgb[0], rgb[1], rgb[2], a];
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

const TRANS_MIX_RE = /^transparent(?:\s+([0-9]*\.?[0-9]+)%)?$/i;
const TRAIL_PCT_RE = /\s+([0-9]*\.?[0-9]+)%$/;
const LEAD_PCT_RE = /^([0-9]*\.?[0-9]+)%\s+/;

// Parse low-alpha `color-mix(..., transparent)` tints/borders/text for dark-mode polarity lifting
export function parseLowAlphaTransparentMix(parts, mode) {
  const p1 = parts[1].trim(), p2 = parts[2].trim();
  const m1t = TRANS_MIX_RE.exec(p1), m2t = TRANS_MIX_RE.exec(p2);
  if (!!m1t === !!m2t) return null;
  const colorIdx = m2t ? 1 : 2;
  const colorArg = colorIdx === 1 ? p1 : p2;
  const transArg = colorIdx === 1 ? p2 : p1;
  const transMatch = m2t || m1t;
  const tm = TRAIL_PCT_RE.exec(colorArg);
  const lm = tm ? null : LEAD_PCT_RE.exec(colorArg);
  const pct = tm ? parseFloat(tm[1]) : lm ? parseFloat(lm[1]) : (transMatch[1] !== undefined ? 100 - parseFloat(transMatch[1]) : 0);
  const isText = mode === 'text';
  const isBg = mode === true || mode === 'bg';
  if (isText) {
    if (!(pct >= 25 && pct <= 75)) return null;
  } else if (!(pct > 0) || pct > (isBg ? 24 : 45)) {
    return null;
  }
  const liftedPct = isText
    ? Math.min(85, Math.round(Math.pow(pct / 100, 0.55) * 1000) / 10)
    : ((isBg && pct <= 12) || (!isBg && pct <= 20)
      ? Math.min(isBg ? 18 : 28, Math.round(pct * (isBg ? 1.6 : 1.4) * 10) / 10)
      : pct);
  return {
    colorIdx,
    colorArg,
    transArg,
    lifted: liftedPct > pct,
    applyPct(colorOut) {
      if (!(liftedPct > pct)) return [colorOut, transArg];
      if (tm) return [colorOut.replace(TRAIL_PCT_RE, ` ${liftedPct}%`), transArg];
      if (lm) return [colorOut.replace(LEAD_PCT_RE, `${liftedPct}% `), transArg];
      return [colorOut, `transparent ${Math.max(0, Math.round((100 - liftedPct) * 10) / 10)}%`];
    },
  };
}
