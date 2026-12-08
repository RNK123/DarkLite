// Document stylesheet management, Xray-safe adoptedStyleSheets attachment, entry compilation,
// variable sheet flushing, and lazy shadow base stylesheet creation attached to DarkLiteEngine.prototype.

import /*@lazy*/ { compileCssomSheet } from './sheet-engine.js';
import /*@lazy*/ { compileCssText } from './sheet-text.js';
import /*@lazy*/ { buildOverlayCss, hashString } from './sheet-base-css.js';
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

export const sheetMethods = {
  _makeSheet(css, tag = '') {
    return makeStyleSheet(this.doc, css, tag, this.useAdopted, this.win);
  },

  _setAdopted(target, sheets, skipVerify = false) {
    if (!target) return false;
    this._settingAdopted = true;
    this.win.__dlSettingAdopted = true;
    try {
      target.adoptedStyleSheets = sheets;
      if (!skipVerify && sheets.length > 0 && target.adoptedStyleSheets && target.adoptedStyleSheets.length < sheets.length) {
        return false;
      }
      return true;
    } catch {
      // Firefox Xray fallback: copy into page-realm Array if sandbox Array setter fails
      try {
        const uw = (this.doc && this.doc.defaultView) || this.win.wrappedJSObject;
        if (uw && typeof uw.Array === 'function') {
          const arr = new uw.Array();
          for (let i = 0; i < sheets.length; i++) arr.push(sheets[i]);
          target.adoptedStyleSheets = arr;
          if (!skipVerify && sheets.length > 0 && target.adoptedStyleSheets && target.adoptedStyleSheets.length < sheets.length) {
            return false;
          }
          return true;
        }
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

    // Prune removed stylesheets cleanly
    for (const [src, entry] of this.sheetEntries) {
      if (!seen.has(src)) {
        this.varGraph.clearSheet(entry.id);
        this.sheetEntries.delete(src);
        anyChanged = true;
      }
    }

    const nextOrdered = [];
    const docSeen = { bg: false, bgImg: false, bgUrl: false, shadow: false, textShadow: false, border: false, fill: false, stroke: false };
    const opts = { smartIcons: this.transformer.theme.smartIcons, seen: docSeen, isSubframe: this.isSubframe };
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
          importSheets: [],
          crossOrigin: false,
          cached: false,
          stats: { totalRules: 0, rewrittenRules: 0, skippedRules: 0 },
        };
        this.sheetEntries.set(src, entry);
      }

      // Avoid reading/hashing massive `<style>.textContent` (e.g. 975 KB) on CSSOM `insertRule()` or live re-theme
      // unless the `<style>` node's text/children were actually mutated!
      const owner = src.ownerNode;
      let rawStyleText = null;
      if (owner && owner.tagName === 'STYLE') {
        this._watchStyleNode(owner);
        const isStyleTextDirty = this.dirtyStyleNodes.has(owner);
        if (isStyleTextDirty) this.dirtyStyleNodes.delete(owner);

        if (!isStyleTextDirty && entry.textHash && !this.dirtyCssomSheets.has(src)) {
          try {
            if (src.cssRules.length === entry.ruleCount) {
              if (entry.css || entry.cssBytes > 0) {
                docSeen.bg = true;
                docSeen.bgImg = true;
                docSeen.shadow = true;
                docSeen.textShadow = true;
                docSeen.border = true;
                docSeen.fill = true;
                docSeen.stroke = true;
              }
              nextOrdered.push(entry);
              continue;
            }
          } catch {}
          // CSSOM `insertRule()` changed ruleCount without mutating `<style>.textContent`:
          // fall straight through to `_compileEntry` incremental append fast path with zero `textContent` read!
        } else if (!isStyleTextDirty && !entry.textHash && entry._reusedHash && !this.dirtyCssomSheets.has(src)) {
          // Live theme slider re-theme: reuse cached scan hash directly if ruleCount matches!
          try {
            if (src.cssRules.length === entry._reusedRuleCount && this.scannedCache.has(entry._reusedHash)) {
              entry.textHash = entry._reusedHash;
            }
          } catch {}
        }

        if (!entry.textHash || isStyleTextDirty || this.dirtyCssomSheets.has(src)) {
          rawStyleText = owner.textContent || '';
          const th = hashString(rawStyleText);
          if (entry.textHash && entry.textHash === th && !this.dirtyCssomSheets.has(src)) {
            try {
              if (src.cssRules.length === entry.ruleCount) {
                if (entry.css || entry.cssBytes > 0) {
                  docSeen.bg = true;
                  docSeen.bgImg = true;
                  docSeen.shadow = true;
                  docSeen.textShadow = true;
                  docSeen.border = true;
                  docSeen.fill = true;
                  docSeen.stroke = true;
                }
                nextOrdered.push(entry);
                continue;
              }
            } catch {}
          }
          entry.textHash = th;
        }
      }

      if (this._compileEntry(entry, opts, this.dirtyCssomSheets.has(src), rawStyleText)) {
        anyChanged = true;
      }
      if (entry.crossOrigin && !entry.cached && !entry.css && !(entry.cssBytes > 0)) {
        hasUnloadedCrossOrigin = true;
        // An earlier pending cross-origin sheet may declare bg/border/shadow rules once fetched;
        // preserve transparent/none resets in subsequent sheets so late remote rules never clobber them!
        docSeen.bg = true;
        docSeen.bgImg = true;
        docSeen.shadow = true;
        docSeen.textShadow = true;
        docSeen.border = true;
        docSeen.fill = true;
        docSeen.stroke = true;
      }
      this.dirtyCssomSheets.delete(src);
      nextOrdered.push(entry);
    }

    this.orderedEntries = nextOrdered;
    if (this.inlineEngine) {
      if (docSeen.bgUrl || hasUnloadedCrossOrigin) this.inlineEngine.hasCssBgUrl = true;
      else if (this.inlineEngine.hasCssBgUrl === undefined) this.inlineEngine.hasCssBgUrl = false;
    }
    if (anyChanged) {
      this._probeDirty = true;
      if (this.inlineEngine && typeof this.inlineEngine.bumpSheetGen === 'function') {
        this.inlineEngine.bumpSheetGen();
      }
    }
    return anyChanged;
  },

  _compileEntry(entry, opts, forceFull = false, preReadStyleText = null) {
    const src = entry.src;
    try {
      const rules = src.cssRules; // throws SecurityError on cross-origin
      const newLen = rules.length;

      // Incremental append fast path (e.g. Emotion / styled-components / MUI insertRule at end!)
      if (!forceFull && entry.ruleCount > 0 && newLen > entry.ruleCount && entry.deltaSheet && !entry.crossOrigin) {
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

      if (!forceFull && entry.ruleCount === newLen && entry.ruleCount >= 0 && !entry.crossOrigin) {
        if ((entry.css || entry.cssBytes > 0) && opts && opts.seen) {
          opts.seen.bg = true;
          opts.seen.bgImg = true;
          opts.seen.shadow = true;
          opts.seen.textShadow = true;
          opts.seen.border = true;
          opts.seen.fill = true;
          opts.seen.stroke = true;
        }
        return false;
      }

      if (entry.ruleCount >= 0) this.varGraph.clearSheet(entry.id);
      // High-speed pure-JS streaming path for medium/large inline <style> sheets (>= 40 rules & >= 4 KB)
      // Small sheets (< 40 rules or < 4 KB) compile via direct CSSOM without even initializing css-text-parser!
      const owner = src.ownerNode;
      let res;
      let tailRes = null;
      if (owner && owner.tagName === 'STYLE' && !forceFull) {
        const sheetMedia = src.media ? src.media.mediaText : '';
        if (!sheetMedia || sheetMedia === 'all' || sheetMedia === 'screen') {
          const cachedScan = entry.textHash ? (this.scannedCache.get(entry.textHash) || null) : null;
          if (cachedScan) {
            res = compileCssText('', entry.id, this.transformer, this.varGraph, opts, this.win.location.href, cachedScan);
            // Preserve any dynamic CSSOM `insertRule()` rules appended after `<style>` text on live re-theme!
            if (entry._baseRuleCount > 0 && newLen > entry._baseRuleCount) {
              tailRes = compileCssomSheet(src, entry.id, this.transformer, this.varGraph, opts, entry._baseRuleCount);
            }
          } else if (newLen >= 40) {
            const rawText = preReadStyleText !== null ? preReadStyleText : (owner.textContent || '');
            if (rawText.length >= 4096) {
              const key = entry.textHash || hashString(rawText);
              const hitScan = this.scannedCache.get(key) || null;
              res = compileCssText(rawText, entry.id, this.transformer, this.varGraph, opts, this.win.location.href, hitScan);
              entry._baseRuleCount = newLen;
              if (!hitScan && res.scanned) {
                if (this.scannedCache.size >= 24) this.scannedCache.delete(this.scannedCache.keys().next().value);
                this.scannedCache.set(key, res.scanned);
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
              res = compileCssText(rawText, entry.id, this.transformer, this.varGraph, opts, this.win.location.href, null);
              entry._baseRuleCount = newLen;
            }
          } else if (src.href && !entry.lossyFallbackRequested && this.fetchCss) {
            entry.lossyFallbackRequested = true;
            const prefetchedRaw = this.remoteRawCache.get(src.href);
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
      entry.stats = res.stats;
      if (tailRes) {
        entry.stats.totalRules += tailRes.stats.totalRules;
        entry.stats.rewrittenRules += tailRes.stats.rewrittenRules;
        entry.stats.skippedRules += tailRes.stats.skippedRules;
      }
      entry.cssBytes = res.css.length;
      // Avoid retaining huge delta CSS strings in JS heap when Constructable Stylesheets + appendSheet handle incremental inserts
      entry.css = (this.useAdopted && res.css.length > 16384) ? '' : res.css;
      if (res.css) {
        if (!entry.deltaSheet) entry.deltaSheet = this._makeSheet(res.css, 's' + entry.id);
        else updateStyleSheet(entry.deltaSheet, res.css);
      } else if (entry.deltaSheet) {
        updateStyleSheet(entry.deltaSheet, '');
      }
      if (tailRes && tailRes.css) {
        if (this.useAdopted) {
          if (!entry.appendSheet) entry.appendSheet = this._makeSheet(tailRes.css, 'a' + entry.id);
          else updateStyleSheet(entry.appendSheet, tailRes.css);
          entry.appendCss = tailRes.css;
          entry.appendBytes = tailRes.css.length;
          entry.appendRuleCount = 0;
        } else {
          entry.css = entry.css ? entry.css + '\n' + tailRes.css : tailRes.css;
          entry.cssBytes = entry.css.length;
          updateStyleSheet(entry.deltaSheet, entry.css);
        }
      } else if (entry.appendSheet) {
        updateStyleSheet(entry.appendSheet, '');
        entry.appendCss = '';
        entry.appendBytes = 0;
        entry.appendRuleCount = 0;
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
          // Fast path 1: 0-ms synchronous compile if prefetched raw CSS is already in memory!
          const prefetchedRaw = this.remoteRawCache.get(src.href);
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
            entry.css = instantCss;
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

  _flushVarSheet(skipCommit = false) {
    if (!this.varSheet || !this.transformer) return;
    if (!this.varGraph.dirty && this._lastVarCss !== undefined) return;
    const css = this.varGraph.emitCss(this.transformer, { smartIcons: this.transformer.theme.smartIcons });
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
