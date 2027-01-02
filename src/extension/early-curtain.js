(() => {
  'use strict';
  if (window.__dlBootDone || window.__darkliteStarted) return;
  window.__dlBootDone = 1;
  const d = document;
  if (d.readyState === 'complete') return;
  if (d.contentType && !/html|xhtml/i.test(d.contentType)) return;
  const h = (location.hostname || '').toLowerCase().replace(/^www\./, '');
  const lb = !h || h === 'localhost' || h === '127.0.0.1' || h === '[::1]' || h === '::1' || h === '0.0.0.0';
  const pDark = !!(window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches);
  const hm = (host, pat) => {
    const p = String(pat || '').trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, '').replace(/^\*\./, '').replace(/^www\./, '');
    return !!p && (host === p || host.endsWith('.' + p));
  };
  let cfg = null, rawCfg = '';
  try {
    let raw = null;
    if (window.sessionStorage) raw = sessionStorage.getItem('__dl_cfg_v1__');
    if (raw) { rawCfg = typeof raw === 'string' ? raw : ''; cfg = typeof raw === 'string' ? JSON.parse(raw) : raw; }
  } catch {}
  const skip = (reason) => {
    window.__dlBootState = { skip: true, reason, rawCfg, cfg };
    try { if (d.documentElement) d.documentElement.setAttribute('data-dl-skip', reason || '1'); } catch {}
  };
  let bg = '#181a1b', fg = '#e8e6e3', forced = false, autoDetect = true;
  if (cfg && typeof cfg === 'object') {
    if (cfg.enabled === false) { skip('global-off'); return; }
    let ov = null;
    const ovs = cfg.siteOverrides;
    if (ovs && typeof ovs === 'object') {
      let bestLen = -1;
      const ks = Object.keys(ovs);
      for (let i = 0; i < ks.length; i++) {
        if (hm(h, ks[i]) && ks[i].length > bestLen) { ov = ovs[ks[i]]; bestLen = ks[i].length; }
      }
    }
    if (ov && typeof ov === 'object') {
      if (ov.enabled === false) { skip('site-excluded'); return; }
      if (ov.enabled === true) forced = true;
    }
    if (!forced && cfg.schedule) {
      if (cfg.schedule.mode === 'system' && !pDark) { skip('schedule-off'); return; }
      if (cfg.schedule.mode === 'time') {
        const sp = String(cfg.schedule.start || '20:00').split(':'), ep = String(cfg.schedule.end || '07:00').split(':');
        const sm = (+sp[0] || 0) * 60 + (+sp[1] || 0), em = (+ep[0] || 0) * 60 + (+ep[1] || 0);
        const now = new Date(), cm = now.getHours() * 60 + now.getMinutes();
        const active = sm === em ? true : (sm < em ? (cm >= sm && cm < em) : (cm >= sm || cm < em));
        if (!active) { skip('schedule-off'); return; }
      }
    }
    if (!forced) {
      if (cfg.listMode === 'include') {
        const inc = cfg.includedSites;
        let ok = false;
        if (Array.isArray(inc)) { for (let i = 0; i < inc.length; i++) if (hm(h, inc[i])) { ok = true; break; } }
        if (!ok) { skip('not-included'); return; }
      } else {
        const ex = cfg.excludedSites;
        if (Array.isArray(ex)) { for (let i = 0; i < ex.length; i++) if (hm(h, ex[i])) { skip('site-excluded'); return; } }
      }
    }
    if (cfg.bgColor) bg = cfg.bgColor;
    if (cfg.textColor) fg = cfg.textColor;
    if (cfg.autoDetectDark === false) autoDetect = false;
    if (ov && typeof ov === 'object') {
      if (ov.bgColor) bg = ov.bgColor;
      if (ov.textColor) fg = ov.textColor;
      if (ov.autoDetectDark === false) autoDetect = false;
    }
  }
  if (autoDetect && !forced) {
    if (!lb) {
      const hk = (pDark ? '1:' : '0:') + h;
      try {
        const sr = window.sessionStorage && sessionStorage.getItem('__dl_nd_v2__');
        if (sr && (sr === hk + '|e' || sr.startsWith(hk + '|e|'))) { skip('native-dark-cache'); return; }
      } catch {}
    }
    const rt = d.documentElement;
    if (rt) {
      const dkA = /^(?:dark|dim|night|black|oled|amoled|midnight|dracula|nord|obsidian|slate|dark-theme|dark-mode|dark_dimmed|dark_high_contrast|dark-dimmed|dark_default|darker)$/i;
      const ltA = /^(?:light|day|white|bright|light-theme|light-mode|light_default|daylight)$/i;
      const dkC = /(?:^|\s)(?:dark|theme-dark|theme-darker|theme-midnight|dark-mode|dark-theme|darkmode|night-mode|nightmode|is-dark|mode-dark|tw-root--theme-dark|skin-theme-clientpref-night|v-theme--dark|chakra-ui-dark|bp4-dark|bp5-dark|cds--g90|cds--g100|sl-theme-dark|pf-v5-theme-dark)(?:\s|$)/i;
      const checkEl = (el) => {
        if (!el || el.nodeType !== 1) return false;
        if (el.hasAttribute('dark')) {
          const v = (el.getAttribute('dark') || '').trim().toLowerCase();
          if (v !== 'false' && v !== '0' && v !== 'no') return true;
        }
        const cm = (el.getAttribute('data-color-mode') || '').trim().toLowerCase();
        if (cm === 'dark' || (cm === 'auto' && pDark && !ltA.test((el.getAttribute('data-dark-theme') || '').trim()))) return true;
        const ats = ['data-theme', 'data-bs-theme', 'data-mode', 'data-color-scheme', 'data-scheme', 'data-appearance', 'data-mantine-color-scheme', 'data-mui-color-scheme', 'data-joy-color-scheme', 'data-chakra-theme'];
        for (let i = 0; i < ats.length; i++) {
          const v = (el.getAttribute(ats[i]) || '').trim().toLowerCase();
          if (!v || ltA.test(v)) continue;
          if (dkA.test(v)) return true;
          if ((v === 'auto' || v === 'system') && pDark && i >= 3 && i <= 7) return true;
        }
        const cls = typeof el.className === 'string' ? el.className : '';
        if (cls && (dkC.test(cls) || (pDark && /(?:^|\s)skin-theme-clientpref-os(?:\s|$)/i.test(cls)))) return true;
        return false;
      };
      if (checkEl(rt) || checkEl(d.body)) { skip('native-dark'); return; }
      try {
        const ms = d.querySelectorAll('meta[name="color-scheme" i]');
        for (let i = 0; i < ms.length; i++) {
          const c = (ms[i].getAttribute('content') || '').toLowerCase();
          if (/\bonly\s+dark\b|^dark$/.test(c.trim()) || (pDark && /\bdark\b/.test(c))) { skip('native-dark'); return; }
        }
      } catch {}
    }
  }
  const sel = 'body *:not(img):not(video):not(picture):not(canvas):not(svg *)';
  const css = 'html,body{background-color:' + bg + '!important;color:' + fg + '!important;color-scheme:dark!important;transition:none!important;animation-duration:0s!important;}iframe{color-scheme:dark!important;}' + sel + ',' + sel + '::before,' + sel + '::after{background-color:' + bg + '!important;background-image:none!important;color:' + fg + '!important;border-color:rgba(128,128,128,.25)!important;box-shadow:none!important;transition:none!important;animation-duration:0s!important;}';
  const setAd = (arr) => {
    window.__dlSettingAdopted = true;
    const rt = d.documentElement;
    let lk = 0;
    try {
      if (rt) {
        lk = (parseInt(rt.getAttribute('data-dl-adopted-lock') || '0', 10) || 0) + 1;
        rt.setAttribute('data-dl-adopted-lock', String(lk));
      }
    } catch {}
    try {
      d.adoptedStyleSheets = arr;
      if (arr.length > 0 && d.adoptedStyleSheets && d.adoptedStyleSheets.length < arr.length) return false;
      return true;
    } catch {
      try {
        const uw = d.defaultView || window.wrappedJSObject || null;
        if (uw && typeof uw.Array === 'function') {
          const pa = new uw.Array();
          for (let i = 0; i < arr.length; i++) pa.push(arr[i]);
          d.adoptedStyleSheets = pa;
          if (arr.length > 0 && d.adoptedStyleSheets && d.adoptedStyleSheets.length < arr.length) return false;
          return true;
        }
      } catch {}
      return false;
    } finally {
      try {
        if (rt) {
          const n = (parseInt(rt.getAttribute('data-dl-adopted-lock') || '0', 10) || 0) - 1;
          if (n > 0) rt.setAttribute('data-dl-adopted-lock', String(n));
          else rt.removeAttribute('data-dl-adopted-lock');
        }
      } catch {}
      window.__dlSettingAdopted = false;
    }
  };
  let boot = null;
  const SC = (d.defaultView && typeof d.defaultView.CSSStyleSheet === 'function' && d.defaultView.CSSStyleSheet)
    || (window.wrappedJSObject && typeof window.wrappedJSObject.CSSStyleSheet === 'function' && window.wrappedJSObject.CSSStyleSheet)
    || (typeof CSSStyleSheet === 'function' && CSSStyleSheet);
  if (SC && 'adoptedStyleSheets' in d) {
    try {
      let s;
      try { s = new SC({ media: 'screen' }); } catch { s = new SC(); }
      try { if (s.media && !s.media.mediaText) s.media.mediaText = 'screen'; } catch {}
      s.replaceSync(css);
      try { s.__dlOwned = true; s.__dlCurtain = true; } catch {}
      const cur = d.adoptedStyleSheets;
      const next = [];
      if (cur) for (let i = 0; i < cur.length; i++) next.push(cur[i]);
      next.push(s);
      if (setAd(next)) boot = s;
    } catch {}
  }
  if (!boot) {
    try {
      const hostEl = d.head || d.documentElement;
      if (hostEl && !d.getElementById('__darklite_curtain__')) {
        const st = d.createElement('style');
        st.id = '__darklite_curtain__';
        st.media = 'screen';
        st.textContent = css;
        hostEl.appendChild(st);
        boot = st;
      }
    } catch {}
  }
  if (boot) {
    window.__dlBootCurtain = boot;
    window.__dlBootState = { bg, fg, rawCfg, cfg };
    window.__dlBootTimer = setTimeout(() => {
      const b = window.__dlBootCurtain;
      if (!b) return;
      window.__dlBootCurtain = null;
      if (typeof b.replaceSync === 'function' && 'adoptedStyleSheets' in d) {
        try {
          const cur = d.adoptedStyleSheets;
          const next = [];
          if (cur) for (let i = 0; i < cur.length; i++) if (cur[i] !== b) next.push(cur[i]);
          setAd(next);
        } catch {}
      } else if (b.parentNode) {
        try { b.parentNode.removeChild(b); } catch {}
      }
    }, 2200);
  }
})();
