// Static theme CSS builders (base defaults, on-demand overlay rules, filter fallback)
// and fast FNV-1a stylesheet content hashing.

import { ROLE } from './constants.js';
import { normalizeHost } from './config.js';
import { parseColor, contrastRatio } from './color-parse.js';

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
    css: 'table#hnmain>tbody>tr:first-child td[bgcolor]{background-color:#a84400!important}table#hnmain>tbody>tr:first-child a,table#hnmain>tbody>tr:first-child .pagetop{color:#f5ede6!important}',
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
    css: 'img[src*="deepl" i][src*="logo" i]:not([data-dl-inv="1"]),img[alt*="DeepL" i][src$=".svg" i]:not([data-dl-inv="1"]),header a img[src*="logo" i][src$=".svg" i]:not([data-dl-inv="1"]){filter:invert(0.88) hue-rotate(180deg) brightness(1.08)!important}',
  },
  {
    hosts: ['ai-2027.com'],
    css: 'div.rounded-lg.font-mono.border-\\[1\\.5px\\].border-black.max-w-\\[300px\\]{background-color:var(--_dl-b-vivid-background,#1c1f22)!important;z-index:50}',
  },
];

let _siteFixMap = null;
const _siteFixCache = new Map();
export function getSiteFixCss(host) {
  let h = normalizeHost(host);
  if (!h) return '';
  const cached = _siteFixCache.get(h);
  if (cached !== undefined) return cached;
  if (!_siteFixMap) {
    _siteFixMap = new Map();
    for (let i = 0; i < SITE_FIXES.length; i++) {
      const entry = SITE_FIXES[i];
      for (let j = 0; j < entry.hosts.length; j++) _siteFixMap.set(entry.hosts[j], entry.css);
    }
  }
  const origHost = h;
  let out = '';
  let matched = null;
  while (h) {
    const css = _siteFixMap.get(h);
    if (css) {
      if (!matched) matched = [css];
      else matched.push(css);
    }
    const dot = h.indexOf('.');
    if (dot === -1) break;
    h = h.slice(dot + 1);
  }
  if (matched) {
    for (let i = matched.length - 1; i >= 0; i--) out += matched[i] + '\n';
  }
  if (_siteFixCache.size >= 64) _siteFixCache.clear();
  _siteFixCache.set(origHost, out);
  return out;
}

/**
 * Build on-demand overlay CSS rules for inverted monochrome controls (`data-dl-inv-ctrl="1"`)
 * and dark ink over bright artwork (`data-dl-on-light="1"`). Kept separate from `baseSheet` at runtime
 * so Blink/Gecko never evaluate universal `*` descendant rules on pages without marked controls/cards!
 */
