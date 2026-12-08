// Shadow DOM discovery, shared MutationObserver, fast element walk, unified multi-sheet
// VarGraph compilation, cross-origin <link> fetching, and deduplicated delta sheet sharing
// attached to DarkLiteEngine.prototype.

import /*@lazy*/ { VarGraph } from './var-graph.js';
import /*@lazy*/ { compileCssomSheet } from './sheet-engine.js';
import /*@lazy*/ { compileCssText } from './sheet-text.js';
import /*@lazy*/ { hashString } from './sheet-base-css.js';
import /*@lazy*/ { LEGACY_COLOR_TAGS } from './inline-engine.js';
import {
  SUPPORTS_ADOPTED,
  isOwnedSheet,
  filterNonOwnedAdopted,
} from './engine-sheet-utils.js';

const SHADOW_CACHE_MAX = 256;

// Per WHATWG DOM spec, these HTML/SVG tags cannot legally host a ShadowRoot (skips C++ getter crossings!)
export const NON_SHADOW_TAGS = new Set([
  'A', 'BUTTON', 'IMG', 'INPUT', 'LABEL', 'LI', 'UL', 'OL', 'TABLE', 'THEAD', 'TBODY', 'TFOOT',
  'TR', 'TD', 'TH', 'SELECT', 'OPTION', 'OPTGROUP', 'TEXTAREA', 'BR', 'HR', 'STRONG', 'EM', 'B',
  'I', 'SMALL', 'CODE', 'PRE', 'FIGURE', 'FIGCAPTION', 'FORM', 'FIELDSET', 'LEGEND', 'DL', 'DT',
  'DD', 'SVG', 'PATH', 'G', 'RECT', 'CIRCLE', 'LINE', 'POLYGON', 'POLYLINE', 'ELLIPSE', 'TEXT',
  'TSPAN', 'USE', 'DEFS', 'VIDEO', 'AUDIO', 'CANVAS', 'PICTURE', 'SOURCE', 'IFRAME', 'STYLE',
  'SCRIPT', 'LINK', 'META', 'TITLE', 'HEAD', 'TIME', 'ABBR', 'SUP', 'SUB', 'MARK', 'KBD', 'SAMP',
]);

