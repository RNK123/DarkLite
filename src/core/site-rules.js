// Compact curated site compatibility rules & canvas-app exclusion hints (< 2 KB).

import { hostMatchesPattern, normalizeHost, isScheduleActive, PRESETS } from './config.js';

// Creative / canvas / CAD apps where darkening distorts user artwork unless explicitly forced on.
const CANVAS_APP_HOSTS = [
  'figma.com',
  'excalidraw.com',
  'miro.com',
  'canva.com',
  'photopea.com',
  'tldraw.com',
  'app.diagrams.net',
  'draw.io',
  'framer.com',
  'sketch.com',
  'spline.design',
  'vectr.com',
  'pixlr.com',
];

const SITE_FIXES = [
  {
    hosts: ['wikipedia.org', 'wikimedia.org', 'wiktionary.org', 'wikisource.org', 'wikibooks.org', 'wikiquote.org', 'wikiversity.org'],
    css:
      '.mwe-math-fallback-image-inline,.mwe-math-fallback-image-display,img.tex,.mw-equation img,.skin-invert-image img,img.skin-invert-image,.skin-invert{filter:invert(0.91) hue-rotate(180deg)!important}' +
      '.mw-mmv-image img,.mw-mmv-wrapper img{filter:none!important}' +
      '.infobox .skin-invert-image img{background:transparent!important}',
  },
  {
    hosts: ['arxiv.org', 'stackexchange.com', 'stackoverflow.com', 'mathoverflow.net', 'serverfault.com', 'superuser.com'],
    css: 'mjx-container svg,.MathJax_SVG svg{color:inherit}img.ltx_graphics[src*="math"]{filter:invert(0.91) hue-rotate(180deg)}',
  },
  {
    hosts: ['news.ycombinator.com'],
    css: 'table#hnmain>tbody>tr:first-child td[bgcolor]{background-color:#a84400!important}table#hnmain>tbody>tr:first-child a{color:#f5ede6!important}',
  },
  {
    hosts: ['google.com', 'google.fr', 'google.de', 'google.co.uk', 'google.ca', 'google.es', 'google.it', 'google.co.jp'],
    css: 'canvas[aria-label*="Map"],.widget-scene-canvas{filter:none!important}',
  },
  {
    hosts: ['docs.google.com'],
    css: '.kix-canvas-tile-content{filter:invert(0.89) hue-rotate(180deg) contrast(0.95)}',
  },
  {
    hosts: ['mail.google.com'],
    css: 'form[role="search"]{border:1px solid rgba(255,255,255,0.12)!important}',
  },
  {
    hosts: ['notion.so', 'notion.site'],
    css: '.notion-page-content img[src*="math"]{filter:invert(0.91) hue-rotate(180deg)}',
  },
  {
    hosts: ['deepl.com'],
    // DeepL navy (#0F2B46) logo served as cross-origin SVG/PNG <img> (tainted canvas cannot be pixel-probed)
    css: 'img[src*="deepl" i][src*="logo" i]:not([data-dl-inv="1"]),img[alt*="DeepL" i][src$=".svg" i]:not([data-dl-inv="1"]),header a img[src*="logo" i][src$=".svg" i]:not([data-dl-inv="1"]){filter:invert(0.88) hue-rotate(180deg) brightness(1.08)!important}',
  },
  {
    hosts: ['ai-2027.com'],
    // ai-2027.com omits a background class on its Floating UI dashboard tooltip (`border-[1.5px] border-black max-w-[300px]`),
    // causing underlying article prose to bleed through when it flips left over the text column.
    css: 'div.rounded-lg.font-mono.border-\\[1\\.5px\\].border-black.max-w-\\[300px\\]{background-color:var(--_dl-b-vivid-background,#1c1f22)!important;z-index:50}',
  },
];

const CANVAS_APP_SET = new Set(CANVAS_APP_HOSTS);
const SITE_FIX_MAP = new Map();
for (let i = 0; i < SITE_FIXES.length; i++) {
  const entry = SITE_FIXES[i];
  for (let j = 0; j < entry.hosts.length; j++) {
    SITE_FIX_MAP.set(entry.hosts[j], entry.css);
  }
}

export function isCanvasApp(host) {
  let h = normalizeHost(host);
  if (!h) return false;
  while (h) {
    if (CANVAS_APP_SET.has(h)) return true;
    const dot = h.indexOf('.');
    if (dot === -1) break;
    h = h.slice(dot + 1);
  }
  return false;
}

export function getSiteFixCss(host) {
  let h = normalizeHost(host);
  if (!h) return '';
  let out = '';
  // Walk from most-specific host up to root domain in O(labels) with zero regexes!
  const matched = [];
  while (h) {
    const css = SITE_FIX_MAP.get(h);
    if (css) matched.push(css);
    const dot = h.indexOf('.');
    if (dot === -1) break;
    h = h.slice(dot + 1);
  }
  // Preserve outer-to-inner rule order matching SITE_FIXES (e.g. google.com before docs.google.com)
  for (let i = matched.length - 1; i >= 0; i--) {
    out += matched[i] + '\n';
  }
  return out;
}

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
