// Smart monochrome dark logo/icon detection for <img> and external SVG URLs/data-URIs,
// including pre-paint rAF eager probes, 16x16 canvas sampling, and remote OffscreenCanvas relay,
// attached to InlineEngine.prototype.

import { parseColor } from './color-parse.js';
import { relativeLuminance } from './color-math.js';

const MAX_SVG_TEXT_CACHE = 128;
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

    // Fast path 3: eager probe for navbar logos & small UI icons inside buttons/headers (zero flash!)
    if (this.probeCount >= MAX_LOGO_PROBES) return;
    if (!img.complete || img.naturalWidth === 0) {
      // Lazy-loaded (`loading="lazy"`) or in-flight image: wait for load event without burning probedImgs!
      this._attachImgLoadListener(img);
      return;
    }
    // Use HTML attributes / naturalWidth (zero forced layout during init!)
    const attrW = parseInt(img.getAttribute('width') || '', 10) || 0;
    const attrH = parseInt(img.getAttribute('height') || '', 10) || 0;
    const iw = attrW || img.naturalWidth;
    const ih = attrH || img.naturalHeight;
    const isSmallUiIcon = (iw > 0 && ih > 0 && iw <= 48 && ih <= 48) ||
      (/\.svg(?:[?#]|$)/i.test(src) && iw <= 64 && ih <= 64);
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
      // Any vivid color (flags, badges, colorful icons) or already-light ink -> NEVER invert!
      if (spread > 92 || (spread > 44 && lum > 0.08) || lum > 0.35) return false;
      total++;
      if ((lum < 0.22 && spread < 45) || (lum < 0.065 && spread < 110)) dark++;
    }

    // No explicit fill/stroke in SVG defaults to solid black!
    if (total === 0) return /<(?:path|circle|rect|polygon|polyline|line|ellipse|text)\b/i.test(clean);
    return dark > 0 && dark === total;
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
    if (!rawUrl) return null;
    let absUrl = rawUrl;
    try {
      const base = (typeof document !== 'undefined' && document.baseURI) || undefined;
      absUrl = new URL(rawUrl, base).href;
    } catch {
      return null;
    }
    if (!/^https?:\/\//i.test(absUrl)) return null;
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
      if (this._isDarkMonochromeSvgText(svgText, symbolId) && this._isOnDarkSurface(el)) {
        this._markInverted(el);
      }
    });
  },

  _probeRemoteLogo(img, rawUrl, isSmallIcon, isSvgImg) {
    if (!this.probeImage || !img || !img.isConnected || this.probedRemoteImgs.has(img)) return;
    let absUrl = rawUrl;
    try {
      const base = (typeof document !== 'undefined' && document.baseURI) || undefined;
      absUrl = new URL(rawUrl, base).href;
    } catch { return; }
    if (!/^https?:\/\//i.test(absUrl)) return;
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
      if (shouldInvert && this._isOnDarkSurface(img)) {
        this._markInverted(img);
      }
    };
    if (this.imgProbeCache.has(cacheKey)) {
      applyRes(this.imgProbeCache.get(cacheKey));
      return;
    }
    Promise.resolve(this.probeImage({ url: absUrl, kind: 'logo', isSmallIcon: !!isSmallIcon, isSvgImg: !!isSvgImg })).then((res) => {
      if (this.imgProbeCache.size >= 120) {
        this.imgProbeCache.delete(this.imgProbeCache.keys().next().value);
      }
      this.imgProbeCache.set(cacheKey, res || null);
      applyRes(res);
    }).catch(() => {});
  },

  _probeLogoNow(img) {
    if (!img.isConnected || this.probedImgs.has(img) || this.probeCount >= MAX_LOGO_PROBES) return;
    if (!img.complete || img.naturalWidth === 0) {
      // Lazy-loaded image may report `complete === true && naturalWidth === 0` before network fetch!
      this._attachImgLoadListener(img);
      return;
    }
    this.probedImgs.add(img);
    const resolvedSrc = img.currentSrc || img.getAttribute('src') || '';
    if (resolvedSrc) {
      if (/\.(?:jpe?g|avif|bmp)(?:[?#]|$)/i.test(resolvedSrc)) return;
      if (/^data:image\/svg\+xml/i.test(resolvedSrc) && resolvedSrc.length < 8192) {
        if (this._isDarkMonochromeSvgDataUri(resolvedSrc)) this._markInverted(img);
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
    if (nw < 4 || nh < 4 || w > 340 || h > 120 || (w * h > 28000)) return;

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

      let transparent = 0;
      let visible = 0;
      let dark = 0;
      let colorful = 0;
      for (let i = 0; i < data.length; i += 4) {
        const a = data[i + 3];
        if (a < 20) { transparent++; continue; }
        visible++;
        const r = data[i], g = data[i + 1], b = data[i + 2];
        const luma = r * 0.299 + g * 0.587 + b * 0.114;
        const spread = Math.max(r, g, b) - Math.min(r, g, b);
        // Dark charcoal, navy (#0F2B46, #1a237e), and dark maroon (#6b0f1a) wordmarks count as dark monochrome;
        // for small UI icons also rescue mid-dark neutral grays (#4b5563, #5f6368) without touching colorful icons/flags!
        if (spread > 108 || (spread > 48 && luma > 76)) colorful++;
        if (luma < 82 || (isSmallIcon && luma < 105 && spread <= 32)) dark++;
      }
      const minTransparent = isSvgImg && isSmallIcon ? 8 : 32;
      if (visible >= 6 && transparent >= minTransparent && dark / visible >= 0.84 && colorful / visible <= 0.12) {
        if (this._isOnDarkSurface(img)) {
          this._markInverted(img);
        } else if (isSmallIcon) {
          // Button/surface may still be waiting on remote CSS; allow retry once stylesheets compile
          this.probedImgs.delete(img);
        }
      }
    } catch {
      // Cross-origin tainted canvas (`SecurityError`):
      // 1) External `.svg` text inspection via `fetchCss`
      // 2) Cross-origin raster logo/icon pixel probing in MV3 background via `OffscreenCanvas` (`probeImage`)
      if (resolvedSrc) {
        if (this._isOnDarkSurface(img)) {
          if (isSvgImg || (isSmallIcon && inUiChrome && !RASTER_EXT_RE.test(resolvedSrc))) {
            if (!this.probedBgSvgs.has(img)) {
              this.probedBgSvgs.add(img);
              this._inspectExternalSvgAndInvert(img, resolvedSrc, '');
            }
          } else if (this.probeImage && !/^data:|^blob:/i.test(resolvedSrc)) {
            this._probeRemoteLogo(img, resolvedSrc, isSmallIcon, isSvgImg);
          }
        } else {
          // Surface not dark yet (e.g. remote CSS still loading): allow retry in scanUiIcons!
          this.probedImgs.delete(img);
        }
      }
    }
  },

  _flushEagerLogos() {
    this._eagerLogoRafId = 0;
    const q = this._eagerLogoQueue.splice(0);
    for (let i = 0; i < q.length; i++) {
      this._probeLogoNow(q[i]);
    }
  },

  _scheduleLogoProbe(img) {
    if (this.probedImgs.has(img) || this.probeCount >= MAX_LOGO_PROBES) return;
    const run = () => this._probeLogoNow(img);
    if (typeof requestIdleCallback === 'function') {
      requestIdleCallback(run, { timeout: 120 });
    } else {
      setTimeout(run, 16);
    }
  },

  _markInverted(img) {
    if (img.getAttribute('data-dl-inv') === '1') return;
    img.setAttribute('data-dl-inv', '1');
    this.invertedImgs.add(new WeakRef(img));
    this.stats.iconsInverted++;
  },
};
