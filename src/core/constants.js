// DarkLite core constants, role bitmasks, presets, and compact CSS named color table.

import {
  PRESETS,
  DEFAULT_CONFIG,
  mergeConfig,
  isScheduleActive,
  normalizeHost,
  hostMatchesPattern,
  computeThemeHash,
} from './config.js';

export {
  PRESETS,
  DEFAULT_CONFIG,
  mergeConfig,
  isScheduleActive,
  normalizeHost,
  hostMatchesPattern,
  computeThemeHash,
};

export const ROLE = Object.freeze({
  BG: 1,
  TEXT: 2,
  BORDER: 4,
  BG_IMG: 8,
  SHADOW: 16,
  RGB_BG: 32,
  RGB_TEXT: 64,
  RGB_BORDER: 128,
  HSL_BG: 256,
  HSL_TEXT: 512,
  HSL_BORDER: 1024,
  OKLCH_BG: 2048,
  OKLCH_TEXT: 4096,
  OKLCH_BORDER: 8192,
  RGB_SHADOW: 16384,
  HSL_SHADOW: 32768,
  OKLCH_SHADOW: 65536,
});

const ROLE_TO_PREFIX = Object.freeze({
  [ROLE.BG]: '--_dl-b-',
  [ROLE.TEXT]: '--_dl-t-',
  [ROLE.BORDER]: '--_dl-r-',
  [ROLE.BG_IMG]: '--_dl-i-',
  [ROLE.SHADOW]: '--_dl-s-',
  [ROLE.RGB_BG]: '--_dl-rb-',
  [ROLE.RGB_TEXT]: '--_dl-rt-',
  [ROLE.RGB_BORDER]: '--_dl-rr-',
  [ROLE.RGB_SHADOW]: '--_dl-rs-',
  [ROLE.HSL_BG]: '--_dl-hb-',
  [ROLE.HSL_TEXT]: '--_dl-ht-',
  [ROLE.HSL_BORDER]: '--_dl-hr-',
  [ROLE.HSL_SHADOW]: '--_dl-hs-',
  [ROLE.OKLCH_BG]: '--_dl-ob-',
  [ROLE.OKLCH_TEXT]: '--_dl-ot-',
  [ROLE.OKLCH_BORDER]: '--_dl-or-',
  [ROLE.OKLCH_SHADOW]: '--_dl-os-',
});

const SHADOW_VAR_RE = /^--_dl-(?:[btris]|[rho][btrs])-/;

export function shadowVarName(varName, role) {
  const prefix = ROLE_TO_PREFIX[role] || '--_dl-b-';
  // Collision-proof internal prefix (never collides with site variables like DeepL's `--dl-*`!)
  return prefix + (varName.charCodeAt(0) === 45 && varName.charCodeAt(1) === 45 ? varName.slice(2) : varName);
}

export function isShadowVar(varName) {
  return varName.startsWith('--_dl-') && SHADOW_VAR_RE.test(varName);
}

export const ALL_ROLE_BITS = [
  ROLE.BG, ROLE.TEXT, ROLE.BORDER, ROLE.BG_IMG, ROLE.SHADOW,
  ROLE.RGB_BG, ROLE.RGB_TEXT, ROLE.RGB_BORDER, ROLE.RGB_SHADOW,
  ROLE.HSL_BG, ROLE.HSL_TEXT, ROLE.HSL_BORDER, ROLE.HSL_SHADOW,
  ROLE.OKLCH_BG, ROLE.OKLCH_TEXT, ROLE.OKLCH_BORDER, ROLE.OKLCH_SHADOW,
];