export function buildOverlayCss(transformer, smartIcons = true) {
  const invBg = transformer.invertedBgCss || '#d6d8da';
  const invFg = transformer.invertedTextCss || '#111315';
  const text = transformer.textCss;
  const trgb = transformer.textRgb;
  const mutedText = trgb
    ? `rgba(${Math.round(trgb[0])},${Math.round(trgb[1])},${Math.round(trgb[2])},0.44)`
    : 'rgba(232,230,227,0.44)';
  const activeSel = ':is([aria-selected="true"],[aria-current="page"],[aria-current="true"],[data-state="active"])';
  let css =
    `[data-dl-pseudo-bar~="before"]::before{background-color:${text}!important;}` +
    `[data-dl-pseudo-bar~="after"]::after{background-color:${text}!important;}` +
    `[data-dl-pseudo-bar~="before-bg"]::before{background-color:var(--_dl-pb-before,${text})!important;}` +
    `[data-dl-pseudo-bar~="after-bg"]::after{background-color:var(--_dl-pb-after,${text})!important;}` +
    `[data-dl-pseudo-bar~="before-muted"]::before{background-color:${mutedText}!important;}` +
    `[data-dl-pseudo-bar~="after-muted"]::after{background-color:${mutedText}!important;}` +
    `[data-dl-pseudo-bar~="before-tab"]${activeSel}::before,${activeSel} [data-dl-pseudo-bar~="before-tab"]::before{background-color:${text}!important;}` +
    `[data-dl-pseudo-bar~="after-tab"]${activeSel}::after,${activeSel} [data-dl-pseudo-bar~="after-tab"]::after{background-color:${text}!important;}` +
    `${activeSel} [data-dl-pseudo-bar~="self-tab"]{background-color:${text}!important;}` +
    `[data-dl-pseudo-bar~="before-bd"]::before{border-color:${text}!important;}` +
    `[data-dl-pseudo-bar~="after-bd"]::after{border-color:${text}!important;}` +
    `[data-dl-pseudo-bar~="before-bt"]::before{border-top-color:${text}!important;}` +
    `[data-dl-pseudo-bar~="before-br"]::before{border-right-color:${text}!important;}` +
    `[data-dl-pseudo-bar~="before-bb"]::before{border-bottom-color:${text}!important;}` +
    `[data-dl-pseudo-bar~="before-bl"]::before{border-left-color:${text}!important;}` +
    `[data-dl-pseudo-bar~="after-bt"]::after{border-top-color:${text}!important;}` +
    `[data-dl-pseudo-bar~="after-br"]::after{border-right-color:${text}!important;}` +
    `[data-dl-pseudo-bar~="after-bb"]::after{border-bottom-color:${text}!important;}` +
    `[data-dl-pseudo-bar~="after-bl"]::after{border-left-color:${text}!important;}` +
    `[data-dl-pseudo-bar~="before-inv"]::before{filter:invert(1) hue-rotate(180deg)!important;}` +
    `[data-dl-pseudo-bar~="after-inv"]::after{filter:invert(1) hue-rotate(180deg)!important;}` +
    `[data-dl-inv-ctrl="1"][data-dl-inv-ctrl="1"][data-dl-inv-ctrl="1"][data-dl-inv-ctrl="1"]{background-color:${invBg}!important;color:${invFg}!important;}` +
    `[data-dl-recheck="1"],[data-dl-recheck="1"] *{transition:none!important;transition-duration:0s!important;transition-delay:0s!important;}` +
    `[data-dl-inv-ctrl="1"] :is(a,span,p,div,strong,b,em,small){background-color:transparent!important;}` +
    `[data-dl-inv-ctrl="1"][data-dl-inv-bd="1"]{border-color:${invBg}!important;}` +
    `[data-dl-on-light="1"]{color:${invFg}!important;text-shadow:none!important;}` +
    `[data-dl-on-light="1"][data-dl-on-light-bd="1"]{border-color:${invFg}!important;}` +
    `[data-dl-inv-ctrl="1"][data-dl-blend-norm="1"],[data-dl-inv-ctrl="1"] [data-dl-blend-norm="1"],[data-dl-on-light="1"][data-dl-blend-norm="1"],[data-dl-on-light="1"] [data-dl-blend-norm="1"]{mix-blend-mode:normal!important;}` +
    `:is([data-dl-inv-ctrl="1"],[data-dl-on-light="1"]) :where(*:not(img):not(video):not(canvas):not(svg *):not([data-dl-keep-color="1"])){color:${invFg}!important;}` +
    `[data-dl-inv-ctrl="1"] :where(svg:not([data-dl-inv="1"])){color:${invFg}!important;}` +
    `[data-dl-inv-ctrl="1"] svg:not([fill="none"]) :where(path,rect,circle,polygon,text,tspan):not([fill="none"]):not(g[fill="none"] *),[data-dl-inv-ctrl="1"] svg :where(text,tspan):not([fill="none"]){fill:${invFg}!important;}` +
    `[data-dl-inv-ctrl="1"] svg[stroke]:not([stroke="none"]),[data-dl-inv-ctrl="1"] svg :where(path,line,polyline,polygon,rect,circle,text,tspan)[stroke]:not([stroke="none"]){stroke:${invFg}!important;}` +
    `[data-dl-on-light="1"] :where(svg),svg[data-dl-on-light="1"]{color:${invFg}!important;}` +
    `svg[data-dl-on-light="1"]:not([fill="none"]) :where(path,rect,circle,polygon,ellipse,polyline,line,text,tspan):not([fill="none"]):not(g[fill="none"] *),[data-dl-on-light="1"] svg:not([fill="none"]) :where(path,rect,circle,polygon,ellipse,polyline,line,text,tspan):not([fill="none"]):not(g[fill="none"] *),svg[data-dl-on-light="1"] :where(text,tspan):not([fill="none"]),[data-dl-on-light="1"] svg :where(text,tspan):not([fill="none"]){fill:${invFg}!important;}` +
    `svg[data-dl-on-light="1"][stroke]:not([stroke="none"]),svg[data-dl-on-light="1"] :where(path,line,polyline,polygon,rect,circle,text,tspan)[stroke]:not([stroke="none"]),[data-dl-on-light="1"] svg[stroke]:not([stroke="none"]),[data-dl-on-light="1"] svg :where(path,line,polyline,polygon,rect,circle,text,tspan)[stroke]:not([stroke="none"]){stroke:${invFg}!important;}`;
  if (smartIcons) {
    css += `\n[data-dl-inv-ctrl="1"] [data-dl-inv="1"],[data-dl-on-light="1"] [data-dl-inv="1"],[data-dl-inv="1"][data-dl-on-light="1"]{filter:none!important;}`;
  }
  return css;
}

