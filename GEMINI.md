# DarkLite — Project Guide

Dynamic dark-mode browser extension for Chromium & Firefox MV3 (OKLab perceptual color transforms + CSSOM delta `adoptedStyleSheets`).

## Commands (wrap heavy runs with `bg-build`)
- Build: `bg-build npm run build` (`node scripts/build.mjs`)
- Unit tests: `bg-build npm run test:unit` (`node --test tests/unit/*.test.mjs`)
- Targeted test: `node --test tests/unit/<name>.test.mjs`
- Benchmarks: `bg-build npm run bench` (`node tests/e2e/benchmark.mjs`)
- E2E / visual: `bg-build npm run test:cdp`, `bg-build npm run test:firefox`, `npm run verify:visual`
- Full suite: `bg-build npm test`

## Architecture & Hot Paths
- `src/core/`:
  - Largest hot-path engines: `inline-engine.js` (~119 KB), `engine.js` (~102 KB), `sheet-engine.js` (~48 KB), `css-value.js` (~33 KB).
  - Supporting modules: `color-parse.js`, `css-text-parser.js`, `color-math.js`, `dark-detect.js`, `site-rules.js`, `var-graph.js`, `constants.js`, `config.js`.
- `src/extension/`: `content.js`, `background.js`, `page-hook.js`, `storage.js`, `i18n.js`, `popup.{html,css,js}`, `options.{html,css,js}`, `manifest.{chromium,firefox}.json`.
- `dist/`: generated build output — never edit directly.

## Working Rules
- Do not bulk-read all of `src/core/` or `tests/e2e/` into the main context upfront; run benchmarks/unit tests first and inspect targeted files or line ranges (or delegate broad surveys to a `research` subagent).
- Never read binary PNGs under `tests/e2e/screenshots/` unless specifically debugging visual diffs.
- Preserve both Chromium MV3 and Firefox MV3 compatibility (Xray wrappers, `adoptedStyleSheets`, anti-flash, text-on-image readability).
