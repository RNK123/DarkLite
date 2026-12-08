# HANDOFF — DarkLite

## Done
- **Zero-overhead automatic local telemetry & diagnostics**:
  - `src/core/telemetry.js`: pure aggregator, auto-anomaly detector (`slow-init`, `slow-inline`, `heavy-inline`, `large-delta`, `cors-fail`, `curtain-timeout`, `runtime-error`), bounded ring buffers (120 recent visits, 50 errors, 150 LRU hosts), and diagnostic report builder.
  - `src/core/engine.js`, `engine-curtain.js`, `engine-remote.js`: added passive scalar phase timings (`sheetsMs`, `inlineMs`, `remoteMs`), `sheetsFailed`, `curtainTimedOut`, and capped error capture.
  - `src/extension/content.js`: automatic off-critical-path reporter (`requestIdleCallback` post-load + `visibilitychange`/`pagehide`, max once per top-level visit).
  - `src/extension/bg-telemetry.js` + `background.js`: lazy hydration + 8s debounced `storage.local` persistence (`darklite_telemetry_v1`), `TELEMETRY_EVENT` / `GET_TELEMETRY` / `CLEAR_TELEMETRY` handlers.
  - `src/extension/options.{html,css,js}` + `i18n.js`: automatic **Diagnostics & Telemetry** card (KPI strip, slowest/anomaly sites, recent errors, one-click Copy JSON & Export JSON).
  - `tests/unit/telemetry.test.mjs`: 4 new unit tests covering hydration, anomalies, aggregation, and buffer bounds.

## Current state
- **Build**: `dist/chromium/` & `dist/firefox/` clean (`content.js` 314.0 KB / 79.1 KB gz, `background.js` 42.5 KB, `options.js` 23.8 KB, 0 runtime deps).
- **Tests**: **124/124 passing** (78 unit, 27 Chromium MV3 E2E, 9 Firefox 160 E2E, 10 Pillow visual pixel checks with `0.000/255` diff on photos & already-dark).

## Next
- Clean baseline ready for real-world telemetry collection and future optimizations; no open issues.
