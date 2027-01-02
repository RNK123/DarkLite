// Tiny MAIN-world hook (~40 lines, zero allocations per rule) for open Shadow DOM & CSS-in-JS.
// Uses primitive string CustomEvent.detail for 100% Xray safety in both Chromium and Firefox.
(() => {
  const isSkipped = () => {
    try {
      const rt = (typeof document !== 'undefined' && document) ? document.documentElement : null;
      return !!(rt && rt.hasAttribute && rt.hasAttribute('data-dl-skip'));
    } catch { return false; }
  };

  const ADOPTED_LOCK_ATTR = 'data-dl-adopted-lock';
  const isAdoptedLocked = () => {
    try {
      if (window.__dlSettingAdopted) return true;
      const rt = (typeof document !== 'undefined' && document) ? document.documentElement : null;
      return !!(rt && rt.hasAttribute && rt.hasAttribute(ADOPTED_LOCK_ATTR));
    } catch { return false; }
  };

  function install() {
    if (window.__darkliteHooked) return;
    window.__darkliteHooked = true;

    const EVT = '__dl_hook__';
    const ownedSheets = new WeakSet();
    const isOwnedSheet = (s) => !!(s && (s.__dlOwned || ownedSheets.has(s)));
    const recordOwnedFromAdopted = (val, prev) => {
      if (!val || !val.length) return;
      try {
        let allOwned = true;
        for (let i = 0; i < val.length; i++) {
          const s = val[i];
          if (s && (typeof s === 'object' || typeof s === 'function') && !ownedSheets.has(s) && !s.__dlOwned) {
            allOwned = false;
            break;
          }
        }
        if (allOwned) return;
        const prevLen = prev ? prev.length : 0;
        let prevSet = null;
        if (prevLen > 0) {
          prevSet = new Set();
          for (let i = 0; i < prevLen; i++) prevSet.add(prev[i]);
        }
        for (let i = 0; i < val.length; i++) {
          const s = val[i];
          if (!s || (typeof s !== 'object' && typeof s !== 'function')) continue;
          if (ownedSheets.has(s) || (prevSet && prevSet.has(s))) continue;
          ownedSheets.add(s);
        }
      } catch {}
    };
    let queued = false;
    let forceDirty = false;
    let lastAppendSheet = null;
    let lastAppendLen = -1;

    function notifyCssom(force) {
      if (isSkipped()) return;
      if (force) forceDirty = true;
      if (queued) return;
      queued = true;
      queueMicrotask(() => {
        const f = forceDirty;
        queued = false;
        forceDirty = false;
        lastAppendSheet = null;
        lastAppendLen = -1;
        window.dispatchEvent(new CustomEvent(EVT, { detail: f ? 'cssom:force' : 'cssom' }));
      });
    }

    // 1. Intercept open attachShadow calls (batched macrotask for detached SPA hydration!)
    const origAttachShadow = Element.prototype.attachShadow;
    if (typeof origAttachShadow === 'function') {
      let detachedHosts = null;
      let detachedTimer = 0;
      Element.prototype.attachShadow = function (init) {
        let mode;
        try { mode = init && init.mode; } catch { mode = undefined; }
        const root = origAttachShadow.call(this, init);
        if (mode === 'open') {
          try {
            const host = this;
            queueMicrotask(() => {
              if (isSkipped()) return;
              if (host.isConnected) {
                host.dispatchEvent(new CustomEvent(EVT, { detail: 'shadow', bubbles: false, composed: true }));
              } else {
                if (!detachedHosts) detachedHosts = [];
                detachedHosts.push(host);
                if (!detachedTimer) {
                  detachedTimer = setTimeout(() => {
                    detachedTimer = 0;
                    const list = detachedHosts;
                    detachedHosts = null;
                    if (!list) return;
                    for (let i = 0; i < list.length; i++) {
                      if (list[i].isConnected) {
                        list[i].dispatchEvent(new CustomEvent(EVT, { detail: 'shadow', bubbles: false, composed: true }));
                      }
                    }
                  }, 0);
                }
              }
            });
          } catch {}
        }
        return root;
      };
    }

    // 2. Intercept CSS-in-JS mutations (Emotion, styled-components, MUI, JSS, Lit replaceSync)
    const proto = typeof CSSStyleSheet !== 'undefined' && CSSStyleSheet.prototype;
    if (proto) {
      const origInsert = proto.insertRule;
      if (typeof origInsert === 'function') {
        proto.insertRule = function (rule, index) {
          if (isOwnedSheet(this)) return origInsert.call(this, rule, index);
          const needCheck = !(queued && forceDirty);
          let len = 0;
          if (needCheck) {
            if (this === lastAppendSheet && index === lastAppendLen) {
              len = lastAppendLen;
            } else {
              len = this.cssRules ? this.cssRules.length : 0;
            }
          }
          const res = origInsert.call(this, rule, index);
          // Per CSSOM spec, omitting index inserts at 0 (only an append when sheet was empty!)
          const isAppend = needCheck && (index === undefined ? len === 0 : index >= len);
          if (isAppend) {
            lastAppendSheet = this;
            lastAppendLen = len + 1;
          } else {
            lastAppendSheet = null;
            lastAppendLen = -1;
            this.__dlVer = (this.__dlVer || 0) + 1;
          }
          notifyCssom(!isAppend);
          return res;
        };
      }

      const origDelete = proto.deleteRule;
      if (typeof origDelete === 'function') {
        proto.deleteRule = function (index) {
          const res = origDelete.call(this, index);
          if (!isOwnedSheet(this)) {
            this.__dlVer = (this.__dlVer || 0) + 1;
            notifyCssom(true);
          }
          return res;
        };
      }

      const origReplaceSync = proto.replaceSync;
      if (typeof origReplaceSync === 'function') {
        proto.replaceSync = function (text) {
          const res = origReplaceSync.call(this, text);
          if (!isOwnedSheet(this)) {
            this.__dlVer = (this.__dlVer || 0) + 1;
            notifyCssom(true);
          }
          return res;
        };
      }

      const origReplace = proto.replace;
      if (typeof origReplace === 'function') {
        proto.replace = function (text) {
          const self = this;
          return origReplace.call(this, text).then((sheet) => {
            if (!isOwnedSheet(self)) {
              self.__dlVer = (self.__dlVer || 0) + 1;
              notifyCssom(true);
            }
            return sheet;
          });
        };
      }
    }

    // 3. Intercept Document & ShadowRoot adoptedStyleSheets assignments & ObservableArray mutators (Lit, FAST, Shoelace, MDN)
    let docAdoptedQueued = false;
    const shadowAdoptedQueued = new WeakSet();
    const wrappedAdoptedArrays = new WeakSet();
    const MUTATORS = ['push', 'pop', 'shift', 'unshift', 'splice'];

    function queueDocAdopted() {
      if (isSkipped() || isAdoptedLocked() || docAdoptedQueued) return;
      docAdoptedQueued = true;
      queueMicrotask(() => {
        docAdoptedQueued = false;
        window.dispatchEvent(new CustomEvent(EVT, { detail: 'adopted' }));
      });
    }

    function queueShadowAdopted(sr) {
      if (isSkipped() || isAdoptedLocked() || !sr || !sr.host || shadowAdoptedQueued.has(sr)) return;
      shadowAdoptedQueued.add(sr);
      queueMicrotask(() => {
        shadowAdoptedQueued.delete(sr);
        if (sr.host && sr.host.isConnected) {
          sr.host.dispatchEvent(new CustomEvent(EVT, { detail: 'shadow-adopted', bubbles: false, composed: true }));
        }
      });
    }

    function wrapAdoptedArray(arr, onMutate) {
      if (!arr || (typeof arr !== 'object' && typeof arr !== 'function') || wrappedAdoptedArrays.has(arr)) return arr;
      wrappedAdoptedArrays.add(arr);
      for (let i = 0; i < MUTATORS.length; i++) {
        const m = MUTATORS[i];
        const orig = arr[m];
        if (typeof orig !== 'function') continue;
        try {
          Object.defineProperty(arr, m, {
            configurable: true,
            writable: true,
            enumerable: false,
            value() {
              const res = orig.apply(this, arguments);
              onMutate();
              return res;
            },
          });
        } catch {}
      }
      return arr;
    }

    try {
      const docDesc = typeof Document !== 'undefined' && Object.getOwnPropertyDescriptor(Document.prototype, 'adoptedStyleSheets');
      if (docDesc && docDesc.configurable && typeof docDesc.set === 'function') {
        Object.defineProperty(Document.prototype, 'adoptedStyleSheets', {
          configurable: true,
          enumerable: docDesc.enumerable,
          get() {
            const arr = docDesc.get ? docDesc.get.call(this) : undefined;
            if (window.__dlSettingAdopted) return arr;
            return wrapAdoptedArray(arr, queueDocAdopted);
          },
          set(val) {
            const locked = isAdoptedLocked();
            if (locked) {
              const allKnownOwned = val && val.length > 0 && val.length <= 4 && (() => {
                for (let i = 0; i < val.length; i++) if (!isOwnedSheet(val[i])) return false;
                return true;
              })();
              if (!allKnownOwned) {
                const prev = docDesc.get ? docDesc.get.call(this) : null;
                recordOwnedFromAdopted(val, prev);
              }
              docDesc.set.call(this, val);
              return;
            }
            docDesc.set.call(this, val);
            queueDocAdopted();
          },
        });
      }
    } catch {}

    try {
      const srDesc = typeof ShadowRoot !== 'undefined' && Object.getOwnPropertyDescriptor(ShadowRoot.prototype, 'adoptedStyleSheets');
      if (srDesc && srDesc.configurable && typeof srDesc.set === 'function') {
        Object.defineProperty(ShadowRoot.prototype, 'adoptedStyleSheets', {
          configurable: true,
          enumerable: srDesc.enumerable,
          get() {
            const arr = srDesc.get ? srDesc.get.call(this) : undefined;
            if (window.__dlSettingAdopted) return arr;
            const sr = this;
            return wrapAdoptedArray(arr, () => queueShadowAdopted(sr));
          },
          set(val) {
            const locked = isAdoptedLocked();
            if (locked) {
              const allKnownOwned = val && val.length > 0 && val.length <= 4 && (() => {
                for (let i = 0; i < val.length; i++) if (!isOwnedSheet(val[i])) return false;
                return true;
              })();
              if (!allKnownOwned) {
                const prev = srDesc.get ? srDesc.get.call(this) : null;
                recordOwnedFromAdopted(val, prev);
              }
              srDesc.set.call(this, val);
              return;
            }
            srDesc.set.call(this, val);
            queueShadowAdopted(this);
          },
        });
      }
    } catch {}
  }

  if (isSkipped()) {
    if (!window.__dlHookPending) {
      window.__dlHookPending = true;
      const onInstall = () => {
        if (!isSkipped()) {
          window.__dlHookPending = false;
          if (typeof window.removeEventListener === 'function') window.removeEventListener('__dl_hook_install__', onInstall);
          install();
        }
      };
      window.addEventListener('__dl_hook_install__', onInstall);
    }
  } else {
    install();
  }
})();
