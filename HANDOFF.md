# HANDOFF — DarkLite

## Done
- **Gmail / dark-surface inverted controls fix (`src/core/inline-controls.js`)**:
  - Added `_getOriginalAncestorSurfaceLum(el)` inside `withoutOwnSheets()` so `scanInvertedControls` only flips monochrome dark controls (`data-dl-inv-ctrl="1"`) when their original pre-DarkLite ancestor surface is genuinely light (`lum >= 0.30`).
  - Fixes bright `#d6d8da` pills and dark-on-dark icons inside Gmail's Google Account Switcher (`ogs.google.com`) and other dark popovers/cards/iframes, while keeping black-on-white selected pills working cleanly.
  - Fixed `maxW` calculation (`Math.min(680, vw * 0.88)` instead of `Math.max`).
- **Transparent iframe & ARIA dialog extra rectangle fix (`src/core/sheet-base-css.js`, `src/core/engine.js`)**:
  - `buildBaseCss(..., isSubframe)` now omits opaque `background-color` on `:root` and `:where(html,body)` inside subframes (`window.self !== window.top`), preserving transparent rounded popover iframes (`ogs.google.com`, chat/apps widgets).
  - Restricted opaque `background-color:${elevated}` base rule to native `dialog,[popover]` only (not ARIA `[role="dialog"]/[role="menu"]/[role="listbox"]` positioning wrappers).
- **Pre-load white screen / anti-flash fixes**:
  - `src/extension/background.js`: split `dl-early-curtain` (`early-curtain.js`, 6.2 KB) into its own dedicated `document_start` script registration separate from `dl-content` (`content.js`, 315 KB) so Chromium & Firefox execute the curtain immediately without waiting to parse `content.js`.
  - `src/core/engine-curtain.js`: resolve `'probing'` state (`_tryResolveProbe(true)`) synchronously before removing the early curtain on timeout; raised `CURTAIN_TIMEOUT_MS` to `2200ms` (matching `scripts/build.mjs` boot timer) and `VEIL_TIMEOUT_MS` in `src/core/engine-remote.js` to `2000ms`.
  - `src/extension/content.js`: engage default early curtain whenever `document.readyState !== 'complete'` on fresh HTTP(S) navigations.
- **Regression tests**: added `tests/unit/gmail-and-antiflash.test.mjs` (4 new tests).

## Current state
- **Build**: `dist/chromium/` & `dist/firefox/` clean (`early-curtain.js` 6.2 KB, `content.js` 315.8 KB, `background.js` 42.6 KB).
- **Tests**: **136/136 passing** (82 unit, 27 Chromium MV3 E2E, 17 Firefox 160 E2E incl. selected-pills, 10 Pillow visual pixel checks with `0.000/255` diff on photos & already-dark).

## Next
- Reload unpacked extension in Chromium/Firefox to pick up the updated `dist/` bundles and verify on live Gmail (`mail.google.com`).
