// Extracted inverted-control helper methods for InlineEngine.

// Shared Xray-safe window/computed-style helpers (Chrome MV3 content scripts & Firefox MV3 Xray views).
import { getElWin } from './inline-pseudo-icons.js';
export { getElWin };

export const INV_CTRL_EXCLUDED_TAGS = new Set([
  'HTML', 'BODY', 'HEADER', 'FOOTER', 'NAV', 'MAIN', 'SECTION', 'ARTICLE', 'ASIDE',
  'FORM', 'TABLE', 'THEAD', 'TBODY', 'TFOOT', 'TR', 'TH', 'PRE', 'CODE',
  'DIALOG', 'UL', 'OL', 'FIGURE', 'IMG', 'VIDEO', 'CANVAS', 'SVG',
]);
export const INV_CTRL_EXCLUDED_ROLES = new Set([
  'dialog', 'alertdialog', 'tooltip', 'menu', 'menubar', 'navigation',
  'banner', 'contentinfo', 'main', 'region', 'complementary', 'status', 'alert',
]);
export const INV_CTRL_EXCLUDED_HINT_RE = /(?:tooltip|popover|toast|snackbar|navbar|topbar|header|footer|hero|banner|modal|dialog|drawer|sidebar|code|prism|hljs|syntax|terminal|console|player|video)/i;
export const AUTO_ARIA_ID_RE =
  /^(?::[rR][0-9a-zA-Z_-]+:|radix-|headlessui-|downshift-|react-select-|react-aria|ariakit-|floating-ui-|cmdk-|mui-|mantine-|chakra-|rc_select_|base-ui-|el-id-|reka-|bits-|combobox-|listbox-)/;
export const INV_NON_COLOR_UTIL_RE =
  /^(?:font-(?:thin|extralight|light|normal|medium|semibold|bold|extrabold|black)|[pm][trblxy]?-(?:\d+(?:\.\d+)?|px|auto)|relative|(?:[^:\s]*:)*(?:before|after):\S+)$/;
export const HAS_COLOR_STYLE_RE = /background|color/i;

