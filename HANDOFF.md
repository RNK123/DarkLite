# HANDOFF — DarkLite

## Done
- **Preserve Author-Original White Hero Text over Bright-Mean Backdrops (`src/core/inline-backdrops.js`)**:
  - Routed same-origin/CORS media (`meanLum >= 0.32`) through `_evaluateOrigTextAndDim` when `withoutOwnSheets` is available, and filtered out individual elements with `origLum >= 0.55` before applying `data-dl-on-light="1"` or `_probeRemoteBackdrop`.
  - Prevents mixed hero posters (e.g. Apple TV+ `12 12 12` with white `#f5f5f7` caption + `text-shadow` over a bright sky + dark silhouette) from being forced to `#121313` dark ink while preserving dark-ink restoration on genuinely dark-on-light product tiles.
- **Rescue Dark Carousel Pagination Dots & Active Progress Pills (`src/core/inline-ui-icons.js`, `src/core/sheet-base-css.js`)**:
  - Added `[role="tab"]` to `UI_CHROME_SELECTOR`, skipped text-bearing leaves before consuming check budget (`MAX_UI_ICON_CHECKS = 650`, `UI_ICON_BUDGET_MS = 8.0`), and extended `_inspectPseudoBars` / `_inspectUiChromeElement` to lift rounded dark-neutral dot/pill indicators (`4-48px x 4-14px`, `alpha >= 0.22`) on dark surfaces.
  - Added mutually exclusive `before-muted` / `after-muted` overlay tokens (`rgba(..., 0.44)`) vs solid `before` / `after` (`#e8e6e3`) so translucent inactive dots / pill tracks and opaque active progress fills stay distinct and readable (e.g. Apple `.dotnav-link`).
- **Regression Tests**: Added Apple TV+ white-text hero backdrop regression test in `tests/unit/perf-fastpaths.test.mjs` and Apple `.dotnav-link` pseudo-dot/pill regression test in `tests/unit/ui-icons-v114.test.mjs`.

## Current state
- **Build & Lint**: `dist/chromium/` & `dist/firefox/` rebuilt cleanly (`content.js 311.4 KB`); `node scripts/lint.mjs` 0 errors, 0 warnings.
- **Tests**: **108/108 unit tests**, **15/15 Chromium MV3 E2E**, and **9/9 Firefox 160 E2E** passing.
- **Live `www.apple.com/fr/` verification**: TV+ gallery pagination dots render `rgba(232, 230, 227, 0.44)` track/inactive + `rgb(232, 230, 227)` active progress fill; `12 12 12` caption stays `rgb(226, 224, 223)` with `text-shadow` intact; all 16 light promo tile texts still receive `data-dl-on-light="1"`.

## Next
- Reload the unpacked extension in your browser (`chrome://extensions` or `about:debugging`) to pick up the updated `dist/` build.
