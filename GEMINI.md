# DarkLite — Project Guide

Dynamic dark-mode browser extension for Chromium & Firefox MV3 (OKLab perceptual color transforms + CSSOM delta `adoptedStyleSheets`).

## Commands (`npm` is not installed; invoke `node`/`python3` directly, wrap heavy runs with `bg-build`)
- Build: `bg-build node scripts/build.mjs`
- Lint: `node scripts/lint.mjs` (syntax, JSON, relative imports, MV3-unsafe/bug patterns)
- Unit tests: `bg-build node --test tests/unit/*.test.mjs`
- Targeted test: `node --test tests/unit/<name>.test.mjs`
- Benchmarks: `bench-run node tests/e2e/benchmark.mjs` (Teamwork scalar score: `bench-run node scripts/bench-teamwork.mjs`)
- E2E / visual: `bg-build node tests/e2e/cdp-test.mjs` (verifies page/SW/options console & `GET_TELEMETRY`), `bg-build node tests/e2e/firefox-test.mjs`, `python3 tests/e2e/verify-screenshots.py`
- Live browser telemetry (Firefox/Brave/Helium): `node scripts/read-telemetry.mjs [--browser=all|firefox|brave|helium] [--json]`
- Multi-site live audit: `bg-build node tests/e2e/audit-crawler.mjs --compare-baseline` (report in `tests/e2e/audit-report/REPORT.md`)
- Full suite: `bg-build bash -c 'node scripts/build.mjs && node --test tests/unit/*.test.mjs && node tests/e2e/cdp-test.mjs && node tests/e2e/chromium-reload-cache.mjs && node tests/e2e/chromium-v130-mv3.mjs && node tests/e2e/firefox-test.mjs && python3 tests/e2e/verify-screenshots.py'`

## Architecture & Hot Paths
- `src/core/` (modular, <=900 lines/file):
  - Engine orchestration: `engine.js`, `engine-dom.js`, `engine-shadow.js`, `engine-sheets.js`, `engine-curtain.js`, `engine-remote.js`.
  - Inline engine (lazy mixins): `inline-engine.js`, `inline-style.js`, `inline-backdrops.js`, `inline-svg.js`, `inline-logos.js`, `inline-ui-icons.js`, `inline-controls.js`.
  - Stylesheet compiler: `sheet-engine.js`, `sheet-text.js` (lazy streaming compiler), `sheet-decl.js`, `sheet-base-css.js`, `css-value.js`, `css-text-parser.js`, `var-graph.js`.
  - Color & site detection: `color-parse.js`, `color-math.js`, `dark-detect.js`, `site-rules.js`, `constants.js`, `config.js`, `telemetry.js`, `visual-audit.js`.
- `src/extension/`: `content.js`, `background.js`, `bg-telemetry.js`, `page-hook.js`, `audit-overlay.js`, `storage.js`, `i18n.js`, `popup.{html,css,js}`, `options.{html,css,js}`, `manifest.{chromium,firefox}.json`.
- `scripts/`: `build.mjs` (lazy module thunks), `minify-mangle.mjs` (zero-dep identifier compactor), `lint.mjs`, `read-telemetry.mjs`.
- `dist/`: generated build output — never edit directly.

## Working Rules
- Do not bulk-read all of `src/core/` or `tests/e2e/` into the main context upfront; run benchmarks/unit tests first and inspect targeted files or line ranges (or delegate broad surveys to a `research` subagent).
- Never read binary PNGs under `tests/e2e/screenshots/` unless specifically debugging visual diffs.
- Preserve both Chromium MV3 and Firefox MV3 compatibility (Xray wrappers, `adoptedStyleSheets`, anti-flash, text-on-image readability).
