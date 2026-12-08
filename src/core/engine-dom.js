// Shadow DOM discovery & shared delta sheets, same-origin srcdoc/about:blank iframe mirroring,
// MutationObserver, MAIN-world hook event handling, and urgent/batch pending flush
// attached to DarkLiteEngine.prototype.

import { VarGraph } from './var-graph.js';
import { compileCssomSheet, compileCssText, hashString } from './sheet-engine.js';
import {
  CURTAIN_ID,
  SUPPORTS_ADOPTED,
  isOwnedSheet,
  filterNonOwnedAdopted,
} from './engine-sheet-utils.js';

const SHADOW_CACHE_MAX = 256;
const THEME_WATCH_ATTRS = new Set([
  'class', 'dark', 'theme',
  'data-theme', 'data-color-mode', 'data-bs-theme', 'data-mode',
  'data-color-scheme', 'data-scheme', 'data-appearance', 'data-ui-theme',
  'data-mantine-color-scheme', 'data-mui-color-scheme', 'data-joy-color-scheme',
  'data-chakra-theme', 'data-ag-theme-mode',
]);
const SELECTION_WATCH_ATTRS = new Set([
  'aria-selected', 'aria-current', 'aria-pressed', 'aria-checked',
  'data-state', 'data-active', 'data-selected',
]);
const THEME_CLASS_HINT_RE = /(?:dark|light|night|day|theme|mode|scheme|dim|oled|amoled|contrast|skin-|cds--g|invert)/i;
const THEME_STYLE_HINT_RE = /(?:background|color-scheme)/i;

