// Fast, zero-flicker native dark mode detection (< 0.15 ms).
// Detects sites that already render a dark surface natively (YouTube, GitHub auto/dark,
// Discord, Twitch, Spotify, X/Twitter, ChatGPT, Claude, Reddit, Steam, Netflix, Google dark,
// Wikipedia Vector 2022 night/os, Bootstrap, Tailwind, MUI, Mantine, Chakra, Vuetify, etc.)
// so DarkLite stays completely out of the way without ever activating then deactivating.

import { parseColor, findMatchingParen, splitTopLevel, relativeLuminance, compositeOver } from './color-parse.js';

const DARK_CLASS_RE = /(?:^|\s)(?:dark|dark-mode|dark_mode|dark-theme|dark_theme|darkmode|theme-dark|theme_dark|theme-darker|theme-ash|theme-midnight|theme-onyx|theme-night|theme--dark|body--dark|mode-dark|night-mode|is-dark|is-theme-dark|ui-dark|dark-ui|t-dark|t-theme-dark|scheme-dark|color-scheme-dark|tw-root--theme-dark|skin-theme-clientpref-night|sl-theme-dark|v-theme--dark|q-dark|bp[345]-dark|pf-v\d+-theme-dark|vscode-dark|vscode-high-contrast|markdown-dark|cds--g90|cds--g100|github-dark|chakra-ui-dark|mantine-dark|ag-theme-[a-z0-9-]+-dark)(?:\s|$)/i;
const DARK_THEME_VAL_RE = /^(?:dark|night|dim|dimmed|oled|black|midnight|abyss|dracula|nord|coffee|luxury|synthwave|halloween|forest|business|sunset|obsidian|charcoal|monokai|gruvbox-dark|solarized-dark|amoled)$|(?:^|[-_])(?:dark|night|dimmed|midnight|amoled|oled)(?:$|[-_])/i;
const LIGHT_THEME_VAL_RE = /^(?:light|day|white|default-light)$|(?:^|[-_])light(?:$|[-_])/i;

const THEME_ATTRS = [
  'data-theme',
  'data-bs-theme',
  'data-mode',
  'data-color-scheme',
  'data-scheme',
  'data-appearance',
  'data-ui-theme',
  'data-mantine-color-scheme',
  'data-mui-color-scheme',
  'data-joy-color-scheme',
  'data-chakra-theme',
  'data-ag-theme-mode',
  'theme',
];

const SPA_SHELL_SEL = '#app, #root, #__next, #__nuxt, #app-mount, #react-root, ytd-app, shreddit-app';
const DARK_INLINE_BG_RE = /background(?:-color)?\s*:\s*([^;!]+)/i;
const DARK_INLINE_SCHEME_RE = /color-scheme\s*:\s*([^;!]+)/i;

function sampleSingleGradient(gradStr) {
  const idx = gradStr.search(/(?:linear|radial|conic)-gradient\(/i);
  if (idx === -1) return null;
  const open = gradStr.indexOf('(', idx);
  const close = findMatchingParen(gradStr, open);
  if (close === -1) return null;
  const parts = splitTopLevel(gradStr.slice(open + 1, close), ',');
  let rSum = 0, gSum = 0, bSum = 0, aSum = 0, cnt = 0;
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i].trim();
    // Extract leading color token (strip trailing stop position like ` 100%` or ` 20px`)
    let tok = p;
    if (p.includes('(')) {
      const po = p.indexOf('(');
      const pc = findMatchingParen(p, po);
      if (pc !== -1) tok = p.slice(0, pc + 1);
    } else {
      tok = p.split(/\s+/)[0];
    }
    const c = parseColor(tok);
    if (c && c[3] > 0.2) {
      rSum += c[0] * c[3];
      gSum += c[1] * c[3];
      bSum += c[2] * c[3];
      aSum += c[3];
      cnt++;
    }
  }
  if (cnt < 2 || aSum / cnt < 0.75) return null;
  return [rSum / aSum, gSum / aSum, bSum / aSum, Math.min(1, aSum / cnt)];
}

