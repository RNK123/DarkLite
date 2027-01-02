// Explicit, non-recursive lazy-mixin composition attached to DarkLiteEngine.prototype.
// Forwarding stubs invoke the target mixin function directly after attaching the mixin so
// they can never self-recurse even if a method is missing or renamed during minification.

import { SUPPORTS_ADOPTED, filterNonOwnedAdopted, resetPendingQueues } from './engine-sheet-utils.js';
import { curtainMethods } from './engine-curtain.js';
import /*@lazy*/ { sheetMethods } from './engine-sheets.js';
import /*@lazy*/ { remoteMethods } from './engine-remote.js';
import /*@lazy*/ { shadowMethods } from './engine-shadow.js';
import { domMethods } from './engine-dom.js';

let _sheetMixed = false;
let _remoteMixed = false;
let _shadowMixed = false;

export function attachEngineMixins(Ctor) {
  const proto = Ctor.prototype;

  proto._ensureSheetMixin = function () {
    if (!_sheetMixed) {
      _sheetMixed = true;
      Object.assign(proto, sheetMethods);
    }
  };
  proto._ensureRemoteMixin = function () {
    if (!_remoteMixed) {
      _remoteMixed = true;
      Object.assign(proto, remoteMethods);
    }
  };
  proto._ensureShadowMixin = function () {
    if (!_shadowMixed) {
      _shadowMixed = true;
      Object.assign(proto, shadowMethods);
    }
  };

  Object.assign(proto, curtainMethods, domMethods, {
    _teardownDynamic() {
      if (this.batchRaf) {
        cancelAnimationFrame(this.batchRaf);
        this.batchRaf = 0;
      }
      if (this._initialShadowScanRaf) {
        cancelAnimationFrame(this._initialShadowScanRaf);
        this._initialShadowScanRaf = 0;
      }
      this._clearNoTransCleanup();
      if (this._htmlRescanTimer) {
        clearTimeout(this._htmlRescanTimer);
        this._htmlRescanTimer = 0;
      }
      if (this._listenerAbort) {
        try { this._listenerAbort.abort(); } catch {}
        this._listenerAbort = typeof AbortController === 'function' ? new AbortController() : null;
      }
      if (this._cleanupFallbackIframeListeners) this._cleanupFallbackIframeListeners();
      this.watchedIframes = new WeakSet();
      this.watchedLinks = new WeakSet();
      this._lastEarlyHintOk = null;
      this._teardownGen++;
      this.prefetchedVeilUrls.clear();
      this.urgentMicrotaskQueued = false;
      this.pendingUiIconScan = false;
      resetPendingQueues(this, true);
      clearTimeout(this.probeTimer);
      this.probeTimer = 0;
      clearTimeout(this.remoteVeilTimer);
      this.remoteVeilTimer = 0;
      this.pendingRemoteCount = 0;
      const oldVeil = this.remoteVeilSheet;
      this.remoteVeilSheet = null;
      this._pageRevealed = false;
      if (oldVeil && !SUPPORTS_ADOPTED && oldVeil.parentNode) {
        oldVeil.parentNode.removeChild(oldVeil);
      }

      if (this.pendingIframeObservers && this.pendingIframeObservers.size > 0) {
        for (const [, mo] of this.pendingIframeObservers) { try { mo.disconnect(); } catch {} }
        this.pendingIframeObservers.clear();
      }
      if (this.childEngines.size > 0) {
        for (const [, child] of this.childEngines) {
          try { const cw = child.win; child.destroy(); if (cw) cw.__darkliteStarted = false; } catch {}
        }
        this.childEngines.clear();
      }

      if (this.filterSheet || this.baseSheet || this.overlaySheet || this.varSheet || oldVeil || this.orderedEntries.length > 0) {
        const owned = this._getOwnedDocSheets();
        if (oldVeil) owned.push(oldVeil);
        if (owned.length > 0) this._detachDocumentSheets(owned);
      }

      if (this.sharedShadowObserver) {
        this.sharedShadowObserver.disconnect();
        this.sharedShadowObserver = null;
      }
      for (const ref of this.shadowRefs) {
        const sr = ref.deref();
        if (!sr) continue;
        if (SUPPORTS_ADOPTED && 'adoptedStyleSheets' in sr) {
          this._setAdopted(sr, filterNonOwnedAdopted(sr));
        }
      }
      this.metrics.shadowSheetsReused = 0;
      this.shadowMap = new WeakMap();
      this._shadowCount = 0;
      this._shadowAttachCache.clear();
      this.shadowRefs.clear();
      this.shadowDeltaCache.clear();
      this.shadowBaseSheet = null;
      this.shadowFormSheet = null;
      this._lastShadowRaw = '';
      this._lastShadowHash = '';
      this._lastShadowThemeHash = '';
      this._lastShadowCacheKey = '';
      this._lastShadowEntry = undefined;
      this._initialDomScanned = false;

      if (this.inlineEngine) {
        if (this.inlineEngine._dotScanTimers) {
          for (const tid of this.inlineEngine._dotScanTimers) clearTimeout(tid);
          this.inlineEngine._dotScanTimers.clear();
        }
        if (this.inlineEngine._logoProbeIdleIds) {
          const cancelIdle = typeof cancelIdleCallback === 'function' ? cancelIdleCallback : null;
          if (cancelIdle) {
            for (const id of this.inlineEngine._logoProbeIdleIds) cancelIdle(id);
          }
          this.inlineEngine._logoProbeIdleIds.clear();
        }
        if (this.inlineEngine._logoProbeTimerIds) {
          for (const tid of this.inlineEngine._logoProbeTimerIds) clearTimeout(tid);
          this.inlineEngine._logoProbeTimerIds.clear();
        }
        this.inlineEngine.restoreAll();
      }

      this.sheetEntries.clear();
      this.orderedEntries = [];
      this._hasMajorSheetSynced = false;
      this._lastSyncMajor = false;
      if (this.varGraph) this.varGraph.reset();
      this.baseSheet = null;
      this._lastBaseCss = '';
      this._baseLayerName = '';
      this._siteFixCss = '';
      this._customCssForHost = '';
      this.overlaySheet = null;
      this.varSheet = null;
      this._lastVarCss = undefined;
      this._lastVarThemeKey = '';
      this._lastVarGraphCss = '';
      this.themeHash = '';
      this.transformer = null;
      this._suspendedForPrint = false;
      this._savedInlineForPrint = false;
      this._printSavedDataAttrs = null;
    },

    _makeSheet(...a) { this._ensureSheetMixin(); return sheetMethods._makeSheet.apply(this, a); },
    _setAdopted(...a) { this._ensureSheetMixin(); return sheetMethods._setAdopted.apply(this, a); },
    _ensureOverlaySheet(...a) { this._ensureSheetMixin(); return sheetMethods._ensureOverlaySheet.apply(this, a); },
    _getOwnedDocSheets(...a) { this._ensureSheetMixin(); return sheetMethods._getOwnedDocSheets.apply(this, a); },
    _attachDocumentSheets(...a) { this._ensureSheetMixin(); return sheetMethods._attachDocumentSheets.apply(this, a); },
    _detachDocumentSheets(...a) { this._ensureSheetMixin(); return sheetMethods._detachDocumentSheets.apply(this, a); },
    _commitAdoptedOrder(...a) { this._ensureSheetMixin(); return sheetMethods._commitAdoptedOrder.apply(this, a); },
    _scheduleAdoptedCommit(...a) { this._ensureSheetMixin(); return sheetMethods._scheduleAdoptedCommit.apply(this, a); },
    _syncAllDocumentSheets(...a) { this._ensureSheetMixin(); return sheetMethods._syncAllDocumentSheets.apply(this, a); },
    _syncBaseLayerName(...a) { this._ensureSheetMixin(); return sheetMethods._syncBaseLayerName.apply(this, a); },
    _compileEntry(...a) { this._ensureSheetMixin(); return sheetMethods._compileEntry.apply(this, a); },
    _setEntryDelta(...a) { this._ensureSheetMixin(); return sheetMethods._setEntryDelta.apply(this, a); },
    _flushVarSheet(...a) { this._ensureSheetMixin(); return sheetMethods._flushVarSheet.apply(this, a); },
    _buildShadowBaseCss(...a) { this._ensureSheetMixin(); return sheetMethods._buildShadowBaseCss.apply(this, a); },
    _getShadowBaseSheet(...a) { this._ensureSheetMixin(); return sheetMethods._getShadowBaseSheet.apply(this, a); },

    _isCrossOriginHref(...a) { this._ensureRemoteMixin(); return remoteMethods._isCrossOriginHref.apply(this, a); },
    _setRemoteRawCache(...a) { this._ensureRemoteMixin(); return remoteMethods._setRemoteRawCache.apply(this, a); },
    _getRemoteRawCache(...a) { this._ensureRemoteMixin(); return remoteMethods._getRemoteRawCache.apply(this, a); },
    _setRemoteCompiledCache(...a) { this._ensureRemoteMixin(); return remoteMethods._setRemoteCompiledCache.apply(this, a); },
    _takeRemoteCompiled(...a) { this._ensureRemoteMixin(); return remoteMethods._takeRemoteCompiled.apply(this, a); },
    _takeRemoteCompiledRec(...a) { this._ensureRemoteMixin(); return remoteMethods._takeRemoteCompiledRec.apply(this, a); },
    _prefetchRemoteUrl(...a) { this._ensureRemoteMixin(); return remoteMethods._prefetchRemoteUrl.apply(this, a); },
    _watchStylesheetLink(...a) { this._ensureRemoteMixin(); return remoteMethods._watchStylesheetLink.apply(this, a); },
    _readStorageDeltaStore(...a) { this._ensureRemoteMixin(); return remoteMethods._readStorageDeltaStore.apply(this, a); },
    _readSessionRemoteDelta(...a) { this._ensureRemoteMixin(); return remoteMethods._readSessionRemoteDelta.apply(this, a); },
    _writeSessionRemoteDelta(...a) { this._ensureRemoteMixin(); return remoteMethods._writeSessionRemoteDelta.apply(this, a); },
    _readSessionLocalDelta(...a) { this._ensureRemoteMixin(); return remoteMethods._readSessionLocalDelta.apply(this, a); },
    _writeSessionLocalDelta(...a) { this._ensureRemoteMixin(); return remoteMethods._writeSessionLocalDelta.apply(this, a); },
    _queueCrossOriginImports(...a) { this._ensureRemoteMixin(); return remoteMethods._queueCrossOriginImports.apply(this, a); },
    _registerCachedShadowUses(...a) { this._ensureRemoteMixin(); return remoteMethods._registerCachedShadowUses.apply(this, a); },
    _compileRemoteRawIntoEntry(...a) { this._ensureRemoteMixin(); return remoteMethods._compileRemoteRawIntoEntry.apply(this, a); },
    _fetchAndCompileRemote(...a) { this._ensureRemoteMixin(); return remoteMethods._fetchAndCompileRemote.apply(this, a); },
    _fetchRemoteRaw(...a) { this._ensureRemoteMixin(); return remoteMethods._fetchRemoteRaw.apply(this, a); },

    _buildShadowLeanBaseCss(...a) { this._ensureShadowMixin(); return shadowMethods._buildShadowLeanBaseCss.apply(this, a); },
    _buildShadowFormCss(...a) { this._ensureShadowMixin(); return shadowMethods._buildShadowFormCss.apply(this, a); },
    _scanShadowSubtree(...a) { this._ensureShadowMixin(); return shadowMethods._scanShadowSubtree.apply(this, a); },
    _ensureSharedShadowObserver(...a) { this._ensureShadowMixin(); return shadowMethods._ensureSharedShadowObserver.apply(this, a); },
    _processShadowRoot(...a) { this._ensureShadowMixin(); return shadowMethods._processShadowRoot.apply(this, a); },
  });
}
