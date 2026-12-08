// Shadow DOM discovery & shared delta sheets, same-origin srcdoc/about:blank iframe mirroring,
// MutationObserver, MAIN-world hook event handling, and urgent/batch pending flush
// attached to DarkLiteEngine.prototype.

import /*@lazy*/ { VarGraph } from './var-graph.js';
import /*@lazy*/ { compileCssomSheet } from './sheet-engine.js';
import /*@lazy*/ { compileCssText } from './sheet-text.js';
import /*@lazy*/ { hashString } from './sheet-base-css.js';
import /*@lazy*/ { LEGACY_COLOR_TAGS } from './inline-engine.js';
import {
  CURTAIN_ID,
  SUPPORTS_ADOPTED,
  isOwnedSheet,
  filterNonOwnedAdopted,
} from './engine-sheet-utils.js';

const SHADOW_CACHE_MAX = 256;
// Per WHATWG DOM spec, these HTML/SVG tags cannot legally host a ShadowRoot (skips C++ getter crossings!)
const NON_SHADOW_TAGS = new Set([
  'A', 'BUTTON', 'IMG', 'INPUT', 'LABEL', 'LI', 'UL', 'OL', 'TABLE', 'THEAD', 'TBODY', 'TFOOT',
  'TR', 'TD', 'TH', 'SELECT', 'OPTION', 'OPTGROUP', 'TEXTAREA', 'BR', 'HR', 'STRONG', 'EM', 'B',
  'I', 'SMALL', 'CODE', 'PRE', 'FIGURE', 'FIGCAPTION', 'FORM', 'FIELDSET', 'LEGEND', 'DL', 'DT',
  'DD', 'SVG', 'PATH', 'G', 'RECT', 'CIRCLE', 'LINE', 'POLYGON', 'POLYLINE', 'ELLIPSE', 'TEXT',
  'TSPAN', 'USE', 'DEFS', 'VIDEO', 'AUDIO', 'CANVAS', 'PICTURE', 'SOURCE', 'IFRAME', 'STYLE',
  'SCRIPT', 'LINK', 'META', 'TITLE', 'HEAD', 'TIME', 'ABBR', 'SUP', 'SUB', 'MARK', 'KBD', 'SAMP',
]);
const INTERACTIVE_CHROME_TAGS = new Set(['BUTTON', 'A', 'LABEL', 'SUMMARY', 'HEADER', 'NAV']);
const INTERACTIVE_ROLES = new Set(['button', 'tab', 'radio', 'option', 'menuitem', 'switch']);
const ROOT_THEME_ATTR_LIST = [
  'style', 'class', 'dark', 'theme',
  'data-theme', 'data-color-mode', 'data-bs-theme', 'data-mode',
  'data-color-scheme', 'data-scheme', 'data-appearance', 'data-ui-theme',
  'data-mantine-color-scheme', 'data-mui-color-scheme', 'data-joy-color-scheme',
  'data-chakra-theme', 'data-ag-theme-mode',
];
const SUBTREE_OBSERVE_ATTRS = [
  'style', 'bgcolor', 'color', 'fill', 'stroke',
  'href', 'disabled', 'rel', 'media', 'class',
  'open', 'hidden', 'aria-hidden', 'aria-expanded',
  'aria-selected', 'aria-current', 'aria-pressed', 'aria-checked',
  'data-state', 'data-active', 'data-selected',
];
const VISIBILITY_WATCH_ATTRS = new Set(['open', 'hidden', 'aria-hidden', 'aria-expanded']);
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

