// Inline `style` attribute rewriting, legacy HTML color attributes, thin-bar/shadow
// heuristics, and reversible inline property storage attached to InlineEngine.prototype.

import { ALL_ROLE_BITS, PROP_ROLE, ROLE, shadowVarName, isShadowVar } from './constants.js';
import { parseColor } from './color-parse.js';
import { relativeLuminance } from './color-math.js';
import {
  rewriteCssValue,
  rewriteTextShadow,
  transformCustomPropValue,
  mightBeColorVarValue,
} from './css-value.js';
import { getMaterialIconFilter } from './sheet-decl.js';
import { isDarkDestructiveBlend } from './sheet-blend.js';
import { LEGACY_COLOR_TAGS } from './inline-engine.js';
import { COLOR_STYLE_ATTR_RE } from './inline-refs.js';
import { getElCS } from './inline-pseudo-icons.js';

const LEGACY_ATTR_PROPS = [
  ['bgcolor', 'background-color', ROLE.BG],
  ['text', 'color', ROLE.TEXT],
  ['color', 'color', ROLE.TEXT],
];
const INLINE_LONGHAND_TO_SH = new Map([
  ['background-color', 'background'],
  ['background-image', 'background'],
  ['border-top-color', 'border-top'],
  ['border-right-color', 'border-right'],
  ['border-bottom-color', 'border-bottom'],
  ['border-left-color', 'border-left'],
  ['outline-color', 'outline'],
  ['column-rule-color', 'column-rule'],
  ['text-decoration-color', 'text-decoration'],
]);
const NON_BAR_TAGS = new Set([
  'HTML', 'BODY', 'HEADER', 'NAV', 'FOOTER', 'MAIN', 'SECTION', 'ARTICLE', 'ASIDE',
  'TABLE', 'THEAD', 'TBODY', 'TFOOT', 'TR', 'TD', 'TH',
  'IMG', 'VIDEO', 'CANVAS', 'INPUT', 'TEXTAREA', 'SELECT', 'BUTTON', 'FORM', 'HR',
]);
const INLINE_BAR_TAGS = new Set(['SPAN', 'I', 'EM', 'B', 'DIV']);
function parsePx(v) {
  if (!v) return 0;
  const m = v.trim().match(/^(\d*\.?\d+)px$/i);
  return m ? parseFloat(m[1]) : 0;
}
// Geometry/animation/layout inline custom properties (Radix poppers/tooltips, Floating UI, Tailwind transforms/enter/exit)
// that never hold colors when unreferenced by any stylesheet color rule in `varGraph.roles`.
const NON_COLOR_INLINE_VAR_RE =
  /^--(?:radix-|floating-|popper-|anchor-|tw-(?:enter|exit|translate|rotate|skew|scale|space|divide|ring-offset-width|border-spacing|blur|brightness|contrast|grayscale|hue-rotate|invert|saturate|sepia|backdrop-|content|ordinal|slashed|numeric|pan|pinch|scroll)|.*-(?:width|height|size|origin|offset|radius|gap|padding|margin|scale|rotate|translate-[xyz]|opacity|duration|delay|z-index|index|top|left|right|bottom|inset|aspect|columns|rows|spacing|font-size|line-height|letter-spacing))$/i;
const PROP_TO_CAMEL = new Map([
  ['color', 'color'],
  ['background-color', 'backgroundColor'],
  ['background', 'background'],
  ['background-image', 'backgroundImage'],
  ['border-color', 'borderColor'],
  ['border-top-color', 'borderTopColor'],
  ['border-right-color', 'borderRightColor'],
  ['border-bottom-color', 'borderBottomColor'],
  ['border-left-color', 'borderLeftColor'],
  ['outline-color', 'outlineColor'],
  ['text-decoration-color', 'textDecorationColor'],
  ['column-rule-color', 'columnRuleColor'],
  ['caret-color', 'caretColor'],
  ['accent-color', 'accentColor'],
  ['box-shadow', 'boxShadow'],
  ['text-shadow', 'textShadow'],
  ['fill', 'fill'],
  ['stroke', 'stroke'],
  ['filter', 'filter'],
  ['mix-blend-mode', 'mixBlendMode'],
]);

export function applyCachedInlineWrites(el, writes) {
  const st = el.style;
  for (let i = 0; i < writes.length; i++) {
    const w = writes[i];
    if (w[0]) st[w[0]] = w[1];
    else st.setProperty(w[2], w[1], w[3]);
  }
}

