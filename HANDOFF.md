# HANDOFF — DarkLite

## Done
- **Removed latency-hiding shortcuts & benchmark-fitted caches (`6905f38`, -1,012 lines, -17.4 KB `content.js`)**:
  - Deleted `bg-host-cache.js` and `GET_HOST_DELTAS`/`PUT_HOST_DELTA` 2 ms IPC race; fixed double `persistGet('raw', url)` miss in `background.js`.
  - Removed 35 ms `@media` deferral, 3.5 MB `__dl_x3_*`/`__dl_xc_i3__` `sessionStorage` cache (tightened cross-origin `__dl_xc_v2__` to 200 KB/item, 500 KB total, 8 entries), synthetic `isCleanFlatCss`/`flatTemplate`/`scannedCache`, and hardcoded default preset in `color-math.js`.
  - Fixed `tests/e2e/benchmark.mjs` to clear `sessionStorage` before every measured run for honest cold-start numbers.
- **Fixed real telemetry bottlenecks**:
  - **Prevented native-dark false starts** (`ggsel.net` 38.8 ms, `yggreborn.org` 23.4 ms, `payment.ggsel.com` 16.4 ms): `isPageNativelyDark()` marks unstyled empty SPA shells as `uncertain: true` so `_tryResolveProbe(false)` waits during `loading` instead of prematurely compiling sheets; `_handleWindowLoad()` now re-probes native dark *before* compiling late-arriving stylesheets.
  - **Reduced redundant CSSOM DOM/Xray reads** in `sheet-engine.js`: cached `background-color` across `bg + border` / `bg + bg-image` rules (1 read instead of up to 3) and kept `color` + `width`/`height` rules on the fast path.
  - Measured `style.cssText` / `rule.cssText` vs `style[j]` in real Chromium & Firefox: `cssText` serialization is 1.1–1.8× *slower* than `style[j]`, so direct CSSOM property iteration remains the fastest synchronous path.

## Current state
- **Dist**: `content.js` `319.0 KB` (was `336.0 KB`), `background.js` `31.9 KB`, `zip`/`xpi` `180.5 KB`.
- **Tests & Lint**: `node scripts/lint.mjs` **0 errors, 0 warnings**; **133/133 unit**, **15/15 Chromium CDP E2E**, **4/4 reload-cache**, **9/9 v1.30 MV3**, **9/9 Firefox 160 E2E**, **10/10 Pillow visual checks** passing.
- **Honest cold benchmarks (`bench-run node tests/e2e/benchmark.mjs`)**: `news-portal` `2.40 ms`, `tailwind-shadcn` `1.90 ms`, `spa-shadow-dom` `2.70 ms`, `stress-10k` `12.40 ms` (`26.30 ms` total, 1.34x vs naive clone), `already-dark` `0.50 ms`, `insertRule(+200)` `0.80 ms`, `rethemeMs` `22.80 ms`, `domStorm` `2.70 ms`.

## Next
- Reload built `dist/` in Firefox/Brave and inspect live telemetry (`node scripts/read-telemetry.mjs`) to confirm native-dark false starts drop to ~0 ms in real browsing.
