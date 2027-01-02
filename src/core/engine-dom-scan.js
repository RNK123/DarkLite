// Extracted initial DOM scan, shadow-root time-sliced scan, queue helpers,
// MAIN-world hook dispatch, and pending flush attached to DarkLiteEngine.prototype via engine-dom.js.

import { resetPendingQueues, acquireAdoptedLock, releaseAdoptedLock } from './engine-sheet-utils.js';
import { NON_SHADOW_TAGS } from './engine-dom-constants.js';

export const domScanMethods = {
  // Fast cold-init DOM scan: 1 native C++ QSA for inline/SVG/img/iframe + ultra-lean shadow-root scan
  // (avoids 5,000x JS `hasAttributes`/`namespaceURI`/`hasAttribute` crossings on large pages!).
  _scanInitialDom(body) {
    if (!body || !this.active || this.mode !== 'dynamic' || !this.inlineEngine) return;
    const root = this.doc.documentElement;
    if (root && root.hasAttribute('style')) this.inlineEngine.processElement(root, 'HTML');
    this.inlineEngine.processElement(body, 'BODY');
    if (body.shadowRoot) this._processShadowRoot(body.shadowRoot);

    const smartIcons = this.inlineEngine.smartIcons;
    const isRealDom = typeof body.children === 'object' && typeof body.getElementsByTagName === 'function';
    let qsaSel = '[style]';
    if (!isRealDom) {
      qsaSel = '[style],[bgcolor],[text],[color],[fill],[stroke],[flood-color],svg,text,marker,image,img,iframe';
    } else {
      if (body.getElementsByTagName('svg').length > 0) {
        qsaSel += ',svg,text,marker,image,[fill],[stroke],[flood-color]';
      }
      if (smartIcons && body.getElementsByTagName('img').length > 0) {
        qsaSel += ',img';
      }
      if (body.getElementsByTagName('iframe').length > 0) {
        qsaSel += ',iframe';
      }
      if (body.getElementsByTagName('table').length > 0 || body.getElementsByTagName('font').length > 0 ||
          body.getElementsByTagName('hr').length > 0 || body.getElementsByTagName('marquee').length > 0) {
        qsaSel += ',[bgcolor],[text],[color]';
      }
    }
    const els = body.querySelectorAll(qsaSel);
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

    // Time-sliced ShadowRoot discovery using live HTMLCollection (skips NON_SHADOW_TAGS + ~2ms sync budget)
    if (typeof body.getElementsByTagName === 'function') {
      const all = body.getElementsByTagName('*');
      const total = all.length;
      if (total > 0) {
        if (total <= 256) {
          acquireAdoptedLock(this.doc);
          try {
            for (let i = 0; i < total; i++) {
              const el = all[i];
              if (el && !NON_SHADOW_TAGS.has(el.tagName)) {
                const sr = el.shadowRoot;
                if (sr) this._processShadowRoot(sr);
              }
            }
          } finally {
            releaseAdoptedLock(this.doc);
          }
        } else {
          const scanChunk = (startIdx, budgetMs) => {
            let end = startIdx > 0 ? performance.now() + budgetMs : 0;
            const curLen = all.length;
            acquireAdoptedLock(this.doc);
            try {
              for (let i = startIdx; i < curLen; i++) {
                if (i > startIdx && (i & 255) === 0) {
                  const now = performance.now();
                  if (!end) end = now + budgetMs;
                  else if (now >= end) {
                    const nextIdx = i;
                    const schedule = typeof requestAnimationFrame === 'function' ? requestAnimationFrame : (fn) => setTimeout(fn, 0);
                    this._initialShadowScanRaf = schedule(() => {
                      this._initialShadowScanRaf = 0;
                      if (!this.active || this.mode !== 'dynamic') return;
                      scanChunk(nextIdx, 4.0);
                    });
                    return;
                  }
                }
                const el = all[i];
                if (el && !NON_SHADOW_TAGS.has(el.tagName)) {
                  const sr = el.shadowRoot;
                  if (sr) this._processShadowRoot(sr);
                }
              }
            } finally {
              releaseAdoptedLock(this.doc);
            }
          };
          scanChunk(0, 2.0);
        }
      }
    }
  },

  _enqueueInlineNode(node) {
    if (!node) return;
    if (this._pendingInlineSet) {
      if (this._pendingInlineSet.has(node)) return;
      this._pendingInlineSet.add(node);
    }
    if (this.pendingInlineNodes) this.pendingInlineNodes.push(node);
  },

  _enqueueAttrNode(node) {
    if (!node) return;
    if (this.pendingAttrNodes) {
      if (this._pendingAttrSet) {
        if (this._pendingAttrSet.has(node)) return;
        this._pendingAttrSet.add(node);
      }
      this.pendingAttrNodes.push(node);
    } else {
      this._enqueueInlineNode(node);
    }
  },

  _enqueueShadowRoot(sr) {
    if (!sr) return;
    if (this._pendingShadowSet) {
      if (this._pendingShadowSet.has(sr)) return;
      this._pendingShadowSet.add(sr);
    }
    if (this.pendingShadowRoots) this.pendingShadowRoots.push(sr);
  },

  notifyShadowRoot(sr) {
    if (!sr || !this.active || this.mode !== 'dynamic') return;
    this._enqueueShadowRoot(sr);
    this._scheduleUrgentSync();
  },

  notifyCssom(force = false) {
    if (!this.active || this.mode !== 'dynamic') return;
    if (force) {
      for (const src of this.sheetEntries.keys()) this.dirtyCssomSheets.add(src);
      if (this.shadowRefs && this.shadowRefs.size > 0) {
        for (const ref of this.shadowRefs) {
          const sr = ref.deref();
          if (!sr) {
            this.shadowRefs.delete(ref);
            continue;
          }
          if (!sr.host || !sr.host.isConnected) continue;
          const rec = this.shadowMap.get(sr);
          if (rec && sr.adoptedStyleSheets && sr.adoptedStyleSheets.length > 0) {
            rec.settled = false;
            this._enqueueShadowRoot(sr);
          }
        }
      }
    }
    this.pendingSheetSync = true;
    this._scheduleUrgentSync();
  },

  notifyAdopted() {
    if (!this.active || this.mode !== 'dynamic' || this._settingAdopted) return;
    this.pendingSheetSync = true;
    this._scheduleUrgentSync();
  },

  _handleHookEvent(e) {
    if (!this.active || this.mode !== 'dynamic') return;
    const d = e && e.detail;
    const tag = typeof d === 'string' ? d : (d && d.t);
    if (!tag) return;
    if (tag === 'shadow' || tag === 'shadow-adopted') {
      if (tag === 'shadow-adopted' && this._settingAdopted) return;
      const path = typeof e.composedPath === 'function' ? e.composedPath() : null;
      const host = (path && path[0]) || e.target;
      const sr = host && host.shadowRoot;
      if (sr) {
        const rec = this.shadowMap.get(sr);
        if (rec) rec.settled = false;
        this.notifyShadowRoot(sr);
      }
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
      resetPendingQueues(this, false);
      return;
    }

    const t0 = performance.now();
    let sheetsSynced = false;

    if (this.pendingSheetSync) {
      this.pendingSheetSync = false;
      if (this.removedSheetNodes && this.removedSheetNodes.size > 0) {
        for (const node of this.removedSheetNodes) {
          if (!node.isConnected && node.sheet && this.sheetEntries && this.sheetEntries.has(node.sheet)) {
            this.dirtyCssomSheets.delete(node.sheet);
          }
        }
        this.removedSheetNodes.clear();
      }
      if (this.dirtySheetLinks && this.dirtySheetLinks.size > 0) this.dirtySheetLinks.clear();
      sheetsSynced = this._syncAllDocumentSheets();
      this._commitAdoptedOrder();
    }

    let processedShadowRoots = null;
    if (this.pendingShadowRoots.length > 0) {
      const unique = this._pendingShadowSet ? this.pendingShadowRoots.splice(0) : Array.from(new Set(this.pendingShadowRoots.splice(0)));
      if (this._pendingShadowSet) this._pendingShadowSet.clear();
      processedShadowRoots = new Set();
      const srBudgetEnd = isUrgent ? performance.now() + 2.5 : Infinity;
      acquireAdoptedLock(this.doc);
      try {
        for (let i = 0; i < unique.length; i++) {
          if (i === 0 || performance.now() < srBudgetEnd) {
            const sr = unique[i];
            processedShadowRoots.add(sr);
            this._processShadowRoot(sr);
          } else {
            for (let j = i; j < unique.length; j++) this._enqueueShadowRoot(unique[j]);
            this._scheduleBatch();
            break;
          }
        }
      } finally {
        releaseAdoptedLock(this.doc);
      }
    }

    if (this.pendingInlineNodes.length > 0) {
      const nodes = this.pendingInlineNodes.splice(0);
      if (this._pendingInlineSet) this._pendingInlineSet.clear();
      const budgetMs = isUrgent ? 1.5 : 3.5;
      this.inlineEngine.processSync(nodes, budgetMs, (target, isSubtree) => {
        if (isSubtree) this._scanShadowSubtree(target);
        else if (!processedShadowRoots || !processedShadowRoots.has(target)) {
          this._processShadowRoot(target);
        }
      });
      if (this.pendingShadowRoots.length > 0) this._scheduleBatch();
    }

    if (this.pendingAttrNodes && this.pendingAttrNodes.length > 0) {
      const attrNodes = this.pendingAttrNodes.splice(0);
      if (this._pendingAttrSet) this._pendingAttrSet.clear();
      const budgetMs = isUrgent ? 1.5 : 3.5;
      if (typeof this.inlineEngine.processAttrSync === 'function') {
        this.inlineEngine.processAttrSync(attrNodes, budgetMs);
      } else {
        this.inlineEngine.processSync(attrNodes, budgetMs, null);
      }
    }

    this._flushVarSheet();
    if (this.pendingUrgentInvCtrls && this.pendingUrgentInvCtrls.length > 0 && this.inlineEngine && !this._hasActiveVeil()) {
      const urgentInv = this.pendingUrgentInvCtrls.splice(0);
      if (typeof this.inlineEngine.scanInvertedControls === 'function') {
        this.inlineEngine.scanInvertedControls(urgentInv);
      }
    }
    if (sheetsSynced && this._lastSyncMajor !== false) this._scheduleUiIconScan(this.doc.body);
    const updateElapsed = Math.round((performance.now() - t0) * 100) / 100;
    this.metrics.lastUpdateMs = updateElapsed;
    this.metrics.mutationPasses = (this.metrics.mutationPasses || 0) + 1;
    this.metrics.totalUpdateMs = Math.round(((this.metrics.totalUpdateMs || 0) + updateElapsed) * 100) / 100;
    if (updateElapsed > (this.metrics.maxUpdateMs || 0)) this.metrics.maxUpdateMs = updateElapsed;
    if (sheetsSynced) this._recomputeDeltaMetrics();
  },
};
