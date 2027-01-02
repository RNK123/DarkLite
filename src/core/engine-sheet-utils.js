// Low-level Firefox Xray-safe Constructable Stylesheet helpers and shared engine constants.

export const CURTAIN_ID = '__darklite_curtain__';
export const FONT_ONLY_CSS_RE = /^https?:\/\/(?:fonts\.googleapis\.com|fonts\.gstatic\.com|fonts\.bunny\.net|use\.typekit\.net|p\.typekit\.net|fonts\.cdnfonts\.com|fonts\.adobe\.com|rsms\.me\/inter)\b/i;
export const SKIP_PROBE_WAIT_RE = /^https?:\/\/(?:fonts\.googleapis\.com|fonts\.gstatic\.com|fonts\.bunny\.net|use\.typekit\.net|p\.typekit\.net|fonts\.cdnfonts\.com|fonts\.adobe\.com|rsms\.me\/inter|ka-f\.fontawesome\.com)\b|(?:font-?awesome|material-?icons|bootstrap-?icons|remixicon)(?:[.-][^/]*)?\.css(?:[?#]|$)/i;

export function buildVeilCss(bg, fg, bd = 'rgba(128,128,128,.25)') {
  const sel = 'body *:not(img):not(video):not(picture):not(canvas):not(svg *)';
  return (
    `html,body{background-color:${bg}!important;color:${fg}!important;color-scheme:dark!important;transition:none!important;animation-duration:0s!important;}` +
    `iframe{color-scheme:dark!important;}` +
    `${sel},${sel}::before,${sel}::after{background-color:${bg}!important;background-image:none!important;color:${fg}!important;border-color:${bd}!important;box-shadow:none!important;transition:none!important;animation-duration:0s!important;}`
  );
}

export function isLoopbackHost(h) {
  return !h || h === 'localhost' || h === '127.0.0.1' || h === '[::1]' || h === '::1' || h === '0.0.0.0';
}

export function isActiveStyleLink(link, failedLinks, win) {
  if (link.disabled || (failedLinks && failedLinks.has(link))) return false;
  const media = (link.getAttribute('media') || '').trim().toLowerCase();
  if (media && /^(?:only\s+)?print\b/.test(media) && !media.includes(',') && !link.hasAttribute('onload')) return false;
  if (media && media !== 'all' && media !== 'screen' && win && win.matchMedia) {
    try { if (!win.matchMedia(media).matches) return false; } catch {}
  }
  return true;
}

export const OWNED_SHEETS = new WeakSet();
export const CURTAIN_SHEETS = new WeakSet();

function unwrapObj(o) {
  if (!o) return o;
  try { return o.wrappedJSObject || o; } catch { return o; }
}

export function registerOwnedSheet(s, isCurtain = false) {
  if (!s) return;
  OWNED_SHEETS.add(s);
  if (isCurtain) CURTAIN_SHEETS.add(s);
  const raw = unwrapObj(s);
  if (raw && raw !== s) {
    OWNED_SHEETS.add(raw);
    if (isCurtain) CURTAIN_SHEETS.add(raw);
    try { raw.__dlOwned = true; if (isCurtain) raw.__dlCurtain = true; } catch {}
  }
  try { s.__dlOwned = true; if (isCurtain) s.__dlCurtain = true; } catch {}
}

export function isOwnedSheet(s) {
  if (!s) return false;
  if (OWNED_SHEETS.has(s) || !!s.__dlOwned) return true;
  const raw = unwrapObj(s);
  return !!raw && (OWNED_SHEETS.has(raw) || !!raw.__dlOwned);
}

export function sameSheet(a, b) {
  if (!a || !b) return false;
  if (a === b) return true;
  return unwrapObj(a) === unwrapObj(b);
}

function getSheetCtor(doc, win) {
  // Always prefer target document's realm CSSStyleSheet to avoid Firefox Xray NotAllowedError!
  try {
    if (doc && doc.defaultView && typeof doc.defaultView.CSSStyleSheet === 'function') {
      return doc.defaultView.CSSStyleSheet;
    }
  } catch {}
  try {
    const uw = win && win.wrappedJSObject;
    if (uw && typeof uw.CSSStyleSheet === 'function') return uw.CSSStyleSheet;
  } catch {}
  return typeof CSSStyleSheet === 'function' ? CSSStyleSheet : null;
}

export function readAdoptedCopy(target) {
  const out = [];
  if (!target) return out;
  try {
    const cur = target.adoptedStyleSheets;
    if (cur) {
      for (let i = 0; i < cur.length; i++) out.push(cur[i]);
    }
  } catch {}
  return out;
}

export function filterNonOwnedAdopted(target) {
  const out = [];
  if (!target) return out;
  try {
    const cur = target.adoptedStyleSheets;
    if (cur) {
      for (let i = 0; i < cur.length; i++) {
        if (!isOwnedSheet(cur[i])) out.push(cur[i]);
      }
    }
  } catch {}
  return out;
}

export const SUPPORTS_ADOPTED = (() => {
  try {
    const Ctor = getSheetCtor(typeof document !== 'undefined' ? document : null, typeof window !== 'undefined' ? window : null);
    if (!Ctor || !Ctor.prototype || typeof Ctor.prototype.replaceSync !== 'function') return false;
    return typeof Document !== 'undefined' && 'adoptedStyleSheets' in Document.prototype;
  } catch {
    return false;
  }
})();

export const ADOPTED_LOCK_ATTR = 'data-dl-adopted-lock';

export function acquireAdoptedLock(doc) {
  const rt = doc && doc.documentElement;
  if (!rt || typeof rt.getAttribute !== 'function' || typeof rt.setAttribute !== 'function') return;
  try {
    const n = (parseInt(rt.getAttribute(ADOPTED_LOCK_ATTR) || '0', 10) || 0) + 1;
    rt.setAttribute(ADOPTED_LOCK_ATTR, String(n));
  } catch {}
}

export function releaseAdoptedLock(doc) {
  const rt = doc && doc.documentElement;
  if (!rt || typeof rt.getAttribute !== 'function') return;
  try {
    const n = (parseInt(rt.getAttribute(ADOPTED_LOCK_ATTR) || '0', 10) || 0) - 1;
    if (n > 0) rt.setAttribute(ADOPTED_LOCK_ATTR, String(n));
    else if (typeof rt.removeAttribute === 'function') rt.removeAttribute(ADOPTED_LOCK_ATTR);
  } catch {}
}

export function makeStyleSheet(doc, css, tag = '', useAdopted = SUPPORTS_ADOPTED, win = null) {
  const isVeil = tag === 'curtain' || tag === 'veil';
  if (useAdopted) {
    try {
      const Ctor = getSheetCtor(doc, win);
      if (Ctor) {
        let sheet;
        try {
          sheet = new Ctor({ media: 'screen' });
        } catch {
          sheet = new Ctor();
        }
        try {
          if (sheet.media && !sheet.media.mediaText) sheet.media.mediaText = 'screen';
        } catch {}
        registerOwnedSheet(sheet, isVeil);
        try { sheet.__dlTag = tag; } catch {}
        if (css) sheet.replaceSync(css);
        return sheet;
      }
    } catch {}
  }
  const el = doc.createElement('style');
  el.media = 'screen';
  el.setAttribute('data-darklite', tag || 'delta');
  el.textContent = css || '';
  registerOwnedSheet(el, isVeil);
  return el;
}

export function updateStyleSheet(sheetObj, css) {
  if (!sheetObj) return;
  const text = css || '';
  if (typeof sheetObj.replaceSync === 'function') {
    try { sheetObj.replaceSync(text); } catch {}
    if (sheetObj.__dlFallbackEl) {
      try { sheetObj.__dlFallbackEl.textContent = text; } catch {}
    }
  } else {
    sheetObj.textContent = text;
  }
}

// Per-microtask cached stylesheet <link> list shared between curtain probing and remote prefetch
// so startup never runs duplicate `querySelectorAll('link[rel~="stylesheet" i]')` in the same tick.
export function getHeadStyleLinks(eng) {
  const doc = eng && eng.doc;
  if (!doc || typeof doc.querySelectorAll !== 'function') return [];
  const qsa = doc.querySelectorAll;
  if (eng._headLinksTick === true && eng._headLinksCache && eng._headLinksQsa === qsa) return eng._headLinksCache;
  const links = doc.querySelectorAll('link[rel~="stylesheet" i]');
  eng._headLinksCache = links;
  eng._headLinksQsa = qsa;
  eng._headLinksTick = true;
  queueMicrotask(() => {
    eng._headLinksTick = false;
    eng._headLinksCache = null;
    eng._headLinksQsa = null;
  });
  return links;
}

export function resetPendingQueues(eng, clearRemote = false) {
  eng.pendingSheetSync = false;
  eng._headLinksTick = false;
  eng._headLinksCache = null;
  eng._headLinksQsa = null;
  if (eng.pendingInlineNodes) eng.pendingInlineNodes.length = 0;
  if (eng.pendingAttrNodes) eng.pendingAttrNodes.length = 0;
  if (eng.pendingUrgentInvCtrls) eng.pendingUrgentInvCtrls.length = 0;
  if (eng.pendingShadowRoots) eng.pendingShadowRoots.length = 0;
  if (eng._pendingInlineSet) eng._pendingInlineSet.clear();
  if (eng._pendingAttrSet) eng._pendingAttrSet.clear();
  if (eng._pendingShadowSet) eng._pendingShadowSet.clear();
  if (eng.dirtySheetLinks) eng.dirtySheetLinks.clear();
  if (eng.removedSheetNodes) eng.removedSheetNodes.clear();
  if (clearRemote) {
    if (eng.dirtyCssomSheets) eng.dirtyCssomSheets.clear();
    if (eng.remoteOpInFlight) eng.remoteOpInFlight.clear();
    if (eng.failedRemoteUrls) eng.failedRemoteUrls.clear();
    if (eng.remoteFailureReasons) eng.remoteFailureReasons.clear();
  }
}
