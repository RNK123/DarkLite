// DarkLite core constants, role bitmasks, presets, and compact CSS named color table.

import {
  PRESETS,
  DEFAULT_CONFIG,
  mergeConfig,
  isScheduleActive,
  hostMatchesPattern,
  computeThemeHash,
} from './config.js';

export {
  PRESETS,
  DEFAULT_CONFIG,
  mergeConfig,
  isScheduleActive,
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

export const ALL_ROLE_BITS = Object.values(ROLE);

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