const SAFE_LAYER_NAME_RE = /^[a-zA-Z_-][a-zA-Z0-9_-]*(?:\.[a-zA-Z_-][a-zA-Z0-9_-]*)*$/;

const VAR_PALETTE = {
  bg: 'var(--_dl-bg)', text: 'var(--_dl-fg)', surface: 'var(--_dl-surf)', elevated: 'var(--_dl-elev)',
  border: 'var(--_dl-bd)', link: 'var(--_dl-link)', visited: 'var(--_dl-vis)', muted: 'var(--_dl-muted)',
  placeholder: 'var(--_dl-ph)', markBg: 'var(--_dl-mark)', selBg: 'var(--_dl-sel)', selFg: 'var(--_dl-sel-fg)',
};

function computeSelFg(selBg) {
  const selBgRgb = parseColor(selBg);
  return selBgRgb && contrastRatio([17, 19, 21], selBgRgb) > contrastRatio([240, 244, 248], selBgRgb) ? '#111315' : '#f0f4f8';
}

function resolvePalette(transformer) {
  const surface = transformer.surfaceCss;
  return {
    bg: transformer.bgCss,
    text: transformer.textCss,
    surface,
    elevated: transformer.elevatedCss || surface,
    border: transformer.borderCss,
    link: transformer.linkCss,
    visited: transformer.visitedCss,
    muted: transformer.mutedCss || transformer.transformCss('#767676', ROLE.TEXT),
    placeholder: transformer.placeholderCss || transformer.transformCss('#888888', ROLE.TEXT),
    markBg: transformer.markBgCss || transformer.transformCss('#fef08a', ROLE.BG),
    selBg: transformer.selBgCss || transformer.transformCss('#1d4ed8', ROLE.BG) || '#264f78',
  };
}

/**
 * Emit `:root` palette custom properties for `buildBaseCss(..., { usePaletteVars: true })`.
 * Recomputed in <0.05 ms on live retheme so `baseSheet` stays 100% untouched when only colors change!
 */
export function buildBasePaletteVarsCss(transformer) {
  const p = resolvePalette(transformer);
  const selFg = computeSelFg(p.selBg);
  return `:root{--_dl-bg:${p.bg};--_dl-fg:${p.text};--_dl-surf:${p.surface};--_dl-elev:${p.elevated};--_dl-bd:${p.border};--_dl-link:${p.link};--_dl-vis:${p.visited};--_dl-muted:${p.muted};--_dl-ph:${p.placeholder};--_dl-mark:${p.markBg};--_dl-sel:${p.selBg};--_dl-sel-fg:${selFg};}`;
}

