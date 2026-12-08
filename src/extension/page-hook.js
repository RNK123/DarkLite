// Tiny MAIN-world hook (~40 lines, zero allocations per rule) for open Shadow DOM & CSS-in-JS.
// Uses primitive string CustomEvent.detail for 100% Xray safety in both Chromium and Firefox.
(() => {
  if (window.__darkliteHooked) return;
  window.__darkliteHooked = true;

  const EVT = '__dl_hook__';
  let queued = false;
  let forceDirty = false;

  function notifyCssom(force) {
    if (force) forceDirty = true;
    if (queued) return;
    queued = true;
    queueMicrotask(() => {
      const f = forceDirty;
      queued = false;
      forceDirty = false;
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
        const needCheck = index !== undefined && !(queued && forceDirty);
        const len = needCheck && this.cssRules ? this.cssRules.length : 0;
        const res = origInsert.call(this, rule, index);
        // Append at end can be incrementally compiled; insert in middle requires full sheet pass
        const isAppend = index === undefined || (needCheck && index >= len);
        notifyCssom(!isAppend);
        return res;
      };
    }

    const origDelete = proto.deleteRule;
    if (typeof origDelete === 'function') {
      proto.deleteRule = function (index) {
        const res = origDelete.call(this, index);
        if (!this.__dlOwned) notifyCssom(true);
        return res;
      };
    }

    const origReplaceSync = proto.replaceSync;
    if (typeof origReplaceSync === 'function') {
      proto.replaceSync = function (text) {
        const res = origReplaceSync.call(this, text);
        if (!this.__dlOwned) notifyCssom(true);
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
})();
