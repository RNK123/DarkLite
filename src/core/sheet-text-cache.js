// Bounded LRU parsed flat-plan IR cache for fast live theme-slider re-theming.
// Stores ONLY the selector/body/varDef IR (never transformer-specific colors), so
// re-compiling the same raw stylesheet with a NEW ThemeTransformer skips CSS lexing,
// comment stripping, flat-block parsing, and non-color declaration scanning completely.

const MAX_CACHED_SHEETS = 12;
const MIN_CACHE_BYTES = 4096;
const MAX_TOTAL_BYTES = 6 * 1024 * 1024;

const _planCache = new Map();
let _totalBytes = 0;

function makeOptKey(opts, baseHref) {
  const flags =
    (opts && opts.isSubframe ? 1 : 0) |
    (opts && opts.smartIcons ? 2 : 0) |
    (opts && opts.forcedColors ? 4 : 0) |
    (opts && opts.scopeAttr ? 8 : 0);
  const scope = (opts && opts.scopeAttr) || '';
  return `${flags}\x00${scope}\x00${baseHref || ''}`;
}

export function getCachedFlatPlan(cssText, opts, baseHref) {
  if (!cssText || cssText.length < MIN_CACHE_BYTES) return null;
  const entry = _planCache.get(cssText);
  if (!entry) return null;
  if (entry.optKey !== makeOptKey(opts, baseHref)) return null;
  // Refresh LRU recency.
  _planCache.delete(cssText);
  _planCache.set(cssText, entry);
  return entry.plan;
}

export function setCachedFlatPlan(cssText, opts, baseHref, plan) {
  if (!cssText || !plan || cssText.length < MIN_CACHE_BYTES || cssText.length > MAX_TOTAL_BYTES) return;
  const prev = _planCache.get(cssText);
  if (prev) {
    _planCache.delete(cssText);
    _totalBytes -= prev.bytes;
  }
  const bytes = cssText.length;
  while (_planCache.size >= MAX_CACHED_SHEETS || (_totalBytes + bytes > MAX_TOTAL_BYTES && _planCache.size > 0)) {
    const oldestKey = _planCache.keys().next().value;
    const oldest = _planCache.get(oldestKey);
    _planCache.delete(oldestKey);
    _totalBytes -= oldest.bytes;
  }
  _planCache.set(cssText, { optKey: makeOptKey(opts, baseHref), bytes, plan });
  _totalBytes += bytes;
}

export function clearFlatPlanCache() {
  _planCache.clear();
  _totalBytes = 0;
}
