# HANDOFF — DarkLite

## Done
- **Removed latency-hiding shortcuts & benchmark-fitted caches (-860+ lines, -17.4 KB `content.js`)**:
  - Deleted `src/extension/bg-host-cache.js` and removed the `GET_HOST_DELTAS`/`PUT_HOST_DELTA` 2 ms `Promise.race` IPC (stopped waking SW on every tab load).
  - Fixed double `persistGet('raw', url)` miss in `src/extension/background.js` (`resolveCssRequest` → `fetchRemoteCss(url, true)`).
  - Removed unconditional 35 ms `@media` deferral (`shouldDeferMedia`, `compileDeferredCssomMedia`, `_deferredMediaTimer`) in `engine-sheets.js`, `sheet-engine.js`, `sheet-text.js`, `css-text-parser.js`, and `engine.js`.
  - Removed the 3.5 MB same-origin/inline `sessionStorage` sheet cache (`__dl_x3_*` / `__dl_xc_i3__`) and tightened cross-origin `__dl_xc_v2__` budget to 200 KB/item, 500 KB total, 8 entries.
  - Removed synthetic-only `isCleanFlatCss` / `flatTemplate` / `scannedCache` and the 48-line hardcoded default preset in `ThemeTransformer`.
  - Fixed `tests/e2e/benchmark.mjs` to clear `sessionStorage` before every measured run for honest cold-start numbers.

## Current state
- **Dist**: `content.js` `318.6 KB` (was `336.0 KB`), `background.js` `31.9 KB` (was `34.0 KB`), `zip`/`xpi` `180.4 KB` (was `185.6 KB`).
- **Tests & Lint**: `node scripts/lint.mjs` **0 errors, 0 warnings**; **131/131 unit**, **15/15 Chromium CDP E2E**, **4/4 reload-cache**, **9/9 v1.30 MV3**, **9/9 Firefox 160 E2E**, **10/10 Pillow visual checks** passing.
- **Honest cold benchmarks (`bench-run node tests/e2e/benchmark.mjs`)**: `news-portal` `2.40 ms`, `tailwind-shadcn` `1.90 ms`, `spa-shadow-dom` `2.70 ms`, `stress-10k` `12.40 ms` (`26.30 ms` total, 1.34x vs naive clone), `already-dark` `0.50 ms`, `insertRule(+200)` `0.80 ms`, `rethemeMs` `22.80 ms`, `domStorm` `2.70 ms`.

## Next
- Attack real bottlenecks identified in telemetry: same-origin `<link>` CSSOM compilation overhead (especially Firefox Xray crossings), native-dark false starts (`ggsel.net`/`yggreborn.org`), and large delta CSS size on `mail.google.com`.
