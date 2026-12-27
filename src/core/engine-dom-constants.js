// Shared DOM observer constants and element-classification helpers for engine-dom.js.
export const NON_SHADOW_TAGS = new Set([
  'A', 'BUTTON', 'IMG', 'INPUT', 'LABEL', 'LI', 'UL', 'OL', 'TABLE', 'THEAD', 'TBODY', 'TFOOT',
  'TR', 'TD', 'TH', 'SELECT', 'OPTION', 'OPTGROUP', 'TEXTAREA', 'BR', 'HR', 'STRONG', 'EM', 'B',
  'I', 'SMALL', 'CODE', 'PRE', 'FIGURE', 'FIGCAPTION', 'FORM', 'FIELDSET', 'LEGEND', 'DL', 'DT',
  'DD', 'SVG', 'PATH', 'G', 'RECT', 'CIRCLE', 'LINE', 'POLYGON', 'POLYLINE', 'ELLIPSE', 'TEXT',
  'TSPAN', 'USE', 'DEFS', 'VIDEO', 'AUDIO', 'CANVAS', 'PICTURE', 'SOURCE', 'IFRAME', 'STYLE',
  'SCRIPT', 'LINK', 'META', 'TITLE', 'HEAD', 'TIME', 'ABBR', 'SUP', 'SUB', 'MARK', 'KBD', 'SAMP',
]);
export const INTERACTIVE_CONTROL_TAGS = new Set(['BUTTON', 'A', 'LABEL', 'SUMMARY']);
export const INTERACTIVE_CHROME_TAGS = new Set(['BUTTON', 'A', 'LABEL', 'SUMMARY', 'HEADER', 'NAV']);
export const INTERACTIVE_ROLES = new Set([
  'button', 'tab', 'radio', 'option', 'menuitem', 'switch',
  'checkbox', 'menuitemcheckbox', 'menuitemradio',
]);
export const FORM_CHECK_ROLES = new Set(['checkbox', 'radio', 'switch', 'menuitemcheckbox', 'menuitemradio']);
export const ROOT_THEME_ATTR_LIST = [
  'style', 'class', 'dark', 'theme', 'data-theme', 'data-color-mode', 'data-bs-theme', 'data-mode',
  'data-color-scheme', 'data-scheme', 'data-appearance', 'data-ui-theme',
  'data-mantine-color-scheme', 'data-mui-color-scheme', 'data-joy-color-scheme',
  'data-chakra-theme', 'data-ag-theme-mode',
];
export const VISIBILITY_WATCH_ATTRS = new Set(['open', 'hidden', 'aria-hidden', 'aria-expanded']);
export const THEME_WATCH_ATTRS = new Set(ROOT_THEME_ATTR_LIST.slice(1));
export const SELECTION_WATCH_ATTRS = new Set([
  'aria-selected', 'aria-current', 'aria-pressed', 'aria-checked',
  'data-state', 'data-active', 'data-selected',
]);
export const DARK_PILL_CLASS_RE = /\bbg-(?:black|zinc-9|neutral-9|gray-9|slate-9)\b/;
export const NON_ACTIVE_DATA_STATES = new Set(['closed', 'inactive', 'off', 'unchecked']);
export const SUBTREE_OBSERVE_ATTRS = [
  'style', 'bgcolor', 'color', 'fill', 'stroke',
  'href', 'src', 'srcdoc', 'disabled', 'rel', 'media', 'class',
  'data-dl-inv', 'data-dl-dim', ...VISIBILITY_WATCH_ATTRS, ...SELECTION_WATCH_ATTRS,
];
export const THEME_CLASS_HINT_RE = /(?:dark|light|night|day|theme|mode|scheme|dim|oled|amoled|contrast|skin-|cds--g|invert)/i;
export const THEME_STYLE_HINT_RE = /(?:background|color-scheme)/i;

export function isFormCheckEl(el) {
  const role = el.getAttribute('role');
  if (role && FORM_CHECK_ROLES.has(role)) return true;
  return el.hasAttribute ? el.hasAttribute('aria-checked') : el.getAttribute('aria-checked') !== null;
}
export function isInteractiveEl(el, includeChrome) {
  if ((includeChrome ? INTERACTIVE_CHROME_TAGS : INTERACTIVE_CONTROL_TAGS).has(el.tagName)) return true;
  const role = el.getAttribute('role');
  if (role && INTERACTIVE_ROLES.has(role)) return true;
  return el.getAttribute('data-dl-inv-ctrl') === '1';
}
export function classChangedThemeToken(oldVal, newVal) {
  if (oldVal === newVal) return false;
  const o = oldVal || '', n = newVal || '';
  if (!THEME_CLASS_HINT_RE.test(o) && !THEME_CLASS_HINT_RE.test(n)) return false;
  const a = o.split(/\s+/).filter(Boolean), b = n.split(/\s+/).filter(Boolean);
  const sa = new Set(a), sb = new Set(b);
  for (let i = 0; i < a.length; i++) if (!sb.has(a[i]) && THEME_CLASS_HINT_RE.test(a[i])) return true;
  for (let i = 0; i < b.length; i++) if (!sa.has(b[i]) && THEME_CLASS_HINT_RE.test(b[i])) return true;
  return false;
}
