// Regressions for reported 2ememain.be SVG wordmark/sprite bugs and multi-flicker root causes.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { DEFAULT_CONFIG } from '../../src/core/constants.js';
import { ThemeTransformer } from '../../src/core/color-math.js';
import { InlineEngine } from '../../src/core/inline-engine.js';
import { isDarkMonochromeRasterData } from '../../src/core/raster-logo.js';
import { DarkLiteEngine } from '../../src/core/engine.js';
import { remoteMethods } from '../../src/core/engine-remote.js';
import { curtainMethods } from '../../src/core/engine-curtain.js';

const tr = new ThemeTransformer(DEFAULT_CONFIG);

function fillPixels(paintFn) {
  const data = new Uint8ClampedArray(16 * 16 * 4);
  for (let y = 0; y < 16; y++) {
    for (let x = 0; x < 16; x++) {
      const i = (y * 16 + x) * 4;
      const px = paintFn(x, y);
      data[i] = px[0];
      data[i + 1] = px[1];
      data[i + 2] = px[2];
      data[i + 3] = px[3];
    }
  }
  return data;
}

function makeEl(tag, opts = {}) {
  const attrs = new Map(Object.entries(opts.attrs || {}));
  const el = {
    nodeType: 1,
    tagName: tag.toUpperCase(),
    isConnected: true,
    parentElement: opts.parentElement || null,
    children: opts.children || [],
    get childElementCount() { return this.children.length; },
    className: opts.className || '',
    textContent: opts.textContent || '',
    complete: opts.complete !== false,
    naturalWidth: opts.naturalWidth || 0,
    naturalHeight: opts.naturalHeight || 0,
    width: opts.width || 0,
    height: opts.height || 0,
    currentSrc: opts.src || '',
    getAttribute: (k) => (k === 'src' && opts.src ? opts.src : (attrs.has(k) ? attrs.get(k) : null)),
    setAttribute: (k, v) => { attrs.set(k, String(v)); },
    hasAttribute: (k) => attrs.has(k),
    removeAttribute: (k) => { attrs.delete(k); },
    getBoundingClientRect: () => opts.rect || { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 },
    closest(sel) {
      for (let cur = this; cur; cur = cur.parentElement) {
        if (sel.includes('header') && (cur.tagName === 'HEADER' || cur.tagName === 'A')) return cur;
      }
      return null;
    },
    querySelectorAll: (sel) => (opts.querySelectorAll ? opts.querySelectorAll(sel) : []),
  };
  for (const c of el.children) c.parentElement = el;
  return el;
}

