# HANDOFF — DarkLite

## Done
- **Codebase & Bundle Size Reduction (4-Wave Refactoring)**:
  - **Dead code & decoupling**: Removed unused `sheet-template.js` (134 lines), `hashStyleNode`, `_scanShadowRoots`, `processSync` fallback, `isInsideAuditUi`, and unused exports/fields; decoupled `color-parse.js` (moved `relativeLuminance`, `contrastRatio`, `formatCssColor`, `compositeOver`, `getNamedColors`) and `config.js`/`sheet-base-css.js` (`isCanvasApp`, `getSiteFixCss`) so `audit-overlay.js`, `popup.js`, and `background.js` drop unused transitive modules.
  - **CSS compiler & color pipeline**: Unified `css-text-parser.js` flat-rule dispatch, `scanFlatBodySlice`, and `stripImportant` (eliminating >900-line lint warning); shared `BORDER_SIDE_IDX`, `flushBorderSides`, `readSeenMask`, `applySeenMask`, `shouldSuppressReset`, `makeVarCap` in `sheet-decl.js`; compacted `color-math.js`, `color-parse.js`, `css-value.js`, `var-graph.js`, `dark-detect.js`, `site-rules.js`, `config.js` (`mkPreset`), and `constants.js`.
  - **Engine & inline mixins**: Shared `_removeAdoptedSheet`, `_applyNativeDarkRecheck`, `_setEntryDelta`, `_clearAppendSheet`, `_isActiveStyleLink`, `_readRawSessionEntry`, `_makeRemoteCompileOpts`, `_applyOpts`, `_resolveHttpUrl`, `_cachedImageProbe`, `_snapshotTempRestore`, `_buildOverlapRegion`, and `inline-ui-icons.js` helpers.
  - **Extension & build**: Unified WebExtension callback/Promise wrappers (`callWebExt`, `storageGetKeys`, `storageSetObj`, `pickLang`) in `storage.js`; compacted `popup.js`, `options.js`, `content.js`, `background.js`, `bg-telemetry.js`, `audit-overlay.js`; unified `build.mjs` + `minify-mangle.mjs` JS tokenizer, mangled `early-curtain.js` & `page-hook.js`, and added `compactHtml`.

## Current state
- **Source (`src/` + `scripts/`)**: `21,671L / 856,574B` (down from `22,892L / 901,625B`, **-1,221 lines / -45.1 KB**).
- **Dist (`dist/chromium/` & `dist/firefox/`)**: `content.js` `336.0 KB` (was `361.5 KB`), `audit-overlay.js` `45.5 KB` (was `68.0 KB`), `background.js` `34.0 KB` (was `38.9 KB`), `popup.js` `22.3 KB` (was `30.6 KB`), `options.js` `20.7 KB` (was `21.9 KB`), `early-curtain.js` `6.0 KB` (was `6.5 KB`), `page-hook.js` `3.0 KB` (was `4.0 KB`), `zip`/`xpi` `185.6 KB` (was `201.3 KB`).
- **Tests & Lint**: `node scripts/lint.mjs` **0 errors, 0 warnings**; **135/135 unit**, **15/15 Chromium CDP E2E**, **4/4 reload-cache**, **9/9 v1.30 MV3**, **9/9 Firefox 160 E2E**, **10/10 Pillow visual checks** passing.
- **Benchmarks**: `news-portal` `2.30 ms`, `tailwind-shadcn` `1.70 ms`, `spa-shadow-dom` `2.30 ms`, `stress-10k` `6.20 ms` (`19.30 ms` total), `rethemeMs` `21.90 ms`.
