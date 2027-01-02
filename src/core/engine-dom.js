// Same-origin srcdoc/about:blank iframe mirroring, MutationObserver, MAIN-world hook
// event handling, and urgent/batch pending flush attached to DarkLiteEngine.prototype.

import { CURTAIN_ID } from './engine-sheet-utils.js';
import { domScanMethods } from './engine-dom-scan.js';
import { iframeMethods } from './engine-iframes.js';
import {
  NON_SHADOW_TAGS,
  INTERACTIVE_CONTROL_TAGS,
  ROOT_THEME_ATTR_LIST,
  VISIBILITY_WATCH_ATTRS,
  THEME_WATCH_ATTRS,
  SELECTION_WATCH_ATTRS,
  DARK_PILL_CLASS_RE,
  NON_ACTIVE_DATA_STATES,
  SUBTREE_OBSERVE_ATTRS,
  THEME_STYLE_HINT_RE,
  isFormCheckEl,
  isInteractiveEl,
  classChangedThemeToken,
} from './engine-dom-constants.js';

export { NON_SHADOW_TAGS };

export const domMethods = {
  // --- Shadow DOM discovery & deduplicated delta sheet sharing ---

  ...domScanMethods,

  // --- Same-origin `srcdoc` / `about:blank` iframe management (extracted to engine-iframes.js) ---
  ...iframeMethods,

  // --- MutationObserver & MAIN-world hook event handling ---

  _disconnectObservers() {
    this._headerGlyphHoverWatch = false;
    this._headerGlyphHoverRaf = 0;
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
          if (m.attributeName === 'style') {
            const ie = this.inlineEngine;
            const curStyle = el.getAttribute('style') || '';
            const saved = ie.lastStyleAttr && ie.lastStyleAttr.get(el);
            if (saved !== undefined && curStyle === saved) continue;
            if (!curStyle && saved === undefined && !(ie.origStyles && ie.origStyles.has(el))) continue;
            ie.markExternalStyleMutation(el);
            this._enqueueAttrNode(el);
          } else if (m.attributeName === 'bgcolor' || m.attributeName === 'color' || m.attributeName === 'fill' || m.attributeName === 'stroke') {
            this._enqueueAttrNode(el);
          } else if (m.attributeName === 'href' && el.tagName === 'image' && el.namespaceURI === 'http://www.w3.org/2000/svg') {
            if (this.inlineEngine.probedImgs) this.inlineEngine.probedImgs.delete(el);
            this._enqueueAttrNode(el);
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
            if (m.attributeName === 'aria-checked' || m.attributeName === 'data-state') {
              if (isFormCheckEl(el)) this._enqueueAttrNode(el);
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
            if (n.nodeType === 1 && !n.__dlOwned && n.id !== CURTAIN_ID) {
              if (n.tagName === 'STYLE' || n.tagName === 'LINK') this.pendingSheetSync = true;
              else if (n.tagName === 'IFRAME' || n.childElementCount > 0 || n.shadowRoot) this._iframesDirty = true;
            }
          }
          if (m.removedNodes.length > 0) sawRemoved = true;
        }
      }
      if (sawRemoved && this._iframesDirty && ((this.childEngines?.size > 0) || (this.pendingIframeObservers?.size > 0))) this._pruneDetachedIframes();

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
    this._ensureHeaderGlyphHoverWatch();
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

  _ensureHeaderGlyphHoverWatch() {
    if (this._headerGlyphHoverWatch || !this.doc || typeof this.doc.addEventListener !== 'function') return;
    this._headerGlyphHoverWatch = true;
    const onInteract = (ev) => {
      if (!this.active || this.mode !== 'dynamic' || !this.inlineEngine || !this.inlineEngine.smartIcons) return;
      const t = ev && ev.target;
      if (!t || t.nodeType !== 1 || typeof t.closest !== 'function') return;
      let chrome = null;
      try { chrome = t.closest('header,nav,aside'); } catch { return; }
      if (!chrome) return;
      if (this._headerGlyphHoverRaf) return;
      const sched = typeof requestAnimationFrame === 'function' ? requestAnimationFrame : (fn) => setTimeout(fn, 16);
      this._headerGlyphHoverRaf = sched(() => {
        this._headerGlyphHoverRaf = 0;
        if (!this.active || this.mode !== 'dynamic' || !this.inlineEngine) return;
        if (typeof this.inlineEngine._refreshHeaderGlyphContrast !== 'function') {
          this.inlineEngine._ensurePostPaintMixins();
          this.inlineEngine._ensureLogoMixin();
        }
        if (typeof this.inlineEngine._refreshHeaderGlyphContrast === 'function') {
          this.inlineEngine._refreshHeaderGlyphContrast(chrome);
        }
      });
    };
    const opts = this._listenerAbort ? { capture: true, passive: true, signal: this._listenerAbort.signal } : { capture: true, passive: true };
    try {
      this.doc.addEventListener('pointerover', onInteract, opts);
      this.doc.addEventListener('focusin', onInteract, opts);
    } catch {
      this.doc.addEventListener('pointerover', onInteract, true);
      this.doc.addEventListener('focusin', onInteract, true);
    }
  },

};
