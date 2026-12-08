# HANDOFF — DarkLite

## Done
- **Modularized core engine** (zero circular imports across 32 JS files, zero regressions):
  - `sheet-engine.js` (1,184 → 698L) → extracted `sheet-decl.js` (378L), `sheet-base-css.js`.
  - `engine.js` (2,699 → 650L) → extracted `engine-dom.js` (644L), `engine-remote.js` (480L), `engine-curtain.js` (441L), `engine-sheets.js` (421L).
  - `inline-engine.js` (3,044 → 528L) → extracted `inline-backdrops.js` (685L), `inline-svg.js` (427L), `inline-style.js` (385L), `inline-logos.js` (383L), `inline-ui-icons.js` (353L), `inline-controls.js` (330L).
- Updated `GEMINI.md` with new module map and direct `node`/`python3` commands.

## Current state
- **Build**: `dist/chromium/` & `dist/firefox/` clean (`content.js` 312.2 KB / 78.6 KB gz, `darklite-firefox.xpi` 147.3 KB, `darklite-chromium.zip` 147.2 KB, 0 runtime deps).
- **Tests**: **173/173 passing** (74 unit, 27 Chromium MV3 E2E, 62 Firefox 160 E2E across all 6 suites, 10 Pillow visual pixel checks with `0.000/255` diff on photos & already-dark).
- `css-value.js` (833L) and `background.js` (813L) intentionally kept intact (tight margins, hot-path/SW clarity).

## Next
- Clean baseline ready for future feature work or release; no open issues.