/**
 * Build zero-specificity `:where(...)` base stylesheet so unstyled HTML elements get crisp dark defaults.
 * When the page uses CSS Cascade Layers (`@layer`), wraps `:where(...)` defaults inside the document's
 * earliest named layer so author `@layer` utilities and components always win over fallback defaults.
 * Pass `{ usePaletteVars: true }` as `opts` to reference `:root` `--_dl-*` vars emitted in `varSheet`.
 */
const _baseCssCache = new Map();
const BASE_CSS_CACHE_MAX = 32;

export function buildBaseCss(transformer, theme, siteFixCss = '', customCss = '', includeOverlay = true, isSubframe = false, baseLayerName = '', opts = null) {
  const useVars = !!(opts && opts.usePaletteVars);
  const dim = Math.max(50, Math.min(100, Number(theme.imageDim ?? 100)));
  const layerName = baseLayerName && SAFE_LAYER_NAME_RE.test(baseLayerName) ? baseLayerName : '';
  const smartIcons = !!theme.smartIcons;
  const cacheKey = transformer && transformer.hash
    ? `${transformer.hash}|${useVars ? 1 : 0}|${dim}|${includeOverlay ? 1 : 0}|${isSubframe ? 1 : 0}|${smartIcons ? 1 : 0}|${layerName}|${siteFixCss.length}:${siteFixCss}|${customCss.length}:${customCss}`
    : '';
  if (cacheKey) {
    const hit = _baseCssCache.get(cacheKey);
    if (hit !== undefined) return hit;
  }
  const resolvedPalette = resolvePalette(transformer);
  const { bg, text, surface, elevated, border, link, visited, muted, placeholder, markBg, selBg } =
    useVars ? VAR_PALETTE : resolvedPalette;

  const rootDecls = isSubframe
    ? `color:${text};`
    : `color-scheme:dark!important;background-color:${bg};color:${text};`;
  const htmlBodyDecls = isSubframe
    ? `color:${text};`
    : `color-scheme:dark;background-color:${bg};color:${text};`;
  const computedSelFg = computeSelFg(resolvedPalette.selBg);
  const selFg = useVars ? `var(--_dl-sel-fg, ${computedSelFg})` : computedSelFg;
  const whereRules =
    `:where(:root){scrollbar-color:${border} ${bg};accent-color:${link};}` +
    `:where(html,body){${htmlBodyDecls}}` +
    (isSubframe ? '' : `:where(iframe){color-scheme:normal;}`) +
    `:where(a:any-link){color:${link};}` +
    `:where(a:visited){color:${visited};}` +
    `:where(input,textarea,select,button){color-scheme:dark;color:${text};caret-color:${text};}` +
    `:where(input:not([type="range"]):not([type="file"]):not([type="image"]):not([type="checkbox"]):not([type="radio"]):not([type="color"]),textarea,select,button){background-color:${surface};border-color:${border};}` +
    `:where(input:disabled,textarea:disabled,select:disabled,button:disabled){color:${muted};opacity:0.72;}` +
    `:where(input::placeholder,textarea::placeholder){color:${placeholder};opacity:1;}` +
    `:where(input:-webkit-autofill,textarea:-webkit-autofill,select:-webkit-autofill,input:autofill,textarea:autofill,select:autofill){box-shadow:0 0 0 1000px ${surface} inset!important;-webkit-text-fill-color:${text}!important;caret-color:${text}!important;}` +
    `:where(option,optgroup){color-scheme:dark;background-color:${elevated};color:${text};}` +
    `:where(hr,fieldset,blockquote,table,thead,tbody,tfoot,tr,th,td,kbd){border-color:${border};}` +
    `:where(hr){color:${border};}` +
    `:where(code,pre,kbd,samp){color:${text};}` +
    `:where(mark){background-color:${markBg};color:${text};}` +
    `:where(dialog,[popover]){background-color:${elevated};color:${text};border-color:${border};}` +
    `:where([role="menu"],[role="listbox"],[role="dialog"]){color:${text};border-color:${border};}` +
    `:where(dialog::backdrop,[popover]::backdrop){background-color:rgba(0,0,0,0.62);}` +
    `:where(::selection){background-color:${selBg};color:${selFg};}` +
    `:where(svg:not([fill]),mjx-container svg,.MathJax_SVG svg){color:inherit;}` +
    `:where(.highcharts-text-outline){fill:${bg};stroke:${bg};}` +
    `:where(.highcharts-background,.highcharts-plot-background){fill:${bg};}`;

  let css = layerName
    ? (isSubframe ? '' : `:root{color-scheme:dark!important;}`) +
      `@layer ${layerName}{:where(:root){${isSubframe ? `color:${text};` : `background-color:${bg};color:${text};`}}${whereRules}}`
    : `:root{${rootDecls}}${whereRules}`;

  if (theme.smartIcons) {
    css +=
      `\n[data-dl-inv="1"]{filter:invert(0.91) hue-rotate(180deg)!important;}` +
      `\nimg.mwe-math-fallback-image-inline,img.mwe-math-fallback-image-display,img.latex,img.tex{filter:invert(0.91) hue-rotate(180deg)!important;}`;
  }

  if (includeOverlay) {
    css += '\n' + buildOverlayCss(transformer, !!theme.smartIcons);
  }

  if (dim < 100) {
    const f = (dim / 100).toFixed(2);
    css += `\nimg:not([data-dl-inv="1"]),video,picture>img{filter:brightness(${f})!important;}`;
  }

  if (siteFixCss) css += '\n' + siteFixCss;
  if (customCss) css += '\n' + customCss;

  if (cacheKey) {
    if (_baseCssCache.size >= BASE_CSS_CACHE_MAX) {
      const oldest = _baseCssCache.keys().next().value;
      _baseCssCache.delete(oldest);
    }
    _baseCssCache.set(cacheKey, css);
  }
  return css;
}

