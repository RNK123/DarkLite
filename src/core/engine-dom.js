// Same-origin srcdoc/about:blank iframe mirroring, MutationObserver, MAIN-world hook
// event handling, and urgent/batch pending flush attached to DarkLiteEngine.prototype.

import { CURTAIN_ID } from './engine-sheet-utils.js';

// Per WHATWG DOM spec, these HTML/SVG tags cannot legally host a ShadowRoot (skips C++ getter crossings!)
export const NON_SHADOW_TAGS = new Set([
  'A', 'BUTTON', 'IMG', 'INPUT', 'LABEL', 'LI', 'UL', 'OL', 'TABLE', 'THEAD', 'TBODY', 'TFOOT',
  'TR', 'TD', 'TH', 'SELECT', 'OPTION', 'OPTGROUP', 'TEXTAREA', 'BR', 'HR', 'STRONG', 'EM', 'B',
  'I', 'SMALL', 'CODE', 'PRE', 'FIGURE', 'FIGCAPTION', 'FORM', 'FIELDSET', 'LEGEND', 'DL', 'DT',
  'DD', 'SVG', 'PATH', 'G', 'RECT', 'CIRCLE', 'LINE', 'POLYGON', 'POLYLINE', 'ELLIPSE', 'TEXT',
  'TSPAN', 'USE', 'DEFS', 'VIDEO', 'AUDIO', 'CANVAS', 'PICTURE', 'SOURCE', 'IFRAME', 'STYLE',
  'SCRIPT', 'LINK', 'META', 'TITLE', 'HEAD', 'TIME', 'ABBR', 'SUP', 'SUB', 'MARK', 'KBD', 'SAMP',
]);

const INTERACTIVE_CONTROL_TAGS = new Set(['BUTTON', 'A', 'LABEL', 'SUMMARY']);
const INTERACTIVE_CHROME_TAGS = new Set(['BUTTON', 'A', 'LABEL', 'SUMMARY', 'HEADER', 'NAV']);
const INTERACTIVE_ROLES = new Set(['button', 'tab', 'radio', 'option', 'menuitem', 'switch']);
const ROOT_THEME_ATTR_LIST = [
  'style', 'class', 'dark', 'theme',
  'data-theme', 'data-color-mode', 'data-bs-theme', 'data-mode',
  'data-color-scheme', 'data-scheme', 'data-appearance', 'data-ui-theme',
  'data-mantine-color-scheme', 'data-mui-color-scheme', 'data-joy-color-scheme',
  'data-chakra-theme', 'data-ag-theme-mode',
];
const VISIBILITY_WATCH_ATTRS = new Set(['open', 'hidden', 'aria-hidden', 'aria-expanded']);
const THEME_WATCH_ATTRS = new Set(ROOT_THEME_ATTR_LIST.slice(1));
const SELECTION_WATCH_ATTRS = new Set([
  'aria-selected', 'aria-current', 'aria-pressed', 'aria-checked',
  'data-state', 'data-active', 'data-selected',
]);
const DARK_PILL_CLASS_RE = /\bbg-(?:black|zinc-9|neutral-9|gray-9|slate-9)\b/;
const NON_ACTIVE_DATA_STATES = new Set([
  'closed', 'inactive', 'off', 'unchecked',
]);
const SUBTREE_OBSERVE_ATTRS = [
  'style', 'bgcolor', 'color', 'fill', 'stroke',
  'href', 'src', 'srcdoc', 'disabled', 'rel', 'media', 'class',
  'data-dl-inv', 'data-dl-dim',
  ...VISIBILITY_WATCH_ATTRS, ...SELECTION_WATCH_ATTRS,
];
const THEME_CLASS_HINT_RE = /(?:dark|light|night|day|theme|mode|scheme|dim|oled|amoled|contrast|skin-|cds--g|invert)/i;
const THEME_STYLE_HINT_RE = /(?:background|color-scheme)/i;

function isInteractiveEl(el, includeChrome) {
  if ((includeChrome ? INTERACTIVE_CHROME_TAGS : INTERACTIVE_CONTROL_TAGS).has(el.tagName)) return true;
  const role = el.getAttribute('role');
  if (role && INTERACTIVE_ROLES.has(role)) return true;
  return el.getAttribute('data-dl-inv-ctrl') === '1';
}

function classChangedThemeToken(oldVal, newVal) {
  if (oldVal === newVal) return false;
  const o = oldVal || '';
  const n = newVal || '';
  if (!THEME_CLASS_HINT_RE.test(o) && !THEME_CLASS_HINT_RE.test(n)) return false;
  const a = o.split(/\s+/).filter(Boolean);
  const b = n.split(/\s+/).filter(Boolean);
  const sa = new Set(a);
  const sb = new Set(b);
  for (let i = 0; i < a.length; i++) {
    if (!sb.has(a[i]) && THEME_CLASS_HINT_RE.test(a[i])) return true;
  }
  for (let i = 0; i < b.length; i++) {
    if (!sa.has(b[i]) && THEME_CLASS_HINT_RE.test(b[i])) return true;
  }
  return false;
}