function isInteractiveChromeEl(el) {
  if (INTERACTIVE_CHROME_TAGS.has(el.tagName)) return true;
  const role = el.getAttribute('role');
  if (role && INTERACTIVE_ROLES.has(role)) return true;
  return el.getAttribute('data-dl-inv-ctrl') === '1';
}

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

  // Fast cold-init DOM scan: 1 native C++ QSA for inline/SVG/img/iframe + ultra-lean shadow-root scan
  // (avoids 5,000x JS `hasAttributes`/`namespaceURI`/`hasAttribute` crossings on large pages!).
  _scanInitialDom(body) {
    if (!body || !this.active || this.mode !== 'dynamic' || !this.inlineEngine) return;
    const root = this.doc.documentElement;
    if (root && root.hasAttribute('style')) this.inlineEngine.processElement(root, 'HTML');
    this.inlineEngine.processElement(body, 'BODY');
    if (body.shadowRoot) this._processShadowRoot(body.shadowRoot);

    const smartIcons = this.inlineEngine.smartIcons;
    const els = body.querySelectorAll('[style],[bgcolor],[text],[color],[fill],[stroke],[flood-color],svg,img,iframe');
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

    // Ultra-lean ShadowRoot discovery using live HTMLCollection (1 C++ rare-data bitfield check per node!)
    if (typeof body.getElementsByTagName === 'function') {
      const all = body.getElementsByTagName('*');
      for (let i = 0, len = all.length; i < len; i++) {
        const sr = all[i].shadowRoot;
        if (sr) this._processShadowRoot(sr);
      }
    }
  },

  _scanShadowSubtree(rootEl) {
    let el = rootEl.firstElementChild;
    while (el) {
      if (!NON_SHADOW_TAGS.has(el.tagName) && el.shadowRoot) this._processShadowRoot(el.shadowRoot);
      if (el.firstElementChild) this._scanShadowSubtree(el);
      el = el.nextElementSibling;
    }
  },

  _scanShadowRoots(rootEl) {
    if (!rootEl || rootEl.nodeType !== 1) return;
    if (rootEl.shadowRoot) this._processShadowRoot(rootEl.shadowRoot);

    const walker = this.doc.createTreeWalker(rootEl, NodeFilter.SHOW_ELEMENT);
    let node;
    while ((node = walker.nextNode())) {
      if (!NON_SHADOW_TAGS.has(node.tagName) && node.shadowRoot) {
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
          if (el.hasAttribute('style')) this.inlineEngine.processElement(el, 'IMG');
        } else if (tag === 'svg') {
          this.inlineEngine.processElement(el, 'svg');
        } else if (el.hasAttribute('style')) {
          this.inlineEngine.processElement(el, tag);
        } else if (tag.charCodeAt(0) >= 97 && el.namespaceURI === 'http://www.w3.org/2000/svg') {
          if (el.hasAttribute('fill') || el.hasAttribute('stroke') || el.hasAttribute('stop-color') || el.hasAttribute('flood-color')) {
            this.inlineEngine.processElement(el, tag);
          }
        } else if (LEGACY_COLOR_TAGS.has(tag)) {
          if (el.hasAttribute('bgcolor') || el.hasAttribute('text') || ((tag === 'FONT' || tag === 'HR' || tag === 'BASEFONT') && el.hasAttribute('color'))) {
            this.inlineEngine.processElement(el, tag);
          }
        }
        if (!NON_SHADOW_TAGS.has(tag) && el.shadowRoot) this._processShadowRoot(el.shadowRoot, forceRecompile);
        if (el.firstElementChild) this._walkShadowElementsFast(el, forceRecompile);
      }
      el = el.nextElementSibling;
    }
  },

  _processShadowRoot(sr, forceRecompile = false, skipElementWalk = false) {
    if (!sr || !this.active || this.mode !== 'dynamic') return;

    let rec = this.shadowMap.get(sr);
    if (rec && !forceRecompile && rec.settled) {
      return;
    }
    if (!rec) {
      rec = { attached: [], sheetKeys: '', settled: false, countedReuse: false };
      this.shadowMap.set(sr, rec);
      this.shadowRefs.add(new WeakRef(sr));
      this._shadowCount++;
      this.metrics.shadowRoots = this._shadowCount;
      this._ensureSharedShadowObserver().observe(sr, {
        childList: true, subtree: true, attributes: true, attributeFilter: ['style', 'fill', 'stroke', 'bgcolor'],
      });
    } else if (forceRecompile) {
      rec.countedReuse = false;
    }

    const opts = { smartIcons: this.transformer.theme.smartIcons };
    let toAttach = null;
    let firstDelta = null;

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

    const singleSource = shadowSources.length === 1;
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
          const rLen = rules.length;
          const cachedKey = this._shadowSheetKeyCache.get(s);
          if (cachedKey && cachedKey.len === rLen) {
            rawKey = cachedKey.key;
          } else {
            rawKey = `r:${rLen}:${rLen ? hashString(rules[0].cssText + rules[rLen - 1].cssText) : '0'}`;
            this._shadowSheetKeyCache.set(s, { len: rLen, key: rawKey });
          }
        } catch {
          continue;
        }
      }

      const cacheKey = this.themeHash + (singleSource ? '\x01' : '\0') + rawKey;
      sig = sig ? sig + '|' + cacheKey : cacheKey;

      let deltaSheet = this.shadowDeltaCache.get(cacheKey);
      if (deltaSheet !== undefined) {
        if (deltaSheet) {
          if (!firstDelta && !toAttach) firstDelta = deltaSheet;
          else {
            if (!toAttach) {
              const sb = this._getShadowBaseSheet();
              toAttach = sb ? [sb, firstDelta] : [firstDelta];
            }
            toAttach.push(deltaSheet);
          }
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
        if (rawText !== null && rawText.length >= 4096) {
          compiled = compileCssText(rawText, 1, this.transformer, localVars, opts).css;
        } else {
          compiled = compileCssomSheet(s, 1, this.transformer, localVars, opts).css;
        }
      } catch {}

      for (const [vn, mask] of localVars.roles) {
        this.varGraph.addUse(vn, mask);
      }
      const localVarCss = localVars.emitCss(this.transformer, opts);
      let fullCss = localVarCss ? `${compiled}\n${localVarCss}` : compiled;

      if (this.shadowDeltaCache.size >= SHADOW_CACHE_MAX) {
        this.shadowDeltaCache.delete(this.shadowDeltaCache.keys().next().value);
      }

      if (fullCss && this.useAdopted) {
        // For single-style shadow roots (99% of Web Components), fold shadow base CSS into the
        // single shared Constructable Stylesheet so Blink attaches & matches 1 sheet instead of 2!
        if (singleSource) {
          fullCss = this._buildShadowBaseCss() + '\n' + fullCss;
        }
        deltaSheet = this._makeSheet(fullCss, 'sh');
        this.shadowDeltaCache.set(cacheKey, deltaSheet);
        if (!firstDelta && !toAttach) firstDelta = deltaSheet;
        else {
          if (!toAttach) {
            const sb = this._getShadowBaseSheet();
            toAttach = sb ? [sb, firstDelta] : [firstDelta];
          }
          toAttach.push(deltaSheet);
        }
      } else {
        this.shadowDeltaCache.set(cacheKey, null);
      }
    }

    if (!toAttach) {
      // Reuse shared sheet array across 200+ identical ShadowRoots (zero per-root array alloc!)
      let shared = this._shadowAttachCache.get(sig);
      if (!shared) {
        if (singleSource && firstDelta) {
          shared = [firstDelta];
        } else {
          const sb = this._getShadowBaseSheet();
          shared = sb ? (firstDelta ? [sb, firstDelta] : [sb]) : (firstDelta ? [firstDelta] : []);
        }
        if (this._shadowAttachCache.size < SHADOW_CACHE_MAX) this._shadowAttachCache.set(sig, shared);
      }
      toAttach = shared;
    }

    if (forceRecompile || sig !== rec.sheetKeys) {
      rec.sheetKeys = sig;
      rec.attached = toAttach;
      if (SUPPORTS_ADOPTED && 'adoptedStyleSheets' in sr) {
        const nextAdopted = hasExistingAdopted ? filterNonOwnedAdopted(sr).concat(toAttach) : toAttach;
        if (this._setAdopted(sr, nextAdopted, this._shadowAdoptedOk)) {
          this._shadowAdoptedOk = true;
        }
      }
    }
    rec.settled = true;

    if (!skipElementWalk) {
      this._walkShadowElementsFast(sr, forceRecompile);
    }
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

  _disconnectObservers() {
    if (this.domObserver) {
      this.domObserver.disconnect();
      this.domObserver = null;
    }
    if (this.rootThemeObserver) {
      this.rootThemeObserver.disconnect();
      this.rootThemeObserver = null;
    }
    if (this.styleTextObserver) {
      this.styleTextObserver.disconnect();
      this.styleTextObserver = null;
    }
    this._observedStyles = new WeakSet();
    this._domObserverMode = '';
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

  _ensureRootThemeObserver() {
    const root = this.doc.documentElement;
    if (!root) return;
    if (!this.rootThemeObserver) {
      this.rootThemeObserver = new MutationObserver((muts) => {
        let recheckTheme = false;
        for (let i = 0; i < muts.length; i++) {
          const m = muts[i];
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
        if (recheckTheme) {
          this._probeDirty = true;
          if (this.status === 'probing') {
            this._tryResolveProbe(false);
          } else if (this.config.autoDetectDark && this.reason !== 'site-forced') {
            this._queueThemeRecheck(true);
          }
        }
      });
      this.rootThemeObserver.observe(root, {
        attributes: true,
        attributeOldValue: true,
        attributeFilter: ROOT_THEME_ATTR_LIST,
      });
    }
    if (this.doc.body && !this._bodyThemeObserved) {
      this._bodyThemeObserved = true;
      this.rootThemeObserver.observe(this.doc.body, {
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
      if (this.styleTextObserver) {
        this.styleTextObserver.disconnect();
        this.styleTextObserver = null;
        this._observedStyles = new WeakSet();
      }
      this._domObserverMode = 'root';
      return;
    }
    if (this.domObserver) return;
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
          if (m.attributeName === 'style') this.inlineEngine.markExternalStyleMutation(el);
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
            (m.attributeName === 'class' || SELECTION_WATCH_ATTRS.has(m.attributeName) || VISIBILITY_WATCH_ATTRS.has(m.attributeName))
          ) {
            const isSelAttr = SELECTION_WATCH_ATTRS.has(m.attributeName);
            const isVisAttr = VISIBILITY_WATCH_ATTRS.has(m.attributeName);
            let scope = null;
            if (isVisAttr) {
              scope = el;
            } else if (isSelAttr || isInteractiveChromeEl(el)) {
              scope = el.parentElement || el;
            } else {
              // Fast shallow ancestor walk (max 4 levels) instead of 11-selector `el.closest(...)` on every class tick!
              let p = el.parentElement;
              for (let depth = 0; p && depth < 4; depth++, p = p.parentElement) {
                if (isInteractiveChromeEl(p)) { scope = p; break; }
              }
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
            } else if (tag === 'STYLE') {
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
          if (parent && parent.tagName === 'STYLE' && parent.id !== CURTAIN_ID && !parent.__dlOwned) {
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
            } else if (tag === 'STYLE') {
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
              if (tag === 'BODY') this._ensureRootThemeObserver();
              if (tag === 'IMG' && this.inlineEngine) {
                this.inlineEngine.checkImage(n);
              }
              this.pendingInlineNodes.push(n);
              if (!NON_SHADOW_TAGS.has(tag) && n.shadowRoot) this.pendingShadowRoots.push(n.shadowRoot);
              // Single combined query instead of 3 separate subtree queries (`link`, `style`, `iframe`)!
              if (n.childElementCount > 0 && n.querySelector('style,link[rel~="stylesheet" i],iframe')) {
                const subLinks = n.querySelectorAll('link[rel~="stylesheet" i]');
                if (subLinks.length > 0) {
                  this.pendingSheetSync = true;
                  for (let k = 0; k < subLinks.length; k++) {
                    this._watchStylesheetLink(subLinks[k]);
                    const href = subLinks[k].href || subLinks[k].getAttribute('href') || '';
                    if (href && !subLinks[k].sheet) this._prefetchRemoteUrl(href, subLinks[k]);
                  }
                }
                const subStyles = n.querySelectorAll('style');
                if (subStyles.length > 0) {
                  this.pendingSheetSync = true;
                  for (let k = 0; k < subStyles.length; k++) this._watchStyleNode(subStyles[k]);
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
        this._probeDirty = true;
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
      attributes: true,
      attributeFilter: SUBTREE_OBSERVE_ATTRS,
    });
    this._domObserverMode = 'full';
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
