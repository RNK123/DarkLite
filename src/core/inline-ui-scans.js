// Extracted form-check, accent-dot, mask-icon, and dark indicator dot scans
// attached to InlineEngine.prototype via inline-ui-icons.js.

import { parseColor, formatCssColor } from './color-parse.js';
import { relativeLuminance, contrastRatio, rgb255ToOklab, oklabToRgb255Gamut } from './color-math.js';
import { getElCS, getCachedRect, liftMaskIconBg, isRoundedRadius } from './inline-pseudo-icons.js';

const INDICATOR_DOT_SELECTOR =
  '[class*="swatch" i]:empty,[class*="indicator" i]:empty,[class*="circle" i]:empty,' +
  '[class*="rounded-full"],[class*="rounded-circle"],[class*="dot" i],[class*="bullet" i],' +
  '[class*="radio__icon"],[class*="checkbox__icon"],[role="switch"] > span:empty,[class*="thumb" i]:empty,' +
  'div:empty[class*="bg-"],span:empty[class*="bg-"],' +
  'div:empty[style*="background"],span:empty[style*="background"],' +
  'ol[class*="dots"] > li:empty,div:empty[class*="w-["],span:empty[class*="w-["]';
const FORM_CHECK_SELECTOR = '[role="checkbox"],[role="radio"],[role="switch"],[role="menuitemcheckbox"],[role="menuitemradio"],[aria-checked],input[type="checkbox"],input[type="radio"]';
const MASK_ICON_SELECTOR = '[class*="icon" i],[class*="picto" i],[class*="mask-" i],[data-icon],[data-sem="Icon"],i:empty[class]';
const REPEATING_PATTERN_GRAD_RE = /repeating-(?:conic|linear)-gradient\(/i;
const GRAD_COLOR_TOKEN_RE = /rgba?\(\s*[^)]+\)|#[0-9a-f]{3,8}\b/gi;
const FORM_CHECK_ROLES = new Set(['checkbox', 'radio', 'switch', 'menuitemcheckbox', 'menuitemradio']);

export const isFormCheckControl = (el) => {
  if (!el || !el.getAttribute) return false;
  if (el.tagName === 'INPUT') {
    const type = (el.type || el.getAttribute('type') || '').toLowerCase();
    if (type === 'checkbox' || type === 'radio') return true;
  }
  const r = el.getAttribute('role');
  return (!!r && FORM_CHECK_ROLES.has(r.toLowerCase())) || (typeof el.hasAttribute === 'function' && el.hasAttribute('aria-checked'));
};

export const writeUiProp = (self, writes, el, prop, val) => {
  if (writes) writes.push([0, el, prop, val, 'important']);
  else self._writeInlineProp(el, prop, val, 'important');
};

const markUiCheckedDot = (self, el) => {
  if (!self.checkedDots) return;
  if (typeof self.checkedDots.set === 'function') self.checkedDots.set(el, self.sheetGen);
  else self.checkedDots.add(el);
};

function liftDarkSwatchColor(r, g, b, a = 1) {
  const [L, oa, ob] = rgb255ToOklab(r, g, b);
  const C = Math.hypot(oa, ob);
  const targetL = C > 0.04 ? Math.max(L, 0.78) : 0.68;
  const scale = C > 0.04 ? Math.min(2.6, targetL / Math.max(L, 0.18)) : 1;
  const maxC = 0.19;
  const effScale = C * scale > maxC ? (maxC / C) : scale;
  const [nr, ng, nb] = oklabToRgb255Gamut(targetL, oa * effScale, ob * effScale);
  return formatCssColor(nr, ng, nb, a);
}

