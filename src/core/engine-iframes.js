// Same-origin `srcdoc` / `about:blank` iframe mirroring and child engine lifecycle
// attached to DarkLiteEngine.prototype via engine-dom.js.

export const iframeMethods = {
  _checkIframe(iframe) {
    if (!iframe || !this.active || this.mode !== 'dynamic') return;
    if (!this.watchedIframes.has(iframe)) {
      this.watchedIframes.add(iframe);
      const gen = this._teardownGen;
      const onLoad = () => {
        if (gen === this._teardownGen && this.active && this.mode === 'dynamic') this._tryAttachIframe(iframe);
      };
      if (this._listenerAbort) {
        iframe.addEventListener('load', onLoad, { signal: this._listenerAbort.signal });
      } else {
        iframe.addEventListener('load', onLoad);
        if (!this._fallbackIframeListeners) this._fallbackIframeListeners = [];
        this._fallbackIframeListeners.push([iframe, 'load', onLoad]);
      }
    }
    this._tryAttachIframe(iframe);
  },

  _unwatchEmptyIframeDoc(iframe) {
    const mo = this.pendingIframeObservers && iframe ? this.pendingIframeObservers.get(iframe) : null;
    if (mo) { try { mo.disconnect(); } catch {} this.pendingIframeObservers.delete(iframe); }
  },

  _isIframeDocWiped(child, curDoc) {
    if (!child || !curDoc) return false;
    if (child._lastDocEl && curDoc.documentElement && child._lastDocEl !== curDoc.documentElement) return true;
    if (child.active && child.mode === 'dynamic') {
      const primary = child.filterSheet || child.baseSheet;
      if (primary) {
        if (typeof primary.replaceSync === 'function' && child.useAdopted) {
          const cur = curDoc.adoptedStyleSheets;
          if (!cur || cur.length === 0) return true;
        } else if (primary.nodeType === 1 && !primary.isConnected) {
          return true;
        }
      }
    }
    return false;
  },

  _pruneDetachedIframes() {
    const hasPending = this.pendingIframeObservers && this.pendingIframeObservers.size > 0;
    const hasChildren = this.childEngines && this.childEngines.size > 0;
    if (!hasPending && !hasChildren) { this._iframesDirty = false; return; }
    if (this._iframesDirty === false) {
      // Even without DOM removals, a reused connected iframe can swap `contentDocument`
      // or get wiped via `document.open()/write()`.
      if (hasChildren) {
        for (const [frame, child] of this.childEngines) {
          let staleDoc = false;
          try {
            const curDoc = frame.contentDocument;
            if (curDoc && (curDoc !== child.doc || this._isIframeDocWiped(child, curDoc))) staleDoc = true;
          } catch {}
          if (staleDoc) {
            try { const cw = child.win; child.destroy(); if (cw) cw.__darkliteStarted = false; } catch {}
            this.childEngines.delete(frame);
            if (this.active && this.mode === 'dynamic' && frame.isConnected) this._tryAttachIframe(frame);
          }
        }
      }
      return;
    }
    this._iframesDirty = false;
    for (const [f, obs] of this.pendingIframeObservers || []) {
      if (!f.isConnected || this.childEngines.has(f)) { try { obs.disconnect(); } catch {} this.pendingIframeObservers.delete(f); }
    }
    for (const [frame, child] of this.childEngines || []) {
      let staleDoc = false;
      if (frame.isConnected) {
        try {
          const curDoc = frame.contentDocument;
          if (curDoc && (curDoc !== child.doc || this._isIframeDocWiped(child, curDoc))) staleDoc = true;
        } catch {}
      }
      if (!frame.isConnected || staleDoc) {
        try { const cw = child.win; child.destroy(); if (cw) cw.__darkliteStarted = false; } catch {}
        this.childEngines.delete(frame);
        if (staleDoc && this.active && this.mode === 'dynamic') this._tryAttachIframe(frame);
      }
    }
  },

  _watchEmptyIframeDoc(iframe, idoc) {
    if (!iframe || !idoc || !this.pendingIframeObservers || this.pendingIframeObservers.has(iframe) || typeof MutationObserver !== 'function') return;
    if (this.pendingIframeObservers.size > 0) this._pruneDetachedIframes();
    try {
      const mo = new MutationObserver(() => {
        if (!this.active || this.mode !== 'dynamic' || !iframe.isConnected || this.childEngines.has(iframe)) {
          this._unwatchEmptyIframeDoc(iframe);
          return;
        }
        const curDoc = iframe.contentDocument || idoc;
        const hasContent =
          (curDoc.body && (curDoc.body.childElementCount > 0 || (curDoc.body.textContent && curDoc.body.textContent.trim().length > 0))) ||
          (curDoc.styleSheets && curDoc.styleSheets.length > 0);
        if (hasContent) {
          this._unwatchEmptyIframeDoc(iframe);
          this._tryAttachIframe(iframe);
        }
      });
      mo.observe(idoc, { childList: true, subtree: true });
      this.pendingIframeObservers.set(iframe, mo);
    } catch {}
  },

  _tryAttachIframe(iframe) {
    if (!iframe || !iframe.isConnected) return;
    const existing = this.childEngines.get(iframe);
    if (existing) {
      let curDoc = null;
      try { curDoc = iframe.contentDocument; } catch { return; }
      if (curDoc && existing.doc === curDoc && existing.win && existing.win.__darkliteStarted && !this._isIframeDocWiped(existing, curDoc)) return;
      // Reused iframe swapped contentDocument or wiped via document.open()/write(): tear down stale child engine
      try { const cw = existing.win; existing.destroy(); if (cw) cw.__darkliteStarted = false; } catch {}
      this.childEngines.delete(iframe);
    }
    try {
      const iwin = iframe.contentWindow;
      const idoc = iframe.contentDocument;
      if (!iwin || !idoc || iwin === this.win || iwin.__darkliteStarted) return;
      const hasSrcdoc = iframe.hasAttribute('srcdoc');
      const rawSrc = (iframe.getAttribute('src') || '').trim().toLowerCase();
      const srcAttrIsBlank = !rawSrc || rawSrc === 'about:blank' || rawSrc.startsWith('about:blank#') ||
        rawSrc.startsWith('about:blank?') || rawSrc.startsWith('about:srcdoc') || rawSrc.startsWith('javascript:');
      const href = (iwin.location && iwin.location.href) || '';
      const isBlankLike = !href || href === 'about:blank' || href.startsWith('about:srcdoc') || srcAttrIsBlank;
      // Regular http(s) same-origin iframes run their own content script instance
      if (!hasSrcdoc && !isBlankLike) return;
      if (!idoc.documentElement) return;
      const hasContent = hasSrcdoc ||
        (idoc.body && (idoc.body.childElementCount > 0 || (idoc.body.textContent && idoc.body.textContent.trim().length > 0))) ||
        (idoc.styleSheets && idoc.styleSheets.length > 0);
      if (!hasContent) {
        this._watchEmptyIframeDoc(iframe, idoc);
        return;
      }
      this._unwatchEmptyIframeDoc(iframe);
      iwin.__darkliteStarted = true;
      const child = new this.constructor({
        doc: idoc,
        win: iwin,
        host: this.host,
        fetchCss: this.fetchCss,
        cacheCompiledCss: this.cacheCompiledCss,
        probeImage: this.probeImage,
      });
      this.childEngines.set(iframe, child);
      child.applyEarlyCurtain(this.config);
      child.start(this.config);
      child._lastDocEl = idoc.documentElement;
    } catch {
      // Cross-origin iframe -> ignore silently
    }
  },

  _attachPrintListeners() {
    if (!this._printMediaQuery && this.win && this.win.matchMedia) {
      try {
        this._printMediaQuery = this.win.matchMedia('print');
        if (this._printMediaQuery && typeof this._printMediaQuery.addEventListener === 'function') {
          this._printMediaQuery.addEventListener('change', this._onPrintMediaChange);
        }
      } catch {}
    }
    this.win.addEventListener('beforeprint', this._onBeforePrint);
    this.win.addEventListener('afterprint', this._onAfterPrint);
  },

  _detachPrintListeners() {
    this.win.removeEventListener('beforeprint', this._onBeforePrint);
    this.win.removeEventListener('afterprint', this._onAfterPrint);
    if (this._printMediaQuery) {
      try { this._printMediaQuery.removeEventListener('change', this._onPrintMediaChange); } catch {}
    }
  },

  _cleanupFallbackIframeListeners() {
    if (!this._fallbackIframeListeners || this._fallbackIframeListeners.length === 0) return;
    for (let i = 0; i < this._fallbackIframeListeners.length; i++) {
      const [el, evt, fn] = this._fallbackIframeListeners[i];
      try { el.removeEventListener(evt, fn); } catch {}
    }
    this._fallbackIframeListeners.length = 0;
  },

  _suspendForPrint() {
    if (this._suspendedForPrint || this._destroyed || !this.active) return;
    this._suspendedForPrint = true;
    this._savedInlineForPrint = false;
    if (this.inlineEngine && typeof this.inlineEngine.restoreAll === 'function') {
      try { this.inlineEngine.restoreAll(); this._savedInlineForPrint = true; } catch {}
    }
    if (this.childEngines && this.childEngines.size > 0) {
      for (const [, child] of this.childEngines) {
        try { if (typeof child._suspendForPrint === 'function') child._suspendForPrint(); } catch {}
      }
    }
    this._printSavedDataAttrs = [];
    try {
      const els = this.doc.querySelectorAll ? this.doc.querySelectorAll('[data-dl-inv],[data-dl-inv-ctrl],[data-dl-dim],[data-dl-scrim],[data-dl-on-light],[data-dl-pseudo-bar],[data-dl-media-under]') : [];
      for (let i = 0; i < els.length; i++) {
        const el = els[i];
        for (const attr of ['data-dl-inv', 'data-dl-inv-ctrl', 'data-dl-dim', 'data-dl-scrim', 'data-dl-on-light', 'data-dl-pseudo-bar', 'data-dl-media-under']) {
          if (el.hasAttribute(attr)) {
            this._printSavedDataAttrs.push([el, attr, el.getAttribute(attr)]);
            el.removeAttribute(attr);
          }
        }
      }
    } catch {}
  },

  _restoreFromPrint() {
    if (!this._suspendedForPrint) return;
    this._suspendedForPrint = false;
    const saved = this._printSavedDataAttrs;
    this._printSavedDataAttrs = null;
    if (saved && saved.length > 0) {
      for (let i = 0; i < saved.length; i++) {
        const [el, attr, val] = saved[i];
        try { if (el && el.isConnected !== false) el.setAttribute(attr, val); } catch {}
      }
    }
    if (this._savedInlineForPrint && this.active && this.mode === 'dynamic' && !this._destroyed) {
      this._savedInlineForPrint = false;
      try { if (this.inlineEngine && typeof this.inlineEngine.scanSubtree === 'function' && this.doc.body) this.inlineEngine.scanSubtree(this.doc.body); } catch {}
    }
    if (this.childEngines && this.childEngines.size > 0) {
      for (const [, child] of this.childEngines) {
        try { if (typeof child._restoreFromPrint === 'function') child._restoreFromPrint(); } catch {}
      }
    }
  },
};
