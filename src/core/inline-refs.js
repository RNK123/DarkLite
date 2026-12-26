export const COLOR_STYLE_ATTR_RE = /(?:color|background|border|outline|shadow|fill|stroke|--|decoration|column-rule|caret|accent|flood|stop|mask)/i;

export const inlineRefMethods = {
  _trackInvertedRef(el) {
    if (!el || (this._invertedRefMap && this._invertedRefMap.has(el))) return;
    const ref = new WeakRef(el);
    this.invertedImgs.add(ref);
    if (this._invertedRefMap) this._invertedRefMap.set(el, ref);
  },
  _trackDimmedRef(el) {
    if (!el || (this._dimmedRefMap && this._dimmedRefMap.has(el))) return;
    const ref = new WeakRef(el);
    this.dimmedEls.add(ref);
    if (this._dimmedRefMap) this._dimmedRefMap.set(el, ref);
  },
  _dropWeakRef(set, el, refMap = null) {
    if (!set || !el) return;
    if (refMap && refMap.has(el)) {
      const ref = refMap.get(el);
      set.delete(ref);
      refMap.delete(el);
      return;
    }
    for (const ref of set) {
      const node = ref.deref();
      if (!node || node === el) set.delete(ref);
    }
  },
  _dropInvertedRef(el) {
    this._dropWeakRef(this.invertedImgs, el, this._invertedRefMap);
  },
  _dropDimmedRef(el) {
    this._dropWeakRef(this.dimmedEls, el, this._dimmedRefMap);
  },
  reapplyStrippedDlMarker(el, attr) {
    if (!el || !el.isConnected || !this.transformer) return;
    if (el.getAttribute(attr) === '1') return;
    if (attr === 'data-dl-inv' && !this.smartIcons) return;
    const refMap = attr === 'data-dl-dim' ? this._dimmedRefMap : this._invertedRefMap;
    const ref = refMap ? refMap.get(el) : null;
    if (ref && ref.deref() === el) {
      el.setAttribute(attr, '1');
      if (attr === 'data-dl-dim') {
        const filt = el.style && el.style.getPropertyValue('filter');
        if (!filt) {
          if (this.checkedBackdropSig) this.checkedBackdropSig.delete(el);
          if (typeof this.scheduleUiIconScan === 'function') this.scheduleUiIconScan(el.parentElement || el);
        }
      }
      return;
    }
    if (attr === 'data-dl-inv' && el.tagName === 'IMG' && this.smartIcons && this.probedImgs && this.probedImgs.has(el)) {
      this.probedImgs.delete(el);
      if (this.probedBgSvgs) this.probedBgSvgs.delete(el);
      this.checkImage(el);
    }
  },
  _hasLiveLightZones() {
    if (this.invCtrlEls.size === 0 && this.onLightEls.size === 0) {
      this._hasLightZone = false;
      return false;
    }
    for (const ref of this.invCtrlEls) {
      const el = ref.deref();
      if (!el || !el.isConnected || el.getAttribute('data-dl-inv-ctrl') !== '1') this.invCtrlEls.delete(ref);
      else { this._hasLightZone = true; return true; }
    }
    for (const ref of this.onLightEls) {
      const el = ref.deref();
      if (!el || !el.isConnected || el.getAttribute('data-dl-on-light') !== '1') this.onLightEls.delete(ref);
      else { this._hasLightZone = true; return true; }
    }
    this._hasLightZone = false;
    return false;
  },
};