export const inlineControlHelperMethods = {
  _isEligibleInvControl(el, vw) {
    if (!el || !el.isConnected || el.nodeType !== 1) return null;
    if (INV_CTRL_EXCLUDED_TAGS.has(el.tagName)) return null;
    if (el.disabled || (el.hasAttribute && (el.hasAttribute('disabled') || el.hasAttribute('readonly') || el.hasAttribute('popover')))) return null;
    if ((el.getAttribute('aria-disabled') || '').trim().toLowerCase() === 'true') return null;
    const ce = el.getAttribute && el.getAttribute('contenteditable');
    if (el.isContentEditable || (ce !== null && ce !== undefined && ce.toLowerCase() !== 'false')) return null;
    const role = (el.getAttribute('role') || '').trim().toLowerCase();
    if (role && INV_CTRL_EXCLUDED_ROLES.has(role)) return null;
    const hint = (typeof el.className === 'string' ? el.className : '') + ' ' + (el.id || '');
    if (hint.trim() && INV_CTRL_EXCLUDED_HINT_RE.test(hint)) return null;
    if (el.hasAttribute && el.hasAttribute('data-side')) {
      const ds = (el.getAttribute('data-state') || '').trim().toLowerCase();
      if (ds === 'delayed-open' || ds === 'instant-open') return null;
    }
    if (el.closest && el.closest('pre,code,[role="tooltip"]')) return null;

    if (!el.getBoundingClientRect) return null;
    const rect = el.getBoundingClientRect();
    if (rect.width === 0 && rect.height === 0) return 'unlaid';
    const maxW = Math.min(680, vw * 0.88);
    if (rect.height < 8 || rect.height > 84 || rect.width < 8 || rect.width > maxW) return null;

    const hasText = !!(el.textContent && el.textContent.trim().length > 0);
    const svgEl = !hasText && el.querySelector ? el.querySelector('svg') : null;
    const hasSvgIcon = !!svgEl;
    const isSolidBadge =
      !hasText &&
      !hasSvgIcon &&
      el.childElementCount === 0 &&
      rect.width <= 32 &&
      rect.height <= 32 &&
      Math.max(rect.width, rect.height) <= Math.min(rect.width, rect.height) * 2.5;
    if (!hasText && !hasSvgIcon && !isSolidBadge) return null;
    if (hasText && (rect.height < 18 || rect.width < 20)) return null;
    if (hasSvgIcon && (rect.height < 10 || rect.width < 10)) return null;

    if (el.querySelector) {
      if (el.querySelector('h1,h2,h3,table,video,pre,code')) return null;
      const imgs = el.querySelectorAll('img');
      for (let i = 0; i < imgs.length; i++) {
        const ir = imgs[i].getBoundingClientRect ? imgs[i].getBoundingClientRect() : null;
        if (ir && (ir.width > 48 || ir.height > 48)) return null;
      }
      let bc = 0;
      const st = el.firstElementChild ? [el.firstElementChild] : [];
      while (st.length > 0) {
        const cur = st.pop(), t = cur.tagName;
        if ((t === 'DIV' || t === 'P' || t === 'SECTION' || t === 'ARTICLE' || t === 'UL' || t === 'LI') && ++bc > 6) return null;
        if (cur.nextElementSibling) st.push(cur.nextElementSibling);
        if (cur.firstElementChild) st.push(cur.firstElementChild);
      }
    }
    return { hasText, hasSvgIcon, isSolidBadge, svgEl };
  },

  _invCtrlInlineColorSig(el) {
    const raw = el.getAttribute('style');
    if (!raw) return '';
    if (raw.indexOf('--') !== -1) return raw;
    if (!HAS_COLOR_STYLE_RE.test(raw)) return '';
    const st = el.style;
    if (!st) return raw;
    const bg = st.backgroundColor || '';
    const bgi = st.backgroundImage || '';
    const col = st.color || '';
    const bc = st.borderColor || '';
    if (!bg && !bgi && !col && !bc) return '';
    return bg + ';' + bgi + ';' + col + ';' + bc;
  },

  _invCtrlSig(el) {
    const cls = typeof el.className === 'string' ? el.className : '';
    let ds = el.getAttribute('data-state') || '';
    if (ds === 'delayed-open' || ds === 'instant-open') ds = 'closed';
    return (
      cls + '|' +
      (el.getAttribute('aria-selected') || '') + '|' +
      (el.getAttribute('aria-current') || '') + '|' +
      (el.getAttribute('aria-pressed') || '') + '|' +
      (el.getAttribute('aria-checked') || '') + '|' +
      ds + '|' +
      (el.getAttribute('data-active') || '') + '|' +
      (el.getAttribute('data-selected') || '') + '|' +
      this._invCtrlInlineColorSig(el)
    );
  },

  _invCtrlPosSelSig(el) {
    const ds = (el.getAttribute('data-state') || '').trim().toLowerCase();
    const posDs = (ds === 'active' || ds === 'on' || ds === 'checked') ? ds : '';
    return (
      (el.getAttribute('aria-selected') === 'true' ? '1' : '0') +
      (el.getAttribute('aria-pressed') === 'true' ? '1' : '0') +
      (el.getAttribute('aria-checked') === 'true' ? '1' : '0') +
      (el.getAttribute('aria-current') || '') + '|' +
      posDs + '|' +
      (el.getAttribute('data-active') === 'true' ? '1' : '0') +
      (el.getAttribute('data-selected') === 'true' ? '1' : '0')
    );
  },

  _invCtrlFgSig(el, cs) {
    const base = (cs && cs.color) || '';
    const hasText = !!(el.textContent && el.textContent.trim().length > 0);
    if (hasText || typeof el.querySelector !== 'function') return base;
    const svg = el.querySelector('svg');
    if (!svg) return base;
    const win = getElWin(el);
    if (!win || typeof win.getComputedStyle !== 'function') return base;
    let svgColor = '';
    try { svgColor = win.getComputedStyle(svg).color || ''; } catch {}
    const shape = typeof svg.querySelector === 'function'
      ? svg.querySelector('path,rect,circle,ellipse,polygon,polyline,line')
      : null;
    if (!shape) return base + '|' + svgColor;
    let sf = '';
    let ss = '';
    try {
      const pcs = win.getComputedStyle(shape);
      sf = pcs.fill || '';
      ss = pcs.stroke || '';
    } catch {}
    return base + '|' + svgColor + '|' + sf + '|' + ss;
  },

  _recordInvCtrlHistory(el, sig, sheetGen, inverted, hasBorder) {
    if (!this.invCtrlHistory) this.invCtrlHistory = new WeakMap();
    let map = this.invCtrlHistory.get(el);
    if (!map) {
      map = new Map();
      this.invCtrlHistory.set(el, map);
    } else if (map.size >= 4 && !map.has(sig)) {
      const firstKey = map.keys().next().value;
      if (firstKey !== undefined) map.delete(firstKey);
    }
    map.set(sig, { sheetGen, inverted, hasBorder: !!hasBorder });
  },

  _hasInvertedAncestor(el, confirmedSet, unmarkedSet = null) {
    let p = el.parentElement;
    while (p && p.nodeType === 1) {
      if (confirmedSet && confirmedSet.has(p)) return true;
      if ((!unmarkedSet || !unmarkedSet.has(p)) && p.getAttribute('data-dl-inv-ctrl') === '1') {
        return true;
      }
      p = p.parentElement;
    }
    return false;
  },

  _findNearestAncestorSurface(el, surfBgCache) {
    let cur = el.parentElement;
    for (let d = 0; cur && cur.nodeType === 1 && d < 8; d++, cur = cur.parentElement) {
      const t = cur.tagName;
      if (t === 'BODY' || t === 'HTML') break;
      let cbg = surfBgCache.get(cur);
      if (cbg === undefined) {
        try {
          const win = getElWin(cur);
          const pcs = win ? win.getComputedStyle(cur) : null;
          cbg = (pcs && pcs.backgroundColor) || '';
        } catch {
          cbg = '';
        }
        surfBgCache.set(cur, cbg);
      }
      if (cbg && cbg !== 'transparent' && cbg !== 'rgba(0, 0, 0, 0)') {
        return { el: cur, bg: cbg };
      }
    }
    return { el: null, bg: '' };
  },

  _hasStyleableId(el) {
    const id = el.id;
    if (!id) return false;
    if (AUTO_ARIA_ID_RE.test(id)) return false;
    if (el.hasAttribute && el.hasAttribute('cmdk-item')) return false;
    return true;
  },

  _getInvCtrlStableKey(el, posSelSig, surf) {
    if (this._hasStyleableId(el) || (el.getAttribute && el.getAttribute('bgcolor') !== null) || this._invCtrlInlineColorSig(el)) return '';
    const cls = typeof el.className === 'string' ? el.className.trim() : '';
    if (!cls) return '';
    const p = el.parentElement;
    const pTag = p ? p.tagName : '';
    const surfBg = surf ? surf.bg : '';
    const needParentCls = surfBg !== '' || !/\bbg-/.test(cls);
    const pCls = needParentCls && p && typeof p.className === 'string' ? p.className : '';
    const gp = needParentCls && p ? p.parentElement : null;
    const gpTag = gp ? gp.tagName : '';
    const gpCls = gp && typeof gp.className === 'string' ? gp.className : '';
    return el.tagName + '|' + cls + '|' + posSelSig + '|' + pTag + '|' + pCls + '|' + gpTag + '|' + gpCls + '|' + surfBg;
  },

  _normalizeInvCtrlClassList(cls) {
    if (!cls || cls.indexOf(' ') === -1) return cls;
    const toks = cls.trim().split(/\s+/);
    if (toks.length < 4) return cls;
    let out = '';
    for (let i = 0; i < toks.length; i++) {
      const t = toks[i];
      if (INV_NON_COLOR_UTIL_RE.test(t)) continue;
      out = out ? out + ' ' + t : t;
    }
    return out;
  },

  _getInvCtrlClassKey(el, posSelSig, bgCss, bgImg, fgCss, info, surf) {
    if (this._hasStyleableId(el) || (el.getAttribute && el.getAttribute('bgcolor') !== null) || this._invCtrlInlineColorSig(el)) return '';
    const rawCls = typeof el.className === 'string' ? el.className : '';
    const cls = this._normalizeInvCtrlClassList(rawCls);
    const p = el.parentElement;
    const pTag = p ? p.tagName : '';
    const surfBg = surf ? surf.bg : '';
    // When sitting directly on transparent ancestors (no card/popover wrapper) and element declares its own `bg-` utility,
    // skip volatile parent hover/text classes (e.g. `text-neutral-500` -> `text-black`) so scroll-spy/tabs hit the cache!
    const needParentCls = surfBg !== '' || !/\bbg-/.test(cls);
    const pCls = needParentCls && p && typeof p.className === 'string' ? p.className : '';
    const gp = needParentCls && p ? p.parentElement : null;
    const gpTag = gp ? gp.tagName : '';
    const gpCls = gp && typeof gp.className === 'string' ? gp.className : '';
    const shapeFlag = (info.hasText ? '1' : '0') + (info.hasSvgIcon ? '1' : '0') + (info.isSolidBadge ? '1' : '0');
    return (
      el.tagName + '|' + cls + '|' + posSelSig + '|' + bgCss + '|' + bgImg + '|' + fgCss + '|' +
      shapeFlag + '|' + pTag + '|' + pCls + '|' + gpTag + '|' + gpCls + '|' + surfBg
    );
  },
};
