# HANDOFF — DarkLite

## Done
- **Large-Site Engine Latency Overhaul (`css-text-parser.js`, `sheet-text.js`, `sheet-engine.js`, `sheet-decl.js`, `css-value.js`, `color-math.js`, `var-graph.js`, `engine-sheets.js`, `engine-remote.js`, `engine.js`, `content.js`, `background.js`, `bg-host-cache.js`)**:
  - Single-pass zero-AST streaming CSS text compiler with O(1) `COLOR_JUMP_RE` rule/block skipping, multi-rule clean-segment fast-forward (~41% of Gmail-scale CSS skipped in O(1)), SIMD `indexOf` brace-jumping `skipBalancedFast`, paren-aware unquoted `data:` handling, and cross-sheet `ThemeTransformer._rawBodyCache` (incl. `seen._all` resets & non-card `box-shadow`).
  - Split `compileCssomStyleDecl` cold JIT hot-path + unified `CSSOM_PROP_CODE` table, eliminated per-rule `getFullSel` closures, skipped dead `forced-colors` / `-ms-high-contrast` `@media` blocks, and added lazy idle/resize flushing for non-matching `@media` blocks on large sheets.
  - Added universal synchronous per-key raw-string `sessionStorage` delta caching (zero JSON CSS escaping, 1.5 MB/item, 3.5 MB total) for same-origin `<link>` (Apple/DeepL) and large `<style>` (Gmail), with exact `seen`-bitmask validation, `VarGraph.exportSheetDefs`/`importSheetDefs`, and pre-extracted shadow var uses (`u`).
  - Added cross-tab host delta pre-hydration (`bg-host-cache.js`: `GET_HOST_DELTAS`/`PUT_HOST_DELTA` in parallel with `loadConfig()`, L1 RAM LRU + L2 Cache API) and fixed cross-origin `compiledCss` `allSeen` (`\x01`) reuse on Sheet #2+ (raised `putCompiledCache` cap to 2 MB).
  - Added 6 regression tests in `tests/unit/perf-fastpaths.test.mjs`.

## Current state
- **Build & Lint**: `dist/chromium/` & `dist/firefox/` rebuilt cleanly; `node scripts/lint.mjs` 0 errors, 0 warnings across 63 JS/MJS + 6 JSON files.
- **Tests**: **135/135 unit tests**, **28/28 Chromium MV3 E2E**, **9/9 Firefox 160 E2E**, and **10/10 Pillow visual checks** (`0.000/255` diff on photos & already-dark) passing.
- **Benchmarks**:
  - `tests/e2e/benchmark.mjs` Stress 10k rules: **`17.70 ms -> 6.70 ms`** (2.64x faster, 1.58x faster than naive regex clone); `insertRule` storm: `1.30 ms -> 0.70 ms`.
  - Apple.com real 651 KB (8 `<link>`): Chromium COLD `34.4 -> 29.7 ms`, WARM **`27.2 -> 9.5 ms`** (`sheetsMs` **`22.9 -> 2.9 ms`**, 8/8 cached), NEW TAB **`10.6 ms`** (`3.1 ms` sheets); Firefox WARM **`9 ms`** (`6 ms` sheets, 8/8 cached).
  - Gmail-scale 3.5 MB (4 Google Boq `<style>`): Chromium COLD **`80.2 -> 58.4 ms`**, WARM **`85.5 -> 15.6 ms`** (`sheetsMs` **`81.3 -> 9.7 ms`**, 4/4 cached), NEW TAB **`15.5 ms`** (`9.0 ms` sheets); Firefox COLD **`95 -> 82 ms`**, WARM **`24 ms`** (`21 ms` sheets, 4/4 cached).

## Next
- Reload the updated extension build in Firefox/Brave (`dist/firefox/` or `dist/chromium/`) and verify real-world `mail.google.com` & `www.apple.com` telemetry via `node scripts/read-telemetry.mjs`.
