// Smart monochrome dark logo/icon detection for <img> and external SVG URLs/data-URIs,
// including pre-paint rAF eager probes, 16x16 canvas sampling, and remote OffscreenCanvas relay,
// attached to InlineEngine.prototype.

import { isDarkMonochromeRasterData, isLightMonochromeRasterData } from './raster-logo.js';
import { analyzeMonochromeSvgText, decodeSvgDataUri } from './inline-logo-svg-analysis.js';

const MAX_SVG_TEXT_CACHE = 128;
const MAX_SVG_TEXT_CHARS = 1048576;
const MAX_SVG_TEXT_CACHE_CHARS = 2 * 1024 * 1024;
const MAX_LOGO_URL_CACHE = 256;
const MAX_LOGO_PROBES = 96;
const CHROME_LOGO_RESERVE = 16;
const EAGER_LOGO_PROBES = 16;
const PROBE_SIZE = 16;
const MAX_LOGO_W = 400;
const MAX_LOGO_H = 120;
const MAX_LOGO_AREA = 34000;
const RASTER_EXT_RE = /\.(?:png|jpe?g|webp|gif|avif|bmp|ico)(?:[?#]|$)/i;
const AD_CONTAINER_RE = /(?:^|[\s_-])(?:footer-ads?|patreon|sponsor(?:ed|s)?|advert(?:isement)?|ad-banner|promo-banner|carbon-img)(?:$|[\s_-])/i;

function isAdOrBannerContainer(img) {
  let cur = img;
  for (let depth = 0; cur && cur.nodeType === 1 && depth <= 4; depth++, cur = cur.parentElement) {
    const cls = typeof cur.className === 'string' ? cur.className : (cur.className && cur.className.baseVal) || '';
    const id = (cur.getAttribute && cur.getAttribute('id')) || '';
    if (AD_CONTAINER_RE.test(cls) || AD_CONTAINER_RE.test(id)) return true;
  }
  return false;
}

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
      } else if (this._isLightMonochromeSvgDataUri(src)) {
        this._maybeNeutralizeLightAuthorInvert(img);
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
    if (src && !isSvgSrc && !this.probeImage && this._corsTaintedLogoUrls && this._corsTaintedLogoUrls.has(src)) {
      this.probedImgs.add(img);
      return;
    }

    const cachedUrlVerdict = this._getCachedLogoVerdict(src, isSmallUiIcon, isSvgSrc);
    if (cachedUrlVerdict !== undefined) {
      if (!cachedUrlVerdict) {
        this.probedImgs.add(img);
        if (this._isCachedLightMonoLogo(src, isSmallUiIcon, isSvgSrc)) {
          this._maybeNeutralizeLightAuthorInvert(img);
        }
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
    if (!this._hasLogoProbeBudget(img)) return;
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
    return analyzeMonochromeSvgText(svgText, symbolId).isDark;
  },

  _isDarkMonochromeSvgDataUri(src) {
    const text = decodeSvgDataUri(src, true);
    return text ? analyzeMonochromeSvgText(text, '').isDark : false;
  },

  _isLightMonochromeSvgDataUri(src) {
    const text = decodeSvgDataUri(src, false);
    return text ? analyzeMonochromeSvgText(text, '').isLight : false;
  },

  _isLightMonochromeSvgText(svgText, symbolId = '') {
    return analyzeMonochromeSvgText(svgText, symbolId).isLight;
  },

  _filterInvertAmount(filterValue) {
    if (!filterValue || filterValue === 'none') return 0;
    const m = /invert\(\s*([0-9.]+%?)\s*\)/i.exec(filterValue);
    if (!m) return 0;
    const raw = m[1];
    const n = raw.endsWith('%') ? parseFloat(raw) / 100 : parseFloat(raw);
    return Number.isFinite(n) ? n : 0;
  },

  _classHasInvertUtility(el) {
    if (!el) return false;
    const raw = el.className;
    const s = typeof raw === 'string' ? raw : (raw && raw.baseVal) || (el.getAttribute && el.getAttribute('class')) || '';
    return /(?:^|[:\s])invert(?:$|\s)/.test(s);
  },

  _findAuthorInvertHost(el) {
    if (!el || typeof window === 'undefined' || typeof window.getComputedStyle !== 'function') return null;
    let cur = el;
    for (let depth = 0; cur && cur.nodeType === 1 && depth < 6; depth++, cur = cur.parentElement) {
      if (cur.getAttribute && cur.getAttribute('data-dl-inv') === '1') return null;
      let cs;
      try { cs = window.getComputedStyle(cur); } catch { return null; }
      const filt = `${(cs && cs.filter) || ''} ${(cs && cs.webkitFilter) || ''}`;
      if (this._filterInvertAmount(filt) >= 0.5) return cur;
      const tag = cur.tagName;
      if (tag === 'HEADER' || tag === 'NAV' || tag === 'BODY' || tag === 'HTML') break;
    }
    return null;
  },

  // `:hover` / `:focus-within` / `group-hover:invert` stay inert until interaction, so the
  // computed-style walk above misses them at load. Pin those hosts before the invert paints.
  _findAuthorInvertClassHost(el) {
    if (!el) return null;
    let cur = el;
    for (let depth = 0; cur && cur.nodeType === 1 && depth < 6; depth++, cur = cur.parentElement) {
      if (cur.getAttribute && cur.getAttribute('data-dl-inv') === '1') return null;
      if (this._classHasInvertUtility(cur)) return cur;
      const tag = cur.tagName;
      if (tag === 'HEADER' || tag === 'NAV' || tag === 'BODY' || tag === 'HTML') break;
    }
    return null;
  },

  _neutralizeAuthorInvert(host) {
    if (!host || !host.style) return;
    if (!this._writeInlineProp && typeof this._ensureStyleMixin === 'function') this._ensureStyleMixin();
    this._writeInlineProp(host, 'filter', 'none', 'important');
    if (!this.authorInvertNeutralized) this.authorInvertNeutralized = new Set();
    this.authorInvertNeutralized.add(new WeakRef(host));
  },

  _maybeNeutralizeLightAuthorInvert(el, surfaceCache = null) {
    if (!el || !this.smartIcons) return false;
    const host = this._findAuthorInvertHost(el) || this._findAuthorInvertClassHost(el);
    if (!host) return false;
    if (!this._isOnDarkSurface) this._ensurePostPaintMixins();
    if (!this._isOnDarkSurface(el, false, surfaceCache)) return false;
    this._neutralizeAuthorInvert(host);
    return true;
  },

  _restoreAuthorInvertOnLightMedia() {
    if (!this.authorInvertNeutralized || this.authorInvertNeutralized.size === 0) return;
    if (!this._isOnDarkSurface) this._ensurePostPaintMixins();
    if (!this._revertInlineProp && typeof this._ensureStyleMixin === 'function') this._ensureStyleMixin();
    for (const ref of this.authorInvertNeutralized) {
      const host = ref.deref();
      if (!host || !host.isConnected) {
        this.authorInvertNeutralized.delete(ref);
        continue;
      }
      if (!this._isOnDarkSurface(host, true)) {
        this._revertInlineProp(host, 'filter');
        this.authorInvertNeutralized.delete(ref);
      }
    }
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
      const valid = typeof text === 'string' && text.length > 0 && text.length < MAX_SVG_TEXT_CHARS && /<(?:svg|symbol)\b/i.test(text);
      const cached = valid ? text : null;
      if (this._svgTextCacheChars === undefined) this._svgTextCacheChars = 0;
      const addLen = cached ? cached.length : 0;
      while (this.svgTextCache.size > 0 && (this.svgTextCache.size >= MAX_SVG_TEXT_CACHE || this._svgTextCacheChars + addLen > MAX_SVG_TEXT_CACHE_CHARS)) {
        const oldKey = this.svgTextCache.keys().next().value;
        const oldVal = this.svgTextCache.get(oldKey);
        this.svgTextCache.delete(oldKey);
        if (typeof oldVal === 'string') this._svgTextCacheChars = Math.max(0, this._svgTextCacheChars - oldVal.length);
      }
      if (!cached || addLen <= 262144) { this.svgTextCache.set(absUrl, cached); this._svgTextCacheChars += addLen; }
      return cached;
    })();

    this.svgInFlight.set(absUrl, task);
    try { return await task; } finally { this.svgInFlight.delete(absUrl); }
  },

  _inspectExternalSvgAndInvert(el, rawUrl, symbolId = '') {
    if (!el || !rawUrl || el.getAttribute('data-dl-inv') === '1') return;
    const absUrl = this._resolveHttpUrl(rawUrl);
    const vKey = absUrl ? `${absUrl}#${symbolId || ''}` : '';
    const applySvgVerdict = (verdict) => {
      if (!this.transformer || !el.isConnected || el.getAttribute('data-dl-inv') === '1') return;
      if (!this._isOnDarkSurface) this._ensurePostPaintMixins();
      if (verdict === 'dark') {
        if (this._isOnDarkSurface(el)) this._markInverted(el);
        else {
          if (el.tagName === 'IMG' && this.probedImgs) this.probedImgs.delete(el);
          if (this.probedBgSvgs) this.probedBgSvgs.delete(el);
        }
      } else if (verdict === 'light') this._maybeNeutralizeLightAuthorInvert(el);
    };
    if (vKey && this._svgVerdictCache && this._svgVerdictCache.has(vKey)) { applySvgVerdict(this._svgVerdictCache.get(vKey)); return; }
    const gen = this._gen;
    this._fetchSvgText(rawUrl).then((svgText) => {
      if (gen !== this._gen || !this.transformer || !el.isConnected || el.getAttribute('data-dl-inv') === '1') return;
      if (!svgText) {
        if (el.tagName === 'IMG' && this.probeImage) {
          const src = el.currentSrc || el.getAttribute('src') || rawUrl;
          this._probeRemoteLogo(el, src, true, /\.svg(?:[?#]|$)/i.test(src));
        }
        return;
      }
      const isDark = this._isDarkMonochromeSvgText(svgText, symbolId);
      const isLight = !isDark && this._isLightMonochromeSvgText(svgText, symbolId);
      const verdict = isDark ? 'dark' : (isLight ? 'light' : 'none');
      if (vKey) {
        if (!this._svgVerdictCache) this._svgVerdictCache = new Map();
        if (this._svgVerdictCache.size >= MAX_LOGO_URL_CACHE) this._svgVerdictCache.delete(this._svgVerdictCache.keys().next().value);
        this._svgVerdictCache.set(vKey, verdict);
      }
      if (el.tagName === 'IMG') {
        const src = el.currentSrc || el.getAttribute('src') || rawUrl;
        const isSvgImg = /\.svg(?:[?#]|$)/i.test(src);
        this._setCachedLogoVerdict(src, false, isSvgImg, isDark);
        this._setCachedLogoVerdict(src, true, isSvgImg, isDark);
        if (isLight) { this._setCachedLightMonoLogo(src, false, isSvgImg, true); this._setCachedLightMonoLogo(src, true, isSvgImg, true); }
      }
      applySvgVerdict(verdict);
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
      const imgSrc = img.currentSrc || img.getAttribute('src') || rawUrl;
      if (shouldInvert) this._setCachedLogoVerdict(imgSrc, isSmallIcon, isSvgImg, true);
      if (!this._isOnDarkSurface) this._ensurePostPaintMixins();
      if (shouldInvert) {
        if (this._isOnDarkSurface(img)) {
          this._markInverted(img);
        } else {
          if (this.probedImgs) this.probedImgs.delete(img);
          if (this.probedRemoteImgs) this.probedRemoteImgs.delete(img);
        }
      } else if (res.lightMono || (res.kind === 'svg-text' && typeof res.text === 'string' && this._isLightMonochromeSvgText(res.text, ''))) {
        this._setCachedLightMonoLogo(imgSrc, isSmallIcon, isSvgImg, true);
        this._maybeNeutralizeLightAuthorInvert(img);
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

  _lightMonoLogoKey(resolvedSrc, isSmallIcon, isSvgImg) {
    return this._logoUrlCacheKey(resolvedSrc, isSmallIcon, isSvgImg);
  },

  _isCachedLightMonoLogo(resolvedSrc, isSmallIcon, isSvgImg) {
    if (!this.lightMonoLogoUrls || this.lightMonoLogoUrls.size === 0) return false;
    const key = this._lightMonoLogoKey(resolvedSrc, isSmallIcon, isSvgImg);
    return !!(key && this.lightMonoLogoUrls.has(key));
  },

  _setCachedLightMonoLogo(resolvedSrc, isSmallIcon, isSvgImg, verdict) {
    if (!verdict) return;
    if (!this.lightMonoLogoUrls) this.lightMonoLogoUrls = new Set();
    const key = this._lightMonoLogoKey(resolvedSrc, isSmallIcon, isSvgImg);
    if (!key) return;
    if (this.lightMonoLogoUrls.size >= MAX_LOGO_URL_CACHE) {
      const oldest = this.lightMonoLogoUrls.values().next().value;
      if (oldest !== undefined) this.lightMonoLogoUrls.delete(oldest);
    }
    this.lightMonoLogoUrls.add(key);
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
        if (attrW > 0 && attrH > 0 && attrW <= MAX_LOGO_W && attrH <= MAX_LOGO_H && attrW * attrH <= MAX_LOGO_AREA) {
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
            } else if (this._isCachedLightMonoLogo(resolvedSrc, isSmallIcon, isSvgImg)) {
              this._maybeNeutralizeLightAuthorInvert(img, surfaceCache);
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
      if (/^data:image\/svg\+xml/i.test(resolvedSrc) && resolvedSrc.length < 65536) {
        this.probedImgs.add(img);
        if (this._isDarkMonochromeSvgDataUri(resolvedSrc)) {
          if (!this._isOnDarkSurface) this._ensurePostPaintMixins();
          if (this._isOnDarkSurface(img, false, surfaceCache)) {
            if (pendingInverts) pendingInverts.push(img);
            else this._markInverted(img);
          }
        } else if (this._isLightMonochromeSvgDataUri(resolvedSrc)) {
          this._maybeNeutralizeLightAuthorInvert(img, surfaceCache);
        }
        return;
      }
    }

    const isSvgImg = /\.svg(?:[?#]|$)/i.test(resolvedSrc);
    const nw = img.naturalWidth;
    const nh = img.naturalHeight;
    const inUiChrome = !!(img.closest && img.closest('button,a,header,nav'));
    // Fast-reject large non-logo raster photos BEFORE calling getBoundingClientRect() or canvas!
    if (!isSvgImg && !inUiChrome && nw >= 256 && nh >= 160) {
      const hint = resolvedSrc + ' ' + (img.alt || '') + ' ' + (typeof img.className === 'string' ? img.className : '');
      if (!/logo|wordmark|brand|icon|math|tex|formula/i.test(hint)) {
        this.probedImgs.add(img);
        return;
      }
    }
    const rect = (!img.width && !img.height && img.getBoundingClientRect) ? img.getBoundingClientRect() : null;
    const layoutW = img.width || (rect && rect.width > 0 ? rect.width : 0);
    const layoutH = img.height || (rect && rect.height > 0 ? rect.height : 0);
    // Unlaid-out / display:none responsive logo (e.g. desktop SVG logo before header CSS finishes):
    // don't permanently blacklist it by falling back to oversized Figma naturalWidth (e.g. 456x96)!
    if (isSvgImg && inUiChrome && layoutW === 0 && layoutH === 0 && (nw > MAX_LOGO_W || nh > MAX_LOGO_H || nw * nh > MAX_LOGO_AREA)) {
      return;
    }
    const w = layoutW || nw;
    const h = layoutH || nh;
    const isSmallIcon = (w <= 48 && h <= 48) || (isSvgImg && inUiChrome && w <= 64 && h <= 64);
    // Probe small UI icons (e.g. hamburger/chevron .svg/.png) and horizontal navbar logos/badges only
    if (nw < 4 || nh < 4 || w > MAX_LOGO_W || h > MAX_LOGO_H || (w * h > MAX_LOGO_AREA)) {
      // While the early/remote veil is still active, external header CSS (e.g. `height: 22px`) may not
      // have loaded yet so an SVG logo temporarily renders at its intrinsic 3x export size -> retry post-veil!
      if (!(isSvgImg && inUiChrome && this.isVeilActive && this.isVeilActive())) {
        this.probedImgs.add(img);
      }
      return;
    }
    // Skip raster logo inversion on ad/sponsor/banner containers and >=64x64 non-logo raster media
    if (!isSvgImg) {
      if (isAdOrBannerContainer(img)) {
        this.probedImgs.add(img);
        return;
      }
      if (w >= 64 && h >= 64) {
        const inHeaderNav = !!(img.closest && img.closest('header,nav'));
        const hint = resolvedSrc + ' ' + (img.alt || '') + ' ' + (typeof img.className === 'string' ? img.className : '');
        if (!inHeaderNav && !/logo|wordmark|brand|math|tex|formula/i.test(hint)) {
          this.probedImgs.add(img);
          return;
        }
      }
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
      } else if (this._isCachedLightMonoLogo(resolvedSrc, isSmallIcon, isSvgImg)) {
        this._maybeNeutralizeLightAuthorInvert(img, surfaceCache);
      }
      return;
    }

    if (!this._hasLogoProbeBudget(img)) return;
    this.probedImgs.add(img);
    this.probeCount++;
    try {
      if (resolvedSrc && this._corsTaintedLogoUrls && this._corsTaintedLogoUrls.has(resolvedSrc)) {
        if (!this._isOnDarkSurface) this._ensurePostPaintMixins();
        if (this._isOnDarkSurface(img, false, surfaceCache)) {
          if (isSvgImg || (isSmallIcon && inUiChrome && !RASTER_EXT_RE.test(resolvedSrc))) {
            if (this.probedBgSvgs.get(img) !== resolvedSrc) {
              this.probedBgSvgs.set(img, resolvedSrc);
              this._inspectExternalSvgAndInvert(img, resolvedSrc, '');
            }
          }
          if (this.probeImage && !/^data:|^blob:/i.test(resolvedSrc)) {
            this._probeRemoteLogo(img, resolvedSrc, isSmallIcon, isSvgImg);
          }
        } else if (this.probeImage || isSvgImg) {
          this.probedImgs.delete(img);
        }
        return;
      }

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
      const isLightMono = !isDarkMono && isLightMonochromeRasterData(data, isSmallIcon, isSvgImg);
      this._setCachedLogoVerdict(resolvedSrc, isSmallIcon, isSvgImg, isDarkMono);
      this._setCachedLightMonoLogo(resolvedSrc, isSmallIcon, isSvgImg, isLightMono);
      if (isDarkMono) {
        if (!this._isOnDarkSurface) this._ensurePostPaintMixins();
        if (this._isOnDarkSurface(img, false, surfaceCache)) {
          if (pendingInverts) pendingInverts.push(img);
          else this._markInverted(img);
        } else if (isSmallIcon) {
          this.probedImgs.delete(img);
        }
      } else if (isLightMono) {
        this._maybeNeutralizeLightAuthorInvert(img, surfaceCache);
      }
    } catch (err) {
      // Reset shared probeCanvas/probeCtx on error (especially SecurityError from cross-origin tainting)
      // so one tainted image never breaks all subsequent same-origin logo probes.
      this.probeCanvas = null;
      this.probeCtx = null;
      if (resolvedSrc) {
        const isCorsTaint = !err || err.name === 'SecurityError' || /tainted|cross-origin|security/i.test(String(err.message || err));
        if (isCorsTaint) this._markCorsTaintedLogoUrl(resolvedSrc);
        if (!this._isOnDarkSurface) this._ensurePostPaintMixins();
        if (this._isOnDarkSurface(img, false, surfaceCache)) {
          if (isSvgImg || (isSmallIcon && inUiChrome && !RASTER_EXT_RE.test(resolvedSrc))) {
            if (this.probedBgSvgs.get(img) !== resolvedSrc) {
              this.probedBgSvgs.set(img, resolvedSrc);
              this._inspectExternalSvgAndInvert(img, resolvedSrc, '');
            }
          }
          if (this.probeImage && !/^data:|^blob:/i.test(resolvedSrc)) {
            this._probeRemoteLogo(img, resolvedSrc, isSmallIcon, isSvgImg);
          }
        } else if (!isCorsTaint || this.probeImage || isSvgImg) {
          this.probedImgs.delete(img);
        }
      }
    }
  },

  _markCorsTaintedLogoUrl(url) {
    if (!url) return;
    if (!this._corsTaintedLogoUrls) this._corsTaintedLogoUrls = new Set();
    if (this._corsTaintedLogoUrls.has(url)) return;
    if (this._corsTaintedLogoUrls.size >= 512) {
      const oldest = this._corsTaintedLogoUrls.values().next().value;
      if (oldest !== undefined) this._corsTaintedLogoUrls.delete(oldest);
    }
    this._corsTaintedLogoUrls.add(url);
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

  _isInChromeLandmark(img) {
    try {
      return !!(img && typeof img.closest === 'function' && img.closest('header,nav,footer,[role="banner"],[role="navigation"],[role="contentinfo"]'));
    } catch {
      return false;
    }
  },

  _hasLogoProbeBudget(img) {
    if (this.probeCount < MAX_LOGO_PROBES) return true;
    return this.probeCount < MAX_LOGO_PROBES + CHROME_LOGO_RESERVE && this._isInChromeLandmark(img);
  },

  _scheduleLogoProbe(img) {
    if (this.probedImgs.has(img)) return;
    if (!this._hasLogoProbeBudget(img)) {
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
    this._trackInvertedRef(img);
    this.stats.iconsInverted++;
  },
};
