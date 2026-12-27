// Element-level context toggle rule builder (shared by content scripts on Chromium MV3 & Firefox MV3).
import { normalizeHost } from '../core/config.js';
import { storageGet, storageSet } from './storage.js';

function cssEscIdent(s) {
  if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') return CSS.escape(s);
  return String(s).replace(/([^\w-])/g, '\\$1');
}

function buildElementSelector(el, srcUrl = '') {
  if (!el || el.nodeType !== 1) return '';
  const tag = (el.tagName || '').toLowerCase();
  if (!tag || tag === 'html' || tag === 'body') return '';

  // 1. Clean non-random element ID
  if (el.id && el.id.length <= 64 && !/^\d/.test(el.id)) {
    return `#${cssEscIdent(el.id)}`;
  }

  // 2. Image element matched by its stable filename/path tail
  if (tag === 'img') {
    const raw = srcUrl || el.currentSrc || el.getAttribute('src') || '';
    if (raw && !raw.startsWith('data:')) {
      try {
        const u = new URL(raw, location.href);
        const tail = (u.pathname.split('/').filter(Boolean).slice(-2).join('/') || u.pathname).slice(0, 80);
        if (tail && tail.length >= 3) {
          const safe = tail.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
          return `img[src*="${safe}"]`;
        }
      } catch {}
    }
  }

  // 3. Compact path with stable classes (up to 3 levels)
  const parts = [];
  let cur = el;
  for (let depth = 0; depth < 3 && cur && cur.nodeType === 1 && cur.tagName !== 'BODY' && cur.tagName !== 'HTML'; depth++) {
    const t = cur.tagName.toLowerCase();
    if (cur.id && cur.id.length <= 64 && !/^\d/.test(cur.id)) {
      parts.unshift(`#${cssEscIdent(cur.id)}`);
      break;
    }
    const clsList = typeof cur.className === 'string'
      ? cur.className.trim().split(/\s+/).filter((c) => c.length >= 2 && c.length <= 36 && !/[[\]:!/]/.test(c)).slice(0, 2)
      : [];
    if (clsList.length > 0) {
      parts.unshift(t + clsList.map((c) => `.${cssEscIdent(c)}`).join(''));
    } else if (cur.parentElement) {
      let idx = 1;
      let sib = cur.previousElementSibling;
      while (sib) {
        if (sib.tagName === cur.tagName) idx++;
        sib = sib.previousElementSibling;
      }
      parts.unshift(`${t}:nth-of-type(${idx})`);
    } else {
      parts.unshift(t);
    }
    cur = cur.parentElement;
  }
  return parts.join(' > ');
}

function escapeRegExp(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export async function toggleContextElementRule(srcUrl, lastContextTarget, queueStorageWrite) {
  const host = normalizeHost(location.hostname);
  if (!host) return false;
  let el = lastContextTarget && typeof lastContextTarget.deref === 'function' ? lastContextTarget.deref() : null;
  if ((!el || !el.isConnected) && srcUrl) {
    try {
      const imgs = document.querySelectorAll('img');
      for (let i = 0; i < imgs.length; i++) {
        if (imgs[i].currentSrc === srcUrl || imgs[i].src === srcUrl) {
          el = imgs[i];
          break;
        }
      }
    } catch {}
  }
  if (!el || !el.isConnected) return false;
  if (el.tagName === 'PATH' || el.tagName === 'G' || el.tagName === 'CIRCLE' || el.tagName === 'RECT') {
    el = el.closest('svg') || el;
  }
  const sel = buildElementSelector(el, srcUrl);
  if (!sel) return false;

  return queueStorageWrite(async () => {
    const cfg = await storageGet();
    const prevCss = (cfg.customCss && cfg.customCss[host]) || '';
    const markerStart = `/* dl-el:${sel} */`;
    const blockRe = new RegExp(`(?:^|\\n)${escapeRegExp(markerStart)}\\n[^\\n]*\\n?`, 'g');

    let nextCss;
    if (blockRe.test(prevCss)) {
      // Already customized -> remove rule to restore default behavior
      nextCss = prevCss.replace(blockRe, '\n').trim();
    } else {
      // Determine whether to restore (remove filter) or invert
      let hasFilter = el.getAttribute('data-dl-inv') === '1' || el.getAttribute('data-dl-dim') === '1';
      if (!hasFilter) {
        try {
          const f = getComputedStyle(el).filter;
          if (f && f !== 'none') hasFilter = true;
        } catch {}
      }
      const rule = hasFilter
        ? `${sel}{filter:none!important}`
        : `${sel}{filter:invert(0.9) hue-rotate(180deg)!important}`;
      nextCss = (prevCss ? prevCss.trim() + '\n' : '') + `${markerStart}\n${rule}`;
    }

    if (nextCss) cfg.customCss[host] = nextCss;
    else delete cfg.customCss[host];
    await storageSet(cfg);
    return true;
  });
}
