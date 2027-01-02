// Pseudo-element icon, mask-icon, arrow/chevron, and bar helpers attached to InlineEngine.prototype.

import { ROLE } from './constants.js';
import { parseColor } from './color-parse.js';
import { relativeLuminance } from './color-math.js';

export const getElWin = (n) => (n && n.ownerDocument && n.ownerDocument.defaultView) || (typeof window !== 'undefined' ? window : null);

export function getElCS(n, pseudo) {
  const win = getElWin(n);
  if (!win || typeof win.getComputedStyle !== 'function') return null;
  try { return pseudo ? win.getComputedStyle(n, pseudo) : win.getComputedStyle(n); } catch { return null; }
}

export const isThinBarDim = (w, h) => (h >= 0.5 && h <= 5 && w >= 6 && w <= 44) || (w >= 0.5 && w <= 5 && h >= 6 && h <= 44);
export const isRoundedRadius = (brStr) => (parseFloat(brStr) || 0) >= 2 || brStr.includes('%');
export const isBurgerBorderStyle = (cs) => {
  const btW = parseFloat(cs.borderTopWidth) || 0, bbW = parseFloat(cs.borderBottomWidth) || 0;
  const blW = parseFloat(cs.borderLeftWidth) || 0, brW = parseFloat(cs.borderRightWidth) || 0;
  return (btW >= 1.5 || bbW >= 1.5) && ((blW < 0.5 && brW < 0.5) || cs.borderTopStyle === 'double' || cs.borderBottomStyle === 'double');
};

export function getCachedRect(el, rectCache) {
  if (!el || !el.getBoundingClientRect) return null;
  if (rectCache && rectCache.has(el)) return rectCache.get(el);
  const rect = el.getBoundingClientRect();
  if (rectCache) rectCache.set(el, rect);
  return rect;
}

export const markUiPseudo = (self, writes, el, tokens, replace = false) => {
  if (writes) writes.push([1, el, tokens, replace]);
  else self._markPseudoBar(el, tokens, replace);
};

const writePseudoVar = (self, writes, el, prop, val) => {
  if (writes) writes.push([0, el, prop, val, '']);
  else self._writeInlineProp(el, prop, val, '');
};

const SVG_COLOR_PROP_RE = /(?:^|[;\s<])(?:fill|stroke|stop-color)\s*[:=]\s*["']?([^"';>]+?)(?:["';>]|$)/gi;
const SVG_SHAPE_TAG_RE = /<(?:path|rect|circle|ellipse|polygon|polyline|line)\b/i;
// Bounded cache for external `.svg` pseudo-element background probes (absUrl -> 'dark'|'other').
// Kept separate from `logoUrlCache` so pseudo-icon probes never collide with inline-logo results
// ('other' would read as truthy there) and never grow unbounded.
const MAX_PSEUDO_SVG_CACHE = 256;

/**
 * Lift dark neutral OR dark chromatic `mask-image` background-color (`lum < 0.18`, `alpha >= 0.4`).
 * Chromatic fills (`spread >= 24`, e.g. `#013593`) use ROLE.TEXT perceptual transform;
 * neutrals use `transformer.textCss`. Returns `null` for bright or transparent fills.
 */
export function liftMaskIconBg(transformer, cssColor) {
  if (!transformer || !cssColor || cssColor === 'none' || cssColor === 'transparent') return null;
  const p = parseColor(cssColor.trim());
  if (!p || p[3] < 0.4) return null;
  const lum = relativeLuminance(p[0], p[1], p[2]);
  if (lum >= 0.18) return null;
  const spread = Math.max(p[0], p[1], p[2]) - Math.min(p[0], p[1], p[2]);
  if (spread >= 24) {
    const lifted = transformer.transformCss(cssColor, ROLE.TEXT);
    return lifted && lifted !== cssColor ? lifted : transformer.textCss;
  }
  return transformer.textCss;
}