describe('Reported SVG wordmark & icon sprite fixes (2ememain.be class)', () => {
  it('classifies horizontal dark-navy (#00285A) + yellow (#FFBB00) wordmarks as dark ink while rejecting square swatches', () => {
    const wordmark = fillPixels((x, y) => {
      if (y < 5 || y > 10) return [0, 0, 0, 0];
      if (x >= 1 && x <= 3) return [255, 187, 0, 255]; // #FFBB00 coin
      if (x >= 5 && x <= 14) return [0, 40, 90, 255];  // #00285A letters
      return [0, 0, 0, 0];
    });
    assert.equal(isDarkMonochromeRasterData(wordmark, false, true, true), true);

    const squareSwatch = fillPixels((x, y) => (x >= 3 && x <= 12 && y >= 3 && y <= 12 ? [0, 40, 90, 255] : [0, 0, 0, 0]));
    assert.equal(isDarkMonochromeRasterData(squareSwatch, false, false, false), false);
  });

  it('accepts wordmark SVGs with dark navy, stop-opacity="0" gradient, and clipPath white rect, plus large icon sprites', () => {
    const ie = new InlineEngine(tr, null, { smartIcons: true });
    ie._ensureLogoMixin();

    const logoSvg = `<svg width="456" height="96" viewBox="0 0 152 32" xmlns="http://www.w3.org/2000/svg">
      <path fill="#00285A" d="M1 1"/><path fill="#00285A" d="M2 2"/><path fill="#00285A" d="M3 3"/>
      <path fill="#00285A" d="M4 4"/><path fill="#FFBB00" d="M5 5"/>
      <defs>
        <linearGradient id="g"><stop offset="0.1" stop-color="#FFBB00" stop-opacity="0"/><stop offset="0.8" stop-color="#FFBB00"/></linearGradient>
        <clipPath id="c"><rect width="152" height="32" fill="white"/></clipPath>
      </defs>
    </svg>`;
    assert.equal(ie._isDarkMonochromeSvgText(logoSvg, ''), true);

    const spritePaths = Array(30).fill('<path fill="currentColor" d="M0 0h24v24H0z"/>').join('');
    const bigSprite = `<svg width="6192" height="24">${spritePaths}<path fill="#fff" d="M1 1"/>${' '.repeat(18000)}</svg>`;
    assert.equal(ie._isDarkMonochromeSvgText(bigSprite, ''), true);

    const singleWhiteIcon = '<svg viewBox="0 0 24 24"><path fill="#000" d="M0 0h24v24"/><path fill="#fff" d="M6 6h12v12"/></svg>';
    assert.equal(ie._isDarkMonochromeSvgText(singleWhiteIcon, ''), false);
  });

  it('fetches >256KB SVG sprites, caches verdicts synchronously, and retries when surface turns dark', async () => {
    let fetchCalls = 0;
    const bigSprite = `<svg width="6192" height="24">${'<path fill="currentColor" d="M0 0h10v10z"/>'.repeat(8000)}</svg>`;
    assert.ok(bigSprite.length > 300000, 'test fixture must exceed old 256KB cap');

    const ie = new InlineEngine(tr, null, {
      smartIcons: true,
      fetchCss: async () => { fetchCalls++; return { css: bigSprite }; },
    });
    ie._ensureLogoMixin();
    ie._ensurePostPaintMixins();

    let darkSurface = false;
    ie._isOnDarkSurface = () => darkSurface;
    ie._resolveHttpUrl = (u) => u;

    const icon1 = makeEl('i', { className: 'hz-Icon hz-SvgIcon hz-SvgIconListings' });
    ie.probedBgSvgs.set(icon1, 'https://cdn.example/Icons.svg');
    ie._inspectExternalSvgAndInvert(icon1, 'https://cdn.example/Icons.svg', '');
    await new Promise((r) => setTimeout(r, 10));

    assert.equal(fetchCalls, 1);
    assert.equal(icon1.getAttribute('data-dl-inv'), null, 'must not invert while surface is light');
    assert.equal(ie.probedBgSvgs.has(icon1), false, 'must clear probedBgSvgs to allow retry once surface darkens');

    darkSurface = true;
    const icon2 = makeEl('i', { className: 'hz-Icon hz-SvgIcon hz-SvgIconProfile' });
    ie._inspectExternalSvgAndInvert(icon1, 'https://cdn.example/Icons.svg', '');
    ie._inspectExternalSvgAndInvert(icon2, 'https://cdn.example/Icons.svg', '');
    assert.equal(fetchCalls, 1, 'cached verdict must resolve synchronously without re-fetching');
    assert.equal(icon1.getAttribute('data-dl-inv'), '1');
    assert.equal(icon2.getAttribute('data-dl-inv'), '1');
  });

  it('does not permanently blacklist unlaid-out or veiled oversized SVG logos, and retries CORS-tainted logos on light->dark', () => {
    let veil = true;
    const ie = new InlineEngine(tr, null, { smartIcons: true, isVeilActive: () => veil });
    ie._ensureLogoMixin();
    ie._ensurePostPaintMixins();

    const header = makeEl('header');
    const link = makeEl('a', { parentElement: header });
    const hiddenLogo = makeEl('img', {
      parentElement: link,
      src: 'https://cdn.example/brand-logo.svg',
      naturalWidth: 456,
      naturalHeight: 96,
      width: 0,
      height: 0,
      rect: { width: 0, height: 0 },
    });
    ie._probeLogoNow(hiddenLogo);
    assert.equal(ie.probedImgs.has(hiddenLogo), false, 'unlaid-out SVG logo must not be permanently blacklisted');

    const veiledLogo = makeEl('img', {
      parentElement: link,
      src: 'https://cdn.example/brand-logo.svg',
      naturalWidth: 456,
      naturalHeight: 96,
      width: 456,
      height: 96,
      rect: { width: 456, height: 96 },
    });
    ie._probeLogoNow(veiledLogo);
    assert.equal(ie.probedImgs.has(veiledLogo), false, 'veiled oversized SVG logo must wait for post-veil CSS sizing');

    veil = false;
    const taintedLogo = makeEl('img', {
      parentElement: link,
      src: 'https://cdn.example/brand-logo.svg',
      naturalWidth: 456,
      naturalHeight: 96,
      width: 105,
      height: 22,
      rect: { width: 105, height: 22 },
    });
    ie._markCorsTaintedLogoUrl('https://cdn.example/brand-logo.svg');
    ie._isOnDarkSurface = () => false;
    ie._probeLogoNow(taintedLogo);
    assert.equal(ie.probedImgs.has(taintedLogo), false, 'CORS-tainted SVG on not-yet-dark header must remain retryable');
  });

  it('scans standalone background-image SVG icons outside UI_CHROME_SELECTOR', async () => {
    const prevWin = globalThis.window;
    const svgText = '<svg viewBox="0 0 24 24"><path fill="currentColor" d="M0 0h24v24H0z"/></svg>';
    const ie = new InlineEngine(tr, null, {
      smartIcons: true,
      fetchCss: async () => ({ css: svgText }),
    });
    ie._ensureLogoMixin();
    ie._ensurePostPaintMixins();
    ie._resolveHttpUrl = (u) => u;
    ie.hasCssBgUrl = true;

    const section = makeEl('section');
    const icon = makeEl('i', {
      parentElement: section,
      className: 'hz-Icon hz-SvgIcon hz-SvgIconListings',
      rect: { width: 24, height: 24 },
    });
    section.children = [icon];
    section.querySelectorAll = () => [icon];

    const styles = new Map([
      [section, { backgroundColor: 'rgb(29, 30, 30)', maskImage: 'none', backgroundImage: 'none' }],
      [icon, { backgroundColor: 'rgba(0, 0, 0, 0)', maskImage: 'none', backgroundImage: 'url("https://cdn.example/Icons.svg")' }],
    ]);
    globalThis.window = { getComputedStyle: (el) => styles.get(el) || { backgroundColor: 'rgba(0,0,0,0)', backgroundImage: 'none', maskImage: 'none' } };

    try {
      ie._scanMaskIcons(section, new Set(), new Map(), []);
      await new Promise((r) => setTimeout(r, 10));
      assert.equal(icon.getAttribute('data-dl-inv'), '1');
    } finally {
      if (prevWin === undefined) delete globalThis.window;
      else globalThis.window = prevWin;
    }
  });
});

