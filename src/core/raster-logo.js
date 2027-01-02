// Zero-dependency 16x16 RGBA pixel classifier for monochrome dark logos/icons.
// Shared between content-script canvas probing (`inline-logos.js`) and MV3 background
// OffscreenCanvas probing (`background.js`) so same-origin and cross-origin verdicts match 100%.

/**
 * Decide whether a 16x16 RGBA ImageData buffer represents a flat, monochrome dark logo/icon
 * on a transparent background (and should be inverted on dark surfaces).
 * Rejects:
 *   - Vivid or dark chromatic product renders / color swatches (e.g. burgundy/forest/maroon)
 *   - 3D-shaded or photographic grayscale renders (high opaque luminance variance/span)
 *   - Solid filled shapes with no interior cutouts (e.g. dark product finish color swatches)
 *
 * @param {Uint8ClampedArray | Uint8Array | number[]} data - 16x16x4 RGBA pixel buffer
 * @param {boolean} isSmallIcon
 * @param {boolean} isSvgImg
 * @param {boolean} [isWideWordmark=false] - horizontal brand wordmark (`w / h >= 2.2`, e.g. colored mark + dark text)
 * @returns {boolean}
 */
export function isDarkMonochromeRasterData(data, isSmallIcon, isSvgImg, isWideWordmark = false) {
  let transparent = 0;
  let visible = 0;
  let dark = 0;
  let neutralDark = 0;
  let lightNeutral = 0;
  let colorful = 0;
  let opaque = 0;
  let sumL = 0;
  let sumL2 = 0;
  let minL = 255;
  let maxL = 0;
  let darkOpaque = 0;
  let darkSumL = 0;
  let darkSumL2 = 0;
  let darkMinL = 255;
  let darkMaxL = 0;
  let minX = 16;
  let maxX = -1;
  let minY = 16;
  let maxY = -1;

  for (let idx = 0, px = 0; idx < data.length; idx += 4, px++) {
    const a = data[idx + 3];
    if (a < 20) {
      transparent++;
      continue;
    }
    visible++;
    const x = px & 15;
    const y = px >> 4;
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;

    const r = data[idx];
    const g = data[idx + 1];
    const b = data[idx + 2];
    const luma = r * 0.299 + g * 0.587 + b * 0.114;
    const maxC = r > g ? (r > b ? r : b) : (g > b ? g : b);
    const minC = r < g ? (r < b ? r : b) : (g < b ? g : b);
    const spread = maxC - minC;
    const sat = maxC > 0 ? spread / maxC : 0;

    // Reject vivid hues AND saturated dark chromatic objects (e.g. burgundy/forest/brown photos),
    // while still allowing near-black dark-navy monochrome wordmarks (luma <= 48, e.g. #0f2b46).
    if (spread > 108 || (spread > 48 && luma > 76) || (spread > 24 && sat > 0.32 && luma > 48)) {
      colorful++;
    }
    if (luma < 82 || (isSmallIcon && luma < 105 && spread <= 32)) dark++;
    // Dark neutral ink (black/charcoal) OR near-black dark-navy wordmark ink (e.g. #1d2458, #00285a)
    const isDarkInk = (luma < 82 && spread <= 32) || (luma <= 48 && spread <= 75) || (luma <= 42 && spread <= 125);
    if (isDarkInk) neutralDark++;
    if (luma > 165 && spread <= 40) lightNeutral++;

    if (a >= 200) {
      opaque++;
      sumL += luma;
      sumL2 += luma * luma;
      if (luma < minL) minL = luma;
      if (luma > maxL) maxL = luma;
      if (isDarkInk) {
        darkOpaque++;
        darkSumL += luma;
        darkSumL2 += luma * luma;
        if (luma < darkMinL) darkMinL = luma;
        if (luma > darkMaxL) darkMaxL = luma;
      }
    }
  }

  const minTransparent = isSvgImg && isSmallIcon ? 8 : 32;
  if (visible < 6 || transparent < minTransparent) return false;
  const isStrictMono = dark / visible >= 0.84 && colorful / visible <= 0.12;
  // Horizontal brand wordmarks often pair a colored emblem with black or dark-navy text
  // (e.g. SubQ, Suez, Artificial Analysis). Because DarkLite applies `invert(0.91) hue-rotate(180deg)`,
  // inverting lifts the invisible dark wordmark while preserving the accent mark's hue.
  const isTwoToneWordmark =
    isWideWordmark &&
    !isSmallIcon &&
    lightNeutral / visible <= 0.08 &&
    neutralDark / visible >= 0.45 &&
    colorful / visible <= 0.50 &&
    (neutralDark + colorful) / visible >= 0.80;
  if (!isStrictMono && !isTwoToneWordmark) return false;

  if (!isSvgImg) {
    // Reject 3D-shaded product renders / dark grayscale photos (continuous tonal shading across opaque pixels).
    // For two-tone wordmarks (bright colored emblem + flat dark text), measure shading variance within dark-ink
    // pixels only so the bimodal luminance gap between the emblem and text doesn't false-reject flat PNG logos.
    if (isStrictMono) {
      if (opaque >= 24) {
        const meanL = sumL / opaque;
        const stdL = Math.sqrt(Math.max(0, sumL2 / opaque - meanL * meanL));
        if (stdL > 11 && (maxL - minL) > 42) return false;
      }
    } else if (darkOpaque >= 16) {
      const dMean = darkSumL / darkOpaque;
      const dStd = Math.sqrt(Math.max(0, darkSumL2 / darkOpaque - dMean * dMean));
      if (dStd > 11 && (darkMaxL - darkMinL) > 42) return false;
    }

    // Reject solid filled shapes with zero interior cutouts (e.g. product finish color swatches, dark discs/tiles)
    const bw = maxX - minX + 1;
    const bh = maxY - minY + 1;
    const bboxArea = bw * bh;
    if (bw >= 6 && bh >= 6 && opaque >= 72 && opaque / bboxArea >= 0.58) {
      const padX = Math.max(2, Math.floor(bw / 4));
      const padY = Math.max(2, Math.floor(bh / 4));
      let coreTotal = 0;
      let coreOpaque = 0;
      for (let y = minY + padY; y <= maxY - padY; y++) {
        for (let x = minX + padX; x <= maxX - padX; x++) {
          coreTotal++;
          if (data[((y << 4) + x) << 2 | 3] >= 200) coreOpaque++;
        }
      }
      if (coreTotal >= 9 && coreOpaque === coreTotal) return false;
    }
  }

  return true;
}