function buildCachedInlineWrites(elMap) {
  const writes = [];
  let bt = null, br = null, bb = null, bl = null;
  let allBorderPlain = true;
  for (const [prop, rec] of elMap) {
    if (prop === 'border-top-color') { bt = rec; if (rec.priority) allBorderPlain = false; }
    else if (prop === 'border-right-color') { br = rec; if (rec.priority) allBorderPlain = false; }
    else if (prop === 'border-bottom-color') { bb = rec; if (rec.priority) allBorderPlain = false; }
    else if (prop === 'border-left-color') { bl = rec; if (rec.priority) allBorderPlain = false; }
  }
  const collapseBorder = allBorderPlain && bt && br && bb && bl &&
    bt.written && bt.written === br.written && bt.written === bb.written && bt.written === bl.written;
  if (collapseBorder) {
    writes.push(['borderColor', bt.written, null, '']);
  }
  for (const [prop, rec] of elMap) {
    if (collapseBorder && (prop === 'border-top-color' || prop === 'border-right-color' || prop === 'border-bottom-color' || prop === 'border-left-color')) {
      continue;
    }
    const camel = !rec.priority ? PROP_TO_CAMEL.get(prop) : null;
    if (camel) writes.push([camel, rec.written, null, '']);
    else writes.push([null, rec.written, prop, rec.priority || '']);
  }
  return writes;
}