export const domMethods = {
  // --- Shadow DOM discovery & deduplicated delta sheet sharing ---

  // Fast cold-init DOM scan: 1 native C++ QSA for inline/SVG/img/iframe + ultra-lean shadow-root scan
  // (avoids 5,000x JS `hasAttributes`/`namespaceURI`/`hasAttribute` crossings on large pages!).
  _scanInitialDom(body) {
    if (!body || !this.active || this.mode !== 'dynamic' || !this.inlineEngine) return;
    const root = this.doc.documentElement;
    if (root && root.hasAttribute('style')) this.inlineEngine.processElement(root, 'HTML');
    this.inlineEngine.processElement(body, 'BODY');
    if (body.shadowRoot) this._processShadowRoot(body.shadowRoot);

    const smartIcons = this.inlineEngine.smartIcons;
    const isRealDom = typeof body.children === 'object' && typeof body.getElementsByTagName === 'function';
    let qsaSel = '[style]';
    if (!isRealDom) {
      qsaSel = '[style],[bgcolor],[text],[color],[fill],[stroke],[flood-color],svg,text,marker,image,img,iframe';
    } else {
      if (body.getElementsByTagName('svg').length > 0) {
        qsaSel += ',svg,text,marker,image,[fill],[stroke],[flood-color]';
      }
      if (smartIcons && body.getElementsByTagName('img').length > 0) {
        qsaSel += ',img';
      }
      if (body.getElementsByTagName('iframe').length > 0) {
        qsaSel += ',iframe';
      }
      if (body.getElementsByTagName('table').length > 0 || body.getElementsByTagName('font').length > 0 ||
          body.getElementsByTagName('hr').length > 0 || body.getElementsByTagName('marquee').length > 0) {
        qsaSel += ',[bgcolor],[text],[color]';
      }
    }
    const els = body.querySelectorAll(qsaSel);
    const n = els.length;
    if (n > 0) {
      const useBudget = n > 180;
      const deadline = useBudget ? performance.now() + 3.5 : Infinity;
      let timedOut = false;
      for (let i = 0; i < n; i++) {
        const el = els[i];
        const tag = el.tagName;
        if (tag === 'IFRAME') {
          this._checkIframe(el);
          continue;
        }
        if (tag === 'IMG') {
          if (smartIcons) this.inlineEngine.checkImage(el);
          if (el.hasAttribute('style')) {
            if (!timedOut) this.inlineEngine.processElement(el, 'IMG');
            else this.inlineEngine.enqueue(el);
          }
          continue;
        }
        if (useBudget && !timedOut && (i & 7) === 0 && performance.now() >= deadline) {
          timedOut = true;
        }
        if (!timedOut) this.inlineEngine.processElement(el, tag);
        else this.inlineEngine.enqueue(el);
      }
    }

    // Time-sliced ShadowRoot discovery using live HTMLCollection (skips NON_SHADOW_TAGS + ~2ms sync budget)
    if (typeof body.getElementsByTagName === 'function') {
      const all = body.getElementsByTagName('*');
      const total = all.length;
      if (total > 0) {
        if (total <= 256) {
          for (let i = 0; i < total; i++) {
            const el = all[i];
            if (el && !NON_SHADOW_TAGS.has(el.tagName)) {
              const sr = el.shadowRoot;
              if (sr) this._processShadowRoot(sr);
            }
          }
        } else {
          const scanChunk = (startIdx, budgetMs) => {
            let end = startIdx > 0 ? performance.now() + budgetMs : 0;
            const curLen = all.length;
            for (let i = startIdx; i < curLen; i++) {
              if (i > startIdx && (i & 255) === 0) {
                const now = performance.now();
                if (!end) end = now + budgetMs;
                else if (now >= end) {
                  const nextIdx = i;
                  const schedule = typeof requestAnimationFrame === 'function' ? requestAnimationFrame : (fn) => setTimeout(fn, 0);
                  this._initialShadowScanRaf = schedule(() => {
                    this._initialShadowScanRaf = 0;
                    if (!this.active || this.mode !== 'dynamic') return;
                    scanChunk(nextIdx, 4.0);
                  });
                  return;
                }
              }
              const el = all[i];
              if (el && !NON_SHADOW_TAGS.has(el.tagName)) {
                const sr = el.shadowRoot;
                if (sr) this._processShadowRoot(sr);
              }
            }
          };
          scanChunk(0, 2.0);
        }
      }
    }
  },

  // --- Same-origin `srcdoc` / `about:blank` iframe management ---

  _checkIframe(iframe) {
    if (!iframe || !this.active || this.mode !== 'dynamic') return;
    if (!this.watchedIframes.has(iframe)) {
      this.watchedIframes.add(iframe);
      const gen = this._teardownGen;
      const opts = this._listenerAbort ? { signal: this._listenerAbort.signal } : undefined;
      iframe.addEventListener('load', () => {
        if (gen === this._teardownGen && this.active && this.mode === 'dynamic') this._tryAttachIframe(iframe);
      }, opts);
    }
    this._tryAttachIframe(iframe);
  },

  _unwatchEmptyIframeDoc(iframe) {
    const mo = this.pendingIframeObservers && iframe ? this.pendingIframeObservers.get(iframe) : null;
    if (mo) { try { mo.disconnect(); } catch {} this.pendingIframeObservers.delete(iframe); }
  },

  _isIframeDocWiped(child, curDoc) {
    if (!child || !curDoc) return false;
    if (child._lastDocEl && curDoc.documentElement && child._lastDocEl !== curDoc.documentElement) return true;
    if (child.active && child.mode === 'dynamic') {
      const primary = child.filterSheet || child.baseSheet;
      if (primary) {
        if (typeof primary.replaceSync === 'function' && child.useAdopted) {
          const cur = curDoc.adoptedStyleSheets;
          if (!cur || cur.length === 0) return true;
        } else if (primary.nodeType === 1 && !primary.isConnected) {
          return true;
        }
      }
    }
    return false;
  },

  _pruneDetachedIframes() {
    for (const [f, obs] of this.pendingIframeObservers || []) {
      if (!f.isConnected || this.childEngines.has(f)) { try { obs.disconnect(); } catch {} this.pendingIframeObservers.delete(f); }
    }
    for (const [frame, child] of this.childEngines || []) {
      let staleDoc = false;
      if (frame.isConnected) {
        try {
          const curDoc = frame.contentDocument;
          if (curDoc && (curDoc !== child.doc || this._isIframeDocWiped(child, curDoc))) staleDoc = true;
        } catch {}
      }
      if (!frame.isConnected || staleDoc) {
        try { const cw = child.win; child.destroy(); if (cw) cw.__darkliteStarted = false; } catch {}
        this.childEngines.delete(frame);
        if (staleDoc && this.active && this.mode === 'dynamic') this._tryAttachIframe(frame);
      }
    }
  },

  _watchEmptyIframeDoc(iframe, idoc) {
    if (!iframe || !idoc || !this.pendingIframeObservers || this.pendingIframeObservers.has(iframe) || typeof MutationObserver !== 'function') return;
    if (this.pendingIframeObservers.size > 0) this._pruneDetachedIframes();
    try {
      const mo = new MutationObserver(() => {
        if (!this.active || this.mode !== 'dynamic' || !iframe.isConnected || this.childEngines.has(iframe)) {
          this._unwatchEmptyIframeDoc(iframe);
          return;
        }
        const curDoc = iframe.contentDocument || idoc;
        const hasContent =
          (curDoc.body && (curDoc.body.childElementCount > 0 || (curDoc.body.textContent && curDoc.body.textContent.trim().length > 0))) ||
          (curDoc.styleSheets && curDoc.styleSheets.length > 0);
        if (hasContent) {
          this._unwatchEmptyIframeDoc(iframe);
          this._tryAttachIframe(iframe);
        }
      });
      mo.observe(idoc, { childList: true, subtree: true });
      this.pendingIframeObservers.set(iframe, mo);
    } catch {}
  },

  _tryAttachIframe(iframe) {
    if (!iframe || !iframe.isConnected) return;
    const existing = this.childEngines.get(iframe);
    if (existing) {
      let curDoc = null;
      try { curDoc = iframe.contentDocument; } catch { return; }
      if (curDoc && existing.doc === curDoc && existing.win && existing.win.__darkliteStarted && !this._isIframeDocWiped(existing, curDoc)) return;
      // Reused iframe swapped contentDocument or wiped via document.open()/write(): tear down stale child engine
      try { const cw = existing.win; existing.destroy(); if (cw) cw.__darkliteStarted = false; } catch {}
      this.childEngines.delete(iframe);
    }
    try {
      const iwin = iframe.contentWindow;
      const idoc = iframe.contentDocument;
      if (!iwin || !idoc || iwin === this.win || iwin.__darkliteStarted) return;
      const hasSrcdoc = iframe.hasAttribute('srcdoc');
      const rawSrc = (iframe.getAttribute('src') || '').trim().toLowerCase();
      const srcAttrIsBlank = !rawSrc || rawSrc === 'about:blank' || rawSrc.startsWith('about:blank#') ||
        rawSrc.startsWith('about:blank?') || rawSrc.startsWith('about:srcdoc') || rawSrc.startsWith('javascript:');
      const href = (iwin.location && iwin.location.href) || '';
      const isBlankLike = !href || href === 'about:blank' || href.startsWith('about:srcdoc') || srcAttrIsBlank;
      // Regular http(s) same-origin iframes run their own content script instance
      if (!hasSrcdoc && !isBlankLike) return;
      if (!idoc.documentElement) return;
      const hasContent = hasSrcdoc ||
        (idoc.body && (idoc.body.childElementCount > 0 || (idoc.body.textContent && idoc.body.textContent.trim().length > 0))) ||
        (idoc.styleSheets && idoc.styleSheets.length > 0);
      if (!hasContent) {
        this._watchEmptyIframeDoc(iframe, idoc);
        return;
      }
      this._unwatchEmptyIframeDoc(iframe);
      iwin.__darkliteStarted = true;
      const child = new this.constructor({
        doc: idoc,
        win: iwin,
        host: this.host,
        fetchCss: this.fetchCss,
        cacheCompiledCss: this.cacheCompiledCss,
        probeImage: this.probeImage,
      });
      this.childEngines.set(iframe, child);
      child.applyEarlyCurtain(this.config);
      child.start(this.config);
      child._lastDocEl = idoc.documentElement;
    } catch {
      // Cross-origin iframe -> ignore silently
    }
  },

  // --- MutationObserver & MAIN-world hook event handling ---

  _disconnectObservers() {
    if (this.domObserver) {
      this.domObserver.disconnect();
      this.domObserver = null;
    }
    if (this.rootThemeObserver) {
      this.rootThemeObserver.disconnect();
      this.rootThemeObserver = null;
    }
    this._observedDoc = null;
    this._observedRootEl = null;
    this._observedBodyEl = null;
    if (this.pendingIframeObservers && this.pendingIframeObservers.size > 0) {
      for (const [, mo] of this.pendingIframeObservers) {
        try { mo.disconnect(); } catch {}
      }
      this.pendingIframeObservers.clear();
    }
    if (this.styleTextObserver) {
      this.styleTextObserver.disconnect();
      this.styleTextObserver = null;
    }
    this._observedStyles = new WeakSet();
    if (this._onSubframeResize && this.win && typeof this.win.removeEventListener === 'function') {
      try { this.win.removeEventListener('resize', this._onSubframeResize); } catch {}
      this._onSubframeResize = null;
    }
    if (this._subframeResizeTimer) {
      clearTimeout(this._subframeResizeTimer);
      this._subframeResizeTimer = 0;
    }
  },

  _watchStyleNode(styleEl) {
    if (!styleEl || styleEl.tagName !== 'STYLE' || styleEl.id === CURTAIN_ID || styleEl.__dlOwned) return;
    if (this._observedStyles.has(styleEl)) return;
    this._observedStyles.add(styleEl);
    if (!this.styleTextObserver) {
      this.styleTextObserver = new MutationObserver((muts) => {
        if (!this.active || this.mode !== 'dynamic') return;
        let dirty = false;
        for (let i = 0; i < muts.length; i++) {
          const t = muts[i].target;
          const st = t && t.nodeType === 1 && t.tagName === 'STYLE' ? t : (t && t.parentNode && t.parentNode.tagName === 'STYLE' ? t.parentNode : null);
          if (st && st.id !== CURTAIN_ID && !st.__dlOwned) {
            this.dirtyStyleNodes.add(st);
            if (st.sheet) this.dirtyCssomSheets.add(st.sheet);
            dirty = true;
          }
        }
        if (dirty) {
          this.pendingSheetSync = true;
          this._scheduleUrgentSync();
        }
      });
    }
    this.styleTextObserver.observe(styleEl, { childList: true, characterData: true, subtree: true });
  },

  _rebindRootThemeObserver() {
    if (this.rootThemeObserver) {
      this.rootThemeObserver.disconnect();
      this._observedDoc = null;
      this._observedRootEl = null;
      this._observedBodyEl = null;
    }
    this._ensureRootThemeObserver();
  },

  _ensureRootThemeObserver() {
    if (!this.doc) return;
    if (!this.rootThemeObserver) {
      this.rootThemeObserver = new MutationObserver((muts) => {
        let recheckTheme = false;
        let rootReplaced = false;
        for (let i = 0; i < muts.length; i++) {
          const m = muts[i];
          if (m.type === 'childList') {
            // `document.open()` + `document.write()` replaced `document.documentElement` (e.g. Proton Mail iframes)
            rootReplaced = true;
            recheckTheme = true;
            continue;
          }
          const el = m.target;
          if (m.attributeName === 'class') {
            if (classChangedThemeToken(m.oldValue, el.getAttribute('class') || '')) {
              recheckTheme = true;
            }
          } else if (m.attributeName === 'style') {
            if (!(this.inlineEngine && this.inlineEngine.isSelfStyleMutation(el))) {
              const curStyle = el.getAttribute('style') || '';
              if (THEME_STYLE_HINT_RE.test(curStyle) || THEME_STYLE_HINT_RE.test(m.oldValue || '')) {
                recheckTheme = true;
              }
            }
          } else if (THEME_WATCH_ATTRS.has(m.attributeName)) {
            recheckTheme = true;
          }
        }
        if (rootReplaced) {
          this._rebindRootThemeObserver();
        }
        if (recheckTheme) {
          this._probeDirty = true;
          if (this.status === 'probing') {
            this._tryResolveProbe(false);
          } else if (this.config.autoDetectDark && this.reason !== 'site-forced') {
            this._queueThemeRecheck(true);
          }
        }
      });
    }
    if (this._observedDoc !== this.doc) {
      this._observedDoc = this.doc;
      try {
        // Shallow `childList` on `Document` (zero overhead; fires only if `document.open()/write()` replaces `<html>`)
        this.rootThemeObserver.observe(this.doc, { childList: true });
      } catch {}
    }
    const root = this.doc.documentElement;
    if (root && this._observedRootEl !== root) {
      this._observedRootEl = root;
      this.rootThemeObserver.observe(root, {
        attributes: true,
        attributeOldValue: true,
        attributeFilter: ROOT_THEME_ATTR_LIST,
      });
    }
    const body = this.doc.body;
    if (body && this._observedBodyEl !== body) {
      this._observedBodyEl = body;
      this.rootThemeObserver.observe(body, {
        attributes: true,
        attributeOldValue: true,
        attributeFilter: ROOT_THEME_ATTR_LIST,
      });
    }
  },

  _ensureDomObserver(rootOnly = false) {
    this._ensureRootThemeObserver();
    if (rootOnly) {
      // On `paused-native-dark` SPAs (YouTube/Discord/Twitch/GitHub/ChatGPT):
      // disconnect heavy full-subtree MutationObserver so idle overhead is ZERO!
      if (this.domObserver) {
        this.domObserver.disconnect();
        this.domObserver = null;
      }
      if (this.pendingIframeObservers && this.pendingIframeObservers.size > 0) {
        for (const [, mo] of this.pendingIframeObservers) {
          try { mo.disconnect(); } catch {}
        }
        this.pendingIframeObservers.clear();
      }
      if (this.styleTextObserver) {
        this.styleTextObserver.disconnect();
        this.styleTextObserver = null;
        this._observedStyles = new WeakSet();
      }
      return;
    }
    if (this.domObserver) return;
    // Observe `Document` (not `documentElement`) so mutations survive `document.open()` + `document.write()`
    // replacing `<html>` in-place (e.g. Proton Mail `about:blank` email iframes)!
    const target = this.doc;
    if (!target) return;

    this.domObserver = new MutationObserver((muts) => {
      let recheckTheme = false;
      let sawRemoved = false;
      let uiScanTargets = null;
      let uiControlTargets = null;
      const isProbing = this.status === 'probing';

      for (let i = 0; i < muts.length; i++) {
        const m = muts[i];
        if (m.type === 'attributes') {
          const el = m.target;
          if (isProbing) {
            if (el.tagName === 'LINK' && (m.attributeName === 'href' || m.attributeName === 'disabled' || m.attributeName === 'rel' || m.attributeName === 'media')) {
              if (/\bstylesheet\b/i.test(el.getAttribute('rel') || '')) {
                this._watchStylesheetLink(el);
                recheckTheme = true;
              }
            }
            continue;
          }
          if (!this.active || this.mode !== 'dynamic') continue;
          if ((m.attributeName === 'data-dl-inv' || m.attributeName === 'data-dl-dim') && this.inlineEngine) {
            if (el.getAttribute(m.attributeName) !== '1') {
              const marker = m.attributeName;
              const target = el;
              const ie = this.inlineEngine;
              const gen = this._teardownGen;
              queueMicrotask(() => {
                if (gen !== this._teardownGen || !this.active || this.mode !== 'dynamic') return;
                ie.reapplyStrippedDlMarker(target, marker);
              });
            }
            continue;
          }
          if (m.attributeName === 'style' && this.inlineEngine.isSelfStyleMutation(el)) continue;
          if (m.attributeName === 'style') this.inlineEngine.markExternalStyleMutation(el);
          if (m.attributeName === 'style' || m.attributeName === 'bgcolor' || m.attributeName === 'color' || m.attributeName === 'fill' || m.attributeName === 'stroke') {
            if (this.pendingAttrNodes) this.pendingAttrNodes.push(el);
            else this.pendingInlineNodes.push(el);
          } else if (m.attributeName === 'href' && el.tagName === 'image' && el.namespaceURI === 'http://www.w3.org/2000/svg') {
            if (this.inlineEngine.probedImgs) this.inlineEngine.probedImgs.delete(el);
            if (this.pendingAttrNodes) this.pendingAttrNodes.push(el);
            else this.pendingInlineNodes.push(el);
          } else if ((m.attributeName === 'srcdoc' || m.attributeName === 'src') && el.tagName === 'IFRAME') {
            this._checkIframe(el);
          } else if (m.attributeName === 'src' && el.tagName === 'IMG' && this.inlineEngine) {
            // Re-probe lazy/proxied images whose `src` swaps after placeholder (e.g. Proton Mail)
            const ie = this.inlineEngine;
            if (ie.probedImgs) ie.probedImgs.delete(el);
            if (ie.probedRemoteImgs) ie.probedRemoteImgs.delete(el);
            if (ie.probedBgSvgs) ie.probedBgSvgs.delete(el);
            if (el.getAttribute('data-dl-inv') === '1') el.removeAttribute('data-dl-inv');
            if (typeof ie._dropInvertedRef === 'function') ie._dropInvertedRef(el);
            ie.checkImage(el);
          } else if (el.tagName === 'LINK' && (m.attributeName === 'href' || m.attributeName === 'disabled' || m.attributeName === 'rel' || m.attributeName === 'media')) {
            if (/\bstylesheet\b/i.test(el.getAttribute('rel') || '') && !el.disabled) {
              this._watchStylesheetLink(el);
              const href = el.href || el.getAttribute('href') || '';
              if (href && !el.sheet) this._prefetchRemoteUrl(href, el);
            }
            this.pendingSheetSync = true;
          } else if (
            el !== this.doc.documentElement &&
            el !== this.doc.body &&
            (m.attributeName === 'class' || SELECTION_WATCH_ATTRS.has(m.attributeName) || VISIBILITY_WATCH_ATTRS.has(m.attributeName))
          ) {
            const isSelAttr = SELECTION_WATCH_ATTRS.has(m.attributeName);
            const isVisAttr = VISIBILITY_WATCH_ATTRS.has(m.attributeName);
            if (m.attributeName === 'class' && !isSelAttr && !isVisAttr) {
              // Fast-skip unrelated SPA class toggles: keep the scan only when the
              // target itself is an interactive/inverted control (data-dl-inv-ctrl
              // included via isInteractiveEl) or a dark pill, or when a nearby
              // interactive-tag ancestor/child could scope it (the original
              // ancestor walk below then runs unchanged). The tag-only probe
              // avoids getAttribute('role'/'data-dl-inv-ctrl') churn up the tree.
              const fastCls = typeof el.className === 'string' ? el.className : '';
              const fastPill = fastCls !== '' && fastCls.indexOf('bg-') !== -1 && DARK_PILL_CLASS_RE.test(fastCls);
              if (!fastPill && !isInteractiveEl(el, true)) {
                let nearInteractive = false;
                let anc = el.parentElement;
                for (let d = 0; anc && d < 4; d++, anc = anc.parentElement) {
                  if (INTERACTIVE_CONTROL_TAGS.has(anc.tagName)) { nearInteractive = true; break; }
                  const aRole = anc.getAttribute && anc.getAttribute('role');
                  if (aRole === 'tab' || aRole === 'option' || aRole === 'radio') { nearInteractive = true; break; }
                }
                if (!nearInteractive && el.childElementCount > 0 && el.childElementCount <= 4 && el.children) {
                  for (let k = 0; k < el.children.length; k++) {
                    const ch = el.children[k];
                    if (INTERACTIVE_CONTROL_TAGS.has(ch.tagName)) { nearInteractive = true; break; }
                    const cRole = ch.getAttribute && ch.getAttribute('role');
                    if (cRole === 'tab' || cRole === 'option' || cRole === 'radio') { nearInteractive = true; break; }
                  }
                }
                if (!nearInteractive) continue;
              }
            }
            if (m.attributeName === 'data-state') {
              const ds = (el.getAttribute('data-state') || '').trim().toLowerCase();
              // Radix Tooltip hover states (`delayed-open`, `instant-open`) never toggle selected dark pills
              if (ds === 'delayed-open' || ds === 'instant-open') continue;
              // Closing/deselecting an element that is NOT currently inverted cannot create a new inverted pill
              if (NON_ACTIVE_DATA_STATES.has(ds) && el.getAttribute('data-dl-inv-ctrl') !== '1') {
                const hasInvChild =
                  this.inlineEngine &&
                  this.inlineEngine.invCtrlEls &&
                  this.inlineEngine.invCtrlEls.size > 0 &&
                  el.childElementCount > 0 &&
                  !isInteractiveEl(el, true) &&
                  typeof el.querySelector === 'function' &&
                  !!el.querySelector('[data-dl-inv-ctrl="1"]');
                if (!hasInvChild) continue;
              }
            }
            let scope = null;
            let skipBackdrops = false;
            if (isVisAttr) {
              scope = el;
            } else if (isSelAttr || isInteractiveEl(el, true)) {
              const parent = el.parentElement;
              const role = el.getAttribute('role');
              // Never widen single option/menuitem hover or large list/grid mutations (> 16 siblings)
              // to the parent container (avoids rescanning 799+ listbox options on every mouse move!).
              if (
                parent &&
                parent !== this.doc.body &&
                parent !== this.doc.documentElement &&
                role !== 'option' &&
                role !== 'menuitem' &&
                parent.childElementCount <= 16
              ) {
                scope = parent;
              } else {
                scope = el;
              }
              skipBackdrops = isSelAttr && (m.attributeName !== 'data-state' || (el.getAttribute('data-state') || '').trim().toLowerCase() !== 'open');
            } else {
              // Fast shallow ancestor walk (max 4 levels) — match interactive controls only, never widen to <header>/<nav>!
              let p = el.parentElement;
              for (let depth = 0; p && depth < 4; depth++, p = p.parentElement) {
                if (isInteractiveEl(p, false)) { scope = p; break; }
              }
              // Wrapper item (e.g. `<li class="dotnav-item current"><a class="dotnav-link">...</a></li>`) wrapping an interactive control
              if (!scope && el.childElementCount > 0 && el.childElementCount <= 4 && el.children) {
                for (let k = 0; k < el.children.length; k++) {
                  if (isInteractiveEl(el.children[k], false)) { scope = el; break; }
                }
              }
              skipBackdrops = true;
            }
            if (scope) {
              const elCls = typeof el.className === 'string' ? el.className : '';
              if (
                el.getAttribute('data-dl-inv-ctrl') === '1' ||
                (elCls.indexOf('bg-') !== -1 && DARK_PILL_CLASS_RE.test(elCls))
              ) {
                if (!this.pendingUrgentInvCtrls) this.pendingUrgentInvCtrls = [];
                if (this.pendingUrgentInvCtrls.length < 8) this.pendingUrgentInvCtrls.push(scope);
              }
              if (skipBackdrops) {
                if (!uiControlTargets) uiControlTargets = new Set();
                if (uiControlTargets.size < 8) uiControlTargets.add(scope);
              } else {
                if (!uiScanTargets) uiScanTargets = new Set();
                if (uiScanTargets.size < 8) uiScanTargets.add(scope);
              }
            }
          }
          continue;
        }

        if (isProbing && m.type === 'childList') {
          for (let j = 0; j < m.addedNodes.length; j++) {
            const n = m.addedNodes[j];
            if (n.nodeType !== 1) continue;
            const tag = n.tagName;
            if (tag === 'META' && /^color-scheme$/i.test(n.getAttribute('name') || '')) {
              recheckTheme = true;
            } else if (tag === 'LINK' && /\bstylesheet\b/i.test(n.getAttribute('rel') || '')) {
              this._watchStylesheetLink(n);
              if (n.sheet) recheckTheme = true;
            } else if (tag === 'STYLE') {
              recheckTheme = true;
            } else if (tag === 'HTML') {
              this._rebindRootThemeObserver();
              recheckTheme = true;
            } else if (tag === 'BODY') {
              this._ensureRootThemeObserver();
              recheckTheme = true;
            } else if (this.doc.body && m.target === this.doc.body) {
              recheckTheme = true;
            }
            if (n.childElementCount > 0 && typeof n.querySelectorAll === 'function') {
              const nestedLinks = n.querySelectorAll('link[rel~="stylesheet" i]');
              for (let k = 0; k < nestedLinks.length; k++) {
                this._watchStylesheetLink(nestedLinks[k]);
              }
            }
          }
          continue;
        }

        if (!this.active || this.mode !== 'dynamic') continue;

        if (m.type === 'childList') {
          const parent = m.target;
          if (parent && (parent.tagName === 'STYLE' || parent.tagName === 'style') && parent.id !== CURTAIN_ID && !parent.__dlOwned) {
            this.dirtyStyleNodes.add(parent);
            if (parent.sheet) this.dirtyCssomSheets.add(parent.sheet);
            this.pendingSheetSync = true;
            continue;
          }
          for (let j = 0; j < m.addedNodes.length; j++) {
            const n = m.addedNodes[j];
            if (n.nodeType !== 1) continue;
            if (n.id === CURTAIN_ID || n.__dlOwned) continue;
            const tag = n.tagName;
            if (tag === 'META' && /^color-scheme$/i.test(n.getAttribute('name') || '')) {
              recheckTheme = true;
            } else if (tag === 'STYLE' || tag === 'style') {
              this._watchStyleNode(n);
              this.pendingSheetSync = true;
            } else if (tag === 'LINK') {
              const rel = (n.getAttribute('rel') || '').toLowerCase();
              if (rel.includes('stylesheet')) {
                this.pendingSheetSync = true;
                this._watchStylesheetLink(n);
                const href = n.href || n.getAttribute('href') || '';
                if (href && !n.sheet) this._prefetchRemoteUrl(href, n);
              }
            } else if (tag === 'IFRAME') {
              this._checkIframe(n);
            } else {
              if (tag === 'HTML') {
                this._rebindRootThemeObserver();
                this._initialDomScanned = false;
                this.pendingSheetSync = true;
                if (!uiScanTargets) uiScanTargets = new Set();
                uiScanTargets.add(n);
                if (this._htmlRescanTimer) clearTimeout(this._htmlRescanTimer);
                const gen = this._teardownGen;
                this._htmlRescanTimer = setTimeout(() => {
                  this._htmlRescanTimer = 0;
                  if (gen === this._teardownGen && this.active && this.mode === 'dynamic' && this.doc?.body) this._scheduleUiIconScan(this.doc.body);
                }, 180);
              } else if (tag === 'BODY') {
                this._ensureRootThemeObserver();
                if (!uiScanTargets) uiScanTargets = new Set();
                uiScanTargets.add(n);
              }
              if (tag === 'IMG' && this.inlineEngine) {
                this.inlineEngine.checkImage(n);
              }
              const nCls = typeof n.className === 'string' ? n.className : '';
              if (nCls.indexOf('bg-') !== -1 && DARK_PILL_CLASS_RE.test(nCls)) {
                if (!this.pendingUrgentInvCtrls) this.pendingUrgentInvCtrls = [];
                if (this.pendingUrgentInvCtrls.length < 8) this.pendingUrgentInvCtrls.push(n);
              }
              this.pendingInlineNodes.push(n);
              if (!NON_SHADOW_TAGS.has(tag) && n.shadowRoot) this.pendingShadowRoots.push(n.shadowRoot);
              // Single combined QSA pass for nested <style>, <link rel="stylesheet">, and <iframe>
              if (n.childElementCount > 0 && typeof n.querySelectorAll === 'function') {
                const subSpecial = n.querySelectorAll('style,link[rel~="stylesheet" i],iframe');
                for (let k = 0; k < subSpecial.length; k++) {
                  const sub = subSpecial[k], stag = sub.tagName;
                  if (stag === 'LINK') {
                    this.pendingSheetSync = true;
                    this._watchStylesheetLink(sub);
                    const href = sub.href || sub.getAttribute('href') || '';
                    if (href && !sub.sheet) this._prefetchRemoteUrl(href, sub);
                  } else if (stag === 'STYLE' || stag === 'style') { this.pendingSheetSync = true; this._watchStyleNode(sub); }
                  else if (stag === 'IFRAME') this._checkIframe(sub);
                }
              }
            }
          }
          for (let j = 0; j < m.removedNodes.length; j++) {
            const n = m.removedNodes[j];
            if (n.nodeType === 1 && !n.__dlOwned && n.id !== CURTAIN_ID && (n.tagName === 'STYLE' || n.tagName === 'LINK')) {
              this.pendingSheetSync = true;
            }
          }
          if (m.removedNodes.length > 0) sawRemoved = true;
        }
      }
      if (sawRemoved && ((this.childEngines?.size > 0) || (this.pendingIframeObservers?.size > 0))) this._pruneDetachedIframes();

      if (isProbing && recheckTheme) {
        // Synchronous immediate check inside MutationObserver microtask (0 ms — BEFORE first paint!)
        this._tryResolveProbe(false);
        return;
      }

      if (recheckTheme && this.config.autoDetectDark && this.reason !== 'site-forced') {
        this._probeDirty = true;
        this._queueThemeRecheck(true);
      }

      // Same-origin `about:blank`/`srcdoc` subframes (Intercom/Emotion) don't run `page-hook.js`;
      // detect CSSOM `insertRule()` growth on `<style>` sheets when new DOM arrives in a subframe.
      if (this.isSubframe && !this.pendingSheetSync && this.pendingInlineNodes.length > 0 && this.doc?.styleSheets) {
        const sheets = this.doc.styleSheets;
        for (let si = 0; si < sheets.length; si++) {
          const sh = sheets[si];
          if (!sh || (sh.ownerNode && (sh.ownerNode.__dlOwned || sh.ownerNode.id === CURTAIN_ID))) continue;
          const entry = this.sheetEntries && this.sheetEntries.get(sh);
          if (!entry) { this.pendingSheetSync = true; break; }
          try {
            const rc = sh.cssRules ? sh.cssRules.length : -1;
            if (rc !== -1 && rc !== entry.ruleCount) { this.dirtyCssomSheets.add(sh); this.pendingSheetSync = true; }
          } catch {}
        }
      }

      if (this.pendingSheetSync || this.pendingInlineNodes.length > 0 || (this.pendingAttrNodes && this.pendingAttrNodes.length > 0) ||
          (this.pendingUrgentInvCtrls && this.pendingUrgentInvCtrls.length > 0) || this.pendingShadowRoots.length > 0) {
        this._scheduleUrgentSync();
      }

      if (this.active && this.mode === 'dynamic') {
        if (uiScanTargets) {
          for (const sc of uiScanTargets) {
            this._scheduleUiIconScan(sc, false);
          }
        }
        if (uiControlTargets) {
          for (const sc of uiControlTargets) {
            if (!uiScanTargets || !uiScanTargets.has(sc)) {
              this._scheduleUiIconScan(sc, true);
            }
          }
        }
      }
    });

    this.domObserver.observe(target, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: SUBTREE_OBSERVE_ATTRS,
    });
    if (this.isSubframe && !this._onSubframeResize && this.win && typeof this.win.addEventListener === 'function') {
      this._onSubframeResize = () => {
        if (!this.active || this.mode !== 'dynamic') return;
        if (!this.win || (this.win.innerWidth <= 0 && this.win.innerHeight <= 0)) return;
        clearTimeout(this._subframeResizeTimer);
        this._subframeResizeTimer = setTimeout(() => {
          this._subframeResizeTimer = 0;
          if (this.active && this.mode === 'dynamic' && this.doc && this.doc.body) {
            this._scheduleUiIconScan(this.doc.body);
          }
        }, 60);
      };
      try { this.win.addEventListener('resize', this._onSubframeResize, { passive: true }); } catch {}
    }
  },

  notifyShadowRoot(sr) {
    if (!sr || !this.active || this.mode !== 'dynamic') return;
    this.pendingShadowRoots.push(sr);
    this._scheduleUrgentSync();
  },

  notifyCssom(force = false) {
    if (!this.active || this.mode !== 'dynamic') return;
    if (force) {
      for (const src of this.sheetEntries.keys()) this.dirtyCssomSheets.add(src);
      if (this.shadowRefs && this.shadowRefs.size > 0) {
        for (const ref of this.shadowRefs) {
          const sr = ref.deref();
          if (!sr) {
            this.shadowRefs.delete(ref);
            continue;
          }
          if (!sr.host || !sr.host.isConnected) continue;
          const rec = this.shadowMap.get(sr);
          if (rec && sr.adoptedStyleSheets && sr.adoptedStyleSheets.length > 0) {
            rec.settled = false;
            this.pendingShadowRoots.push(sr);
          }
        }
      }
    }
    this.pendingSheetSync = true;
    this._scheduleUrgentSync();
  },

  notifyAdopted() {
    if (!this.active || this.mode !== 'dynamic' || this._settingAdopted) return;
    this.pendingSheetSync = true;
    this._scheduleUrgentSync();
  },

  _handleHookEvent(e) {
    if (!this.active || this.mode !== 'dynamic') return;
    const d = e && e.detail;
    const tag = typeof d === 'string' ? d : (d && d.t);
    if (!tag) return;
    if (tag === 'shadow' || tag === 'shadow-adopted') {
      if (tag === 'shadow-adopted' && this._settingAdopted) return;
      const path = typeof e.composedPath === 'function' ? e.composedPath() : null;
      const host = (path && path[0]) || e.target;
      const sr = host && host.shadowRoot;
      if (sr) {
        const rec = this.shadowMap.get(sr);
        if (rec) rec.settled = false;
        this.notifyShadowRoot(sr);
      }
    } else if (tag === 'cssom' || tag === 'cssom:force') {
      this.notifyCssom(tag === 'cssom:force' || !!(d && d.force));
    } else if (tag === 'adopted') {
      this.notifyAdopted();
    }
  },

  _scheduleUrgentSync() {
    if (this.urgentMicrotaskQueued) return;
    this.urgentMicrotaskQueued = true;
    queueMicrotask(() => {
      this.urgentMicrotaskQueued = false;
      this._flushPending(true);
    });
  },

  _scheduleBatch() {
    if (this.batchRaf) return;
    this.batchRaf = requestAnimationFrame(() => {
      this.batchRaf = 0;
      this._flushPending(false);
    });
  },

  _flushPending(isUrgent) {
    if (!this.active || this.mode !== 'dynamic') {
      this.pendingSheetSync = false;
      this.pendingInlineNodes.length = 0;
      if (this.pendingAttrNodes) this.pendingAttrNodes.length = 0;
      if (this.pendingUrgentInvCtrls) this.pendingUrgentInvCtrls.length = 0;
      this.pendingShadowRoots.length = 0;
      return;
    }

    const t0 = performance.now();
    let sheetsSynced = false;

    if (this.pendingSheetSync) {
      this.pendingSheetSync = false;
      sheetsSynced = this._syncAllDocumentSheets();
      this._commitAdoptedOrder();
    }

    if (this.pendingShadowRoots.length > 0) {
      const unique = Array.from(new Set(this.pendingShadowRoots.splice(0)));
      const srBudgetEnd = isUrgent ? performance.now() + 2.5 : Infinity;
      for (let i = 0; i < unique.length; i++) {
        if (i === 0 || performance.now() < srBudgetEnd) {
          this._processShadowRoot(unique[i]);
        } else {
          for (let j = i; j < unique.length; j++) this.pendingShadowRoots.push(unique[j]);
          this._scheduleBatch();
          break;
        }
      }
    }

    if (this.pendingInlineNodes.length > 0) {
      const nodes = this.pendingInlineNodes.splice(0);
      const budgetMs = isUrgent ? 1.5 : 3.5;
      this.inlineEngine.processSync(nodes, budgetMs, (target, isSubtree) => {
        if (isSubtree) this._scanShadowSubtree(target);
        else this._processShadowRoot(target);
      });
      if (this.pendingShadowRoots.length > 0) this._scheduleBatch();
    }

    if (this.pendingAttrNodes && this.pendingAttrNodes.length > 0) {
      const attrNodes = this.pendingAttrNodes.splice(0);
      const budgetMs = isUrgent ? 1.5 : 3.5;
      if (typeof this.inlineEngine.processAttrSync === 'function') {
        this.inlineEngine.processAttrSync(attrNodes, budgetMs);
      } else {
        this.inlineEngine.processSync(attrNodes, budgetMs, null);
      }
    }

    this._flushVarSheet();
    if (this.pendingUrgentInvCtrls && this.pendingUrgentInvCtrls.length > 0 && this.inlineEngine && !this._hasActiveVeil()) {
      const urgentInv = this.pendingUrgentInvCtrls.splice(0);
      if (typeof this.inlineEngine.scanInvertedControls === 'function') {
        this.inlineEngine.scanInvertedControls(urgentInv);
      }
    }
    if (sheetsSynced && this._lastSyncMajor !== false) this._scheduleUiIconScan(this.doc.body);
    const updateElapsed = Math.round((performance.now() - t0) * 100) / 100;
    this.metrics.lastUpdateMs = updateElapsed;
    this.metrics.mutationPasses = (this.metrics.mutationPasses || 0) + 1;
    this.metrics.totalUpdateMs = Math.round(((this.metrics.totalUpdateMs || 0) + updateElapsed) * 100) / 100;
    if (updateElapsed > (this.metrics.maxUpdateMs || 0)) this.metrics.maxUpdateMs = updateElapsed;
    if (sheetsSynced) this._recomputeDeltaMetrics();
  },
};
