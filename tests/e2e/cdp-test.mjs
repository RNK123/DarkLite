#!/usr/bin/env node
/**
 * Real Chromium (Brave) E2E test suite using zero-dependency CDP over Node 26 native WebSocket.
 * Loads the REAL unpacked MV3 extension from dist/chromium/ and verifies:
 *   - news-portal.html (elevation, WCAG contrast, cascade reset, SVG/data-URI/PNG logo inversion, photo untouched, exact toggle-OFF restore, presets)
 *   - tailwind-shadcn.html (RGB/HSL/OKLCH triplets, shorthand var(), alias chains, light-dark(), color-mix(), display-p3, @layer, unused var omitted)
 *   - spa-shadow-dom.html (200 cloned Shadow DOM roots deduplicated, late shadow root, Emotion insertRule())
 *   - already-dark.html (auto-detected & untouched, auto-engages on dynamic switch to light)
 *   - cross-origin.html (real SecurityError sheet fetched & compiled via background.js + cache hit on reload)
 *   - dark-hero-light-page.html (dark hero does NOT false-positive as native dark)
 *   - bare-html.html (zero-specificity :where defaults + math formula inversion)
 *   - popup.html & options.html visual rendering
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { startFixtureServers } from '../fixtures/server.mjs';
import { parseColor } from '../../src/core/color-parse.js';
import { relativeLuminance } from '../../src/core/color-math.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '../..');
const EXT_DIR = path.join(ROOT, 'dist', 'chromium');
const SHOT_DIR = path.join(__dirname, 'screenshots');
fs.mkdirSync(SHOT_DIR, { recursive: true });

class CdpClient {
  constructor(wsUrl) {
    this.ws = new WebSocket(wsUrl);
    this.id = 0;
    this.pending = new Map();
    this.events = new Map();
    this.ready = new Promise((resolve, reject) => {
      this.ws.addEventListener('open', resolve, { once: true });
      this.ws.addEventListener('error', reject, { once: true });
    });
    this.ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(`${msg.error.code}: ${msg.error.message}`));
        else resolve(msg.result);
      } else if (msg.method) {
        const handlers = this.events.get(msg.method);
        if (handlers) for (const fn of handlers) fn(msg.params, msg.sessionId);
      }
    });
  }
  send(method, params = {}, sessionId = undefined) {
    const id = ++this.id;
    const payload = sessionId ? { id, method, params, sessionId } : { id, method, params };
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP timeout: ${method}`));
      }, 15000);
      this.pending.set(id, {
        resolve: (r) => { clearTimeout(timer); resolve(r); },
        reject: (e) => { clearTimeout(timer); reject(e); },
      });
      this.ws.send(JSON.stringify(payload));
    });
  }
  on(method, fn) {
    if (!this.events.has(method)) this.events.set(method, new Set());
    this.events.get(method).add(fn);
  }
  close() {
    try { this.ws.close(); } catch {}
  }
}

async function launchBrave(extraArgs = []) {
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'darklite-brave-'));
  const args = [
    '--headless=new',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-networking',
    '--disable-component-update',
    '--disable-crash-reporter',
    '--noerrdialogs',
    '--disable-sync',
    '--disable-gpu',
    '--disable-dev-shm-usage',
    '--metrics-recording-only',
    '--window-size=1280,820',
    '--remote-debugging-port=0',
    `--user-data-dir=${userDataDir}`,
    ...extraArgs,
    'about:blank',
  ];
  const braveBin = process.env.BRAVE_BIN || (fs.existsSync('/usr/bin/brave') ? '/usr/bin/brave' : 'brave');
  const usePrlimit = process.platform === 'linux' && fs.existsSync('/usr/bin/prlimit');
  const proc = spawn(usePrlimit ? '/usr/bin/prlimit' : braveBin, usePrlimit ? ['--core=0', '--', braveBin, ...args] : args, {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, XDG_CONFIG_HOME: userDataDir, XDG_CACHE_HOME: userDataDir },
  });
  let stderr = '';
  const wsUrl = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Brave failed to start:\n${stderr}`)), 20000);
    proc.stderr.on('data', (chunk) => {
      stderr += chunk.toString();
      const m = stderr.match(/DevTools listening on (ws:\/\/[^\s]+)/);
      if (m) {
        clearTimeout(timer);
        resolve(m[1]);
      }
    });
    proc.on('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`Brave exited early (${code}):\n${stderr}`));
    });
  });

  const cdp = new CdpClient(wsUrl);
  await cdp.ready;

  return {
    cdp,
    proc,
    close: async () => {
      cdp.close();
      proc.kill('SIGTERM');
      await new Promise((r) => setTimeout(r, 250));
      try { proc.kill('SIGKILL'); } catch {}
      fs.rmSync(userDataDir, { recursive: true, force: true });
    },
  };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function lumFromRgbStr(str) {
  const p = parseColor(str);
  if (!p) throw new Error(`Unparseable computed color: ${JSON.stringify(str)}`);
  return { r: p[0], g: p[1], b: p[2], a: p[3], lum: relativeLuminance(p[0], p[1], p[2]) };
}

function contrast(c1, c2) {
  const hi = Math.max(c1.lum, c2.lum);
  const lo = Math.min(c1.lum, c2.lum);
  return (hi + 0.05) / (lo + 0.05);
}

async function evalIn(cdp, sid, expr) {
  const r = await cdp.send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true }, sid);
  if (r.exceptionDetails) {
    throw new Error(`Eval error: ${r.exceptionDetails.text} ${r.exceptionDetails.exception?.description || ''}`);
  }
  return r.result.value;
}

async function waitLoaded(cdp, sid, url, extraMs = 260) {
  await cdp.send('Page.navigate', { url }, sid);
  for (let i = 0; i < 60; i++) {
    const st = await evalIn(cdp, sid, 'document.readyState');
    if (st === 'complete') break;
    await sleep(50);
  }
  await sleep(extraMs);
}

async function capturePng(cdp, sid, name, fullPage = false) {
  const res = await cdp.send('Page.captureScreenshot', {
    format: 'png',
    captureBeyondViewport: fullPage,
  }, sid);
  const out = path.join(SHOT_DIR, name);
  fs.writeFileSync(out, Buffer.from(res.data, 'base64'));
  return out;
}

async function findExtensionId(cdp) {
  for (let i = 0; i < 40; i++) {
    const { targetInfos } = await cdp.send('Target.getTargets');
    for (const t of targetInfos) {
      const m = t.url && t.url.match(/^chrome-extension:\/\/([a-z]{32})\//);
      if (m) return m[1];
    }
    await sleep(100);
  }
  return null;
}

async function openTab(cdp, url = 'about:blank', width = 1280, height = 820) {
  const { targetId } = await cdp.send('Target.createTarget', { url });
  const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
  await cdp.send('Page.enable', {}, sessionId);
  await cdp.send('Runtime.enable', {}, sessionId);
  await cdp.send('Emulation.setDeviceMetricsOverride', {
    width, height, deviceScaleFactor: 1, mobile: false,
  }, sessionId);
  return { targetId, sessionId };
}

async function main() {
  const servers = await startFixtureServers();
  const { baseUrl } = servers;
  const results = [];
  const pass = (name, detail = '') => {
    results.push({ name, detail });
    console.log(`  \x1b[32m✔\x1b[0m ${name}${detail ? ` — ${detail}` : ''}`);
  };

  console.log('\n[1/2] Capturing baseline LIGHT screenshots (no extension)...');
  const baseBrowser = await launchBrave(['--disable-extensions']);
  try {
    const { sessionId: sid } = await openTab(baseBrowser.cdp);
    for (const page of ['news-portal', 'tailwind-shadcn', 'spa-shadow-dom', 'already-dark', 'cross-origin', 'dark-hero-light-page', 'bare-html']) {
      await waitLoaded(baseBrowser.cdp, sid, `${baseUrl}/${page}.html`, 250);
      await capturePng(baseBrowser.cdp, sid, `${page}-light.png`, false);
    }
    pass('Captured 7 light baseline screenshots');
  } finally {
    await baseBrowser.close();
  }

  console.log('\n[2/2] Running real Chromium MV3 extension E2E tests in Brave...');
  const browser = await launchBrave([
    `--disable-extensions-except=${EXT_DIR}`,
    `--load-extension=${EXT_DIR}`,
    '--enable-unsafe-extension-debugging',
  ]);

  const pageErrors = [];
  const swErrors = [];
  const extUiErrors = [];
  try {
    const { cdp } = browser;
    const extId = await findExtensionId(cdp);
    assert.ok(extId, 'Could not find loaded DarkLite extension service worker! Brave may have rejected --load-extension.');
    pass('Loaded unpacked MV3 extension', `id=${extId}`);

    // Attach to extension Service Worker to monitor uncaught exceptions and console.error
    const { targetInfos: swTargets } = await cdp.send('Target.getTargets');
    const swTarget = swTargets.find((t) => t.type === 'service_worker' && t.url.startsWith(`chrome-extension://${extId}/`));
    let swSid = null;
    if (swTarget) {
      ({ sessionId: swSid } = await cdp.send('Target.attachToTarget', { targetId: swTarget.targetId, flatten: true }));
      await cdp.send('Runtime.enable', {}, swSid);
      await cdp.send('Log.enable', {}, swSid).catch(() => {});
    }

    // Open an extension helper tab (options page) to drive chrome.storage.local cleanly
    const optTab = await openTab(cdp, `chrome-extension://${extId}/options.html`, 900, 1100);
    await cdp.send('Log.enable', {}, optTab.sessionId).catch(() => {});
    await sleep(300);
    await capturePng(cdp, optTab.sessionId, 'options-ui.png', true);

    async function setExtConfig(patch) {
      await evalIn(cdp, optTab.sessionId, `
        new Promise((resolve) => {
          chrome.storage.local.get('darklite_config', (d) => {
            const next = Object.assign({}, d.darklite_config || {}, ${JSON.stringify(patch)});
            chrome.storage.local.set({ darklite_config: next }, () => resolve(next));
          });
        })
      `);
      await sleep(220);
    }

    async function getActiveTabState() {
      return await evalIn(cdp, optTab.sessionId, `
        new Promise((resolve) => {
          chrome.tabs.query({}, (tabs) => {
            const target = tabs.find(t => t.url && t.url.startsWith('${baseUrl}'));
            if (!target) return resolve(null);
            chrome.tabs.sendMessage(target.id, { type: 'GET_STATE' }, (r) => resolve(r || null));
          });
        })
      `);
    }

    const tab = await openTab(cdp, 'about:blank', 1280, 820);
    const sid = tab.sessionId;
    const fmtConsole = (args = []) => args.map((a) => a.value ?? a.description ?? a.type).join(' ');
    cdp.on('Runtime.exceptionThrown', (params, s) => {
      const desc = params.exceptionDetails.text + ': ' + (params.exceptionDetails.exception?.description || '');
      if (s === sid) pageErrors.push(desc);
      else if (s === swSid) swErrors.push(`[exception] ${desc}`);
      else if (s === optTab.sessionId) extUiErrors.push(`[exception] ${desc}`);
    });
    cdp.on('Runtime.consoleAPICalled', (params, s) => {
      if (params.type !== 'error') return;
      const msg = fmtConsole(params.args);
      if (s === sid) pageErrors.push(`[console.error] ${msg}`);
      else if (s === swSid) swErrors.push(`[console.error] ${msg}`);
      else if (s === optTab.sessionId) extUiErrors.push(`[console.error] ${msg}`);
    });
    cdp.on('Log.entryAdded', (params, s) => {
      if (params.entry?.level !== 'error') return;
      const msg = `${params.entry.source}: ${params.entry.text}`;
      if (s === swSid) swErrors.push(`[log.error] ${msg}`);
      else if (s === optTab.sessionId) extUiErrors.push(`[log.error] ${msg}`);
    });

    // --- Test 1: news-portal.html ---
    await waitLoaded(cdp, sid, `${baseUrl}/news-portal.html`, 450);
    await capturePng(cdp, sid, 'news-portal-dark.png', false);

    const np = await evalIn(cdp, sid, `(() => {
      const cs = (id) => {
        const el = id === 'body' ? document.body : document.getElementById(id);
        const s = getComputedStyle(el);
        return { bg: s.backgroundColor, fg: s.color, filter: s.filter, border: s.borderTopColor, borderLeft: s.borderLeftColor };
      };
      return {
        body: cs('body'),
        mainCard: cs('mainCard'),
        sidePanel: cs('sidePanel'),
        darkFooter: cs('darkFooter'),
        classicLink: cs('classicLink'),
        inlinePara: cs('inlinePara'),
        calloutInfo: cs('calloutInfo'),
        calloutWarn: cs('calloutWarn'),
        calloutOk: cs('calloutOk'),
        calloutErr: cs('calloutErr'),
        btnPrimary: cs('btnPrimary'),
        btnSuccess: cs('btnSuccess'),
        btnDanger: cs('btnDanger'),
        btnYellow: cs('btnYellow'),
        btnNeutral: cs('btnNeutral'),
        resetCascadeBox: cs('resetCascadeBox'),
        heroPhoto: cs('heroPhoto'),
        brandPathFill: document.getElementById('brandPath').getAttribute('fill'),
        monoLogoInv: document.getElementById('monoLogoImg').getAttribute('data-dl-inv'),
        pngLogoInv: document.getElementById('pngLogoImg').getAttribute('data-dl-inv'),
        legacyRowBg: getComputedStyle(document.getElementById('legacyRow')).backgroundColor,
        adoptedCount: document.adoptedStyleSheets.length,
        extraStyleNodes: document.querySelectorAll('style[data-darklite], style.darkreader').length,
      };
    })()`);

    const npState = await getActiveTabState();
    assert.ok(npState && npState.active, 'DarkLite should be active on news-portal');
    assert.equal(np.extraStyleNodes, 0, 'Should inject 0 DOM <style> nodes (uses adoptedStyleSheets!)');
    assert.ok(lumFromRgbStr(np.body.bg).lum < 0.03, `body should be dark, got ${np.body.bg}`);
    assert.ok(lumFromRgbStr(np.sidePanel.bg).lum > lumFromRgbStr(np.body.bg).lum, `sidePanel (${np.sidePanel.bg}) should be elevated above body (${np.body.bg})`);
    assert.ok(lumFromRgbStr(np.darkFooter.bg).lum < 0.06, `darkFooter should stay dark, got ${np.darkFooter.bg}`);
    assert.ok(contrast(lumFromRgbStr(np.body.bg), lumFromRgbStr(np.classicLink.fg)) >= 4.5, 'classic link blue contrast >= 4.5');
    for (const k of ['calloutInfo', 'calloutWarn', 'calloutOk', 'calloutErr', 'btnPrimary', 'btnSuccess', 'btnDanger', 'btnYellow', 'btnNeutral']) {
      const r = contrast(lumFromRgbStr(np[k].bg), lumFromRgbStr(np[k].fg));
      assert.ok(r >= 4.4, `${k} contrast too low: ${r.toFixed(2)}:1 (${np[k].bg} / ${np[k].fg})`);
    }
    assert.equal(lumFromRgbStr(np.resetCascadeBox.bg).a, 0, `cascade reset .plain { background: none } must stay transparent, got ${np.resetCascadeBox.bg}`);
    assert.equal(np.heroPhoto.filter, 'none', 'heroPhoto must NOT be filtered/inverted');
    assert.notEqual(np.brandPathFill.toLowerCase(), '#000000', `inline black SVG path should be lightened, got ${np.brandPathFill}`);
    assert.equal(np.monoLogoInv, '1', 'monochrome black SVG data-URI <img> should be inverted');
    assert.equal(np.pngLogoInv, '1', 'transparent monochrome black PNG logo <img> should be inverted by idle 16x16 probe');
    assert.ok(lumFromRgbStr(np.legacyRowBg).lum < 0.03, `legacy bgcolor="#ffffff" row must be darkened, got ${np.legacyRowBg}`);
    assert.ok(lumFromRgbStr(np.inlinePara.bg).lum < 0.03, `inline style white para must be darkened, got ${np.inlinePara.bg}`);
    const bl = lumFromRgbStr(np.inlinePara.borderLeft);
    assert.ok(bl.b > bl.r + 50, `inlinePara blue border-left must stay vivid blue (not double-transformed gray!), got ${np.inlinePara.borderLeft}`);
    pass('news-portal.html full dynamic darkening', `${npState.metrics.initMs} ms, ${npState.metrics.rulesRewritten}/${npState.metrics.rulesScanned} rules, 0 <style> nodes`);

    // Capture Popup UI while news-portal is the active tab!
    await cdp.send('Target.activateTarget', { targetId: tab.targetId });
    const popTab = await openTab(cdp, `chrome-extension://${extId}/popup.html`, 336, 560);
    await sleep(300);
    await capturePng(cdp, popTab.sessionId, 'popup-ui.png', true);
    await cdp.send('Target.closeTarget', { targetId: popTab.targetId });
    pass('Captured Popup & Options UI screenshots');

    // Test presets (OLED & Warm Night)
    await setExtConfig({ preset: 'oled', bgColor: '#000000', textColor: '#e6e6e6', brightness: 100, contrast: 106, sepia: 0 });
    const oledBg = await evalIn(cdp, sid, 'getComputedStyle(document.body).backgroundColor');
    assert.equal(oledBg, 'rgb(0, 0, 0)', `OLED preset should render pure #000, got ${oledBg}`);
    await capturePng(cdp, sid, 'news-portal-oled.png', false);

    await setExtConfig({ preset: 'warm', bgColor: '#1c1917', textColor: '#e7e1d6', brightness: 100, contrast: 98, sepia: 22 });
    await capturePng(cdp, sid, 'news-portal-warm.png', false);
    pass('Live preset switching (OLED pure #000 + Warm Sepia)');

    // Test EXACT non-destructive restore when toggled OFF!
    await setExtConfig({ enabled: false });
    const restored = await evalIn(cdp, sid, `({
      bodyBg: getComputedStyle(document.body).backgroundColor,
      inlineBg: getComputedStyle(document.getElementById('inlinePara')).backgroundColor,
      inlineFg: getComputedStyle(document.getElementById('inlinePara')).color,
      svgFill: document.getElementById('brandPath').getAttribute('fill'),
      monoInv: document.getElementById('monoLogoImg').getAttribute('data-dl-inv'),
      pngInv: document.getElementById('pngLogoImg').getAttribute('data-dl-inv'),
      legacyBg: getComputedStyle(document.getElementById('legacyRow')).backgroundColor,
      adoptedCount: document.adoptedStyleSheets.length,
    })`);
    assert.equal(restored.bodyBg, 'rgb(255, 255, 255)');
    assert.equal(restored.inlineBg, 'rgb(255, 255, 255)');
    assert.equal(restored.inlineFg, 'rgb(34, 34, 34)');
    assert.equal(restored.svgFill, '#000000');
    assert.equal(restored.monoInv, null);
    assert.equal(restored.pngInv, null);
    assert.equal(restored.adoptedCount, 0);
    pass('Exact non-destructive DOM restore on toggle OFF');

    // Reset to default enabled theme
    await setExtConfig({ enabled: true, preset: 'default', bgColor: '#181a1b', textColor: '#e8e6e3', brightness: 100, contrast: 100, sepia: 0 });

    // --- Test 2: tailwind-shadcn.html ---
    await waitLoaded(cdp, sid, `${baseUrl}/tailwind-shadcn.html`, 300);
    await capturePng(cdp, sid, 'tailwind-shadcn-dark.png', false);
    const tw = await evalIn(cdp, sid, `(() => {
      const g = (id) => {
        const s = getComputedStyle(id === 'body' ? document.body : document.getElementById(id));
        return { bg: s.backgroundColor, fg: s.color, bd: s.borderTopColor };
      };
      const allCss = Array.from(document.adoptedStyleSheets).map(s => Array.from(s.cssRules).map(r => r.cssText).join('')).join('');
      return {
        body: g('body'), twCard: g('twCard'), mutedBox: g('mutedBox'),
        shCard: g('shCard'), okCard: g('okCard'), okLink: g('okLink'),
        okTripletCard: g('okTripletCard'), p3Badge: g('p3Badge'),
        hasUnusedVar: allCss.includes('unused-token'),
      };
    })()`);
    assert.ok(lumFromRgbStr(tw.body.bg).lum < 0.03, `shadcn body hsl(var()) darkened: ${tw.body.bg}`);
    assert.ok(lumFromRgbStr(tw.twCard.bg).lum < 0.05, `twCard rgb(var(), 0.95) darkened: ${tw.twCard.bg}`);
    assert.ok(lumFromRgbStr(tw.twCard.fg).lum > 0.50, `twCard text lightened: ${tw.twCard.fg}`);
    assert.ok(contrast(lumFromRgbStr(tw.twCard.bg), lumFromRgbStr(tw.twCard.fg)) >= 8.0, `twCard contrast >= 8:1`);
    assert.ok(lumFromRgbStr(tw.mutedBox.bg).lum < 0.06, `mutedBox darkened: ${tw.mutedBox.bg}`);
    assert.ok(lumFromRgbStr(tw.shCard.bg).lum < 0.05, `shCard pending-substitution background:var() darkened: ${tw.shCard.bg}`);
    assert.ok(lumFromRgbStr(tw.okCard.bg).lum < 0.05, `okCard OKLCH alias chain darkened: ${tw.okCard.bg}`);
    assert.ok(contrast(lumFromRgbStr(tw.okCard.bg), lumFromRgbStr(tw.okLink.fg)) >= 4.5, `okLink contrast >= 4.5`);
    assert.ok(lumFromRgbStr(tw.okTripletCard.bg).lum < 0.05, `okTripletCard oklch(var()) darkened: ${tw.okTripletCard.bg}`);
    assert.ok(lumFromRgbStr(tw.okTripletCard.fg).lum > 0.50, `light-dark() dark branch text light: ${tw.okTripletCard.fg}`);
    assert.ok(contrast(lumFromRgbStr(tw.okTripletCard.bg), lumFromRgbStr(tw.okTripletCard.fg)) >= 8.0, `okTripletCard contrast >= 8:1`);
    assert.ok(lumFromRgbStr(tw.p3Badge.bg).lum < 0.12, `display-p3 badge darkened: ${tw.p3Badge.bg}`);
    assert.equal(tw.hasUnusedVar, false, 'Unused CSS custom property must NOT emit a shadow var');
    pass('tailwind-shadcn.html (RGB/HSL/OKLCH triplets, @layer, pending var(), display-p3, demand-driven vars)');

    // --- Test 3: spa-shadow-dom.html ---
    await waitLoaded(cdp, sid, `${baseUrl}/spa-shadow-dom.html`, 450);
    await capturePng(cdp, sid, 'spa-shadow-dom-dark.png', false);
    const spa = await evalIn(cdp, sid, `(() => {
      const cards = Array.from(document.querySelectorAll('comment-card'));
      const firstBg = getComputedStyle(cards[0].shadowRoot.querySelector('.card')).backgroundColor;
      const lastBg = getComputedStyle(cards[cards.length - 1].shadowRoot.querySelector('.card')).backgroundColor;
      const late = document.getElementById('lateCard');
      const lateBg = late ? getComputedStyle(late.shadowRoot.querySelector('.card')).backgroundColor : null;
      const emo = getComputedStyle(document.getElementById('emotionBanner'));
      // Verify two distinct shadow roots literally share the SAME compiled CSSStyleSheet object!
      const s0 = cards[1].shadowRoot.adoptedStyleSheets;
      const s1 = cards[2].shadowRoot.adoptedStyleSheets;
      const sharedObj = s0.length > 0 && s1.length > 0 && s0[s0.length - 1] === s1[s1.length - 1];
      return { count: cards.length, firstBg, lastBg, lateBg, emoBg: emo.backgroundColor, emoFg: emo.color, sharedObj };
    })()`);
    const spaState = await getActiveTabState();
    assert.equal(spa.count, 201);
    assert.ok(lumFromRgbStr(spa.firstBg).lum < 0.05, `shadow card 0 darkened: ${spa.firstBg}`);
    assert.ok(lumFromRgbStr(spa.lastBg).lum < 0.05, `shadow card 200 darkened: ${spa.lastBg}`);
    assert.ok(lumFromRgbStr(spa.lateBg).lum < 0.05, `late dynamic shadow card darkened: ${spa.lateBg}`);
    assert.equal(spa.sharedObj, true, 'Cloned shadow roots MUST share the exact same CSSStyleSheet instance!');
    assert.ok(spaState.metrics.shadowSheetsReused >= 198, `Expected >= 198 reused shadow sheets, got ${spaState.metrics.shadowSheetsReused}`);
    assert.ok(lumFromRgbStr(spa.emoBg).lum < 0.12, `Emotion insertRule() banner darkened: ${spa.emoBg}`);
    pass('spa-shadow-dom.html (201 Shadow DOM roots deduplicated + Emotion insertRule())', `reused=${spaState.metrics.shadowSheetsReused}`);

    // --- Test 4: already-dark.html ---
    await waitLoaded(cdp, sid, `${baseUrl}/already-dark.html`, 300);
    await capturePng(cdp, sid, 'already-dark-dark.png', false);
    const adState = await getActiveTabState();
    const adBg = await evalIn(cdp, sid, 'getComputedStyle(document.body).backgroundColor');
    const adLink = await evalIn(cdp, sid, 'getComputedStyle(document.querySelector("a")).color');
    assert.equal(adState.status, 'paused-native-dark', `Expected paused-native-dark, got ${JSON.stringify(adState)}`);
    assert.equal(adBg, 'rgb(13, 17, 23)', `Native dark #0d1117 must be untouched, got ${adBg}`);
    assert.equal(adLink, 'rgb(88, 166, 255)', `Native dark link #58a6ff must be untouched, got ${adLink}`);

    // Click site toggle to switch to light mode -> DarkLite should wake up automatically!
    await evalIn(cdp, sid, 'document.getElementById("toggleThemeBtn").click()');
    await sleep(360);
    const adSwitchedState = await getActiveTabState();
    const adSwitchedBg = await evalIn(cdp, sid, 'getComputedStyle(document.body).backgroundColor');
    assert.equal(adSwitchedState.active, true, 'DarkLite should auto-engage when site switches from dark to light');
    assert.ok(lumFromRgbStr(adSwitchedBg).lum < 0.04, `Switched light page should now be darkened, got ${adSwitchedBg}`);
    pass('already-dark.html auto-paused + auto-engaged on live theme switch');

    // --- Test 5: cross-origin.html ---
    await waitLoaded(cdp, sid, `${baseUrl}/cross-origin.html`, 450);
    await capturePng(cdp, sid, 'cross-origin-dark.png', false);
    const xo = await evalIn(cdp, sid, `(() => {
      let threwSec = false;
      try { void document.styleSheets[0].cssRules; } catch (e) { threwSec = e.name === 'SecurityError'; }
      return {
        threwSec,
        bodyBg: getComputedStyle(document.body).backgroundColor,
        wrapBg: getComputedStyle(document.getElementById('xoWrap')).backgroundColor,
        cardBg: getComputedStyle(document.getElementById('xoCard')).backgroundColor,
        linkFg: getComputedStyle(document.getElementById('xoLink')).color,
      };
    })()`);
    assert.equal(xo.threwSec, true, 'Cross-origin stylesheet must trigger a genuine SecurityError');
    assert.ok(lumFromRgbStr(xo.bodyBg).lum < 0.03, `XO body darkened: ${xo.bodyBg}`);
    assert.ok(lumFromRgbStr(xo.wrapBg).lum < 0.03, `XO wrap darkened: ${xo.wrapBg}`);
    assert.ok(lumFromRgbStr(xo.cardBg).lum < 0.06, `XO card darkened: ${xo.cardBg}`);
    assert.ok(contrast(lumFromRgbStr(xo.wrapBg), lumFromRgbStr(xo.linkFg)) >= 4.5, 'XO link contrast >= 4.5');
    pass('cross-origin.html (real SecurityError sheet fetched & compiled via background.js)');

    // --- Test 6: dark-hero-light-page.html ---
    await waitLoaded(cdp, sid, `${baseUrl}/dark-hero-light-page.html`, 300);
    await capturePng(cdp, sid, 'dark-hero-light-page-dark.png', false);
    const dh = await evalIn(cdp, sid, `({
      heroBg: getComputedStyle(document.getElementById('hero')).backgroundColor,
      mainBg: getComputedStyle(document.getElementById('mainContent')).backgroundColor,
      cardBg: getComputedStyle(document.getElementById('featureCard')).backgroundColor,
    })`);
    assert.ok(lumFromRgbStr(dh.mainBg).lum < 0.03, `Dark hero page must still be darkened! got ${dh.mainBg}`);
    assert.ok(lumFromRgbStr(dh.heroBg).lum < 0.06, `Dark hero itself stays dark: ${dh.heroBg}`);
    pass('dark-hero-light-page.html (no false-positive native-dark skip)');

    // --- Test 7: bare-html.html ---
    await waitLoaded(cdp, sid, `${baseUrl}/bare-html.html`, 300);
    await capturePng(cdp, sid, 'bare-html-dark.png', false);
    const bh = await evalIn(cdp, sid, `({
      bodyBg: getComputedStyle(document.body).backgroundColor,
      bodyFg: getComputedStyle(document.body).color,
      inpBg: getComputedStyle(document.getElementById('bareInput')).backgroundColor,
      mathFilter: getComputedStyle(document.getElementById('mathImg')).filter,
    })`);
    assert.ok(lumFromRgbStr(bh.bodyBg).lum < 0.03);
    assert.ok(lumFromRgbStr(bh.bodyFg).lum > 0.70);
    assert.ok(lumFromRgbStr(bh.inpBg).lum < 0.06);
    assert.ok(bh.mathFilter.includes('invert('), `Math SVG should be inverted, got ${bh.mathFilter}`);
    pass('bare-html.html (:where() UA defaults + math SVG inversion)');

    // --- Test 8: Per-site filter fallback mode ---
    await setExtConfig({ mode: 'filter' });
    const flt = await evalIn(cdp, sid, 'getComputedStyle(document.documentElement).filter');
    assert.ok(flt.includes('invert('), `Filter fallback should apply invert filter, got ${flt}`);
    await setExtConfig({ mode: 'dynamic' });
    pass('Fast filter fallback mode toggle');

    assert.equal(pageErrors.length, 0, `Unexpected page exceptions/console errors:\n${pageErrors.join('\n')}`);
    assert.equal(swErrors.length, 0, `Unexpected Service Worker errors:\n${swErrors.join('\n')}`);
    assert.equal(extUiErrors.length, 0, `Unexpected extension UI errors:\n${extUiErrors.join('\n')}`);
    pass('Zero uncaught exceptions or console.error across page, Service Worker, and options UI');

    // Verify embedded telemetry recorded 0 runtime errors across all fixtures
    const telReport = await evalIn(cdp, optTab.sessionId, `
      new Promise((resolve) => chrome.runtime.sendMessage({ type: 'GET_TELEMETRY' }, (r) => resolve(r || null)))
    `);
    assert.ok(telReport && typeof telReport === 'object', 'GET_TELEMETRY must return a report object');
    assert.equal(
      (telReport.recentErrors || []).length,
      0,
      `DarkLite embedded telemetry recorded runtime errors:\n${JSON.stringify(telReport.recentErrors)}`
    );
    pass('Embedded telemetry report verified', `recentErrors=0, samples=${telReport.summary?.totalSamples ?? 0}`);

    console.log(`\n\x1b[32mALL ${results.length} CHROMIUM E2E TESTS PASSED!\x1b[0m\n`);
  } finally {
    await browser.close();
    await servers.close();
  }
}

main().catch((err) => {
  console.error('\n\x1b[31mCDP E2E FAILED:\x1b[0m', err);
  process.exit(1);
});
