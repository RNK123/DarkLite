# HANDOFF — DarkLite

## Done
- **CSS Compiler & Color Pipeline Overhaul (`css-text-parser.js`, `sheet-text.js`, `sheet-template.js`, `sheet-decl.js`, `sheet-engine.js`, `sheet-base-css.js`, `var-graph.js`, `color-math.js`, `css-value.js`)**:
  - Eliminated O(N²) `indexOf('(')` in `scanFlatBodySlice` (bounded single-pass charCode loop with depth/quote tracking) and O(N²) `lastIndexOf(';')` in `sheet-text.js` flat scanner; tightened `COLOR_JUMP_RE` and routed quote-only blocks through the flat fast path.
  - Expanded `canCacheBody` (flat + streaming, 4096 FIFO cap) to cache `DF_BG + DF_BORDER_*`, `DF_BORDER_COLOR`, `DF_BORDER_SIDE_MULTI`, `DF_BG_CLIP`, and `DF_SHADOW` (with `nc` guard); extracted `src/core/sheet-template.js` (`compileFromTemplate`, `groupEmittedRules`).
  - Fixed `seen.bgImg` poisoning on solid `background: #hex` (`cacheTag === 3`), guarded `getMaterialIconFilter` on `.png`/`.svg`, reused `_geomZeroScratch`, merged adjacent CSSOM `@media`/`@supports`/`@layer` blocks, rounded `trgb` in `buildOverlayCss`, hoisted `compRatio` in `color-math.js`, raised `svgUriCache` to 512, and cached `VarGraph` `wKey`/`gKey`.
- **Inline, Shadow DOM, Startup & Caching (`inline-engine.js`, `inline-style.js`, `inline-logos.js`, `engine.js`, `engine-dom.js`, `engine-shadow.js`, `engine-sheets.js`, `engine-curtain.js`, `content.js`, `page-hook.js`, `background.js`, `build.mjs`)**:
  - Fixed `background.js` `resolveCssRequest` `rawL1Entry.css` L1 RAM cache bug; folded all 17 `ROLE.*` bits in `scripts/build.mjs`.
  - Decoupled `_ensureLogoMixin()` from `_ensurePostPaintMixins()`, deferred `_ensureDomObserver()` until after `_scanInitialDom()`, added `COLOR_STYLE_ATTR_RE` pre-filter, O(1) `getElementsByTagName` QSA gates, `page-hook.js` append-length cache + `__dlVer` stamping, `_usePageArray` caching in `_setAdopted`, `hashStyleNode` zero-copy `<style>` hashing, `performance.getEntriesByName` pre-failed `<link>` curtain release, and skipped `GET_HOST_DELTAS` stall when `startedFromCache`.

## Current state
- **Build & Lint**: `dist/chromium/` & `dist/firefox/` (`352.8 KB` `content.js`, `196.6 KB` zip/xpi); `node scripts/lint.mjs` 0 errors, 1 warning (`css-text-parser.js` 916 lines).
- **Tests**: **135/135 unit tests**, **15/15 Chromium CDP E2E**, **Chromium reload-cache & 9/9 v1.30 MV3**, **9/9 Firefox 160 E2E**, and **10/10 Pillow visual checks** (`0.000/255` diff on photos & already-dark) passing.
- **Benchmarks (`tests/e2e/benchmark.mjs`)**: `news-portal` `2.40 ms` engine (`3.80 ms` total), `tailwind-shadcn` `1.70 ms` (`2.80 ms`), `spa-shadow-dom` `2.60 ms` (`5.40 ms`), `stress-10k` `6.90 ms` engine (`21.40 ms` total, `1.74x` vs naive clone), `rethemeMs` **`32.70 ms -> 24.90 ms`**.

## Next
- Reload `dist/firefox/` or `dist/chromium/` in browser and verify live telemetry via `node scripts/read-telemetry.mjs`.
