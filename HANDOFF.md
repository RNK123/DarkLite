# HANDOFF — DarkLite

## Done
- **Fixed `background-clip: text` gradient text rendered as solid rectangles (e.g. `one.google.com/plans`)**:
  - `src/core/sheet-decl.js`: narrowed single-color and single-gradient `background:` shorthands to `background-color:` / `background-image:` even with `roleOverride` (`isTextClip`, `isMaskIconRule`, `isThinBarRule`) or `var()` stops, and included `background-color` in `isTextClip` `ROLE.TEXT` override.
  - `src/core/sheet-text.js`, `src/core/sheet-engine.js`, `src/core/inline-style.js`: re-emit/restore `-webkit-background-clip: text; background-clip: text;` whenever a non-narrowable `background:` shorthand (e.g. `var(--grad)` or composite `position/size`) is emitted on a `background-clip: text` rule/element.
- **Removed latency-hiding shortcuts & fixed telemetry bottlenecks (`6905f38`)**:
  - Removed `bg-host-cache.js`, 35 ms `@media` deferral, 3.5 MB `sessionStorage` cache, and synthetic fast-paths; fixed native-dark false starts on unstyled SPA shells and redundant CSSOM reads.

## Current state
- **Dist**: `content.js` `320.3 KB`, `background.js` `31.9 KB`, `zip` `180.7 KB`, `xpi` `180.8 KB`.
- **Tests & Lint**: `node scripts/lint.mjs` **0 errors, 0 warnings**; **136/136 unit**, **15/15 Chromium CDP E2E**, **4/4 reload-cache**, **9/9 v1.30 MV3**, **9/9 Firefox 160 E2E**, **10/10 Pillow visual checks** passing.

## Next
- Reload built `dist/` in Firefox/Brave and verify `one.google.com/plans` gradient text ("Pro", "Ultra", badge) renders cleanly.