/**
 * Estimate average opaque color of CSS linear/radial/conic gradient background-image layer(s)
 * (used when dark sites paint their canvas with a gradient or stacked gradients instead of solid background-color).
 */
function sampleGradientBg(bgImg) {
  if (!bgImg || bgImg === 'none') return null;
  if (!/(?:linear|radial|conic)-gradient\(/i.test(bgImg)) return null;
  const layers = splitTopLevel(bgImg, ',');
  for (let i = 0; i < layers.length; i++) {
    const sampled = sampleSingleGradient(layers[i]);
    if (sampled) return sampled;
  }
  return null;
}

function getCS(el, win, csCache) {
  if (csCache && csCache.has(el)) return csCache.get(el);
  const cs = win.getComputedStyle(el);
  if (csCache) csCache.set(el, cs);
  return cs;
}

/**
 * Walk down up to 5 single-child wrapper levels inside a primary SPA mount (`#root`, `#__next`, etc.)
 * to find the actual painted surface when outer wrappers are transparent.
 */
function findPrimaryShellSurface(shell, win, baseBg, csCache = null) {
  let cur = shell;
  for (let depth = 0; depth < 6 && cur && cur.nodeType === 1; depth++) {
    const cs = getCS(cur, win, csCache);
    let layer = cs.backgroundColor ? parseColor(cs.backgroundColor) : null;
    if (!layer || layer[3] < 0.5) {
      const grad = sampleGradientBg(cs.backgroundImage);
      if (grad && (!layer || grad[3] > layer[3])) layer = grad;
    }
    if (layer && layer[3] > 0.35) {
      return { el: cur, bg: compositeOver(layer, baseBg) };
    }
    if (cur.childElementCount === 1) {
      cur = cur.firstElementChild;
    } else if (cur.childElementCount > 1) {
      let best = null;
      let bestArea = 0;
      let kid = cur.firstElementChild;
      let checked = 0;
      while (kid && checked < 24) {
        checked++;
        if (typeof kid.getBoundingClientRect === 'function') {
          try {
            const r = kid.getBoundingClientRect();
            const area = r.width > 0 && r.height > 0 ? r.width * r.height : 0;
            if (area > bestArea) {
              bestArea = area;
              best = kid;
            }
          } catch {}
        }
        kid = kid.nextElementSibling;
      }
      if (!best) break;
      cur = best;
    } else {
      break;
    }
  }
  return { el: shell, bg: getEffectiveBg(shell, win, baseBg, csCache) };
}

/**
 * Walk bottom-up up to 64 ancestors (handles deep React/Next/YouTube/Reddit/Discord trees!)
 * stopping immediately when an opaque background is reached.
 */
function getEffectiveBg(el, win, baseCanvas, csCache = null) {
  if (!el || el.nodeType !== 1) return baseCanvas;
  const layers = [];
  let cur = el;
  let reachedOpaque = false;
  for (let depth = 0; cur && cur.nodeType === 1 && depth < 64; depth++) {
    const cs = getCS(cur, win, csCache);
    const bgStr = cs.backgroundColor;
    let layer = bgStr ? parseColor(bgStr) : null;
    if (!layer || layer[3] < 0.5) {
      const grad = sampleGradientBg(cs.backgroundImage);
      if (grad && (!layer || grad[3] > layer[3])) layer = grad;
    }
    if (layer && layer[3] > 0.01) {
      layers.push(layer);
      if (layer[3] >= 0.995) {
        reachedOpaque = true;
        break;
      }
    }
    cur = cur.parentElement;
  }
  let acc = reachedOpaque ? [0, 0, 0, 1] : baseCanvas;
  for (let i = layers.length - 1; i >= 0; i--) {
    acc = compositeOver(layers[i], acc);
  }
  return acc;
}

function getMetaColorScheme(doc) {
  const scope = doc.head || doc;
  const metas = scope.querySelectorAll('meta[name="color-scheme" i]');
  if (!metas.length) return '';
  return (metas[metas.length - 1].getAttribute('content') || '').trim().toLowerCase();
}

function schemeIsDark(scheme, prefersDark) {
  if (!scheme) return false;
  const s = scheme.trim().toLowerCase();
  if (s === 'dark' || s === 'only dark') return true;
  if (s === 'light' || s === 'only light' || s === 'normal') return false;
  if (/\bdark\b/.test(s)) {
    return prefersDark || s.startsWith('dark ');
  }
  return false;
}

function hasExplicitDarkAttrOnEl(el, prefersDark) {
  if (!el || el.nodeType !== 1) return false;
  if (typeof el.hasAttributes === 'function' && !el.hasAttributes()) return false;
  if (el.hasAttribute('dark')) {
    const dv = (el.getAttribute('dark') || '').trim().toLowerCase();
    if (dv !== 'false' && dv !== '0' && dv !== 'no') return true; // YouTube <html dark>
  }
  // GitHub / Primer: data-color-mode="dark" OR data-color-mode="auto" + prefersDark + dark token
  const cm = (el.getAttribute('data-color-mode') || '').trim().toLowerCase();
  if (cm === 'dark') return true;
  if (cm === 'auto' && prefersDark) {
    const ddt = (el.getAttribute('data-dark-theme') || '').trim().toLowerCase();
    if (ddt && !LIGHT_THEME_VAL_RE.test(ddt) && DARK_THEME_VAL_RE.test(ddt)) return true;
  }
  for (let i = 0; i < THEME_ATTRS.length; i++) {
    const val = (el.getAttribute(THEME_ATTRS[i]) || '').trim().toLowerCase();
    if (!val || LIGHT_THEME_VAL_RE.test(val)) continue;
    if (DARK_THEME_VAL_RE.test(val)) return true;
    if (val === 'auto' || val === 'system') {
      if (prefersDark && (THEME_ATTRS[i] === 'data-color-scheme' || THEME_ATTRS[i] === 'data-mantine-color-scheme' || THEME_ATTRS[i] === 'data-mui-color-scheme')) {
        return true;
      }
    }
  }
  const cls = el.className && typeof el.className === 'string' ? el.className : '';
  if (cls) {
    if (DARK_CLASS_RE.test(cls)) return true;
    // Wikipedia Vector 2022 OS-auto dark mode
    if (prefersDark && /(?:^|\s)skin-theme-clientpref-os(?:\s|$)/i.test(cls)) return true;
  }
  return false;
}

function hasExplicitLightAttrOnEl(el) {
  if (!el || el.nodeType !== 1) return false;
  if (typeof el.hasAttributes === 'function' && !el.hasAttributes()) return false;
  const cm = (el.getAttribute('data-color-mode') || '').trim().toLowerCase();
  if (cm === 'light') return true;
  for (let i = 0; i < THEME_ATTRS.length; i++) {
    const val = (el.getAttribute(THEME_ATTRS[i]) || '').trim().toLowerCase();
    if (val && LIGHT_THEME_VAL_RE.test(val) && !DARK_THEME_VAL_RE.test(val)) return true;
  }
  return false;
}

function hasExplicitDarkAttr(root, body, prefersDark = false) {
  if (hasExplicitDarkAttrOnEl(root, prefersDark)) return true;
  if (body && hasExplicitDarkAttrOnEl(body, prefersDark)) return true;
  return false;
}

function hasExplicitLightSignal(root, body, metaScheme, rootCs, bodyCs, explicitAttr) {
  if (explicitAttr) return false;
  if (metaScheme === 'light' || metaScheme === 'only light') return true;
  if (rootCs) {
    const rs = (rootCs.colorScheme || '').trim().toLowerCase();
    if (rs === 'light' || rs === 'only light') return true;
  }
  if (bodyCs) {
    const bs = (bodyCs.colorScheme || '').trim().toLowerCase();
    if (bs === 'light' || bs === 'only light') return true;
  }
  if (hasExplicitLightAttrOnEl(root)) return true;
  if (body && hasExplicitLightAttrOnEl(body)) return true;
  return false;
}

/**
 * Ultra-fast zero-layout check safe to call at `document_start` (even before `<body>` or CSS exists!).
 * Catches YouTube, GitHub, Discord, Twitch, Reddit, Wikipedia dark, Next-themes, ChatGPT, X/Twitter,
 * `<meta name="color-scheme" content="dark">`, and inline dark canvas styles before the first paint!
 */
export function hasEarlyDarkHint(doc, win) {
  const root = doc.documentElement;
  if (!root) return { isDark: false, reason: '' };
  const prefersDark = !!(win.matchMedia && win.matchMedia('(prefers-color-scheme: dark)').matches);

  if (hasExplicitDarkAttr(root, doc.body, prefersDark)) {
    return { isDark: true, reason: 'early-dark-attr' };
  }

  const metaScheme = getMetaColorScheme(doc);
  if (schemeIsDark(metaScheme, prefersDark)) {
    return { isDark: true, reason: 'early-meta-scheme' };
  }

  // Fast inline style check on <html> and <body> (avoids forced style recalc when possible)
  for (const el of [root, doc.body]) {
    if (!el) continue;
    const stAttr = el.getAttribute('style');
    if (!stAttr) continue;
    const sm = stAttr.match(DARK_INLINE_SCHEME_RE);
    if (sm && schemeIsDark(sm[1], prefersDark)) {
      return { isDark: true, reason: 'early-inline-scheme' };
    }
    const bm = stAttr.match(DARK_INLINE_BG_RE);
    if (bm) {
      const c = parseColor(bm[1].trim());
      if (c && c[3] > 0.7 && relativeLuminance(c[0], c[1], c[2]) < 0.14) {
        return { isDark: true, reason: 'early-inline-bg' };
      }
    }
  }

  // If stylesheets are already parsed in <head>, check computed color-scheme & explicit dark bg on :root
  if (doc.styleSheets && doc.styleSheets.length > 0) {
    try {
      const rcs = win.getComputedStyle(root);
      if (schemeIsDark(rcs.colorScheme, prefersDark)) {
        return { isDark: true, reason: 'early-css-scheme' };
      }
      const rbg = parseColor(rcs.backgroundColor);
      if (rbg && rbg[3] > 0.7 && relativeLuminance(rbg[0], rbg[1], rbg[2]) < 0.14) {
        return { isDark: true, reason: 'early-root-bg' };
      }
    } catch {}
  }

  return { isDark: false, reason: '' };
}

/**
 * Sample visible text luminance on dark surfaces (never fooled by hidden elements,
 * `<noscript>` tags, black text inside a yellow pill button, or unstyled empty SPA `<body>`).
 */
const SAMPLE_TEXT_TAGS = new Set(['H1', 'H2', 'H3', 'P', 'A', 'SPAN', 'LI']);

function sampleVisibleTextLum(doc, win, candidates, viewportCanvas, csCache = null) {
  const found = [];
  const bgCache = new Map();
  const sampleEl = (el, useBgCache) => {
    if (!el || !el.textContent || !el.textContent.trim()) return;
    const cs = getCS(el, win, csCache);
    if (cs.display === 'none' || cs.visibility === 'hidden' || parseFloat(cs.opacity) < 0.1) return;
    const tc = parseColor(cs.color);
    if (!tc || tc[3] < 0.35) return;
    const ownBg = cs.backgroundColor ? parseColor(cs.backgroundColor) : null;
    const hasOwnBg = (ownBg && ownBg[3] > 0.01) ? true : !!sampleGradientBg(cs.backgroundImage);
    const bg = (useBgCache && !hasOwnBg && bgCache.get(el.parentElement)) || getEffectiveBg(el, win, viewportCanvas, csCache);
    if (useBgCache && !hasOwnBg && el.parentElement && !bgCache.has(el.parentElement)) {
      bgCache.set(el.parentElement, bg);
    }
    if (relativeLuminance(bg[0], bg[1], bg[2]) > 0.35) return;
    found.push(relativeLuminance(tc[0], tc[1], tc[2]));
  };
  const rootWalk = doc.body || doc.documentElement;
  if (rootWalk && typeof doc.createTreeWalker === 'function') {
    const walker = doc.createTreeWalker(rootWalk, NodeFilter.SHOW_ELEMENT);
    let visited = 0, el;
    while ((el = walker.nextNode()) && found.length < 6 && visited < 120) {
      if (!SAMPLE_TEXT_TAGS.has(el.tagName)) continue;
      visited++;
      sampleEl(el, true);
    }
  } else {
    const queryEls = doc.querySelectorAll('main h1, main h2, main p, article p, h1, h2, h3, p, a, span, li');
    const maxScan = Math.min(queryEls.length, 48);
    for (let i = 0; i < maxScan && found.length < 6; i++) sampleEl(queryEls[i], false);
  }
  // Also check candidates' direct text colors if no leaf text found yet (e.g. shadow DOM / empty SPA mount)
  if (found.length === 0) {
    for (let i = 0; i < candidates.length; i++) {
      const el = candidates[i];
      if (!el || el === doc.body) continue;
      const tc = parseColor(getCS(el, win, csCache).color);
      if (tc && tc[3] >= 0.5) {
        const lum = relativeLuminance(tc[0], tc[1], tc[2]);
        if (lum > 0.01) found.push(lum);
      }
    }
  }
  if (found.length === 0) return null; // Unknown (unhydrated SPA shell or Shadow DOM text)
  found.sort((a, b) => a - b);
  // Use upper-middle sample so a single muted caption doesn't hide bright body/heading text
  return found[Math.min(found.length - 1, Math.floor(found.length * 0.65))];
}

/**
 * Determine whether the document is natively rendered in dark mode.
 * MUST be invoked while DarkLite's own stylesheets/curtain are temporarily NOT affecting computed styles.
 */
export function isPageNativelyDark(doc, win, preRootCs = null, preBodyCs = null) {
  const root = doc.documentElement;
  if (!root) return { isDark: false, reason: 'no-root' };

  const body = doc.body;
  const prefersDark = !!(win.matchMedia && win.matchMedia('(prefers-color-scheme: dark)').matches);
  const metaScheme = getMetaColorScheme(doc);
  const csCache = new Map();
  const rootCs = preRootCs || getCS(root, win, csCache);
  if (preRootCs) csCache.set(root, preRootCs);
  const bodyCs = body ? (preBodyCs || getCS(body, win, csCache)) : null;
  if (body && preBodyCs) csCache.set(body, preBodyCs);

  // Does browser paint Canvas dark natively on unstyled root?
  const browserCanvasDark =
    schemeIsDark(metaScheme, prefersDark) ||
    schemeIsDark(rootCs.colorScheme, prefersDark) ||
    (bodyCs ? schemeIsDark(bodyCs.colorScheme, prefersDark) : false);

  const defaultCanvas = browserCanvasDark ? [18, 18, 18, 1] : [255, 255, 255, 1];

  let rootBg = parseColor(rootCs.backgroundColor);
  if (!rootBg || rootBg[3] <= 0.35) {
    const rg = sampleGradientBg(rootCs.backgroundImage);
    if (rg) rootBg = rg;
  }
  let bodyBg = bodyCs ? parseColor(bodyCs.backgroundColor) : null;
  if ((!bodyBg || bodyBg[3] <= 0.35) && bodyCs) {
    const bg = sampleGradientBg(bodyCs.backgroundImage);
    if (bg) bodyBg = bg;
  }

  const hasExplicitRootBg = !!(rootBg && rootBg[3] > 0.35);
  const hasExplicitBodyBg = !!(bodyBg && bodyBg[3] > 0.35);

  const effRoot = hasExplicitRootBg ? compositeOver(rootBg, defaultCanvas) : defaultCanvas;
  const effBody = hasExplicitBodyBg ? compositeOver(bodyBg, effRoot) : effRoot;
  // Per CSS Backgrounds L3 §2.11.2: when <html> is transparent, <body>'s background propagates to the entire viewport canvas!
  const viewportCanvas = hasExplicitRootBg ? effRoot : effBody;
  const bodyLum = relativeLuminance(effBody[0], effBody[1], effBody[2]);

  // Fast exit: neither html nor body defines an explicit background, but color-scheme is natively dark
  if (!hasExplicitRootBg && !hasExplicitBodyBg && browserCanvasDark) {
    const mainEl = doc.querySelector('main, [role="main"], #app, #root, #__next, #content, article') ||
      (body && body.firstElementChild);
    if (mainEl) {
      const mb = getEffectiveBg(mainEl, win, defaultCanvas);
      if (relativeLuminance(mb[0], mb[1], mb[2]) > 0.42) {
        return { isDark: false, reason: 'light-main' };
      }
      if (mainEl !== (body && body.firstElementChild)) {
        return { isDark: true, reason: 'meta-color-scheme' };
      }
    }
  }

  // Fast zero-layout path for 95% of classic light sites:
  // If body explicitly paints an opaque bright background (> 0.45) and no dark SPA shell wraps it,
  // exit immediately without calling getBoundingClientRect() or elementFromPoint()!
  const explicitAttr = hasExplicitDarkAttr(root, body, prefersDark);
  const explicitLight = hasExplicitLightSignal(root, body, metaScheme, rootCs, bodyCs, explicitAttr);
  let cachedShellSurf = null;
  let cachedShellEl = null;
  if (hasExplicitBodyBg && bodyLum > 0.45 && !explicitAttr) {
    const spaShell = doc.querySelector(SPA_SHELL_SEL);
    if (!spaShell) return { isDark: false, reason: 'light-body-fast' };
    cachedShellEl = spaShell;
    cachedShellSurf = findPrimaryShellSurface(spaShell, win, effBody);
    if (relativeLuminance(cachedShellSurf.bg[0], cachedShellSurf.bg[1], cachedShellSurf.bg[2]) > 0.20) {
      return { isDark: false, reason: 'light-body-fast' };
    }
  }

  // Check primary SPA shell (e.g. YouTube ytd-app, Reddit shreddit-app, Discord #app-mount, React #root, deep Next.js wrappers)
  let spaShellDark = false;
  const shell = doc.querySelector('main, [role="main"], ' + SPA_SHELL_SEL);
  let surf = null;
  let sLum = -1;
  if (shell) {
    surf = (shell === cachedShellEl && cachedShellSurf) ? cachedShellSurf : findPrimaryShellSurface(shell, win, effBody);
    sLum = relativeLuminance(surf.bg[0], surf.bg[1], surf.bg[2]);
    if (sLum > 0.42 && bodyLum < 0.14) {
      return { isDark: false, reason: 'light-main-in-dark-body' };
    }
  }

  // Fast zero-layout path for unambiguous native-dark pages:
  // Avoid getBoundingClientRect() and elementFromPoint() when root/body are opaque dark
  // with strong dark intent and no light content shell sits inside the dark body.
  const rootLum = relativeLuminance(effRoot[0], effRoot[1], effRoot[2]);
  const hasUnambiguousDarkCanvas =
    bodyLum < 0.14 &&
    ((hasExplicitBodyBg && hasExplicitRootBg && rootLum < 0.14) ||
      (hasExplicitBodyBg && !hasExplicitRootBg) ||
      (hasExplicitRootBg && rootLum < 0.14 && !hasExplicitBodyBg));
  if (hasUnambiguousDarkCanvas && shell && sLum < 0.13) {
    let hasLightInner = false;
    const innerSels = ['article', '#content', '.content', '#main', '.app', '.page', '[role="application"]'];
    const checked = new Set();
    const checkLight = (el) => {
      if (!el || el === body || el === shell || el.tagName === 'IFRAME' || checked.has(el)) return false;
      checked.add(el);
      const ib = getEffectiveBg(el, win, viewportCanvas);
      return relativeLuminance(ib[0], ib[1], ib[2]) > 0.42;
    };
    for (let i = 0; i < innerSels.length; i++) {
      if (checkLight(doc.querySelector(innerSels[i]))) {
        hasLightInner = true;
        break;
      }
    }
    if (!hasLightInner && body && body.firstElementChild && checkLight(body.firstElementChild)) {
      hasLightInner = true;
    }
    if (!hasLightInner) {
      return {
        isDark: true,
        reason: explicitAttr ? 'native-dark-attr' : (browserCanvasDark ? 'meta-color-scheme' : 'native-dark-surface'),
      };
    }
  }

  if (shell && sLum < 0.13) {
    const rect = surf.el.getBoundingClientRect();
    if (rect.width >= (win.innerWidth || 800) * 0.65 && rect.height >= 200) spaShellDark = true;
  }

  // Sample structural content regions (avoid being fooled by a dark top navbar or hero banner alone!)
  const candidates = [];
  if (body) candidates.push(body);
  const selectors = ['main', '[role="main"]', 'article', '#content', '.content', '#main', 'section:nth-of-type(2)'];
  for (let i = 0; i < selectors.length; i++) {
    const el = doc.querySelector(selectors[i]);
    if (el && el !== body && !candidates.includes(el)) candidates.push(el);
  }

  // Only invoke elementFromPoint (triggers layout) when canvas looks ambiguous/dark or unstyled!
  const unstyledCanvas = !hasExplicitRootBg && !hasExplicitBodyBg;
  let viewportHitCount = 0;
  let viewportDarkHits = 0;
  const bgCache = new Map();
  if (bodyLum < 0.25 || spaShellDark || explicitAttr || unstyledCanvas) {
    const vw = win.innerWidth || 0;
    const vh = win.innerHeight || 0;
    if (vw > 100 && vh > 100 && typeof doc.elementFromPoint === 'function') {
      const pts = [[0.5, 0.40], [0.25, 0.58], [0.75, 0.58], [0.5, 0.78], [0.25, 0.86], [0.75, 0.86]];
      const isFixedOverlay = (el) => {
        let cur = el;
        for (let d = 0; cur && cur.nodeType === 1 && cur !== body && cur !== root && d < 4; d++) {
          try {
            if (cur.getAttribute && (cur.getAttribute('role') === 'dialog' || cur.getAttribute('aria-modal') === 'true')) return true;
            const cs = getCS(cur, win, csCache);
            if (cs && cs.position === 'fixed') {
              const r = typeof cur.getBoundingClientRect === 'function' ? cur.getBoundingClientRect() : null;
              if (!r || (r.width >= vw * 0.5 && r.height >= vh * 0.5)) return true;
            }
          } catch {}
          cur = cur.parentElement;
        }
        return false;
      };
      for (let i = 0; i < pts.length; i++) {
        const hit = doc.elementFromPoint(vw * pts[i][0], vh * pts[i][1]);
        if (hit && hit !== root && hit.tagName !== 'IMG' && hit.tagName !== 'VIDEO' && hit.tagName !== 'CANVAS' && hit.tagName !== 'IFRAME' && hit.tagName !== 'OBJECT' && hit.tagName !== 'EMBED') {
          if (hit !== body && isFixedOverlay(hit)) continue;
          if (hit !== body) {
            viewportHitCount++;
            let hbg = bgCache.get(hit);
            if (!hbg) { hbg = getEffectiveBg(hit, win, viewportCanvas, csCache); bgCache.set(hit, hbg); }
            if (relativeLuminance(hbg[0], hbg[1], hbg[2]) < 0.14) viewportDarkHits++;
          }
          if (!candidates.includes(hit)) candidates.push(hit);
        }
      }
    }
  }

  let lumSum = 0;
  let lumWeight = 0;
  let nonBodyLumSum = 0;
  let nonBodyWeight = 0;
  let lightContentCount = 0;
  for (let i = 0; i < candidates.length; i++) {
    const el = candidates[i];
    if (!el) continue;
    let bg = bgCache.get(el);
    if (!bg) { bg = getEffectiveBg(el, win, viewportCanvas, csCache); bgCache.set(el, bg); }
    const lum = relativeLuminance(bg[0], bg[1], bg[2]);
    const w = el === body ? 2.2 : (el.tagName === 'MAIN' || el.tagName === 'ARTICLE' ? 2.2 : 1.0);
    lumSum += lum * w;
    lumWeight += w;
    if (el !== body) {
      nonBodyLumSum += lum * w;
      nonBodyWeight += w;
      if (lum > 0.45) lightContentCount++;
    }
  }

  const avgLum = lumWeight > 0 ? lumSum / lumWeight : bodyLum;
  const nonBodyAvgLum = nonBodyWeight > 0 ? nonBodyLumSum / nonBodyWeight : bodyLum;
  let textLum;
  const getTextLum = () => {
    if (textLum === undefined) {
      textLum = sampleVisibleTextLum(doc, win, candidates, viewportCanvas, csCache);
    }
    return textLum;
  };
  const isTextOk = () => {
    const tl = getTextLum();
    return tl === null || tl > 0.20;
  };

  if (spaShellDark && lightContentCount === 0 && (explicitAttr || browserCanvasDark || isTextOk())) {
    return { isDark: true, reason: 'native-dark-shell' };
  }

  // Deep dark SPA where html/body are left unstyled transparent while full viewport content paints dark
  // Never fire when the page explicitly declares light mode (e.g. data-theme="light" / color-scheme: light
  // with a dark above-the-fold hero banner like babeljs.io).
  if (!explicitLight && unstyledCanvas && viewportDarkHits >= 3 && viewportDarkHits >= Math.ceil(viewportHitCount * 0.75) && nonBodyAvgLum < 0.14 && lightContentCount === 0 && (explicitAttr || browserCanvasDark || isTextOk())) {
    return { isDark: true, reason: 'native-dark-viewport' };
  }

  if (avgLum < 0.14 && bodyLum < 0.18 && lightContentCount === 0 && (explicitAttr || browserCanvasDark || isTextOk())) {
    return { isDark: true, reason: explicitAttr ? 'native-dark-attr' : 'native-dark-surface' };
  }

  if (explicitAttr && avgLum < 0.21 && lightContentCount <= 1) {
    const tl = getTextLum();
    if (tl === null || tl > 0.24) {
      return { isDark: true, reason: 'native-dark-attr' };
    }
  }

  if (browserCanvasDark && avgLum < 0.18 && lightContentCount === 0) {
    return { isDark: true, reason: 'meta-color-scheme' };
  }
  const declaresDarkScheme = browserCanvasDark || /\bdark\b/i.test(metaScheme);
  if (declaresDarkScheme && bodyLum < 0.14 && (hasExplicitRootBg || hasExplicitBodyBg) && lightContentCount <= 1 && avgLum < 0.24) {
    const bFg = bodyCs ? parseColor(bodyCs.color) : null;
    if (bFg && bFg[3] > 0.5 && relativeLuminance(bFg[0], bFg[1], bFg[2]) > 0.55) {
      return { isDark: true, reason: 'meta-color-scheme' };
    }
  }

  if (unstyledCanvas && viewportHitCount === 0 && candidates.length <= 1) {
    return { isDark: false, reason: 'unstyled-empty', uncertain: true };
  }

  return { isDark: false, reason: 'light' };
}
