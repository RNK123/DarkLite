#!/usr/bin/env node
/**
 * Real Firefox 160 (Gecko / Stylo) E2E test suite + Firefox MV3 .xpi package validator.
 * Runs the real `dist/firefox/` MV3 extension bundles (`page-hook.js`, `early-curtain.js`, `content.js`) inside headless Firefox 160 across 6 fixtures,
 * captures a genuine Gecko screenshot (`firefox-news-portal-dark.png`), collects computed-style
 * assertions over a local loopback HTTP beacon, and strictly validates `dist/darklite-firefox.xpi`.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { ensureFixtureImages } from '../fixtures/server.mjs';
import { FIREFOX_BIN, loadFirefoxExtBundles, serveFirefoxExtBundle, buildFirefoxExtHeadHtml } from './ff-ext-shim.mjs';
import { parseColor } from '../../src/core/color-parse.js';
import { relativeLuminance } from '../../src/core/color-math.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '../..');
const FIX_DIR = path.join(ROOT, 'tests', 'fixtures');
const FF_DIR = path.join(ROOT, 'dist', 'firefox');
const FF_XPI = path.join(ROOT, 'dist', 'darklite-firefox.xpi');
const EXT_BUNDLES = loadFirefoxExtBundles();
const SHOT_DIR = path.join(__dirname, 'screenshots');
fs.mkdirSync(SHOT_DIR, { recursive: true });

function lumOf(str) {
  const p = parseColor(str);
  if (!p) throw new Error(`Unparseable Gecko computed color: ${JSON.stringify(str)}`);
  return { r: p[0], g: p[1], b: p[2], a: p[3], lum: relativeLuminance(p[0], p[1], p[2]) };
}

function contrast(a, b) {
  return (Math.max(a.lum, b.lum) + 0.05) / (Math.min(a.lum, b.lum) + 0.05);
}

function validateFirefoxXpi() {
  assert.ok(fs.existsSync(FF_XPI), 'dist/darklite-firefox.xpi must exist');
  const manifest = JSON.parse(fs.readFileSync(path.join(FF_DIR, 'manifest.json'), 'utf8'));
  assert.equal(manifest.manifest_version, 3);
  assert.ok(manifest.browser_specific_settings?.gecko?.id, 'gecko.id required');
  assert.ok(manifest.browser_specific_settings?.gecko?.strict_min_version, 'gecko.strict_min_version required');
  assert.ok(Array.isArray(manifest.background?.scripts) && manifest.background.scripts.includes('background.js'),
    'Firefox MV3 uses background.scripts (not service_worker)');
  assert.equal(manifest.background.service_worker, undefined, 'Must not set background.service_worker on Firefox manifest');
  assert.ok(manifest.permissions.includes('scripting'), 'Firefox MV3 manifest requires scripting permission for dynamic content script registration');
  assert.ok(manifest.permissions.includes('contextMenus'), 'Firefox MV3 manifest requires contextMenus permission');
  assert.equal(manifest.content_scripts, undefined, 'Content scripts are dynamically registered via scripting.registerContentScripts (zero overhead on excluded sites)');

  // Verify every single file referenced by manifest exists inside the .xpi archive
  const entries = JSON.parse(execFileSync('python3', [
    '-c',
    'import json,sys,zipfile; z=zipfile.ZipFile(sys.argv[1]); print(json.dumps(z.namelist())); assert z.testzip() is None',
    FF_XPI,
  ], { encoding: 'utf8' }));
  const set = new Set(entries);
  for (const req of [
    'manifest.json', 'background.js', 'early-curtain.js', 'content.js', 'page-hook.js',
    'popup.html', 'popup.css', 'popup.js',
    'options.html', 'options.css', 'options.js',
    '_locales/fr/messages.json', '_locales/en/messages.json',
    'icons/icon-16.png', 'icons/icon-32.png', 'icons/icon-48.png', 'icons/icon-128.png',
    'icons/icon-off-16.png', 'icons/icon-off-32.png', 'icons/icon-off-48.png', 'icons/icon-off-128.png',
  ]) {
    assert.ok(set.has(req), `Missing ${req} inside darklite-firefox.xpi`);
  }
  // Confirm zero unsafe bare `chrome.` assumptions (all scripts normalize `browser ?? chrome`)
  for (const js of ['background.js', 'content.js', 'popup.js', 'options.js']) {
    const code = fs.readFileSync(path.join(FF_DIR, js), 'utf8');
    assert.ok(code.includes('typeof browser'), `${js} must feature-detect Firefox browser namespace`);
  }
}

function buildProbeSnippet(slug) {
  return `<script>
window.addEventListener('load', () => {
  const delay = ${slug === 'spa-shadow-dom' ? 420 : slug === 'news-portal' ? 420 : 250};
  setTimeout(() => {
    try {
      const slug = ${JSON.stringify(slug)};
      const st = window.__darklite ? window.__darklite.getState() : null;
      let data = { slug, state: st, ua: navigator.userAgent };
      if (slug === 'news-portal') {
        const g = (id) => {
          const s = getComputedStyle(id === 'body' ? document.body : document.getElementById(id));
          return { bg: s.backgroundColor, fg: s.color, filter: s.filter };
        };
        data.beforeRestore = {
          body: g('body'),
          sidePanel: g('sidePanel'),
          darkFooter: g('darkFooter'),
          classicLink: g('classicLink'),
          inlinePara: g('inlinePara'),
          calloutWarn: g('calloutWarn'),
          btnPrimary: g('btnPrimary'),
          btnYellow: g('btnYellow'),
          resetBox: g('resetCascadeBox'),
          heroPhoto: g('heroPhoto'),
          brandFill: document.getElementById('brandPath').getAttribute('fill'),
          monoInv: document.getElementById('monoLogoImg').getAttribute('data-dl-inv'),
          pngInv: document.getElementById('pngLogoImg').getAttribute('data-dl-inv'),
          legacyRowBg: getComputedStyle(document.getElementById('legacyRow')).backgroundColor,
          extraStyleNodes: document.querySelectorAll('style[data-darklite]').length,
        };
        window.__darklite.disable();
        data.afterRestore = {
          bodyBg: getComputedStyle(document.body).backgroundColor,
          inlineBg: getComputedStyle(document.getElementById('inlinePara')).backgroundColor,
          inlineFg: getComputedStyle(document.getElementById('inlinePara')).color,
          brandFill: document.getElementById('brandPath').getAttribute('fill'),
          monoInv: document.getElementById('monoLogoImg').getAttribute('data-dl-inv'),
          pngInv: document.getElementById('pngLogoImg').getAttribute('data-dl-inv'),
          adopted: document.adoptedStyleSheets.length,
        };
      } else if (slug === 'tailwind-shadcn') {
        const g = (id) => {
          const s = getComputedStyle(id === 'body' ? document.body : document.getElementById(id));
          return { bg: s.backgroundColor, fg: s.color };
        };
        data.tw = {
          body: g('body'), twCard: g('twCard'), mutedBox: g('mutedBox'),
          shCard: g('shCard'), okCard: g('okCard'), okLink: g('okLink'),
          okTripletCard: g('okTripletCard'), p3Badge: g('p3Badge'),
        };
      } else if (slug === 'spa-shadow-dom') {
        const cards = Array.from(document.querySelectorAll('comment-card'));
        const s0 = cards[1].shadowRoot.adoptedStyleSheets;
        const s1 = cards[2].shadowRoot.adoptedStyleSheets;
        data.spa = {
          count: cards.length,
          card0Bg: getComputedStyle(cards[0].shadowRoot.querySelector('.card')).backgroundColor,
          lateBg: getComputedStyle(document.getElementById('lateCard').shadowRoot.querySelector('.card')).backgroundColor,
          emoBg: getComputedStyle(document.getElementById('emotionBanner')).backgroundColor,
          sharedObj: s0.length > 0 && s1.length > 0 && s0[s0.length - 1] === s1[s1.length - 1],
          reused: st.metrics.shadowSheetsReused,
        };
      } else if (slug === 'already-dark') {
        data.ad = {
          status: st.status,
          bodyBg: getComputedStyle(document.body).backgroundColor,
          linkFg: getComputedStyle(document.querySelector('a')).color,
        };
        document.getElementById('toggleThemeBtn').click();
        setTimeout(() => {
          data.adSwitched = {
            active: window.__darklite.getState().active,
            bodyBg: getComputedStyle(document.body).backgroundColor,
          };
          fetch('/__report', { method: 'POST', body: JSON.stringify(data) });
        }, 320);
        return;
      } else if (slug === 'dark-hero-light-page') {
        data.dh = {
          heroBg: getComputedStyle(document.getElementById('hero')).backgroundColor,
          mainBg: getComputedStyle(document.getElementById('mainContent')).backgroundColor,
        };
      } else if (slug === 'bare-html') {
        data.bh = {
          bodyBg: getComputedStyle(document.body).backgroundColor,
          bodyFg: getComputedStyle(document.body).color,
          inpBg: getComputedStyle(document.getElementById('bareInput')).backgroundColor,
          mathFilter: getComputedStyle(document.getElementById('mathImg')).filter,
          stateActive: !!(st && st.active),
        };
      }
      fetch('/__report', { method: 'POST', body: JSON.stringify(data) });
    } catch (err) {
      fetch('/__report', { method: 'POST', body: JSON.stringify({ slug: ${JSON.stringify(slug)}, error: String(err && err.stack || err) }) });
    }
  }, delay);
});
</script>`;
}

async function runFirefoxPage(profileDir, url, waitReport, timeoutMs = 18000) {
  const proc = spawn(FIREFOX_BIN, [
    '--headless', '--no-remote', '--profile', profileDir,
    '--window-size=1280,820', url,
  ], { stdio: 'ignore' });
  try {
    return await Promise.race([
      waitReport,
      new Promise((_, rej) => setTimeout(() => rej(new Error(`Firefox probe timeout for ${url}`)), timeoutMs)),
    ]);
  } finally {
    proc.kill('SIGTERM');
    await new Promise((r) => setTimeout(r, 200));
    try { proc.kill('SIGKILL'); } catch {}
  }
}

async function main() {
  ensureFixtureImages();
  const pass = (name, detail = '') => console.log(`  \x1b[32m✔\x1b[0m ${name}${detail ? ` — ${detail}` : ''}`);
  let count = 0;

  console.log('\nRunning real Firefox 160 (Gecko / Stylo) E2E tests + MV3 .xpi validation...');

  validateFirefoxXpi();
  pass('Validated Firefox MV3 manifest & darklite-firefox.xpi ZIP integrity');
  count++;

  let pendingResolve = null;
  const server = http.createServer((req, res) => {
    const [urlPath, qs] = (req.url || '/').split('?');
    if (req.method === 'POST' && urlPath === '/__report') {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        res.writeHead(200);
        res.end('ok');
        if (pendingResolve) {
          const fn = pendingResolve;
          pendingResolve = null;
          fn(JSON.parse(body));
        }
      });
      return;
    }
    if (serveFirefoxExtBundle(urlPath, res, EXT_BUNDLES)) return;
    if (urlPath === '/sample-photo.png' || urlPath === '/dark-logo.png') {
      res.writeHead(200, { 'Content-Type': 'image/png' });
      res.end(fs.readFileSync(path.join(FIX_DIR, path.basename(urlPath))));
      return;
    }
    const slug = path.basename(urlPath, '.html');
    const fp = path.join(FIX_DIR, `${slug}.html`);
    if (fs.existsSync(fp)) {
      let html = fs.readFileSync(fp, 'utf8');
      // Inject Firefox MV3 extension scripts at document-start (top of <head>)
      html = html.replace(/<head>/i, `<head>${buildFirefoxExtHeadHtml()}`);
      if (qs && qs.includes('probe=1')) {
        html = html.replace(/<\/body>/i, buildProbeSnippet(slug) + '</body>');
      }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(html);
      return;
    }
    res.writeHead(404);
    res.end('not found');
  });

  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'darklite-ff-'));

  try {
    // 1. Capture genuine Gecko 160 screenshot of news-portal.html darkened by DarkLite (async spawn so HTTP server stays responsive!)
    const shotPath = path.join(SHOT_DIR, 'firefox-news-portal-dark.png');
    await new Promise((resolve, reject) => {
      const p = spawn(FIREFOX_BIN, [
        '--headless', '--no-remote', '--profile', profileDir,
        '--window-size=1280,820', '--screenshot', shotPath,
        `${baseUrl}/news-portal.html`,
      ], { stdio: 'ignore' });
      const timer = setTimeout(() => { p.kill('SIGKILL'); reject(new Error('Firefox screenshot timeout')); }, 35000);
      p.on('exit', (code) => {
        clearTimeout(timer);
        if (code === 0) resolve();
        else reject(new Error(`Firefox screenshot exited with ${code}`));
      });
    });
    assert.ok(fs.existsSync(shotPath) && fs.statSync(shotPath).size > 5000, 'Firefox screenshot missing/empty');
    pass('Captured real Firefox 160 WebRender/SWGL screenshot', path.basename(shotPath));
    count++;

    const probe = (slug) => {
      const p = new Promise((r) => { pendingResolve = r; });
      return runFirefoxPage(profileDir, `${baseUrl}/${slug}.html?probe=1`, p);
    };

    // 2. news-portal.html + exact restore
    const np = await probe('news-portal');
    assert.ok(!np.error, np.error);
    assert.ok(np.ua.includes('Firefox/'), `Expected Firefox UA, got ${np.ua}`);
    const b = np.beforeRestore;
    assert.equal(b.extraStyleNodes, 0, 'Gecko uses adoptedStyleSheets (0 <style> DOM nodes)');
    assert.ok(lumOf(b.body.bg).lum < 0.03, `Gecko body dark: ${b.body.bg}`);
    assert.ok(lumOf(b.sidePanel.bg).lum > lumOf(b.body.bg).lum, 'Gecko elevation preserved');
    assert.ok(lumOf(b.darkFooter.bg).lum < 0.06, 'Gecko dark footer stayed dark');
    assert.ok(contrast(lumOf(b.body.bg), lumOf(b.classicLink.fg)) >= 4.5, 'Gecko link contrast');
    assert.ok(contrast(lumOf(b.calloutWarn.bg), lumOf(b.calloutWarn.fg)) >= 4.5, 'Gecko amber callout contrast');
    assert.ok(contrast(lumOf(b.btnPrimary.bg), lumOf(b.btnPrimary.fg)) >= 4.5, 'Gecko primary btn contrast');
    assert.ok(contrast(lumOf(b.btnYellow.bg), lumOf(b.btnYellow.fg)) >= 4.4, 'Gecko yellow btn contrast');
    assert.equal(lumOf(b.resetBox.bg).a, 0, `Gecko cascade reset .plain stays transparent: ${b.resetBox.bg}`);
    assert.equal(b.heroPhoto.filter, 'none', 'Gecko photo untouched');
    assert.notEqual(b.brandFill.toLowerCase(), '#000000', 'Gecko inline SVG lightened');
    assert.equal(b.monoInv, '1', 'Gecko SVG data-URI logo inverted');
    assert.equal(b.pngInv, '1', 'Gecko PNG logo inverted');
    assert.ok(lumOf(b.legacyRowBg).lum < 0.03, 'Gecko legacy bgcolor row darkened');
    assert.ok(lumOf(b.inlinePara.bg).lum < 0.03, 'Gecko inline style darkened');
    pass('Gecko news-portal.html dynamic darkening', `${np.state.metrics.initMs} ms, ${np.state.metrics.rulesRewritten}/${np.state.metrics.rulesScanned} rules`);
    count++;

    const a = np.afterRestore;
    assert.equal(a.bodyBg, 'rgb(255, 255, 255)');
    assert.equal(a.inlineBg, 'rgb(255, 255, 255)');
    assert.equal(a.inlineFg, 'rgb(34, 34, 34)');
    assert.equal(a.brandFill, '#000000');
    assert.equal(a.monoInv, null);
    assert.equal(a.pngInv, null);
    assert.equal(a.adopted, 0);
    pass('Gecko exact non-destructive DOM restore on disable');
    count++;

    // 3. tailwind-shadcn.html (Stylo CSSOM test!)
    const tw = await probe('tailwind-shadcn');
    assert.ok(!tw.error, tw.error);
    assert.ok(lumOf(tw.tw.body.bg).lum < 0.03, `Gecko shadcn body: ${tw.tw.body.bg}`);
    assert.ok(lumOf(tw.tw.twCard.bg).lum < 0.05, `Gecko twCard: ${tw.tw.twCard.bg}`);
    assert.ok(lumOf(tw.tw.mutedBox.bg).lum < 0.06, `Gecko mutedBox: ${tw.tw.mutedBox.bg}`);
    assert.ok(lumOf(tw.tw.shCard.bg).lum < 0.05, `Gecko shCard pending-sub var(): ${tw.tw.shCard.bg}`);
    assert.ok(lumOf(tw.tw.okCard.bg).lum < 0.05, `Gecko okCard: ${tw.tw.okCard.bg}`);
    assert.ok(contrast(lumOf(tw.tw.okCard.bg), lumOf(tw.tw.okLink.fg)) >= 4.5, 'Gecko okLink contrast');
    assert.ok(lumOf(tw.tw.okTripletCard.bg).lum < 0.05, `Gecko okTriplet: ${tw.tw.okTripletCard.bg}`);
    assert.ok(lumOf(tw.tw.p3Badge.bg).lum < 0.12, `Gecko display-p3: ${tw.tw.p3Badge.bg}`);
    pass('Gecko tailwind-shadcn.html (Stylo CSSOM triplets, @layer, pending var(), display-p3)');
    count++;

    // 4. spa-shadow-dom.html (201 shadow roots deduplicated + insertRule hook!)
    const spa = await probe('spa-shadow-dom');
    assert.ok(!spa.error, spa.error);
    assert.equal(spa.spa.count, 201);
    assert.ok(lumOf(spa.spa.card0Bg).lum < 0.05, `Gecko card0: ${spa.spa.card0Bg}`);
    assert.ok(lumOf(spa.spa.lateBg).lum < 0.05, `Gecko lateCard: ${spa.spa.lateBg}`);
    assert.ok(lumOf(spa.spa.emoBg).lum < 0.12, `Gecko insertRule banner: ${spa.spa.emoBg}`);
    assert.equal(spa.spa.sharedObj, true, 'Gecko shadow roots share exact same CSSStyleSheet instance');
    assert.ok(spa.spa.reused >= 198, `Gecko shadow reuse: ${spa.spa.reused}`);
    pass('Gecko spa-shadow-dom.html (201 shadow roots deduplicated + insertRule())', `reused=${spa.spa.reused}`);
    count++;

    // 5. already-dark.html auto-pause + live theme switch
    const ad = await probe('already-dark');
    assert.ok(!ad.error, ad.error);
    assert.equal(ad.ad.status, 'paused-native-dark');
    assert.equal(ad.ad.bodyBg, 'rgb(13, 17, 23)');
    assert.equal(ad.ad.linkFg, 'rgb(88, 166, 255)');
    assert.equal(ad.adSwitched.active, true, 'Gecko auto-engages on site switch to light');
    assert.ok(lumOf(ad.adSwitched.bodyBg).lum < 0.04, `Gecko switched bg: ${ad.adSwitched.bodyBg}`);
    pass('Gecko already-dark.html auto-paused + auto-engaged on live theme switch');
    count++;

    // 6. dark-hero-light-page.html
    const dh = await probe('dark-hero-light-page');
    assert.ok(!dh.error, dh.error);
    assert.ok(lumOf(dh.dh.mainBg).lum < 0.03);
    assert.ok(lumOf(dh.dh.heroBg).lum < 0.06);
    pass('Gecko dark-hero-light-page.html (no false-positive native-dark skip)');
    count++;

    // 7. bare-html.html + math SVG inversion + MV3 GET_STATE telemetry
    const bh = await probe('bare-html');
    assert.ok(!bh.error, bh.error);
    assert.ok(lumOf(bh.bh.bodyBg).lum < 0.03);
    assert.ok(lumOf(bh.bh.bodyFg).lum > 0.70);
    assert.ok(lumOf(bh.bh.inpBg).lum < 0.06);
    assert.ok(bh.bh.mathFilter.includes('invert('));
    assert.equal(bh.bh.stateActive, true, 'MV3 GET_STATE reports active');
    pass('Gecko bare-html.html + math SVG inversion + MV3 GET_STATE telemetry');
    count++;

    console.log(`\n\x1b[32mALL ${count} FIREFOX 160 (GECKO / STYLO) E2E TESTS PASSED!\x1b[0m\n`);
  } finally {
    await new Promise((r) => server.close(r));
    fs.rmSync(profileDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error('\n\x1b[31mFIREFOX E2E FAILED:\x1b[0m', err);
  process.exit(1);
});
