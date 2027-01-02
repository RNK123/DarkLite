// Extracted stylesheet collection, earliest @layer resolution, Xray-safe adoptedStyleSheets
// attachment, and commit scheduling attached to DarkLiteEngine.prototype via engine-sheets.js.

import /*@lazy*/ { buildOverlayCss } from './sheet-base-css.js';
import {
  CURTAIN_ID,
  SUPPORTS_ADOPTED,
  isOwnedSheet,
  sameSheet,
  readAdoptedCopy,
  acquireAdoptedLock,
  releaseAdoptedLock,
  makeStyleSheet,
} from './engine-sheet-utils.js';

const FIRST_LAYER_CSS_RE = /@layer\s+([a-zA-Z_-][a-zA-Z0-9_-]*(?:\.[a-zA-Z_-][a-zA-Z0-9_-]*)*)\s*(?:,|;|\{)/;
const FIRST_LAYER_BLOCK_RE = /@layer\s+([a-zA-Z_-][a-zA-Z0-9_-]*(?:\.[a-zA-Z_-][a-zA-Z0-9_-]*)*)\s*\{/;
const SAFE_LAYER_RE = /^[a-zA-Z_-][a-zA-Z0-9_-]*(?:\.[a-zA-Z_-][a-zA-Z0-9_-]*)*$/;

// Extract earliest named @layer identifier from compiled/raw CSS text
export function extractFirstLayerFromCss(css) {
  if (!css || css.indexOf('@layer') === -1) return '';
  const m = FIRST_LAYER_CSS_RE.exec(css);
  return m ? m[1] : '';
}

function extractFirstLayerBlockFromCss(css) {
  if (!css || css.indexOf('@layer') === -1) return '';
  const m = FIRST_LAYER_BLOCK_RE.exec(css);
  return m ? m[1] : '';
}

function extractFirstLayerFromRules(rules) {
  if (!rules || !rules.length) return '';
  for (let i = 0; i < rules.length; i++) {
    const r = rules[i];
    if (!r || r.type === 1) continue;
    if (Array.isArray(r.nameList) && r.nameList.length > 0) {
      const n = String(r.nameList[0] || '').trim();
      if (SAFE_LAYER_RE.test(n)) return n;
    }
    const ctor = r.constructor ? r.constructor.name : '';
    if (ctor === 'CSSLayerBlockRule' && r.name) {
      const n = String(r.name).trim();
      if (SAFE_LAYER_RE.test(n)) return n;
    }
  }
  return '';
}

/**
 * Earliest author cascade layer. CSSOM / raw source order wins over compiled delta CSS,
 * because compilers hoist later `@layer foo;` statements and may drop empty early layers
 * such as Tailwind v4 `@layer properties { ... }`.
 */
export function resolveEarliestLayerName(opts = {}) {
  // Fast exit: when full raw CSS text is supplied and contains no `@layer`, avoid walking
  // thousands of C++ CSSStyleRule wrappers via CSSOM (`rules[i]`).
  if (opts.rawCss && opts.rawCss.indexOf('@layer') === -1) return '';
  const fromRules = extractFirstLayerFromRules(opts.rules);
  if (fromRules) return fromRules;
  if (opts.rawCss) {
    const fromRaw = extractFirstLayerFromCss(opts.rawCss);
    if (fromRaw) return fromRaw;
  }
  if (opts.compiledCss) {
    const fromBlock = extractFirstLayerBlockFromCss(opts.compiledCss);
    if (fromBlock) return fromBlock;
    return extractFirstLayerFromCss(opts.compiledCss);
  }
  return '';
}

export const sheetCollectMethods = {
  _makeSheet(css, tag = '') {
    return makeStyleSheet(this.doc, css, tag, this.useAdopted, this.win);
  },

  _setAdopted(target, sheets, skipVerify = false) {
    if (!target) return false;
    this._settingAdopted = true;
    this.win.__dlSettingAdopted = true;
    acquireAdoptedLock(this.doc);
    const writeArr = (usePage) => {
      let val = sheets;
      if (usePage) {
        const uw = (this.doc && this.doc.defaultView) || this.win.wrappedJSObject;
        if (!uw || typeof uw.Array !== 'function') return null;
        val = new uw.Array();
        for (let i = 0; i < sheets.length; i++) val.push(sheets[i]);
      }
      target.adoptedStyleSheets = val;
      return !(!skipVerify && sheets.length > 0 && target.adoptedStyleSheets && target.adoptedStyleSheets.length < sheets.length);
    };
    try {
      const r = writeArr(!!this._usePageArray);
      if (r !== null) return r;
      return writeArr(false);
    } catch {
      try {
        this._usePageArray = true;
        return !!writeArr(true);
      } catch {}
      return false;
    } finally {
      releaseAdoptedLock(this.doc);
      this._settingAdopted = false;
      this.win.__dlSettingAdopted = false;
    }
  },

  _ensureOverlaySheet() {
    if (this.overlaySheet || !this.transformer || !this.active || this.mode !== 'dynamic') return;
    this.overlaySheet = this._makeSheet(buildOverlayCss(this.transformer, !!this.transformer.theme.smartIcons), 'overlay');
    if (!this._inWithoutOwn) this._scheduleAdoptedCommit();
  },

  _getOwnedDocSheets() {
    if (this.filterSheet) return [this.filterSheet];
    const list = [];
    if (this.baseSheet) list.push(this.baseSheet);
    if (this.overlaySheet) list.push(this.overlaySheet);
    const ordered = this.orderedEntries;
    let lastMicroIdx = null;
    if (ordered.length > 1) {
      for (let i = 0; i < ordered.length; i++) {
        const e = ordered[i];
        if (!e.deltaSheet || !e.css || e.css.length > 512 || e.appendBytes > 0 || (e.importSheets && e.importSheets.length > 0) || e.css.indexOf('@import') !== -1) continue;
        (lastMicroIdx || (lastMicroIdx = new Map())).set(e.css, i);
      }
    }
    let lastDeltaCss = '';
    for (let i = 0; i < ordered.length; i++) {
      const e = ordered[i];
      if (e.importSheets) {
        let hasImp = false;
        for (let j = 0; j < e.importSheets.length; j++) if (e.importSheets[j].css) { list.push(e.importSheets[j].sheet); hasImp = true; }
        if (hasImp) lastDeltaCss = '';
      }
      if (e.deltaSheet && (e.css || e.cssBytes > 0)) {
        const hasAppend = !!(e.appendSheet && (e.appendBytes > 0 || this.useAdopted));
        if (lastMicroIdx && e.css && e.css.length <= 512 && !(e.appendBytes > 0) && (!e.importSheets || e.importSheets.length === 0)) {
          const lastIdx = lastMicroIdx.get(e.css);
          if (lastIdx !== undefined && lastIdx !== i) continue;
        }
        if (!hasAppend && e.css && e.css === lastDeltaCss) continue;
        list.push(e.deltaSheet);
        lastDeltaCss = hasAppend ? '' : (e.css || '');
      }
      if (e.appendSheet && (e.appendBytes > 0 || this.useAdopted)) { list.push(e.appendSheet); lastDeltaCss = ''; }
    }
    if (this.varSheet && this._lastVarCss) list.push(this.varSheet);
    if (this.remoteVeilSheet) list.push(this.remoteVeilSheet);
    if (this.curtainSheet && !this.curtainRemoved) list.push(this.curtainSheet);
    return list;
  },

  _attachDocumentSheets(owned) {
    if (this.useAdopted) {
      const cur = readAdoptedCopy(this.doc);
      const nonOwned = [];
      for (let i = 0; i < cur.length; i++) {
        if (!isOwnedSheet(cur[i])) nonOwned.push(cur[i]);
      }
      const next = nonOwned.concat(owned);
      // Skip assignment if identical sequence (avoids unnecessary Blink/Gecko style recalc!)
      if (next.length === cur.length) {
        let same = true;
        for (let i = 0; i < next.length; i++) {
          if (!sameSheet(next[i], cur[i])) { same = false; break; }
        }
        if (same) return;
      }
      if (this._setAdopted(this.doc, next)) return;
      // Target document rejected adoptedStyleSheets -> degrade cleanly to <style> fallback!
      this.useAdopted = false;
    }

    // Fallback `<style>` elements
    const host = this.doc.head || this.doc.documentElement;
    if (!host) return;
    for (let i = 0; i < owned.length; i++) {
      const item = owned[i];
      if (!item) continue;
      if (item.nodeType === 1) {
        if (item.parentNode !== host) host.appendChild(item);
      } else if (typeof item.replaceSync === 'function') {
        let cssText = '';
        try {
          const rs = item.cssRules;
          for (let r = 0; r < rs.length; r++) cssText += rs[r].cssText + '\n';
        } catch {}
        if (!item.__dlFallbackEl && cssText) {
          const el = makeStyleSheet(this.doc, cssText, item.__dlTag || 'delta', false, this.win);
          item.__dlFallbackEl = el;
        } else if (item.__dlFallbackEl && item.__dlFallbackEl.textContent !== cssText) {
          item.__dlFallbackEl.textContent = cssText;
        }
        if (item.__dlFallbackEl && item.__dlFallbackEl.parentNode !== host) {
          host.appendChild(item.__dlFallbackEl);
        }
      }
    }
  },

  _detachDocumentSheets(owned) {
    this._lastCommittedOrder = null;
    if (this.useAdopted) {
      const cur = readAdoptedCopy(this.doc);
      const filtered = [];
      for (let i = 0; i < cur.length; i++) {
        if (!isOwnedSheet(cur[i])) filtered.push(cur[i]);
      }
      if (filtered.length !== cur.length) {
        this._setAdopted(this.doc, filtered);
      }
    }
    for (let i = 0; i < owned.length; i++) {
      const item = owned[i];
      if (!item) continue;
      if (item.parentNode) {
        try { item.parentNode.removeChild(item); } catch {}
      }
      if (item.__dlFallbackEl && item.__dlFallbackEl.parentNode) {
        try { item.__dlFallbackEl.parentNode.removeChild(item.__dlFallbackEl); } catch {}
      }
    }
  },

  _commitAdoptedOrder() {
    if (!this.active || this.mode !== 'dynamic') return;
    this._adoptedCommitQueued = false;
    const owned = this._getOwnedDocSheets();
    this._lastCommittedOrder = owned;
    this._attachDocumentSheets(owned);
  },

  _scheduleAdoptedCommit() {
    if (!this.active || this.mode !== 'dynamic') return;
    if (this._hasActiveVeil()) {
      const last = this._lastCommittedOrder;
      if (this.useAdopted && last && last.length > 0 && typeof this._getOwnedDocSheets === 'function') {
        const owned = this._getOwnedDocSheets();
        if (owned.length > 0 && owned.length === last.length) {
          let sameOrder = true;
          for (let i = 0; i < owned.length; i++) {
            if (!sameSheet(owned[i], last[i])) { sameOrder = false; break; }
          }
          if (sameOrder) {
            const cur = readAdoptedCopy(this.doc);
            let suffixOk = cur.length >= owned.length;
            if (suffixOk) {
              const off = cur.length - owned.length;
              for (let i = 0; i < owned.length; i++) {
                if (!sameSheet(owned[i], cur[off + i])) { suffixOk = false; break; }
              }
            }
            if (suffixOk) {
              this._adoptedCommitQueued = false;
              return;
            }
          }
        }
      }
      this._commitAdoptedOrder();
      return;
    }
    if (this._adoptedCommitQueued) return;
    this._adoptedCommitQueued = true;
    queueMicrotask(() => {
      if (this._adoptedCommitQueued) this._commitAdoptedOrder();
    });
  },

  _collectSourceSheets() {
    const sources = [];
    const docSheets = this.doc.styleSheets;
    for (let i = 0; i < docSheets.length; i++) {
      const s = docSheets[i];
      if (s.disabled) continue;
      const owner = s.ownerNode;
      if (owner && (owner.id === CURTAIN_ID || isOwnedSheet(owner) || (owner.hasAttribute && owner.hasAttribute('data-darklite')))) {
        continue;
      }
      sources.push(s);
    }
    if (SUPPORTS_ADOPTED) {
      const adopted = readAdoptedCopy(this.doc);
      for (let i = 0; i < adopted.length; i++) {
        const s = adopted[i];
        if (!isOwnedSheet(s) && !s.disabled) sources.push(s);
      }
    }
    return sources;
  },

  _getSheetLinkKey(src) {
    const href = src && src.href ? String(src.href).trim() : '';
    if (!href || (src.ownerNode && src.ownerNode.tagName !== 'LINK')) return '';
    let media = '';
    try { media = src.media && src.media.mediaText ? String(src.media.mediaText).trim().toLowerCase() : ''; } catch {}
    return `${href}|${media}`;
  },
};
