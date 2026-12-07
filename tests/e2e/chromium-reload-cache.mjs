#!/usr/bin/env node
/**
 * Real Chromium (Brave) MV3 E2E regression test for DarkLite v1.1.9:
 * Verifies ZERO white flash & valid cross-origin variable caching across:
 *   1. Initial navigation to page1 with cross-origin CSS containing `--` comments & non-color vars (`hv` must be `false`!)
 *   2. Real `Page.reload` (F5) on page1 (warm cache hit, zero white flash)
 *   3. Real `<a href="/page2.html">` link click to split cross-origin `tokens.css` (defines `--page-bg`, `--card-bg`) + `app.css` (uses `var(--page-bg)`)
 *   4. Real `Page.reload` (F5) on page2 (cached `app.css` MUST re-register demanded vars in `varGraph` so `tokens.css` recompile never wipes `varSheet` to white!)
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '../..');
const EXT_DIR = path.join(ROOT, 'dist', 'chromium');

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

async function main() {
  const pass = (name, detail = '') => console.log(`  \x1b[32m✔\x1b[0m ${name}${detail ? ` — ${detail}` : ''}`);
  console.log('\nRunning Chromium MV3 Link-Click + F5 Reload + Split Cross-Origin Var Cache E2E...');

  let resolveNav = null;
  const cdn = http.createServer((req, res) => {
    if (req.url === '/tokens.css') {
      setTimeout(() => {
        res.writeHead(200, { 'Content-Type': 'text/css' });
        res.end('/* ---- design tokens ---- */\n:root { --font-sans: system-ui; --page-bg: #ffffff; --card-bg: #f8fafc; --ink: #111827; }');
      }, 90);
      return;
    }
    if (req.url === '/app.css') {
      setTimeout(() => {
        res.writeHead(200, { 'Content-Type': 'text/css' });
        res.end('/* ---- app bundle ---- */\nhtml, body { background-color: var(--page-bg, #ffffff); color: var(--ink, #111827); margin: 0; }\n.card { background-color: var(--card-bg, #ffffff); color: var(--ink, #111827); padding: 24px; }');
      }, 140);
      return;
    }
    if (req.url === '/no-color-vars.css') {
      setTimeout(() => {
        res.writeHead(200, { 'Content-Type': 'text/css' });
        res.end('/* ---- spacing only ---- */\n:root { --sp-1: 4px; --sp-2: 8px; }\nbody { background-color: #ffffff; color: #111111; }\n.card { background-color: #ffffff; padding: var(--sp-2); }');
      }, 120);
      return;
    }
    res.writeHead(404); res.end();
  });
  await new Promise((r) => cdn.listen(0, '127.0.0.1', r));
  const cdnBase = `http://127.0.0.1:${cdn.address().port}`;

  const pageHtml = (title, nextHref, cssLinks) => `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title>
  <script>
    window.__tl = [];
    (function() {
      function parseRgb(s) {
        if (!s || s === 'transparent') return [255,255,255,0];
        var m = s.match(/rgba?\\((\\d+)[,\\s]+(\\d+)[,\\s]+(\\d+)(?:[,\\s/]+([\\d.]+))?\\)/i);
        return m ? [+m[1],+m[2],+m[3],m[4]===undefined?1:+m[4]] : [255,255,255,0];
      }
      function lum(r,g,b){var f=v=>{v/=255;return v<=0.03928?v/12.92:Math.pow((v+0.055)/1.055,2.4);};return 0.2126*f(r)+0.7152*f(g)+0.0722*f(b);}
      function rec(phase) {
        var rcs = getComputedStyle(document.documentElement);
        var bcs = document.body ? getComputedStyle(document.body) : null;
        var rc = parseRgb(rcs.backgroundColor), bc = bcs ? parseRgb(bcs.backgroundColor) : [0,0,0,0];
        var eff = [255,255,255];
        if (rc[3] > 0.5) eff = [rc[0],rc[1],rc[2]];
        if (bc[3] > 0.5) eff = [bc[0],bc[1],bc[2]];
        var maxL = lum(eff[0],eff[1],eff[2]);
        var card = document.getElementById('card');
        if (card) {
          var cc = parseRgb(getComputedStyle(card).backgroundColor);
          if (cc[3] > 0.5) maxL = Math.max(maxL, lum(cc[0],cc[1],cc[2]));
        }
        window.__tl.push({
          phase, t: Math.round(performance.now()),
          maxLum: +maxL.toFixed(4), rootBg: rcs.backgroundColor, bodyBg: bcs ? bcs.backgroundColor : null,
          cardBg: card ? getComputedStyle(card).backgroundColor : null,
          adopted: document.adoptedStyleSheets.length,
          xcRaw: sessionStorage.getItem('__dl_xc_v2__'),
        });
      }
      rec('head-start');
      var iv = setInterval(() => rec('poll'), 18);
      var f = 0; (function rf(){ rec('raf-'+(++f)); if (f < 22) requestAnimationFrame(rf); })();
      document.addEventListener('DOMContentLoaded', () => rec('dcl'));
      window.addEventListener('load', () => {
        rec('load');
        setTimeout(() => {
          clearInterval(iv);
          rec('settled');
          fetch('/__nav_report', { method: 'POST', body: JSON.stringify({ title: ${JSON.stringify(title)}, timeline: window.__tl }) });
        }, 480);
      });
    })();
  </script>
  ${cssLinks}
  </head><body><div id="card" class="card"><h1>${title}</h1><a id="nextLink" href="${nextHref}">Next</a></div></body></html>`;

  const mainSrv = http.createServer((req, res) => {
    const p = (req.url || '/').split('?')[0];
    if (req.method === 'POST' && p === '/__nav_report') {
      let b = ''; req.on('data', c => b += c); req.on('end', () => { res.end('ok'); resolveNav?.(JSON.parse(b)); });
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/html' });
    if (p === '/page1.html') {
      res.end(pageHtml('Page 1 (non-color -- vars)', '/page2.html', `<link rel="stylesheet" href="${cdnBase}/no-color-vars.css">`));
    } else if (p === '/page2.html') {
      res.end(pageHtml('Page 2 (tokens+app)', '/page1.html', `<link rel="stylesheet" href="${cdnBase}/tokens.css"><link rel="stylesheet" href="${cdnBase}/app.css">`));
    } else {
      res.end('ok');
    }
  });
  await new Promise((r) => mainSrv.listen(0, '127.0.0.1', r));
  const baseUrl = `http://127.0.0.1:${mainSrv.address().port}`;

  const ud = fs.mkdtempSync(path.join(os.tmpdir(), 'brave-reload-v119-'));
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
  // Wait briefly on fresh temp profile until MV3 extension Service Worker finishes dynamic script registration
  // (on real user profiles `persistAcrossSessions: true` already persists registration across restarts!)
  const swDeadline = Date.now() + 8000;
  while (Date.now() < swDeadline) {
    const { targetInfos } = await cdp.send('Target.getTargets');
    const sw = targetInfos.find((t) => t.type === 'service_worker' && t.url.startsWith('chrome-extension://'));
    if (sw) {
      await new Promise((r) => setTimeout(r, 120));
      const { sessionId: swSid } = await cdp.send('Target.attachToTarget', { targetId: sw.targetId, flatten: true });
      await cdp.send('Runtime.runIfWaitingForDebugger', {}, swSid).catch(() => {});
      const evalRes = await cdp.send('Runtime.evaluate', {
        expression: '(async () => (await chrome.scripting.getRegisteredContentScripts()).length)()',
        awaitPromise: true,
        returnByValue: true,
      }, swSid).catch(() => null);
      await cdp.send('Target.detachFromTarget', { sessionId: swSid }).catch(() => {});
      if (evalRes?.result?.value >= 2) break;
    }
    await new Promise((r) => setTimeout(r, 50));
  }
  let count = 0;
  try {
    const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' });
    const { sessionId: sid } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
    await cdp.send('Page.enable', {}, sid);
    await cdp.send('Runtime.enable', {}, sid);

    const waitNav = () => new Promise((r, rej) => { resolveNav = r; setTimeout(() => rej(new Error('nav timeout')), 15000); });
    const checkZeroFlash = (label, data) => {
      const peak = data.timeline.reduce((a, b) => (b.maxLum > a.maxLum ? b : a), { maxLum: 0 });
      const last = data.timeline[data.timeline.length - 1];
      assert.ok(peak.maxLum < 0.12, `${label} flashed white! peak=${JSON.stringify(peak)}`);
      assert.ok(last.maxLum < 0.06, `${label} settled bright! settled=${JSON.stringify(last)}`);
      const xc = JSON.parse(last.xcRaw || '{}');
      return { peak, last, xc };
    };

    // 1. Initial nav page1 (non-color -- vars -> must cache with hv: false!)
    let p = waitNav();
    await cdp.send('Page.navigate', { url: `${baseUrl}/page1.html` }, sid);
    const r1 = checkZeroFlash('Initial nav page1', await p);
    const noColorEntry = Object.entries(r1.xc).find(([k]) => k.includes('/no-color-vars.css'));
    assert.ok(noColorEntry, 'Expected /no-color-vars.css in __dl_xc_v2__');
    assert.equal(noColorEntry[1].hv, false, `Non-color -- CSS must cache with hv=false, got ${JSON.stringify(noColorEntry[1])}`);
    pass('1. Initial nav page1 (non-color -- CSS cached with hv=false)', `peakLum=${r1.peak.maxLum}`);
    count++;

    // 2. Real F5 reload page1
    p = waitNav();
    await cdp.send('Page.reload', {}, sid);
    const r2 = checkZeroFlash('F5 reload page1', await p);
    pass('2. Real F5 reload page1 (0-flash warm cache hit)', `peakLum=${r2.peak.maxLum}`);
    count++;

    // 3. Real <a> link click -> page2 (split cross-origin tokens.css + app.css)
    p = waitNav();
    await cdp.send('Runtime.evaluate', { expression: 'document.getElementById("nextLink").click()' }, sid);
    const r3 = checkZeroFlash('Link click -> page2', await p);
    pass('3. Real <a> link click -> page2 (split tokens.css + app.css)', `peakLum=${r3.peak.maxLum}`);
    count++;

    // 4. Real F5 reload page2 (cached app.css must re-register var uses so tokens.css recompile preserves varSheet!)
    p = waitNav();
    await cdp.send('Page.reload', {}, sid);
    const r4 = checkZeroFlash('F5 reload page2', await p);
    const tokEntry = Object.entries(r4.xc).find(([k]) => k.includes('/tokens.css'));
    assert.ok(tokEntry && tokEntry[1].v && tokEntry[1].v.includes('--_dl-'), `tokens.css cached vars wiped on reload: ${JSON.stringify(tokEntry)}`);
    pass('4. Real F5 reload page2 (split cross-origin vars preserved, 0 flash)', `peakLum=${r4.peak.maxLum}, bodyBg=${r4.last.bodyBg}, cardBg=${r4.last.cardBg}`);
    count++;

    console.log(`\n\x1b[32mALL ${count} CHROMIUM RELOAD & SPLIT-VAR CACHE E2E TESTS PASSED!\x1b[0m\n`);
  } finally {
    cdp.close();
    proc.kill('SIGTERM');
    await new Promise((r) => setTimeout(r, 200));
    try { proc.kill('SIGKILL'); } catch {}
    fs.rmSync(ud, { recursive: true, force: true });
    await Promise.all([new Promise(r => mainSrv.close(r)), new Promise(r => cdn.close(r))]);
  }
}

main().catch((e) => {
  console.error('\n\x1b[31mCHROMIUM RELOAD CACHE E2E FAILED:\x1b[0m', e);
  process.exit(1);
});
