# HANDOFF — DarkLite

## Done
- **2x+ Faster Rendering & Zero-Compromise Efficiency Overhaul**:
  - **Zero-AST Flat CSS Streaming Compiler (`src/core/sheet-text.js`, `src/core/css-text-parser.js`)**: extracted lazy `sheet-text.js`, added native C++ Irregexp `COLOR_JUMP_RE` + whole-block `bodyCache` + deduplicated `flatTemplate` for O(uniqueBodies) live slider re-theming (`coldTotalMs 17.25 → 6.65 ms` = **2.59x**, `rethemeEmitMs 3.90 → 0.95 ms` = **4.11x**).
  - **Minimal-Longhand Delta CSS & Fast Color Math (`src/core/sheet-decl.js`, `src/core/color-math.js`, `src/core/color-parse.js`, `src/core/var-graph.js`)**: narrowed static `border`/`border-*`/`outline`/`background` shorthands to minimal color longhands (-24% Blink `replaceSync` time), decoupled `parseDimFlag` from `css-text-parser.js`, added default-preset precomputed fast path + per-role color cache Maps + pure linear-sRGB `ROLE.TEXT` contrast loop.
  - **Layout-Thrashing Elimination & Lazy Mixins (`src/core/inline-engine.js`, `inline-style.js`, `inline-backdrops.js`, `inline-controls.js`, `inline-logos.js`, `inline-ui-icons.js`, `engine-curtain.js`)**: lazy-hydrated 6 `InlineEngine` submodules (~70 KB skipped during `initMs`), direct `el.style[camel]=val` cached writes (6.25x faster than `setAttribute`), pure read-then-write batching, zero-layout `_withoutOwnSheets()` + `hasCssBgUrl` backdrop gating, and fixed `_markOnLight` + `background-size: cover` backdrop bugs.
  - **Shadow DOM, MutationObserver & Bundle Compaction (`src/core/engine-dom.js`, `engine-sheets.js`, `engine.js`, `background.js`, `scripts/build.mjs`, `scripts/minify-mangle.mjs`)**: folded shadow base CSS into single shared Constructable Stylesheet per shadow root, `WeakMap` shadow tracking, preserved `insertRule()` rules across live re-theme, parallelized SW L2 cache, and added zero-dependency collision-free identifier compactor + lazy module thunks (`content.js 300.0 KB`, `background.js 34.1 KB`, `audit-overlay.js 62.9 KB`).
  - Added fast-path parity unit tests in `tests/unit/perf-fastpaths.test.mjs`.
- **Extension Error Telemetry, E2E Log Gate & Multi-Browser CLI Reader**:
  - Wired `background.js` `error`/`unhandledrejection` handlers into `bg-telemetry.js` (`recordBackgroundError`), upgraded `tests/e2e/cdp-test.mjs` to assert 0 page/SW/options exceptions or `console.error` + `GET_TELEMETRY` `recentErrors=0`, and added zero-dep `scripts/read-telemetry.mjs` (reads live Firefox SQLite+Snappy+StructuredClone and Brave/Helium LevelDB).
- **Gmail `.T-ays` Tooltip Spacer Border & Shorthand Cascade Reset Fix**:
  - Inspected live Gmail (`mail.google.com`) DOM & 4.3 MB `<style>` rules: `.T-ays` sets `border: 1px solid #666` early and overrides with `border: solid transparent; border-width: 10px 0;` later (wrapping `.T-ays-iP`). Fixed `sheet-decl.js`, `sheet-text.js`, and `engine-sheets.js` so shorthand `border*`/`outline` `transparent`/`currentcolor` resets, multi-token `border-color` resets, `background:` cross-layer resets, and cross-sheet `seen.border` propagation are preserved; bumped `computeThemeHash` (`c4` → `c5`), verified in real Firefox 160 & added regression tests.

## Current state
- **Build & Lint**: `dist/chromium/` & `dist/firefox/` clean; `node scripts/lint.mjs` 0 errors, 0 warnings.
- **Benchmarks (`stress-10k`)**: engine `20.30 → 10.0–10.5 ms` (**~2.0x**), `Δheap 5078 → ~3000 KB` (-40%), `recalcCount 3 → 1`, `incMs 1.40 → 0.90 ms`, `ui-icons` recalcs `12 → 5` & layouts `1 → 0`.
- **Tests**: **97/97 unit tests**, **15/15 Chromium CDP E2E**, **9/9 Firefox 160 Gecko E2E** + live Gmail `.T-ays`/`.amH` Firefox 160 verification passing.

## Next
- Optional: run `bg-build node tests/e2e/audit-crawler.mjs --compare-baseline` to verify live 20-site audit scores remain >= 96.2/100 after the `_markOnLight` + `background-size: cover` fixes.
