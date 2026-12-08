# HANDOFF — DarkLite

## Done
- **CSS `@keyframes` Color Rewriting (`src/core/css-text-parser.js`, `src/core/sheet-text.js`, `src/core/sheet-engine.js`, `src/core/config.js`)**:
  - Added color-changing `@keyframes` / `@-webkit-keyframes` / `CSSKeyframesRule` (type 7) rewriting with a zero-allocation `COLOR_JUMP_RE` prefilter (95%+ pure transform/opacity animations skipped).
  - Re-emits complete keyframe blocks preserving non-color animated declarations (`transform`, `opacity`, narrowed shorthand width/style) and `var()` usages; fixes `animation-fill-mode: forwards` white-flash/stuck bright banners such as Apple's `colorChangeRibbon` (`#ffffff` -> `#181a1b`). Bumped `computeThemeHash` cache version `c5` -> `c6`.
- **Hardened Monochrome Raster Logo Classifier (`src/core/raster-logo.js`, `src/core/inline-logos.js`, `src/extension/background.js`)**:
  - Extracted zero-dependency `isDarkMonochromeRasterData()` shared across same-origin canvas and MV3 background `OffscreenCanvas` probing (bumped SW `probeKey` to `v2|`).
  - Rejects dark chromatic product photos (e.g. burgundy iPhone 18 Pro chapternav PNG), 3D-shaded grayscale product renders (`stdL > 11 && spanL > 42`), and solid filled color swatches (`_SW_COLOR` discs with 100% opaque core) while preserving real dark monochrome wordmarks (including `#0f2b46` dark navy) and UI icons.
- **Visual Audit Accuracy (`src/core/visual-audit.js`)**:
  - Fixed `overMedia` detection when a shared opaque ancestor (`<a>`) contains the `<img>` (its background sits *behind* the media, not above it).
  - Skipped WCAG 1.4.3 inactive/dimmed subtrees (`aria-hidden="true"`, `inert`, `opacity < 0.55`) and fixed ancestor-opacity compositing for solid-backed controls.
- **Regression Tests**: Added `tests/unit/keyframes-and-raster-logo.test.mjs` (+7 tests).

## Current state
- **Build & Lint**: `dist/chromium/` & `dist/firefox/` rebuilt cleanly (`content.js 306.7 KB`, `background.js 35.4 KB`, `audit-overlay.js 63.4 KB`); `node scripts/lint.mjs` 0 errors, 0 warnings across 58 JS/MJS + 6 JSON files.
- **Tests**: **102/102 unit tests**, **28/28 Chromium MV3 E2E**, **37/37 Firefox 160 E2E** (core + readability + UI icons), and **10/10 Pillow visual checks** passing (`0.000/255` diff on photos & already-dark).
- **Live `www.apple.com/fr/` verification**: homepage top (`colorChangeRibbon`), TV gallery, `/fr/iphone/`, and `/fr/store` all score **100/100** with **0** issues and **0** false-positive image/swatch inversions (Trade In dark monochrome wordmark remains inverted).

## Next
- Optional: run `bg-build node tests/e2e/audit-crawler.mjs --compare-baseline` to refresh the 20-site baseline scores after the `@keyframes` and visual-audit improvements.
