// Tiny MAIN-world hook (~40 lines, zero allocations per rule) for open Shadow DOM & CSS-in-JS.
// Uses primitive string CustomEvent.detail for 100% Xray safety in both Chromium and Firefox.
(() => {
  if (window.__darkliteHooked) return;
  if (window.__dlBootState && window.__dlBootState.skip) return;
  window.__darkliteHooked = true;

  const EVT = '__dl_hook__';
  let queued = false;
  let forceDirty = false;
  let lastAppendSheet = null;
  let lastAppendLen = -1;

  function notifyCssom(force) {
    if (window.__dlBootState && window.__dlBootState.skip) return;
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
      const root = origAttachShadow.call(this, init);
      if (init && init.mode === 'open') {
        const host = this;
        queueMicrotask(() => {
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
        if (this.__dlOwned) return origInsert.call(this, rule, index);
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
        if (!this.__dlOwned) {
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
        if (!this.__dlOwned) {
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
          if (!self.__dlOwned) notifyCssom(true);
          return sheet;
        });
      };
    }
  }

  // 3. Intercept Document & ShadowRoot adoptedStyleSheets assignments (Lit, FAST, Shoelace, MDN)
  let docAdoptedQueued = false;
  const shadowAdoptedQueued = new WeakSet();
  try {
    const docDesc = typeof Document !== 'undefined' && Object.getOwnPropertyDescriptor(Document.prototype, 'adoptedStyleSheets');
    if (docDesc && docDesc.configurable && typeof docDesc.set === 'function') {
      Object.defineProperty(Document.prototype, 'adoptedStyleSheets', {
        configurable: true,
        enumerable: docDesc.enumerable,
        get: docDesc.get,
        set(val) {
          docDesc.set.call(this, val);
          if (!window.__dlSettingAdopted && !docAdoptedQueued) {
            docAdoptedQueued = true;
            queueMicrotask(() => {
              docAdoptedQueued = false;
              window.dispatchEvent(new CustomEvent(EVT, { detail: 'adopted' }));
            });
          }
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
        get: srDesc.get,
        set(val) {
          srDesc.set.call(this, val);
          const sr = this;
          if (!window.__dlSettingAdopted && sr && sr.host && !shadowAdoptedQueued.has(sr)) {
            shadowAdoptedQueued.add(sr);
            queueMicrotask(() => {
              shadowAdoptedQueued.delete(sr);
              if (sr.host && sr.host.isConnected) {
                sr.host.dispatchEvent(new CustomEvent(EVT, { detail: 'shadow-adopted', bubbles: false, composed: true }));
              }
            });
          }
        },
      });
    }
  } catch {}
})();