/**
 * Lightweight instant filter fallback mode.
 */
export function buildFilterModeCss(theme) {
  const b = ((theme.brightness ?? 100) / 100).toFixed(2);
  const c = ((theme.contrast ?? 100) / 100).toFixed(2);
  const s = ((theme.sepia ?? 0) / 100).toFixed(2);
  const g = ((theme.grayscale ?? 0) / 100).toFixed(2);
  const dim = ((theme.imageDim ?? 100) / 100).toFixed(2);

  const rootFilter = `invert(0.92) hue-rotate(180deg) brightness(${b}) contrast(${c}) sepia(${s}) grayscale(${g})`;
  const mediaFilter = `invert(1) hue-rotate(180deg)${dim !== '1.00' ? ` brightness(${dim})` : ''}`;

  return (
    `html{filter:${rootFilter}!important;background-color:#fff!important;color-scheme:dark!important;}` +
    `img,video,picture,canvas,iframe,embed,object,svg image,[style*="background-image:url"],[style*="background-image: url"]{filter:${mediaFilter}!important;}` +
    `img img,picture img,video img{filter:none!important;}`
  );
}

/**
 * Fast 32-bit FNV-1a string hash for stylesheet & Shadow DOM deduplication.
 * Full exact hash up to 4 KB; fast head+tail+strided hash for massive sheets (> 4 KB).
 */
export function hashString(str) {
  let h = 2166136261;
  const n = str.length;
  if (n <= 4096) {
    for (let i = 0; i < n; i++) {
      h ^= str.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
  } else {
    for (let i = 0; i < 1024; i++) {
      h ^= str.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    const step = Math.max(4, (n - 2048) >> 8);
    for (let i = 1024, end = n - 1024; i < end; i += step) {
      h ^= str.charCodeAt(i);
      h = Math.imul(h, 16777619);
      h ^= str.charCodeAt(i + 1);
      h = Math.imul(h, 16777619);
    }
    for (let i = n - 1024; i < n; i++) {
      h ^= str.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
  }
  return (h >>> 0).toString(36) + ':' + n;
}
