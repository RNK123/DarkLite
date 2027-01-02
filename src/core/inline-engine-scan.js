// DOM scanning, time-sliced queue, and element dispatch extracted from inline-engine.js.

import { COLOR_STYLE_ATTR_RE } from './inline-refs.js';

export const LEGACY_COLOR_TAGS = new Set([
  'BODY', 'TABLE', 'TR', 'TD', 'TH', 'THEAD', 'TBODY', 'TFOOT', 'FONT', 'HR', 'BASEFONT', 'MARQUEE',
]);
export const UI_CHROME_SELECTOR = 'button,a,[role="button"],[role="tab"],[role="menuitem"],[role="option"],[role="switch"],[role="checkbox"],[role="radio"],[role="menuitemcheckbox"],[role="menuitemradio"],input[type="checkbox"],input[type="radio"],summary,label,header,nav,aside';
const INLINE_SELECTOR = '[style],[bgcolor],[text],[color],[fill],[stroke],[flood-color],svg,text,marker,image';
const INLINE_SELECTOR_WITH_IMG = `${INLINE_SELECTOR},img`;
const FRAME_BUDGET_MS = 3.5;

export const inlineScanMethods = {
  /**
   * Enqueue a single element or entire subtree (zero forced layout reads!).
   */
  scanRoot(root) {
    if (!root || typeof root.querySelectorAll !== 'function') return;

    const smart = !!this.smartIcons;
    // Fast single-pass direct-element walk for small ShadowRoots (<= 16 elements):
    // avoids 1x querySelectorAll + redundant scheduleUiIconScan when no UI chrome/media exists!
    if (root.nodeType === 11 && root.children && typeof root.children.length === 'number') {
      const stack = [];
      const top = root.children;
      for (let i = top.length - 1; i >= 0; i--) stack.push(top[i]);
      const collected = [];
      let tooBig = false;
      while (stack.length > 0) {
        const el = stack.pop();
        if (!el || el.nodeType !== 1) continue;
        collected.push(el);
        if (collected.length > 16) { tooBig = true; break; }
        const kids = el.children;
        if (kids && kids.length > 0) {
          for (let j = kids.length - 1; j >= 0; j--) stack.push(kids[j]);
        }
      }
      if (!tooBig) {
        let hasUiTarget = false;
        for (let i = 0; i < collected.length; i++) {
          const el = collected[i];
          const tag = el.tagName;
          if (tag === 'STYLE' || tag === 'SCRIPT' || tag === 'LINK' || tag === 'META' || tag === 'SLOT') continue;
          if (smart && tag === 'IMG') {
            hasUiTarget = true;
            this.checkImage(el);
            if (el.hasAttribute && el.hasAttribute('style')) this.processElement(el, 'IMG');
            continue;
          }
          const isSvg = tag.charCodeAt(0) >= 97 && el.namespaceURI === 'http://www.w3.org/2000/svg';
          if (isSvg) {
            hasUiTarget = true;
            this.processElement(el, tag);
          } else {
            if ((el.hasAttribute && el.hasAttribute('style')) || LEGACY_COLOR_TAGS.has(tag)) {
              this.processElement(el, tag);
            }
            if (!hasUiTarget && (
              tag === 'BUTTON' || tag === 'A' || tag === 'INPUT' || tag === 'SUMMARY' || tag === 'LABEL' ||
              tag === 'HEADER' || tag === 'NAV' || tag === 'ASIDE' || tag === 'SVG' || tag === 'CANVAS' ||
              tag === 'I' || tag === 'SPAN' ||
              (el.hasAttribute && (el.hasAttribute('role') || el.hasAttribute('aria-checked')))
            )) {
              hasUiTarget = true;
            }
          }
        }
        if (hasUiTarget) this.scheduleUiIconScan(root);
        return;
      }
    }

    const els = root.querySelectorAll(smart ? INLINE_SELECTOR_WITH_IMG : INLINE_SELECTOR);
    const n = els.length;
    const handleNode = (el) => {
      if (smart && el.tagName === 'IMG') {
        this.checkImage(el);
        if (el.hasAttribute && el.hasAttribute('style')) this.processElement(el, 'IMG');
        return;
      }
      this.processElement(el);
    };

    // Small page (<= 180 inline/SVG nodes): process synchronously (< 1 ms, zero flicker)
    if (n <= 180) {
      for (let i = 0; i < n; i++) handleNode(els[i]);
    } else {
      const deadline = performance.now() + FRAME_BUDGET_MS;
      let i = 0;
      for (; i < n; i++) {
        if ((i & 7) === 0 && performance.now() >= deadline) break;
        handleNode(els[i]);
      }
      for (; i < n; i++) {
        const el = els[i];
        if (smart && el.tagName === 'IMG') {
          this.checkImage(el);
          if (el.hasAttribute && el.hasAttribute('style')) this.enqueue(el);
        } else {
          this.enqueue(el);
        }
      }
    }

    this.scheduleUiIconScan(root);
  },

  /**
   * Synchronously process newly inserted/mutated elements and their inline/SVG subtrees
   * within a tight time budget (default 2.0 ms) to eliminate 1-frame white flashes on
   * dynamically inserted sections; any overflow defers smoothly to the rAF queue.
   */
  processSync(nodes, budgetMs = 2.0, onShadowHost = null) {
    if (!nodes) return 0;
    const list = Array.isArray(nodes) || typeof nodes.length === 'number' ? nodes : [nodes];
    const len = list.length;
    if (len === 0) return 0;

    const deadline = performance.now() + Math.max(0.25, budgetMs);
    const childProbeSelector = this.smartIcons ? `${UI_CHROME_SELECTOR},canvas,i:empty[class]` : 'img,canvas';
    const seen = len > 1 ? new Set() : null;
    const processedRoots = len > 1 ? new Set() : null;
    const parentChromeCache = this.smartIcons && len > 4 ? new Map() : null;
    let lastPar = null;
    let lastParChrome = false;
    let processed = 0;
    let timedOut = false;

    for (let i = 0; i < len; i++) {
      const el = list[i];
      if (!el || el.nodeType !== 1) continue;
      if (timedOut) {
        this.enqueue(el, true);
        continue;
      }
      if (!el.isConnected) continue;
      if (seen) {
        if (seen.has(el)) continue;
        seen.add(el);
      }
      if ((i & 15) === 15 && performance.now() >= deadline) {
        timedOut = true;
        this.enqueue(el, true);
        continue;
      }

      const hasKids = el.firstElementChild !== null;
      const tag = el.tagName;
      this.processElement(el, tag);
      processed++;

      if (onShadowHost) {
        if (el.shadowRoot) onShadowHost(el.shadowRoot, false);
        if (hasKids) onShadowHost(el, true);
      }

      if (tag === 'IMG' && this.smartIcons) {
        this.checkImage(el);
      }

      const isSvgInternal = tag.charCodeAt(0) >= 97 && el.namespaceURI === 'http://www.w3.org/2000/svg' && tag !== 'svg' && tag !== 'image';
      let scheduleUi = !isSvgInternal && (tag === 'IMG' || tag === 'SVG' || tag === 'svg' || tag === 'CANVAS' || (this.smartIcons && tag === 'I' && !hasKids && !!el.getAttribute('class')));
      if (!scheduleUi && !isSvgInternal && this.smartIcons && el.closest) {
        if (tag === 'BUTTON' || tag === 'A' || tag === 'SUMMARY' || tag === 'LABEL' || tag === 'HEADER' || tag === 'NAV') {
          scheduleUi = true;
        } else if (parentChromeCache) {
          const par = el.parentElement;
          if (par) {
            let pc;
            if (par === lastPar) {
              pc = lastParChrome;
            } else {
              pc = parentChromeCache.get(par);
              if (pc === undefined) {
                pc = !!par.closest(UI_CHROME_SELECTOR);
                parentChromeCache.set(par, pc);
              }
              lastPar = par;
              lastParChrome = pc;
            }
            scheduleUi = pc || el.getAttribute('role') === 'button';
          }
        } else {
          scheduleUi = !!el.closest(UI_CHROME_SELECTOR);
        }
      }

      let inCoveredRoot = false;
      if (processedRoots && processedRoots.size > 0) {
        let p = el.parentElement;
        while (p) { if (processedRoots.has(p)) { inCoveredRoot = true; break; } p = p.parentElement; }
      }
      if (hasKids && !inCoveredRoot && typeof el.querySelectorAll === 'function') {
        if (processedRoots) processedRoots.add(el);
        // Single combined query folds <img> when smartIcons is enabled (avoids separate getElementsByTagName('img'))
        const desc = el.querySelectorAll(this.smartIcons && !isSvgInternal ? INLINE_SELECTOR_WITH_IMG : INLINE_SELECTOR);
        let hadSvg = false;
        let hadImg = false;
        for (let j = 0; j < desc.length; j++) {
          const d = desc[j];
          const dt = d.tagName;
          if (this.smartIcons && !isSvgInternal && dt === 'IMG') {
            hadImg = true;
            this.checkImage(d);
            if (!d.hasAttribute || !d.hasAttribute('style')) continue;
          }
          if (seen) { if (seen.has(d)) continue; seen.add(d); }
          if (!hadSvg && (dt === 'svg' || dt === 'SVG')) hadSvg = true;
          if (!timedOut && (j & 31) === 31 && performance.now() >= deadline) timedOut = true;
          if (!timedOut) { this.processElement(d, dt); processed++; }
          else this.enqueue(d);
        }
        if (!scheduleUi && !isSvgInternal) {
          scheduleUi = hadImg || hadSvg ||
            (typeof el.querySelector === 'function' && !!el.querySelector(childProbeSelector)) ||
            (this.hasCssBgUrl === true && el.childElementCount > 0 && (tag === 'DIV' || tag === 'SECTION' || tag === 'ARTICLE' || tag === 'MAIN') && !!el.getAttribute('class'));
        }
      }
      if (scheduleUi) this.scheduleUiIconScan(el);
    }
    if ((this._deferredSwatchEls && this._deferredSwatchEls.size > 0) || (this._deferredThinBarEls && this._deferredThinBarEls.size > 0)) {
      this._scheduleDeferredLayoutFlush();
    }
    if (this.varGraph && this.varGraph.dirty && this.onVarDirty) this.onVarDirty();
    return processed;
  },

  // Element-only fast path for attribute mutations (never rescans descendants/shadows; skips UI scan on non-color styles)
  processAttrSync(nodes, budgetMs = 2.0) {
    if (!nodes) return 0;
    const list = Array.isArray(nodes) || typeof nodes.length === 'number' ? nodes : [nodes];
    const len = list.length;
    if (len === 0) return 0;
    const deadline = performance.now() + Math.max(0.25, budgetMs);
    const seen = len > 1 ? new Set() : null;
    let processed = 0;
    let timedOut = false;
    for (let i = 0; i < len; i++) {
      const el = list[i];
      if (!el || el.nodeType !== 1) continue;
      if (timedOut) { this.enqueue(el, false); continue; }
      if (!el.isConnected) continue;
      if (seen) { if (seen.has(el)) continue; seen.add(el); }
      if ((i & 15) === 15 && performance.now() >= deadline) { timedOut = true; this.enqueue(el, false); continue; }
      const tag = el.tagName;
      const isSvg = el.namespaceURI === 'http://www.w3.org/2000/svg';
      const rawStyle = el.getAttribute ? (el.getAttribute('style') || '') : '';
      const nonColorOnly = !this.origStyles.has(el) && !isSvg && rawStyle !== '' &&
        !COLOR_STYLE_ATTR_RE.test(rawStyle) && !el.hasAttribute('bgcolor') && !el.hasAttribute('color');
      if (!nonColorOnly) { this.processElement(el, tag); processed++; }
      if (tag === 'IMG' && this.smartIcons) this.checkImage(el);
      if (nonColorOnly || (isSvg && tag.charCodeAt(0) >= 97 && tag !== 'svg' && tag !== 'image')) continue;
      const role = el.getAttribute ? (el.getAttribute('role') || '').toLowerCase() : '';
      const isFormCheck = role === 'checkbox' || role === 'radio' || role === 'switch' ||
        role === 'menuitemcheckbox' || role === 'menuitemradio' ||
        (el.hasAttribute && el.hasAttribute('aria-checked')) ||
        (tag === 'INPUT' && (el.type === 'checkbox' || el.type === 'radio'));
      if (tag === 'IMG' || tag === 'SVG' || tag === 'svg' || tag === 'CANVAS' || (this.smartIcons && isFormCheck)) {
        this.scheduleUiIconScan(el, false);
      } else if (this.smartIcons && (tag === 'BUTTON' || tag === 'A' || tag === 'SUMMARY' || tag === 'LABEL' ||
          tag === 'HEADER' || tag === 'NAV' || role === 'button')) {
        this.scheduleUiIconScan(el, true);
      }
    }
    if ((this._deferredSwatchEls && this._deferredSwatchEls.size > 0) || (this._deferredThinBarEls && this._deferredThinBarEls.size > 0)) {
      this._scheduleDeferredLayoutFlush();
    }
    if (this.varGraph && this.varGraph.dirty && this.onVarDirty) this.onVarDirty();
    return processed;
  },

  enqueue(el, includeSubtree = false) {
    if (!el || el.nodeType !== 1) return;
    if (includeSubtree) this.queuedSubtreeSet.add(el);
    if (this.queuedSet.has(el)) return;
    this.queuedSet.add(el);
    this.queue.push(el);
    if (!this.rafId) {
      this.rafId = requestAnimationFrame(() => this._drainQueue());
    }
  },

  _drainQueue() {
    this.rafId = 0;
    const t0 = performance.now();
    let idx = this.queueHead;
    const len = this.queue.length;
    while (idx < len && performance.now() - t0 < FRAME_BUDGET_MS) {
      const el = this.queue[idx];
      this.queue[idx++] = null;
      this.queuedSet.delete(el);
      const deep = this.queuedSubtreeSet.has(el);
      if (deep) this.queuedSubtreeSet.delete(el);
      if (el.isConnected) {
        this.processElement(el);
        if (deep && el.childElementCount > 0) this.scanRoot(el);
      }
    }
    if (idx < len) {
      this.queueHead = idx;
      if (idx > 256 && idx > (len >> 1)) {
        this.queue = this.queue.slice(idx);
        this.queueHead = 0;
      }
      this.rafId = requestAnimationFrame(() => this._drainQueue());
    } else {
      this.queue.length = 0;
      this.queueHead = 0;
    }
    if (this.varGraph && this.varGraph.dirty && this.onVarDirty) {
      this.onVarDirty();
    }
  },

  processElement(el, preTag = null) {
    if (!el || el.nodeType !== 1) return;
    const tag = preTag || el.tagName;
    if (tag === 'STYLE' || tag === 'SCRIPT' || tag === 'LINK' || tag === 'META' || tag === 'HEAD' || tag === 'TITLE') {
      return;
    }

    // Fast HTML check: in HTML documents, standard element `tagName` is always uppercase ('A'..'Z'),
    // whereas SVG tags start with lowercase ('a'..'z'). Eliminates `namespaceURI` C++ crossings on HTML nodes!
    const isSvg = tag.charCodeAt(0) >= 97 && el.namespaceURI === 'http://www.w3.org/2000/svg';

    // 1. Inline `style` attribute (single getAttribute call instead of hasAttribute + getAttribute!)
    const rawStyle = el.getAttribute('style');
    if (rawStyle) {
      this._processInlineStyle(el, false, rawStyle, isSvg);
    }

    // 2. Legacy HTML color attributes (`bgcolor`, `text`, `color` on body/table/td/tr/font/hr)
    if (!isSvg && LEGACY_COLOR_TAGS.has(tag)) {
      this._processLegacyAttrs(el);
    }

    // 3. Inline SVG presentation attributes (`fill` / `stroke`)
    if (isSvg) {
      this._processSvgElement(el);
    }
  },
};