function isDarkChromaticMaskColor(cssColor) {
  if (!cssColor || cssColor === 'none' || cssColor === 'transparent') return false;
  const p = parseColor(cssColor.trim());
  if (!p || p[3] < 0.4) return false;
  const spread = Math.max(p[0], p[1], p[2]) - Math.min(p[0], p[1], p[2]);
  return spread >= 24 && relativeLuminance(p[0], p[1], p[2]) < 0.18;
}

/**
 * Inspect an inline `data:image/svg+xml` URI for dark monochrome or dark chromatic fills/strokes.
 * Returns false if already light/white so white icons on dark headers are never inverted.
 */
export function isDarkSvgDataUri(self, rawUrl) {
  if (!rawUrl || !/^data:image\/svg\+xml/i.test(rawUrl)) return false;
  if (self._isLightMonochromeSvgDataUri && self._isLightMonochromeSvgDataUri(rawUrl)) return false;
  if (self._isDarkMonochromeSvgDataUri && self._isDarkMonochromeSvgDataUri(rawUrl)) return true;
  const comma = rawUrl.indexOf(',');
  if (comma === -1) return false;
  const meta = rawUrl.slice(0, comma);
  const payload = rawUrl.slice(comma + 1);
  let text = '';
  try {
    text = /;base64$/i.test(meta) ? atob(payload) : decodeURIComponent(payload);
  } catch { return false; }
  SVG_COLOR_PROP_RE.lastIndex = 0;
  let dark = 0, total = 0;
  let m;
  while ((m = SVG_COLOR_PROP_RE.exec(text)) !== null) {
    const val = m[1].trim();
    if (!val || val === 'none' || val === 'transparent' || /currentcolor/i.test(val) || /url\(/i.test(val)) continue;
    const p = parseColor(val);
    if (!p || p[3] < 0.4) continue;
    total++;
    const lum = relativeLuminance(p[0], p[1], p[2]);
    if (lum >= 0.25) return false;
    if (lum < 0.18) dark++;
  }
  if (dark > 0) return true;
  return total === 0 && SVG_SHAPE_TAG_RE.test(text);
}

const BORDER_SIDES = [
  ['bt', 'borderTopWidth', 'borderTopStyle', 'borderTopColor'],
  ['br', 'borderRightWidth', 'borderRightStyle', 'borderRightColor'],
  ['bb', 'borderBottomWidth', 'borderBottomStyle', 'borderBottomColor'],
  ['bl', 'borderLeftWidth', 'borderLeftStyle', 'borderLeftColor'],
];

/**
 * Detect border-drawn CSS triangles (1 opaque dark side, 0x0 box, remaining sides transparent/0)
 * or rotated 2-side L-chevrons (2 adjacent opaque dark sides, remaining 2 sides transparent/0).
 * Returns array of per-side token suffixes (`['bt']`, `['br','bb']`, etc.) or null.
 */
function detectBorderArrowSides(pcs, pw, ph) {
  if (pw > 32 || ph > 32) return null;
  const darkSides = [];
  let opaqueCount = 0;
  let clearCount = 0;
  for (let i = 0; i < 4; i++) {
    const [tok, wProp, sProp, cProp] = BORDER_SIDES[i];
    const w = parseFloat(pcs[wProp]) || 0;
    const st = pcs[sProp] || '';
    const noBorder = w < 0.5 || st === 'none' || st === 'hidden';
    const p = !noBorder && pcs[cProp] ? parseColor(pcs[cProp].trim()) : null;
    if (noBorder || !p || p[3] < 0.1) {
      clearCount++;
      continue;
    }
    if (p[3] >= 0.4) {
      opaqueCount++;
      if (w >= 1 && relativeLuminance(p[0], p[1], p[2]) < 0.18) {
        darkSides.push({ idx: i, tok, w });
      }
    }
  }
  // CSS triangle (e.g. Bootstrap `.dropdown-toggle::after`)
  if (pw <= 2 && ph <= 2 && opaqueCount === 1 && darkSides.length === 1 && darkSides[0].w >= 2 && clearCount >= 2) {
    return [darkSides[0].tok];
  }
  // Rotated 2-side L-chevron (adjacent sides only: not top+bottom or left+right)
  if (
    pw >= 3 && pw <= 24 && ph >= 3 && ph <= 24 &&
    opaqueCount === 2 && darkSides.length === 2 && clearCount === 2 &&
    darkSides[0].w <= 6 && darkSides[1].w <= 6 &&
    ((darkSides[1].idx - darkSides[0].idx) & 1) === 1
  ) {
    return [darkSides[0].tok, darkSides[1].tok];
  }
  return null;
}

const PSEUDO_BG_GROUPS = {
  before: ['before-muted', 'before-bg'],
  'before-muted': ['before', 'before-bg'],
  'before-bg': ['before', 'before-muted'],
  after: ['after-muted', 'after-bg'],
  'after-muted': ['after', 'after-bg'],
  'after-bg': ['after', 'after-muted'],
};

export const inlinePseudoIconMethods = {
  _markPseudoBar(el, tokens, replace = false) {
    if (!el || !tokens) return;
    if (replace) {
      const cur = el.getAttribute ? el.getAttribute('data-dl-pseudo-bar') : null;
      if (tokens.length === 0) {
        if (cur != null) el.removeAttribute('data-dl-pseudo-bar');
        return;
      }
      const next = tokens.join(' ');
      if (cur === next) return;
      if (cur == null) this.pseudoBarEls.add(new WeakRef(el));
      el.setAttribute('data-dl-pseudo-bar', next);
      if (this.onNeedOverlay) this.onNeedOverlay();
      return;
    }
    if (tokens.length === 0) return;
    const prev = (el.getAttribute('data-dl-pseudo-bar') || '').split(/\s+/).filter(Boolean);
    const set = new Set(prev);
    let changed = false;
    for (let i = 0; i < tokens.length; i++) {
      const tok = tokens[i];
      const opps = PSEUDO_BG_GROUPS[tok];
      if (opps) {
        for (let j = 0; j < opps.length; j++) {
          if (set.delete(opps[j])) changed = true;
        }
      }
      if (!set.has(tok)) {
        set.add(tok);
        changed = true;
      }
    }
    if (!changed) return;
    if (prev.length === 0) this.pseudoBarEls.add(new WeakRef(el));
    el.setAttribute('data-dl-pseudo-bar', [...set].join(' '));
    if (this.onNeedOverlay) this.onNeedOverlay();
  },

  _readPseudoBarTokens(el, isChromeSelf, surfaceCache, isSelectedTab = false, writes = null) {
    const tokens = [];
    const win = getElWin(el);
    if (!win || typeof win.getComputedStyle !== 'function') return tokens;
    for (const [pName, bgTok, bdTok] of [['::before', 'before', 'before-bd'], ['::after', 'after', 'after-bd']]) {
      let pcs;
      try { pcs = win.getComputedStyle(el, pName); } catch { continue; }
      if (!pcs || pcs.content === 'none' || pcs.content === 'normal') continue;

      const pw = parseFloat(pcs.width) || 0;
      const ph = parseFloat(pcs.height) || 0;
      const isVerticalHairline = isChromeSelf && pw <= 1.5 && ph >= 16 && !!(el.textContent && el.textContent.trim().length > 0);
      const isThinPseudo = !isVerticalHairline && isThinBarDim(pw, ph);
      const pMask = (pcs.maskImage || pcs.webkitMaskImage || '').toLowerCase();
      const isMaskPseudo = !!pMask && pMask !== 'none' && pMask.includes('url(') && pw <= 48 && ph <= 48;
      const isEmptyPseudo = pcs.content === '""' || pcs.content === "''";
      const brStr = pcs.borderRadius || '';
      const isRoundedPseudo = isRoundedRadius(brStr);
      const isDotOrPillPseudo = isEmptyPseudo && isRoundedPseudo && pw >= 4 && pw <= 48 && ph >= 4 && ph <= 14;

      if (isMaskPseudo) {
        const lifted = liftMaskIconBg(this.transformer, pcs.backgroundColor);
        if (lifted && this._isOnDarkSurface(el, isChromeSelf, surfaceCache)) {
          if (isDarkChromaticMaskColor(pcs.backgroundColor)) {
            writePseudoVar(this, writes, el, `--_dl-pb-${bgTok}`, lifted);
            tokens.push(`${bgTok}-bg`);
          } else {
            tokens.push(bgTok);
          }
        }
        continue;
      }

      if ((isThinPseudo || isDotOrPillPseudo) && this._isDarkNeutralColor(pcs.backgroundColor, 0.18, 38, isDotOrPillPseudo ? 0.22 : 0.4)) {
        if (this._isOnDarkSurface(el, isChromeSelf, surfaceCache)) {
          const p = isDotOrPillPseudo ? parseColor(pcs.backgroundColor.trim()) : null;
          tokens.push(p && p[3] < 0.72 ? `${bgTok}-muted` : bgTok);
        }
        continue;
      }

      if (isSelectedTab && isEmptyPseudo && !isThinPseudo) {
        const isRoundedBar = (parseFloat(pcs.borderTopLeftRadius) || 0) >= 1 ||
          (parseFloat(pcs.borderTopRightRadius) || 0) >= 1 ||
          (parseFloat(brStr) || 0) >= 1;
        const isTabIndicator =
          (ph >= 2 && ph <= 5 && pw >= 16 && pw <= 380 && (ph >= 2.5 || isRoundedBar)) ||
          (pw >= 2 && pw <= 5 && ph >= 14 && ph <= 72 && (pw >= 2.5 || isRoundedBar));
        if (isTabIndicator && this._isDarkNeutralColor(pcs.backgroundColor, 0.14, 28, 0.75) && this._isOnDarkSurface(el, isChromeSelf, surfaceCache)) {
          tokens.push(`${bgTok}-tab`);
          continue;
        }
      }

      // Pseudo SVG background-image arrows/chevrons on small chrome controls
      const pBgImg = pcs.backgroundImage || '';
      if (pBgImg && pBgImg !== 'none' && pw <= 48 && ph <= 48) {
        const um = pBgImg.match(/url\(\s*(?:"([^"]+)"|'([^']+)'|([^)\s]+))\s*\)/i);
        const rawUrl = (um && (um[1] || um[2] || um[3]) || '').trim();
        if (rawUrl) {
          if (/^data:image\/svg\+xml/i.test(rawUrl)) {
            if (isDarkSvgDataUri(this, rawUrl) && this._isOnDarkSurface(el, isChromeSelf, surfaceCache)) {
              tokens.push(`${bgTok}-inv`);
            }
            continue;
          }
          if (/\.svg(?:[?#]|$)/i.test(rawUrl) && this._isOnDarkSurface(el, isChromeSelf, surfaceCache)) {
            const absUrl = this._resolveHttpUrl ? this._resolveHttpUrl(rawUrl) : null;
            const cached = absUrl && this._pseudoSvgCache ? this._pseudoSvgCache.get(absUrl) : undefined;
            if (cached === 'dark') {
              tokens.push(`${bgTok}-inv`);
            } else if (cached === undefined && absUrl && this.fetchCss) {
              this._inspectExternalSvgPseudo(el, `${bgTok}-inv`, absUrl);
            }
            continue;
          }
        }
      }

      // Border-drawn pseudo hamburger (`border-top`/`border-bottom`)
      if (pw >= 6 && pw <= 44 && ph >= 3 && ph <= 24 && isBurgerBorderStyle(pcs)) {
        if ((this._isDarkNeutralColor(pcs.borderTopColor) || this._isDarkNeutralColor(pcs.borderBottomColor)) && this._isOnDarkSurface(el, isChromeSelf, surfaceCache)) {
          tokens.push(bdTok);
        }
        continue;
      }

      // Border-drawn rotated L-chevron or CSS triangle (per-side tokens so transparent sides stay transparent!)
      const arrowSides = detectBorderArrowSides(pcs, pw, ph);
      if (arrowSides && this._isOnDarkSurface(el, isChromeSelf, surfaceCache)) {
        for (let s = 0; s < arrowSides.length; s++) tokens.push(`${bgTok}-${arrowSides[s]}`);
      }
    }
    return tokens;
  },

  _inspectExternalSvgPseudo(el, invTok, absUrl) {
    if (!this.fetchCss || !absUrl) return;
    if (!this._probedPseudoSvgs) this._probedPseudoSvgs = new WeakSet();
    if (this._probedPseudoSvgs.has(el)) return;
    this._probedPseudoSvgs.add(el);
    const gen = this._gen;
    Promise.resolve(this.fetchCss(absUrl)).then((text) => {
      if (gen !== this._gen || !this.transformer || !el.isConnected || !text) return;
      const dataUrl = `data:image/svg+xml,${encodeURIComponent(text)}`;
      const isDark = isDarkSvgDataUri(this, dataUrl);
      if (!this._pseudoSvgCache) this._pseudoSvgCache = new Map();
      if (this._pseudoSvgCache.size >= MAX_PSEUDO_SVG_CACHE) {
        const oldest = this._pseudoSvgCache.keys().next().value;
        if (oldest !== undefined) this._pseudoSvgCache.delete(oldest);
      }
      this._pseudoSvgCache.set(absUrl, isDark ? 'dark' : 'other');
      if (isDark) this._markPseudoBar(el, [invTok], false);
    }).catch(() => {});
  },

  _flushPseudoBarBatch(batch, surfaceCache, writes) {
    if (!batch || batch.length === 0) return;
    const live = [];
    for (let i = 0; i < batch.length; i++) {
      const item = batch[i];
      if (item && item.el && item.el.isConnected !== false) live.push(item);
    }
    if (live.length === 0) return;
    for (let i = 0; i < live.length; i++) live[i].el.removeAttribute('data-dl-pseudo-bar');
    const results = new Array(live.length);
    try {
      for (let i = 0; i < live.length; i++) {
        const item = live[i];
        results[i] = this._readPseudoBarTokens(item.el, item.isChromeSelf, surfaceCache, item.isSelectedTab, writes);
      }
    } finally {
      for (let i = 0; i < live.length; i++) {
        if (live[i].el.isConnected !== false) live[i].el.setAttribute('data-dl-pseudo-bar', live[i].prevAttr);
      }
    }
    for (let i = 0; i < live.length; i++) {
      if (live[i].el.isConnected === false) continue;
      const tokens = results[i];
      if (tokens && tokens.join(' ') !== live[i].prevAttr) {
        markUiPseudo(this, writes, live[i].el, tokens, true);
      }
    }
  },

  _inspectPseudoBars(el, isChromeSelf, surfaceCache, writes, isSelectedTab = false, pseudoBatch = null) {
    const prevAttr = el.getAttribute && el.getAttribute('data-dl-pseudo-bar');
    if (prevAttr && pseudoBatch) {
      pseudoBatch.push({ el, isChromeSelf, isSelectedTab, prevAttr });
      return;
    }
    if (prevAttr) el.removeAttribute('data-dl-pseudo-bar');
    let tokens = [];
    try {
      tokens = this._readPseudoBarTokens(el, isChromeSelf, surfaceCache, isSelectedTab, writes);
    } finally {
      if (prevAttr) el.setAttribute('data-dl-pseudo-bar', prevAttr);
    }
    if (prevAttr) {
      if (tokens.join(' ') !== prevAttr) markUiPseudo(this, writes, el, tokens, true);
    } else if (tokens.length > 0) {
      markUiPseudo(this, writes, el, tokens, false);
    }
  },
};
