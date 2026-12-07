# HANDOFF — DarkLite

## Done
- **Color / CSS parsing & transforms** (`color-parse.js`, `color-math.js`, `css-value.js`, `var-graph.js`): zero-alloc charCode `parseFastRgb`, 256-entry `HEX_BYTE` LUT, inline gamut binary search, `declCache` + single-token `var()`/color fast paths, O(sheetVars) `VarGraph.clearSheet()`, bit-scan propagation.
- **CSS scanner & sheet compiler** (`css-text-parser.js`, `sheet-engine.js`): unified `SCAN_PROP` O(1) lookup, inline `DF_*` / geometry bitmasks, V8 `SlicedString` detachment (`detachSlice`) + `CANON_PROP` interning (-1.5 MB retained heap on 10k rules), sampled `hashString`, lazy `overlaySheet` (`buildOverlayCss`), fixed unconditional SVG selector regexes.
- **Core engine & inline engine** (`engine.js`, `inline-engine.js`, `dark-detect.js`): removed layout-thrashing `offsetTop` / `img.width` / SVG `getBoundingClientRect` during init, coalesced pre-paint rAF eager logo probes, `_inlineStyleCache` with copy-on-write shared `origStyles`, in-place `InlineEngine.retheme()`, 1-pass `processSync`, lazy `shadowBaseSheet`, single `_flushVarSheet` commit, deduplicated `_flushPending` & shadow root handling, dropped large local `entry.css` string retention.
- **Extension & build cleanup** (`background.js`, `popup.js`, `scripts/build.mjs`, `tests/e2e/benchmark.mjs`): `LUM_LUT` + singleton `OffscreenCanvas` in SW, `SLIDER_BINDINGS` dedupe, ASI-safe JS token minifier, dead code removal (`oklabToLinearSrgb`, duplicate helpers, unused fields).

## Current state
- **Build**: `dist/chromium/` & `dist/firefox/` clean (`content.js` 308.7 KB / 78.4 KB gz, 0 runtime deps).
- **Benchmarks (median of 7, headless Brave)**:
  - `news-portal`: `6.60 -> 3.20 ms` engine (`2.1x`), `11.10 -> 5.90 ms` total (`1.9x`)
  - `tailwind-shadcn`: `3.70 -> 1.60 ms` engine (`2.3x`), `7.10 -> 3.30 ms` total (`2.2x`)
  - `spa-shadow-dom` (200×): `13.00 -> 3.20 ms` engine (`4.1x`), `21.70 -> 8.40 ms` total (`2.6x`), Δheap `1239 -> 838 KB`
  - `stress-10k` (10k rules): `169.90 -> 24.40 ms` engine (`7.0x`), `269.80 -> 49.60 ms` total (`5.4x`), all 400/400 inline nodes in 1 pass, live retained heap `~1.7 MB`
  - `insertRule` (+200): `4.80 -> 1.70 ms` (`2.8x`); live re-theme (10k): `134.50 -> 33.90 ms` (`4.0x`); 500 inline DOM storm: `3.40 -> 2.70 ms`
- **Tests**: 173/173 passing (74 unit, 27 Chromium MV3 E2E, 62 Firefox 160 E2E, 10 Pillow visual pixel checks with `0.000/255` diff on photos & already-dark).

## Next
- Ready for release or further feature work; no open issues or regressions.
