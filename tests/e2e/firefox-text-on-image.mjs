#!/usr/bin/env node
/**
 * Real Firefox 160 (Gecko / Stylo) E2E + Pillow Visual Audit for DarkLite v1.2.0:
 * Reproduces Artificial Analysis "Optima" pastel mint-wave card behind overlaid text across ALL 4 backdrop types:
 *   1. Same-origin pastel mint wave <img> (offset 20% below dark strip) behind overlaid dark->white text & SVG wordmark
 *   2. Cross-origin pastel mint wave <img> (NO CORS -> genuine canvas SecurityError -> withoutOwnSheets original-text rescue!)
 *   3a & 3b. Same-origin & cross-origin CSS background-image: url(...) pastel mint wave cards -> dark scrim prepended (NO filter on container!)
 *   4. Large decorative inline <svg> pastel mint wave illustration behind overlaid text -> <svg> dimmed
 * AND verifies preservation:
 *   - Standalone bright mint image (NO overlaid text) stays 100% pixel-identical (data-dl-dim absent, filter: none)
 *   - Same-origin AND cross-origin dark hero photos with originally-white text stay untouched (data-dl-dim absent, filter: none)
 *   - Exact non-destructive restore on disable()
 *   - Real Firefox 160 Light vs Dark screenshots + Pillow pixel contrast & preservation audit!
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { parseColor } from '../../src/core/color-parse.js';
import { relativeLuminance } from '../../src/core/color-math.js';
import { FIREFOX_BIN, loadFirefoxExtBundles, serveFirefoxExtBundle, buildFirefoxExtHeadHtml } from './ff-ext-shim.mjs';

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

function generateBackdropAssets(dir) {
  const py = `
import math, sys
from pathlib import Path
from PIL import Image

out = Path(sys.argv[1])

# 1. Bright pastel mint-green wavy backdrop matching Artificial Analysis Optima (#94d8c6 - #bcebe0, lum ~ 0.58)
w, h = 560, 160
mint = Image.new("RGB", (w, h))
px = mint.load()
for y in range(h):
    for x in range(w):
        wave = math.sin(x * 0.018 + y * 0.025) * 0.5 + 0.5
        t = (y / h) * 0.55 + wave * 0.45
        r = int(148 + (196 - 148) * t)
        g = int(216 + (238 - 216) * t)
        b = int(198 + (228 - 198) * t)
        px[x, y] = (r, g, b)
mint.save(out / "mint-wave.png", optimize=True)

# 2. Dark night hero photo (deep navy/charcoal, lum ~ 0.03, MUST NEVER be dimmed!)
dark = Image.new("RGB", (380, 150))
dpx = dark.load()
for y in range(150):
    for x in range(380):
        glow = math.exp(-((x - 190) ** 2 + (y - 60) ** 2) / 14000.0)
        r = int(14 + 24 * glow)
        g = int(22 + 32 * glow)
        b = int(38 + 48 * glow)
        dpx[x, y] = (r, g, b)
dark.save(out / "dark-hero.png", optimize=True)
`;
  execFileSync('python3', ['-c', py, dir], { stdio: 'inherit' });
}

function buildProbeSnippet() {
  return `<script>
window.addEventListener('load', () => {
  setTimeout(() => {
    try {
      const g = (id) => {
        const el = document.getElementById(id);
        const s = getComputedStyle(el);
        return {
          bg: s.backgroundColor,
          fg: s.color,
          fill: s.fill,
          stroke: s.stroke,
          bgImg: s.backgroundImage,
          filter: s.filter,
          dimAttr: el.getAttribute('data-dl-dim'),
          invAttr: el.getAttribute('data-dl-inv'),
          onLightAttr: el.getAttribute('data-dl-on-light') || (el.closest('[data-dl-on-light="1"]') ? '1' : null),
        };
      };
      const svgEl = document.getElementById('optimaLogo1');
      const svgText = svgEl.querySelector('text');
      const svgCircle = svgEl.querySelector('circle');
      const svgLogoInfo = {
        onLightAttr: svgEl.getAttribute('data-dl-on-light') || (svgEl.closest('[data-dl-on-light="1"]') ? '1' : null),
        invAttr: svgEl.getAttribute('data-dl-inv'),
        filter: getComputedStyle(svgEl).filter,
        color: getComputedStyle(svgEl).color,
        textFill: getComputedStyle(svgText).fill,
        circleStroke: getComputedStyle(svgCircle).stroke,
        circleFill: getComputedStyle(svgCircle).fill,
      };
      // Verify genuine tainted-canvas SecurityError on cross-origin imgXoWave!
      let xoThrewSec = false;
      try {
        const c = document.createElement('canvas');
        c.width = 16; c.height = 16;
        const ctx = c.getContext('2d');
        ctx.drawImage(document.getElementById('imgXoWave'), 0, 0, 16, 16);
        ctx.getImageData(0, 0, 16, 16);
      } catch (e) {
        xoThrewSec = e && e.name === 'SecurityError';
      }

      const before = {
        xoThrewSec,
        optimaLogo1: svgLogoInfo,
        imgSameOriginWave: g('imgSameOriginWave'),
        textSameOrigin: g('textSameOrigin'),
        imgXoWave: g('imgXoWave'),
        textXoImg: g('textXoImg'),
        cardBgSo: g('cardBgSo'),
        tagBgSo: g('tagBgSo'),
        textBgSo: g('textBgSo'),
        cardBgXo: g('cardBgXo'),
        tagBgXo: g('tagBgXo'),
        textBgXo: g('textBgXo'),
        svgMintWave: g('svgMintWave'),
        textSvgWave: g('textSvgWave'),
        standalonePhoto: g('standalonePhoto'),
        darkHeroSo: g('darkHeroSo'),
        darkHeroXo: g('darkHeroXo'),
      };

      window.__darklite.disable();
      const afterRestore = {
        bodyBg: getComputedStyle(document.body).backgroundColor,
        imgSoDim: document.getElementById('imgSameOriginWave').getAttribute('data-dl-dim'),
        imgSoFilter: getComputedStyle(document.getElementById('imgSameOriginWave')).filter,
        imgXoDim: document.getElementById('imgXoWave').getAttribute('data-dl-dim'),
        imgXoFilter: getComputedStyle(document.getElementById('imgXoWave')).filter,
        cardBgSoDim: document.getElementById('cardBgSo').getAttribute('data-dl-dim'),
        cardBgSoImg: getComputedStyle(document.getElementById('cardBgSo')).backgroundImage,
        cardBgXoDim: document.getElementById('cardBgXo').getAttribute('data-dl-dim'),
        cardBgXoImg: getComputedStyle(document.getElementById('cardBgXo')).backgroundImage,
        svgDim: document.getElementById('svgMintWave').getAttribute('data-dl-dim'),
        svgFilter: getComputedStyle(document.getElementById('svgMintWave')).filter,
        onLightLeft: document.querySelectorAll('[data-dl-on-light]').length,
        adopted: document.adoptedStyleSheets.length,
      };
      fetch('/__report', { method: 'POST', body: JSON.stringify({ before, afterRestore }) });
    } catch (err) {
      fetch('/__report', { method: 'POST', body: JSON.stringify({ error: String(err && err.stack || err) }) });
    }
  }, 650);
});
</script>`;
}

async function runFirefoxPage(url, waitReport, timeoutMs = 22000) {
  const prof = fs.mkdtempSync(path.join(os.tmpdir(), 'darklite-ff-toi-'));
  const proc = spawn(FIREFOX_BIN, [
    '--headless', '--no-remote', '--profile', prof,
    '--window-size=1220,860', url,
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
  const prof = fs.mkdtempSync(path.join(os.tmpdir(), 'darklite-ff-toishot-'));
  try {
    await new Promise((resolve, reject) => {
      const p = spawn(FIREFOX_BIN, [
        '--headless', '--no-remote', '--profile', prof,
        '--window-size=1220,860', '--screenshot', outPath, url,
      ], { stdio: 'ignore' });
      const timer = setTimeout(() => { p.kill('SIGKILL'); reject(new Error(`Screenshot timeout for ${url}`)); }, 35000);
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
  const EXT_BUNDLES = loadFirefoxExtBundles();
  const assetDir = fs.mkdtempSync(path.join(os.tmpdir(), 'darklite-toi-assets-'));
  generateBackdropAssets(assetDir);

  const pass = (name, detail = '') => console.log(`  \x1b[32m✔\x1b[0m ${name}${detail ? ` — ${detail}` : ''}`);
  let count = 0;

  console.log('\nRunning Firefox 160 Text-on-Bright-Image Contrast E2E + Visual Audit...');

  // Secondary cross-origin CDN server WITHOUT Access-Control-Allow-Origin -> genuine SecurityError!
  const cdnServer = http.createServer((req, res) => {
    const base = path.basename((req.url || '').split('?')[0]);
    const fp = path.join(assetDir, base);
    if (fs.existsSync(fp)) {
      res.writeHead(200, { 'Content-Type': 'image/png' });
      res.end(fs.readFileSync(fp));
      return;
    }
    res.writeHead(404); res.end('not found');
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
        res.writeHead(200); res.end('ok');
        if (pendingResolve) { const fn = pendingResolve; pendingResolve = null; fn(JSON.parse(body)); }
      });
      return;
    }
    if (serveFirefoxExtBundle(p, res, EXT_BUNDLES)) return;
    if (p.startsWith('/assets/')) {
      const fp = path.join(assetDir, path.basename(p));
      if (fs.existsSync(fp)) {
        res.writeHead(200, { 'Content-Type': 'image/png' });
        res.end(fs.readFileSync(fp));
        return;
      }
    }
    if (p === '/text-on-image-showcase.html') {
      let html = fs.readFileSync(path.join(FIX_DIR, 'text-on-image-showcase.html'), 'utf8');
      html = html.replaceAll('CDN_BASE', cdnBase);
      if (u.searchParams.get('light') !== '1') {
        html = html.replace(/<head>/i, `<head>${buildFirefoxExtHeadHtml()}`);
      }
      if (u.searchParams.get('probe') === '1') {
        html = html.replace(/<\/body>/i, buildProbeSnippet() + '</body>');
      }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(html);
      return;
    }
    res.writeHead(404); res.end('not found');
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  try {
    const p = new Promise((r) => { pendingResolve = r; });
    const data = await runFirefoxPage(`${baseUrl}/text-on-image-showcase.html?probe=1`, p);
    assert.ok(!data.error, data.error);
    const b = data.before;

    assert.equal(b.xoThrewSec, true, 'Cross-origin mint-wave.png must trigger a genuine canvas SecurityError');

    // Variant 1: Same-origin pastel mint wave <img> gently anti-glared + overlaid text & Optima SVG wordmark crisp dark ink
    assert.equal(b.imgSameOriginWave.dimAttr, '1', `Same-origin mint wave <img> must have data-dl-dim="1"`);
    assert.ok(b.imgSameOriginWave.filter.includes('brightness('), `Same-origin mint wave <img> must have gentle brightness() filter, got ${b.imgSameOriginWave.filter}`);
    assert.equal(b.textSameOrigin.onLightAttr, '1', `Same-origin overlaid heading must have data-dl-on-light="1"`);
    assert.ok(lumOf(b.textSameOrigin.fg).lum < 0.05, `Overlaid heading text on bright mint card must render crisp dark ink: ${b.textSameOrigin.fg}`);
    assert.equal(b.optimaLogo1.onLightAttr, '1', `Optima SVG wordmark must have data-dl-on-light="1"`);
    assert.equal(b.optimaLogo1.filter, 'none', `Optima SVG wordmark must NOT be filter-inverted to white: ${b.optimaLogo1.filter}`);
    assert.ok(lumOf(b.optimaLogo1.textFill).lum < 0.05, `Optima SVG wordmark text fill must be crisp dark ink: ${b.optimaLogo1.textFill}`);
    assert.ok(lumOf(b.optimaLogo1.circleStroke).lum < 0.05, `Optima SVG circle stroke must be crisp dark ink: ${b.optimaLogo1.circleStroke}`);
    assert.equal(b.optimaLogo1.circleFill, 'none', `Optima SVG circle fill="none" must NOT turn solid: ${b.optimaLogo1.circleFill}`);
    pass('Variant 1: same-origin pastel mint <img> gentle anti-glare + crisp dark text & Optima SVG', `${b.imgSameOriginWave.filter}, text=${b.textSameOrigin.fg}`);
    count++;

    // Variant 2: Cross-origin tainted <img> rescued via withoutOwnSheets + crisp dark overlaid text!
    assert.equal(b.imgXoWave.dimAttr, '1', `Cross-origin mint wave <img> must have data-dl-dim="1"`);
    assert.ok(b.imgXoWave.filter.includes('brightness('), `Cross-origin mint wave <img> must have gentle brightness() filter, got ${b.imgXoWave.filter}`);
    assert.equal(b.textXoImg.onLightAttr, '1', `Cross-origin overlaid heading must have data-dl-on-light="1"`);
    assert.ok(lumOf(b.textXoImg.fg).lum < 0.05, `Cross-origin overlaid heading text must render crisp dark ink: ${b.textXoImg.fg}`);
    pass('Variant 2: cross-origin tainted <img> rescued + crisp dark overlaid text', `${b.imgXoWave.filter}, text=${b.textXoImg.fg}`);
    count++;

    // Variant 3a & 3b: CSS background-image: url(...) subtle anti-glare scrim + crisp dark overlaid text (NO container filter!)
    assert.equal(b.cardBgSo.dimAttr, '1', 'Same-origin CSS bg-image card must have data-dl-dim="1"');
    assert.ok(b.cardBgSo.bgImg.includes('linear-gradient('), `Same-origin CSS bg-image must prepend subtle scrim: ${b.cardBgSo.bgImg}`);
    assert.equal(b.cardBgSo.filter, 'none', `CSS bg-image container must NOT apply filter: ${b.cardBgSo.filter}`);
    assert.equal(b.textBgSo.onLightAttr, '1', 'Same-origin CSS bg-image overlaid text must have data-dl-on-light="1"');
    assert.ok(lumOf(b.textBgSo.fg).lum < 0.05, `Same-origin CSS bg-image text must render crisp dark ink: ${b.textBgSo.fg}`);
    assert.equal(b.tagBgSo.onLightAttr, '1', 'Same-origin CSS bg-image accent subtitle must have data-dl-on-light="1"');
    assert.ok(lumOf(b.tagBgSo.fg).lum < 0.14, `Same-origin CSS bg-image accent subtitle must stay crisp dark (not washed out): ${b.tagBgSo.fg}`);
    assert.equal(b.cardBgXo.dimAttr, '1', 'Cross-origin CSS bg-image card must have data-dl-dim="1"');
    assert.ok(b.cardBgXo.bgImg.includes('linear-gradient('), `Cross-origin CSS bg-image must prepend subtle scrim: ${b.cardBgXo.bgImg}`);
    assert.equal(b.cardBgXo.filter, 'none', `Cross-origin CSS bg-image container must NOT apply filter: ${b.cardBgXo.filter}`);
    assert.equal(b.textBgXo.onLightAttr, '1', 'Cross-origin CSS bg-image overlaid text must have data-dl-on-light="1"');
    assert.ok(lumOf(b.textBgXo.fg).lum < 0.05, `Cross-origin CSS bg-image text must render crisp dark ink: ${b.textBgXo.fg}`);
    assert.equal(b.tagBgXo.onLightAttr, '1', 'Cross-origin CSS bg-image accent subtitle must have data-dl-on-light="1"');
    assert.ok(lumOf(b.tagBgXo.fg).lum < 0.14, `Cross-origin CSS bg-image accent subtitle must stay crisp dark (not washed out): ${b.tagBgXo.fg}`);
    pass('Variant 3a/3b: same-origin & cross-origin CSS bg-image gentle scrim + crisp dark text');
    count++;

    // Variant 4: Large decorative inline <svg> pastel mint wave illustration dimmed
    assert.equal(b.svgMintWave.dimAttr, '1', 'Large pastel inline <svg> wave must have data-dl-dim="1"');
    assert.ok(b.svgMintWave.filter.includes('brightness('), `Large pastel inline <svg> wave must have gentle brightness() filter: ${b.svgMintWave.filter}`);
    assert.equal(b.textSvgWave.onLightAttr, '1', 'Overlaid SVG wave text must have data-dl-on-light="1"');
    assert.ok(lumOf(b.textSvgWave.fg).lum < 0.05, `Overlaid SVG wave text must render crisp dark ink: ${b.textSvgWave.fg}`);
    pass('Variant 4: large decorative pastel inline <svg> gentle anti-glare + crisp dark text', `${b.svgMintWave.filter}, text=${b.textSvgWave.fg}`);
    count++;

    // Preservation checks: standalone bright image + same-origin/cross-origin dark hero photos with white text UNTOUCHED!
    assert.equal(b.standalonePhoto.dimAttr, null, 'Standalone photo without overlaid text must NOT be dimmed');
    assert.equal(b.standalonePhoto.filter, 'none', `Standalone photo filter must be none, got ${b.standalonePhoto.filter}`);
    assert.equal(b.darkHeroSo.dimAttr, null, 'Same-origin dark hero with white text must NOT be dimmed');
    assert.equal(b.darkHeroSo.filter, 'none', `Same-origin dark hero filter must be none, got ${b.darkHeroSo.filter}`);
    assert.equal(b.darkHeroXo.dimAttr, null, 'Cross-origin dark hero with white text must NOT be dimmed');
    assert.equal(b.darkHeroXo.filter, 'none', `Cross-origin dark hero filter must be none, got ${b.darkHeroXo.filter}`);
    pass('Preservation: standalone photo & same-origin/cross-origin dark heroes untouched');
    count++;

    // Exact restore on disable()
    const r = data.afterRestore;
    assert.equal(r.bodyBg, 'rgb(255, 255, 255)');
    assert.equal(r.imgSoDim, null);
    assert.equal(r.imgSoFilter, 'none');
    assert.equal(r.imgXoDim, null);
    assert.equal(r.imgXoFilter, 'none');
    assert.equal(r.cardBgSoDim, null);
    assert.ok(!r.cardBgSoImg.includes('linear-gradient('), `Scrim leaked after disable: ${r.cardBgSoImg}`);
    assert.equal(r.cardBgXoDim, null);
    assert.ok(!r.cardBgXoImg.includes('linear-gradient('), `XO scrim leaked after disable: ${r.cardBgXoImg}`);
    assert.equal(r.svgDim, null);
    assert.equal(r.svgFilter, 'none');
    assert.equal(r.onLightLeft, 0, `Expected 0 [data-dl-on-light] after disable, got ${r.onLightLeft}`);
    assert.equal(r.adopted, 0);
    pass('Exact non-destructive DOM restore on disable()');
    count++;

    // Capture Light & Dark Firefox 160 screenshots + Pillow pixel audit (checking dimmed emerald card luma AND standalone photo 0.000 diff!)
    const shotLight = path.join(SHOT_DIR, 'firefox-text-on-image-light.png');
    const shotDark = path.join(SHOT_DIR, 'firefox-text-on-image-dark.png');
    const shotCompare = path.join(SHOT_DIR, 'compare-firefox-text-on-image.png');
    await captureFirefoxShot(`${baseUrl}/text-on-image-showcase.html?light=1`, shotLight);
    await captureFirefoxShot(`${baseUrl}/text-on-image-showcase.html`, shotDark);

    const pyAudit = `
import sys
from pathlib import Path
from PIL import Image, ImageChops, ImageDraw, ImageFont

lp, dp, cp = map(Path, sys.argv[1:4])
li = Image.open(lp).convert("RGB")
di = Image.open(dp).convert("RGB")

def luma(im):
    h = im.convert("L").histogram()
    return sum(i * c for i, c in enumerate(h)) / (sum(h) * 255.0)

def mean_diff(a, b):
    d = ImageChops.difference(a, b)
    g = getattr(d, "get_flattened_data", d.getdata)
    pts = list(g())
    return sum(r + g + b for r, g, b in pts) / (len(pts) * 3.0)

# Crop inside Card 1 mint-wave backdrop (away from text edges, right-lower quadrant of card 1)
c1_box = (360, 155, 560, 235)
c1_l = luma(li.crop(c1_box))
c1_d = luma(di.crop(c1_box))
assert c1_l > 0.65, f"Light mint card backdrop not bright enough: {c1_l:.3f}"
assert 0.50 <= c1_d <= 0.78 and c1_d < c1_l - 0.05, f"Anti-glared mint card backdrop should stay vibrantly pastel (0.50..0.78, softer than {c1_l:.3f}), got {c1_d:.3f}"

# Crop inside Standalone Photo (bottom-left preservation box, around y=625..725, x=45..360)
st_box = (45, 625, 360, 725)
st_diff = mean_diff(li.crop(st_box), di.crop(st_box))
assert st_diff < 1.5, f"Standalone bright image was altered! mean diff = {st_diff:.2f}"

# Side-by-side compare
w = min(li.width, di.width, 610)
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
draw.text((w + 18, 6), "Firefox 160 - DarkLite v1.2.2 Vibrant Pastel + Dark Ink", fill=(125, 211, 252), font=font)
canvas.paste(a, (0, 28))
canvas.paste(b, (w + 6, 28))
canvas.save(cp, optimize=True)
print(f"card1 luma {c1_l*100:.1f}% -> {c1_d*100:.1f}%, standalone diff={st_diff:.3f}/255")
`;
    const auditOut = execFileSync('python3', ['-c', pyAudit, shotLight, shotDark, shotCompare], { encoding: 'utf8' }).trim();
    pass('Captured & Pillow-audited Firefox 160 Optima text-on-image screenshots', auditOut);
    count++;

    console.log(`\n\x1b[32mALL ${count} FIREFOX 160 TEXT-ON-IMAGE CONTRAST TESTS PASSED!\x1b[0m\n`);
  } finally {
    await Promise.all([
      new Promise((r) => server.close(r)),
      new Promise((r) => cdnServer.close(r)),
    ]);
    fs.rmSync(assetDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error('\n\x1b[31mFIREFOX TEXT-ON-IMAGE E2E FAILED:\x1b[0m', err);
  process.exit(1);
});
