// Document stylesheet management, Xray-safe adoptedStyleSheets attachment, entry compilation,
// variable sheet flushing, and lazy shadow base stylesheet creation attached to DarkLiteEngine.prototype.

import /*@lazy*/ { compileCssomSheet } from './sheet-engine.js';
import /*@lazy*/ { compileCssText, createPaletteMap, emitPaletteCss, recomputePaletteCss } from './sheet-text.js';
import /*@lazy*/ { buildBaseCss, buildBasePaletteVarsCss, buildOverlayCss, hashString } from './sheet-base-css.js';
import /*@lazy*/ { readSeenMask, applySeenMask } from './sheet-decl.js';
import {
  CURTAIN_ID,
  FONT_ONLY_CSS_RE,
  SUPPORTS_ADOPTED,
  isOwnedSheet,
  sameSheet,
  readAdoptedCopy,
  makeStyleSheet,
  updateStyleSheet,
} from './engine-sheet-utils.js';

const FIRST_LAYER_CSS_RE = /@layer\s+([a-zA-Z_-][a-zA-Z0-9_-]*(?:\.[a-zA-Z_-][a-zA-Z0-9_-]*)*)\s*(?:,|;|\{)/;
const SAFE_LAYER_RE = /^[a-zA-Z_-][a-zA-Z0-9_-]*(?:\.[a-zA-Z_-][a-zA-Z0-9_-]*)*$/;
const _sheetPaletteCache = new WeakMap(); // CSSStyleSheet -> palette & varGraph cache for 0-replaceSync large-<style> live retheme
let _nextPaletteId = 0;

// Extract earliest named @layer identifier from compiled/raw CSS text
export function extractFirstLayerFromCss(css) {
  if (!css || css.indexOf('@layer') === -1) return '';
  const m = FIRST_LAYER_CSS_RE.exec(css);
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

export const sheetMethods = {
  _makeSheet(css, tag = '') {
    return makeStyleSheet(this.doc, css, tag, this.useAdopted, this.win);
  },

  _setAdopted(target, sheets, skipVerify = false) {
    if (!target) return false;
    this._settingAdopted = true;
    this.win.__dlSettingAdopted = true;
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
      this._settingAdopted = false;
      this.win.__dlSettingAdopted = false;
    }
  },

  _ensureOverlaySheet() {
    if (this.overlaySheet || !this.transformer || !this.active || this.mode !== 'dynamic') return;
    this.overlaySheet = this._makeSheet(buildOverlayCss(this.transformer, !!this.transformer.theme.smartIcons), 'overlay');
    if (!this._inWithoutOwn) this._commitAdoptedOrder();
  },

  _getOwnedDocSheets() {
    const list = [];
    if (this.filterSheet) return [this.filterSheet];
    if (this.baseSheet) list.push(this.baseSheet);
    if (this.overlaySheet) list.push(this.overlaySheet);
    for (let i = 0; i < this.orderedEntries.length; i++) {
      const e = this.orderedEntries[i];
      // Per CSS Cascade spec, @import sheets always precede the importing sheet's own rules!
      if (e.importSheets) {
        for (let j = 0; j < e.importSheets.length; j++) {
          if (e.importSheets[j].css) list.push(e.importSheets[j].sheet);
        }
      }
      if (e.deltaSheet && (e.css || e.cssBytes > 0)) list.push(e.deltaSheet);
      if (e.appendSheet && e.appendBytes > 0) list.push(e.appendSheet);
    }
    if (this.varSheet && this._lastVarCss) list.push(this.varSheet);
    // Keep temporary anti-flash veils/curtain at the END of owned sheets so they override
    // even `!important` rules in uncompiled cross-origin CSS and are never evicted on sync!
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
        if (cssText && !item.__dlFallbackEl) {
          const el = makeStyleSheet(this.doc, cssText, item.__dlTag || 'delta', false, this.win);
          item.__dlFallbackEl = el;
        }
        if (item.__dlFallbackEl && item.__dlFallbackEl.parentNode !== host) {
          host.appendChild(item.__dlFallbackEl);
        }
      }
    }
  },

  _detachDocumentSheets(owned) {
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
    this._attachDocumentSheets(this._getOwnedDocSheets());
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

  _syncAllDocumentSheets() {
    const sources = this._collectSourceSheets();
    const seen = new Set(sources);
    let anyChanged = false;
    let majorChanged = !this._hasMajorSheetSynced;

    // Prune removed stylesheets cleanly
    for (const [src, entry] of this.sheetEntries) {
      if (!seen.has(src)) {
        this.varGraph.clearSheet(entry.id);
        if (entry.paletteCss) this._paletteRev = (this._paletteRev || 0) + 1;
        this.sheetEntries.delete(src);
        anyChanged = true;
        majorChanged = true;
      }
    }

    const nextOrdered = [];
    const docSeen = { bg: false, bgImg: false, bgUrl: false, shadow: false, textShadow: false, border: false, fill: false, stroke: false };
    const opts = {
      smartIcons: this.transformer.theme.smartIcons,
      seen: docSeen,
      isSubframe: this.isSubframe,
      forcedColors: this._forcedColors,
    };
    let hasUnloadedCrossOrigin = false;

    for (let i = 0; i < sources.length; i++) {
      const src = sources[i];
      let entry = this.sheetEntries.get(src);

      if (!entry) {
        anyChanged = true;
        const reused = this._reusableSheets && this._reusableSheets.get(src);
        entry = {
          id: this.nextSheetId++,
          src,
          href: src.href || '',
          ruleCount: -1,
          _baseRuleCount: reused ? (reused.baseRuleCount ?? -1) : -1,
          textHash: '',
          _reusedHash: reused ? reused.textHash : '',
          _reusedRuleCount: reused ? reused.ruleCount : -1,
          css: '',
          deltaSheet: reused ? reused.deltaSheet : null,
          appendSheet: reused ? reused.appendSheet : null,
          appendCss: '',
          appendBytes: 0,
          appendRuleCount: 0,
          paletteCss: '',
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
      if (owner && owner.tagName === 'STYLE') {
        this._watchStyleNode(owner);
        const isStyleTextDirty = this.dirtyStyleNodes.has(owner);
        if (isStyleTextDirty || isCssomDirty) {
          if (isStyleTextDirty) this.dirtyStyleNodes.delete(owner);
          _sheetPaletteCache.delete(src);
        }

        if (!isStyleTextDirty && !isCssomDirty && entry.ruleCount >= 0) {
          try {
            if (src.cssRules.length === entry.ruleCount) {
              if (entry.css || entry.cssBytes > 0) applySeenMask(docSeen, 127);
              nextOrdered.push(entry);
              continue;
            }
          } catch {}
          // CSSOM `insertRule()` changed ruleCount without mutating `<style>.textContent`:
          // fall straight through to `_compileEntry` incremental append fast path with zero `textContent` read!
        }

        if (!entry.textHash && !isStyleTextDirty && !isCssomDirty && entry._reusedHash) {
          const cachedPal = _sheetPaletteCache.get(src);
          if (cachedPal && cachedPal.textHash === entry._reusedHash) {
            entry.textHash = entry._reusedHash;
          }
        }

        if (isStyleTextDirty || isCssomDirty) {
          rawStyleText = owner.textContent || '';
          const th = hashString(rawStyleText);
          if (entry.textHash && entry.textHash === th && !isCssomDirty) {
            try {
              if (src.cssRules.length === entry.ruleCount) {
                if (entry.css || entry.cssBytes > 0) applySeenMask(docSeen, 127);
                nextOrdered.push(entry);
                continue;
              }
            } catch {}
          }
          if (isStyleTextDirty && th !== entry.textHash) styleTextChanged = true;
          entry.textHash = th;
        }
      }

      if (this._compileEntry(entry, opts, isCssomDirty, rawStyleText, styleTextChanged)) {
        anyChanged = true;
        if (!majorChanged) {
          const isSmallRuntimeStyle = !!(owner && owner.tagName === 'STYLE' && !entry.crossOrigin && (entry.stats?.rewrittenRules || 0) < 30);
          if (!isSmallRuntimeStyle) majorChanged = true;
        }
      }
      if (entry.crossOrigin && !entry.cached && !entry.css && !(entry.cssBytes > 0)) {
        hasUnloadedCrossOrigin = true;
        applySeenMask(docSeen, 127);
      }
      this.dirtyCssomSheets.delete(src);
      nextOrdered.push(entry);
    }

    this.orderedEntries = nextOrdered;
    this._syncBaseLayerName();
    if (this.inlineEngine) {
      if (docSeen.bgUrl || hasUnloadedCrossOrigin) this.inlineEngine.hasCssBgUrl = true;
      else if (this.inlineEngine.hasCssBgUrl === undefined) this.inlineEngine.hasCssBgUrl = false;
    }
    if (anyChanged) {
      this._hasMajorSheetSynced = true;
      this._lastSyncMajor = majorChanged;
      if (this.doc.readyState === 'loading' || !this.nativeDarkChecked) {
        this._probeDirty = true;
      }
      if (majorChanged && this.inlineEngine && typeof this.inlineEngine.bumpSheetGen === 'function') {
        this.inlineEngine.bumpSheetGen();
      }
    } else {
      this._lastSyncMajor = false;
    }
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
                for (let r = 0; r < rlist.length; r++) {
                  try {
                    entry.appendSheet.insertRule(rlist[r], entry.appendRuleCount);
                    entry.appendRuleCount++;
                  } catch {}
                }
                entry.appendBytes += delta.css.length;
              } else {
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
        if ((entry.css || entry.cssBytes > 0) && opts && opts.seen) applySeenMask(opts.seen, 127);
        return false;
      }

      if (entry.ruleCount >= 0) this.varGraph.clearSheet(entry.id);
      const owner = src.ownerNode;
      const isStyleOwner = !!(owner && owner.tagName === 'STYLE');
      const sheetMedia = src.media ? src.media.mediaText : '';

      // Fast path for same-origin external `<link>` stylesheets (>= 80 rules): reuse cached delta + exported var defs
      // from sessionStorage across same-tab navigations and reloads (0 CSSOM crossings, ~1ms vs ~95ms!).
      const canLocalCache = !isStyleOwner && !!src.href && !forceFull && !this._isRetheming && newLen >= 80 && !this._forcedColors && !this.isSubframe && !!this.themeHash;
      const priorSeenMask = (opts && opts.seen) ? (readSeenMask(opts.seen) & 127) : 0;
      if (canLocalCache) {
        const cachedLocal = this._readSessionLocalDelta(src.href, this.themeHash, newLen, sheetMedia, priorSeenMask);
        if (cachedLocal) {
          if (cachedLocal.d && cachedLocal.d.length > 0) {
            this.varGraph.importSheetDefs(entry.id, cachedLocal.d);
          }
          if (cachedLocal.css) this._registerCachedShadowUses(cachedLocal.css);
          if (cachedLocal.sm && opts && opts.seen) applySeenMask(opts.seen, cachedLocal.sm);
          entry.ruleCount = newLen;
          entry.crossOrigin = false;
          entry.cached = true;
          const st = cachedLocal.st || [0, 0, 0];
          entry.stats = { totalRules: st[0], rewrittenRules: st[1], skippedRules: st[2] };
          entry.firstLayer = cachedLocal.fl || '';
          entry.cssBytes = cachedLocal.css.length;
          entry.css = (this.useAdopted && cachedLocal.css.length > 16384) ? '' : cachedLocal.css;
          this._setEntryDelta(entry, cachedLocal.css, 's');
          this._clearAppendSheet(entry);
          return true;
        }
      }

      // High-speed pure-JS streaming path for medium/large inline <style> sheets (>= 40 rules & >= 4 KB)
      // Small sheets (< 40 rules or < 4 KB) compile via direct CSSOM without initializing css-text-parser or hashing!
      let res;
      if (isStyleOwner && !forceFull && newLen >= 40) {
        if (!sheetMedia || sheetMedia === 'all' || sheetMedia === 'screen') {
          const cachedPal = (!styleTextChanged && entry.textHash) ? _sheetPaletteCache.get(src) : null;
          if (
            cachedPal &&
            cachedPal.textHash === entry.textHash &&
            entry.deltaSheet &&
            cachedPal.smartIcons === !!(opts && opts.smartIcons) &&
            cachedPal.forcedColors === !!(opts && opts.forcedColors) &&
            cachedPal.isSubframe === !!(opts && opts.isSubframe)
          ) {
            const paletteCss = recomputePaletteCss(cachedPal.palette, this.transformer, opts);
            if (paletteCss !== null) {
              // Zero-deltaReplaceSync live retheme: deltaSheet stays 100% untouched; update only varSheet + any CSSOM tail!
              if (cachedPal.varDefs && cachedPal.varDefs.length > 0) {
                this.varGraph.importSheetDefs(entry.id, cachedPal.varDefs);
              }
              if (cachedPal.palette.varUses.size > 0) {
                for (const [vn, mask] of cachedPal.palette.varUses) {
                  let rem = mask;
                  while (rem) {
                    const bit = rem & -rem;
                    rem ^= bit;
                    this.varGraph.addUse(vn, bit);
                  }
                }
              }
              if (cachedPal.seenMask && opts && opts.seen) applySeenMask(opts.seen, cachedPal.seenMask);
              entry.paletteCss = paletteCss;
              this._paletteRev = (this._paletteRev || 0) + 1;
              entry.ruleCount = newLen;
              entry._baseRuleCount = cachedPal.baseRuleCount;
              entry.crossOrigin = false;
              entry.cached = true;
              entry.firstLayer = cachedPal.firstLayer;
              entry.cssBytes = cachedPal.cssBytes;
              entry.css = '';
              entry.stats = { ...cachedPal.stats };
              if (cachedPal.baseRuleCount > 0 && newLen > cachedPal.baseRuleCount) {
                const tail = compileCssomSheet(src, entry.id, this.transformer, this.varGraph, opts, cachedPal.baseRuleCount);
                entry.stats.totalRules += tail.stats.totalRules;
                entry.stats.rewrittenRules += tail.stats.rewrittenRules;
                entry.stats.skippedRules += tail.stats.skippedRules;
                if (tail.css) {
                  if (!entry.appendSheet) entry.appendSheet = this._makeSheet(tail.css, 'a' + entry.id);
                  else updateStyleSheet(entry.appendSheet, tail.css);
                  entry.appendCss = tail.css;
                  entry.appendBytes = tail.css.length;
                  entry.appendRuleCount = 0;
                } else {
                  this._clearAppendSheet(entry);
                }
              } else {
                this._clearAppendSheet(entry);
              }
              return true;
            }
            _sheetPaletteCache.delete(src);
          }
          const rawText = preReadStyleText !== null ? preReadStyleText : (owner.textContent || '');
          if (rawText.length >= 4096) {
            if (!entry.textHash) entry.textHash = hashString(rawText);
            let pal = null;
            let textOpts = opts;
            if (rawText.length >= 32768) {
              const pfx = _nextPaletteId === 0 ? '--_dl-p' : `--_dl-q${_nextPaletteId}-`;
              _nextPaletteId++;
              pal = createPaletteMap(pfx);
              textOpts = opts ? { ...opts, paletteMap: pal } : { paletteMap: pal };
            }
            res = compileCssText(rawText, entry.id, this.transformer, this.varGraph, textOpts, this.win.location.href, null);
            entry._baseRuleCount = newLen;
            if (pal) {
              entry.paletteCss = emitPaletteCss(pal);
              if (entry.paletteCss) this._paletteRev = (this._paletteRev || 0) + 1;
              if (!pal.hasUntracked && entry.textHash) {
                const sm = opts && opts.seen ? readSeenMask(opts.seen) : 0;
                const firstLayer =
                  (res.layerStatements && res.layerStatements.length > 0 ? extractFirstLayerFromCss(res.layerStatements[0]) : '') ||
                  extractFirstLayerFromRules(rules) ||
                  extractFirstLayerFromCss(res.css);
                _sheetPaletteCache.set(src, {
                  textHash: entry.textHash,
                  palette: pal,
                  varDefs: this.varGraph.exportSheetDefs(entry.id),
                  baseRuleCount: newLen,
                  firstLayer,
                  cssBytes: res.css.length,
                  seenMask: sm,
                  stats: { ...res.stats },
                  smartIcons: !!(opts && opts.smartIcons),
                  forcedColors: !!(opts && opts.forcedColors),
                  isSubframe: !!(opts && opts.isSubframe),
                });
              }
            } else {
              entry.paletteCss = '';
            }
          }
        }
      }
      if (!res) {
        if (entry.paletteCss) { entry.paletteCss = ''; this._paletteRev = (this._paletteRev || 0) + 1; }
        res = compileCssomSheet(src, entry.id, this.transformer, this.varGraph, opts, 0);
        // Blink CSSOM drops pending-substitution shorthands when a longhand overrides them (e.g. Wikipedia `background: linear-gradient(..., var(--bg)); background-repeat: no-repeat;`).
        // Recompile from lossless CSS text (sync for <style>, cached non-veiled fetch for <link>).
        if (res.stats && res.stats.hasLossyShorthand) {
          if (owner && owner.tagName === 'STYLE') {
            const rawText = preReadStyleText !== null ? preReadStyleText : (owner.textContent || '');
            if (rawText) {
              this.varGraph.clearSheet(entry.id);
              res = compileCssText(rawText, entry.id, this.transformer, this.varGraph, opts, this.win.location.href, null);
              entry._baseRuleCount = newLen;
            }
          } else if (src.href && !entry.lossyFallbackRequested && this.fetchCss) {
            entry.lossyFallbackRequested = true;
            const prefetchedRaw = this._getRemoteRawCache ? this._getRemoteRawCache(src.href) : this.remoteRawCache.get(src.href);
            if (typeof prefetchedRaw === 'string' && prefetchedRaw.length > 0) {
              this.varGraph.clearSheet(entry.id);
              this._compileRemoteRawIntoEntry(entry, src.href, prefetchedRaw, this.themeHash);
              return true;
            }
            this._fetchAndCompileRemote(entry, src.href, false);
          }
        }
      }

      entry.ruleCount = newLen;
      entry.crossOrigin = false;
      entry.cached = false;
      entry.stats = res.stats;
      entry.firstLayer =
        (res.layerStatements && res.layerStatements.length > 0 ? extractFirstLayerFromCss(res.layerStatements[0]) : '') ||
        extractFirstLayerFromRules(rules) ||
        extractFirstLayerFromCss(res.css);
      entry.cssBytes = res.css.length;
      // Avoid retaining huge delta CSS strings in JS heap when Constructable Stylesheets + appendSheet handle incremental inserts
      entry.css = (this.useAdopted && res.css.length > 16384) ? '' : res.css;
      if (res.css) {
        if (!entry.deltaSheet) entry.deltaSheet = this._makeSheet(res.css, 's' + entry.id);
        else updateStyleSheet(entry.deltaSheet, res.css);
      } else if (entry.deltaSheet) {
        updateStyleSheet(entry.deltaSheet, '');
      }
      if (entry.appendSheet) {
        updateStyleSheet(entry.appendSheet, '');
        entry.appendCss = '';
        entry.appendBytes = 0;
        entry.appendRuleCount = 0;
      }

      if (canLocalCache && res.crossOriginImports.length === 0 && !(res.stats && res.stats.hasLossyShorthand)) {
        const defs = this.varGraph.exportSheetDefs(entry.id);
        const sm = opts && opts.seen ? readSeenMask(opts.seen) : 0;
        this._writeSessionLocalDelta(src.href, this.themeHash, newLen, sheetMedia, priorSeenMask, res.css, defs, entry.firstLayer, sm, res.stats);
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
            if (precompiled && opts && opts.seen) applySeenMask(opts.seen, 127);
            entry.cssBytes = precompiled.length;
            entry.css = (this.useAdopted && precompiled.length > 16384) ? '' : precompiled;
            entry.firstLayer = extractFirstLayerFromCss(precompiled);
            entry.cached = true;
            if (precompiled) this._setEntryDelta(entry, precompiled, 'r');
            this._syncBaseLayerName();
            this._writeSessionRemoteDelta(src.href, this.themeHash, precompiled, '', false);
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
            entry.firstLayer = extractFirstLayerFromCss(instantCss);
            entry.cached = true;
            if (instantCss) {
              if (!entry.deltaSheet) entry.deltaSheet = this._makeSheet(instantCss, 'r' + entry.id);
              else updateStyleSheet(entry.deltaSheet, instantCss);
            }
            if (!cachedRec.hv && !cachedRec.stale) return true; // Fresh standalone sheet: 100% done synchronously!
            // If sheet defines CSS vars or cache is stale, refresh silently in background without engaging veil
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
    const varThemeKey = `${this.transformer.hash}|${this._paletteRev || 0}`;
    if (!force && !this.varGraph.dirty && this._lastVarCss !== undefined && this._lastVarThemeKey === varThemeKey) return;
    this._lastVarThemeKey = varThemeKey;
    const parts = [buildBasePaletteVarsCss(this.transformer)];
    for (let i = 0; i < this.orderedEntries.length; i++) {
      const pc = this.orderedEntries[i].paletteCss;
      if (pc) parts.push(pc);
    }
    const vgCss = this.varGraph.emitCss(this.transformer, { smartIcons: this.transformer.theme.smartIcons });
    this._lastVarGraphCss = vgCss;
    if (vgCss) parts.push(vgCss);
    const css = parts.length === 1 ? parts[0] : parts.join('\n');
    this.metrics.varsMapped = this.varGraph.varCount;
    if (css === this._lastVarCss) return;
    this._lastVarCss = css;
    updateStyleSheet(this.varSheet, css);
    if (!skipCommit) this._commitAdoptedOrder();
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

  _getShadowBaseSheet() {
    if (!this.shadowBaseSheet && this.useAdopted && this.transformer) {
      this.shadowBaseSheet = this._makeSheet(this._buildShadowBaseCss(), 'shadow-base');
    }
    return this.shadowBaseSheet;
  },
};