function liftDarkPatternGradient(bgImg) {
  if (!bgImg || !REPEATING_PATTERN_GRAD_RE.test(bgImg) || /\burl\(/i.test(bgImg)) return null;
  const opaqueStops = [];
  let m;
  GRAD_COLOR_TOKEN_RE.lastIndex = 0;
  while ((m = GRAD_COLOR_TOKEN_RE.exec(bgImg)) !== null) {
    const p = parseColor(m[0]);
    if (!p || p[3] < 0.2) continue;
    const lum = relativeLuminance(p[0], p[1], p[2]);
    if (lum >= 0.14) return null; // Already has a visible bright stop
    opaqueStops.push({ start: m.index, end: m.index + m[0].length, p, lum });
  }
  if (opaqueStops.length === 0) return null;
  let minLum = opaqueStops[0].lum;
  let maxLum = minLum;
  for (let i = 1; i < opaqueStops.length; i++) {
    if (opaqueStops[i].lum < minLum) minLum = opaqueStops[i].lum;
    if (opaqueStops[i].lum > maxLum) maxLum = opaqueStops[i].lum;
  }
  const hasMultipleTones = (maxLum - minLum) > 0.004;
  let out = '';
  let last = 0;
  let changed = false;
  for (let i = 0; i < opaqueStops.length; i++) {
    const s = opaqueStops[i];
    if (hasMultipleTones && s.lum <= minLum + 0.002) continue;
    out += bgImg.slice(last, s.start) + liftDarkSwatchColor(s.p[0], s.p[1], s.p[2], s.p[3]);
    last = s.end;
    changed = true;
  }
  if (!changed) return null;
  return out + bgImg.slice(last);
}

export const inlineUiScanMethods = {
  _scanFormCheckControls(scope, visited, surfaceCache, writes, rectCache = null) {
    if (!scope) return;
    const deadline = performance.now() + 2.5;
    const list = isFormCheckControl(scope) ? [scope] : [];
    if (typeof scope.querySelectorAll === 'function') {
      const found = scope.querySelectorAll(FORM_CHECK_SELECTOR);
      const lim = Math.min(found.length, 200);
      for (let i = 0; i < lim; i++) list.push(found[i]);
    }
    for (let i = 0; i < list.length; i++) {
      if ((i & 7) === 7 && performance.now() >= deadline) break;
      const el = list[i];
      if (!el || !el.isConnected || visited.has(el) || !el.getBoundingClientRect || !isFormCheckControl(el)) continue;
      const rect = getCachedRect(el, rectCache);
      if (!(rect && rect.width > 0 && rect.height > 0 && rect.width <= 64 && rect.height <= 64)) continue;
      visited.add(el);
      this._ensureFormCheckVisibility(el, surfaceCache, writes);
    }
  },

  _scanMaskIcons(scope, visited, surfaceCache, writes, rectCache = null) {
    if (!scope || typeof scope.querySelectorAll !== 'function') return;
    const deadline = performance.now() + 2.5;
    let checks = 0;
    const nodes = scope.querySelectorAll(MASK_ICON_SELECTOR);
    for (let i = 0; i < nodes.length; i++) {
      if (checks >= 120 || ((i & 7) === 7 && performance.now() >= deadline)) break;
      const el = nodes[i];
      if (!el || visited.has(el)) continue;
      if (el.childElementCount > 0) continue;
      if (el.textContent && el.textContent.trim().length > 0) continue;
      const tag = el.tagName;
      if (tag === 'IMG' || tag === 'SVG' || tag === 'INPUT' || tag === 'HR' || tag === 'BR') continue;
      const cs = getElCS(el);
      if (!cs) continue;
      const maskImg = (cs.maskImage || cs.webkitMaskImage || '').toLowerCase();
      if (maskImg && maskImg !== 'none' && maskImg.includes('url(')) {
        checks++;
        const lifted = liftMaskIconBg(this.transformer, cs.backgroundColor);
        if (!lifted) continue;
        if (el.getBoundingClientRect) {
          const rect = getCachedRect(el, rectCache);
          if (!(rect && rect.width > 0 && rect.height > 0 && rect.width <= 64 && rect.height <= 64)) continue;
        }
        if (this._isOnDarkSurface(el, false, surfaceCache)) {
          writeUiProp(this, writes, el, 'background-color', lifted);
          visited.add(el);
        }
        continue;
      }
      if (this.hasCssBgUrl === false) continue;
      const bgImg = cs.backgroundImage || '';
      if (!bgImg || bgImg === 'none' || !bgImg.includes('url(')) continue;
      checks++;
      let w = 24, h = 24;
      if (el.getBoundingClientRect) {
        const rect = getCachedRect(el, rectCache);
        if (!rect) continue;
        w = rect.width;
        h = rect.height;
        if (!(w > 0 && h > 0 && w <= 48 && h <= 48)) continue;
      }
      if (this._inspectBgIconUrl(el, bgImg, w, h, surfaceCache, writes)) visited.add(el);
    }
  },

  _inspectAccentDot(el, surfaceCache, writes, rectCache = null) {
    if (!el || !el.getBoundingClientRect) return false;
    const rect = getCachedRect(el, rectCache);
    if (!rect) return false;
    const w = rect.width;
    const h = rect.height;
    if (w === 0 && h === 0) return false;
    if (this.checkedAccentSpans) this.checkedAccentSpans.set(el, this.sheetGen);
    if (w < 3 || w > 16 || h < 3 || h > 16 || Math.abs(w - h) > 4) return false;
    let cs;
    try { cs = getElCS(el); } catch { return false; }
    if (!cs || cs.visibility === 'hidden' || parseFloat(cs.opacity) <= 0.02) return false;
    if (cs.backgroundImage && cs.backgroundImage !== 'none') return false;
    if (!isRoundedRadius(cs.borderRadius || '')) return false;
    const lifted = this._liftDarkDotBg(cs.backgroundColor);
    if (lifted && this._isOnDarkSurface(el, false, surfaceCache)) {
      writeUiProp(this, writes, el, 'background-color', lifted);
      return true;
    }
    return false;
  },

  _scanDarkIndicatorDots(scope, surfaceCache, writes, deadline, _slice = 0, rectCache = null) {
    if (!scope || typeof scope.querySelectorAll !== 'function') return;
    if (deadline > 0 && performance.now() >= deadline) return;
    const dots = scope.querySelectorAll(INDICATOR_DOT_SELECTOR);
    if (!dots.length) return;
    let dotChecks = 0;
    let rectReads = 0;
    let hitBudget = false;
    const maxIter = Math.min(dots.length, 2000);
    for (let i = 0; i < maxIter; i++) {
      if (dotChecks >= 450 || rectReads >= 600 || (deadline > 0 && (i & 31) === 31 && performance.now() >= deadline)) {
        hitBudget = true;
        break;
      }
      const el = dots[i];
      if (!el || !el.isConnected || el.childElementCount > 0 || (el.firstChild && el.textContent && el.textContent.trim().length > 0)) continue;
      if (this.checkedDots && (typeof this.checkedDots.get === 'function' ? this.checkedDots.get(el) === this.sheetGen : this.checkedDots.has(el))) continue;
      if (isFormCheckControl(el)) continue;
      const tag = el.tagName;
      if (tag === 'IMG' || tag === 'SVG' || tag === 'INPUT' || tag === 'HR' || tag === 'BR') continue;
      const cls = typeof el.className === 'string' ? el.className : '';
      if (cls && (cls.includes('w-full') || cls.includes('h-full') || cls.includes('inset-0') || cls.includes('h-px') || cls.includes('w-px') || cls.includes('blur-'))) continue;
      if (!el.getBoundingClientRect) continue;
      if (!rectCache || !rectCache.has(el)) rectReads++;
      const rect = getCachedRect(el, rectCache);
      if (!rect || (rect.width === 0 && rect.height === 0)) continue;
      if (rect.width < 5 || rect.width > 36 || rect.height < 5 || rect.height > 28) {
        markUiCheckedDot(this, el);
        continue;
      }
      dotChecks++;
      let cs;
      try { cs = getElCS(el); } catch { continue; }
      if (!cs) continue;
      const bgImg = cs.backgroundImage;
      if (bgImg && bgImg !== 'none') {
        markUiCheckedDot(this, el);
        const liftedGrad = liftDarkPatternGradient(bgImg);
        if (liftedGrad && liftedGrad !== bgImg && this._isOnDarkSurface(el, false, surfaceCache)) {
          writeUiProp(this, writes, el, 'background-image', liftedGrad);
        }
        continue;
      }
      if (rect.width > 26 || rect.height > 26 || Math.abs(rect.width - rect.height) > 8) {
        markUiCheckedDot(this, el);
        continue;
      }
      const bg = cs.backgroundColor ? parseColor(cs.backgroundColor.trim()) : null;
      if (!bg || bg[3] < 0.45) continue;
      markUiCheckedDot(this, el);
      const lum = relativeLuminance(bg[0], bg[1], bg[2]);
      const spread = Math.max(bg[0], bg[1], bg[2]) - Math.min(bg[0], bg[1], bg[2]);
      const isChromatic = spread >= 24;
      if (!this._isOnDarkSurface(el, false, surfaceCache)) continue;
      const lowContrast = lum < 0.14 && contrastRatio(bg, this._getDarkSurfaceRgb(el)) < 1.85;
      if (isChromatic) {
        if (!(lum < 0.075 || lowContrast)) continue;
      } else {
        if (!(lum < 0.08 || lowContrast)) continue;
        const isSwitchThumb = (el.parentElement && el.parentElement.getAttribute && el.parentElement.getAttribute('role') === 'switch') || /thumb/i.test(cls);
        const maxNeutral = isSwitchThumb ? 24 : 26;
        const brStr = cs.borderRadius || '';
        const isDotItem = tag === 'LI';
        if ((!isRoundedRadius(brStr) && !isDotItem) || rect.width > maxNeutral || rect.height > maxNeutral || Math.abs(rect.width - rect.height) > 4) continue;
      }
      const targetBg = isChromatic
        ? liftDarkSwatchColor(bg[0], bg[1], bg[2], bg[3])
        : this.transformer.textCss;
      if (targetBg && targetBg !== cs.backgroundColor) {
        writeUiProp(this, writes, el, 'background-color', targetBg);
      }
    }
    if (hitBudget && _slice < 6 && scope.isConnected && typeof setTimeout === 'function') {
      const gen = this._gen;
      const sheetGen = this.sheetGen;
      if (!this._dotScanTimers) this._dotScanTimers = new Set();
      const tid = setTimeout(() => {
        if (this._dotScanTimers) this._dotScanTimers.delete(tid);
        if (this._gen !== gen || !scope.isConnected || !this.transformer) return;
        const contWrites = [];
        const nextCache = this.sheetGen === sheetGen ? surfaceCache : new Map();
        const nextRectCache = this.sheetGen === sheetGen ? rectCache : new Map();
        this._scanDarkIndicatorDots(scope, nextCache, contWrites, performance.now() + 4.5, _slice + 1, nextRectCache);
        for (let j = 0; j < contWrites.length; j++) {
          const w = contWrites[j];
          if (w[0] === 0) this._writeInlineProp(w[1], w[2], w[3], w[4]);
        }
      }, 16);
      this._dotScanTimers.add(tid);
    }
  },

  _ensureFormCheckVisibility(el, surfaceCache, writes) {
    let cs;
    try { cs = getElCS(el); } catch { return; }
    if (!cs || cs.visibility === 'hidden' || parseFloat(cs.opacity) <= 0.02) return;
    const bwTop = parseFloat(cs.borderTopWidth) || 0, bwLeft = parseFloat(cs.borderLeftWidth) || 0;
    const bwRight = parseFloat(cs.borderRightWidth) || 0, bwBottom = parseFloat(cs.borderBottomWidth) || 0;
    const hasBorder = bwTop >= 0.5 || bwLeft >= 0.5 || bwRight >= 0.5 || bwBottom >= 0.5;
    if (el.tagName === 'INPUT') {
      const app = `${cs.appearance || ''} ${cs.webkitAppearance || ''}`.toLowerCase();
      if (!/\bnone\b/.test(app) && !hasBorder) return;
    }
    if (!this._isOnDarkSurface(el, false, surfaceCache)) return;
    const ac = (el.getAttribute && el.getAttribute('aria-checked')) || '', ds = (el.getAttribute && el.getAttribute('data-state')) || '';
    const isChecked = ac === 'true' || ac === 'mixed' || ds === 'checked' || ds === 'indeterminate' ||
      (el.tagName === 'INPUT' && (!!el.checked || !!el.indeterminate));
    const trgb = this.transformer.textRgb || [232, 230, 227];
    const ctrlBorder = `rgba(${Math.round(trgb[0])},${Math.round(trgb[1])},${Math.round(trgb[2])},0.55)`;
    const bg = cs.backgroundColor ? parseColor(cs.backgroundColor.trim()) : null;
    const bgRef = (bg && bg[3] >= 0.5) ? bg : (this.transformer.bgRgb || [24, 26, 27]);
    const bgSpread = bg && bg[3] >= 0.5 ? Math.max(bg[0], bg[1], bg[2]) - Math.min(bg[0], bg[1], bg[2]) : 0;
    const isChromaticChecked = isChecked && bg && bg[3] >= 0.5 && bgSpread >= 24;
    const rawBdColor = bwTop >= 0.5 ? cs.borderTopColor : bwLeft >= 0.5 ? cs.borderLeftColor :
      bwRight >= 0.5 ? cs.borderRightColor : bwBottom >= 0.5 ? cs.borderBottomColor : null;
    const rawBd = rawBdColor ? parseColor(rawBdColor.trim()) : null;
    if (hasBorder && !isChromaticChecked) {
      if (!rawBd || rawBd[3] < 0.25 || contrastRatio(rawBd, bgRef) < 3.0) writeUiProp(this, writes, el, 'border-color', ctrlBorder);
    }
    if (!isChecked) return;
    const bgLum = bg && bg[3] >= 0.5 ? relativeLuminance(bg[0], bg[1], bg[2]) : (this.transformer.bgLum ?? 0.01);
    const fg = cs.color ? parseColor(cs.color.trim()) : null;
    const fgLum = fg && fg[3] >= 0.25 ? relativeLuminance(fg[0], fg[1], fg[2]) : 0.7;
    if (bgLum > 0.45 && fgLum > 0.45) writeUiProp(this, writes, el, 'color', this.transformer.invertedTextCss || '#111315');
    else if (bgLum < 0.14 && fgLum < 0.45) writeUiProp(this, writes, el, 'color', this.transformer.textCss);
    if (bgLum < 0.14) {
      if (bgSpread < 24 && hasBorder) {
        if (!rawBd || rawBd[3] < 0.25 || contrastRatio(rawBd, bgRef) < 3.0) writeUiProp(this, writes, el, 'border-color', this.transformer.textCss);
      }
    }
    // Skip expensive SVG child query when element has no children or no <svg> descendant
    if (el.childElementCount === 0 || typeof el.querySelectorAll !== 'function') return;
    if (typeof el.getElementsByTagName === 'function' && el.getElementsByTagName('svg').length === 0) return;
    let shapes = null;
    try { shapes = el.querySelectorAll('svg path,svg polyline,svg line,svg polygon,svg rect,svg circle'); } catch {}
    const lim = shapes ? Math.min(shapes.length, 12) : 0;
    for (let i = 0; i < lim; i++) {
      const sh = shapes[i];
      if (!sh) continue;
      let scs;
      try { scs = getElCS(sh); } catch { continue; }
      if (!scs) continue;
      for (const prop of ['fill', 'stroke']) {
        const paint = scs[prop];
        if (!paint || paint === 'none' || paint === 'transparent') continue;
        const p = parseColor(paint.trim());
        if (!p || p[3] < 0.25) continue;
        const lum = relativeLuminance(p[0], p[1], p[2]);
        if (bgLum < 0.14 && lum < 0.18) writeUiProp(this, writes, sh, prop, this.transformer.textCss);
        else if (bgLum > 0.45 && lum > 0.45) writeUiProp(this, writes, sh, prop, this.transformer.invertedTextCss || '#111315');
      }
    }
  },
};
