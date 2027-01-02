// Zero-FOUC early curtain, host dark hints, native-dark probing, and `_withoutOwnSheets`
// attached to DarkLiteEngine.prototype.

import { mergeConfig } from './config.js';
import { isPageNativelyDark, hasEarlyDarkHint } from './dark-detect.js';
import { resolveSiteState } from './site-rules.js';
import {
  CURTAIN_ID,
  SKIP_PROBE_WAIT_RE,
  OWNED_SHEETS,
  CURTAIN_SHEETS,
  SUPPORTS_ADOPTED,
  buildVeilCss,
  isLoopbackHost,
  registerOwnedSheet,
  sameSheet,
  readAdoptedCopy,
} from './engine-sheet-utils.js';

const SESSION_DARK_KEY = '__dl_nd_v2__';
const HOST_HINT_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const CURTAIN_TIMEOUT_MS = 2200;

export const curtainMethods = {
  _prefersDark() {
    return !!(this.win.matchMedia && this.win.matchMedia('(prefers-color-scheme: dark)').matches);
  },

  _readHostHint() {
    if (this.isSubframe || !this.host || isLoopbackHost(this.host)) return null;
    const key = (this._prefersDark() ? '1:' : '0:') + this.host;
    if (this.getHostDarkHint) {
      try {
        const v = this.getHostDarkHint(key);
        if (v === 'e' || v === 'd' || v === 'l') return v;
      } catch {}
    }
    const readFrom = (storage) => {
      try {
        const raw = storage && storage.getItem(SESSION_DARK_KEY);
        if (!raw) return null;
        const parts = raw.split('|');
        if (parts[0] !== key) return null;
        if (parts.length >= 3) {
          const ts = Number(parts[2]);
          if (!Number.isFinite(ts) || ts <= 0 || Date.now() - ts > HOST_HINT_TTL_MS) return null;
        }
        return parts[1] === 'e' || parts[1] === 'd' || parts[1] === 'l' ? parts[1] : null;
      } catch {
        return null;
      }
    };
    return readFrom(this.win.sessionStorage);
  },

  _writeHostHint(val) {
    if (this.isSubframe || !this.host || isLoopbackHost(this.host) || (val !== 'e' && val !== 'd' && val !== 'l')) return;
    const key = (this._prefersDark() ? '1:' : '0:') + this.host;
    const payload = key + '|' + val + '|' + Date.now();
    try {
      if (this.win.sessionStorage) this.win.sessionStorage.setItem(SESSION_DARK_KEY, payload);
    } catch {}
    if (this.setHostDarkHint) {
      try { this.setHostDarkHint(key, val); } catch {}
    }
  },

  _hasPendingHeadStylesheets() {
    const scope = this.doc;
    if (!scope || typeof scope.querySelectorAll !== 'function') return false;
    const links = scope.querySelectorAll('link[rel~="stylesheet" i]');
    for (let i = 0; i < links.length; i++) {
      const link = links[i];
      if (!this._isActiveStyleLink(link)) continue;
      const href = link.href || link.getAttribute('href') || '';
      // Never block first-paint darkening waiting on webfont / icon-font stylesheets (they have no theme canvas!)
      if (href && SKIP_PROBE_WAIT_RE.test(href)) continue;
      if (!link.sheet) {
        const perf = this.win && this.win.performance;
        if (href && perf && typeof perf.getEntriesByName === 'function') {
          const entries = perf.getEntriesByName(href, 'resource');
          if (entries && entries.length > 0 && entries[entries.length - 1].responseStatus >= 400) {
            this.failedLinks.add(link);
            continue;
          }
        }
        this._watchStylesheetLink(link);
        return true;
      }
    }
    return false;
  },

  _tryResolveProbe(force) {
    if (this.status !== 'probing') return;
    // Batch pure-DOM pre-reads before detaching DarkLite's own sheets to shorten the detached window.
    // Computed styles (root/body) stay strictly INSIDE `_withoutOwnSheets()`.
    const preBody = this.doc.body;
    const preRoot = this.doc.documentElement;
    const prePendingHead = !force && this._hasPendingHeadStylesheets();
    const preHasAnyStyles = (this.doc.styleSheets && this.doc.styleSheets.length > 0) ||
      !!(preBody && (preBody.getAttribute('style') || preBody.hasAttribute('bgcolor'))) ||
      !!(preRoot && preRoot.getAttribute('style'));
    const preHasInlineBgHint = !!(
      (preBody && (preBody.getAttribute('style') || preBody.hasAttribute('bgcolor'))) ||
      (preRoot && preRoot.getAttribute('style'))
    );
    // Fuse early dark hint + explicit bg check + full native-dark probe into ONE single `_withoutOwnSheets()` call!
    const verdict = this._withoutOwnSheets(() => {
      const early = hasEarlyDarkHint(this.doc, this.win);
      if (early.isDark) {
        if (prePendingHead && (this.curtainSheet || this.curtainEl) && early.reason === 'early-dark-attr') {
          return { kind: 'wait' };
        }
        return { kind: 'dark', reason: early.reason, early: !preBody && !prePendingHead };
      }

      let preRootCs = null;
      let preBodyCs = null;
      if (!force) {
        if (!preBody) return { kind: 'wait' };
        if (prePendingHead) return { kind: 'wait' };
        if (!preHasAnyStyles) return { kind: 'wait' };
        if (preBody.childElementCount === 0) {
          if (!preHasInlineBgHint && this.doc.readyState === 'loading') return { kind: 'wait' };
          let hasExplicitBg = false;
          try {
            preBodyCs = this.win.getComputedStyle(this.doc.body);
            preRootCs = this.win.getComputedStyle(this.doc.documentElement);
            const bbg = preBodyCs.backgroundColor;
            const rbg = preRootCs.backgroundColor;
            hasExplicitBg = (!!bbg && bbg !== 'rgba(0, 0, 0, 0)' && bbg !== 'transparent') ||
              (!!rbg && rbg !== 'rgba(0, 0, 0, 0)' && rbg !== 'transparent');
          } catch {}
          if (!hasExplicitBg) return { kind: 'wait' };
        }
      }

      if (this.doc.body) {
        const darkCheck = this.inlineEngine
          ? this.inlineEngine.withOriginalRoot(this.doc, () => isPageNativelyDark(this.doc, this.win, preRootCs, preBodyCs))
          : isPageNativelyDark(this.doc, this.win, preRootCs, preBodyCs);
        if (darkCheck.isDark) return { kind: 'dark', reason: darkCheck.reason };
        if (!force && darkCheck.uncertain && this.doc.readyState === 'loading') return { kind: 'wait' };
        return { kind: 'light', checked: !darkCheck.uncertain };
      }
      return { kind: 'light', checked: false };
    });

    if (verdict.kind === 'wait') return;

    clearTimeout(this.probeTimer);
    this.probeTimer = 0;

    if (verdict.kind === 'dark') {
      this._writeHostHint(verdict.early ? 'e' : 'd');
      this.nativeDarkChecked = true;
      this.disable('paused-native-dark', verdict.reason, true);
      return;
    }

    if (verdict.checked) {
      this.nativeDarkChecked = true;
      this._writeHostHint('l');
    }

    // Confirmed light page -> activate synchronously BEFORE removing the curtain!
    this.applyConfig(this.config, /* skipProbeGate */ true);
  },

  _applyNativeDarkRecheck(reEnableOnLight = true) {
    const darkCheck = this._probeNativeDark();
    if (darkCheck.isDark && this.active) {
      this._writeHostHint('d');
      this.disable('paused-native-dark', darkCheck.reason, true);
      return true;
    }
    if (!darkCheck.isDark && reEnableOnLight && this.status === 'paused-native-dark' && this.doc.readyState !== 'loading') {
      this._writeHostHint('l');
      this.applyConfig(this.config, true);
      return true;
    }
    return false;
  },

  _queueThemeRecheck(withTrailing = true) {
    if (!this.config.autoDetectDark || this.reason === 'site-forced') return;
    this._recheckSeq = (this._recheckSeq || 0) + 1;
    if (!this.recheckMicrotaskQueued) {
      this.recheckMicrotaskQueued = true;
      queueMicrotask(() => {
        this.recheckMicrotaskQueued = false;
        if (!this.config.autoDetectDark || this.reason === 'site-forced') return;
        const seq = this._recheckSeq;
        if (this.status === 'probing') {
          this._tryResolveProbe(false);
          return;
        }
        if (!this.doc.body) {
          const early = this._probeEarlyDarkHint();
          if (early.isDark && this.active) {
            this._writeHostHint('d');
            this.disable('paused-native-dark', early.reason, true);
          }
          return;
        }
        const changed = this._applyNativeDarkRecheck(true);
        // Cancel redundant trailing `_withoutOwnSheets()` when state already settled or
        // the document is already complete with no pending stylesheets!
        if (this.pendingDarkRecheck && this._recheckSeq === seq &&
            (changed || (this.doc.readyState === 'complete' && !this._hasPendingHeadStylesheets()))) {
          clearTimeout(this.pendingDarkRecheck);
          this.pendingDarkRecheck = 0;
        }
      });
    }
    if (withTrailing) {
      clearTimeout(this.pendingDarkRecheck);
      this.pendingDarkRecheck = setTimeout(() => {
        this.pendingDarkRecheck = 0;
        if (!this.doc.body || !this.config.autoDetectDark || this.reason === 'site-forced') return;
        this._applyNativeDarkRecheck(true);
      }, 80);
    }
  },

  _claimBootCurtain() {
    if (this.win.__dlBootTimer) {
      clearTimeout(this.win.__dlBootTimer);
      this.win.__dlBootTimer = 0;
    }
    const boot = this.win.__dlBootCurtain;
    if (!boot) return null;
    this.win.__dlBootCurtain = null;
    registerOwnedSheet(boot, true);
    if (boot.nodeType === 1 && !boot.id) {
      try { boot.id = CURTAIN_ID; } catch {}
    }
    return boot;
  },

  _removeAdoptedSheet(targetSheet) {
    // Pure sandbox loop — NEVER call `.includes()` / `.filter()` on Xray-wrapped `doc.adoptedStyleSheets`!
    const cur = readAdoptedCopy(this.doc);
    const next = [];
    let found = false;
    for (let i = 0; i < cur.length; i++) {
      if (sameSheet(cur[i], targetSheet)) found = true;
      else next.push(cur[i]);
    }
    if (found) this._setAdopted(this.doc, next);
  },

  _dropBootCurtain(boot) {
    if (!boot) return;
    if (typeof boot.replaceSync === 'function') this._removeAdoptedSheet(boot);
    else if (boot.parentNode) {
      try { boot.parentNode.removeChild(boot); } catch {}
    }
    if (this.curtainEl === boot) this.curtainEl = null;
    const el = this.doc.getElementById(CURTAIN_ID);
    if (el) el.remove();
  },

  _armCurtainTimer() {
    this.curtainRemoved = false;
    clearTimeout(this.curtainTimer);
    this.curtainTimer = setTimeout(() => {
      if (!this.curtainRemoved && this.metrics) this.metrics.curtainTimedOut = true;
      // Never drop the curtain while still probing without activating DarkLite first (prevents white flash on slow sites!)
      if (this.status === 'probing') {
        this._tryResolveProbe(true);
      }
      this.removeEarlyCurtain();
    }, CURTAIN_TIMEOUT_MS);
  },

  /**
   * Synchronous zero-FOUC curtain inserted at `document_start` BEFORE first paint.
   * Uses Constructable Stylesheets (zero CSP violations, zero DOM `<style>` nodes!) with
   * 100% Firefox Xray-safe Array loops (never calling `.concat`/`.filter`/`.includes` on Xray arrays!).
   * - Known dark host (`'d'`) or early dark hint (`<html dark>`, GitHub/Twitch/Discord, `color-scheme: dark`):
   *   NO curtain at all (`maxTotal === 0`, 0.00 ms interference!).
   * - Known light host OR unknown first-visit host during `loading`: full dark anti-flash veil
   *   (`__dlCurtain = true`, `transition: none !important`) so neither streaming `<style>` nor `<link>`
   *   can ever paint white before DarkLite resolves or compiles. On natively dark sites it is dropped
   *   immediately upon detection with `maxOwned === 0` (`dark -> site's native dark`, zero white flash!).
   */
  applyEarlyCurtain(rawConfig) {
    const boot = this._claimBootCurtain();
    const cfg = mergeConfig(rawConfig);
    const prefersDark = this._prefersDark();
    const resolved = resolveSiteState(cfg, this.host, { prefersDark });
    if (!resolved.active) {
      this._dropBootCurtain(boot);
      return;
    }

    const bootState = this.win.__dlBootState || null;
    const sameBootColors = !!(boot && bootState && bootState.bg === resolved.theme.bgColor && bootState.fg === resolved.theme.textColor);
    const autoDetect = resolved.theme.autoDetectDark && resolved.reason !== 'site-forced';
    if (autoDetect) {
      if (this._readHostHint() === 'e') {
        this._dropBootCurtain(boot);
        return;
      }
      if (boot) {
        if (SUPPORTS_ADOPTED && typeof boot.replaceSync === 'function') this.curtainSheet = boot;
        else if (boot.nodeType === 1) this.curtainEl = boot;
        this.curtainRemoved = false;
      }
      // If early-curtain.js JUST verified there is no early dark hint on this exact navigation, skip redundant forced recalc!
      if (!sameBootColors && this._probeEarlyDarkHint().isDark) {
        this.curtainSheet = null;
        this.curtainEl = null;
        this.curtainRemoved = true;
        this._dropBootCurtain(boot);
        return;
      }
    }

    if (sameBootColors && this.useAdopted && typeof boot.replaceSync === 'function') {
      this.curtainSheet = boot;
      this._armCurtainTimer();
      return;
    }

    const css = buildVeilCss(resolved.theme.bgColor, resolved.theme.textColor);

    if (this.useAdopted) {
      if (boot && typeof boot.replaceSync === 'function') {
        this.curtainSheet = boot;
        try { boot.replaceSync(css); } catch {}
        this._armCurtainTimer();
        return;
      }
      if (this.curtainSheet) return;
      try {
        const s = this._makeSheet(css, 'curtain');
        if (typeof s.replaceSync === 'function') {
          const next = readAdoptedCopy(this.doc);
          next.push(s);
          if (this._setAdopted(this.doc, next)) {
            this.curtainSheet = s;
            this._armCurtainTimer();
            return;
          }
          this.useAdopted = false;
        }
      } catch {
        this.useAdopted = false;
      }
    }

    if (boot && boot.nodeType === 1) {
      this.curtainEl = boot;
      boot.textContent = css;
      this._armCurtainTimer();
      return;
    }

    const existingCurtain = this.doc.getElementById(CURTAIN_ID);
    if (existingCurtain) {
      this.curtainEl = existingCurtain;
      registerOwnedSheet(existingCurtain, true);
      this._armCurtainTimer();
      return;
    }
    if (this.addStyle) {
      try {
        const gmStyle = this.addStyle(css);
        if (gmStyle && gmStyle.nodeType === 1) {
          gmStyle.id = CURTAIN_ID;
          this.curtainEl = gmStyle;
          OWNED_SHEETS.add(gmStyle);
          this._armCurtainTimer();
          return;
        }
      } catch {}
    }
    const root = this.doc.documentElement;
    if (!root) return;
    const style = this.doc.createElement('style');
    style.id = CURTAIN_ID;
    style.textContent = css;
    (this.doc.head || root).appendChild(style);
    this.curtainEl = style;
    this._armCurtainTimer();
  },

  removeEarlyCurtain() {
    clearTimeout(this.curtainTimer);
    this.curtainTimer = 0;
    const strayBoot = this._claimBootCurtain();
    if (strayBoot && strayBoot !== this.curtainSheet && strayBoot !== this.curtainEl) {
      this._dropBootCurtain(strayBoot);
    }
    if (this.curtainRemoved && !this.curtainSheet && !this.curtainEl) return;
    if (this.curtainSheet && typeof this.curtainSheet.replaceSync === 'function') {
      const target = this.curtainSheet;
      this.curtainSheet = null;
      this._removeAdoptedSheet(target);
    }
    if (this.curtainEl) {
      const cel = this.curtainEl;
      this.curtainEl = null;
      try { if (cel.parentNode) cel.parentNode.removeChild(cel); } catch {}
    }
    const el = this.doc.getElementById(CURTAIN_ID);
    if (el) el.remove();
    this.curtainRemoved = true;
    if (this.active && this.mode === 'dynamic' && !this.remoteVeilSheet) {
      this._pageRevealed = true;
    }
    // Scan inverted monochrome pills synchronously right after dropping the curtain (same turn, BEFORE paint!)
    // so active `bg-black text-white` pills never flash black on first post-curtain paint.
    if (this.active && this.mode === 'dynamic' && this.doc.body && !this._hasActiveVeil()) {
      if (this.inlineEngine && typeof this.inlineEngine.scanInvertedControls === 'function') {
        this.inlineEngine.scanInvertedControls([this.doc.body]);
      }
    }
    if (this.active && this.mode === 'dynamic' && this.pendingUiIconScan && !this._hasActiveVeil()) {
      this._scheduleUiIconScan(this.doc.body);
    }
  },

  _clearNoTransCleanup() {
    if (this._noTransRaf) {
      if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(this._noTransRaf);
      else clearTimeout(this._noTransRaf);
      this._noTransRaf = 0;
    }
    if (this._noTransTimer) {
      clearTimeout(this._noTransTimer);
      this._noTransTimer = 0;
    }
  },

  _scheduleNoTransCleanup() {
    this._clearNoTransCleanup();
    const remove = () => {
      this._noTransRaf = 0;
      this._noTransTimer = 0;
      if (!this.noTransSheet || this._inWithoutOwn) return;
      if (this.useAdopted) this._removeAdoptedSheet(this.noTransSheet);
    };
    if (typeof requestAnimationFrame === 'function') {
      this._noTransRaf = requestAnimationFrame(() => {
        this._noTransRaf = 0;
        this._noTransTimer = setTimeout(remove, 0);
      });
    } else {
      this._noTransTimer = setTimeout(remove, 16);
    }
  },

  _withoutOwnSheets(fn) {
    this._clearNoTransCleanup();
    const curtainEls = [];
    const byId = this.doc.getElementById(CURTAIN_ID);
    if (byId) curtainEls.push(byId);
    if (this.curtainEl && this.curtainEl !== byId) curtainEls.push(this.curtainEl);
    for (let i = 0; i < curtainEls.length; i++) {
      curtainEls[i].disabled = true;
      if (curtainEls[i].sheet) curtainEls[i].sheet.disabled = true;
    }
    const hadCurtainSheet = !!(this.curtainSheet && SUPPORTS_ADOPTED);
    const savedCurtainSheet = hadCurtainSheet ? this.curtainSheet : null;

    const prevAdopted = this._getOwnedDocSheets();
    const hadOwned = prevAdopted.length > 0 || !!savedCurtainSheet;

    // Curtain/veil sheets ALREADY declare `transition: none !important` on all elements,
    // so detaching & restoring ONLY curtain/veil sheets needs ZERO `noTransSheet` and ZERO forced style flush!
    let hasNonCurtain = false;
    for (let i = 0; i < prevAdopted.length; i++) {
      const s = prevAdopted[i];
      if (!CURTAIN_SHEETS.has(s) && !(s && s.__dlCurtain)) {
        hasNonCurtain = true;
        break;
      }
    }

    let noTrans = null;
    let fallbackNoTransEl = null;
    if (hadOwned) {
      if (this.useAdopted && hasNonCurtain) {
        if (!this.noTransSheet) {
          this.noTransSheet = this._makeSheet(
            '*,*::before,*::after{transition:none!important;transition-duration:0s!important;transition-delay:0s!important;}',
            'notrans'
          );
        }
        noTrans = this.noTransSheet;
        this._attachDocumentSheets([noTrans]);
      } else {
        if (!this.useAdopted && hasNonCurtain && this.doc && typeof this.doc.createElement === 'function') {
          try {
            const host = this.doc.head || this.doc.documentElement;
            if (host) {
              fallbackNoTransEl = this.doc.createElement('style');
              fallbackNoTransEl.setAttribute('data-darklite', 'notrans');
              registerOwnedSheet(fallbackNoTransEl, false);
              fallbackNoTransEl.textContent = '*,*::before,*::after{transition:none!important;transition-duration:0s!important;transition-delay:0s!important;}';
              host.appendChild(fallbackNoTransEl);
            }
          } catch { fallbackNoTransEl = null; }
        }
        this._detachDocumentSheets(prevAdopted);
      }
    }

    this._inWithoutOwn = true;
    try {
      return fn();
    } finally {
      this._inWithoutOwn = false;
      if (hadOwned) {
        const hasSheet = (list, target) => {
          for (let i = 0; i < list.length; i++) {
            if (sameSheet(list[i], target)) return true;
          }
          return false;
        };
        let restore = savedCurtainSheet && !hasSheet(prevAdopted, savedCurtainSheet)
          ? [...prevAdopted, savedCurtainSheet]
          : prevAdopted;
        if (this.overlaySheet && !hasSheet(restore, this.overlaySheet)) {
          restore = restore.length === 0
            ? [this.overlaySheet]
            : [restore[0], this.overlaySheet, ...restore.slice(1)];
        }
        if (noTrans && this.useAdopted) {
          // Restore DarkLite sheets WITH `noTrans` in a single adoptedStyleSheets write,
          // deferring `noTrans` removal until after the browser's next frame commit so we avoid
          // forcing TWO back-to-back full-document style recalculations synchronously!
          this._attachDocumentSheets([...restore, noTrans]);
          this._scheduleNoTransCleanup();
        } else {
          this._attachDocumentSheets(restore);
        }
      }
      if (fallbackNoTransEl) {
        const rmEl = fallbackNoTransEl;
        const cleanup = () => { try { if (rmEl.parentNode) rmEl.parentNode.removeChild(rmEl); } catch {} };
        if (typeof requestAnimationFrame === 'function') requestAnimationFrame(() => setTimeout(cleanup, 0));
        else setTimeout(cleanup, 16);
      }
      for (let i = 0; i < curtainEls.length; i++) {
        curtainEls[i].disabled = false;
        if (curtainEls[i].sheet) curtainEls[i].sheet.disabled = false;
      }
    }
  },

  _probeEarlyDarkHint() {
    const root = this.doc && this.doc.documentElement;
    const sheetsLen = this.doc && this.doc.styleSheets ? this.doc.styleSheets.length : 0;
    // When zero stylesheets exist yet, `hasEarlyDarkHint()` reads ONLY DOM attributes/meta/inline style
    // (never `getComputedStyle`), so detaching/re-attaching curtainSheet is completely unnecessary!
    if (sheetsLen === 0) {
      return hasEarlyDarkHint(this.doc, this.win);
    }
    const now = typeof performance !== 'undefined' ? performance.now() : 0;
    const hasBody = !!(this.doc && this.doc.body);
    const rCls = root && typeof root.className === 'string' ? root.className : '';
    const rSt = root ? (root.getAttribute('style') || '') : '';
    const last = this._lastEarlyHintOk;
    if (
      last &&
      this.doc && this.doc.readyState === 'loading' &&
      now - last.ts < 50 &&
      last.sheetsLen === sheetsLen &&
      last.hasBody === hasBody &&
      last.rCls === rCls &&
      last.rSt === rSt
    ) {
      return { isDark: false, reason: '' };
    }
    const res = this._withoutOwnSheets(() => hasEarlyDarkHint(this.doc, this.win));
    if (res && !res.isDark && this.doc && this.doc.readyState === 'loading') {
      this._lastEarlyHintOk = { ts: now, sheetsLen, hasBody, rCls, rSt };
    } else {
      this._lastEarlyHintOk = null;
    }
    return res;
  },

  _hasUntrackedSourceSheets() {
    if (typeof this._collectSourceSheets !== 'function') {
      return !!(this.doc.styleSheets && this.doc.styleSheets.length > this.sheetEntries.size);
    }
    const sources = this._collectSourceSheets();
    const seenKeys = new Set();
    for (const entry of this.sheetEntries.values()) {
      if (entry && entry.linkKey) seenKeys.add(entry.linkKey);
    }
    for (let i = 0; i < sources.length; i++) {
      const s = sources[i];
      if (this.sheetEntries.has(s)) continue;
      const lk = s.href && typeof this._getSheetLinkKey === 'function' ? this._getSheetLinkKey(s) : '';
      if (lk && seenKeys.has(lk)) continue;
      return true;
    }
    return false;
  },

  _probeNativeDark() {
    return this._withoutOwnSheets(() => (
      this.inlineEngine
        ? this.inlineEngine.withOriginalRoot(this.doc, () => isPageNativelyDark(this.doc, this.win))
        : isPageNativelyDark(this.doc, this.win)
    ));
  },
};
