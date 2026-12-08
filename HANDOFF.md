# HANDOFF — DarkLite

## Done
- **Phase 1 — Eliminate Phantom Borders & Extra Frames (`color-math.js`, `css-value.js`, `sheet-decl.js`, `sheet-text.js`, `sheet-engine.js`, `sheet-base-css.js`, `inline-controls.js`, `inline-style.js`, `engine-remote.js`, `constants.js`, `var-graph.js`)**:
  - Softened synthetic `box-shadow` rim (`0.14`/`0.18` -> `0.07`/`0.10`), skipped rim on tiny/negative-spread/ring-slot/reusable `--shadow-*` tokens, `var()`-only shadows, any bordered rule, and non-card selectors (`header`/`nav`/`footer`/`img`/`button`/`input`).
  - Recalibrated `ROLE.BORDER` (`#ffffff` border maps cleanly to `bgL`, removed hard `0.13` alpha floor on `hairlineLiftRgb`), added `ROLE.RGB_SHADOW`/`HSL_SHADOW`/`OKLCH_SHADOW` (fixes gray glowing shadow halos), and ported same-color `bg === border` -> `ROLE.BG` parity to stylesheets.
  - Narrowed `var()`/`calc()` `border`/`outline`/`column-rule`/`text-decoration` and color-fn `background` shorthands to `*-color` longhands; fixed `seen.*` reset drops (`background: none` with `seen.bgImg`, cross-origin `seen` flags); cleaned `sheet-base-css.js` (no forced bg on `code/pre/kbd/samp` or range/checkbox/radio inputs; `[data-dl-inv-ctrl="1"]` border gated by `data-dl-inv-bd="1"`).
- **Phase 2 — Fix Text & Icon Visibility (`inline-backdrops.js`, `background.js`, `color-math.js`, `inline-ui-icons.js`, `inline-svg.js`, `engine-dom.js`)**:
  - Pixel-verified CSS `background-image` & cross-origin `<img>` backdrops via `OffscreenCanvas` (`opaqueRatio >= 0.28 && meanLum >= 0.32`, bumped `probeKey` to `v3|`) before stamping `data-dl-on-light="1"` (eliminates Stripe Docs `1.1:1` invisible text) and protected nested dark badges with `data-dl-keep-color="1"`.
  - Enforced sRGB alpha-composited WCAG AA contrast for translucent text (`a >= 0.25`, fixes W3C `rgba(0,0,0,0.40)`) and capped high-luminance chromatic backgrounds (`lum <= 0.088`, fixes HN `#ff6600` muted text contrast).
  - Broadened `UI_CHROME_SELECTOR`, added small `.png`/`.webp` bg-icon probing, rescued dark chromatic SVG icons (`lum < 0.13`) and default-black `<text>` in icon SVGs, and re-triggered scanners on `open`/`hidden`/`aria-hidden`/`aria-expanded` transitions.
- **Phase 3 — Shadow DOM, CSSOM & Modern CSS Cascade (`page-hook.js`, `engine-shadow.js`, `engine-dom.js`, `engine-sheets.js`, `css-text-parser.js`, `sheet-text.js`, `sheet-engine.js`, `css-value.js`, `dark-detect.js`, `config.js`)**:
  - Hooked `Document.prototype.adoptedStyleSheets` & `ShadowRoot.prototype.adoptedStyleSheets`, fixed 1-arg `insertRule(rule)` index-0 bug, extracted `src/core/engine-shadow.js` with unified multi-sheet `VarGraph` + cross-origin `<link>` fetching + shadow post-paint scanning.
  - Fixed `light-dark(var(...), var(...))` dark-branch var rewriting (fixes MDN Shadow DOM `77 -> 100`), `color-mix()` nested `light-dark()` double-transform, `@import` cascade order + `layer()`/`supports()`, `@property` `initial-value`, prelude-less `@scope`, `dark-detect.js` white-wrapper check, raised remote CSS cap to 4 MB, and bumped `computeThemeHash` `c6` -> `c7`.
- **Phase 4 — Frame Checks in Visual Audit (`visual-audit.js`)**:
  - Added `double-frame`, `harsh-synthetic-rim`, and `phantom-white-border` detectors (`extra-frame` category) and unit tests (+24 new tests across Phases 1–4).
- **Initial DOM / Shadow SVG `<image>` Scan & `ai-2027.com` Tooltip Fix (`engine-dom.js`, `engine-shadow.js`, `inline-engine.js`, `site-rules.js`)**:
  - Added missing `text,marker,image` to `_scanInitialDom`, `_walkShadowElementsFast`, and `href` mutation handler on SVG `<image>` so SSR/pre-existing SVG `<image href="*.svg">` icons (e.g. `/openai.svg`, `/world.svg`, `/china.svg` on `ai-2027.com`) are inverted reliably; added targeted opaque surface fix for `ai-2027.com`'s bg-less Floating UI tooltip.
- **Gmail 2.12 MB Stylesheet Truncation & `.T-I-ax7` / `.T-ays` Fix (`css-value.js`, `sheet-decl.js`, `sheet-engine.js`, `sheet-text.js`, `css-text-parser.js`, `engine-sheets.js`, `config.js`)**:
  - Fixed `rewriteSvgDataUri` in `css-value.js`: `encodeURIComponent()` left `'`, `(`, `)` unescaped inside rewritten SVG `data:` URIs (triggering a `<bad-url-token>` + unterminated `'` string on Gmail's `.bmJ` rule at byte 2.33 MB that silently dropped the remaining 2.12 MB of Gmail's `<style>`, including `.T-ays` transparent spacer borders and `.T-I-ax7` transparent button resets). Now percent-encodes `[()'"]` cleanly (`%27`/`%28`/`%29`/`%22`) and quotes if `meta` has special chars.
  - Preserved Closure GSS `background: 0 0` / `initial` / `url()` shorthand resets in both CSS-text & CSSOM compilers, ignored stray `}` in `css-text-parser.js`, propagated `docSeen` past pending cross-origin `<link>` sheets, and bumped `computeThemeHash` `c7` -> `c9`.

## Current state
- **Build & Lint**: `dist/chromium/` & `dist/firefox/` rebuilt cleanly; `node scripts/lint.mjs` 0 errors, 0 warnings across 62 JS/MJS + 6 JSON files.
- **Tests**: **128/128 unit tests**, **15/15 Chromium MV3 E2E**, **9/9 Firefox 160 E2E**, and **10/10 Pillow visual checks** (`0.000/255` diff on photos & already-dark) passing.
- **Multi-site live visual audit (`tests/e2e/audit-report/REPORT.md`)**: **98.7/100 avg** across 19 live sites (**0 high, 0 medium** DOM issues — **100/100** DOM score on every active site including MDN `77 -> 100`, W3C CSS `86 -> 100`, Stripe Docs `86 -> 100`).

## Next
- Optional: test additional dynamic web apps (Gmail, Notion, Figma, Jira) interactively with the live extension in Brave/Firefox or run `node scripts/read-telemetry.mjs` after browsing to verify zero real-world anomalies.
