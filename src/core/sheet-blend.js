// Neutralizes dark-destructive `mix-blend-mode` (`multiply`, `darken`, `color-burn`, `plus-darker`)
// on `<img>`/`<picture>` elements so white-background product photos don't vanish against dark surfaces,
// while leaving tinted `<div>`/pseudo overlays over photos untouched.

const DARK_DESTRUCTIVE_BLEND_RE = /^(?:multiply|darken|color-burn|plus-darker)$/i;
const MEDIA_END_SEL_RE = /(?:^|[\s>+~,(])(?:img|picture)(?![a-z0-9_-])(?:::?[a-z0-9_-]+(?:\([^)]*\))?|\.[a-z0-9_-]+|#[a-z0-9_-]+|\[[^\]]*\])*$/i;
const PSEUDO_EL_SEL_RE = /::[a-z-]|:(?:before|after|first-line|first-letter)\b/i;

export function isDarkDestructiveBlend(val) {
  return !!val && DARK_DESTRUCTIVE_BLEND_RE.test(val.trim());
}

export function isDirectMediaSelector(sel) {
  if (!sel) return false;
  if (sel.indexOf('img') === -1 && sel.indexOf('picture') === -1 &&
      sel.indexOf('IMG') === -1 && sel.indexOf('PICTURE') === -1) {
    return false;
  }
  if (sel.indexOf(',') === -1) {
    const t = sel.trim();
    return !PSEUDO_EL_SEL_RE.test(t) && MEDIA_END_SEL_RE.test(t);
  }
  const parts = sel.split(',');
  let any = false;
  for (let i = 0; i < parts.length; i++) {
    const t = parts[i].trim();
    if (!t) continue;
    any = true;
    if (PSEUDO_EL_SEL_RE.test(t) || !MEDIA_END_SEL_RE.test(t)) return false;
  }
  return any;
}

/**
 * Returns a declaration/nested-rule string to append to `body` when the rule directly targets
 * `img`/`picture` (or is nested inside a parent rule), or pushes a scoped sibling rule
 * `:is(<rawSel>):is(img,picture){mix-blend-mode:normal[!important];}` onto `extraRules`.
 */
export function appendMediaBlendReset(val, imp, fullSel, rawSel, isNested, extraRules, prop = 'mix-blend-mode') {
  if (!isDarkDestructiveBlend(val)) return '';
  if (prop === 'background-blend-mode') return `background-blend-mode:normal${imp ? '!important' : ''};`;
  const decl = `mix-blend-mode:normal${imp ? '!important' : ''};`;
  if (isDirectMediaSelector(fullSel)) return decl;
  const sel = (rawSel || fullSel || '').trim();
  if (!sel) return '';
  if (sel.indexOf(',') === -1 && PSEUDO_EL_SEL_RE.test(sel)) return '';
  if (isNested) return `&:is(img,picture){${decl}}`;
  if (extraRules) extraRules.push(`:is(${sel}):is(img,picture){${decl}}`);
  return '';
}
