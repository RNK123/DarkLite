# HANDOFF — DarkLite

## Done
- **Fixed Proton Mail (`mail.proton.me`) unthemed white emails inside sandboxed `about:blank` iframes**:
  - Root cause: Proton Mail inserts `<iframe sandbox="allow-same-origin allow-popups ..." src="about:blank">` empty, then populates it via `doc.open(); doc.write(html); doc.close();`. Under the HTML spec, `doc.open()` rewrites `iframe.contentWindow.location.href` from `about:blank` to the parent URL (`https://mail.proton.me/...`). `_tryAttachIframe()` skipped the empty iframe on insertion and then bailed out on `load` because `location.href` was no longer `about:blank` (while `sandbox` without `allow-scripts` prevented a separate content script in the iframe).
  - `src/core/engine-dom.js`: treat blank/missing/`about:blank`/`about:srcdoc`/`javascript:` `src` attributes as blank-like in `_tryAttachIframe()`, attach a one-shot `MutationObserver` (`_watchEmptyIframeDoc`) on initially empty `about:blank` documents so lazy DOM/portal writes also attach immediately, and forward `host` + `probeImage` to child engines.
  - `src/core/engine.js`: accept `opts.host` fallback for subframes and clean up `pendingIframeObservers` on teardown.
  - `tests/unit/gmail-and-antiflash.test.mjs`: added regression tests for `doc.open()` parent-URL rewrite, lazy DOM injection without `load`, and regular same-origin iframe exclusion.

## Current state
- **Dist**: rebuilt (`content.js` `327.9 KB`, `background.js` `31.9 KB`, `darklite-chromium.zip` `182.5 KB`, `darklite-firefox.xpi` `182.6 KB`).
- **Tests & Lint**: `node scripts/lint.mjs` **0 errors, 0 warnings**; **141/141 unit**, **15/15 Chromium CDP E2E**, **9/9 Firefox 160 E2E** passing; verified in real headless Firefox with sandboxed `about:blank` + `doc.open()/write()/close()`.

## Next
- Reload `dist/darklite-firefox.xpi` (or `dist/firefox`) in Firefox and verify TeamViewer and other Proton Mail emails.
