// Document stylesheet management, Xray-safe adoptedStyleSheets attachment, entry compilation,
// variable sheet flushing, and lazy shadow base stylesheet creation attached to DarkLiteEngine.prototype.

import /*@lazy*/ { compileCssomSheet } from './sheet-engine.js';
import /*@lazy*/ { compileCssText } from './sheet-text.js';
import /*@lazy*/ { buildBaseCss, buildBasePaletteVarsCss, buildOverlayCss, hashString } from './sheet-base-css.js';
import /*@lazy*/ { readSeenMask, applySeenMask } from './sheet-decl.js';
import { isNonCssMarkup } from './css-fetch-guard.js';
import {
  CURTAIN_ID,
  FONT_ONLY_CSS_RE,
  SUPPORTS_ADOPTED,
  isOwnedSheet,
  sameSheet,
  readAdoptedCopy,
  acquireAdoptedLock,
  releaseAdoptedLock,
  makeStyleSheet,
  updateStyleSheet,
} from './engine-sheet-utils.js';

const FIRST_LAYER_CSS_RE = /@layer\s+([a-zA-Z_-][a-zA-Z0-9_-]*(?:\.[a-zA-Z_-][a-zA-Z0-9_-]*)*)\s*(?:,|;|\{)/;
const CASCADE_SEEN_BITS = 1023 & ~128; // All SEEN_KEYS bits except output-only bgUrl (bit 7)
function applyEntrySeen(entry, seen) {
  if (!seen) return;
  if (entry.seenOutMask) applySeenMask(seen, entry.seenOutMask);
  else if (entry.css || entry.cssBytes > 0) applySeenMask(seen, entry.emittedBgImgNone ? 383 : 127);
}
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
 * such as Tailwind v4 `@layer properties { ... }`. Preferring a later statement would wrap
 * DarkLite defaults in `components`/`utilities`, which then beat `@layer base` resets.
 */
export function resolveEarliestLayerName(opts = {}) {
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

export const sheetMethods = {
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
        // Convert any CSSStyleSheet created before fallback into a managed <style> node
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
      // Keep the synchronous veil commit, but skip it when the owned order is
      // unchanged since the last commit AND still present as the document's
      // adopted suffix (in-place sheet updates apply without reassigning
      // adoptedStyleSheets; external removal still falls through to a commit).
      // Adopted mode only: the <style> fallback needs _attach to propagate text.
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

  _syncAllDocumentSheets() {
    this._syncingSheets = true;
    try { return this._syncAllDocumentSheetsInner(); } finally { this._syncingSheets = false; }
  },
  _syncAllDocumentSheetsInner() {
    const sources = this._collectSourceSheets();
    // Fast short-circuit: exact same sheet list, rule counts, and no dirty flags
    if (this._hasMajorSheetSynced && !this._isRetheming && !this._rethemePending && (!this.dirtyCssomSheets || this.dirtyCssomSheets.size === 0) && (!this.dirtyStyleNodes || this.dirtyStyleNodes.size === 0) && this._lastSyncSources && this._lastSyncSources.length === sources.length && this._lastSyncOrderedLen === this.orderedEntries.length) {
      let unchanged = true;
      for (let i = 0; i < sources.length; i++) {
        const s = sources[i];
        if (!sameSheet(s, this._lastSyncSources[i])) { unchanged = false; break; }
        const prevLen = this._lastSyncRuleCounts[i];
        if (prevLen === -3) continue;
        if (prevLen === -2) {
          const e = this.sheetEntries.get(s);
          if (!e || (e.crossOrigin && !e.cached && !e.css && !(e.cssBytes > 0))) { unchanged = false; break; }
          continue;
        }
        try { if (s.cssRules.length !== prevLen) { unchanged = false; break; } } catch { unchanged = false; break; }
      }
      if (unchanged) { this._lastSyncMajor = false; return false; }
    }

    const seen = new Set(sources);
    let anyChanged = false;
    let majorChanged = !this._hasMajorSheetSynced;

    let survivingByLinkKey = null;
    for (const [src, entry] of this.sheetEntries) {
      if (!seen.has(src)) {
        const lk = entry.linkKey || (src.href ? this._getSheetLinkKey(src) : '');
        if (lk && !survivingByLinkKey) {
          survivingByLinkKey = new Map();
          for (let i = 0; i < sources.length; i++) {
            const s = sources[i], slk = s.href ? this._getSheetLinkKey(s) : '';
            if (slk && !survivingByLinkKey.has(slk)) survivingByLinkKey.set(slk, s);
          }
        }
        const successor = lk && survivingByLinkKey ? survivingByLinkKey.get(lk) : null;
        if (successor && !this.sheetEntries.has(successor)) {
          entry.src = successor; entry.linkKey = lk;
          this.sheetEntries.delete(src); this.sheetEntries.set(successor, entry);
          continue;
        }
        const rmSheet = (sh) => {
          if (!sh) return;
          const fb = sh.__dlFallbackEl;
          if (fb && fb.parentNode) { try { fb.parentNode.removeChild(fb); } catch {} }
          if (sh.parentNode) { try { sh.parentNode.removeChild(sh); } catch {} }
        };
        rmSheet(entry.sheet);
        if (entry.importSheets) for (let j = 0; j < entry.importSheets.length; j++) rmSheet(entry.importSheets[j].sheet);
        this.varGraph.clearSheet(entry.id);
        this.sheetEntries.delete(src);
        anyChanged = true;
        const isSmallRuntimeStyle = !!(entry.isRuntimeStyle && !entry.crossOrigin && (entry.stats?.rewrittenRules || 0) < 30);
        if (!isSmallRuntimeStyle) majorChanged = true;
      }
    }

    const nextOrdered = [];
    const activeLinkKeys = new Map();
    const syncRuleCounts = new Array(sources.length);
    const docSeen = { bg: false, bgImg: false, bgImgNone: false, bgUrl: false, maskImg: false, shadow: false, textShadow: false, border: false, fill: false, stroke: false };
    const opts = {
      smartIcons: this.transformer.theme.smartIcons,
      seen: docSeen,
      isSubframe: this.isSubframe,
      forcedColors: this._forcedColors,
    };
    let hasUnloadedCrossOrigin = false;

    for (let i = 0; i < sources.length; i++) {
      const src = sources[i];
      let srcRuleLen = -2;
      try { srcRuleLen = src.cssRules.length; } catch { srcRuleLen = -2; }
      syncRuleCounts[i] = srcRuleLen;

      // Deduplicate duplicate <link> stylesheets sharing normalized href + media
      const linkKey = src.href ? this._getSheetLinkKey(src) : '';
      if (linkKey) {
        const primary = activeLinkKeys.get(linkKey);
        if (primary && (srcRuleLen === -2 ? primary.crossOrigin : (primary.ruleCount < 0 || srcRuleLen === primary.ruleCount))) {
          syncRuleCounts[i] = -3;
          this.dirtyCssomSheets.delete(src);
          continue;
        }
      }

      let entry = this.sheetEntries.get(src);

      if (!entry) {
        anyChanged = true;
        const reused = this._reusableSheets && this._reusableSheets.get(src);
        entry = {
          id: this.nextSheetId++,
          src,
          href: src.href || '',
          linkKey,
          ruleCount: -1,
          _baseRuleCount: reused ? (reused.baseRuleCount ?? -1) : -1,
          textHash: '',
          _reusedHash: reused ? reused.textHash : '',
          _reusedRuleCount: reused ? reused.ruleCount : -1,
          _rethemePlan: reused ? reused.rethemePlan : null,
          css: '',
          deltaSheet: reused ? reused.deltaSheet : null,
          appendSheet: reused ? reused.appendSheet : null,
          appendCss: '',
          appendBytes: 0,
          appendRuleCount: 0,
          scopeAttr: '',
          importSheets: [],
          firstLayer: '',
          crossOrigin: false,
          cached: false,
          stats: { totalRules: 0, rewrittenRules: 0, skippedRules: 0 },
        };
        this.sheetEntries.set(src, entry);
      }

      // Defer reading/hashing `<style>.textContent` on cold init of small `<style>` (< 4 KB)
      // until `dirtyStyleNodes` actually fires, and skip re-hashing unchanged large `<style>` on live retheme!
      const owner = src.ownerNode;
      let rawStyleText = null;
      let styleTextChanged = false;
      const isCssomDirty = this.dirtyCssomSheets.has(src);
      const curInMask = readSeenMask(docSeen) & CASCADE_SEEN_BITS;
      const seenExpanded = entry.ruleCount >= 0 && entry.compiledInMask !== undefined && (curInMask & ~entry.compiledInMask) !== 0;
      if (owner && owner.tagName === 'STYLE') {
        entry.isRuntimeStyle = true;
        this._watchStyleNode(owner);
        const isStyleTextDirty = this.dirtyStyleNodes.has(owner);
        if (isStyleTextDirty) this.dirtyStyleNodes.delete(owner);

        if (!isStyleTextDirty && !isCssomDirty && !seenExpanded && entry.ruleCount >= 0) {
          try {
            if (src.cssRules.length === entry.ruleCount) { applyEntrySeen(entry, docSeen); nextOrdered.push(entry); continue; }
          } catch {}
        }

        if (isStyleTextDirty || isCssomDirty) {
          rawStyleText = owner.textContent || '';
          const th = hashString(rawStyleText);
          if (entry.textHash && entry.textHash === th && !isCssomDirty && !seenExpanded) {
            try {
              if (src.cssRules.length === entry.ruleCount) { applyEntrySeen(entry, docSeen); nextOrdered.push(entry); continue; }
            } catch {}
          }
          if (isStyleTextDirty && th !== entry.textHash) styleTextChanged = true;
          entry.textHash = th;
        }
      }

      // Unchanged non-STYLE (LINK / adopted) sheet fast-skip
      if ((!owner || owner.tagName !== 'STYLE') && entry.ruleCount >= 0 && !isCssomDirty && !seenExpanded && !entry.crossOrigin && !entry._rethemePlan && !this._isRetheming && !this._rethemePending) {
        try {
          if (src.cssRules.length === entry.ruleCount) {
            applyEntrySeen(entry, opts && opts.seen);
            if (linkKey) { entry.linkKey = linkKey; if (!activeLinkKeys.has(linkKey)) activeLinkKeys.set(linkKey, entry); }
            this.dirtyCssomSheets.delete(src);
            nextOrdered.push(entry);
            continue;
          }
        } catch {}
      }

      if (this._compileEntry(entry, opts, isCssomDirty || seenExpanded, rawStyleText, styleTextChanged)) {
        anyChanged = true;
        if (!majorChanged) {
          const isSmallRuntimeStyle = !!(owner && owner.tagName === 'STYLE' && !entry.crossOrigin && (entry.stats?.rewrittenRules || 0) < 30);
          if (!isSmallRuntimeStyle) majorChanged = true;
        }
      }
      if (entry.crossOrigin && !entry.cached && !entry.css && !(entry.cssBytes > 0)) {
        hasUnloadedCrossOrigin = true;
        applySeenMask(docSeen, CASCADE_SEEN_BITS);
      }
      if (linkKey) {
        entry.linkKey = linkKey;
        if (!activeLinkKeys.has(linkKey)) activeLinkKeys.set(linkKey, entry);
      }
      this.dirtyCssomSheets.delete(src);
      nextOrdered.push(entry);
    }

    this.orderedEntries = nextOrdered;
    this._lastSyncSources = sources;
    this._lastSyncRuleCounts = syncRuleCounts;
    this._lastSyncOrderedLen = nextOrdered.length;
    this._syncBaseLayerName();
    if (this.inlineEngine) {
      if (docSeen.bgUrl || hasUnloadedCrossOrigin) this.inlineEngine.hasCssBgUrl = true;
      else if (this.inlineEngine.hasCssBgUrl === undefined) this.inlineEngine.hasCssBgUrl = false;
      if (docSeen.maskImg || hasUnloadedCrossOrigin) this.inlineEngine.hasCssMaskImg = true;
      else if (this.inlineEngine.hasCssMaskImg === undefined) this.inlineEngine.hasCssMaskImg = false;
    }
    if (anyChanged) {
      this._hasMajorSheetSynced = true;
      this._lastSyncMajor = majorChanged;
      if (this.doc.readyState === 'loading' || !this.nativeDarkChecked) this._probeDirty = true;
      if (majorChanged && this.inlineEngine && typeof this.inlineEngine.bumpSheetGen === 'function') this.inlineEngine.bumpSheetGen();
    } else this._lastSyncMajor = false;
    return anyChanged;
  },

  _syncBaseLayerName() {
    if (!this.transformer || !this.baseSheet) return;
    let firstLayer = '';
    for (let i = 0; i < this.orderedEntries.length; i++) {
      const fl = this.orderedEntries[i].firstLayer;
      if (fl) { firstLayer = fl; break; }
    }
    if (firstLayer === this._baseLayerName) return;
    this._baseLayerName = firstLayer;
    const baseCss = buildBaseCss(
      this.transformer,
      this.transformer.theme,
      this._siteFixCss || '',
      this._customCssForHost || '',
      false,
      this.isSubframe,
      firstLayer,
      { usePaletteVars: true }
    );
    if (baseCss !== this._lastBaseCss) {
      updateStyleSheet(this.baseSheet, baseCss);
      this._lastBaseCss = baseCss;
    }
  },

  _compileEntry(entry, opts, forceFull = false, preReadStyleText = null, styleTextChanged = false) {
    const src = entry.src;
    const inMask = opts && opts.seen ? (readSeenMask(opts.seen) & CASCADE_SEEN_BITS) : 0;
    try {
      const rules = src.cssRules; // throws SecurityError on cross-origin
      const newLen = rules.length;

      // Incremental append fast path (e.g. Emotion / styled-components / MUI insertRule at end!)
      if (!forceFull && !styleTextChanged && entry.ruleCount > 0 && newLen > entry.ruleCount && entry.deltaSheet && !entry.crossOrigin) {
        const delta = compileCssomSheet(src, entry.id, this.transformer, this.varGraph, opts, entry.ruleCount);
        entry.ruleCount = newLen;
        entry.stats.totalRules += delta.stats.totalRules;
        entry.stats.rewrittenRules += delta.stats.rewrittenRules;
        entry.stats.skippedRules += delta.stats.skippedRules;
        if (delta.css && delta.css.indexOf('background-image:none') !== -1) entry.emittedBgImgNone = true;
        if (opts && opts.seen) entry.seenOutMask = (entry.seenOutMask || 0) | readSeenMask(opts.seen);
        if (delta.css) {
          if (this.useAdopted) {
            if (!entry.appendSheet) entry.appendSheet = this._makeSheet('', 'a' + entry.id);
            const rlist = delta.rules || [];
            const curBytes = entry.cssBytes || entry.css.length;
            if (curBytes > 16384) {
              const nextAppendBytes = entry.appendBytes + delta.css.length;
              if (rlist.length >= 8 && nextAppendBytes <= 32768 && entry.appendRuleCount === 0) {
                // Single C++ replaceSync() for batched CSSOM append storms (3-5x faster than 200x insertRule!)
                entry.appendCss = entry.appendCss ? entry.appendCss + '\n' + delta.css : delta.css;
                entry.appendBytes = entry.appendCss.length;
                updateStyleSheet(entry.appendSheet, entry.appendCss);
              } else if (rlist.length > 0 && typeof entry.appendSheet.insertRule === 'function') {
                if (entry.appendRuleCount === 0 && entry.appendBytes > 0) {
                  try { entry.appendRuleCount = entry.appendSheet.cssRules.length; } catch {}
                  entry.appendCss = '';
                }
                let inserted = 0;
                for (let r = 0; r < rlist.length; r++) {
                  try {
                    entry.appendSheet.insertRule(rlist[r], entry.appendRuleCount);
                    entry.appendRuleCount++;
                    inserted++;
                  } catch {}
                }
                if (inserted > 0) entry.appendBytes += delta.css.length;
              } else if (entry.appendRuleCount === 0) {
                entry.appendCss = entry.appendCss ? entry.appendCss + '\n' + delta.css : delta.css;
                entry.appendBytes = entry.appendCss.length;
                updateStyleSheet(entry.appendSheet, entry.appendCss);
              }
            } else {
              entry.css = entry.css ? entry.css + '\n' + delta.css : delta.css;
              entry.cssBytes = entry.css.length;
              updateStyleSheet(entry.deltaSheet, entry.css);
            }
          } else {
            entry.css = entry.css ? entry.css + '\n' + delta.css : delta.css;
            entry.cssBytes = entry.css.length;
            updateStyleSheet(entry.deltaSheet, entry.css);
          }
        }
        return true;
      }

      if (!forceFull && !styleTextChanged && entry.ruleCount === newLen && entry.ruleCount >= 0 && !entry.crossOrigin) {
        applyEntrySeen(entry, opts && opts.seen);
        return false;
      }

      if (entry.ruleCount >= 0) this.varGraph.clearSheet(entry.id);
      const owner = src.ownerNode;
      const isStyleOwner = !!(owner && owner.tagName === 'STYLE');
      const sheetMedia = src.media ? src.media.mediaText : '';

      // Fast path for same-origin external `<link>` stylesheets (>= 80 rules): reuse cached delta + exported var defs
      // from sessionStorage across same-tab navigations and reloads (0 CSSOM crossings, ~1ms vs ~95ms!).
      const canLocalRead = !isStyleOwner && !!src.href && !forceFull && newLen >= 80 && !this._forcedColors && !this.isSubframe && !!this.themeHash;
      const canLocalWrite = canLocalRead && !this._isRetheming;
      if (canLocalRead) {
        entry.cacheable = true;
        const cachedLocal = this._readSessionLocalDelta(src.href, this.themeHash, newLen, sheetMedia, inMask);
        if (cachedLocal) {
          if (cachedLocal.d && cachedLocal.d.length > 0) {
            this.varGraph.importSheetDefs(entry.id, cachedLocal.d);
          }
          if (cachedLocal.css) this._registerCachedShadowUses(cachedLocal.css);
          if (cachedLocal.sm && opts && opts.seen) applySeenMask(opts.seen, cachedLocal.sm);
          entry.emittedBgImgNone = !!((cachedLocal.sm && (cachedLocal.sm & 256)) || (cachedLocal.css && cachedLocal.css.indexOf('background-image:none') !== -1));
          entry.compiledInMask = cachedLocal.im !== undefined ? cachedLocal.im : inMask;
          entry.seenOutMask = cachedLocal.sm || (entry.emittedBgImgNone ? 383 : 127);
          entry.ruleCount = newLen;
          entry.crossOrigin = false;
          entry.cached = true;
          const st = cachedLocal.st || [0, 0, 0];
          entry.stats = { totalRules: st[0], rewrittenRules: st[1], skippedRules: st[2] };
          entry.firstLayer = resolveEarliestLayerName({ rules, compiledCss: cachedLocal.css }) || cachedLocal.fl || '';
          entry.cssBytes = cachedLocal.css.length;
          entry.css = (this.useAdopted && cachedLocal.css.length > 16384) ? '' : cachedLocal.css;
          this._setEntryDelta(entry, cachedLocal.css, 's');
          this._clearAppendSheet(entry);
          return true;
        }
      }

      const resolveScopeAttr = (raw) => {
        if (entry.scopeAttr) return entry.scopeAttr;
        if (!owner || owner.tagName !== 'STYLE' || !raw || raw.indexOf('@scope') === -1) return '';
        const p = owner.parentElement;
        if (!p || p.tagName === 'HEAD' || p.tagName === 'HTML') return '';
        let sid = p.getAttribute && p.getAttribute('data-dl-scope');
        if (!sid && typeof p.setAttribute === 'function') {
          sid = `s${entry.id}`;
          p.setAttribute('data-dl-scope', sid);
        }
        if (!sid) return '';
        entry.scopeAttr = `data-dl-scope="${sid}"`;
        return entry.scopeAttr;
      };

      // High-speed pure-JS streaming path for medium/large inline <style> sheets (>= 40 rules & >= 4 KB)
      // Small sheets (< 40 rules or < 4 KB) compile via direct CSSOM without initializing css-text-parser or hashing!
      let res, usedText = false, usedRawText = '', scheduleLossyFallback = false;
      if (isStyleOwner && !forceFull && newLen >= 40) {
        if (!sheetMedia || sheetMedia === 'all' || sheetMedia === 'screen') {
          if (!styleTextChanged && entry._rethemePlan) {
            const plan = entry._rethemePlan;
            if (plan.varDefs && plan.varDefs.length > 0) this.varGraph.importSheetDefs(entry.id, plan.varDefs);
            if (!entry.textHash && entry._reusedHash) entry.textHash = entry._reusedHash;
            const planOpts = entry.scopeAttr ? { ...opts, scopeAttr: entry.scopeAttr } : opts;
            res = compileCssText('', entry.id, this.transformer, this.varGraph, planOpts, this.win.location.href, plan);
            entry._baseRuleCount = newLen;
            usedText = true;
          } else {
            const rawText = preReadStyleText !== null ? preReadStyleText : (owner.textContent || '');
            if (rawText.length >= 4096) {
              if (!entry.textHash) entry.textHash = (!styleTextChanged && entry._reusedHash) || hashString(rawText);
              const scopeAttr = resolveScopeAttr(rawText);
              const textOpts = (rawText.length >= 65536 || scopeAttr)
                ? { ...opts, ...(rawText.length >= 65536 ? { recordFlatPlan: true } : null), ...(scopeAttr ? { scopeAttr } : null) }
                : opts;
              res = compileCssText(rawText, entry.id, this.transformer, this.varGraph, textOpts, this.win.location.href, null);
              entry._baseRuleCount = newLen;
              usedText = true;
              usedRawText = rawText;
              if (res.flatPlan) {
                res.flatPlan.varDefs = this.varGraph.exportSheetDefs(entry.id);
                entry._rethemePlan = res.flatPlan;
              } else {
                entry._rethemePlan = null;
              }
            }
          }
        }
      }
      if (!res) {
        res = compileCssomSheet(src, entry.id, this.transformer, this.varGraph, opts, 0);
        // Blink CSSOM drops pending-substitution shorthands when a longhand overrides them (e.g. Wikipedia `background: linear-gradient(..., var(--bg)); background-repeat: no-repeat;`).
        // Recompile from lossless CSS text (sync for <style>, cached non-veiled fetch for <link>).
        if (res.stats && res.stats.hasLossyShorthand) {
          if (owner && owner.tagName === 'STYLE') {
            const rawText = preReadStyleText !== null ? preReadStyleText : (owner.textContent || '');
            if (rawText) {
              this.varGraph.clearSheet(entry.id);
              const scopeAttr = resolveScopeAttr(rawText);
              const fallbackOpts = scopeAttr ? { ...opts, scopeAttr } : opts;
              res = compileCssText(rawText, entry.id, this.transformer, this.varGraph, fallbackOpts, this.win.location.href, null);
              entry._baseRuleCount = newLen;
            }
          } else if (src.href && !entry.lossyFallbackRequested && this.fetchCss) {
            entry.lossyFallbackRequested = true;
            const prefetchedRaw = this._getRemoteRawCache ? this._getRemoteRawCache(src.href) : this.remoteRawCache.get(src.href);
            if (typeof prefetchedRaw === 'string' && prefetchedRaw.length > 0 && !isNonCssMarkup(prefetchedRaw)) {
              entry.ruleCount = newLen; entry.crossOrigin = false; entry.cssBytes = res.css.length;
              if (this._compileRemoteRawIntoEntry(entry, src.href, prefetchedRaw, this.themeHash, { preserveExisting: true, skipBgCache: !this._isCrossOriginHref(src.href) })) return true;
            }
            scheduleLossyFallback = true;
          }
        }
      }

      entry.ruleCount = newLen;
      entry.crossOrigin = false;
      entry.cached = false;
      entry.stats = res.stats;
      entry.firstLayer = resolveEarliestLayerName({
        rules,
        rawCss: usedRawText,
        compiledCss: res.css,
      });
      entry.cssBytes = res.css.length;
      // Avoid retaining huge delta CSS strings in JS heap when Constructable Stylesheets + appendSheet handle incremental inserts
      entry.css = (this.useAdopted && res.css.length > 16384) ? '' : res.css;
      this._setEntryDelta(entry, res.css, 's');
      this._clearAppendSheet(entry);

      if (scheduleLossyFallback) {
        this._fetchAndCompileRemote(entry, src.href, false, { preserveExisting: true, sameOrigin: !this._isCrossOriginHref(src.href) });
      }

      entry.emittedBgImgNone = !!(res.css && res.css.indexOf('background-image:none') !== -1);
      entry.compiledInMask = inMask;
      const sm = opts && opts.seen ? readSeenMask(opts.seen) : 0;
      entry.seenOutMask = sm;
      if (canLocalWrite && res.crossOriginImports.length === 0 && !(res.stats && res.stats.hasLossyShorthand)) {
        const defs = this.varGraph.exportSheetDefs(entry.id);
        this._writeSessionLocalDelta(src.href, this.themeHash, newLen, sheetMedia, inMask, res.css, defs, entry.firstLayer, sm, res.stats);
      }

      // Queue any cross-origin @import rules found inside a same-origin sheet
      if (res.crossOriginImports.length > 0) {
        this._queueCrossOriginImports(entry, res.crossOriginImports);
      }
      return true;
    } catch (err) {
      if (err && err.name === 'SecurityError' && src.href) {
        entry.crossOrigin = true;
        // Skip pure webfont CDN stylesheets (only @font-face, zero UI colors -> saves IPC + avoids veil!)
        if (FONT_ONLY_CSS_RE.test(src.href)) {
          entry.remoteRequested = true;
          return false;
        }
        entry.cacheable = true;
        if (!entry.remoteRequested) {
          entry.remoteRequested = true;
          // Fast path 0: 0-ms synchronous consume if SW precompiled CSS was prefetched!
          const hasPriorDelta = !!(opts && opts.seen && readSeenMask(opts.seen)) ||
            this.orderedEntries.some(e => e !== entry && !!(e.css || e.cssBytes > 0));
          const precompiled = this._takeRemoteCompiled
            ? this._takeRemoteCompiled(src.href, this.themeHash, hasPriorDelta)
            : null;
          if (precompiled !== null) {
            if (precompiled) this._registerCachedShadowUses(precompiled);
            if (precompiled && opts && opts.seen) applySeenMask(opts.seen, precompiled.indexOf('background-image:none') !== -1 ? 383 : 127);
            entry.emittedBgImgNone = !!(precompiled && precompiled.indexOf('background-image:none') !== -1);
            entry.cssBytes = precompiled.length;
            entry.css = (this.useAdopted && precompiled.length > 16384) ? '' : precompiled;
            entry.firstLayer = resolveEarliestLayerName({
              rawCss: (this._getRemoteRawCache ? this._getRemoteRawCache(src.href) : (this.remoteRawCache && this.remoteRawCache.get(src.href))) || '',
              compiledCss: precompiled,
            });
            entry.cached = true;
            if (precompiled) this._setEntryDelta(entry, precompiled, 'r');
            this._syncBaseLayerName();
            if (!this._readSessionRemoteDelta(src.href, this.themeHash)) {
              this._writeSessionRemoteDelta(src.href, this.themeHash, precompiled, '', false);
            }
            return true;
          }
          // Fast path 1: 0-ms synchronous compile if prefetched raw CSS is already in memory!
          const prefetchedRaw = this._getRemoteRawCache ? this._getRemoteRawCache(src.href) : this.remoteRawCache.get(src.href);
          if (typeof prefetchedRaw === 'string' && prefetchedRaw.length > 0) {
            this._compileRemoteRawIntoEntry(entry, src.href, prefetchedRaw, this.themeHash);
            return true;
          }
          // Fast path 2: 0-ms synchronous sessionStorage delta hit on reloads!
          const cachedRec = this._readSessionRemoteDelta(src.href, this.themeHash);
          if (cachedRec) {
            // Re-register shadow-var usages from cached delta CSS so variable-defining sheets
            // (`tokens.css`) emit all demanded `--_dl-*` vars instead of wiping `varSheet` on F5 reload!
            if (cachedRec.css) this._registerCachedShadowUses(cachedRec.css);
            if (cachedRec.v) entry.cachedVarFallback = cachedRec.v;
            const instantCss = cachedRec.v ? (cachedRec.css ? cachedRec.css + '\n' + cachedRec.v : cachedRec.v) : cachedRec.css;
            entry.cssBytes = instantCss.length;
            entry.css = (this.useAdopted && instantCss.length > 16384 && !cachedRec.hv) ? '' : instantCss;
            entry.firstLayer = resolveEarliestLayerName({
              rawCss: (this._getRemoteRawCache ? this._getRemoteRawCache(src.href) : (this.remoteRawCache && this.remoteRawCache.get(src.href))) || '',
              compiledCss: instantCss,
            });
            entry.cached = true;
            if (instantCss) this._setEntryDelta(entry, instantCss, 'r');
            if (!cachedRec.hv && !cachedRec.stale) return true; // Fresh standalone sheet: 100% done synchronously!
            // If sheet defines CSS vars or cache is stale, refresh silently in background without engaging veil
            entry._sessionHitRefresh = true;
            this._fetchAndCompileRemote(entry, src.href, false);
            return true;
          }
          this._fetchAndCompileRemote(entry, src.href, true);
          return false;
        }
      }
    }
    return false;
  },

  _setEntryDelta(entry, css, tag) {
    if (css) {
      if (!entry.deltaSheet) entry.deltaSheet = this._makeSheet(css, tag + entry.id);
      else updateStyleSheet(entry.deltaSheet, css);
    } else if (entry.deltaSheet) {
      updateStyleSheet(entry.deltaSheet, '');
    }
  },

  _clearAppendSheet(entry) {
    if (entry.appendSheet) {
      updateStyleSheet(entry.appendSheet, '');
      entry.appendCss = '';
      entry.appendBytes = 0;
      entry.appendRuleCount = 0;
    }
  },

  _flushVarSheet(skipCommit = false, force = false) {
    if (!this.varSheet || !this.transformer) return;
    const varThemeKey = this.transformer.hash;
    if (!force && !this.varGraph.dirty && this._lastVarCss !== undefined && this._lastVarThemeKey === varThemeKey) return;
    this._lastVarThemeKey = varThemeKey;
    const basePalCss = buildBasePaletteVarsCss(this.transformer);
    const vgCss = this.varGraph.emitCss(this.transformer, { smartIcons: this.transformer.theme.smartIcons });
    this._lastVarGraphCss = vgCss;
    const css = vgCss ? `${basePalCss}\n${vgCss}` : basePalCss;
    this.metrics.varsMapped = this.varGraph.varCount;
    if (css === this._lastVarCss) return;
    this._lastVarCss = css;
    updateStyleSheet(this.varSheet, css);
    if (!skipCommit) this._scheduleAdoptedCommit();
  },

  _buildShadowBaseCss() {
    let css =
      `:host{color-scheme:dark;}` +
      `:where(a:any-link){color:${this.transformer.linkCss};}` +
      `:where(input,textarea,select,button){color-scheme:dark;color:${this.transformer.textCss};caret-color:${this.transformer.textCss};}` +
      `:where(input:not([type="range"]):not([type="file"]):not([type="image"]):not([type="checkbox"]):not([type="radio"]):not([type="color"]),textarea,select,button){background-color:${this.transformer.surfaceCss};border-color:${this.transformer.borderCss};}`;
    if (this.transformer.theme && this.transformer.theme.smartIcons) {
      css += `[data-dl-inv="1"]{filter:invert(0.91) hue-rotate(180deg)!important;}`;
    }
    return css;
  },

  markAllSheetsDirty() {
    if (!this.sheetEntries || !this.dirtyCssomSheets) return;
    if (this.orderedEntries) {
      for (let i = 0; i < this.orderedEntries.length; i++) {
        const entry = this.orderedEntries[i];
        if (entry && entry.src) this.dirtyCssomSheets.add(entry.src);
      }
    }
  },

  _getShadowBaseSheet() {
    if (!this.shadowBaseSheet && this.useAdopted && this.transformer) {
      this.shadowBaseSheet = this._makeSheet(this._buildShadowBaseCss(), 'shadow-base');
    }
    return this.shadowBaseSheet;
  },
};
