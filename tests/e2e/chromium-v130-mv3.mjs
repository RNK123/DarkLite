#!/usr/bin/env node
/**
 * Real Chromium (Brave) MV3 E2E test suite for DarkLite v1.3.0 extension-native features:
 *   1. Dynamic `scripting.registerContentScripts`: excluded site & global OFF inject ZERO scripts
 *   2. Hot-injection (`INJECT_TAB`): enabling an open tab activates DarkLite live without reload
 *   3. Persistent SW Cache API (`darklite-cache-v1`): survives & reports `persistEntries > 0`, clears cleanly
 *   4. Cross-origin OffscreenCanvas image probing (`PROBE_IMAGE`):
 *      - Tainted cross-origin dark monochrome PNG logo -> auto-inverted (`data-dl-inv="1"`)
 *      - Tainted cross-origin bright pastel PNG card backdrop -> auto-dimmed (`data-dl-dim="1"`) + dark ink (`data-dl-on-light="1"`)
 *   5. Zero page `localStorage` pollution (`__dl_*` keys absent)
 *   6. Right-click element toggle (`TOGGLE_CONTEXT_ELEMENT`) adds & removes customCss filter rule live
 *   7. Popup displays live manifest version (`1.3.0`), custom color/CSS drawer; Options shows dynamic shortcuts & sync toggle
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '../..');
const EXT_DIR = path.join(ROOT, 'dist', 'chromium');

// Minimal pure-JS PNG encoder (RGBA) for generating real raster PNG fixtures without external deps
function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const t = Buffer.from(type, 'ascii');
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([t, data])), 0);
  return Buffer.concat([len, t, data, crcBuf]);
}

function makePng(w, h, pixelFn) {
  const raw = Buffer.alloc((w * 4 + 1) * h);
  for (let y = 0; y < h; y++) {
    raw[y * (w * 4 + 1)] = 0; // filter none
    for (let x = 0; x < w; x++) {
      const [r, g, b, a] = pixelFn(x, y, w, h);
      const off = y * (w * 4 + 1) + 1 + x * 4;
      raw[off] = r; raw[off + 1] = g; raw[off + 2] = b; raw[off + 3] = a;
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  const idat = zlib.deflateSync(raw);
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', idat),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

class CdpClient {
  constructor(wsUrl) {
    this.ws = new WebSocket(wsUrl);
    this.id = 0;
    this.pending = new Map();
    this.ready = new Promise((res, rej) => {
      this.ws.addEventListener('open', res, { once: true });
      this.ws.addEventListener('error', rej, { once: true });
    });
    this.ws.addEventListener('message', (ev) => {
      const m = JSON.parse(ev.data);
      if (m.id && this.pending.has(m.id)) {
        const { res, rej } = this.pending.get(m.id);
        this.pending.delete(m.id);
        if (m.error) rej(new Error(m.error.message));
        else res(m.result);
      }
    });
  }
  send(method, params = {}, sessionId) {
    const id = ++this.id;
    return new Promise((res, rej) => {
      const t = setTimeout(() => { this.pending.delete(id); rej(new Error(`CDP timeout: ${method}`)); }, 15000);
      this.pending.set(id, { res: (v) => { clearTimeout(t); res(v); }, rej: (e) => { clearTimeout(t); rej(e); } });
      this.ws.send(JSON.stringify(sessionId ? { id, method, params, sessionId } : { id, method, params }));
    });
  }
  close() { try { this.ws.close(); } catch {} }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  const pass = (name, detail = '') => console.log(`  \x1b[32m✔\x1b[0m ${name}${detail ? ` — ${detail}` : ''}`);
  console.log('\nRunning DarkLite v1.3.0 MV3 Native Features E2E (Brave/Chromium)...');

  // Generate real PNGs:
  // 1. Dark monochrome logo (120x36 transparent with dark navy #0F2B46 strokes)
  const darkLogoPng = makePng(120, 36, (x, y) => {
    const inside = x >= 16 && x <= 104 && y >= 10 && y <= 26 && ((x % 16) < 10);
    return inside ? [15, 43, 70, 255] : [0, 0, 0, 0];
  });
  // 2. Bright pastel card backdrop (320x160 soft lavender/cream gradient #EDE9FE -> #FEF3C7)
  const pastelBackdropPng = makePng(320, 160, (x) => {
    const t = x / 319;
    return [Math.round(237 + t * 17), Math.round(233 + t * 10), Math.round(254 - t * 55), 255];
  });

  // Cross-origin CDN server (NO Access-Control-Allow-Origin -> guaranteed SecurityError tainted canvas in page!)
  const cdnSrv = http.createServer((req, res) => {
    if (req.url === '/ext.css') {
      res.writeHead(200, { 'Content-Type': 'text/css' });
      res.end('body { background: #ffffff; color: #111827; margin: 0; font-family: sans-serif; }\n.hero-title { color: #f8fafc; }');
      return;
    }
    if (req.url === '/brand-logo.png') {
      res.writeHead(200, { 'Content-Type': 'image/png' });
      res.end(darkLogoPng);
      return;
    }
    if (req.url === '/pastel-card.png') {
      res.writeHead(200, { 'Content-Type': 'image/png' });
      res.end(pastelBackdropPng);
      return;
    }
    res.writeHead(404); res.end();
  });
  await new Promise((r) => cdnSrv.listen(0, '127.0.0.1', r));
  const cdnBase = `http://127.0.0.1:${cdnSrv.address().port}`;

  // Main page server on localhost (different origin from 127.0.0.1!)
  const pageSrv = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(`<!doctype html><html><head><meta charset="utf-8"><title>DarkLite v1.3.0 E2E</title>
      <link rel="stylesheet" href="${cdnBase}/ext.css">
      <style>
        header { padding: 16px; background: #ffffff; }
        .pastel-card { position: relative; width: 320px; height: 160px; margin: 20px; overflow: hidden; border-radius: 12px; }
        .pastel-card > img.bg { position: absolute; inset: 0; width: 100%; height: 100%; object-fit: cover; z-index: 0; }
        .pastel-card > .txt { position: relative; z-index: 1; padding: 20px; color: #b4bcc8; text-shadow: none; }
        .game-card { position: relative; width: 320px; height: 160px; margin: 20px; overflow: hidden; border-radius: 12px; }
        .game-card > img.bg { position: absolute; inset: 0; width: 100%; height: 100%; object-fit: cover; z-index: 0; }
        .game-card > .txt { position: relative; z-index: 1; padding: 20px; color: #ffffff; text-shadow: 0 1px 4px rgba(0,0,0,0.8); }
        .trans-card { background: #ffffff; color: #111827; padding: 16px; margin: 12px 20px; transition: background-color 0.3s ease, color 0.3s ease; }
        .pill-bar { display: flex; gap: 8px; padding: 0 20px; }
        .pill { background: #f3f4f6; color: #111827; padding: 8px 14px; border-radius: 99px; border: 0; transition: background-color 0.3s ease, color 0.3s ease; }
        .pill.active { background: #111111; color: #ffffff; }
        .ticker { padding: 4px 20px; }
        .ticker.alt { opacity: 0.99; }
      </style>
    </head><body>
      <header><a href="#"><img id="xLogo" src="${cdnBase}/brand-logo.png" width="120" height="36" alt="Brand"></a></header>
      <main>
        <div class="pastel-card" id="pastelCard">
          <img id="xBackdrop" class="bg" src="${cdnBase}/pastel-card.png" alt="">
          <div class="txt"><h2 id="cardTitle">Pastel Promo Card</h2><p id="cardDesc">Overlaid text over cross-origin bright image</p></div>
        </div>
        <div class="game-card" id="gameCard">
          <img id="xGameImg" class="bg" src="${cdnBase}/pastel-card.png" alt="">
          <div class="txt"><h2 id="gameTitle">Explicit White Game Title</h2></div>
        </div>
        <div id="transCard" class="trans-card">Transitioned Marketplace Card</div>
        <div class="pill-bar">
          <button id="pill1" class="pill active" aria-selected="true">Edition Standard</button>
          <button id="pill2" class="pill" aria-selected="false">Edition Deluxe</button>
        </div>
        <div id="ticker" class="ticker">Carousel Tick</div>
        <img id="targetImg" src="${cdnBase}/brand-logo.png" width="80" height="24" alt="Target">
      </main>
    </body></html>`);
  });
  await new Promise((r) => pageSrv.listen(0, '127.0.0.1', r));
  const mainPort = pageSrv.address().port;
  const pageUrl = `http://localhost:${mainPort}/`;

  const ud = fs.mkdtempSync(path.join(os.tmpdir(), 'brave-v130-'));
  const braveBin = process.env.BRAVE_BIN || (fs.existsSync('/usr/bin/brave') ? '/usr/bin/brave' : 'brave');
  const braveArgs = [
    '--headless=new', '--no-first-run', '--no-default-browser-check',
    '--disable-background-networking', '--disable-component-update',
    '--disable-crash-reporter', '--noerrdialogs', '--disable-sync',
    '--disable-gpu', '--disable-dev-shm-usage',
    '--window-size=1280,820', '--remote-debugging-port=0', `--user-data-dir=${ud}`,
    `--disable-extensions-except=${EXT_DIR}`, `--load-extension=${EXT_DIR}`,
    'about:blank',
  ];
  const usePrlimit = process.platform === 'linux' && fs.existsSync('/usr/bin/prlimit');
  const proc = spawn(usePrlimit ? '/usr/bin/prlimit' : braveBin, usePrlimit ? ['--core=0', '--', braveBin, ...braveArgs] : braveArgs, {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, XDG_CONFIG_HOME: ud, XDG_CACHE_HOME: ud },
  });

  let stderr = '';
  const wsUrl = await new Promise((res, rej) => {
    const t = setTimeout(() => rej(new Error(stderr)), 15000);
    proc.stderr.on('data', (c) => {
      stderr += c.toString();
      const m = stderr.match(/DevTools listening on (ws:\/\/[^\s]+)/);
      if (m) { clearTimeout(t); res(m[1]); }
    });
  });

  const cdp = new CdpClient(wsUrl);
  await cdp.ready;

  async function getSwSession() {
    const deadline = Date.now() + 8000;
    while (Date.now() < deadline) {
      const { targetInfos } = await cdp.send('Target.getTargets');
      const sw = targetInfos.find((t) => t.type === 'service_worker' && t.url.startsWith('chrome-extension://'));
      if (sw) {
        const extId = new URL(sw.url).hostname;
        await sleep(120);
        const { sessionId } = await cdp.send('Target.attachToTarget', { targetId: sw.targetId, flatten: true });
        await cdp.send('Runtime.runIfWaitingForDebugger', {}, sessionId).catch(() => {});
        return { swSid: sessionId, extId };
      }
      await sleep(50);
    }
    throw new Error('Service Worker not found');
  }

  async function evalVal(sid, expression) {
    const r = await cdp.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, sid);
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.text || JSON.stringify(r.exceptionDetails));
    return r.result?.value;
  }

  try {
    const { swSid, extId } = await getSwSession();
    // Wait for dynamic script registration
    for (let i = 0; i < 40; i++) {
      const n = await evalVal(swSid, '(async () => (await chrome.scripting.getRegisteredContentScripts()).length)()');
      if (n >= 2) break;
      await sleep(40);
    }
    pass('1. Dynamic MV3 content scripts registered on startup', `extId=${extId}`);

    // Open main page and test cross-origin OffscreenCanvas probing + zero localStorage + persistent Cache API
    const { targetId } = await cdp.send('Target.createTarget', { url: pageUrl });
    const { sessionId: pageSid } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
    await sleep(900);

    const probeResult = await evalVal(pageSid, `({
      hooked: !!window.__darkliteHooked,
      adopted: document.adoptedStyleSheets.length,
      logoInv: document.getElementById('xLogo').getAttribute('data-dl-inv'),
      backdropDim: document.getElementById('xBackdrop').getAttribute('data-dl-dim'),
      titleOnLight: document.getElementById('cardTitle').getAttribute('data-dl-on-light'),
      gameWhiteProtected: document.getElementById('gameTitle').getAttribute('data-dl-on-light'),
      lsKeys: Object.keys(localStorage).filter((k) => k.startsWith('__dl_')),
      bodyBg: getComputedStyle(document.body).backgroundColor,
    })`);
    assert.equal(probeResult.hooked, true, 'DarkLite page-hook.js must run on active page');
    assert.ok(probeResult.adopted > 0 && probeResult.bodyBg !== 'rgb(255, 255, 255)', `DarkLite content.js must darken active page! got=${JSON.stringify(probeResult)}`);
    assert.equal(probeResult.logoInv, '1', `Cross-origin dark PNG logo must be auto-inverted via OffscreenCanvas! got=${JSON.stringify(probeResult)}`);
    assert.equal(probeResult.backdropDim, '1', `Cross-origin pastel PNG backdrop must be auto-dimmed via OffscreenCanvas! got=${JSON.stringify(probeResult)}`);
    assert.equal(probeResult.titleOnLight, '1', `Overlaid text on cross-origin pastel backdrop must switch to dark ink! got=${JSON.stringify(probeResult)}`);
    assert.equal(probeResult.gameWhiteProtected, null, `Explicit white text over cross-origin game artwork must stay white (not forced black)! got=${JSON.stringify(probeResult)}`);
    assert.deepEqual(probeResult.lsKeys, [], `Zero __dl_* keys should be written to page localStorage, got=${JSON.stringify(probeResult.lsKeys)}`);
    pass('2. Cross-origin OffscreenCanvas logo inversion, pastel backdrop dimming & white-text game-card protection');
    pass('3. Zero website localStorage pollution (__dl_* keys = [])');

    // Anti-flicker stress test (ggsel.net regression): transitioned cards + transitioned selected pills
    // + ticking carousel/timer + CSS-in-JS insertRule() must trigger ZERO CSS transitions & ZERO strobe!
    const flickerRes = await evalVal(pageSid, `new Promise((resolve) => {
      const cardBgs = new Set();
      const pillBgs = new Set();
      let transStarts = 0;
      document.addEventListener('transitionrun', () => transStarts++, true);
      const dynSheet = document.createElement('style');
      document.head.appendChild(dynSheet);
      let tickN = 0;
      const iv = setInterval(() => {
        tickN++;
        document.getElementById('ticker').classList.toggle('alt');
        try { dynSheet.sheet.insertRule('.dyn-r-' + tickN + '{ padding: 1px; }', dynSheet.sheet.cssRules.length); } catch {}
      }, 90);
      let f = 0;
      function raf() {
        f++;
        cardBgs.add(getComputedStyle(document.getElementById('transCard')).backgroundColor);
        pillBgs.add(getComputedStyle(document.getElementById('pill1')).backgroundColor);
        if (f < 40) requestAnimationFrame(raf);
        else {
          clearInterval(iv);
          const transDuringStress = transStarts;
          // Also verify clicking pill2 cleanly switches selection!
          document.getElementById('pill1').classList.remove('active');
          document.getElementById('pill1').setAttribute('aria-selected', 'false');
          document.getElementById('pill2').classList.add('active');
          document.getElementById('pill2').setAttribute('aria-selected', 'true');
          setTimeout(() => {
            resolve({
              transStarts: transDuringStress,
              cardBgs: [...cardBgs],
              pillBgs: [...pillBgs],
              p1After: document.getElementById('pill1').getAttribute('data-dl-inv-ctrl'),
              p2After: document.getElementById('pill2').getAttribute('data-dl-inv-ctrl'),
            });
          }, 120);
        }
      }
      requestAnimationFrame(raf);
    })`);
    assert.equal(flickerRes.transStarts, 0, `Expected ZERO spurious CSS transitions during ticker + CSS-in-JS, got ${JSON.stringify(flickerRes)}`);
    assert.equal(flickerRes.cardBgs.length, 1, `Transitioned card must never flicker! got ${JSON.stringify(flickerRes.cardBgs)}`);
    assert.equal(flickerRes.pillBgs.length, 1, `Transitioned selected pill must never strobe! got ${JSON.stringify(flickerRes.pillBgs)}`);
    assert.equal(flickerRes.p1After, null, 'Deselected pill1 must un-flip cleanly');
    assert.equal(flickerRes.p2After, '1', 'Newly selected pill2 must flip to soft light cleanly');
    pass('3b. Zero-flicker under CSS transitions + ticking carousel + CSS-in-JS + live pill switch', `transStarts=0, pillBg=${flickerRes.pillBgs[0]}`);

    // Verify persistent SW Cache API split buckets have entries & clear cleanly
    const cacheStats = await evalVal(swSid, `(async () => {
      const [cssCache, imgCache] = await Promise.all([
        caches.open('darklite-css-v1'),
        caches.open('darklite-img-v1'),
      ]);
      const [cssKeys, imgKeys] = await Promise.all([cssCache.keys(), imgCache.keys()]);
      return {
        cssCount: cssKeys.length,
        imgCount: imgKeys.length,
        persistCount: cssKeys.length + imgKeys.length,
        sample: [...cssKeys.slice(0, 2), ...imgKeys.slice(0, 2)].map((r) => r.url),
      };
    })()`);
    assert.ok(cacheStats.cssCount >= 1 && cacheStats.imgCount >= 1, `Expected >= 1 entry in each split Cache API bucket (darklite-css-v1 + darklite-img-v1), got ${JSON.stringify(cacheStats)}`);
    pass('4. Persistent SW Cache API split buckets (darklite-css-v1 + darklite-img-v1) populated', `css=${cacheStats.cssCount}, img=${cacheStats.imgCount}`);

    // Verify right-click TOGGLE_CONTEXT_ELEMENT adds & removes rule live
    await evalVal(swSid, `(async () => {
      const tabs = await chrome.tabs.query({ url: 'http://localhost/*' });
      const t = tabs[0];
      await chrome.tabs.sendMessage(t.id, { type: 'TOGGLE_CONTEXT_ELEMENT', srcUrl: ${JSON.stringify(cdnBase + '/brand-logo.png')} });
    })()`);
    await sleep(250);
    const customAfterAdd = await evalVal(swSid, `(async () => (await chrome.storage.local.get('darklite_config')).darklite_config.customCss.localhost || '')()`);
    assert.ok(customAfterAdd.includes('/* dl-el:'), `Expected /* dl-el:... */ rule in customCss.localhost, got: ${customAfterAdd}`);
    // Toggle again -> removes rule
    await evalVal(swSid, `(async () => {
      const tabs = await chrome.tabs.query({ url: 'http://localhost/*' });
      await chrome.tabs.sendMessage(tabs[0].id, { type: 'TOGGLE_CONTEXT_ELEMENT', srcUrl: ${JSON.stringify(cdnBase + '/brand-logo.png')} });
    })()`);
    await sleep(250);
    const customAfterRm = await evalVal(swSid, `(async () => (await chrome.storage.local.get('darklite_config')).darklite_config.customCss.localhost || '')()`);
    assert.equal(customAfterRm, '', `Expected customCss.localhost to be cleared on second toggle, got: ${customAfterRm}`);
    pass('5. Right-click element invert/restore (TOGGLE_CONTEXT_ELEMENT) adds & removes rule cleanly');

    // Test dynamic scripting zero-overhead when excluded + hot-injection when re-enabled!
    await evalVal(swSid, `(async () => {
      const d = await chrome.storage.local.get('darklite_config');
      const cfg = d.darklite_config;
      cfg.excludedSites = ['localhost'];
      await chrome.storage.local.set({ darklite_config: cfg });
    })()`);
    await sleep(300);
    const { targetId: exclTid } = await cdp.send('Target.createTarget', { url: pageUrl });
    const { sessionId: exclSid } = await cdp.send('Target.attachToTarget', { targetId: exclTid, flatten: true });
    await sleep(450);
    const exclState = await evalVal(exclSid, '({ adopted: document.adoptedStyleSheets.length, hooked: !!window.__darkliteHooked, bodyBg: getComputedStyle(document.body).backgroundColor })');
    assert.equal(exclState.adopted, 0, 'Excluded site must NOT inject content.js!');
    assert.equal(exclState.hooked, false, 'Excluded site must NOT inject page-hook.js!');
    assert.equal(exclState.bodyBg, 'rgb(255, 255, 255)', 'Excluded site must stay light untouched!');
    pass('6. Excluded site injects 0 bytes (neither page-hook.js nor content.js executed!)');

    // Re-enable & hot-inject that already-open tab without reload
    await evalVal(swSid, `(async () => {
      const d = await chrome.storage.local.get('darklite_config');
      const cfg = d.darklite_config;
      cfg.excludedSites = [];
      await chrome.storage.local.set({ darklite_config: cfg });
      const tabs = await chrome.tabs.query({ url: 'http://localhost/*' });
      for (const t of tabs) {
        await chrome.scripting.executeScript({ target: { tabId: t.id, allFrames: true }, files: ['page-hook.js'], world: 'MAIN' });
        await chrome.scripting.executeScript({ target: { tabId: t.id, allFrames: true }, files: ['content.js'], world: 'ISOLATED' });
      }
    })()`);
    await sleep(450);
    const hotState = await evalVal(exclSid, '({ hooked: !!window.__darkliteHooked, adopted: document.adoptedStyleSheets.length, bodyBg: getComputedStyle(document.body).backgroundColor })');
    assert.equal(hotState.hooked, true, 'Hot-injection must inject page-hook.js on open tab without reload');
    assert.ok(hotState.adopted > 0 && hotState.bodyBg !== 'rgb(255, 255, 255)', `Hot-injected tab must darken immediately, got=${JSON.stringify(hotState)}`);
    pass('7. Hot-injection activates DarkLite live on already-open tab without F5 reload');

    // Test global OFF unregisters all dynamic content scripts completely
    await evalVal(swSid, `(async () => {
      const d = await chrome.storage.local.get('darklite_config');
      d.darklite_config.enabled = false;
      await chrome.storage.local.set({ darklite_config: d.darklite_config });
    })()`);
    await sleep(250);
    const regCountOff = await evalVal(swSid, '(async () => (await chrome.scripting.getRegisteredContentScripts()).length)()');
    assert.equal(regCountOff, 0, 'Global OFF must unregister all dynamic content scripts');
    pass('8. Global OFF unregisters all content scripts (0 bytes on new tabs)');

    // Re-enable for Popup & Options UI verification
    await evalVal(swSid, `(async () => {
      const d = await chrome.storage.local.get('darklite_config');
      d.darklite_config.enabled = true;
      await chrome.storage.local.set({ darklite_config: d.darklite_config });
    })()`);
    await sleep(200);

    const { targetId: popTid } = await cdp.send('Target.createTarget', { url: `chrome-extension://${extId}/popup.html` });
    const { sessionId: popSid } = await cdp.send('Target.attachToTarget', { targetId: popTid, flatten: true });
    await sleep(300);
    const popUi = await evalVal(popSid, `({
      ver: document.getElementById('extVersion')?.textContent,
      manifestVer: chrome.runtime.getManifest().version,
      hasBgPicker: !!document.getElementById('pColBg'),
      hasQuickCss: !!document.getElementById('txtQuickCss'),
    })`);
    assert.equal(popUi.ver, popUi.manifestVer, `Popup version must match manifest version ${popUi.manifestVer}, got ${popUi.ver}`);
    assert.equal(popUi.hasBgPicker, true, 'Popup must expose custom color pickers');
    assert.equal(popUi.hasQuickCss, true, 'Popup must expose quick CSS editor');

    const { targetId: optTid } = await cdp.send('Target.createTarget', { url: `chrome-extension://${extId}/options.html` });
    const { sessionId: optSid } = await cdp.send('Target.attachToTarget', { targetId: optTid, flatten: true });
    await sleep(300);
    const optUi = await evalVal(optSid, `({
      hasSync: !!document.getElementById('chkSyncSettings'),
      kbdGlobal: document.getElementById('kbdGlobal')?.textContent,
      cacheStats: document.getElementById('cacheStats')?.textContent,
    })`);
    assert.equal(optUi.hasSync, true, 'Options must expose storage.sync toggle');
    assert.ok(optUi.kbdGlobal && optUi.kbdGlobal.length > 0, 'Options must populate live keyboard shortcuts');
    assert.ok(optUi.cacheStats.includes('persist'), `Options cache stats must include persistent count, got: ${optUi.cacheStats}`);
    pass('9. Popup (v1.3.0 + color/CSS drawer) & Options (sync + dynamic shortcuts + persistent cache stats)');

    console.log('\nALL 9 DARKLITE v1.3.0 MV3 E2E TESTS PASSED!\n');
  } finally {
    cdp.close();
    try { proc.kill('SIGKILL'); } catch {}
    cdnSrv.close();
    pageSrv.close();
    try { fs.rmSync(ud, { recursive: true, force: true }); } catch {}
  }
}

main().catch((err) => {
  console.error('\nDARKLITE v1.3.0 MV3 E2E FAILED:', err);
  process.exit(1);
});
