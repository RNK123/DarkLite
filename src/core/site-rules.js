// Compact curated site compatibility rules & canvas-app exclusion hints (< 2 KB).

import { hostMatchesPattern, normalizeHost, isScheduleActive, PRESETS, isCanvasApp, CANVAS_APP_HOSTS } from './config.js';
export { isCanvasApp };

export function getCustomCssForHost(config, host) {
  if (!config || !config.customCss) return '';
  const h = normalizeHost(host);
  let out = '';
  if (config.customCss['*']) out += config.customCss['*'] + '\n';
  for (const [pattern, css] of Object.entries(config.customCss)) {
    if (pattern === '*' || !css) continue;
    if (hostMatchesPattern(h, pattern)) out += css + '\n';
  }
  return out;
}

/**
 * Resolve effective activation status and theme settings for a given hostname.
 * Returns `{ active, reason, theme, override }`.
 */
export function resolveSiteState(config, host, opts = {}) {
  const h = normalizeHost(host);
  const prefersDark = !!opts.prefersDark;

  // Match most-specific site override (longest matching pattern wins)
  let override = null;
  let bestLen = -1;
  if (h && config.siteOverrides) {
    for (const [pat, ov] of Object.entries(config.siteOverrides)) {
      if (ov && hostMatchesPattern(h, pat) && pat.length > bestLen) {
        bestLen = pat.length;
        override = ov;
      }
    }
  }

  // Merge preset + global + per-site override into effective theme
  const presetId = (override && override.preset) || config.preset || 'default';
  const preset = PRESETS[presetId] || PRESETS.default;
  const theme = {
    mode: (override && override.mode) || config.mode || 'dynamic',
    preset: presetId,
    bgColor: (override && override.bgColor) || config.bgColor || preset.bgColor,
    textColor: (override && override.textColor) || config.textColor || preset.textColor,
    brightness: (override && override.brightness !== undefined) ? override.brightness : (config.brightness ?? preset.brightness),
    contrast: (override && override.contrast !== undefined) ? override.contrast : (config.contrast ?? preset.contrast),
    sepia: (override && override.sepia !== undefined) ? override.sepia : (config.sepia ?? preset.sepia),
    grayscale: (override && override.grayscale !== undefined) ? override.grayscale : (config.grayscale ?? preset.grayscale),
    imageDim: (override && override.imageDim !== undefined) ? override.imageDim : (config.imageDim ?? 100),
    smartIcons: (override && override.smartIcons !== undefined) ? override.smartIcons : !!config.smartIcons,
    autoDetectDark: (override && override.autoDetectDark !== undefined) ? override.autoDetectDark : !!config.autoDetectDark,
  };

  if (!config.enabled) {
    return { active: false, reason: 'global-off', theme, override };
  }

  // Check schedule (unless explicitly forced on by per-site override); allocate `new Date()` only for time mode!
  if (!(override && override.enabled === true) && config.schedule && config.schedule.mode !== 'manual') {
    const now = config.schedule.mode === 'time' ? (opts.now || new Date()) : null;
    if (!isScheduleActive(config.schedule, now, prefersDark)) {
      return { active: false, reason: 'schedule-off', theme, override };
    }
  }

  // Explicit per-site override enabled flag takes precedence over lists & canvas skip
  if (override && override.enabled === false) {
    return { active: false, reason: 'site-excluded', theme, override };
  }
  if (override && override.enabled === true) {
    return { active: true, reason: 'site-forced', theme, override };
  }

  // Exclude / Include list mode
  if (config.listMode === 'include') {
    const matched = h && config.includedSites.some(p => hostMatchesPattern(h, p));
    if (!matched) {
      return { active: false, reason: 'not-included', theme, override };
    }
    return { active: true, reason: 'site-included', theme, override };
  }

  if (h && config.excludedSites.some(p => hostMatchesPattern(h, p))) {
    return { active: false, reason: 'site-excluded', theme, override };
  }

  if (config.skipCanvasApps && h && isCanvasApp(h)) {
    return { active: false, reason: 'canvas-app', theme, override };
  }

  return { active: true, reason: 'active', theme, override };
}