describe('Multi-flicker root-cause fixes', () => {
  it('never re-engages remoteVeilSheet after initial page reveal for lazy cross-origin links or @imports', async () => {
    let commits = 0;
    const eng = {
      ...remoteMethods,
      ...curtainMethods,
      active: true,
      mode: 'dynamic',
      themeHash: 'h1',
      transformer: tr,
      curtainSheet: null,
      curtainEl: null,
      curtainRemoved: false,
      _pageRevealed: false,
      remoteVeilSheet: null,
      remoteVeilTimer: 0,
      pendingRemoteCount: 0,
      prefetchedVeilUrls: new Set(),
      remoteRawCache: new Map(),
      remoteInFlight: new Map(),
      failedRemoteUrls: new Set(),
      failedLinks: new WeakSet(),
      orderedEntries: [],
      _teardownGen: 1,
      doc: { readyState: 'complete', body: {}, getElementById: () => null },
      win: { location: { href: 'https://site.example/', origin: 'https://site.example' } },
      _makeSheet: (css, tag) => ({ css, tag }),
      _readSessionRemoteDelta: () => null,
      _fetchRemoteRaw: () => Promise.resolve(''),
      _commitAdoptedOrder: () => { commits++; },
      _refreshCachedRemoteVars: () => {},
      _scheduleUiIconScan: () => {},
      _claimBootCurtain: () => null,
    };

    assert.equal(eng._canEngageRemoteVeil(), true);
    eng.removeEarlyCurtain();
    assert.equal(eng._pageRevealed, true);
    assert.equal(eng._canEngageRemoteVeil(), false);

    // Late lazy cross-origin <link> after reveal must NOT engage remoteVeilSheet
    const engaged = eng._prefetchRemoteUrl('https://cdn.other.example/lazy-chunk.css', null, false);
    assert.equal(engaged, false);
    assert.equal(eng.remoteVeilSheet, null);

    // Late cross-origin @import after reveal must NOT engage remoteVeilSheet
    const entry = { id: 1, importSheets: [], stats: { totalRules: 0, rewrittenRules: 0, skippedRules: 0 } };
    eng._queueCrossOriginImports(entry, [{ url: 'https://cdn.other.example/imp.css', wrappers: [] }]);
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(eng.remoteVeilSheet, null);
    assert.equal(commits, 0);
  });

  it('commits remoteVeilSheet before removeEarlyCurtain in _watchStylesheetLink and skips post-load recheck', () => {
    const order = [];
    const listeners = {};
    const link = {
      addEventListener: (ev, fn) => { listeners[ev] = fn; },
      removeEventListener: () => {},
    };
    const eng = {
      ...remoteMethods,
      active: true,
      mode: 'dynamic',
      status: 'active',
      reason: 'active',
      config: { autoDetectDark: true },
      nativeDarkChecked: true,
      _pageRevealed: true,
      _teardownGen: 1,
      watchedLinks: new WeakSet(),
      failedLinks: new WeakSet(),
      curtainSheet: {},
      remoteVeilSheet: { tag: 'veil' },
      doc: { readyState: 'complete', body: {} },
      _syncAllDocumentSheets: () => false,
      _flushVarSheet: () => order.push('flush'),
      _commitAdoptedOrder: () => order.push('commit'),
      _hasPendingHeadStylesheets: () => false,
      removeEarlyCurtain: () => order.push('removeCurtain'),
      _scheduleUiIconScan: () => order.push('icons'),
      _queueThemeRecheck: () => order.push('recheck'),
    };

    eng._watchStylesheetLink(link);
    listeners.load();
    assert.deepEqual(order, ['commit', 'removeCurtain'], 'remoteVeilSheet must commit BEFORE curtain drops');

    order.length = 0;
    eng._syncAllDocumentSheets = () => true;
    eng.curtainSheet = null;
    eng.remoteVeilSheet = null;
    listeners.load();
    assert.equal(order.includes('recheck'), false, 'complete & verified light page must skip post-load theme recheck');
  });

  it('_hasUntrackedSourceSheets ignores disabled/duplicate sheets and detects genuinely new active sheets', () => {
    const tracked = { href: 'https://cdn.example/a.css', disabled: false };
    const dup = { href: 'https://cdn.example/a.css', disabled: false };
    const fresh = { href: 'https://cdn.example/b.css', disabled: false };
    const eng = {
      ...curtainMethods,
      sheetEntries: new Map([[tracked, { linkKey: 'https://cdn.example/a.css|' }]]),
      _collectSourceSheets: () => [tracked, dup],
      _getSheetLinkKey: (s) => `${s.href}|`,
    };
    assert.equal(eng._hasUntrackedSourceSheets(), false);
    eng._collectSourceSheets = () => [tracked, dup, fresh];
    assert.equal(eng._hasUntrackedSourceSheets(), true);
  });

  it('_handleDomReady does not poison host dark hint with "l" when still paused-native-dark', () => {
    const writes = [];
    const eng = Object.create(DarkLiteEngine.prototype);
    Object.assign(eng, {
      status: 'paused-native-dark',
      active: false,
      host: 'darksite.example',
      config: DEFAULT_CONFIG,
      nativeDarkChecked: false,
      _probeDirty: false,
      _prefersDark: () => true,
      _applyNativeDarkRecheck: () => false,
      _readHostHint: () => null,
      _writeHostHint: (v) => writes.push(v),
      _hasPendingHeadStylesheets: () => false,
      removeEarlyCurtain: () => {},
    });
    eng._handleDomReady();
    assert.deepEqual(writes, ['d']);
  });

  it('_queueThemeRecheck cancels redundant trailing timer after microtask on complete document', async () => {
    let rechecks = 0;
    const eng = {
      ...curtainMethods,
      active: true,
      status: 'active',
      reason: 'active',
      config: { autoDetectDark: true },
      recheckMicrotaskQueued: false,
      pendingDarkRecheck: 0,
      doc: { readyState: 'complete', body: {} },
      _hasPendingHeadStylesheets: () => false,
      _applyNativeDarkRecheck: () => { rechecks++; return false; },
    };
    try {
      eng._queueThemeRecheck(true);
      assert.ok(eng.pendingDarkRecheck !== 0, 'trailing timer armed initially');
      await new Promise((r) => setTimeout(r, 110));
      assert.equal(rechecks, 1, 'trailing timer must be cancelled after microtask on complete doc');
      assert.equal(eng.pendingDarkRecheck, 0);
    } finally {
      clearTimeout(eng.pendingDarkRecheck);
    }
  });
});
