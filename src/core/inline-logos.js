// Smart monochrome dark logo/icon detection for <img> and external SVG URLs/data-URIs,
// including pre-paint rAF eager probes, 16x16 canvas sampling, and remote OffscreenCanvas relay,
// attached to InlineEngine.prototype.

import { parseColor } from './color-parse.js';
import { relativeLuminance } from './color-math.js';
import { isDarkMonochromeRasterData } from './raster-logo.js';

const MAX_SVG_TEXT_CACHE = 128;
const MAX_LOGO_URL_CACHE = 256;
const MAX_LOGO_PROBES = 96;
const EAGER_LOGO_PROBES = 16;
const PROBE_SIZE = 16;
const RASTER_EXT_RE = /\.(?:png|jpe?g|webp|gif|avif|bmp|ico)(?:[?#]|$)/i;

export const inlineLogoMethods = {
  /**
   * Smart, ultra-cheap monochrome dark logo/icon detection for `<img>`.
   * Zero CORS network re-fetches; inspects data-URI SVGs purely as text, and uses a tiny
   * 16x16 idle IntersectionObserver probe strictly for small transparent logos/icons.
   */
  scanImages(root) {
    const imgs = root.querySelectorAll('img');
    if (!imgs.length) return;
    for (let i = 0; i < imgs.length; i++) {
      this.checkImage(imgs[i]);
    }
  },

  _attachImgLoadListener(img) {
    if (!img || this.loadListenedImgs.has(img)) return;
    this.loadListenedImgs.add(img);
    img.addEventListener('load', () => {
      if (img.isConnected && !this.probedImgs.has(img)) {
        this._scheduleLogoProbe(img);
      }
    }, { once: true });
  },

  checkImage(img) {
    if (!this.smartIcons || !img || this.probedImgs.has(img)) return;
    const src = img.currentSrc || img.getAttribute('src') || '';
    const hasSrcset = !!(img.getAttribute('srcset') || (img.parentElement && img.parentElement.tagName === 'PICTURE'));

    if (!src && !hasSrcset) {
      // Lazy JS-hydrated image whose src/srcset will be assigned shortly
      this._attachImgLoadListener(img);
      return;
    }

    // Fast path 1: skip obvious photographic formats unless srcset/<picture> may pick PNG/SVG
    if (src && !hasSrcset && /\.(?:jpe?g|avif|bmp)(?:[?#]|$)/i.test(src)) {
      this.probedImgs.add(img);
      return;
    }

    // Fast path 2: inline data:image/svg+xml inspected without any canvas decode!
    if (src && /^data:image\/svg\+xml/i.test(src) && src.length < 8192) {
      this.probedImgs.add(img);
      if (this._isDarkMonochromeSvgDataUri(src)) {
        this._markInverted(img);
      }
      return;
    }

    // Fast path 3: reuse cached pixel-probe verdict for repeated URLs (e.g. chart watermarks / table icons)
    // with ZERO canvas work and WITHOUT consuming `MAX_LOGO_PROBES` budget!
    const isSvgSrc = /\.svg(?:[?#]|$)/i.test(src);
    const attrW = parseInt(img.getAttribute('width') || '', 10) || 0;
    const attrH = parseInt(img.getAttribute('height') || '', 10) || 0;
    const iw = attrW || img.naturalWidth;
    const ih = attrH || img.naturalHeight;
    const isSmallUiIcon = (iw > 0 && ih > 0 && iw <= 48 && ih <= 48) ||
      (isSvgSrc && iw > 0 && ih > 0 && iw <= 64 && ih <= 64);
    const cachedUrlVerdict = this._getCachedLogoVerdict(src, isSmallUiIcon, isSvgSrc);
    if (cachedUrlVerdict !== undefined) {
      if (!cachedUrlVerdict) {
        this.probedImgs.add(img);
        return;
      }
      this._eagerLogoQueue.push(img);
      if (!this._eagerLogoRafId) {
        const sched = typeof requestAnimationFrame === 'function' ? requestAnimationFrame : (fn) => setTimeout(fn, 0);
        this._eagerLogoRafId = sched(() => this._flushEagerLogos());
      }
      return;
    }

    // Fast path 4: eager probe for navbar logos & small UI icons inside buttons/headers (zero flash!)
    if (this.probeCount >= MAX_LOGO_PROBES) return;
    if (!img.complete || img.naturalWidth === 0) {
      // Lazy-loaded (`loading="lazy"`) or in-flight image: wait for load event without burning probedImgs!
      this._attachImgLoadListener(img);
      return;
    }
    const queued = this.probeCount + this._eagerLogoQueue.length;
    if (queued < EAGER_LOGO_PROBES || (isSmallUiIcon && queued < EAGER_LOGO_PROBES + 16)) {
      // Coalesce eager logo probes into the immediate pre-paint rAF (zero flash AND zero synchronous canvas/layout in activate!)
      this._eagerLogoQueue.push(img);
      if (!this._eagerLogoRafId) {
        const sched = typeof requestAnimationFrame === 'function' ? requestAnimationFrame : (fn) => setTimeout(fn, 0);
        this._eagerLogoRafId = sched(() => this._flushEagerLogos());
      }
      return;
    }
    if (typeof IntersectionObserver !== 'undefined') {
      if (!this.imgObserver) {
        this.imgObserver = new IntersectionObserver((entries) => {
          for (let i = 0; i < entries.length; i++) {
            if (!entries[i].isIntersecting) continue;
            const target = entries[i].target;
            this.imgObserver.unobserve(target);
            this._scheduleLogoProbe(target);
          }
        }, { rootMargin: '120px' });
      }
      this.imgObserver.observe(img);
    } else {
      this._scheduleLogoProbe(img);
    }
  },

  _isDarkMonochromeSvgText(svgText, symbolId = '') {
    if (!svgText || typeof svgText !== 'string') return false;
    let slice = svgText;
    if (symbolId) {
      const escaped = symbolId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const idRe = new RegExp(`<([a-z][\\w:-]*)\\b[^>]*\\bid\\s*=\\s*["']${escaped}["'][^>]*>`, 'i');
      const m = idRe.exec(svgText);
      if (!m) return false;
      const tag = m[1];
      const start = m.index;
      if (m[0].endsWith('/>')) {
        slice = m[0];
      } else {
        const closeTag = `</${tag}>`;
        const closeIdx = svgText.toLowerCase().indexOf(closeTag.toLowerCase(), start + m[0].length);
        slice = closeIdx !== -1 ? svgText.slice(start, closeIdx + closeTag.length) : svgText.slice(start, start + 4096);
      }
    }

    if (!/<(?:svg|symbol|path|rect|circle|ellipse|line|polyline|polygon|g)\b/i.test(slice)) return false;
    if (/<image\b/i.test(slice)) return false;

    // Strip <clipPath> and <mask> blocks so white Figma clipPath rects never fool monochrome detection
    const clean = slice
      .replace(/<clipPath\b[\s\S]*?<\/clipPath>/gi, '')
      .replace(/<mask\b[\s\S]*?<\/mask>/gi, '');

    const matches = clean.matchAll(/\b(?:fill|stroke|stop-color)\s*[:=]\s*["']?([^"';>)\n]+)/gi);
    let total = 0;
    let dark = 0;
    let vivid = 0;
    for (const m of matches) {
      const v = m[1].trim().toLowerCase();
      if (!v || v === 'none' || v === 'transparent' || v === 'inherit' || v.startsWith('url(')) continue;
      if (v === 'currentcolor') {
        // Inside isolated external <img> / background-image SVGs, currentColor resolves to black
        if (!symbolId) { total++; dark++; }
        continue;
      }
      const p = parseColor(v);
      if (!p || p[3] <= 0.05) continue;
      const lum = relativeLuminance(p[0], p[1], p[2]);
      const spread = Math.max(p[0], p[1], p[2]) - Math.min(p[0], p[1], p[2]);
      // Already-light neutral ink (white/light-gray text or shapes) -> NEVER invert!
      if (lum > 0.35 && spread <= 44) return false;
      if (spread > 92 || (spread > 44 && lum > 0.08) || lum > 0.35) {
        vivid++;
        continue;
      }
      total++;
      if ((lum < 0.22 && spread < 45) || (lum < 0.065 && spread < 110)) dark++;
    }

    // No explicit fill/stroke in SVG defaults to solid black!
    if (total === 0 && vivid === 0) return /<(?:path|circle|rect|polygon|polyline|line|ellipse|text)\b/i.test(clean);
    if (vivid === 0) return dark > 0 && dark === total;
    // Allow horizontal brand wordmarks with a colored mark + predominantly dark letters (e.g. SubQ, Suez)
    if (dark >= 3 && dark / total >= 0.75 && vivid / (dark + vivid) <= 0.52) {
      const vb = /\bviewBox\s*=\s*["']\s*[-\d.]+\s+[-\d.]+\s+([\d.]+)\s+([\d.]+)/i.exec(clean);
      if (vb) {
        const vbW = parseFloat(vb[1]);
        const vbH = parseFloat(vb[2]);
        if (vbH > 0 && vbW >= vbH * 2.2) return true;
      }
    }
    return false;
  },

  _isDarkMonochromeSvgDataUri(src) {
    const comma = src.indexOf(',');
    if (comma === -1) return false;
    const meta = src.slice(0, comma);
    const payload = src.slice(comma + 1);
    let text;
    try {
      text = /;base64$/i.test(meta) ? atob(payload) : decodeURIComponent(payload);
    } catch {
      return false;
    }
    return this._isDarkMonochromeSvgText(text, '');
  },

  async _fetchSvgText(rawUrl) {
    const absUrl = this._resolveHttpUrl(rawUrl);
    if (!absUrl) return null;
    if (this.svgTextCache.has(absUrl)) return this.svgTextCache.get(absUrl);
    if (this.svgInFlight.has(absUrl)) return this.svgInFlight.get(absUrl);

    const task = (async () => {
      let text = null;
      if (this.fetchCss) {
        try {
          const resp = await this.fetchCss(absUrl, '');
          if (typeof resp === 'string') text = resp;
          else if (resp && typeof resp.css === 'string') text = resp.css;
        } catch {}
      }
      if (text === null && typeof fetch === 'function') {
        try {
          const r = await fetch(absUrl, { mode: 'cors', credentials: 'omit' });
          if (r.ok) {
            const ct = (r.headers && r.headers.get && r.headers.get('content-type')) || '';
            if (!ct || /svg|xml|text/i.test(ct)) {
              text = await r.text();
            }
          }
        } catch {}
      }
      const valid = typeof text === 'string' && text.length > 0 && text.length < 262144 && /<(?:svg|symbol)\b/i.test(text);
      const cached = valid ? text : null;
      if (this.svgTextCache.size >= MAX_SVG_TEXT_CACHE) {
        this.svgTextCache.delete(this.svgTextCache.keys().next().value);
      }
      this.svgTextCache.set(absUrl, cached);
      return cached;
    })();

    this.svgInFlight.set(absUrl, task);
    try {
      return await task;
    } finally {
      this.svgInFlight.delete(absUrl);
    }
  },

  _inspectExternalSvgAndInvert(el, rawUrl, symbolId = '') {
    if (!el || !rawUrl || el.getAttribute('data-dl-inv') === '1') return;
    const gen = this._gen;
    this._fetchSvgText(rawUrl).then((svgText) => {
      if (gen !== this._gen || !this.transformer || !el.isConnected) return;
      if (el.getAttribute('data-dl-inv') === '1') return;
      if (!svgText) return;
      if (!this._isOnDarkSurface) this._ensurePostPaintMixins();
      if (this._isDarkMonochromeSvgText(svgText, symbolId) && this._isOnDarkSurface(el)) {
        this._markInverted(el);
      }
    });
  },

  _probeRemoteLogo(img, rawUrl, isSmallIcon, isSvgImg) {
    if (!this.probeImage || !img || !img.isConnected || this.probedRemoteImgs.has(img)) return;
    const absUrl = this._resolveHttpUrl(rawUrl);
    if (!absUrl) return;
    this.probedRemoteImgs.add(img);
    const cacheKey = `lg|${isSmallIcon ? 1 : 0}|${isSvgImg ? 1 : 0}|${absUrl}`;
    const gen = this._gen;
    const applyRes = (res) => {
      if (gen !== this._gen || !this.transformer || !img.isConnected) return;
      if (img.getAttribute('data-dl-inv') === '1' || !res) return;
      let shouldInvert = !!res.invert;
      if (!shouldInvert && res.kind === 'svg-text' && typeof res.text === 'string') {
        shouldInvert = this._isDarkMonochromeSvgText(res.text, '');
      }
      if (!this._isOnDarkSurface) this._ensurePostPaintMixins();
      if (shouldInvert && this._isOnDarkSurface(img)) {
        this._markInverted(img);
      }
    };
    this._cachedImageProbe(cacheKey, { url: absUrl, kind: 'logo', isSmallIcon: !!isSmallIcon, isSvgImg: !!isSvgImg }, applyRes);
  },

  _logoUrlCacheKey(resolvedSrc, isSmallIcon, isSvgImg) {
    if (!resolvedSrc || /^blob:|^data:/i.test(resolvedSrc)) return '';
    return `${isSmallIcon ? 1 : 0}|${isSvgImg ? 1 : 0}|${resolvedSrc}`;
  },

  _getCachedLogoVerdict(resolvedSrc, isSmallIcon, isSvgImg) {
    if (!this.logoUrlCache || this.logoUrlCache.size === 0) return undefined;
    const key = this._logoUrlCacheKey(resolvedSrc, isSmallIcon, isSvgImg);
    return key ? this.logoUrlCache.get(key) : undefined;
  },

  _setCachedLogoVerdict(resolvedSrc, isSmallIcon, isSvgImg, verdict) {
    if (!this.logoUrlCache) return;
    const key = this._logoUrlCacheKey(resolvedSrc, isSmallIcon, isSvgImg);
    if (!key) return;
    if (this.logoUrlCache.size >= MAX_LOGO_URL_CACHE) {
      this.logoUrlCache.delete(this.logoUrlCache.keys().next().value);
    }
    this.logoUrlCache.set(key, !!verdict);
  },

  _probeLogoNow(img, surfaceCache = null, pendingInverts = null) {
    if (!img.isConnected || this.probedImgs.has(img)) return;
    const resolvedSrc = img.currentSrc || img.getAttribute('src') || '';
    if (!img.complete || img.naturalWidth === 0) {
      // If a lazy icon has explicit small HTML dimensions and a cached URL verdict, apply it immediately
      // without attaching hundreds of scroll-triggered `load` listeners!
      if (resolvedSrc) {
        const attrW = parseInt(img.getAttribute('width') || '', 10) || 0;
        const attrH = parseInt(img.getAttribute('height') || '', 10) || 0;
        if (attrW > 0 && attrH > 0 && attrW <= 340 && attrH <= 120 && attrW * attrH <= 28000) {
          const isSvgImg = /\.svg(?:[?#]|$)/i.test(resolvedSrc);
          const isSmallIcon = (attrW <= 48 && attrH <= 48) || (isSvgImg && attrW <= 64 && attrH <= 64);
          const cachedVerdict = this._getCachedLogoVerdict(resolvedSrc, isSmallIcon, isSvgImg);
          if (cachedVerdict !== undefined) {
            this.probedImgs.add(img);
            if (cachedVerdict) {
              if (!this._isOnDarkSurface) this._ensurePostPaintMixins();
              if (this._isOnDarkSurface(img, false, surfaceCache)) {
                if (pendingInverts) pendingInverts.push(img);
                else this._markInverted(img);
              } else if (isSmallIcon) {
                this.probedImgs.delete(img);
              }
            }
            return;
          }
        }
      }
      // Lazy-loaded image may report `complete === true && naturalWidth === 0` before network fetch!
      this._attachImgLoadListener(img);
      return;
    }
    if (resolvedSrc) {
      if (/\.(?:jpe?g|avif|bmp)(?:[?#]|$)/i.test(resolvedSrc)) {
        this.probedImgs.add(img);
        return;
      }
      if (/^data:image\/svg\+xml/i.test(resolvedSrc) && resolvedSrc.length < 8192) {
        this.probedImgs.add(img);
        if (this._isDarkMonochromeSvgDataUri(resolvedSrc)) {
          if (pendingInverts) pendingInverts.push(img);
          else this._markInverted(img);
        }
        return;
      }
    }

    const isSvgImg = /\.svg(?:[?#]|$)/i.test(resolvedSrc);
    const nw = img.naturalWidth;
    const nh = img.naturalHeight;
    const rect = (!img.width && !img.height && img.getBoundingClientRect) ? img.getBoundingClientRect() : null;
    const w = img.width || (rect && rect.width > 0 ? rect.width : nw);
    const h = img.height || (rect && rect.height > 0 ? rect.height : nh);
    const inUiChrome = !!(img.closest && img.closest('button,a,header,nav'));
    const isSmallIcon = (w <= 48 && h <= 48) || (isSvgImg && inUiChrome && w <= 64 && h <= 64);
    // Probe small UI icons (e.g. hamburger/chevron .svg/.png) and horizontal navbar logos only
    if (nw < 4 || nh < 4 || w > 340 || h > 120 || (w * h > 28000)) {
      this.probedImgs.add(img);
      return;
    }

    const cachedVerdict = this._getCachedLogoVerdict(resolvedSrc, isSmallIcon, isSvgImg);
    if (cachedVerdict !== undefined) {
      this.probedImgs.add(img);
      if (cachedVerdict) {
        if (!this._isOnDarkSurface) this._ensurePostPaintMixins();
        if (this._isOnDarkSurface(img, false, surfaceCache)) {
          if (pendingInverts) pendingInverts.push(img);
          else this._markInverted(img);
        } else if (isSmallIcon) {
          this.probedImgs.delete(img);
        }
      }
      return;
    }

    if (this.probeCount >= MAX_LOGO_PROBES) return;
    this.probedImgs.add(img);
    this.probeCount++;
    try {
      if (!this.probeCanvas) {
        this.probeCanvas = document.createElement('canvas');
        this.probeCanvas.width = PROBE_SIZE;
        this.probeCanvas.height = PROBE_SIZE;
        this.probeCtx = this.probeCanvas.getContext('2d', { willReadFrequently: true });
      }
      const ctx = this.probeCtx;
      if (!ctx) return;
      ctx.clearRect(0, 0, PROBE_SIZE, PROBE_SIZE);
      ctx.drawImage(img, 0, 0, PROBE_SIZE, PROBE_SIZE);
      const data = ctx.getImageData(0, 0, PROBE_SIZE, PROBE_SIZE).data;

      const isWideWordmark = !isSmallIcon && ((h > 0 && w >= h * 2.2) || (nh > 0 && nw >= nh * 2.2));
      const isDarkMono = isDarkMonochromeRasterData(data, isSmallIcon, isSvgImg, isWideWordmark);
      this._setCachedLogoVerdict(resolvedSrc, isSmallIcon, isSvgImg, isDarkMono);
      if (isDarkMono) {
        if (!this._isOnDarkSurface) this._ensurePostPaintMixins();
        if (this._isOnDarkSurface(img, false, surfaceCache)) {
          if (pendingInverts) pendingInverts.push(img);
          else this._markInverted(img);
        } else if (isSmallIcon) {
          this.probedImgs.delete(img);
        }
      }
    } catch {
      if (resolvedSrc) {
        if (!this._isOnDarkSurface) this._ensurePostPaintMixins();
        if (this._isOnDarkSurface(img, false, surfaceCache)) {
          if (isSvgImg || (isSmallIcon && inUiChrome && !RASTER_EXT_RE.test(resolvedSrc))) {
            if (!this.probedBgSvgs.has(img)) {
              this.probedBgSvgs.add(img);
              this._inspectExternalSvgAndInvert(img, resolvedSrc, '');
            }
          } else if (this.probeImage && !/^data:|^blob:/i.test(resolvedSrc)) {
            this._probeRemoteLogo(img, resolvedSrc, isSmallIcon, isSvgImg);
          }
        } else {
          this.probedImgs.delete(img);
        }
      }
    }
  },

  _flushEagerLogos() {
    this._eagerLogoRafId = 0;
    const q = this._eagerLogoQueue.splice(0);
    if (q.length === 0) return;
    // Pure read-then-write batch with shared surfaceCache (eliminates layout thrashing across multiple logos!)
    const surfaceCache = new Map();
    const pendingInverts = [];
    for (let i = 0; i < q.length; i++) {
      this._probeLogoNow(q[i], surfaceCache, pendingInverts);
    }
    for (let i = 0; i < pendingInverts.length; i++) {
      this._markInverted(pendingInverts[i]);
    }
  },

  _scheduleLogoProbe(img) {
    if (this.probedImgs.has(img)) return;
    if (this.probeCount >= MAX_LOGO_PROBES) {
      const src = img.currentSrc || img.getAttribute('src') || '';
      const isSvg = /\.svg(?:[?#]|$)/i.test(src);
      if (this._getCachedLogoVerdict(src, false, isSvg) === undefined &&
          this._getCachedLogoVerdict(src, true, isSvg) === undefined) {
        return;
      }
    }
    const gen = this._gen;
    if (typeof requestIdleCallback === 'function') {
      if (!this._logoProbeIdleIds) this._logoProbeIdleIds = new Set();
      let idleId;
      idleId = requestIdleCallback(() => {
        if (this._logoProbeIdleIds) this._logoProbeIdleIds.delete(idleId);
        if (this._gen !== gen || !img.isConnected) return;
        this._probeLogoNow(img);
      }, { timeout: 120 });
      this._logoProbeIdleIds.add(idleId);
    } else {
      if (!this._logoProbeTimerIds) this._logoProbeTimerIds = new Set();
      let tid;
      tid = setTimeout(() => {
        if (this._logoProbeTimerIds) this._logoProbeTimerIds.delete(tid);
        if (this._gen !== gen || !img.isConnected) return;
        this._probeLogoNow(img);
      }, 16);
      this._logoProbeTimerIds.add(tid);
    }
  },

  _markInverted(img) {
    if (img.getAttribute('data-dl-inv') === '1') return;
    img.setAttribute('data-dl-inv', '1');
    this.invertedImgs.add(new WeakRef(img));
    this.stats.iconsInverted++;
  },
};
