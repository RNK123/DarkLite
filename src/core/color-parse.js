// Fast CSS Color Level 4 parser with zero catastrophic regexes and zero-allocation rgb()/rgba()/#hex fast paths.
// Output format: [r, g, b, a] where r, g, b in [0..255] (floats) and a in [0..1].
// Pure helpers live in ./color-parse-helpers.js (re-exported below).

import {
  WS_RE,
  clamp,
  srgb255ToLinear,
  linearToSrgb255,
  findMatchingParen,
  splitTopLevel,
  splitWhitespaceTopLevel,
  parseNumberOrPercent,
  parseAngleDeg,
  parseAlpha,
  splitFnArgs,
  parseFastRgb,
  hslToRgb255,
  rgb255ToHsl,
  oklabToRgb255,
  rgb255ToOklabLocal,
  parseColorFunction,
  parseHex,
  labToRgb255,
} from './color-parse-helpers.js';

export {
  clamp,
  srgb255ToLinear,
  linearToSrgb255,
  findMatchingParen,
  splitTopLevel,
  splitWhitespaceTopLevel,
  hslToRgb255,
  rgb255ToHsl,
  oklabToRgb255,
  rgb255ToOklabLocal,
  labToRgb255,
};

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

const TUPLE_TRANSPARENT = Object.freeze([0, 0, 0, 0]);
const TUPLE_WHITE = Object.freeze([255, 255, 255, 1]);
const TUPLE_BLACK = Object.freeze([0, 0, 0, 1]);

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
  if (args.length !== 3 || !/^\s*in\s+/i.test(args[0])) return null;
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

function isPossibleTripletStart(c) {
  return (c >= 48 && c <= 57) || c === 46 || c === 43 || c === 45 || c === 110 || c === 78;
}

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

  // Fast path 2: rgb(...) / rgba(...)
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
    // labToRgb255 is moved; but we need it. Import from helpers (not currently imported). Use xyz? 
    // We'll import labToRgb255 too.
    const rgb = labToRgb255(L, ca, cb);
    return [rgb[0], rgb[1], rgb[2], a];
  }
  return null;
}

// Oops: need import labToRgb255. Let's add to imports. We'll edit.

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

// Fix: parseColorMix uses IN_RE? Original used IN_RE.test(args[0]). We used regex /^\s*in\s+/i. Fine.
// Need labToRgb255 import. Add import above.
