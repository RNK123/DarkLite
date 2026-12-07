#!/usr/bin/env node
/**
 * Real Firefox 160 (Gecko / Stylo) E2E + Visual Regression Suite for DarkLite v1.1.5:
 * Verifies ALL 15 dark hamburger / UI icon patterns inside dark buttons stay clearly visible:
 *   1. CSS 3-bar <span>s (#181818)
 *   2. CSS stacked box-shadow bars (#111111)
 *   3. CSS mask-image / -webkit-mask-image + dark background-color
 *   4. Inline <svg> with dark <rect fill="#181818"> bars
 *   5. Inline <svg> with default-black <rect> bars (no fill attr)
 *   6. Inline <svg><use href="#..."/></svg> hidden local sprite sheet
 *   7. Same-origin non-logo <img src="/icons/menu.svg"> and <img src="/icons/burger.png">
 *   8. CSS fill:#111111 icon & data:image/svg+xml with implicit default-black <path>
 *   9. Inline-styled 2px bars & inline mask-image icon
 *  10. Multi-rule / Tailwind-split 3-bar <span>s (NO inline style, height & bg in separate rules)
 *  11. Multi-rule ::before / ::after hamburger bars (split across separate rules)
 *  12. Multi-rule mask-image + separate .tw-bg-black rule
 *  13. Cross-origin <img src="http://127.0.0.1:<cdn>/menu.svg"> WITHOUT CORS (real canvas SecurityError -> fetchCss rescue!)
 *  14. External cross-origin CSS background-image: url("http://127.0.0.1:<cdn>/burger.svg")
 *  15. Inline <svg> with internal <style>.a{fill:#181818}</style> + external cross-origin sprite <use href=".../sprites.svg#burger">
 * AND verifies preservation:
 *   - Full-width dark banner stays dark
 *   - Light-surface button (yellow CTA) keeps its black bars DARK (lum < 0.15)
 *   - Colorful cross-origin .svg icon, colorful mini-icon, country flag, circular avatar & photo are NEVER inverted
 *   - Exact non-destructive DOM restore on disable()
 *   - Real Firefox 160 Light vs Dark screenshots + Pillow visual audit!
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
const SHOT_DIR = path.join(__dirname, 'screenshots');
fs.mkdirSync(SHOT_DIR, { recursive: true });

function lumOf(str) {
  const p = parseColor(str);
  if (!p) throw new Error(`Unparseable Gecko computed color: ${JSON.stringify(str)}`);
  return { r: p[0], g: p[1], b: p[2], a: p[3], lum: relativeLuminance(p[0], p[1], p[2]) };
}

function generateIconAssets(dir) {
  const py = `
import sys
from pathlib import Path
from PIL import Image, ImageDraw

out = Path(sys.argv[1])

# 1. Small transparent monochrome dark hamburger PNG (18x18, MUST invert!)
burger = Image.new("RGBA", (18, 18), (0, 0, 0, 0))
d = ImageDraw.Draw(burger)
d.rectangle((1, 2, 16, 4), fill=(24, 24, 24, 255))
d.rectangle((1, 8, 16, 10), fill=(24, 24, 24, 255))
d.rectangle((1, 14, 16, 16), fill=(24, 24, 24, 255))
burger.save(out / "burger.png", optimize=True)

# 2. Colorful mini-icon (24x24 gold/orange/blue badge, MUST NOT invert!)
star = Image.new("RGBA", (24, 24), (0, 0, 0, 0))
ds = ImageDraw.Draw(star)
ds.ellipse((2, 2, 21, 21), fill=(37, 99, 235, 255))
ds.polygon([(12, 4), (14, 10), (20, 10), (15, 14), (17, 20), (12, 16), (7, 20), (9, 14), (4, 10), (10, 10)], fill=(250, 204, 21, 255))
star.save(out / "star-color.png", optimize=True)

# 3. Country flag (24x16 French tricolor, MUST NOT invert!)
flag = Image.new("RGB", (24, 16), (255, 255, 255))
df = ImageDraw.Draw(flag)
df.rectangle((0, 0, 7, 15), fill=(0, 85, 164))
df.rectangle((8, 0, 15, 15), fill=(255, 255, 255))
df.rectangle((16, 0, 23, 15), fill=(239, 65, 53))
flag.save(out / "flag-fr.png", optimize=True)

# 4. Colorful circular avatar (32x32 portrait colors, MUST NOT invert!)
av = Image.new("RGB", (32, 32), (56, 189, 248))
da = ImageDraw.Draw(av)
da.ellipse((8, 5, 24, 21), fill=(251, 191, 36))
da.ellipse((4, 20, 28, 34), fill=(236, 72, 153))
av.save(out / "avatar.png", optimize=True)
`;
  execFileSync('python3', ['-c', py, dir], { stdio: 'inherit' });
}

const EXT_HEAD = buildFirefoxExtHeadHtml({ fetchProxyPath: '/__gm_fetch' });

function buildProbeSnippet() {
  return `<script>
window.addEventListener('load', () => {
  setTimeout(() => {
    try {
      const g = (id, pseudo) => {
        const el = document.getElementById(id);
        const s = pseudo ? getComputedStyle(el, pseudo) : getComputedStyle(el);
        return {
          bg: s.backgroundColor,
          fg: s.color,
          bgImg: s.backgroundImage,
          boxShadow: s.boxShadow,
          fill: s.fill,
          stroke: s.stroke,
          filter: s.filter,
          fillAttr: el.getAttribute('fill'),
          invAttr: el.getAttribute('data-dl-inv'),
          pseudoAttr: el.getAttribute('data-dl-pseudo-bar'),
        };
      };
      // Verify genuine tainted-canvas SecurityError on cross-origin xoMenuSvg!
      let xoThrewSec = false;
      try {
        const c = document.createElement('canvas');
        c.width = 18; c.height = 18;
        const ctx = c.getContext('2d');
        ctx.drawImage(document.getElementById('xoMenuSvg'), 0, 0, 18, 18);
        ctx.getImageData(0, 0, 18, 18);
      } catch (e) {
        xoThrewSec = e && e.name === 'SecurityError';
      }

      const before = {
        xoThrewSec,
        btnSpans: g('btnSpans'),
        cssBar1: g('cssBar1'),
        shadowBar: g('shadowBar'),
        maskIcon: g('maskIcon'),
        svgRectBar1: g('svgRectBar1'),
        svgDefaultBar1: g('svgDefaultBar1'),
        svgUseDark: g('svgUseDark'),
        svgUseDefault: g('svgUseDefault'),
        spritePathDark: g('spritePathDark'),
        spriteRectDefault: g('spriteRectDefault'),
        imgMenuSvg: g('imgMenuSvg'),
        imgMenuPng: g('imgMenuPng'),
        cssFillPath: g('cssFillPath'),
        bgSvgDefault: g('bgSvgDefault'),
        inlineBar1: g('inlineBar1'),
        inlineMaskIcon: g('inlineMaskIcon'),
        // v1.1.5 new patterns
        twBar1: g('twBar1'),
        pseudoSplit: g('pseudoSplit'),
        pseudoSplitBefore: g('pseudoSplit', '::before'),
        pseudoSplitAfter: g('pseudoSplit', '::after'),
        maskSplitIcon: g('maskSplitIcon'),
        xoMenuSvg: g('xoMenuSvg'),
        extBgSvg: g('extBgSvg'),
        svgInternalPath: g('svgInternalPath'),
        svgExternalUse: g('svgExternalUse'),
        // Preservation
        darkBanner: g('darkBanner'),
        lightSurfaceBtn: g('lightSurfaceBtn'),
        lightSurfaceBar1: g('lightSurfaceBar1'),
        xoColorSvg: g('xoColorSvg'),
        colorMiniIcon: g('colorMiniIcon'),
        flagIcon: g('flagIcon'),
        avatarImg: g('avatarImg'),
        photoMini: g('photoMini'),
      };

      window.__darklite.disable();
      const afterRestore = {
        bodyBg: getComputedStyle(document.body).backgroundColor,
        svgRectBar1Fill: document.getElementById('svgRectBar1').getAttribute('fill'),
        svgDefaultBar1Fill: document.getElementById('svgDefaultBar1').getAttribute('fill'),
        imgMenuSvgInv: document.getElementById('imgMenuSvg').getAttribute('data-dl-inv'),
        imgMenuPngInv: document.getElementById('imgMenuPng').getAttribute('data-dl-inv'),
        xoMenuSvgInv: document.getElementById('xoMenuSvg').getAttribute('data-dl-inv'),
        extBgSvgInv: document.getElementById('extBgSvg').getAttribute('data-dl-inv'),
        svgExternalUseInv: document.getElementById('svgExternalUse').getAttribute('data-dl-inv'),
        pseudoAttr: document.getElementById('pseudoSplit').getAttribute('data-dl-pseudo-bar'),
        twBar1Bg: getComputedStyle(document.getElementById('twBar1')).backgroundColor,
        maskSplitBg: getComputedStyle(document.getElementById('maskSplitIcon')).backgroundColor,
        svgInternalPathFill: getComputedStyle(document.getElementById('svgInternalPath')).fill,
        inlineBar1Bg: getComputedStyle(document.getElementById('inlineBar1')).backgroundColor,
        inlineMaskBg: getComputedStyle(document.getElementById('inlineMaskIcon')).backgroundColor,
        adopted: document.adoptedStyleSheets.length,
      };
      fetch('/__report', { method: 'POST', body: JSON.stringify({ before, afterRestore }) });
    } catch (err) {
      fetch('/__report', { method: 'POST', body: JSON.stringify({ error: String(err && err.stack || err) }) });
    }
  }, 700);
});
</script>`;
}

async function runFirefoxPage(url, waitReport, timeoutMs = 20000) {
  const prof = fs.mkdtempSync(path.join(os.tmpdir(), 'darklite-ff-icons-'));
  const proc = spawn(FIREFOX_BIN, [
    '--headless', '--no-remote', '--profile', prof,
    '--window-size=1200,820', url,
  ], { stdio: 'ignore' });
  try {
    return await Promise.race([
      waitReport,
      new Promise((_, rej) => setTimeout(() => rej(new Error(`Firefox timeout for ${url}`)), timeoutMs)),
    ]);
  } finally {
    proc.kill('SIGTERM');
    await new Promise((r) => setTimeout(r, 200));
    try { proc.kill('SIGKILL'); } catch {}
    fs.rmSync(prof, { recursive: true, force: true });
  }
}

async function captureFirefoxShot(url, outPath) {
  const prof = fs.mkdtempSync(path.join(os.tmpdir(), 'darklite-ff-iconshot-'));
  try {
    await new Promise((resolve, reject) => {
      const p = spawn(FIREFOX_BIN, [
        '--headless', '--no-remote', '--profile', prof,
        '--window-size=1200,820', '--screenshot', outPath, url,
      ], { stdio: 'ignore' });
      const timer = setTimeout(() => { p.kill('SIGKILL'); reject(new Error(`Screenshot timeout for ${url}`)); }, 30000);
      p.on('exit', (code, sig) => {
        clearTimeout(timer);
        if (code === 0) resolve();
        else reject(new Error(`Firefox screenshot exited with code=${code} sig=${sig}`));
      });
    });
  } finally {
    fs.rmSync(prof, { recursive: true, force: true });
  }
}

async function main() {
  ensureFixtureImages();
  const EXT_BUNDLES = loadFirefoxExtBundles();
  const assetDir = fs.mkdtempSync(path.join(os.tmpdir(), 'darklite-icon-assets-'));
  generateIconAssets(assetDir);

  const MENU_SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 18 18"><rect y="2" width="18" height="2" fill="#181818"/><rect y="8" width="18" height="2" fill="#181818"/><rect y="14" width="18" height="2" fill="#181818"/></svg>';
  const BURGER_SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 18 18"><path d="M0 2h18v2H0zm0 6h18v2H0zm0 6h18v2H0z" fill="#111111"/></svg>';
  const SPRITES_SVG = '<svg xmlns="http://www.w3.org/2000/svg"><symbol id="burger" viewBox="0 0 18 18"><path d="M0 2h18v2H0zm0 6h18v2H0zm0 6h18v2H0z" fill="#181818"/></symbol></svg>';
  const COLOR_BADGE_SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><circle cx="12" cy="12" r="10" fill="#2563eb"/><polygon points="12,4 14.5,9.5 20.5,10 16,14 17.5,20 12,16.5 6.5,20 8,14 3.5,10 9.5,9.5" fill="#facc15"/><circle cx="12" cy="12" r="3" fill="#ef4444"/></svg>';

  const pass = (name, detail = '') => console.log(`  \x1b[32m✔\x1b[0m ${name}${detail ? ` — ${detail}` : ''}`);
  let count = 0;

  console.log('\nRunning Firefox 160 UI Icons & Hamburger Visibility E2E Suite (15 patterns)...');

  // Secondary cross-origin CDN server WITHOUT Access-Control-Allow-Origin -> genuine SecurityError!
  const cdnServer = http.createServer((req, res) => {
    if (req.url === '/menu.svg') {
      res.writeHead(200, { 'Content-Type': 'image/svg+xml' });
      res.end(MENU_SVG);
      return;
    }
    if (req.url === '/burger.svg') {
      res.writeHead(200, { 'Content-Type': 'image/svg+xml' });
      res.end(BURGER_SVG);
      return;
    }
    if (req.url === '/sprites.svg') {
      res.writeHead(200, { 'Content-Type': 'image/svg+xml' });
      res.end(SPRITES_SVG);
      return;
    }
    if (req.url === '/color-badge.svg') {
      res.writeHead(200, { 'Content-Type': 'image/svg+xml' });
      res.end(COLOR_BADGE_SVG);
      return;
    }
    res.writeHead(404);
    res.end('not found');
  });
  await new Promise((r) => cdnServer.listen(0, '127.0.0.1', r));
  const cdnBase = `http://127.0.0.1:${cdnServer.address().port}`;

  let pendingResolve = null;
  const server = http.createServer((req, res) => {
    const u = new URL(req.url || '/', 'http://127.0.0.1');
    const p = u.pathname;
    if (req.method === 'POST' && p === '/__report') {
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
    if (p === '/__gm_fetch') {
      const target = u.searchParams.get('url');
      if (!target || !target.startsWith(cdnBase)) {
        res.writeHead(403);
        res.end('forbidden');
        return;
      }
      http.get(target, (up) => {
        let data = '';
        up.on('data', (c) => (data += c));
        up.on('end', () => {
          res.writeHead(up.statusCode || 200, { 'Content-Type': up.headers['content-type'] || 'text/plain' });
          res.end(data);
        });
      }).on('error', () => { res.writeHead(502); res.end(''); });
      return;
    }
    if (serveFirefoxExtBundle(p, res, EXT_BUNDLES)) return;
    if (p === '/icons/menu.svg') {
      res.writeHead(200, { 'Content-Type': 'image/svg+xml' });
      res.end(MENU_SVG);
      return;
    }
    if (p.startsWith('/icons/') && p.endsWith('.png')) {
      const fp = path.join(assetDir, path.basename(p));
      if (fs.existsSync(fp)) {
        res.writeHead(200, { 'Content-Type': 'image/png' });
        res.end(fs.readFileSync(fp));
        return;
      }
    }
    if (p === '/sample-photo.png') {
      res.writeHead(200, { 'Content-Type': 'image/png' });
      res.end(fs.readFileSync(path.join(FIX_DIR, 'sample-photo.png')));
      return;
    }
    if (p === '/ui-icons-showcase.html') {
      let html = fs.readFileSync(path.join(FIX_DIR, 'ui-icons-showcase.html'), 'utf8');
      html = html.replaceAll('CDN_BASE', cdnBase);
      if (u.searchParams.get('light') !== '1') {
        html = html.replace(/<head>/i, `<head>${EXT_HEAD}`);
      }
      if (u.searchParams.get('probe') === '1') {
        html = html.replace(/<\/body>/i, buildProbeSnippet() + '</body>');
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

  try {
    const p = new Promise((r) => { pendingResolve = r; });
    const data = await runFirefoxPage(`${baseUrl}/ui-icons-showcase.html?probe=1`, p);
    assert.ok(!data.error, data.error);
    const b = data.before;

    // Confirm genuine tainted-canvas SecurityError on cross-origin xoMenuSvg!
    assert.equal(b.xoThrewSec, true, 'Cross-origin menu.svg must trigger a genuine canvas SecurityError');

    // Button background itself must be dark
    assert.ok(lumOf(b.btnSpans.bg).lum < 0.08, `Catalog button bg should be dark: ${b.btnSpans.bg}`);

    // 1. CSS 3-bar <span>s lifted to bright visible light color
    assert.ok(lumOf(b.cssBar1.bg).lum > 0.45, `CSS 3-bar span stayed dark: ${b.cssBar1.bg}`);
    pass('1. CSS 3-bar <span> hamburger lifted', b.cssBar1.bg);
    count++;

    // 2. CSS stacked box-shadow bars lifted
    assert.ok(lumOf(b.shadowBar.bg).lum > 0.45, `Stacked-shadow bar bg stayed dark: ${b.shadowBar.bg}`);
    const shColors = b.shadowBar.boxShadow.match(/rgba?\([^)]+\)/gi) || [];
    assert.ok(shColors.length >= 2, `Expected 2 stacked shadow colors: ${b.shadowBar.boxShadow}`);
    for (const sc of shColors) {
      assert.ok(lumOf(sc).lum > 0.45, `Stacked box-shadow bar stayed dark: ${sc}`);
    }
    pass('2. CSS stacked box-shadow hamburger bars lifted', b.shadowBar.bg);
    count++;

    // 3. CSS mask-image icon lifted
    assert.ok(lumOf(b.maskIcon.bg).lum > 0.45, `CSS mask-image icon stayed dark: ${b.maskIcon.bg}`);
    pass('3. CSS mask-image dark icon lifted', b.maskIcon.bg);
    count++;

    // 4 & 5. Inline <svg> explicit dark <rect> AND default-black <rect>
    assert.ok(lumOf(b.svgRectBar1.fill).lum > 0.45, `Inline <svg> dark <rect> stayed dark: ${b.svgRectBar1.fill}`);
    assert.ok(lumOf(b.svgDefaultBar1.fill).lum > 0.45, `Inline <svg> default-black <rect> stayed dark: ${b.svgDefaultBar1.fill}`);
    pass('4-5. Inline <svg> dark & default-black <rect> bars lifted');
    count++;

    // 6. Inline <svg><use> local hidden sprite sheet
    const useDarkOk = lumOf(b.spritePathDark.fill).lum > 0.45 || lumOf(b.svgUseDark.fill).lum > 0.45 || b.svgUseDark.filter.includes('invert(');
    const useDefaultOk = lumOf(b.spriteRectDefault.fill).lum > 0.45 || lumOf(b.svgUseDefault.fill).lum > 0.45 || b.svgUseDefault.filter.includes('invert(');
    assert.ok(useDarkOk && useDefaultOk, 'Local SVG <use> sprite icons stayed dark');
    pass('6. Inline <svg><use> local hidden sprite icons lifted');
    count++;

    // 7. Same-origin small dark non-logo <img> icons (SVG & PNG)
    assert.ok(b.imgMenuSvg.invAttr === '1' || b.imgMenuSvg.filter.includes('invert('), 'Same-origin menu.svg not inverted');
    assert.ok(b.imgMenuPng.invAttr === '1' || b.imgMenuPng.filter.includes('invert('), 'Same-origin burger.png not inverted');
    pass('7. Same-origin non-logo dark <img> icons inverted');
    count++;

    // 8. CSS fill:#111111 & data:image/svg+xml default-black
    assert.ok(lumOf(b.cssFillPath.fill).lum > 0.45, `CSS fill:#111111 icon stayed dark: ${b.cssFillPath.fill}`);
    const decodedBgSvg = decodeURIComponent(b.bgSvgDefault.bgImg);
    assert.ok(/fill=['"]?#[0-9a-f]{3,6}/i.test(decodedBgSvg) || /fill:\s*#[0-9a-f]{3,6}/i.test(decodedBgSvg),
      `Default-black data:image/svg+xml not lightened: ${decodedBgSvg}`);
    pass('8. CSS fill:#111 & default-black data:image/svg+xml lifted');
    count++;

    // 9. Inline-styled 2px bar & inline mask-image icon
    assert.ok(lumOf(b.inlineBar1.bg).lum > 0.45, `Inline-styled 2px bar stayed dark: ${b.inlineBar1.bg}`);
    assert.ok(lumOf(b.inlineMaskIcon.bg).lum > 0.45, `Inline mask-image icon stayed dark: ${b.inlineMaskIcon.bg}`);
    pass('9. Inline-styled 2px bar & inline mask-image lifted');
    count++;

    // --- v1.1.5 NEW BLIND SPOTS ---
    // 10. Multi-rule / Tailwind-split 3-bar <span>s (NO inline style!)
    assert.ok(lumOf(b.twBar1.bg).lum > 0.45, `Tailwind-split 3-bar span stayed dark: ${b.twBar1.bg}`);
    pass('10. Tailwind-split multi-rule 3-bar <span>s lifted', b.twBar1.bg);
    count++;

    // 11. Multi-rule ::before / ::after hamburger bars
    assert.ok(lumOf(b.pseudoSplitBefore.bg).lum > 0.45, `Multi-rule ::before bar stayed dark: ${b.pseudoSplitBefore.bg} (attr=${b.pseudoSplit.pseudoAttr})`);
    assert.ok(lumOf(b.pseudoSplitAfter.bg).lum > 0.45, `Multi-rule ::after bar stayed dark: ${b.pseudoSplitAfter.bg} (attr=${b.pseudoSplit.pseudoAttr})`);
    pass('11. Multi-rule ::before/::after hamburger bars lifted', `${b.pseudoSplitBefore.bg} (attr=${b.pseudoSplit.pseudoAttr})`);
    count++;

    // 12. Multi-rule mask-image + separate .tw-bg-black
    assert.ok(lumOf(b.maskSplitIcon.bg).lum > 0.45, `Multi-rule mask + .tw-bg-black stayed dark: ${b.maskSplitIcon.bg}`);
    pass('12. Multi-rule mask-image + separate .tw-bg-black lifted', b.maskSplitIcon.bg);
    count++;

    // 13. Cross-origin <img src="cdn/menu.svg"> WITHOUT CORS (SecurityError -> fetchCss rescue!)
    assert.ok(b.xoMenuSvg.invAttr === '1' || b.xoMenuSvg.filter.includes('invert('),
      `Cross-origin menu.svg (SecurityError) not rescued: inv=${b.xoMenuSvg.invAttr}, filter=${b.xoMenuSvg.filter}`);
    pass('13. Cross-origin <img src="cdn/menu.svg"> rescued via fetchCss after canvas SecurityError');
    count++;

    // 14. External cross-origin CSS background-image: url("cdn/burger.svg")
    assert.ok(b.extBgSvg.invAttr === '1' || b.extBgSvg.filter.includes('invert('),
      `External CSS bg-image burger.svg not lifted: inv=${b.extBgSvg.invAttr}, filter=${b.extBgSvg.filter}`);
    pass('14. External cross-origin CSS bg-image .svg icon inverted');
    count++;

    // 15. Inline <svg><style>.a{fill:#181818}</style> + external cross-origin sprite <use href="cdn/sprites.svg#burger">
    assert.ok(lumOf(b.svgInternalPath.fill).lum > 0.45,
      `Inline <svg> with internal <style>.a{fill:#181818} stayed dark: ${b.svgInternalPath.fill}`);
    assert.ok(b.svgExternalUse.invAttr === '1' || b.svgExternalUse.filter.includes('invert('),
      `External cross-origin sprite <use href="cdn/sprites.svg#burger"> not inverted: inv=${b.svgExternalUse.invAttr}, filter=${b.svgExternalUse.filter}`);
    pass('15. Inline SVG internal <style> & external cross-origin sprite <use> lifted');
    count++;

    // 16. Preservation checks (dark banner dark; light-surface yellow button keeps black bars DARK; colorful XO SVG, mini-icon, flag, avatar, photo untouched!)
    assert.ok(lumOf(b.darkBanner.bg).lum < 0.10, `Full-width dark banner must stay dark: ${b.darkBanner.bg}`);
    assert.ok(lumOf(b.lightSurfaceBtn.bg).lum > 0.50, `Yellow CTA must stay bright light surface: ${b.lightSurfaceBtn.bg}`);
    assert.ok(lumOf(b.lightSurfaceBar1.bg).lum < 0.15,
      `Black bars on bright yellow surface must STAY DARK (safety guard!), got ${b.lightSurfaceBar1.bg}`);
    for (const id of ['xoColorSvg', 'colorMiniIcon', 'flagIcon', 'avatarImg', 'photoMini']) {
      assert.equal(b[id].invAttr, null, `${id} must NOT have data-dl-inv`);
      assert.equal(b[id].filter, 'none', `${id} must NOT be inverted/filtered (got ${b[id].filter})`);
    }
    pass('16. Preservation: light-surface bars stay dark; colorful XO SVG, mini-icon, flag, avatar & photo untouched');
    count++;

    // 17. Exact restore on disable()
    const r = data.afterRestore;
    assert.equal(r.bodyBg, 'rgb(255, 255, 255)');
    assert.equal(r.svgRectBar1Fill, '#181818');
    assert.equal(r.svgDefaultBar1Fill, null);
    assert.equal(r.imgMenuSvgInv, null);
    assert.equal(r.imgMenuPngInv, null);
    assert.equal(r.xoMenuSvgInv, null);
    assert.equal(r.extBgSvgInv, null);
    assert.equal(r.svgExternalUseInv, null);
    assert.equal(r.pseudoAttr, null);
    assert.equal(r.twBar1Bg, 'rgb(0, 0, 0)');
    assert.equal(r.maskSplitBg, 'rgb(0, 0, 0)');
    assert.equal(r.svgInternalPathFill, 'rgb(24, 24, 24)');
    assert.equal(r.inlineBar1Bg, 'rgb(17, 17, 17)');
    assert.equal(r.inlineMaskBg, 'rgb(17, 17, 17)');
    assert.equal(r.adopted, 0);
    pass('17. Exact non-destructive DOM restore on disable()');
    count++;

    // 18. Real Firefox 160 Light & Dark screenshots + Pillow visual audit!
    const shotLight = path.join(SHOT_DIR, 'firefox-ui-icons-light.png');
    const shotDark = path.join(SHOT_DIR, 'firefox-ui-icons-dark.png');
    const shotCompare = path.join(SHOT_DIR, 'compare-firefox-ui-icons.png');
    await captureFirefoxShot(`${baseUrl}/ui-icons-showcase.html?light=1`, shotLight);
    await captureFirefoxShot(`${baseUrl}/ui-icons-showcase.html`, shotDark);

    const pyAudit = `
import sys
from pathlib import Path
from PIL import Image, ImageDraw, ImageFont

lp, dp, cp = map(Path, sys.argv[1:4])
li = Image.open(lp).convert("RGB")
di = Image.open(dp).convert("RGB")

def luma(im):
    h = im.convert("L").histogram()
    return sum(i * c for i, c in enumerate(h)) / (sum(h) * 255.0)

ll, dl = luma(li), luma(di)
assert ll > 0.65, f"Light ui-icons luma too low: {ll:.3f}"
assert dl < 0.24, f"Dark ui-icons luma too high: {dl:.3f}"

w = min(li.width, di.width, 600)
h = int(li.height * w / li.width)
a = li.resize((w, h), Image.Resampling.LANCZOS)
b = di.resize((w, h), Image.Resampling.LANCZOS)
canvas = Image.new("RGB", (w * 2 + 6, h + 28), (18, 20, 26))
draw = ImageDraw.Draw(canvas)
font = ImageFont.load_default()
for fp in ("/usr/share/fonts/TTF/DejaVuSans-Bold.ttf", "/usr/share/fonts/TTF/DejaVuSans.ttf"):
    if Path(fp).exists():
        try:
            font = ImageFont.truetype(fp, 12)
            break
        except Exception:
            pass
draw.text((12, 6), "Firefox 160 - Light Baseline", fill=(210, 215, 224), font=font)
draw.text((w + 18, 6), "Firefox 160 - DarkLite v1.1.5 UI Icons", fill=(125, 211, 252), font=font)
canvas.paste(a, (0, 28))
canvas.paste(b, (w + 6, 28))
canvas.save(cp, optimize=True)
print(f"luma {ll*100:.1f}% -> {dl*100:.1f}%")
`;
    const auditOut = execFileSync('python3', ['-c', pyAudit, shotLight, shotDark, shotCompare], { encoding: 'utf8' }).trim();
    pass('18. Captured & Pillow-audited Firefox 160 v1.1.5 UI icons screenshots', auditOut);
    count++;

    console.log(`\n\x1b[32mALL ${count} FIREFOX 160 UI ICON VISIBILITY TESTS PASSED!\x1b[0m\n`);
  } finally {
    await Promise.all([
      new Promise((r) => server.close(r)),
      new Promise((r) => cdnServer.close(r)),
    ]);
    fs.rmSync(assetDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error('\n\x1b[31mFIREFOX UI ICONS E2E FAILED:\x1b[0m', err);
  process.exit(1);
});
