// Cross-origin image/logo & backdrop pixel probing via OffscreenCanvas + createImageBitmap.
import /*@lazy*/ { isDarkMonochromeRasterData, isLightMonochromeRasterData } from '../core/raster-logo.js';
import { imgProbeCache, persistGet, lruGet, putImgCache } from './bg-cache.js';

const MAX_IMG_BYTES = 2 * 1024 * 1024;
const inFlightImgProbes = new Map(); // probeKey -> Promise<object|null>

let logoCanvas = null;
let logoCtx = null;
let backdropCanvas = null;
let backdropCtx = null;

const LUM_LUT = new Float64Array(256);
for (let i = 0; i < 256; i++) {
  const v = i / 255;
  LUM_LUT[i] = v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
}

function relLum(r, g, b) {
  return 0.2126 * LUM_LUT[r] + 0.7152 * LUM_LUT[g] + 0.0722 * LUM_LUT[b];
}

export async function probeRemoteImage(msg) {
  const url = msg && msg.url;
  const kind = msg && msg.kind === 'backdrop' ? 'backdrop' : 'logo';
  if (typeof url !== 'string' || !/^https?:\/\//i.test(url)) return null;

  const isSmallIcon = !!msg.isSmallIcon;
  const isSvgImg = !!msg.isSvgImg;
  const region = msg.region && typeof msg.region === 'object' ? msg.region : null;
  const regKey = region ? `${region.px ? 'p:' : ''}${region.rx},${region.ry},${region.rw},${region.rh}` : '';
  const probeKey = `v3|${kind}|${isSmallIcon ? 1 : 0}|${isSvgImg ? 1 : 0}|${regKey}|${url}`;

  const l1 = lruGet(imgProbeCache, probeKey);
  if (l1 !== undefined) return l1;
  if (inFlightImgProbes.has(probeKey)) return inFlightImgProbes.get(probeKey);

  const task = (async () => {
    try {
      const persisted = await persistGet('img', probeKey);
      if (persisted !== null) {
        try {
          const parsed = JSON.parse(persisted);
          putImgCache(probeKey, parsed, false);
          return parsed;
        } catch {}
      }

      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 4500);
      const res = await fetch(url, {
        credentials: 'omit',
        cache: 'default',
        signal: controller.signal,
      });
      clearTimeout(timer);
      if (!res.ok) {
        putImgCache(probeKey, null, false);
        return null;
      }
      const cl = Number(res.headers.get('content-length') || 0);
      if (cl > MAX_IMG_BYTES) {
        putImgCache(probeKey, null, false);
        return null;
      }
      const ct = (res.headers.get('content-type') || '').toLowerCase();
      if (kind === 'logo' && (ct.includes('svg') || (/\.svg(?:[?#]|$)/i.test(url) && (!ct || ct.includes('xml') || ct.includes('text/'))))) {
        const text = await res.text();
        if (text && text.length < 1048576 && /<(?:svg|symbol)\b/i.test(text)) {
          const verdict = { kind: 'svg-text', text };
          putImgCache(probeKey, verdict, text.length < 65536);
          return verdict;
        }
        putImgCache(probeKey, null, false);
        return null;
      }

      if (typeof createImageBitmap !== 'function' || typeof OffscreenCanvas !== 'function') {
        return null;
      }

      const blob = await res.blob();
      if (!blob || blob.size === 0 || blob.size > MAX_IMG_BYTES) {
        putImgCache(probeKey, null, false);
        return null;
      }

      let bitmap = null;
      try {
        bitmap = await createImageBitmap(blob);
        if (!bitmap || !bitmap.width || !bitmap.height) {
          putImgCache(probeKey, null, false);
          return null;
        }

        if (kind === 'logo') {
          const sz = 16;
          if (!logoCanvas) {
            logoCanvas = new OffscreenCanvas(sz, sz);
            logoCtx = logoCanvas.getContext('2d', { willReadFrequently: true });
          }
          const ctx = logoCtx;
          if (!ctx) return null;
          ctx.clearRect(0, 0, sz, sz);
          ctx.drawImage(bitmap, 0, 0, sz, sz);
          const data = ctx.getImageData(0, 0, sz, sz).data;
          const isWideWordmark = !isSmallIcon && bitmap.height > 0 && bitmap.width >= bitmap.height * 2.2;
          const invert = isDarkMonochromeRasterData(data, isSmallIcon, isSvgImg, isWideWordmark);
          const lightMono = !invert && isLightMonochromeRasterData(data, isSmallIcon, isSvgImg);
          const verdict = { kind: 'logo', invert, lightMono };
          putImgCache(probeKey, verdict, true);
          return verdict;
        }
        const sz = 12;
        if (!backdropCanvas) {
          backdropCanvas = new OffscreenCanvas(sz, sz);
          backdropCtx = backdropCanvas.getContext('2d', { willReadFrequently: true });
        }
        const ctx = backdropCtx;
        if (!ctx) return null;
        const sample = (sx, sy, sw, sh) => {
          ctx.clearRect(0, 0, sz, sz);
          ctx.drawImage(bitmap, sx, sy, sw, sh, 0, 0, sz, sz);
          const data = ctx.getImageData(0, 0, sz, sz).data;
          let sum = 0;
          let count = 0;
          for (let i = 0; i < data.length; i += 4) {
            if (data[i + 3] < 128) continue;
            sum += relLum(data[i], data[i + 1], data[i + 2]);
            count++;
          }
          return { mean: count > 0 ? sum / count : 0, count };
        };
        const bw = bitmap.width;
        const bh = bitmap.height;
        const totalPx = sz * sz;
        let sampled = { mean: 0, count: 0 };
        if (region && region.rw > 0 && region.rh > 0) {
          const sx = Math.max(0, Math.min(bw - 1, region.px ? region.rx : region.rx * bw));
          const sy = Math.max(0, Math.min(bh - 1, region.px ? region.ry : region.ry * bh));
          const sw = Math.max(1, Math.min(bw - sx, region.px ? region.rw : region.rw * bw));
          const sh = Math.max(1, Math.min(bh - sy, region.px ? region.rh : region.rh * bh));
          sampled = sample(sx, sy, sw, sh);
        } else {
          sampled = sample(0, 0, bw, bh);
        }
        const opaqueRatio = +(sampled.count / totalPx).toFixed(3);
        const verdict = {
          kind: 'backdrop',
          meanLum: sampled.count >= 4 ? +sampled.mean.toFixed(4) : 0,
          opaqueRatio,
        };
        putImgCache(probeKey, verdict, true);
        return verdict;
      } finally {
        if (bitmap && typeof bitmap.close === 'function') {
          try { bitmap.close(); } catch {}
        }
      }
    } catch {
      putImgCache(probeKey, null, false);
      return null;
    }
  })();

  inFlightImgProbes.set(probeKey, task);
  const out = await task;
  inFlightImgProbes.delete(probeKey);
  return out;
}