function classChangedThemeToken(oldVal, newVal) {
  if (oldVal === newVal) return false;
  const a = (oldVal || '').split(/\s+/).filter(Boolean);
  const b = (newVal || '').split(/\s+/).filter(Boolean);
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

  _scanShadowSubtree(rootEl) {
    let el = rootEl.firstElementChild;
    while (el) {
      if (el.shadowRoot) this._processShadowRoot(el.shadowRoot);
      if (el.firstElementChild) this._scanShadowSubtree(el);
      el = el.nextElementSibling;
    }
  },

  _scanShadowRoots(rootEl) {
    if (!rootEl || rootEl.nodeType !== 1) return;
    if (rootEl.shadowRoot) this._processShadowRoot(rootEl.shadowRoot);

    // Fast TreeWalker visiting only elements (no text/comment nodes)
    const walker = this.doc.createTreeWalker(rootEl, NodeFilter.SHOW_ELEMENT);
    let node;
    while ((node = walker.nextNode())) {
      if (node.shadowRoot) {
        this._processShadowRoot(node.shadowRoot);
      }
    }
  },

  _ensureSharedShadowObserver() {
    if (this.sharedShadowObserver) return this.sharedShadowObserver;
    this.sharedShadowObserver = new MutationObserver((muts) => {
      if (!this.active || this.mode !== 'dynamic') return;
      for (let i = 0; i < muts.length; i++) {
        const m = muts[i];
        if (m.type === 'childList') {
          for (let j = 0; j < m.addedNodes.length; j++) {
            const n = m.addedNodes[j];
            if (n.nodeType !== 1) continue;
            if (n.tagName === 'STYLE' || n.tagName === 'LINK') {
              const root = m.target.getRootNode ? m.target.getRootNode() : null;
              if (root && this.shadowMap.has(root)) {
                this.shadowMap.get(root).settled = false;
                this.pendingShadowRoots.push(root);
              }
            } else {
              this.pendingInlineNodes.push(n);
              if (n.shadowRoot) this.pendingShadowRoots.push(n.shadowRoot);
            }
          }
        } else if (m.type === 'attributes' && m.target.nodeType === 1) {
          if (m.attributeName === 'style' && this.inlineEngine.isSelfStyleMutation(m.target)) continue;
          this.pendingInlineNodes.push(m.target);
        }
      }
      this._scheduleUrgentSync();
    });
    return this.sharedShadowObserver;
  },

  _walkShadowElementsFast(container, forceRecompile) {
    let el = container.firstElementChild;
    while (el) {
      const tag = el.tagName;
      if (tag !== 'STYLE' && tag !== 'SCRIPT' && tag !== 'LINK') {
        if (tag === 'IMG') {
          if (this.inlineEngine.smartIcons) this.inlineEngine.checkImage(el);
          if (el.hasAttribute('style')) this.inlineEngine.processElement(el);
        } else if (tag === 'svg') {
          this.inlineEngine.processElement(el);
        } else if (el.hasAttributes()) {
          // Fast skip for class-only / id-only elements (e.g. `<div class="card">` — eliminates 6 DOM calls each!)
          const attrs = el.attributes;
          if (!(attrs.length === 1 && (attrs[0].name === 'class' || attrs[0].name === 'id'))) {
            if (
              el.hasAttribute('style') ||
              el.hasAttribute('bgcolor') ||
              el.hasAttribute('fill') ||
              el.hasAttribute('stroke') ||
              el.hasAttribute('flood-color') ||
              (tag === 'FONT' && el.hasAttribute('color'))
            ) {
              this.inlineEngine.processElement(el);
            }
          }
        }
        if (el.shadowRoot) this._processShadowRoot(el.shadowRoot, forceRecompile);
        if (el.firstElementChild) this._walkShadowElementsFast(el, forceRecompile);
      }
      el = el.nextElementSibling;
    }
  },

  _processShadowRoot(sr, forceRecompile = false) {
    if (!sr || !this.active || this.mode !== 'dynamic') return;

    let rec = this.shadowMap.get(sr);
    if (rec && !forceRecompile && rec.settled) {
      return;
    }
    if (!rec) {
      rec = { attached: [], sheetKeys: '', settled: false, countedReuse: false };
      this.shadowMap.set(sr, rec);
      this.shadowRefs.add(new WeakRef(sr));
      this.metrics.shadowRoots = this.shadowMap.size;
      this._ensureSharedShadowObserver().observe(sr, {
        childList: true, subtree: true, attributes: true, attributeFilter: ['style', 'fill', 'stroke', 'bgcolor'],
      });
    } else if (forceRecompile) {
      rec.countedReuse = false;
    }

    const opts = { smartIcons: this.transformer.theme.smartIcons };
    const toAttach = [];
    const sbSheet = this._getShadowBaseSheet();
    if (sbSheet) toAttach.push(sbSheet);

    const shadowSources = [];
    const srSheets = sr.styleSheets;
    if (srSheets && srSheets.length > 0) {
      for (let i = 0; i < srSheets.length; i++) {
        const s = srSheets[i];
        if (!s.disabled && !(s.ownerNode && s.ownerNode.__dlOwned)) shadowSources.push(s);
      }
    }
    const srAdoptedRef = SUPPORTS_ADOPTED ? sr.adoptedStyleSheets : null;
    const hasExistingAdopted = !!(srAdoptedRef && srAdoptedRef.length > 0);
    if (hasExistingAdopted) {
      for (let i = 0; i < srAdoptedRef.length; i++) {
        const s = srAdoptedRef[i];
        if (!isOwnedSheet(s) && !s.disabled) shadowSources.push(s);
      }
    }

    let sig = '';
    for (let i = 0; i < shadowSources.length; i++) {
      const s = shadowSources[i];
      let rawKey = '';
      let rawText = null;
      if (s.ownerNode && s.ownerNode.tagName === 'STYLE') {
        rawText = s.ownerNode.textContent || '';
        if (rawText === this._lastShadowRaw && this._lastShadowHash) {
          rawKey = this._lastShadowHash;
        } else {
          rawKey = hashString(rawText);
          this._lastShadowRaw = rawText;
          this._lastShadowHash = rawKey;
        }
      } else {
        try {
          const rules = s.cssRules;
          rawKey = `r:${rules.length}:${rules.length ? hashString(rules[0].cssText + rules[rules.length - 1].cssText) : '0'}`;
        } catch {
          continue;
        }
      }

      const cacheKey = this.themeHash + '\0' + rawKey;
      sig = sig ? sig + '|' + cacheKey : cacheKey;

      let deltaSheet = this.shadowDeltaCache.get(cacheKey);
      if (deltaSheet !== undefined) {
        if (deltaSheet) {
          toAttach.push(deltaSheet);
          if (!rec.countedReuse) {
            this.metrics.shadowSheetsReused++;
            rec.countedReuse = true;
          }
        }
        continue;
      }

      const localVars = new VarGraph();
      let compiled = '';
      try {
        if (rawText !== null) {
          compiled = compileCssText(rawText, 1, this.transformer, localVars, opts).css;
        } else {
          compiled = compileCssomSheet(s, 1, this.transformer, localVars, opts).css;
        }
      } catch {}

      for (const [vn, mask] of localVars.roles) {
        this.varGraph.addUse(vn, mask);
      }
      const localVarCss = localVars.emitCss(this.transformer, opts);
      const fullCss = localVarCss ? `${compiled}\n${localVarCss}` : compiled;

      if (this.shadowDeltaCache.size >= SHADOW_CACHE_MAX) {
        this.shadowDeltaCache.delete(this.shadowDeltaCache.keys().next().value);
      }

      if (fullCss && this.useAdopted) {
        deltaSheet = this._makeSheet(fullCss, 'sh');
        this.shadowDeltaCache.set(cacheKey, deltaSheet);
        toAttach.push(deltaSheet);
      } else {
        this.shadowDeltaCache.set(cacheKey, null);
      }
    }

    if (forceRecompile || sig !== rec.sheetKeys) {
      rec.sheetKeys = sig;
      rec.attached = toAttach;
      if (SUPPORTS_ADOPTED && 'adoptedStyleSheets' in sr) {
        const nextAdopted = hasExistingAdopted ? filterNonOwnedAdopted(sr).concat(toAttach) : toAttach;
        this._setAdopted(sr, nextAdopted);
      }
    }
    rec.settled = true;

    this._walkShadowElementsFast(sr, forceRecompile);
  },

  // --- Same-origin `srcdoc` / `about:blank` iframe management ---

  _scanIframes(rootEl) {
    if (!rootEl || !this.active || this.mode !== 'dynamic') return;
    if (rootEl.tagName === 'IFRAME') {
      this._checkIframe(rootEl);
      return;
    }
    if (typeof rootEl.querySelectorAll !== 'function') return;
    const frames = rootEl.querySelectorAll('iframe');
    for (let i = 0; i < frames.length; i++) {
      this._checkIframe(frames[i]);
    }
  },

  _checkIframe(iframe) {
    if (!iframe || !this.active || this.mode !== 'dynamic' || this.childEngines.has(iframe)) return;
    if (!this.watchedIframes.has(iframe)) {
      this.watchedIframes.add(iframe);
      iframe.addEventListener('load', () => {
        if (this.active && this.mode === 'dynamic') this._tryAttachIframe(iframe);
      });
    }
    this._tryAttachIframe(iframe);
  },

  _tryAttachIframe(iframe) {
    if (!iframe || !iframe.isConnected || this.childEngines.has(iframe)) return;
    try {
      const iwin = iframe.contentWindow;
      const idoc = iframe.contentDocument;
      if (!iwin || !idoc || iwin === this.win || iwin.__darkliteStarted) return;
      const hasSrcdoc = iframe.hasAttribute('srcdoc');
      const href = (iwin.location && iwin.location.href) || '';
      const isBlankLike = !href || href === 'about:blank' || href.startsWith('about:srcdoc');
      // Regular http(s) same-origin iframes run their own content script instance
      if (!hasSrcdoc && !isBlankLike) return;
      if (!idoc.documentElement) return;
      const hasContent = hasSrcdoc ||
        (idoc.body && (idoc.body.childElementCount > 0 || (idoc.body.textContent && idoc.body.textContent.trim().length > 0))) ||
        (idoc.styleSheets && idoc.styleSheets.length > 0);
      if (!hasContent) return;
      iwin.__darkliteStarted = true;
      const child = new this.constructor({
        doc: idoc,
        win: iwin,
        fetchCss: this.fetchCss,
        cacheCompiledCss: this.cacheCompiledCss,
      });
      this.childEngines.set(iframe, child);
      child.applyEarlyCurtain(this.config);
      child.start(this.config);
    } catch {
      // Cross-origin iframe -> ignore silently
    }
  },

  // --- MutationObserver & MAIN-world hook event handling ---

  _ensureDomObserver() {
    if (this.domObserver) return;
    // Observe `this.doc` when `documentElement` doesn't exist yet (e.g. Firefox `@run-at document-start` `@inject-into content`)
    const target = this.doc.documentElement || this.doc;
    if (!target) return;

    this.domObserver = new MutationObserver((muts) => {
      let recheckTheme = false;
      let uiScanTargets = null;
      const isProbing = this.status === 'probing';

      for (let i = 0; i < muts.length; i++) {
        const m = muts[i];
        if (m.type === 'attributes') {
          const el = m.target;
          if (el === this.doc.documentElement || el === this.doc.body) {
            if (m.attributeName === 'class') {
              if (classChangedThemeToken(m.oldValue, el.getAttribute('class') || '')) {
                recheckTheme = true;
              }
            } else if (THEME_WATCH_ATTRS.has(m.attributeName)) {
              recheckTheme = true;
            } else if (m.attributeName === 'style' && !(this.inlineEngine && this.inlineEngine.isSelfStyleMutation(el))) {
              const curStyle = el.getAttribute('style') || '';
              if (THEME_STYLE_HINT_RE.test(curStyle) || THEME_STYLE_HINT_RE.test(m.oldValue || '')) {
                recheckTheme = true;
              }
            }
          }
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
          if (m.attributeName === 'style' && this.inlineEngine.isSelfStyleMutation(el)) continue;
          if (m.attributeName === 'style' || m.attributeName === 'bgcolor' || m.attributeName === 'color' || m.attributeName === 'fill' || m.attributeName === 'stroke') {
            this.pendingInlineNodes.push(el);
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
            (m.attributeName === 'class' || SELECTION_WATCH_ATTRS.has(m.attributeName))
          ) {
            // Only schedule UI control/icon scan when a selection attribute changed OR the mutated
            // element is actually an interactive control / UI chrome (avoid rescanning on carousel/timer ticks!)
            const isSelAttr = SELECTION_WATCH_ATTRS.has(m.attributeName);
            let scope = null;
            if (isSelAttr) {
              scope = el.parentElement || el;
            } else if (el.matches && el.matches('button,a,[role="button"],[role="tab"],[role="radio"],[role="option"],[role="menuitem"],[role="switch"],label,summary,header,nav,[data-dl-inv-ctrl="1"]')) {
              scope = el.parentElement || el;
            } else if (el.closest) {
              const anc = el.closest('button,a,[role="button"],[role="tab"],[role="radio"],[role="option"],[role="menuitem"],[role="switch"],label,summary,[data-dl-inv-ctrl="1"]');
              if (anc) scope = anc;
            }
            if (scope) {
              if (!uiScanTargets) uiScanTargets = new Set();
              if (uiScanTargets.size < 8) uiScanTargets.add(scope);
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
            } else if (tag === 'STYLE' || tag === 'BODY') {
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

        if (m.type === 'characterData') {
          const parent = m.target.parentNode;
          if (parent && parent.tagName === 'STYLE' && parent.id !== CURTAIN_ID && !parent.__dlOwned) {
            if (parent.sheet) this.dirtyCssomSheets.add(parent.sheet);
            this.pendingSheetSync = true;
          }
          continue;
        }

        if (m.type === 'childList') {
          const parent = m.target;
          if (parent && parent.tagName === 'STYLE' && parent.id !== CURTAIN_ID && !parent.__dlOwned) {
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
            } else if (tag === 'STYLE') {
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
              if (tag === 'IMG' && this.inlineEngine) {
                this.inlineEngine.checkImage(n);
              }
              this.pendingInlineNodes.push(n);
              if (n.shadowRoot) this.pendingShadowRoots.push(n.shadowRoot);
              // Check if subtree contains <style>/<link>/<iframe> (common in SSR streaming / Next.js / Turbo)
              if (n.childElementCount > 0) {
                const subLinks = n.querySelectorAll('link[rel~="stylesheet" i]');
                if (subLinks.length > 0) {
                  this.pendingSheetSync = true;
                  for (let k = 0; k < subLinks.length; k++) {
                    this._watchStylesheetLink(subLinks[k]);
                    const href = subLinks[k].href || subLinks[k].getAttribute('href') || '';
                    if (href && !subLinks[k].sheet) this._prefetchRemoteUrl(href, subLinks[k]);
                  }
                } else if (n.querySelector('style')) {
                  this.pendingSheetSync = true;
                }
                if (n.querySelector('iframe')) {
                  this._scanIframes(n);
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
        }
      }

      if (isProbing && recheckTheme) {
        // Synchronous immediate check inside MutationObserver microtask (0 ms — BEFORE first paint!)
        this._tryResolveProbe(false);
        return;
      }

      if (recheckTheme && this.config.autoDetectDark && this.reason !== 'site-forced') {
        this._queueThemeRecheck(true);
      }

      if (this.pendingSheetSync || this.pendingInlineNodes.length > 0 || this.pendingShadowRoots.length > 0) {
        // Flush in a coalesced microtask BEFORE browser paints this frame (eliminates 1-frame white flash!)
        this._scheduleUrgentSync();
      }

      if (uiScanTargets && this.active && this.mode === 'dynamic') {
        for (const sc of uiScanTargets) {
          this._scheduleUiIconScan(sc);
        }
      }
    });

    this.domObserver.observe(target, {
      childList: true,
      subtree: true,
      characterData: true,
      attributes: true,
      attributeOldValue: true,
      attributeFilter: [
        'style', 'bgcolor', 'color', 'fill', 'stroke',
        'href', 'disabled', 'rel', 'media',
        'class', 'dark', 'theme',
        'data-theme', 'data-color-mode', 'data-bs-theme', 'data-mode',
        'data-color-scheme', 'data-scheme', 'data-appearance', 'data-ui-theme',
        'data-mantine-color-scheme', 'data-mui-color-scheme', 'data-joy-color-scheme',
        'data-chakra-theme', 'data-ag-theme-mode',
        'aria-selected', 'aria-current', 'aria-pressed', 'aria-checked',
        'data-state', 'data-active', 'data-selected',
      ],
    });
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
    }
    this.pendingSheetSync = true;
    this._scheduleUrgentSync();
  },

  notifyAdopted() {
    if (!this.active || this.mode !== 'dynamic') return;
    this.pendingSheetSync = true;
    this._scheduleUrgentSync();
  },

  _handleHookEvent(e) {
    if (!this.active || this.mode !== 'dynamic') return;
    const d = e && e.detail;
    const tag = typeof d === 'string' ? d : (d && d.t);
    if (!tag) return;
    if (tag === 'shadow' && e.target && e.target.shadowRoot) {
      this.notifyShadowRoot(e.target.shadowRoot);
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
      const budgetMs = isUrgent ? 2.5 : 3.5;
      if (typeof this.inlineEngine.processSync === 'function') {
        this.inlineEngine.processSync(nodes, budgetMs, (target, isSubtree) => {
          if (isSubtree) this._scanShadowSubtree(target);
          else this._processShadowRoot(target);
        });
      } else {
        const seen = new Set();
        const budgetEnd = performance.now() + budgetMs;
        for (let i = 0; i < nodes.length; i++) {
          const n = nodes[i];
          if (!n || !n.isConnected || seen.has(n)) continue;
          seen.add(n);
          if ((isUrgent && i === 0) || performance.now() < budgetEnd) {
            this.inlineEngine.processElement(n);
            if (n.childElementCount > 0) {
              this.inlineEngine.scanRoot(n);
              this._scanShadowSubtree(n);
            }
          } else {
            this.inlineEngine.enqueue(n, n.childElementCount > 0);
            if (n.shadowRoot) this.pendingShadowRoots.push(n.shadowRoot);
          }
        }
      }
      if (this.pendingShadowRoots.length > 0) this._scheduleBatch();
    }

    this._flushVarSheet();
    if (sheetsSynced) this._scheduleUiIconScan(this.doc.body);
    this.metrics.lastUpdateMs = Math.round((performance.now() - t0) * 100) / 100;
    this._recomputeDeltaMetrics();
  },
};