export const inlineStyleMethods = {
  _processLegacyAttrs(el) {
    const tag = el.tagName;
    if (!LEGACY_COLOR_TAGS.has(tag)) return;
    for (let i = 0; i < LEGACY_ATTR_PROPS.length; i++) {
      const [attr, cssProp, role] = LEGACY_ATTR_PROPS[i];
      if (!el.hasAttribute(attr)) continue;
      if (attr === 'color' && tag !== 'FONT' && tag !== 'HR' && tag !== 'BASEFONT') continue;
      const raw = el.getAttribute(attr);
      if (!raw) continue;
      const existing = el.style && el.style.getPropertyValue(cssProp);
      const origMap = this.origStyles.get(el);
      if (existing && (!origMap || !origMap.has(cssProp))) continue;

      let candidate = raw.trim();
      if (/^[0-9a-f]{3,6}$/i.test(candidate)) candidate = '#' + candidate;
      const out = this.transformer.transformCss(candidate, role);
      if (out) {
        this._writeInlineProp(el, cssProp, out, '');
      }
    }
  },

  _processInlineStyle(el, skipTrackedAdd = false, preRawStyle = undefined, preIsSvg = undefined) {
    const isSvg = preIsSvg !== undefined ? preIsSvg : (el.namespaceURI === 'http://www.w3.org/2000/svg');
    const isMedia = !isSvg && (el.tagName === 'IMG' || el.tagName === 'PICTURE');
    const origMap = this.origStyles.get(el);
    const hasLightZones = (this._hasLightZone || this.invCtrlEls.size > 0 || this.onLightEls.size > 0) && this._hasLiveLightZones();
    let cacheKey = '';
    if (!origMap && !isSvg && !isMedia && !hasLightZones) {
      const rawAttr = preRawStyle !== undefined ? preRawStyle : (el.getAttribute('style') || '');
      if (!rawAttr) return;
      const hit = this._inlineStyleCache.get(rawAttr);
      if (hit !== undefined) {
        if (hit === null) return;
        if (hit.barSafe ? !this._isSmallLegendSwatch(el, el.style) : this._hasElementContent(el)) {
          applyCachedInlineWrites(el, hit.writes);
          this.origStyles.set(el, hit.origMap);
          if (!skipTrackedAdd && !this._inRetheme) {
            this.touchedRefs.add(new WeakRef(el));
            this.stats.inlineTouched++;
          }
          this.lastStyleAttr.set(el, hit.outAttr);
          return;
        }
      } else {
        if (!COLOR_STYLE_ATTR_RE.test(rawAttr)) {
          if (rawAttr.length <= 256 && this._inlineStyleCache.size < 512) {
            this._inlineStyleCache.set(rawAttr, null);
          }
          return;
        }
        if (
          rawAttr.length <= 256 &&
          rawAttr.indexOf('--') === -1 &&
          rawAttr.indexOf('var(') === -1 &&
          this._hasElementContent(el)
        ) {
          cacheKey = rawAttr;
        }
      }
    }

    const style = el.style;
    const len = style ? style.length : 0;
    if (len === 0) return;

    // Single pass to snapshot declared properties AND detect rare flags (eliminates 6 DOM calls per element!)
    const props = new Array(len);
    let hasColorOrVar = false;
    let hasBgClip = false;
    let hasMask = false;
    let hasBgOrShadow = false;
    let hasBgImg = false;
    for (let i = 0; i < len; i++) {
      const p = style[i];
      props[i] = p;
      if (p.charCodeAt(0) === 45 && p.charCodeAt(1) === 45) {
        hasColorOrVar = true;
      } else if (PROP_ROLE.has(p)) {
        hasColorOrVar = true;
        if (p === 'background-color' || p === 'background' || p === 'box-shadow' || p === '-webkit-box-shadow') {
          hasBgOrShadow = true;
        } else if (p === 'background-image') {
          hasBgImg = true;
        }
      } else if (p === 'background-clip' || p === '-webkit-background-clip') {
        hasBgClip = true;
      } else if (p === 'mask-image' || p === '-webkit-mask-image' || p === 'mask' || p === '-webkit-mask') {
        hasMask = true;
      } else if (isMedia && p === 'mix-blend-mode') {
        hasColorOrVar = true;
      }
    }
    if (!hasColorOrVar) {
      if (cacheKey && this._inlineStyleCache.size < 512) this._inlineStyleCache.set(cacheKey, null);
      return;
    }

    const onVarUse = this._onVarUse;
    const opts = this._rwOpts;
    const isTextClip = hasBgClip &&
      (style.getPropertyValue('background-clip') || style.getPropertyValue('-webkit-background-clip') || '').trim().toLowerCase() === 'text';
    const tagLower = isSvg ? el.tagName.toLowerCase() : '';
    const isSvgText = isSvg && (tagLower === 'text' || tagLower === 'tspan');
    const inSvgMaskOrClip = isSvg && !!(el.closest && el.closest('mask,clipPath'));
    const svgRoot = isSvg ? (el.ownerSVGElement || (tagLower === 'svg' ? el : null)) : null;
    if (isSvg && !this._classifySvg && typeof this._ensureSvgMixin === 'function') this._ensureSvgMixin();
    const svgKind = svgRoot ? this._classifySvg(svgRoot) : '';

    let isMaskIcon = false;
    if (!isSvg && hasMask) {
      const maskImg = (
        style.getPropertyValue('mask-image') ||
        style.getPropertyValue('-webkit-mask-image') ||
        style.getPropertyValue('mask') ||
        style.getPropertyValue('-webkit-mask') || ''
      ).trim().toLowerCase();
      if (maskImg && maskImg !== 'none' && maskImg.indexOf('url(') !== -1) {
        isMaskIcon = true;
      }
    }
    const isThinBar = !isSvg && !isMaskIcon && hasBgOrShadow && this._isInlineThinBar(el, style);
    const isSmallSwatch = !isSvg && !isMaskIcon && !isThinBar && (hasBgOrShadow || hasBgImg) && this._isSmallLegendSwatch(el, style);
    const inLightZone = hasLightZones &&
      !!(el.closest && el.closest('[data-dl-on-light="1"],[data-dl-inv-ctrl="1"]'));

    let svgTextHasLightStrokeHalo = false;
    if (isSvgText) {
      const stVal = origMap?.get('stroke')?.value || style.getPropertyValue('stroke') ||
        this.origSvgAttrs.get(el)?.get('stroke')?.orig || el.getAttribute('stroke') || '';
      const sp = stVal ? parseColor(stVal.trim()) : null;
      if (sp && sp[3] > 0.05) {
        const sLum = relativeLuminance(sp[0], sp[1], sp[2]);
        const sSpread = Math.max(sp[0], sp[1], sp[2]) - Math.min(sp[0], sp[1], sp[2]);
        if (sLum > 0.65 && sSpread < 36) svgTextHasLightStrokeHalo = true;
      }
    }
    // Capture element's original inline background RGB so same-color borders (e.g. HTML email
    // bulletproof CTA buttons `background:#008090; border:12px solid #008090`) use ROLE.BG and
    // stay visually seamless instead of turning into a two-tone picture frame!
    let inlineBgRgb = null;
    if (!isSvg && hasBgOrShadow) {
      const rawBg = origMap?.get('background-color')?.value || style.getPropertyValue('background-color') ||
        origMap?.get('background')?.value || style.getPropertyValue('background') || '';
      if (rawBg && rawBg.indexOf('var(') === -1) {
        const bp = parseColor(rawBg.trim());
        if (bp && bp[3] >= 0.85) inlineBgRgb = bp;
      }
    }
    let mutated = false;
    let pendingSh = null;

    for (let i = 0; i < len; i++) {
      const prop = props[i];
      if (prop.charCodeAt(0) === 45 && prop.charCodeAt(1) === 45) {
        if (!isShadowVar(prop) && this.varGraph) {
          const knownMask = this.varGraph.roles.get(prop);
          if (knownMask || !NON_COLOR_INLINE_VAR_RE.test(prop)) {
            const val = style.getPropertyValue(prop).trim();
            if (val && mightBeColorVarValue(val)) {
              const mask = knownMask || (ROLE.BG | ROLE.TEXT | ROLE.BORDER);
              if (this._writeInlineShadowVars(el, prop, val, mask, opts)) {
                mutated = true;
              }
            }
          }
        }
        continue;
      }

      if (isMedia && prop === 'mix-blend-mode') {
        const curVal = style.getPropertyValue(prop);
        const prevRec = origMap ? origMap.get(prop) : undefined;
        if ((!prevRec || prevRec.written !== curVal) && isDarkDestructiveBlend(curVal)) {
          const curPrio = style.getPropertyPriority(prop);
          this._writeInlineProp(el, prop, 'normal', curPrio, curVal, curPrio, true);
          mutated = true;
        }
        continue;
      }

      const role = PROP_ROLE.get(prop);
      if (!role) continue;

      const curVal = style.getPropertyValue(prop);
      if (curVal === '') {
        const sh = INLINE_LONGHAND_TO_SH.get(prop);
        if (sh) {
          if (!pendingSh) pendingSh = new Set();
          pendingSh.add(sh);
        }
        continue;
      }

      const prevRec = origMap ? origMap.get(prop) : undefined;
      if (prevRec && prevRec.written === curVal) continue;

      const curPrio = style.getPropertyPriority(prop);

      if (inSvgMaskOrClip && (prop === 'fill' || prop === 'stroke')) continue;
      if (inLightZone && (prop === 'color' || prop === 'fill' || prop === 'stroke')) continue;

      if (isSvg && (prop === 'fill' || prop === 'stroke') && curVal.indexOf('var(') === -1) {
        const lc = curVal.trim().toLowerCase();
        if (lc === 'none' || lc === 'transparent' || lc === 'currentcolor' || lc.startsWith('url(')) continue;
        const parsed = parseColor(lc);
        if (parsed) {
          const svgRole = this._classifySvgColorRole(el, prop, parsed, svgKind, svgRoot, svgTextHasLightStrokeHalo);
          if (!svgRole) continue;
          const out = svgRole === 'ELEVATED'
            ? this.transformer.elevatedCss
            : this.transformer.transformCss(lc, svgRole);
          if (out && out !== curVal) {
            this._writeInlineProp(el, prop, out, curPrio, curVal, curPrio, true);
            mutated = true;
          }
          continue;
        }
      }

      let effRole = isTextClip && (prop === 'background-image' || prop === 'background' || prop === 'background-color') ? ROLE.TEXT : role;
      if (isSvg && !isSvgText && (prop === 'fill' || prop === 'stop-color' || prop === 'flood-color') && svgRoot && this._isBackdropSvgRoot(svgRoot)) {
        if (curVal.indexOf('color-mix(') !== -1 || this._isTonalBackdropSvg(svgRoot)) {
          if (svgRoot.style && svgRoot.style.getPropertyValue && !svgRoot.style.getPropertyValue('filter')) {
            this._writeInlineProp(svgRoot, 'filter', 'brightness(0.84) contrast(1.02)', '', '', '', true);
          }
          continue;
        }
        effRole = ROLE.BG;
      } else if (isMaskIcon && (prop === 'background-color' || prop === 'background')) {
        effRole = ROLE.TEXT;
      } else if (isThinBar && (prop === 'background-color' || prop === 'background')) {
        const bp = parseColor(curVal.trim());
        if (bp && bp[3] > 0.25) {
          const bLum = relativeLuminance(bp[0], bp[1], bp[2]);
          const bSpread = Math.max(bp[0], bp[1], bp[2]) - Math.min(bp[0], bp[1], bp[2]);
          if (bLum < 0.18 && bSpread < 45) effRole = ROLE.TEXT;
        }
      } else if (isThinBar && (prop === 'box-shadow' || prop === '-webkit-box-shadow') && this._isStackedDarkBarShadow(curVal)) {
        effRole = ROLE.TEXT;
      } else if (isSmallSwatch && (prop === 'background-color' || prop === 'background-image' || prop === 'background')) {
        if (prop === 'background-image' || prop === 'background') {
          if (curVal.indexOf('repeating-') !== -1) effRole = ROLE.TEXT;
        } else {
          const sp = parseColor(curVal.trim());
          if (sp && sp[3] > 0.25 && relativeLuminance(sp[0], sp[1], sp[2]) < 0.35) {
            const bgImg = style.getPropertyValue('background-image') || '';
            effRole = bgImg.indexOf('repeating-') !== -1 ? ROLE.BORDER : ROLE.TEXT;
          }
        }
      }
      if (svgTextHasLightStrokeHalo && prop === 'stroke') {
        effRole = ROLE.BG;
      } else if (svgTextHasLightStrokeHalo && prop === 'fill') {
        const fp = parseColor(curVal.trim());
        if (fp && relativeLuminance(fp[0], fp[1], fp[2]) > 0.72 && (Math.max(fp[0], fp[1], fp[2]) - Math.min(fp[0], fp[1], fp[2])) < 32) {
          effRole = ROLE.BG;
        }
      } else if (inlineBgRgb && effRole === ROLE.BORDER && prop.startsWith('border') && curVal.indexOf('var(') === -1) {
        const bp = parseColor(curVal.trim());
        if (bp && bp[3] >= 0.85 &&
            Math.abs(bp[0] - inlineBgRgb[0]) <= 2 &&
            Math.abs(bp[1] - inlineBgRgb[1]) <= 2 &&
            Math.abs(bp[2] - inlineBgRgb[2]) <= 2) {
          effRole = ROLE.BG;
        }
      }
      if ((prop === 'background-image' || prop === 'background') && (curVal.indexOf('url(') !== -1 || curVal.indexOf('URL(') !== -1)) {
        this.hasInlineBgUrl = true;
      }
      if (this.smartIcons && !isSvg && (prop === 'background-image' || prop === 'background')) {
        const iconFilter = getMaterialIconFilter(curVal);
        const tag = el.tagName;
        const isFormOrOpaque = tag === 'SELECT' || tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'OPTION' || !!inlineBgRgb;
        if (iconFilter && (iconFilter === 'none' || !isFormOrOpaque)) {
          const curFilter = style.getPropertyValue('filter');
          const origFilterRec = origMap ? origMap.get('filter') : undefined;
          if (!curFilter || (origFilterRec && origFilterRec.written === curFilter)) {
            this._writeInlineProp(el, 'filter', iconFilter, curPrio, undefined, undefined, true);
            mutated = true;
          }
        }
      }
      let valOpts = opts;
      if (prop === 'box-shadow' || prop === '-webkit-box-shadow') {
        const tag = el.tagName;
        const skipRim =
          tag === 'IMG' || tag === 'VIDEO' || tag === 'SVG' || tag === 'HEADER' || tag === 'NAV' ||
          tag === 'FOOTER' || tag === 'BUTTON' || tag === 'INPUT' || tag === 'A' ||
          !!(style.getPropertyValue('border-top-style') && style.getPropertyValue('border-top-style') !== 'none' && style.getPropertyValue('border-top-style') !== 'hidden');
        if (skipRim) valOpts = opts ? { ...opts, _hasSolidBorder: true } : { _hasSolidBorder: true };
      }
      const res = prop === 'text-shadow'
        ? rewriteTextShadow(curVal, this.transformer, onVarUse, valOpts)
        : rewriteCssValue(curVal, effRole, this.transformer, onVarUse, valOpts);
      if (res.changed && res.value !== curVal) {
        this._writeInlineProp(el, prop, res.value, curPrio, curVal, curPrio, true);
        mutated = true;
      }
    }

    if (pendingSh) {
      for (const sh of pendingSh) {
        const shVal = style.getPropertyValue(sh);
        if (!shVal || shVal.indexOf('var(') === -1) continue;
        const prevRec = origMap ? origMap.get(sh) : undefined;
        if (prevRec && prevRec.written === shVal) continue;
        const role = PROP_ROLE.get(sh);
        if (!role) continue;
        const effShRole = (isMaskIcon || isTextClip) && sh === 'background' ? ROLE.TEXT : role;
        const shPrio = style.getPropertyPriority(sh);
        const res = rewriteCssValue(shVal, effShRole, this.transformer, onVarUse, opts);
        if (res.changed && res.value !== shVal) {
          const clipPrio = isTextClip && sh === 'background'
            ? (style.getPropertyPriority('background-clip') || style.getPropertyPriority('-webkit-background-clip') || shPrio)
            : '';
          this._writeInlineProp(el, sh, res.value, shPrio, shVal, shPrio, true);
          if (isTextClip && sh === 'background') {
            style.setProperty('-webkit-background-clip', 'text', clipPrio);
            style.setProperty('background-clip', 'text', clipPrio);
          }
          mutated = true;
        }
      }
    }

    if (mutated) {
      const outAttr = el.getAttribute('style') || '';
      this.lastStyleAttr.set(el, outAttr);
      const cacheSafe = cacheKey && !hasBgClip && !hasMask && !isThinBar && !isSmallSwatch && !isMaskIcon && !isTextClip && !inLightZone && !isSvg;
      if (cacheSafe && this._inlineStyleCache.size < 512) {
        const elMap = this.origStyles.get(el);
        if (elMap) {
          elMap._shared = true;
          elMap._rawAttr = cacheKey;
          // `barSafe = true` when original inline bg isn't dark neutral/swatch (< 0.35 lum) & no stacked dark shadow,
          // so future identical elements skip `firstChild`/`childElementCount` checks safely!
          const barSafe = !hasBgOrShadow || (
            (!inlineBgRgb || relativeLuminance(inlineBgRgb[0], inlineBgRgb[1], inlineBgRgb[2]) >= 0.35) &&
            !elMap.has('box-shadow') && !elMap.has('-webkit-box-shadow')
          );
          const writes = buildCachedInlineWrites(elMap);
          this._inlineStyleCache.set(cacheKey, { outAttr, origMap: elMap, barSafe, writes });
        }
      }
    } else if (cacheKey && !hasBgClip && !hasMask && !isThinBar && !isSmallSwatch && !isMaskIcon && !isTextClip && !inLightZone && !isSvg && this._inlineStyleCache.size < 256) {
      this._inlineStyleCache.set(cacheKey, null);
    }
  },

  _hasElementContent(el) {
    const fc = el.firstChild;
    if (fc === null) return false;
    if (fc.nodeType === 3 && fc.data.length > 0 && (fc.data.charCodeAt(0) > 32 || fc.data.trim().length > 0)) return true;
    return el.childElementCount > 0;
  },

  _isSmallLegendSwatch(el, style) {
    if (!el || (el.tagName !== 'DIV' && el.tagName !== 'SPAN')) return false;
    if (el.childElementCount > 0) return false;
    if (el.textContent && el.textContent.trim().length > 0) return false;
    const cls = typeof el.className === 'string' ? el.className : '';
    if (/\bw-[2-6]\b/.test(cls) && /\bh-[2-6]\b/.test(cls)) return true;
    const bgImg = style.getPropertyValue('background-image') || '';
    if (bgImg.indexOf('repeating-') !== -1) {
      const wInline = parsePx(style.getPropertyValue('width'));
      const hInline = parsePx(style.getPropertyValue('height'));
      if (wInline > 0 && hInline > 0) {
        return wInline >= 4 && wInline <= 28 && hInline >= 4 && hInline <= 28;
      }
      if (wInline > 28 || hInline > 28 || (wInline > 0 && wInline < 4) || (hInline > 0 && hInline < 4)) {
        return false;
      }
      // Defer layout-dependent repeating-gradient swatches to post-write batch instead of reading offset* inline.
      if (!this._deferredSwatchEls) this._deferredSwatchEls = new Set();
      if (this._deferredSwatchEls.size < 256) this._deferredSwatchEls.add(el);
      this._scheduleDeferredLayoutFlush();
    }
    return false;
  },

  _isInlineThinBar(el, style) {
    if (!el || NON_BAR_TAGS.has(el.tagName)) return false;
    if (el.childElementCount > 0) return false;
    if (el.textContent && el.textContent.trim().length > 0) return false;

    const wInline = parsePx(style.getPropertyValue('width'));
    const hInline = parsePx(style.getPropertyValue('height'));
    // Fast-path inline dimensions without touching layout!
    if (wInline > 0 && hInline > 0) {
      if (hInline >= 1 && hInline <= 4.5 && wInline >= 4 && wInline <= 44) return true;
      if (wInline >= 1 && wInline <= 4.5 && hInline >= 4 && hInline <= 44) return true;
      return false;
    }
    // Before triggering layout via `offsetWidth`/`offsetHeight`, verify the inline background/shadow is actually dark!
    const bgVal = style.getPropertyValue('background-color') || style.getPropertyValue('background') || '';
    const shVal = style.getPropertyValue('box-shadow') || style.getPropertyValue('-webkit-box-shadow') || '';
    let hasDarkPaint = false;
    if (bgVal) {
      const p = parseColor(bgVal.trim());
      if (p && p[3] >= 0.45) {
        const lum = relativeLuminance(p[0], p[1], p[2]);
        const spread = Math.max(p[0], p[1], p[2]) - Math.min(p[0], p[1], p[2]);
        if (lum < 0.22 && spread < 45) hasDarkPaint = true;
      }
    }
    if (!hasDarkPaint && shVal && shVal !== 'none' && this._isStackedDarkBarShadow(shVal)) {
      hasDarkPaint = true;
    }
    if (!hasDarkPaint) return false;

    // Avoid O(N) interleaved layout thrashing (`offsetWidth`/`offsetHeight` inside the inline style
    // write loop) on non-chrome elements (e.g. chart color swatches / legend indicators).
    if (!el.closest || !el.closest('button,a,[role="button"],summary,label,header,nav')) return false;

    if (wInline > 44 || hInline > 44) return false;
    // Defer layout-dependent thin-bar candidates to post-write batch instead of reading offset* inline.
    if (!this._deferredThinBarEls) this._deferredThinBarEls = new Set();
    if (this._deferredThinBarEls.size < 256) this._deferredThinBarEls.add(el);
    this._scheduleDeferredLayoutFlush();
    return false;
  },

  _scheduleDeferredLayoutFlush() {
    if (this._deferredLayoutRafId) return;
    const sched = typeof requestAnimationFrame === 'function' ? requestAnimationFrame : (fn) => setTimeout(fn, 16);
    this._deferredLayoutRafId = sched(() => {
      this._deferredLayoutRafId = 0;
      this._flushDeferredLayoutCandidates();
    });
  },

  _flushDeferredLayoutCandidates() {
    if (this._deferredLayoutRafId) {
      const cancelFrame = typeof cancelAnimationFrame === 'function' ? cancelAnimationFrame : clearTimeout;
      cancelFrame(this._deferredLayoutRafId);
      this._deferredLayoutRafId = 0;
    }
    const swatches = this._deferredSwatchEls;
    const bars = this._deferredThinBarEls;
    if ((!swatches || swatches.size === 0) && (!bars || bars.size === 0)) return;
    // Pure READ phase: collect dimensions before mutating any styles.
    const toRestore = [];
    if (swatches && swatches.size > 0) {
      for (const el of swatches) {
        if (!el || !el.isConnected) continue;
        const w = el.offsetWidth || 0;
        const h = el.offsetHeight || 0;
        if (w >= 4 && w <= 28 && h >= 4 && h <= 28) toRestore.push([el, 'swatch']);
      }
      swatches.clear();
    }
    if (bars && bars.size > 0) {
      for (const el of bars) {
        if (!el || !el.isConnected) continue;
        const w = el.offsetWidth || 0;
        const h = el.offsetHeight || 0;
        if ((h >= 1 && h <= 4.5 && w >= 4 && w <= 44) || (w >= 1 && w <= 4.5 && h >= 4 && h <= 44)) {
          toRestore.push([el, 'bar']);
        }
      }
      bars.clear();
    }
    // Pure WRITE phase: revert original inline paint on confirmed swatches/thin bars.
    for (let i = 0; i < toRestore.length; i++) {
      const el = toRestore[i][0];
      const kind = toRestore[i][1];
      if (kind === 'swatch') {
        this._revertInlineProp(el, 'background-image');
        this._revertInlineProp(el, 'background');
      } else {
        this._revertInlineProp(el, 'background-color');
        this._revertInlineProp(el, 'background');
        this._revertInlineProp(el, 'box-shadow');
        this._revertInlineProp(el, '-webkit-box-shadow');
      }
    }
  },

  _isStackedDarkBarShadow(val) {
    if (!val || /\binset\b/i.test(val)) return false;
    // Detect zero-blur stacked bar shadows like `0 6px 0 #111, 0 -6px 0 #111` (single-element CSS hamburger)
    const layers = val.split(',');
    let foundDark = false;
    for (let i = 0; i < layers.length; i++) {
      const layer = layers[i].trim();
      if (!layer) continue;
      const nums = layer.match(/(?:^|\s)(-?\d*\.?\d+)(?:px|em|rem)?(?=\s|$)/g);
      if (nums && nums.length >= 3) {
        const blur = Math.abs(parseFloat(nums[2]));
        if (blur > 1) return false;
      }
      const colMatch = layer.match(/(#[0-9a-f]{3,8}|rgba?\([^)]+\)|hsla?\([^)]+\)|\b[a-z]+\b)$/i) ||
        layer.match(/^(#[0-9a-f]{3,8}|rgba?\([^)]+\)|hsla?\([^)]+\))/i);
      if (colMatch) {
        const p = parseColor(colMatch[1].trim());
        if (p && p[3] > 0.25) {
          const lum = relativeLuminance(p[0], p[1], p[2]);
          const spread = Math.max(p[0], p[1], p[2]) - Math.min(p[0], p[1], p[2]);
          if (lum < 0.18 && spread < 45) foundDark = true;
        }
      }
    }
    return foundDark;
  },

  _writeInlineShadowVars(el, prop, rawVal, mask, opts) {
    let wrote = false;
    const style = el.style;
    for (let i = 0; i < ALL_ROLE_BITS.length; i++) {
      const r = ALL_ROLE_BITS[i];
      if ((mask & r) === 0) continue;
      const out = transformCustomPropValue(rawVal, r, this.transformer, null, opts);
      if (out !== null) {
        const sv = shadowVarName(prop, r);
        if (style.getPropertyValue(sv) === out) continue;
        this._writeInlineProp(el, sv, out, '', undefined, undefined, true);
        wrote = true;
      }
    }
    return wrote;
  },

  _writeInlineProp(el, prop, newVal, newPrio, origVal = undefined, origPrio = undefined, deferAttrSync = false) {
    let map = this.origStyles.get(el);
    if (!map) {
      map = new Map();
      this.origStyles.set(el, map);
      if (!this._inRetheme) {
        this.touchedRefs.add(new WeakRef(el));
        this.stats.inlineTouched++;
      }
    } else if (map._shared) {
      const cloned = new Map();
      for (const [k, v] of map) cloned.set(k, { value: v.value, priority: v.priority, written: v.written });
      map = cloned;
      this.origStyles.set(el, map);
    }
    if (!map.has(prop)) {
      map.set(prop, {
        value: origVal !== undefined ? origVal : el.style.getPropertyValue(prop),
        priority: origPrio !== undefined ? origPrio : el.style.getPropertyPriority(prop),
        written: '',
      });
    } else if (origVal !== undefined) {
      const rec = map.get(prop);
      rec.value = origVal;
      rec.priority = origPrio;
    }
    el.style.setProperty(prop, newVal, newPrio);
    map.get(prop).written = el.style.getPropertyValue(prop);
    if (!deferAttrSync) {
      this.lastStyleAttr.set(el, el.getAttribute('style') || '');
    }
  },

  _revertInlineProp(el, prop) {
    const smap = this.origStyles.get(el);
    if (!smap || !smap.has(prop)) return;
    const rec = smap.get(prop);
    if (rec.value) el.style.setProperty(prop, rec.value, rec.priority);
    else el.style.removeProperty(prop);
    smap.delete(prop);
    if (el.getAttribute('style') === '') el.removeAttribute('style');
    this.lastStyleAttr.set(el, el.getAttribute('style') || '');
  },

  _collectInvertBlendTargets(root, out, styleMap = null) {
    if (!root || root.nodeType !== 1) return;
    const check = (node) => {
      if (!node || node.nodeType !== 1) return;
      const tag = node.tagName;
      if (tag === 'IMG' || tag === 'VIDEO' || tag === 'CANVAS') return;
      if (node.getAttribute('data-dl-blend-norm') === '1') return;
      let cs = styleMap ? styleMap.get(node) : undefined;
      if (cs === undefined) {
        try { cs = getElCS(node); } catch { return; }
        if (styleMap && cs) styleMap.set(node, cs);
      }
      if (cs && (cs.mixBlendMode === 'difference' || cs.mixBlendMode === 'exclusion')) out.push(node);
    };
    check(root);
    if (root.firstElementChild) {
      // Bounded iterative BFS: root was checked above, visit at most 23 descendants (24 elements total).
      const queue = [];
      let child = root.firstElementChild;
      while (child && queue.length < 24) {
        queue.push(child);
        child = child.nextElementSibling;
      }
      let head = 0;
      let visited = 1;
      while (head < queue.length && visited < 24) {
        const cur = queue[head++];
        visited++;
        check(cur);
        if (visited < 24) {
          let k = cur.firstElementChild;
          while (k && queue.length < 24) {
            queue.push(k);
            k = k.nextElementSibling;
          }
        }
      }
    } else if (root.childElementCount !== 0 && typeof root.querySelectorAll === 'function') {
      const nodes = root.querySelectorAll('*');
      for (let i = 0; i < Math.min(nodes.length, 24); i++) check(nodes[i]);
    }
  },

  _applyInvertBlendNorm(targets) {
    for (let i = 0; i < targets.length; i++) {
      const node = targets[i];
      if (node && node.getAttribute('data-dl-blend-norm') !== '1') {
        node.setAttribute('data-dl-blend-norm', '1');
        this.blendNormEls.add(new WeakRef(node));
      }
    }
  },

  _normalizeInvertBlend(root) {
    const targets = [];
    this._collectInvertBlendTargets(root, targets);
    if (targets.length > 0) this._applyInvertBlendNorm(targets);
  },

  _pruneDeadRefs() {
    const sets = [
      this.touchedRefs, this.invertedImgs, this.dimmedEls, this.onLightEls,
      this.keepColorEls, this.invCtrlEls, this.pseudoBarEls, this.blendNormEls,
    ];
    for (let i = 0; i < sets.length; i++) {
      const s = sets[i];
      if (!s || s.size === 0) continue;
      for (const ref of s) { if (!ref.deref()) s.delete(ref); }
    }
    this._hasLightZone = this.invCtrlEls.size > 0 || this.onLightEls.size > 0;
  },
};