// All 148 standard CSS Color Level 4 named colors + system light-mode fallback equivalents.
// Packed as "name:RRGGBB" for minimal bundle size and instant one-time Map creation.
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
  // Deprecated & standard CSS system colors (light-mode baseline)
  'window:ffffff windowtext:000000 buttonface:efefef buttontext:000000 buttonborder:767676 ' +
  'field:ffffff fieldtext:000000 infobackground:ffffe1 infotext:000000 ' +
  'threedface:efefef threedhighlight:ffffff threedshadow:a0a0a0 threeddarkshadow:696969 ' +
  'threedlightshadow:e3e3e3 appworkspace:ababab menu:f0f0f0 menutext:000000 ' +
  'activeborder:b4b4b4 inactiveborder:f4f7fc scrollbar:c8c8c8 ' +
  'linktext:0000ee visitedtext:551a8b activetext:ff0000 graytext:6d6d6d ' +
  'mark:ffff00 marktext:000000 highlight:0078d7 highlighttext:ffffff';

let _namedColors = null;
export function getNamedColors() {
  if (!_namedColors) {
    _namedColors = new Map();
    const entries = PACKED_COLORS.split(' ');
    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i];
      const sep = entry.indexOf(':');
      _namedColors.set(entry.slice(0, sep), parseInt(entry.slice(sep + 1), 16));
    }
  }
  return _namedColors;
}

// Note: 'canvas' & 'canvastext' auto-adapt when color-scheme: dark is set, so we leave them
// untouched if browser handles them, OR expose explicit mapping when parsing stand-alone.
export const KEYWORD_PASSTHROUGH = new Set([
  'inherit', 'initial', 'unset', 'revert', 'revert-layer',
  'currentcolor', 'transparent', 'none', 'auto', 'canvas', 'canvastext',
]);

// Property classification map for O(1) lookup during CSSOM and text scanning.
export const PROP_ROLE = new Map([
  ['background-color', ROLE.BG],
  ['background-image', ROLE.BG_IMG],
  ['background', ROLE.BG],
  ['color', ROLE.TEXT],
  ['-webkit-text-fill-color', ROLE.TEXT],
  ['-webkit-text-stroke-color', ROLE.BORDER],
  ['caret-color', ROLE.TEXT],
  ['text-decoration-color', ROLE.TEXT],
  ['text-emphasis-color', ROLE.TEXT],
  ['text-emphasis', ROLE.TEXT],
  ['accent-color', ROLE.BORDER],
  ['fill', ROLE.TEXT],
  ['stroke', ROLE.BORDER],
  ['stop-color', ROLE.BG],
  ['flood-color', ROLE.SHADOW],
  ['lighting-color', ROLE.BG],
  ['border-color', ROLE.BORDER],
  ['border-top-color', ROLE.BORDER],
  ['border-right-color', ROLE.BORDER],
  ['border-bottom-color', ROLE.BORDER],
  ['border-left-color', ROLE.BORDER],
  ['border-block-color', ROLE.BORDER],
  ['border-block-start-color', ROLE.BORDER],
  ['border-block-end-color', ROLE.BORDER],
  ['border-inline-color', ROLE.BORDER],
  ['border-inline-start-color', ROLE.BORDER],
  ['border-inline-end-color', ROLE.BORDER],
  ['border', ROLE.BORDER],
  ['border-top', ROLE.BORDER],
  ['border-right', ROLE.BORDER],
  ['border-bottom', ROLE.BORDER],
  ['border-left', ROLE.BORDER],
  ['border-block', ROLE.BORDER],
  ['border-block-start', ROLE.BORDER],
  ['border-block-end', ROLE.BORDER],
  ['border-inline', ROLE.BORDER],
  ['border-inline-start', ROLE.BORDER],
  ['border-inline-end', ROLE.BORDER],
  ['border-image-source', ROLE.BG_IMG],
  ['outline-color', ROLE.BORDER],
  ['outline', ROLE.BORDER],
  ['column-rule-color', ROLE.BORDER],
  ['column-rule', ROLE.BORDER],
  ['text-decoration', ROLE.TEXT],
  ['-webkit-text-stroke', ROLE.BORDER],
  ['box-shadow', ROLE.SHADOW],
  ['text-shadow', ROLE.SHADOW],
  ['scrollbar-color', ROLE.BORDER],
  ['-webkit-box-shadow', ROLE.SHADOW],
  ['-webkit-tap-highlight-color', ROLE.BG],
]);
