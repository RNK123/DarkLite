// Keyframe CSSOM compiler & non-color Tailwind custom-property set extracted from sheet-engine.js.
import { getPropRole, rewriteDeclaration } from './sheet-decl.js';

// Known non-color Tailwind v3/v4 utility custom properties (numeric/length/angle/keyword, never colors).
export const NON_COLOR_TW_VARS = new Set([
  '--tw-bg-opacity', '--tw-text-opacity', '--tw-border-opacity', '--tw-divide-opacity',
  '--tw-placeholder-opacity', '--tw-ring-opacity', '--tw-ring-offset-width',
  '--tw-translate-x', '--tw-translate-y', '--tw-translate-z', '--tw-rotate',
  '--tw-skew-x', '--tw-skew-y', '--tw-scale-x', '--tw-scale-y', '--tw-scale-z',
  '--tw-space-x-reverse', '--tw-space-y-reverse', '--tw-divide-x-reverse', '--tw-divide-y-reverse',
  '--tw-pan-x', '--tw-pan-y', '--tw-pinch-zoom', '--tw-scroll-snap-strictness',
  '--tw-ordinal', '--tw-slashed-zero', '--tw-numeric-figure', '--tw-numeric-spacing', '--tw-numeric-fraction',
  '--tw-blur', '--tw-brightness', '--tw-contrast', '--tw-grayscale', '--tw-hue-rotate', '--tw-invert', '--tw-saturate', '--tw-sepia',
  '--tw-backdrop-blur', '--tw-backdrop-brightness', '--tw-backdrop-contrast', '--tw-backdrop-grayscale',
  '--tw-backdrop-hue-rotate', '--tw-backdrop-invert', '--tw-backdrop-opacity', '--tw-backdrop-saturate', '--tw-backdrop-sepia',
  '--tw-content', '--tw-border-spacing-x', '--tw-border-spacing-y',
  '--tw-enter-opacity', '--tw-enter-scale', '--tw-enter-rotate', '--tw-enter-translate-x', '--tw-enter-translate-y',
  '--tw-exit-opacity', '--tw-exit-scale', '--tw-exit-rotate', '--tw-exit-translate-x', '--tw-exit-translate-y',
]);

const KF_SHORTHAND_FALLBACKS = ['background', 'border', 'border-top', 'border-right', 'border-bottom', 'border-left', 'outline'];

export function compileCssomKeyframesRule(rule, transformer, onVarUse, opts, seen, stats) {
  const name = rule.name;
  const frames = rule.cssRules;
  if (!name || !frames || frames.length === 0) return '';

  let hasColorProp = false;
  outer: for (let f = 0, fn = frames.length; f < fn; f++) {
    const st = frames[f] && frames[f].style;
    if (!st) continue;
    for (let j = 0, sn = st.length; j < sn; j++) {
      const p = st[j];
      if (getPropRole(p) || p === 'text-emphasis') { hasColorProp = true; break outer; }
    }
  }
  if (!hasColorProp) return '';

  let anyChanged = false;
  const frameParts = [];
  for (let f = 0, fn = frames.length; f < fn; f++) {
    const kf = frames[f];
    const keyText = kf && kf.keyText;
    const st = kf && kf.style;
    if (!keyText || !st) continue;
    let fBody = '';
    let sawEmpty = false;
    for (let j = 0, sn = st.length; j < sn; j++) {
      const p = st[j];
      const val = st.getPropertyValue(p);
      if (!val) { sawEmpty = true; continue; }
      const imp = st.getPropertyPriority(p) === 'important';
      if (getPropRole(p) || p === 'text-emphasis') {
        const rew = rewriteDeclaration(p, val, imp, transformer, onVarUse, opts, 0, seen);
        if (rew) {
          anyChanged = true;
          fBody += rew;
          continue;
        }
      }
      fBody += `${p}:${val}${imp ? '!important' : ''};`;
    }
    if (sawEmpty) {
      for (let s = 0; s < KF_SHORTHAND_FALLBACKS.length; s++) {
        const sh = KF_SHORTHAND_FALLBACKS[s];
        const sval = st.getPropertyValue(sh);
        if (!sval) continue;
        const imp = st.getPropertyPriority(sh) === 'important';
        const rew = rewriteDeclaration(sh, sval, imp, transformer, onVarUse, opts, 0, seen);
        if (rew) {
          anyChanged = true;
          if (!rew.startsWith(sh + ':')) fBody += `${sh}:${sval}${imp ? '!important' : ''};`;
          fBody += rew;
        } else {
          fBody += `${sh}:${sval}${imp ? '!important' : ''};`;
        }
      }
    }
    frameParts.push(`${keyText}{${fBody}}`);
  }

  if (!anyChanged) return '';
  stats.totalRules++;
  stats.rewrittenRules++;
  return `@keyframes ${name}{${frameParts.join('')}}`;
}