/**
 * Decide whether a 16x16 RGBA buffer is a flat, light/white monochrome logo or icon
 * on a transparent background. Used to undo author `filter: invert()` that painted
 * those assets black for a light header, once DarkLite has darkened the surface.
 */
export function isLightMonochromeRasterData(data, isSmallIcon, isSvgImg) {
  let transparent = 0;
  let visible = 0;
  let lightNeutral = 0;
  let colorful = 0;
  let opaque = 0;
  let sumL = 0;
  let sumL2 = 0;
  let minL = 255;
  let maxL = 0;

  for (let idx = 0; idx < data.length; idx += 4) {
    const a = data[idx + 3];
    if (a < 20) {
      transparent++;
      continue;
    }
    visible++;
    const r = data[idx];
    const g = data[idx + 1];
    const b = data[idx + 2];
    const luma = r * 0.299 + g * 0.587 + b * 0.114;
    const maxC = r > g ? (r > b ? r : b) : (g > b ? g : b);
    const minC = r < g ? (r < b ? r : b) : (g < b ? g : b);
    const spread = maxC - minC;
    const sat = maxC > 0 ? spread / maxC : 0;
    if (spread > 108 || (spread > 48 && luma > 76) || (spread > 24 && sat > 0.32 && luma > 48)) {
      colorful++;
    }
    if (luma > 165 && spread <= 40) lightNeutral++;
    if (a >= 200) {
      opaque++;
      sumL += luma;
      sumL2 += luma * luma;
      if (luma < minL) minL = luma;
      if (luma > maxL) maxL = luma;
    }
  }

  const minTransparent = isSvgImg && isSmallIcon ? 8 : 32;
  if (visible < 6 || transparent < minTransparent) return false;
  if (lightNeutral / visible < 0.84 || colorful / visible > 0.12) return false;
  if (!isSvgImg && opaque >= 24) {
    const meanL = sumL / opaque;
    const stdL = Math.sqrt(Math.max(0, sumL2 / opaque - meanL * meanL));
    if (stdL > 11 && (maxL - minL) > 42) return false;
  }
  return true;
}