export const shadowMethods = {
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
            if (n.tagName === 'STYLE' || n.tagName === 'style' || n.tagName === 'LINK') {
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
      if (tag !== 'STYLE' && tag !== 'style' && tag !== 'SCRIPT' && tag !== 'LINK') {
        if (tag === 'IMG') {
          if (this.inlineEngine.smartIcons) this.inlineEngine.checkImage(el);
          if (el.hasAttribute('style')) this.inlineEngine.processElement(el, 'IMG');
        } else if (tag === 'svg') {
          this.inlineEngine.processElement(el, 'svg');
        } else if (el.hasAttribute('style')) {
          this.inlineEngine.processElement(el, tag);
        } else if (tag.charCodeAt(0) >= 97 && el.namespaceURI === 'http://www.w3.org/2000/svg') {
          if (tag === 'image' || tag === 'text' || tag === 'marker' ||
              el.hasAttribute('fill') || el.hasAttribute('stroke') || el.hasAttribute('stop-color') || el.hasAttribute('flood-color')) {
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

  _prepareShadowSource(s, sr, rec, forceRecompile) {
    let rawKey = '';
    let rawText = null;
    let isRemote = false;
    if (s.ownerNode && (s.ownerNode.tagName === 'STYLE' || s.ownerNode.tagName === 'style')) {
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
        if (cachedKey && cachedKey.len === rLen && !forceRecompile) {
          rawKey = cachedKey.key;
        } else {
          const sample = rLen
            ? rules[0].cssText + rules[rLen >> 1].cssText + rules[rLen - 1].cssText + (s.href || '')
            : '0';
          rawKey = `r:${rLen}:${hashString(sample)}`;
          this._shadowSheetKeyCache.set(s, { len: rLen, key: rawKey });
        }
      } catch {
        if (s.href) {
          const cachedRaw = this.remoteRawCache && this.remoteRawCache.get(s.href);
          if (typeof cachedRaw === 'string') {
            rawText = cachedRaw;
            rawKey = 'xr:' + hashString(rawText);
            isRemote = true;
          } else {
            this._fetchShadowRemoteUrl(sr, rec, s.href);
            return null;
          }
        } else {
          return null;
        }
      }
    }
    return { s, rawKey, rawText, isRemote };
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

    // Watch pending <link rel="stylesheet"> inside the ShadowRoot so we recompile once loaded
    if (typeof sr.querySelectorAll === 'function') {
      const srLinks = sr.querySelectorAll('link[rel~="stylesheet" i]');
      if (srLinks.length > 0) {
        if (!this._shadowWatchedLinks) this._shadowWatchedLinks = new WeakSet();
        for (let i = 0; i < srLinks.length; i++) {
          const lk = srLinks[i];
          if (!lk.sheet && !this._shadowWatchedLinks.has(lk)) {
            this._shadowWatchedLinks.add(lk);
            lk.addEventListener('load', () => {
              if (!this.active || this.mode !== 'dynamic') return;
              rec.settled = false;
              this.notifyShadowRoot(sr);
            }, { once: true });
          }
        }
      }
    }

    const opts = { smartIcons: this.transformer.theme.smartIcons };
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

    const replayVarUses = (uses) => {
      if (!uses || uses.length === 0) return;
      for (let k = 0; k < uses.length; k += 2) this.varGraph.addUse(uses[k], uses[k + 1]);
      if (this.varGraph.dirty) this._flushVarSheet();
    };

    const prepared = [];
    const keys = [];
    for (let i = 0; i < shadowSources.length; i++) {
      const p = this._prepareShadowSource(shadowSources[i], sr, rec, forceRecompile);
      if (p && p.rawKey) {
        prepared.push(p);
        keys.push(p.rawKey);
      }
    }

    let sig = '';
    if (prepared.length > 0) {
      const cacheKey = this.themeHash + (prepared.length === 1 ? '\x01' : '\x02') + keys.join('|');
      sig = cacheKey;
      const cached = this.shadowDeltaCache.get(cacheKey);
      if (cached !== undefined) {
        if (cached && cached.sheet) {
          firstDelta = cached.sheet;
          replayVarUses(cached.uses);
          if (!rec.countedReuse) {
            this.metrics.shadowSheetsReused++;
            rec.countedReuse = true;
          }
        }
      } else {
        // Unified VarGraph + shared `seen` across all sheets in this ShadowRoot so Sheet 1 tokens resolve in Sheet 2!
        const localVars = new VarGraph();
        const sharedSeen = { bg: false, bgImg: false, shadow: false, textShadow: false, border: false, fill: false, stroke: false };
        const compileOpts = { smartIcons: this.transformer.theme.smartIcons, seen: sharedSeen };
        const chunks = [];
        for (let i = 0; i < prepared.length; i++) {
          const { s, rawText, isRemote } = prepared[i];
          try {
            const useText = rawText !== null && (isRemote || rawText.length >= 4096 || !s.cssRules);
            const res = useText
              ? compileCssText(rawText, i + 1, this.transformer, localVars, compileOpts, s.href || '')
              : compileCssomSheet(s, i + 1, this.transformer, localVars, compileOpts);
            if (res && res.css) chunks.push(res.css);
          } catch {}
        }
        const uses = [];
        for (const [vn, mask] of localVars.roles) {
          uses.push(vn, mask);
          this.varGraph.addUse(vn, mask);
        }
        if (this.varGraph.dirty) this._flushVarSheet();
        const localVarCss = localVars.emitCss(this.transformer, opts);
        if (localVarCss) chunks.push(localVarCss);
        const combined = chunks.join('\n');

        if (this.shadowDeltaCache.size >= SHADOW_CACHE_MAX) {
          this.shadowDeltaCache.delete(this.shadowDeltaCache.keys().next().value);
        }
        if (combined && this.useAdopted) {
          const deltaSheet = this._makeSheet(this._buildShadowBaseCss() + '\n' + combined, 'sh');
          this.shadowDeltaCache.set(cacheKey, { sheet: deltaSheet, uses });
          firstDelta = deltaSheet;
        } else {
          this.shadowDeltaCache.set(cacheKey, null);
        }
      }
    }

    let shared = this._shadowAttachCache.get(sig);
    if (!shared) {
      if (firstDelta) {
        shared = [firstDelta];
      } else {
        const sb = this._getShadowBaseSheet();
        shared = sb ? [sb] : [];
      }
      if (this._shadowAttachCache.size < SHADOW_CACHE_MAX) this._shadowAttachCache.set(sig, shared);
    }

    let hasOwnedAdopted = false;
    if (SUPPORTS_ADOPTED && srAdoptedRef) {
      for (let i = 0; i < srAdoptedRef.length; i++) {
        if (isOwnedSheet(srAdoptedRef[i])) { hasOwnedAdopted = true; break; }
      }
    }
    if (forceRecompile || sig !== rec.sheetKeys || (SUPPORTS_ADOPTED && srAdoptedRef && !hasOwnedAdopted)) {
      rec.sheetKeys = sig;
      rec.attached = shared;
      if (SUPPORTS_ADOPTED && 'adoptedStyleSheets' in sr) {
        const nextAdopted = hasExistingAdopted ? filterNonOwnedAdopted(sr).concat(shared) : shared;
        if (this._setAdopted(sr, nextAdopted, this._shadowAdoptedOk)) {
          this._shadowAdoptedOk = true;
        }
      }
    }
    rec.settled = true;

    if (!skipElementWalk) {
      this._walkShadowElementsFast(sr, forceRecompile);
      this._scheduleUiIconScan(sr);
    }
  },

  _fetchShadowRemoteUrl(sr, rec, url) {
    if (!url || typeof this._fetchRemoteRaw !== 'function') return;
    if (!this._shadowRemoteFetched) this._shadowRemoteFetched = new WeakMap();
    let urls = this._shadowRemoteFetched.get(sr);
    if (!urls) { urls = new Set(); this._shadowRemoteFetched.set(sr, urls); }
    if (urls.has(url)) return;
    urls.add(url);
    const gen = this._teardownGen;
    this._fetchRemoteRaw(url).then((raw) => {
      if (!raw || !this.active || this.mode !== 'dynamic' || this._teardownGen !== gen) return;
      rec.settled = false;
      this.notifyShadowRoot(sr);
    }).catch(() => {});
  },
};
