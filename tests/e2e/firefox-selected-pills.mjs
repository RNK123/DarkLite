#!/usr/bin/env node
/**
 * Real Firefox 160 (Gecko / Stylo) E2E + Interactive Click + Pillow Visual Audit for DarkLite v1.2.2:
 * Verifies inverted monochrome selected pills/buttons and compact square icon-only controls:
 *   1. 3-pill selector list: unselected pills (#pill1, #pill3) render dark gray + light text;
 *      selected solid-black pill (#pill2) flips to soft light gray (~#d6d8da, NOT pure #ffffff)
 *      + crisp dark charcoal ink (~#111315, contrast >= 10:1) with data-dl-inv-ctrl="1".
 *   2. Tailwind multi-rule `bg-black text-white` pill (#twSelected) flips cleanly while
 *      `bg-gray` (#twUnselected) stays dark gray + light text.
 *   3. Compact square `↗` icon-only black-bg/white-stroke button (#iconBtnArrow) flips to
 *      soft light pill (~#d6d8da) + crisp dark `↗` stroke (~#111315).
 *   4. `[aria-selected="true"]` tab (#tabActive) with nested `<span>` + monochrome SVG icon flips
 *      to soft light pill AND keeps nested text & icon crisp dark (never white-on-white!).
 *   5. Dynamic click switching: clicking #pill3 moves `.active` + `aria-selected="true"` from
 *      #pill2 -> #pill3; within ~200ms #pill2 un-flips back to dark gray (data-dl-inv-ctrl=null)
 *      and #pill3 flips to soft light pill + crisp dark ink (data-dl-inv-ctrl="1", contrast >= 10:1).
 *   6. Preservation: dark <header>/<nav>, dark hero banner, dark [role="tooltip"], <pre><code>,
 *      and colored CTA buttons (blue/green/red) NEVER receive data-dl-inv-ctrl and stay dark/colored.
 *   7. Exact non-destructive restore on window.__darklite.disable().
 *   8. Real Firefox 160 Light vs Dark screenshots + Pillow pixel audit.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { parseColor } from '../../src/core/color-parse.js';
import { relativeLuminance, contrastRatio } from '../../src/core/color-math.js';
import { FIREFOX_BIN, loadFirefoxExtBundles, serveFirefoxExtBundle, buildFirefoxExtHeadHtml } from './ff-ext-shim.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '../..');
const FIX_DIR = path.join(ROOT, 'tests', 'fixtures');
const SHOT_DIR = path.join(__dirname, 'screenshots');
fs.mkdirSync(SHOT_DIR, { recursive: true });

function colorInfo(str) {
  const p = parseColor(str);
  if (!p) throw new Error(`Unparseable Gecko computed color: ${JSON.stringify(str)}`);
  return { r: p[0], g: p[1], b: p[2], a: p[3], lum: relativeLuminance(p[0], p[1], p[2]), raw: p };
}

function assertInvertedLightPill(entry, label) {
  assert.equal(entry.invCtrl, '1', `${label}: expected data-dl-inv-ctrl="1", got ${entry.invCtrl}`);
  const bg = colorInfo(entry.bg);
  const fg = colorInfo(entry.fg);
  assert.ok(bg.lum >= 0.50 && bg.lum <= 0.84, `${label}: expected soft light gray bg (lum 0.50..0.84), got ${entry.bg} (lum=${bg.lum.toFixed(3)})`);
  assert.ok(bg.r < 248 && bg.g < 248 && bg.b < 248, `${label}: bg must NOT be blinding pure white, got ${entry.bg}`);
  assert.ok(fg.lum <= 0.05, `${label}: expected crisp dark ink fg (lum <= 0.05), got ${entry.fg} (lum=${fg.lum.toFixed(3)})`);
  const ratio = contrastRatio(bg.raw, fg.raw);
  assert.ok(ratio >= 10.0, `${label}: expected AAA contrast >= 10:1, got ${ratio.toFixed(2)}:1 (${entry.bg} / ${entry.fg})`);
  return { bg, fg, ratio };
}

function assertUnselectedDarkPill(entry, label) {
  assert.equal(entry.invCtrl, null, `${label}: expected data-dl-inv-ctrl=null, got ${entry.invCtrl}`);
  const bg = colorInfo(entry.bg);
  const fg = colorInfo(entry.fg);
  assert.ok(bg.lum < 0.12, `${label}: unselected pill bg must stay dark, got ${entry.bg} (lum=${bg.lum.toFixed(3)})`);
  assert.ok(fg.lum > 0.50, `${label}: unselected pill fg must stay light, got ${entry.fg} (lum=${fg.lum.toFixed(3)})`);
  const ratio = contrastRatio(bg.raw, fg.raw);
  assert.ok(ratio >= 7.0, `${label}: unselected pill contrast should be >= 7:1, got ${ratio.toFixed(2)}:1`);
  return { bg, fg, ratio };
}

function buildProbeSnippet() {
  return `<script>
window.addEventListener('load', () => {
  const snap = (id) => {
    const el = document.getElementById(id);
    const s = getComputedStyle(el);
    return {
      bg: s.backgroundColor,
      fg: s.color,
      border: s.borderColor,
      stroke: s.stroke,
      fill: s.fill,
      filter: s.filter,
      invCtrl: el.getAttribute('data-dl-inv-ctrl'),
      invAttr: el.getAttribute('data-dl-inv'),
      ariaSelected: el.getAttribute('aria-selected'),
      rect: el.getBoundingClientRect().toJSON(),
    };
  };

  setTimeout(() => {
    try {
      const initial = {
        pill1: snap('pill1'),
        pill2: snap('pill2'),
        pill3: snap('pill3'),
        twUnselected: snap('twUnselected'),
        twSelected: snap('twSelected'),
        iconBtnArrow: snap('iconBtnArrow'),
        iconBtnArrowSvg: snap('iconBtnArrowSvg'),
        iconBtnArrowPath: snap('iconBtnArrowPath'),
        tabInactive: snap('tabInactive'),
        tabActive: snap('tabActive'),
        tabActiveLabel: snap('tabActiveLabel'),
        tabActiveIcon: snap('tabActiveIcon'),
        siteHeader: snap('siteHeader'),
        topNav: snap('topNav'),
        darkHero: snap('darkHero'),
        darkTooltip: snap('darkTooltip'),
        darkCode: snap('darkCode'),
        darkCodeInner: snap('darkCodeInner'),
        ctaBlue: snap('ctaBlue'),
        ctaGreen: snap('ctaGreen'),
        ctaRed: snap('ctaRed'),
      };

      // Dynamic click switch: select pill3 (deselecting pill2)
      document.getElementById('pill3').click();

      setTimeout(() => {
        try {
          const afterClick = {
            pill1: snap('pill1'),
            pill2: snap('pill2'),
            pill3: snap('pill3'),
          };

          window.__darklite.disable();
          const afterRestore = {
            bodyBg: getComputedStyle(document.body).backgroundColor,
            pill2Bg: getComputedStyle(document.getElementById('pill2')).backgroundColor,
            pill3Bg: getComputedStyle(document.getElementById('pill3')).backgroundColor,
            pill3Fg: getComputedStyle(document.getElementById('pill3')).color,
            anyInvCtrlLeft: document.querySelectorAll('[data-dl-inv-ctrl]').length,
            adopted: document.adoptedStyleSheets.length,
          };

          fetch('/__report', {
            method: 'POST',
            body: JSON.stringify({ initial, afterClick, afterRestore }),
          });
        } catch (err) {
          fetch('/__report', { method: 'POST', body: JSON.stringify({ error: String(err && err.stack || err) }) });
        }
      }, 240);
    } catch (err) {
      fetch('/__report', { method: 'POST', body: JSON.stringify({ error: String(err && err.stack || err) }) });
    }
  }, 600);
});
</script>`;
}

async function runFirefoxPage(url, waitReport, timeoutMs = 22000) {
  const prof = fs.mkdtempSync(path.join(os.tmpdir(), 'darklite-ff-pills-'));
  const proc = spawn(FIREFOX_BIN, [
    '--headless', '--no-remote', '--profile', prof,
    '--window-size=1220,760', url,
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
  for (let attempt = 0; attempt < 2; attempt++) {
    const prof = fs.mkdtempSync(path.join(os.tmpdir(), 'darklite-ff-pillshot-'));
    let stderr = '';
    try {
      await new Promise((resolve, reject) => {
        const p = spawn(FIREFOX_BIN, [
          '--headless', '--no-remote', '--profile', prof,
          '--window-size=1220,760', '--screenshot', outPath, url,
        ], { stdio: ['ignore', 'pipe', 'pipe'] });
        p.stderr.on('data', (d) => (stderr += d.toString()));
        const timer = setTimeout(() => { p.kill('SIGKILL'); reject(new Error(`Screenshot timeout for ${url}`)); }, 35000);
        p.on('exit', (code, sig) => {
          clearTimeout(timer);
          if (code === 0) resolve();
          else reject(new Error(`Firefox screenshot exited with code=${code} sig=${sig}: ${stderr}`));
        });
      });
      if (fs.existsSync(outPath)) return;
      if (attempt === 1) {
        throw new Error(`Firefox screenshot exited 0 without creating ${outPath}: ${stderr}`);
      }
      await new Promise((r) => setTimeout(r, 400));
    } finally {
      fs.rmSync(prof, { recursive: true, force: true });
    }
  }
}

async function main() {
  const EXT_BUNDLES = loadFirefoxExtBundles();
  const pass = (name, detail = '') => console.log(`  \x1b[32m✔\x1b[0m ${name}${detail ? ` — ${detail}` : ''}`);
  let count = 0;

  console.log('\nRunning Firefox 160 Selected Monochrome Pills E2E + Visual Audit...');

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
    if (p === '/__settle.png') {
      // Tiny 1x1 transparent PNG delayed 120ms so headless Firefox --screenshot waits for initial rAF scan
      const px = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
      setTimeout(() => {
        res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'no-store' });
        res.end(px);
      }, 120);
      return;
    }
    if (p === '/selected-pills-showcase.html') {
      let html = fs.readFileSync(path.join(FIX_DIR, 'selected-pills-showcase.html'), 'utf8');
      if (u.searchParams.get('light') !== '1') {
        html = html.replace(/<head>/i, `<head>${buildFirefoxExtHeadHtml()}`);
      }
      if (u.searchParams.get('shot') === '1') {
        html = html.replace(/<\/body>/i, '<img src="/__settle.png" width="1" height="1" alt="" style="position:fixed;opacity:0;pointer-events:none"></body>');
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
    const waitP = new Promise((r) => { pendingResolve = r; });
    const data = await runFirefoxPage(`${baseUrl}/selected-pills-showcase.html?probe=1`, waitP);
    assert.ok(!data.error, data.error);
    const ini = data.initial;

    // 1. 3-pill selector list: #pill1 & #pill3 dark gray + light text; #pill2 soft light + crisp dark ink
    assertUnselectedDarkPill(ini.pill1, 'pill1 (unselected)');
    assertUnselectedDarkPill(ini.pill3, 'pill3 (unselected)');
    const p2 = assertInvertedLightPill(ini.pill2, 'pill2 (selected solid-black)');
    pass('Plan selector 3-pill list: unselected dark, selected soft-light + dark ink', `pill2 ${ini.pill2.bg} / ${ini.pill2.fg} (${p2.ratio.toFixed(1)}:1)`);
    count++;

    // 2. Tailwind multi-rule bg-black text-white pill
    assertUnselectedDarkPill(ini.twUnselected, 'twUnselected');
    const tw = assertInvertedLightPill(ini.twSelected, 'twSelected (Tailwind bg-black text-white)');
    pass('Tailwind multi-rule bg-black text-white pill flips cleanly', `${ini.twSelected.bg} / ${ini.twSelected.fg} (${tw.ratio.toFixed(1)}:1)`);
    count++;

    // 3. Compact square icon-only ↗ button (Changelog style)
    const iconBtn = assertInvertedLightPill(ini.iconBtnArrow, 'iconBtnArrow (compact square ↗)');
    const arrowStroke = colorInfo(ini.iconBtnArrowPath.stroke);
    assert.ok(arrowStroke.lum <= 0.05, `iconBtnArrow ↗ stroke must flip to crisp dark ink, got ${ini.iconBtnArrowPath.stroke}`);
    assert.equal(ini.iconBtnArrowSvg.filter, 'none', `iconBtnArrow SVG must NOT carry invert filter inside light pill, got ${ini.iconBtnArrowSvg.filter}`);
    pass('Compact square ↗ icon-only button flips to soft light + crisp dark arrow', `bg=${ini.iconBtnArrow.bg}, stroke=${ini.iconBtnArrowPath.stroke} (${iconBtn.ratio.toFixed(1)}:1)`);
    count++;

    // 4. [aria-selected="true"] tab with nested <span> + monochrome SVG icon
    assert.equal(ini.tabInactive.invCtrl, null, 'tabInactive must not have data-dl-inv-ctrl');
    const tab = assertInvertedLightPill(ini.tabActive, 'tabActive ([aria-selected="true"])');
    const tabSpanFg = colorInfo(ini.tabActiveLabel.fg);
    const tabIconFg = colorInfo(ini.tabActiveIcon.fg);
    assert.ok(tabSpanFg.lum <= 0.05, `tabActive nested <span> must stay crisp dark ink, got ${ini.tabActiveLabel.fg}`);
    assert.ok(tabIconFg.lum <= 0.05, `tabActive nested <svg> color must stay crisp dark ink, got ${ini.tabActiveIcon.fg}`);
    assert.equal(ini.tabActiveIcon.filter, 'none', `tabActive nested <svg> must NOT be inverted to white, got ${ini.tabActiveIcon.filter}`);
    pass('[aria-selected="true"] tab flips cleanly with dark nested text & SVG icon', `${ini.tabActive.bg} / ${ini.tabActiveLabel.fg} (${tab.ratio.toFixed(1)}:1)`);
    count++;

    // 5. Dynamic click switching: click #pill3 -> #pill2 un-flips back to dark gray, #pill3 flips to soft light!
    const ac = data.afterClick;
    assert.equal(ac.pill2.ariaSelected, 'false', 'pill2 should be deselected after clicking pill3');
    assert.equal(ac.pill3.ariaSelected, 'true', 'pill3 should be selected after click');
    assertUnselectedDarkPill(ac.pill1, 'afterClick pill1');
    assertUnselectedDarkPill(ac.pill2, 'afterClick pill2 (deselected)');
    const p3 = assertInvertedLightPill(ac.pill3, 'afterClick pill3 (newly selected)');
    pass('Dynamic click switch: pill2 un-flips to dark, pill3 flips to soft light', `pill3 ${ac.pill3.bg} / ${ac.pill3.fg} (${p3.ratio.toFixed(1)}:1)`);
    count++;

    // 6. Preservation: dark header/nav, hero banner, tooltip, code block, colored CTAs MUST NOT flip!
    for (const [id, label] of [
      ['siteHeader', 'dark <header>'],
      ['topNav', 'dark <nav>'],
      ['darkHero', 'dark hero banner'],
      ['darkTooltip', 'dark [role="tooltip"]'],
      ['darkCode', 'dark <pre> code block'],
      ['darkCodeInner', 'dark <code> inner'],
    ]) {
      assert.equal(ini[id].invCtrl, null, `${label} must NOT have data-dl-inv-ctrl`);
      const bg = colorInfo(ini[id].bg);
      if (bg.a > 0.5) {
        assert.ok(bg.lum < 0.14, `${label} must stay dark, got ${ini[id].bg} (lum=${bg.lum.toFixed(3)})`);
      }
    }
    for (const [id, channel, label] of [
      ['ctaBlue', 'b', 'blue CTA'],
      ['ctaGreen', 'g', 'green CTA'],
      ['ctaRed', 'r', 'red CTA'],
    ]) {
      assert.equal(ini[id].invCtrl, null, `${label} must NOT have data-dl-inv-ctrl`);
      const bg = colorInfo(ini[id].bg);
      const spread = Math.max(bg.r, bg.g, bg.b) - Math.min(bg.r, bg.g, bg.b);
      assert.ok(spread > 35, `${label} must keep its vivid hue, got ${ini[id].bg}`);
      assert.ok(bg[channel] >= Math.max(bg.r, bg.g, bg.b) - 5, `${label} lost primary channel ${channel}: ${ini[id].bg}`);
    }
    pass('Preservation: header, nav, hero, tooltip, code block, and blue/green/red CTAs untouched');
    count++;

    // 7. Exact non-destructive restore on disable()
    const r = data.afterRestore;
    assert.equal(r.bodyBg, 'rgb(255, 255, 255)', `body bg after disable: ${r.bodyBg}`);
    assert.equal(r.pill2Bg, 'rgb(244, 244, 245)', `pill2 bg after disable: ${r.pill2Bg}`);
    assert.equal(r.pill3Bg, 'rgb(17, 17, 17)', `pill3 (selected) bg after disable: ${r.pill3Bg}`);
    assert.equal(r.pill3Fg, 'rgb(255, 255, 255)', `pill3 (selected) fg after disable: ${r.pill3Fg}`);
    assert.equal(r.anyInvCtrlLeft, 0, `Expected 0 [data-dl-inv-ctrl] after disable, got ${r.anyInvCtrlLeft}`);
    assert.equal(r.adopted, 0, `Expected 0 adoptedStyleSheets after disable, got ${r.adopted}`);
    pass('Exact non-destructive DOM restore on disable()');
    count++;

    // 8. Capture real Firefox 160 Light & Dark screenshots + Pillow visual verification
    const shotLight = path.join(SHOT_DIR, 'firefox-selected-pills-light.png');
    const shotDark = path.join(SHOT_DIR, 'firefox-selected-pills-dark.png');
    const shotCompare = path.join(SHOT_DIR, 'compare-firefox-selected-pills.png');
    await captureFirefoxShot(`${baseUrl}/selected-pills-showcase.html?light=1&shot=1`, shotLight);
    await captureFirefoxShot(`${baseUrl}/selected-pills-showcase.html?shot=1`, shotDark);

    // Use real Gecko bounding boxes from initial probe for exact Pillow pixel sampling!
    const boxes = JSON.stringify({
      pill1: ini.pill1.rect,
      pill2: ini.pill2.rect,
      iconBtn: ini.iconBtnArrow.rect,
      darkHero: ini.darkHero.rect,
      ctaBlue: ini.ctaBlue.rect,
    });

    const pyAudit = `
import json, sys
from pathlib import Path
from PIL import Image, ImageDraw, ImageFont

lp, dp, cp = map(Path, sys.argv[1:4])
boxes = json.loads(sys.argv[4])
li = Image.open(lp).convert("RGB")
di = Image.open(dp).convert("RGB")

def sample_bg_median(im, r, pad_x=0.62, pad_x2=0.78, pad_y=0.25, pad_y2=0.75):
    x1 = int(r["left"] + r["width"] * pad_x)
    x2 = int(r["left"] + r["width"] * pad_x2)
    y1 = int(r["top"] + r["height"] * pad_y)
    y2 = int(r["top"] + r["height"] * pad_y2)
    crop = im.crop((x1, y1, max(x1+2, x2), max(y1+2, y2)))
    g = getattr(crop, "get_flattened_data", crop.getdata)
    pts = list(g())
    rs = sorted(p[0] for p in pts)
    gs = sorted(p[1] for p in pts)
    bs = sorted(p[2] for p in pts)
    m = len(pts) // 2
    return (rs[m], gs[m], bs[m])

def luma(rgb):
    return (0.2126 * rgb[0] + 0.7152 * rgb[1] + 0.0722 * rgb[2]) / 255.0

p1_d = sample_bg_median(di, boxes["pill1"])
p2_l = sample_bg_median(li, boxes["pill2"])
p2_d = sample_bg_median(di, boxes["pill2"])
hero_d = sample_bg_median(di, boxes["darkHero"], 0.75, 0.94, 0.25, 0.75)
cta_d = sample_bg_median(di, boxes["ctaBlue"], 0.08, 0.20, 0.15, 0.30)

assert luma(p1_d) < 0.22, f"Dark unselected pill1 too bright: {p1_d}"
assert luma(p2_l) < 0.12, f"Light-mode selected pill2 should be black: {p2_l}"
assert 0.65 <= luma(p2_d) <= 0.90, f"Dark-mode selected pill2 should be soft light gray: {p2_d}"
assert luma(hero_d) < 0.20, f"Dark hero banner should remain dark: {hero_d}"
assert cta_d[2] > cta_d[0] + 40, f"Blue CTA should remain blue: {cta_d}"

# Side-by-side comparison PNG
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
draw.text((w + 18, 6), "Firefox 160 - DarkLite v1.2.2 Inverted Pills", fill=(125, 211, 252), font=font)
canvas.paste(a, (0, 28))
canvas.paste(b, (w + 6, 28))
canvas.save(cp, optimize=True)
print(f"pill1_dark=rgb{p1_d}, pill2_light=rgb{p2_l} -> pill2_dark=rgb{p2_d}, hero_dark=rgb{hero_d}, ctaBlue=rgb{cta_d}")
`;
    const auditOut = execFileSync('python3', ['-c', pyAudit, shotLight, shotDark, shotCompare, boxes], { encoding: 'utf8' }).trim();
    pass('Captured & Pillow-audited Firefox 160 selected-pills screenshots', auditOut);
    count++;

    console.log(`\n\x1b[32mALL ${count} FIREFOX 160 SELECTED MONOCHROME PILLS TESTS PASSED!\x1b[0m\n`);
  } finally {
    server.closeAllConnections?.();
    await new Promise((r) => server.close(r));
  }
}

main().catch((err) => {
  console.error('\n\x1b[31mFIREFOX SELECTED PILLS E2E FAILED:\x1b[0m', err);
  process.exit(1);
});
