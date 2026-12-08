# HANDOFF — DarkLite

## Done
- **Gmail / dark-surface inverted controls fix (`src/core/inline-controls.js`)**:
  - Added `_getOriginalAncestorSurfaceLum(el)` inside `withoutOwnSheets()` so `scanInvertedControls` only flips monochrome dark controls (`data-dl-inv-ctrl="1"`) when their original pre-DarkLite ancestor surface is genuinely light (`lum >= 0.30`).
  - Fixes bright `#d6d8da` pills and dark-on-dark icons inside Gmail's Google Account Switcher (`ogs.google.com`) and other dark popovers/cards/iframes, while keeping black-on-white selected pills working cleanly.
  - Fixed `maxW` calculation (`Math.min(680, vw * 0.88)` instead of `Math.max`).
- **Transparent iframe & Gmail rendering fixes (`sheet-base-css.js`, `sheet-engine.js`, `sheet-decl.js`, `inline-style.js`, `site-rules.js`)**:
  - Omitted `color-scheme:dark` & opaque `background-color` on `:root`/`html`/`body` in subframes (and skipped subframe `color-scheme:light -> dark` rewrites) to eliminate the W3C CSS Color Adjustment §2.3 opaque canvas backdrop rectangle around rounded popover iframes (`ogs.google.com`).
  - Removed `:where(th){background-color:...}` base rule (fixes stray gray column strip in Gmail's `De:/à:/Date:/Objet:` details table) and restricted `elevated` bg to native `dialog,[popover]`.
  - Auto-inverted Google Material black PNG/SVG icon URLs (`*_black_*dp.png`) in `sheet-decl.js` (fixes dark `☆` star, `▼` dropdown triangle, and Gmail toolbar icons while preserving colored icons like `star_googyellow500_20dp.png`).
  - Matched same-color inline `border-*-color` to `ROLE.BG` in `inline-style.js` so border-based bulletproof HTML email buttons (`Reset Password`) stay seamless single-color.
  - Added subtle search bar border for `mail.google.com` in `site-rules.js`.
- **Pre-load white screen / anti-flash fixes**:
  - `src/extension/background.js`: split `dl-early-curtain` (`early-curtain.js`, 6.2 KB) into its own dedicated `document_start` script registration separate from `dl-content` (`content.js`, 315 KB) so Chromium & Firefox execute the curtain immediately without waiting to parse `content.js`.
  - `src/core/engine-curtain.js`: resolve `'probing'` state (`_tryResolveProbe(true)`) synchronously before removing the early curtain on timeout; raised `CURTAIN_TIMEOUT_MS` to `2200ms` (matching `scripts/build.mjs` boot timer) and `VEIL_TIMEOUT_MS` in `src/core/engine-remote.js` to `2000ms`.
  - `src/extension/content.js`: engage default early curtain whenever `document.readyState !== 'complete'` on fresh HTTP(S) navigations.
- **Regression tests**: added `tests/unit/gmail-and-antiflash.test.mjs` (6 new tests).

## Current state
- **Build**: `dist/chromium/` & `dist/firefox/` clean (`early-curtain.js` 6.2 KB, `content.js` 317.3 KB, `background.js` 42.7 KB).
- **Tests**: **138/138 passing** (84 unit, 27 Chromium MV3 E2E, 17 Firefox 160 E2E incl. selected-pills, 10 Pillow visual pixel checks with `0.000/255` diff on photos & already-dark).

## Next
- Reload unpacked extension in Chromium/Firefox to pick up the updated `dist/` bundles and verify on live Gmail (`mail.google.com`).
