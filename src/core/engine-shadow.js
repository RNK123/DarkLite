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
  acquireAdoptedLock,
  releaseAdoptedLock,
} from './engine-sheet-utils.js';
import { NON_SHADOW_TAGS } from './engine-dom.js';

export { NON_SHADOW_TAGS };

const SHADOW_CACHE_MAX = 256;
const SHADOW_REF_PRUNE_THRESHOLD = 256;

function isShadowFormTag(tag) {
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || tag === 'BUTTON';
}

function nodeHasFormControl(n) {
  if (isShadowFormTag(n.tagName)) return true;
  return !!(n.firstElementChild && n.querySelector && n.querySelector('input,textarea,select,button'));
}

export const shadowMethods = {
  _buildShadowLeanBaseCss() {
    let css = `:host{color-scheme:dark;}:where(a:any-link){color:${this.transformer.linkCss};}`;
    if (this.transformer.theme && this.transformer.theme.smartIcons) {
      css += `[data-dl-inv="1"]{filter:invert(0.91) hue-rotate(180deg)!important;}`;
    }
    return css;
  },

  _buildShadowFormCss() {
    return `:where(input,textarea,select,button){color-scheme:dark;color:${this.transformer.textCss};caret-color:${this.transformer.textCss};}` +
      `:where(input:not([type="range"]):not([type="file"]):not([type="image"]):not([type="checkbox"]):not([type="radio"]):not([type="color"]),textarea,select,button){background-color:${this.transformer.surfaceCss};border-color:${this.transformer.borderCss};}`;
  },

  _getShadowLeanBaseSheet() {
    if (!this.shadowBaseSheet && this.useAdopted && this.transformer) {
      this.shadowBaseSheet = this._makeSheet(this._buildShadowLeanBaseCss(), 'shadow-base');
    }
    return this.shadowBaseSheet;
  },

  _getShadowFormSheet() {
    if (!this.shadowFormSheet && this.useAdopted && this.transformer) {
      this.shadowFormSheet = this._makeSheet(this._buildShadowFormCss(), 'shadow-form');
    }
    return this.shadowFormSheet;
  },

  _setShadowAdopted(sr, sheets) {
    if (this._shadowAdoptedOk && !this._usePageArray) {
      this._settingAdopted = true;
      this.win.__dlSettingAdopted = true;
      acquireAdoptedLock(this.doc);
      try {
        sr.adoptedStyleSheets = sheets;
        return true;
      } catch {
        // Fall back to full _setAdopted (handles Firefox Xray / page Array)
      } finally {
        releaseAdoptedLock(this.doc);
        this._settingAdopted = false;
        this.win.__dlSettingAdopted = false;
      }
    }
    if (this._setAdopted(sr, sheets, this._shadowAdoptedOk)) {
      this._shadowAdoptedOk = true;
      return true;
    }
    return false;
  },

  _replayShadowVarUses(uses) {
    if (!uses || uses.length === 0) return;
    for (let k = 0; k < uses.length; k += 2) this.varGraph.addUse(uses[k], uses[k + 1]);
    if (this.varGraph.dirty) this._flushVarSheet();
  },

  _scanShadowSubtree(rootEl) {
    let el = rootEl.firstElementChild;
    while (el) {
      if (!NON_SHADOW_TAGS.has(el.tagName) && el.shadowRoot) this._processShadowRoot(el.shadowRoot);
      if (el.firstElementChild) this._scanShadowSubtree(el);
      el = el.nextElementSibling;
    }
  },

  _ensureSharedShadowObserver() {
    if (this.sharedShadowObserver) return this.sharedShadowObserver;
    this.sharedShadowObserver = new MutationObserver((muts) => {
      if (!this.active || this.mode !== 'dynamic') return;
      for (let i = 0; i < muts.length; i++) {
        const m = muts[i];
        if (m.type === 'childList') {
          if (m.target && m.target.nodeType === 1 && (m.target.tagName === 'STYLE' || m.target.tagName === 'style')) {
            const root = m.target.getRootNode ? m.target.getRootNode() : null;
            if (root && this.shadowMap.has(root)) {
              this.shadowMap.get(root).settled = false;
              if (this._enqueueShadowRoot) this._enqueueShadowRoot(root);
              else this.pendingShadowRoots.push(root);
            }
            continue;
          }
          for (let j = 0; j < m.addedNodes.length; j++) {
            const n = m.addedNodes[j];
            if (n.nodeType !== 1) continue;
            if (n.tagName === 'STYLE' || n.tagName === 'style' || n.tagName === 'LINK') {
              const root = m.target.getRootNode ? m.target.getRootNode() : null;
              if (root && this.shadowMap.has(root)) {
                this.shadowMap.get(root).settled = false;
                if (this._enqueueShadowRoot) this._enqueueShadowRoot(root);
                else this.pendingShadowRoots.push(root);
              }
            } else {
              const root = m.target.getRootNode ? m.target.getRootNode() : null;
              const srec = root && this.shadowMap.get(root);
              if (srec) {
                const hasNestedStyle = n.firstElementChild && typeof n.querySelector === 'function' && !!n.querySelector('style, link[rel~="stylesheet" i]');
                if (hasNestedStyle) {
                  srec.settled = false;
                  if (this._enqueueShadowRoot) this._enqueueShadowRoot(root);
                  else this.pendingShadowRoots.push(root);
                }
                if (!srec.hasForms && nodeHasFormControl(n)) {
                  srec.hasForms = true;
                  srec.settled = false;
                  if (this._enqueueShadowRoot) this._enqueueShadowRoot(root);
                  else this.pendingShadowRoots.push(root);
                }
              }
              if (this._enqueueInlineNode) this._enqueueInlineNode(n);
              else this.pendingInlineNodes.push(n);
              if (n.shadowRoot) {
                if (this._enqueueShadowRoot) this._enqueueShadowRoot(n.shadowRoot);
                else this.pendingShadowRoots.push(n.shadowRoot);
              }
            }
          }
          if (m.removedNodes && m.removedNodes.length > 0) {
            for (let j = 0; j < m.removedNodes.length; j++) {
              const n = m.removedNodes[j];
              if (n.nodeType === 1 && (n.tagName === 'IFRAME' || n.childElementCount > 0 || n.shadowRoot)) {
                this._iframesDirty = true;
                break;
              }
            }
          }
        } else if (m.type === 'characterData') {
          const parent = m.target && m.target.parentNode;
          if (parent && (parent.tagName === 'STYLE' || parent.tagName === 'style')) {
            const root = parent.getRootNode ? parent.getRootNode() : null;
            if (root && this.shadowMap.has(root)) {
              this.shadowMap.get(root).settled = false;
              if (this._enqueueShadowRoot) this._enqueueShadowRoot(root);
              else this.pendingShadowRoots.push(root);
            }
          }
        } else if (m.type === 'attributes' && m.target.nodeType === 1) {
          if ((m.attributeName === 'media' || m.attributeName === 'disabled' || m.attributeName === 'href' || m.attributeName === 'rel') && m.target.tagName === 'LINK') {
            const root = m.target.getRootNode ? m.target.getRootNode() : null;
            if (root && this.shadowMap.has(root)) {
              this.shadowMap.get(root).settled = false;
              if (this._enqueueShadowRoot) this._enqueueShadowRoot(root);
              else this.pendingShadowRoots.push(root);
            }
            continue;
          }
          if (m.attributeName === 'style' && this.inlineEngine.isSelfStyleMutation(m.target)) continue;
          if (m.attributeName === 'aria-checked' || m.attributeName === 'data-state') {
            const role = m.target.getAttribute && m.target.getAttribute('role');
            const isCheck = role === 'checkbox' || role === 'radio' || role === 'switch' || role === 'menuitemcheckbox' || role === 'menuitemradio' || (m.target.hasAttribute && m.target.hasAttribute('aria-checked'));
            if (!isCheck) continue;
          }
          if (this._enqueueAttrNode) this._enqueueAttrNode(m.target);
          else if (this.pendingAttrNodes) this.pendingAttrNodes.push(m.target);
          else this.pendingInlineNodes.push(m.target);
        }
      }
      this._scheduleUrgentSync();
    });
    return this.sharedShadowObserver;
  },

  _walkShadowElementsFast(container, forceRecompile, sr, rec) {
    let el = container.firstElementChild;
    while (el) {
      const tag = el.tagName;
      if (tag === 'LINK') {
        if (sr && rec && !el.sheet && /\bstylesheet\b/i.test(el.getAttribute('rel') || '')) {
          if (!this._shadowWatchedLinks) this._shadowWatchedLinks = new WeakSet();
          if (!this._shadowWatchedLinks.has(el)) {
            this._shadowWatchedLinks.add(el);
            const signal = this._listenerAbort ? this._listenerAbort.signal : undefined;
            el.addEventListener('load', () => {
              if (!this.active || this.mode !== 'dynamic') return;
              rec.settled = false;
              this.notifyShadowRoot(sr);
            }, signal ? { once: true, signal } : { once: true });
          }
        }
      } else if (tag !== 'STYLE' && tag !== 'style' && tag !== 'SCRIPT') {
        if (rec && !rec.hasForms && isShadowFormTag(tag)) rec.hasForms = true;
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
        const firstKid = el.firstElementChild;
        if (firstKid) this._walkShadowElementsFast(el, forceRecompile, sr, rec);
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
      if (rawText.length > 0) {
        if (rawText === this._lastShadowRaw && this._lastShadowHash) {
          rawKey = this._lastShadowHash;
        } else {
          rawKey = hashString(rawText);
          this._lastShadowRaw = rawText;
          this._lastShadowHash = rawKey;
        }
      } else {
        // Empty <style> may be populated via CSSOM insertRule() — hash cssRules instead of caching ''.
        try {
          const rules = s.cssRules;
          const rLen = rules ? rules.length : 0;
          if (rLen > 0) {
            const ver = s.__dlVer || 0;
            const cachedKey = this._shadowSheetKeyCache.get(s);
            if (cachedKey && cachedKey.len === rLen && cachedKey.ver === ver && !forceRecompile) {
              rawKey = cachedKey.key;
            } else {
              const sample = rules[0].cssText + rules[rLen >> 1].cssText + rules[rLen - 1].cssText;
              rawKey = `r:${rLen}:${ver}:${hashString(sample)}`;
              this._shadowSheetKeyCache.set(s, { len: rLen, ver, key: rawKey });
            }
            rawText = null;
          } else {
            rawKey = hashString('');
          }
        } catch {
          rawKey = hashString('');
        }
      }
    } else {
      try {
        const rules = s.cssRules;
        const rLen = rules.length;
        const ver = s.__dlVer || 0;
        const cachedKey = this._shadowSheetKeyCache.get(s);
        if (cachedKey && cachedKey.len === rLen && cachedKey.ver === ver && !forceRecompile) {
          rawKey = cachedKey.key;
        } else {
          const sample = rLen
            ? rules[0].cssText + rules[rLen >> 1].cssText + rules[rLen - 1].cssText + (s.href || '')
            : '0';
          rawKey = `r:${rLen}:${ver}:${hashString(sample)}`;
          this._shadowSheetKeyCache.set(s, { len: rLen, ver, key: rawKey });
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

  _compileShadowSources(sources, cacheKey) {
    const smartIcons = this.transformer.theme.smartIcons;
    const localVars = new VarGraph();
    const sharedSeen = { bg: false, bgImg: false, shadow: false, textShadow: false, border: false, fill: false, stroke: false };
    const compileOpts = { smartIcons, seen: sharedSeen };
    const chunks = [];
    for (let i = 0; i < sources.length; i++) {
      const { s, rawText, isRemote } = sources[i];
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
    const localVarCss = localVars.emitCss(this.transformer, { smartIcons });
    if (localVarCss) chunks.push(localVarCss);
    const combined = chunks.join('\n');

    if (this.shadowDeltaCache.size >= SHADOW_CACHE_MAX) {
      this.shadowDeltaCache.delete(this.shadowDeltaCache.keys().next().value);
    }
    let entry = null;
    if (combined && this.useAdopted) {
      const deltaSheet = this._makeSheet(this._buildShadowLeanBaseCss() + '\n' + combined, 'sh');
      entry = { sheet: deltaSheet, uses };
    }
    this.shadowDeltaCache.set(cacheKey, entry);
    return entry;
  },

  _processShadowRoot(sr, forceRecompile = false, skipElementWalk = false) {
    if (!sr || !this.active || this.mode !== 'dynamic') return;

    let rec = this.shadowMap.get(sr);
    if (rec && !forceRecompile && rec.settled) {
      return;
    }
    if (!rec) {
      rec = { attached: [], sheetKeys: '', settled: false, countedReuse: false, hasForms: false };
      this.shadowMap.set(sr, rec);
      if (this.shadowRefs.size >= SHADOW_REF_PRUNE_THRESHOLD && (this.shadowRefs.size & 63) === 0) {
        for (const ref of this.shadowRefs) {
          if (!ref.deref()) this.shadowRefs.delete(ref);
        }
      }
      this.shadowRefs.add(new WeakRef(sr));
      this._shadowCount++;
      this.metrics.shadowRoots = this._shadowCount;
      if (this.inlineEngine) this.inlineEngine.hasShadowRoots = true;
      this._ensureSharedShadowObserver().observe(sr, {
        childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ['style', 'fill', 'stroke', 'bgcolor', 'media', 'disabled', 'href', 'rel', 'aria-checked', 'data-state'],
      });
    } else if (forceRecompile) {
      rec.countedReuse = false;
    }

    let firstDelta = null;
    let sig = '';
    const srSheets = sr.styleSheets;
    const srLen = srSheets ? srSheets.length : 0;
    const srAdoptedRef = SUPPORTS_ADOPTED ? sr.adoptedStyleSheets : null;
    const hasExistingAdopted = !!(srAdoptedRef && srAdoptedRef.length > 0);
    let fastHandled = false;

    // Zero-overhead fast path for the 99% case: 0 or 1 <style> sheet and no existing adoptedStyleSheets
    if (!hasExistingAdopted && srLen <= 1) {
      if (srLen === 0) {
        fastHandled = true;
      } else {
        const s0 = srSheets[0];
        if (s0.disabled || (s0.ownerNode && s0.ownerNode.__dlOwned)) {
          fastHandled = true;
        } else if (s0.ownerNode && (s0.ownerNode.tagName === 'STYLE' || s0.ownerNode.tagName === 'style')) {
          const rawText = s0.ownerNode.textContent || '';
          let hasCssomRules = false;
          if (rawText.length === 0) {
            try { hasCssomRules = !!(s0.cssRules && s0.cssRules.length > 0); } catch {}
          }
          if (!hasCssomRules) {
            fastHandled = true;
            if (rawText.length > 0 && rawText === this._lastShadowRaw && this._lastShadowThemeHash === this.themeHash && this._lastShadowEntry !== undefined) {
              sig = this._lastShadowCacheKey;
              const hit = this._lastShadowEntry;
              if (hit && hit.sheet) {
                firstDelta = hit.sheet;
                if (hit.uses && hit.uses.length > 0) this._replayShadowVarUses(hit.uses);
                if (!rec.countedReuse) {
                  this.metrics.shadowSheetsReused++;
                  rec.countedReuse = true;
                }
              }
            } else {
              const rawKey = (rawText.length > 0 && rawText === this._lastShadowRaw && this._lastShadowHash) ? this._lastShadowHash : hashString(rawText);
              const cacheKey = this.themeHash + '\x01' + rawKey;
              sig = cacheKey;
              let cached = this.shadowDeltaCache.get(cacheKey);
              if (cached !== undefined) {
                if (cached && cached.sheet) {
                  firstDelta = cached.sheet;
                  if (cached.uses && cached.uses.length > 0) this._replayShadowVarUses(cached.uses);
                  if (!rec.countedReuse) {
                    this.metrics.shadowSheetsReused++;
                    rec.countedReuse = true;
                  }
                }
              } else {
                cached = this._compileShadowSources([{ s: s0, rawText, isRemote: false }], cacheKey);
                if (cached && cached.sheet) firstDelta = cached.sheet;
              }
              if (rawText.length > 0) {
                this._lastShadowRaw = rawText;
                this._lastShadowHash = rawKey;
                this._lastShadowThemeHash = this.themeHash;
                this._lastShadowCacheKey = cacheKey;
                this._lastShadowEntry = cached;
              }
            }
          }
        }
      }
    }

    if (!fastHandled) {
      const shadowSources = [];
      for (let i = 0; i < srLen; i++) {
        const s = srSheets[i];
        if (!s.disabled && !(s.ownerNode && s.ownerNode.__dlOwned)) shadowSources.push(s);
      }
      if (hasExistingAdopted) {
        for (let i = 0; i < srAdoptedRef.length; i++) {
          const s = srAdoptedRef[i];
          if (!isOwnedSheet(s) && !s.disabled) shadowSources.push(s);
        }
      }

      const prepared = [];
      const keys = [];
      for (let i = 0; i < shadowSources.length; i++) {
        const p = this._prepareShadowSource(shadowSources[i], sr, rec, forceRecompile);
        if (p && p.rawKey) {
          prepared.push(p);
          keys.push(p.rawKey);
        }
      }

      if (prepared.length > 0) {
        const cacheKey = this.themeHash + (prepared.length === 1 ? '\x01' : '\x02') + keys.join('|');
        sig = cacheKey;
        const cached = this.shadowDeltaCache.get(cacheKey);
        if (cached !== undefined) {
          if (cached && cached.sheet) {
            firstDelta = cached.sheet;
            if (cached.uses && cached.uses.length > 0) this._replayShadowVarUses(cached.uses);
            if (!rec.countedReuse) {
              this.metrics.shadowSheetsReused++;
              rec.countedReuse = true;
            }
          }
        } else {
          const compiled = this._compileShadowSources(prepared, cacheKey);
          if (compiled && compiled.sheet) firstDelta = compiled.sheet;
        }
      }
    }

    if (!skipElementWalk) {
      this._walkShadowElementsFast(sr, forceRecompile, sr, rec);
    }

    const attachKey = rec.hasForms ? 'f:' + sig : sig;
    let shared = this._shadowAttachCache.get(attachKey);
    if (!shared) {
      const baseOrDelta = firstDelta || this._getShadowLeanBaseSheet();
      if (rec.hasForms) {
        const formSheet = this._getShadowFormSheet();
        shared = formSheet ? (baseOrDelta ? [formSheet, baseOrDelta] : [formSheet]) : (baseOrDelta ? [baseOrDelta] : []);
      } else {
        shared = baseOrDelta ? [baseOrDelta] : [];
      }
      if (this._shadowAttachCache.size < SHADOW_CACHE_MAX) this._shadowAttachCache.set(attachKey, shared);
    }

    let hasOwnedAdopted = false;
    if (SUPPORTS_ADOPTED && hasExistingAdopted) {
      for (let i = 0; i < srAdoptedRef.length; i++) {
        if (isOwnedSheet(srAdoptedRef[i])) { hasOwnedAdopted = true; break; }
      }
    }
    if (forceRecompile || attachKey !== rec.sheetKeys || (SUPPORTS_ADOPTED && srAdoptedRef && !hasOwnedAdopted)) {
      rec.sheetKeys = attachKey;
      rec.attached = shared;
      if (SUPPORTS_ADOPTED && 'adoptedStyleSheets' in sr) {
        const nextAdopted = hasExistingAdopted ? filterNonOwnedAdopted(sr).concat(shared) : shared;
        this._setShadowAdopted(sr, nextAdopted);
      }
    }
    rec.settled = true;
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
