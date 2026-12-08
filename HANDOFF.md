# HANDOFF — DarkLite

## Done
- **Automated Multi-Site Visual Audit Pipeline**:
  - Added shared DOM & WCAG contrast auditor (`src/core/visual-audit.js`) checking text contrast, bright surfaces, `::before`/`::after` bright gradients, invisible SVG/CSS icons, and inverted media, grouped by root-cause pattern.
  - Added zero-dependency CDP crawler (`tests/e2e/audit-crawler.mjs`) over 20 curated real websites (`tests/e2e/audit-sites.mjs`) + Pillow pixel analyzer (`tests/e2e/audit-pixels.py`) generating annotated Before/After grids, `tests/e2e/audit-report/REPORT.md`, and regression baseline (`tests/e2e/audit-baseline.json`).
- **On-Demand Live Audit Overlay in Extension Popup**:
  - Built standalone `audit-overlay.js` (75.7 KB, 0 KB added to `content.js`), triggered from a new audit icon button in `popup.html` via `RUN_VISUAL_AUDIT` (`background.js` `scripting.executeScript`). Highlights defects live on any page and copies a Markdown diagnostic report in 1 click.
- **Generic Root-Cause Rendering Fixes Discovered by the Crawler**:
  - **Transparent iframe canvas (`src/core/sheet-base-css.js`)**: added `:where(iframe){color-scheme:normal;}` on top-level docs so parent `<iframe>` matches subframe `color-scheme:normal` (W3C CSS Color Adjustment §2.3), fixing opaque gray backdrops on BBC News / The Guardian / consent modals & popovers.
  - **Blink lossy CSSOM pending-substitution shorthands (`src/core/sheet-engine.js`, `src/core/engine-sheets.js`)**: recovered overridden `background`/`border` shorthands via `style.cssText` and lossless text fallback (`hasLossyShorthand`), fixing Wikipedia's white sticky gradient bars (`::after`).
  - **Material icon filter guard (`src/core/sheet-decl.js`, `src/core/sheet-engine.js`, `src/core/inline-style.js`)**: skipped `filter:invert(...)` on form controls (`<select>`, `<input>`) and rules with opaque `background-color` (fixed `pkg.go.dev` bright white `<select>`).
  - **Bright-backdrop false-positive guard (`src/core/inline-backdrops.js`)**: required >= 28% opaque coverage behind text for raster/SVG backdrops, skipped repeating SVG textures, and never forced dark ink (`data-dl-on-light="1"`) onto opaque dark surfaces (fixed invisible dark-on-dark text on The Guardian & reduced Stripe Docs issues from 40 to 2).
  - Bumped `computeThemeHash` salt to `'c4'`; added 7 regression tests in `tests/unit/visual-audit.test.mjs`.

## Current state
- **Build**: `dist/chromium/` & `dist/firefox/` clean (`audit-overlay.js` 75.7 KB on-demand).
- **Tests**: **137/137 passing** (91 unit, 27 Chromium MV3 E2E, 9 Firefox 160 E2E, 10 Pillow visual checks with `0.000/255` diff on photos & already-dark).
- **20-site Live Audit**: **96.2/100 average score** (up from 91.4/100; high issues dropped from 46 to 7; 13/20 sites at 100/100, 17/20 >= 92/100).

## Next
- Reload unpacked extension in Chromium/Firefox and test the new Audit button in the popup on any live page.
- Optional: investigate remaining 7 high findings (MDN Shadow DOM sidebar ad black text, Stripe Docs credit card SVG chip, W3C `details.wpt-tests-block` summary) via `bg-build node tests/e2e/audit-crawler.mjs --sites=mdn,docs-stripe,w3c-css`.