const VALID_MATCH_HOST_RE = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;

/**
 * Convert a user-entered domain/URL pattern into valid WebExtension match patterns
 * (`*://host/*` and `*://*.host/*`). Returns `[]` for invalid/unsupported hosts
 * (IPv6 literals, non-ASCII, empty) so `scripting.registerContentScripts` never throws.
 */
export function hostToMatchPatterns(pattern) {
  const h = normalizeHost(pattern);
  if (!h || h.length > 253 || !VALID_MATCH_HOST_RE.test(h)) return [];
  // IPv4 addresses cannot use `*.1.2.3.4` wildcard subdomain patterns
  if (/^\d+(?:\.\d+){3}$/.test(h)) {
    return [`*://${h}/*`];
  }
  return [`*://${h}/*`, `*://*.${h}/*`];
}

/**
 * Compute dynamic MV3 `scripting.registerContentScripts` rules from DarkLite config.
 * Returns `{ register: boolean, matches: string[], excludeMatches: string[] }`.
 * - `enabled === false` -> `{ register: false }` (0 bytes parsed/executed on any new tab!)
 * - `listMode === 'include'` -> only registers `includedSites` + forced `siteOverrides`
 * - `listMode === 'exclude'` -> `<all_urls>` minus `excludedSites` (and `CANVAS_APP_HOSTS` when
 *   `skipCanvasApps` is enabled), safely omitting any host that has a forced `siteOverrides` entry
 *   so subdomain overrides (e.g. `sub.figma.com: { enabled: true }`) still inject cleanly.
 */
export function buildDynamicScriptRules(config) {
  if (!config || !config.enabled) {
    return { register: false, matches: [], excludeMatches: [] };
  }

  const forcedHosts = [];
  const disabledOverrideHosts = [];
  if (config.siteOverrides && typeof config.siteOverrides === 'object') {
    for (const [pat, ov] of Object.entries(config.siteOverrides)) {
      if (!ov || typeof ov !== 'object') continue;
      const h = normalizeHost(pat);
      if (!h) continue;
      if (ov.enabled === true) forcedHosts.push(h);
      else if (ov.enabled === false) disabledOverrideHosts.push(h);
    }
  }

  const hasForcedConflict = (exclHost) => {
    for (let i = 0; i < forcedHosts.length; i++) {
      const fh = forcedHosts[i];
      if (fh === exclHost || fh.endsWith('.' + exclHost) || exclHost.endsWith('.' + fh)) {
        return true;
      }
    }
    return false;
  };

  if (config.listMode === 'include') {
    const matchSet = new Set();
    const sources = [...(config.includedSites || []), ...forcedHosts];
    for (let i = 0; i < sources.length; i++) {
      for (const mp of hostToMatchPatterns(sources[i])) matchSet.add(mp);
    }
    if (matchSet.size === 0) {
      return { register: false, matches: [], excludeMatches: [] };
    }
    const excludeSet = new Set();
    for (let i = 0; i < disabledOverrideHosts.length; i++) {
      const dh = disabledOverrideHosts[i];
      if (!hasForcedConflict(dh)) {
        for (const mp of hostToMatchPatterns(dh)) excludeSet.add(mp);
      }
    }
    return {
      register: true,
      matches: [...matchSet],
      excludeMatches: [...excludeSet],
    };
  }

  // Exclude mode: match all URLs, exclude explicitly excluded sites, disabled overrides, and canvas apps
  const excludeSet = new Set();
  const rawExcludes = [
    ...(config.excludedSites || []),
    ...disabledOverrideHosts,
    ...(config.skipCanvasApps ? CANVAS_APP_HOSTS : []),
  ];
  for (let i = 0; i < rawExcludes.length; i++) {
    const eh = normalizeHost(rawExcludes[i]);
    if (!eh || hasForcedConflict(eh)) continue;
    for (const mp of hostToMatchPatterns(eh)) excludeSet.add(mp);
  }
  return {
    register: true,
    matches: ['<all_urls>'],
    excludeMatches: [...excludeSet],
  };
}
