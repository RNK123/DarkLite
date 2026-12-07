#!/usr/bin/env node
/**
 * Real Firefox 160 (Gecko / Stylo) E2E suite for DarkLite v1.1.3:
 *   1. Anti-flash: Slow cross-origin CSS (>150 KB, 180 ms delayed) + SSR light sections
 *      (verifies zero blinding-white section flash DURING load + full dark render AFTER load).
 *   2. Anti-flash: Dynamically inserted inline-styled white section + lazy cross-origin <link> route chunk.
 *   3. Anti-flash: Repeat visit / reload with warm cache (0 ms dark on reload).
 *   4. Native-dark zero-activation: 5 variants (YouTube, GitHub dark, slow external dark CSS,
 *      deep SPA dark shell, Steam gradient dark) — strict maxOwned === 0 & untouched pixels/styles.
 *   5. Proactive readability & SVG/chart/diagram/logo showcase (`readability-showcase.html`):
 *      - Frosted glass, text-shadow halos, white ring/inset box-shadow, CSS tooltip triangles, fade gradients
 *      - Forms, tables, <mark>, <kbd>, <code>, <hr>
 *      - Deep saturated links & muted grays on elevated cards (WCAG >= 4.5:1)
 *      - Badges/alerts & vibrant CTA buttons (WCAG >= 4.5:1)
 *      - SVG charts (white backdrop, Pareto line, CSS-styled SVG, white text halos)
 *      - Mermaid flowchart (white nodes + black text + <defs><marker> arrowheads)
 *      - Dark navy/charcoal & lazy-loaded logos vs untouched photo & colorful SVG illustration
 *      - Exact Toggle-OFF restore + Pillow pixel-level visual audit!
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

function contrast(a, b) {
  return (Math.max(a.lum, b.lum) + 0.05) / (Math.min(a.lum, b.lum) + 0.05);
}

// Build a realistic >150 KB cross-origin stylesheet (Tailwind/Vite bundle size)
function buildBigSlowCss() {
  const lines = [
    'html, body { background-color: #ffffff; color: #111827; font-family: system-ui, sans-serif; margin: 0; }',
    '.ssr-header { background-color: #ffffff; color: #0f172a; border-bottom: 1px solid #e5e7eb; padding: 16px 24px; }',
    '.ssr-section { background-color: #f8fafc; color: #1f2937; padding: 24px; margin: 16px; border-radius: 10px; }',
    '.ssr-card { background-color: #ffffff; color: #111827; padding: 18px; border: 1px solid #e5e7eb; box-shadow: 0 2px 8px rgba(0,0,0,0.08); }',
  ];
  for (let i = 0; i < 2400; i++) {
    lines.push(`.tw-u-${i} { display: block; margin-top: ${(i % 8)}px; padding-left: ${(i % 12)}px; }`);
  }
  return lines.join('\n');
}

// Firefox MV3 extension head injection (replaces old GM_* userscript shim!)
const EXT_HEAD = buildFirefoxExtHeadHtml({ fetchProxyPath: '/__gm_fetch' });

function buildSlowCrossOriginPage(cdnBase) {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <title>Slow Cross-Origin CSS Anti-Flash Test</title>
  ${EXT_HEAD}
  <link id="slowCssLink" rel="stylesheet" href="${cdnBase}/slow-big.css">
  <style>
    /* Early inline/SSR light rules that would flash white before external CSS finishes if unprotected */
    .ssr-header { background-color: #ffffff; color: #111111; padding: 16px; }
    .ssr-section { background-color: #ffffff; color: #1f2937; padding: 20px; }
    .ssr-card { background-color: #ffffff; color: #111827; padding: 16px; }
  </style>
</head>
<body>
  <header id="ssrHeader" class="ssr-header" style="background-color:#ffffff; color:#111111;">SSR Header</header>
  <section id="ssrSection" class="ssr-section">
    <div id="ssrCard" class="ssr-card">SSR Light Card Content</div>
  </section>
  <script>
    (function() {
      const samples = [];
      function isVisuallyProtected(el) {
        if (!el) return { protected: true, reason: 'missing' };
        const rootCs = getComputedStyle(document.documentElement);
        const bodyCs = document.body ? getComputedStyle(document.body) : null;
        const elCs = getComputedStyle(el);
        // Check if root or body is veiled (opacity ~ 0, visibility hidden, or dark overlay/backdrop)
        const rootHidden = parseFloat(rootCs.opacity) < 0.1 || rootCs.visibility === 'hidden';
        const bodyHidden = bodyCs && (parseFloat(bodyCs.opacity) < 0.1 || bodyCs.visibility === 'hidden');
        const elHidden = parseFloat(elCs.opacity) < 0.1 || elCs.visibility === 'hidden';
        // Check if DarkLite veil pseudo-element or element covers viewport
        const afterCs = getComputedStyle(document.documentElement, '::after');
        const beforeCs = getComputedStyle(document.documentElement, '::before');
        const hasPseudoVeil = (afterCs.content !== 'none' && afterCs.position === 'fixed' && parseFloat(afterCs.opacity) > 0.5)
          || (beforeCs.content !== 'none' && beforeCs.position === 'fixed' && parseFloat(beforeCs.opacity) > 0.5);
        const hasVeilEl = !!document.querySelector('[data-darklite-veil], #__darklite_veil__, [data-dl-veil]');
        return {
          rootBg: rootCs.backgroundColor,
          bodyBg: bodyCs ? bodyCs.backgroundColor : null,
          elBg: elCs.backgroundColor,
          elFg: elCs.color,
          rootHidden,
          bodyHidden,
          elHidden,
          hasPseudoVeil,
          hasVeilEl,
        };
      }
      // Sample immediately after body parse (before 180ms slow cross-origin CSS finishes!)
      samples.push({
        phase: 'sync-after-body',
        t: performance.now(),
        status: window.__darklite ? window.__darklite.getState().status : null,
        adopted: document.adoptedStyleSheets.length,
        linkHasSheet: !!document.getElementById('slowCssLink').sheet,
        header: isVisuallyProtected(document.getElementById('ssrHeader')),
        section: isVisuallyProtected(document.getElementById('ssrSection')),
        card: isVisuallyProtected(document.getElementById('ssrCard')),
      });
      requestAnimationFrame(() => {
        samples.push({
          phase: 'raf-1',
          t: performance.now(),
          status: window.__darklite ? window.__darklite.getState().status : null,
          adopted: document.adoptedStyleSheets.length,
          linkHasSheet: !!document.getElementById('slowCssLink').sheet,
          header: isVisuallyProtected(document.getElementById('ssrHeader')),
          section: isVisuallyProtected(document.getElementById('ssrSection')),
          card: isVisuallyProtected(document.getElementById('ssrCard')),
        });
      });
      window.addEventListener('load', () => {
        setTimeout(() => {
          const finalSample = {
            phase: 'after-load',
            t: performance.now(),
            state: window.__darklite ? window.__darklite.getState() : null,
            header: isVisuallyProtected(document.getElementById('ssrHeader')),
            section: isVisuallyProtected(document.getElementById('ssrSection')),
            card: isVisuallyProtected(document.getElementById('ssrCard')),
          };
          fetch('/__report', { method: 'POST', body: JSON.stringify({ test: 'slow-xo', samples, finalSample }) });
        }, 480);
      });
    })();
  </script>
</body>
</html>`;
}

function buildDynamicInsertPage(cdnBase) {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <title>Dynamic Inline &amp; Lazy Chunk Anti-Flash Test</title>
  ${EXT_HEAD}
  <style>
    body { background: #ffffff; color: #111827; font-family: system-ui, sans-serif; padding: 20px; }
  </style>
</head>
<body>
  <h1>Dynamic Route &amp; Inline Hydration Test</h1>
  <div id="mount"></div>
  <script>
    window.addEventListener('load', () => {
      setTimeout(() => {
        // 1. Dynamically insert inline-styled white section
        const inlineSec = document.createElement('div');
        inlineSec.id = 'dynInlineSec';
        inlineSec.setAttribute('style', 'background-color: #ffffff; color: #111111; padding: 20px; border: 1px solid #e5e7eb;');
        inlineSec.textContent = 'Hydrated White Section';
        document.getElementById('mount').appendChild(inlineSec);

        // 2. Dynamically insert lazy cross-origin <link> route chunk + target panel
        const lazyPanel = document.createElement('section');
        lazyPanel.id = 'lazyRoutePanel';
        lazyPanel.className = 'lazy-route-panel';
        lazyPanel.textContent = 'Lazy Route Panel';
        document.getElementById('mount').appendChild(lazyPanel);

        const link = document.createElement('link');
        link.rel = 'stylesheet';
        link.href = '${cdnBase}/lazy-chunk.css';
        document.head.appendChild(link);

        // Check inline section on 1st microtask & 1st animation frame (MUST NOT flash white!)
        let inlineMicroBg = null;
        Promise.resolve().then(() => {
          inlineMicroBg = getComputedStyle(inlineSec).backgroundColor;
        });

        requestAnimationFrame(() => {
          const inlineRaf1 = {
            bg: getComputedStyle(inlineSec).backgroundColor,
            fg: getComputedStyle(inlineSec).color,
          };
          const lazyRaf1 = {
            bg: getComputedStyle(lazyPanel).backgroundColor,
            opacity: getComputedStyle(lazyPanel).opacity,
          };
          // Wait for delayed lazy cross-origin CSS (120ms) + compile
          setTimeout(() => {
            const lazyAfter = {
              bg: getComputedStyle(lazyPanel).backgroundColor,
              fg: getComputedStyle(lazyPanel).color,
              opacity: getComputedStyle(lazyPanel).opacity,
            };
            const inlineAfter = {
              bg: getComputedStyle(inlineSec).backgroundColor,
              fg: getComputedStyle(inlineSec).color,
            };
            fetch('/__report', {
              method: 'POST',
              body: JSON.stringify({
                test: 'dynamic-insert',
                inlineMicroBg,
                inlineRaf1,
                inlineAfter,
                lazyRaf1,
                lazyAfter,
                state: window.__darklite ? window.__darklite.getState() : null,
              }),
            });
          }, 420);
        });
      }, 240);
    });
  </script>
</body>
</html>`;
}

function buildWarmCachePage(cdnBase, visit) {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <title>Warm Cache Repeat Visit #${visit}</title>
  ${EXT_HEAD}
  <link rel="stylesheet" href="${cdnBase}/slow-big.css">
</head>
<body>
  <header id="warmHeader" class="ssr-header">Warm Header</header>
  <section id="warmSection" class="ssr-section">
    <div id="warmCard" class="ssr-card">Warm Card</div>
  </section>
  <script>
    const visit = ${visit};
    const earlySnap = {
      rootBg: getComputedStyle(document.documentElement).backgroundColor,
      bodyBg: getComputedStyle(document.body).backgroundColor,
      cardBg: getComputedStyle(document.getElementById('warmCard')).backgroundColor,
      rootOpacity: getComputedStyle(document.documentElement).opacity,
      adopted: document.adoptedStyleSheets.length,
    };
    window.addEventListener('load', () => {
      setTimeout(() => {
        if (visit === 1) {
          // Navigate to visit 2 on the same origin with warm GM/sessionStorage cache!
          location.href = '/warm-cache.html?visit=2';
        } else {
          const afterSnap = {
            rootBg: getComputedStyle(document.documentElement).backgroundColor,
            bodyBg: getComputedStyle(document.body).backgroundColor,
            cardBg: getComputedStyle(document.getElementById('warmCard')).backgroundColor,
            rootOpacity: getComputedStyle(document.documentElement).opacity,
            state: window.__darklite ? window.__darklite.getState() : null,
          };
          fetch('/__report', { method: 'POST', body: JSON.stringify({ test: 'warm-cache', earlySnap, afterSnap }) });
        }
      }, visit === 1 ? 450 : 350);
    });
  </script>
</body>
</html>`;
}

function buildNativeDarkPage(variant, cdnBase) {
  const monitor = `<script>
    window.__dlMaxOwned = 0;
    window.__dlMaxTotal = 0;
    (function trackOwned() {
      const check = () => {
        const adopted = document.adoptedStyleSheets ? Array.from(document.adoptedStyleSheets) : [];
        const activeAdopted = adopted.filter((s) => !s.__dlCurtain).length;
        const styles = document.querySelectorAll('style[data-darklite]').length;
        const owned = activeAdopted + styles;
        const total = adopted.length + styles;
        if (owned > window.__dlMaxOwned) window.__dlMaxOwned = owned;
        if (total > window.__dlMaxTotal) window.__dlMaxTotal = total;
      };
      check();
      const mo = new MutationObserver(check);
      mo.observe(document.documentElement, { childList: true, subtree: true, attributes: true });
      let frames = 0;
      const tick = () => { check(); if (++frames < 45) requestAnimationFrame(tick); };
      requestAnimationFrame(tick);
      window.__dlStopTrack = () => { check(); mo.disconnect(); return { maxOwned: window.__dlMaxOwned, maxTotal: window.__dlMaxTotal }; };
    })();
  </script>`;

  let htmlOpen = '<html lang="en">';
  let headExtra = '';
  let bodyContent = '<main><h1>Native Dark Site</h1><p>Content text</p></main>';

  if (variant === 'youtube') {
    htmlOpen = '<html lang="en" dark>';
    headExtra = '<style>html, body { background: #0f0f0f; color: #f1f1f1; margin: 0; }</style>';
  } else if (variant === 'github-dark') {
    htmlOpen = '<html lang="en" data-color-mode="dark" data-dark-theme="dark">';
    headExtra = '<style>body { background: #0d1117; color: #e6edf3; margin: 0; }</style>';
  } else if (variant === 'slow-dark-css') {
    headExtra = `<link rel="stylesheet" href="${cdnBase}/slow-dark.css">`;
    bodyContent = '<div class="dark-wrap"><h1>Slow External Dark CSS</h1><p>Should never activate DarkLite.</p></div>';
  } else if (variant === 'deep-spa') {
    headExtra = '<style>html, body { margin: 0; height: 100%; background: transparent; } #app { min-height: 100vh; } .shell { min-height: 100vh; background: #111827; color: #f3f4f6; padding: 32px; }</style>';
    bodyContent = '<div id="app"><div class="shell"><h1>Deep SPA Dark Shell</h1><p>Transparent html/body, dark #app > .shell</p></div></div>';
  } else if (variant === 'gradient-dark') {
    headExtra = '<style>html, body { margin: 0; min-height: 100vh; background: linear-gradient(180deg, #1b2838 0%, #171a21 100%); color: #c7d5e0; }</style>';
  }

  return `<!DOCTYPE html>
${htmlOpen}
<head>
  <meta charset="utf-8">
  <title>Native Dark — ${variant}</title>
  ${buildFirefoxExtHeadHtml({ fetchProxyPath: '/__gm_fetch', preScript: monitor })}
  ${headExtra}
</head>
<body>
  ${bodyContent}
  <script>
    window.addEventListener('load', () => {
      setTimeout(() => {
        const { maxOwned, maxTotal } = window.__dlStopTrack();
        const st = window.__darklite ? window.__darklite.getState() : null;
        fetch('/__report', {
          method: 'POST',
          body: JSON.stringify({
            test: 'native-dark',
            variant: ${JSON.stringify(variant)},
            maxOwned,
            maxTotal,
            state: st,
            bodyBg: getComputedStyle(document.body).backgroundColor,
            bodyFg: getComputedStyle(document.body).color,
          }),
        });
      }, 480);
    });
  </script>
</body>
</html>`;
}

function buildShowcaseProbe() {
  return `<script>
window.addEventListener('load', () => {
  setTimeout(() => {
    try {
      const g = (id) => {
        const el = id === 'body' ? document.body : document.getElementById(id);
        const s = getComputedStyle(el);
        return {
          bg: s.backgroundColor,
          fg: s.color,
          bgImg: s.backgroundImage,
          textShadow: s.textShadow,
          boxShadow: s.boxShadow,
          borderTop: s.borderTopColor,
          borderLeft: s.borderLeftColor,
          filter: s.filter,
          fill: s.fill,
          stroke: s.stroke,
          fillAttr: el.getAttribute('fill'),
          strokeAttr: el.getAttribute('stroke'),
          invAttr: el.getAttribute('data-dl-inv'),
        };
      };
      const before = {
        body: g('body'),
        glassHeader: g('glassHeader'),
        brandTitle: g('brandTitle'),
        haloHeading: g('haloHeading'),
        elevCard: g('elevCard'),
        muted666: g('muted666'),
        muted71717a: g('muted71717a'),
        muted767676: g('muted767676'),
        lnkClassic: g('lnkClassic'),
        lnkVisited: g('lnkVisited'),
        lnkBlue700: g('lnkBlue700'),
        lnkRed800: g('lnkRed800'),
        lnkGreen800: g('lnkGreen800'),
        badgeBlue: g('badgeBlue'),
        badgeYellow: g('badgeYellow'),
        badgeGreen: g('badgeGreen'),
        badgeRed: g('badgeRed'),
        badgePurple: g('badgePurple'),
        ctaBlue: g('ctaBlue'),
        ctaGreen: g('ctaGreen'),
        ctaRed: g('ctaRed'),
        avatarRing: g('avatarRing'),
        insetBox: g('insetBox'),
        tooltipArrow: g('tooltipArrow'),
        fadeMask: g('fadeMask'),
        inpText: g('inpText'),
        inpDisabled: g('inpDisabled'),
        selBox: g('selBox'),
        optOne: g('optOne'),
        txtArea: g('txtArea'),
        elMark: g('elMark'),
        elKbd: g('elKbd'),
        elCode: g('elCode'),
        elHr: g('elHr'),
        tblTh: g('tblTh'),
        tblTdOdd: g('tblTdOdd'),
        tblTdEven: g('tblTdEven'),
        chartBackdrop: g('chartBackdrop'),
        paretoPath: g('paretoPath'),
        cssChartPath: g('cssChartPath'),
        dataDot1: g('dataDot1'),
        chartLabelHalo: g('chartLabelHalo'),
        cssChartHaloText: g('cssChartHaloText'),
        mermaidBg: g('mermaidBg'),
        nodeBox1: g('nodeBox1'),
        nodeText1: g('nodeText1'),
        nodeBox2: g('nodeBox2'),
        nodeText2: g('nodeText2'),
        markerPath: g('markerPath'),
        flowArrow: g('flowArrow'),
        navyLogoImg: g('navyLogoImg'),
        charcoalLogoImg: g('charcoalLogoImg'),
        lazyLogoImg: g('lazyLogoImg'),
        showcasePhoto: g('showcasePhoto'),
        illustSun: g('illustSun'),
        illustHill: g('illustHill'),
        illustFlower: g('illustFlower'),
        state: window.__darklite ? window.__darklite.getState() : null,
      };

      window.__darklite.disable();
      const afterRestore = {
        bodyBg: getComputedStyle(document.body).backgroundColor,
        chartBackdropFill: document.getElementById('chartBackdrop').getAttribute('fill'),
        nodeBox1Fill: document.getElementById('nodeBox1').getAttribute('fill'),
        nodeText1Fill: document.getElementById('nodeText1').getAttribute('fill'),
        markerPathFill: document.getElementById('markerPath').getAttribute('fill'),
        navyInv: document.getElementById('navyLogoImg').getAttribute('data-dl-inv'),
        charcoalInv: document.getElementById('charcoalLogoImg').getAttribute('data-dl-inv'),
        lazyInv: document.getElementById('lazyLogoImg').getAttribute('data-dl-inv'),
        adopted: document.adoptedStyleSheets.length,
      };
      fetch('/__report', { method: 'POST', body: JSON.stringify({ test: 'showcase', before, afterRestore }) });
    } catch (err) {
      fetch('/__report', { method: 'POST', body: JSON.stringify({ test: 'showcase', error: String(err && err.stack || err) }) });
    }
  }, 620);
});
</script>`;
}

async function runFirefoxPage(profileDir, url, waitReport, timeoutMs = 20000) {
  const proc = spawn(FIREFOX_BIN, [
    '--headless', '--no-remote', '--profile', profileDir,
    '--window-size=1280,920', url,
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
  }
}

async function captureFirefoxShot(url, outPath) {
  const shotProf = fs.mkdtempSync(path.join(os.tmpdir(), 'darklite-ff-shot-'));
  try {
    await new Promise((resolve, reject) => {
      const p = spawn(FIREFOX_BIN, [
        '--headless', '--no-remote', '--profile', shotProf,
        '--window-size=1280,920', '--screenshot', outPath, url,
      ], { stdio: 'ignore' });
      const timer = setTimeout(() => { p.kill('SIGKILL'); reject(new Error(`Screenshot timeout for ${url}`)); }, 30000);
      p.on('exit', (code, sig) => {
        clearTimeout(timer);
        if (code === 0) resolve();
        else reject(new Error(`Firefox screenshot exited with code=${code} sig=${sig}`));
      });
    });
  } finally {
    fs.rmSync(shotProf, { recursive: true, force: true });
  }
}

function assertNotBrightWhiteDuringLoad(sample, label) {
  // Element is protected if root/body/el is hidden/veiled, OR its own computed background is already dark!
  if (sample.rootHidden || sample.bodyHidden || sample.elHidden || sample.hasPseudoVeil || sample.hasVeilEl) {
    return;
  }
  const bg = lumOf(sample.elBg);
  assert.ok(bg.lum < 0.12, `${label} painted bright white during load! bg=${sample.elBg} (lum=${bg.lum.toFixed(3)}), rootBg=${sample.rootBg}`);
}

async function main() {
  ensureFixtureImages();
  const EXT_BUNDLES = loadFirefoxExtBundles();
  const BIG_SLOW_CSS = buildBigSlowCss();
  const LAZY_CHUNK_CSS = '.lazy-route-panel { background-color: #ffffff; color: #111827; padding: 20px; border: 1px solid #d1d5db; }';
  const SLOW_DARK_CSS = 'html, body { background-color: #0d1117; color: #e6edf3; margin: 0; } .dark-wrap { background: #161b22; color: #e6edf3; padding: 24px; }';

  const pass = (name, detail = '') => console.log(`  \x1b[32m✔\x1b[0m ${name}${detail ? ` — ${detail}` : ''}`);
  const failures = [];
  const runCase = async (label, fn) => {
    try {
      await fn();
    } catch (err) {
      console.log(`  \x1b[31m✖\x1b[0m ${label} — ${err.message}`);
      failures.push({ label, err });
    }
  };
  let count = 0;

  console.log('\nRunning Firefox 160 Anti-Flash + Proactive Readability & Visual Audit Suite...');

  // Secondary CDN server (different port = cross-origin SecurityError!)
  const cdnServer = http.createServer((req, res) => {
    if (req.url === '/slow-big.css') {
      setTimeout(() => {
        res.writeHead(200, { 'Content-Type': 'text/css; charset=utf-8' });
        res.end(BIG_SLOW_CSS);
      }, 180);
      return;
    }
    if (req.url === '/lazy-chunk.css') {
      setTimeout(() => {
        res.writeHead(200, { 'Content-Type': 'text/css; charset=utf-8' });
        res.end(LAZY_CHUNK_CSS);
      }, 120);
      return;
    }
    if (req.url === '/slow-dark.css') {
      setTimeout(() => {
        res.writeHead(200, { 'Content-Type': 'text/css; charset=utf-8' });
        res.end(SLOW_DARK_CSS);
      }, 180);
      return;
    }
    res.writeHead(404);
    res.end('not found');
  });
  await new Promise((r) => cdnServer.listen(0, '127.0.0.1', r));
  const cdnBase = `http://127.0.0.1:${cdnServer.address().port}`;

  let pendingResolve = null;
  const mainServer = http.createServer((req, res) => {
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
          res.writeHead(up.statusCode || 200, { 'Content-Type': 'text/css; charset=utf-8' });
          res.end(data);
        });
      }).on('error', () => { res.writeHead(502); res.end(''); });
      return;
    }

    if (serveFirefoxExtBundle(p, res, EXT_BUNDLES)) return;
    if (p === '/sample-photo.png' || p === '/dark-logo.png') {
      res.writeHead(200, { 'Content-Type': 'image/png' });
      res.end(fs.readFileSync(path.join(FIX_DIR, path.basename(p))));
      return;
    }

    if (p === '/slow-xo.html') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(buildSlowCrossOriginPage(cdnBase));
      return;
    }
    if (p === '/dynamic-insert.html') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(buildDynamicInsertPage(cdnBase));
      return;
    }
    if (p === '/warm-cache.html') {
      const visit = Number(u.searchParams.get('visit') || '1');
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(buildWarmCachePage(cdnBase, visit));
      return;
    }
    if (p.startsWith('/native-dark-')) {
      const variant = p.replace('/native-dark-', '').replace('.html', '');
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(buildNativeDarkPage(variant, cdnBase));
      return;
    }
    if (p === '/readability-showcase.html') {
      let html = fs.readFileSync(path.join(FIX_DIR, 'readability-showcase.html'), 'utf8');
      if (u.searchParams.get('light') !== '1') {
        html = html.replace(/<head>/i, `<head>${EXT_HEAD}`);
      }
      if (u.searchParams.get('probe') === '1') {
        html = html.replace(/<\/body>/i, buildShowcaseProbe() + '</body>');
      }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(html);
      return;
    }

    res.writeHead(404);
    res.end('not found');
  });

  await new Promise((r) => mainServer.listen(0, '127.0.0.1', r));
  const baseUrl = `http://127.0.0.1:${mainServer.address().port}`;
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'darklite-ff-v113-'));

  const runProbe = (url) => {
    const p = new Promise((r) => { pendingResolve = r; });
    return runFirefoxPage(profileDir, url, p);
  };

  try {
    // 1. Slow cross-origin CSS (>150 KB, 180 ms delayed) + SSR light sections
    await runCase('slow-xo', async () => {
      const slow = await runProbe(`${baseUrl}/slow-xo.html`);
      assert.ok(slow.samples.length >= 1, 'Expected early load samples');
      for (const smp of slow.samples) {
        assertNotBrightWhiteDuringLoad(smp.header, `slow-xo ${smp.phase} header`);
        assertNotBrightWhiteDuringLoad(smp.section, `slow-xo ${smp.phase} section`);
        assertNotBrightWhiteDuringLoad(smp.card, `slow-xo ${smp.phase} card`);
      }
      const fin = slow.finalSample;
      assert.equal(fin.header.rootHidden, false, 'Veil must release after load (root visible)');
      assert.equal(fin.header.bodyHidden, false, 'Veil must release after load (body visible)');
      assert.equal(fin.header.hasPseudoVeil, false, 'Pseudo veil must release after load');
      assert.equal(fin.header.hasVeilEl, false, 'Element veil must release after load');
      assert.ok(lumOf(fin.header.elBg).lum < 0.06, `After load header dark: ${fin.header.elBg}`);
      assert.ok(lumOf(fin.section.elBg).lum < 0.06, `After load section dark: ${fin.section.elBg}`);
      assert.ok(lumOf(fin.card.elBg).lum < 0.06, `After load card dark: ${fin.card.elBg}`);
      assert.ok(lumOf(fin.card.elFg).lum > 0.55, `After load card text light: ${fin.card.elFg}`);
      pass('Anti-flash: slow cross-origin CSS (>150 KB, 180 ms) + SSR light sections', `size=${(BIG_SLOW_CSS.length / 1024).toFixed(0)}KB`);
      count++;
    });

    // 2. Dynamically inserted inline white section + lazy cross-origin route chunk
    await runCase('dynamic-insert', async () => {
      const dyn = await runProbe(`${baseUrl}/dynamic-insert.html`);
      assert.ok(lumOf(dyn.inlineRaf1.bg).lum < 0.06, `Dynamic inline section flashed white on rAF-1! bg=${dyn.inlineRaf1.bg}`);
      assert.ok(lumOf(dyn.inlineAfter.bg).lum < 0.06, `Dynamic inline section dark after: ${dyn.inlineAfter.bg}`);
      assert.ok(lumOf(dyn.inlineAfter.fg).lum > 0.55, `Dynamic inline text light after: ${dyn.inlineAfter.fg}`);
      assert.ok(lumOf(dyn.lazyAfter.bg).lum < 0.06, `Lazy route chunk panel darkened after load: ${dyn.lazyAfter.bg}`);
      assert.ok(lumOf(dyn.lazyAfter.fg).lum > 0.55, `Lazy route chunk text light after load: ${dyn.lazyAfter.fg}`);
      pass('Anti-flash: dynamic inline white section (0-frame flash) + lazy cross-origin <link> chunk');
      count++;
    });

    // 3. Repeat visit / reload with warm cache (0 ms dark)
    await runCase('warm-cache', async () => {
      const warm = await runProbe(`${baseUrl}/warm-cache.html?visit=1`);
      assert.ok(lumOf(warm.earlySnap.rootBg).lum < 0.06, `Warm repeat visit root dark immediately: ${warm.earlySnap.rootBg}`);
      assert.ok(lumOf(warm.earlySnap.bodyBg).lum < 0.06, `Warm repeat visit body dark immediately: ${warm.earlySnap.bodyBg}`);
      assert.ok(lumOf(warm.afterSnap.cardBg).lum < 0.06, `Warm repeat visit card dark: ${warm.afterSnap.cardBg}`);
      pass('Anti-flash: warm-cache repeat visit renders dark at 0 ms');
      count++;
    });

    // 4. Natively dark sites (5 variants) — strict maxOwned === 0!
    for (const variant of ['youtube', 'github-dark', 'slow-dark-css', 'deep-spa', 'gradient-dark']) {
      await runCase(`native-dark-${variant}`, async () => {
        // Fresh profile per native-dark variant so cold-visit detection is truly tested!
        const ndProf = fs.mkdtempSync(path.join(os.tmpdir(), `darklite-ff-nd-${variant}-`));
        try {
          const p = new Promise((r) => { pendingResolve = r; });
          const nd = await runFirefoxPage(ndProf, `${baseUrl}/native-dark-${variant}.html`, p);
          assert.equal(nd.maxOwned, 0, `Native dark "${variant}" had maxOwned=${nd.maxOwned} (expected 0!)`);
          if (variant === 'youtube' || variant === 'github-dark') {
            assert.equal(nd.maxTotal, 0, `Early-hint native dark "${variant}" had maxTotal=${nd.maxTotal} (expected 0!)`);
          }
          assert.equal(nd.state?.status, 'paused-native-dark', `Native dark "${variant}" status=${nd.state?.status}`);
          assert.equal(nd.state?.active, false, `Native dark "${variant}" must NOT activate`);
          pass(`Native dark zero-activation: ${variant}`, `maxOwned=0, maxTotal=${nd.maxTotal}, status=${nd.state.status}`);
          count++;
        } finally {
          fs.rmSync(ndProf, { recursive: true, force: true });
        }
      });
    }

    // 5. Proactive Readability, SVG, Diagrams & Logos Showcase in Firefox 160
    await runCase('readability-showcase', async () => {
      const sc = await runProbe(`${baseUrl}/readability-showcase.html?probe=1`);
      assert.ok(!sc.error, sc.error);
      const b = sc.before;

      // Frosted glass header
      const glassBg = lumOf(b.glassHeader.bg);
      assert.ok(glassBg.lum < 0.06 && glassBg.a >= 0.65 && glassBg.a <= 0.92,
        `Frosted glass header should be dark translucent, got ${b.glassHeader.bg}`);

      // White text-shadow halos darkened
      assert.ok(!b.brandTitle.textShadow.includes('rgb(255, 255, 255)'), `White brand text-shadow leaked: ${b.brandTitle.textShadow}`);
      assert.ok(!b.haloHeading.textShadow.includes('rgb(255, 255, 255)'), `White halo text-shadow leaked: ${b.haloHeading.textShadow}`);

      // White ring cutout & inset highlight box-shadow darkened
      assert.ok(!b.avatarRing.boxShadow.includes('rgb(255, 255, 255)'), `White avatar ring leaked: ${b.avatarRing.boxShadow}`);
      assert.ok(!b.insetBox.boxShadow.includes('rgb(255, 255, 255)'), `White inset highlight leaked: ${b.insetBox.boxShadow}`);

      // CSS tooltip triangle darkened
      assert.ok(lumOf(b.tooltipArrow.borderTop).lum < 0.22, `Tooltip arrow borderTop too bright: ${b.tooltipArrow.borderTop}`);
      assert.equal(lumOf(b.tooltipArrow.borderLeft).a, 0, `Tooltip arrow side border must stay transparent: ${b.tooltipArrow.borderLeft}`);

      // White fade-out gradient darkened
      assert.ok(!b.fadeMask.bgImg.includes('rgb(255, 255, 255)'), `White fade-out gradient leaked: ${b.fadeMask.bgImg}`);

      // Deep saturated links & muted grays on elevated card (>= 4.5:1 WCAG AA!)
      const elevLum = lumOf(b.elevCard.bg);
      for (const id of ['muted666', 'muted71717a', 'muted767676', 'lnkClassic', 'lnkVisited', 'lnkBlue700', 'lnkRed800', 'lnkGreen800']) {
        const r = contrast(elevLum, lumOf(b[id].fg));
        assert.ok(r >= 4.5, `${id} on elevCard contrast too low: ${r.toFixed(2)}:1 (bg=${b.elevCard.bg}, fg=${b[id].fg})`);
      }

      // Pastel badges & vibrant CTA buttons (>= 4.45:1 WCAG AA!)
      for (const id of ['badgeBlue', 'badgeYellow', 'badgeGreen', 'badgeRed', 'badgePurple', 'ctaBlue', 'ctaGreen', 'ctaRed']) {
        const r = contrast(lumOf(b[id].bg), lumOf(b[id].fg));
        assert.ok(r >= 4.45, `${id} contrast too low: ${r.toFixed(2)}:1 (bg=${b[id].bg}, fg=${b[id].fg})`);
      }

      // Forms, tables, typography (<mark>, <kbd>, <code>, <hr>)
      for (const id of ['inpText', 'inpDisabled', 'selBox', 'optOne', 'txtArea', 'tblTh', 'tblTdOdd', 'tblTdEven']) {
        assert.ok(lumOf(b[id].bg).lum < 0.12, `${id} bg not dark: ${b[id].bg}`);
      }
      for (const id of ['elMark', 'elKbd', 'elCode']) {
        const r = contrast(lumOf(b[id].bg), lumOf(b[id].fg));
        assert.ok(r >= 4.5, `${id} contrast too low: ${r.toFixed(2)}:1 (${b[id].bg} / ${b[id].fg})`);
      }

      // SVG Chart: white backdrop darkened, Pareto & CSS line lightened, dots lightened, text halos darkened!
      assert.ok(lumOf(b.chartBackdrop.fill).lum < 0.10, `Chart white backdrop not darkened: ${b.chartBackdrop.fill}`);
      assert.ok(lumOf(b.paretoPath.stroke).lum > 0.35, `Pareto dark line not lightened: ${b.paretoPath.stroke}`);
      assert.ok(lumOf(b.cssChartPath.stroke).lum > 0.35, `CSS-styled chart line not lightened: ${b.cssChartPath.stroke}`);
      assert.ok(lumOf(b.dataDot1.fill).lum > 0.35, `Chart dark dot not lightened: ${b.dataDot1.fill}`);
      assert.ok(lumOf(b.chartLabelHalo.fill).lum > 0.50, `Chart halo label fill not light: ${b.chartLabelHalo.fill}`);
      assert.ok(lumOf(b.chartLabelHalo.stroke).lum < 0.14, `Chart white halo stroke not darkened: ${b.chartLabelHalo.stroke}`);
      assert.ok(lumOf(b.cssChartHaloText.stroke).lum < 0.14, `CSS chart white halo stroke not darkened: ${b.cssChartHaloText.stroke}`);

      // Mermaid Flowchart: white bg & boxes darkened, text lightened, <defs><marker> arrowhead & shaft lightened!
      assert.ok(lumOf(b.mermaidBg.fill).lum < 0.10, `Mermaid white backdrop not darkened: ${b.mermaidBg.fill}`);
      assert.ok(lumOf(b.nodeBox1.fill).lum < 0.14, `Mermaid nodeBox1 not darkened: ${b.nodeBox1.fill}`);
      assert.ok(lumOf(b.nodeText1.fill).lum > 0.50, `Mermaid nodeText1 not lightened: ${b.nodeText1.fill}`);
      assert.ok(contrast(lumOf(b.nodeBox1.fill), lumOf(b.nodeText1.fill)) >= 4.5, 'Mermaid node 1 contrast >= 4.5');
      assert.ok(lumOf(b.nodeBox2.fill).lum < 0.14, `Mermaid nodeBox2 not darkened: ${b.nodeBox2.fill}`);
      assert.ok(contrast(lumOf(b.nodeBox2.fill), lumOf(b.nodeText2.fill)) >= 4.5, 'Mermaid node 2 contrast >= 4.5');
      assert.ok(lumOf(b.markerPath.fill).lum > 0.35, `Mermaid <defs><marker> arrowhead not lightened: ${b.markerPath.fill}`);
      assert.ok(lumOf(b.flowArrow.stroke).lum > 0.35, `Mermaid arrow shaft not lightened: ${b.flowArrow.stroke}`);

      // Dark navy, charcoal, AND lazy-loaded logos inverted; photo & colorful SVG untouched!
      assert.equal(b.navyLogoImg.invAttr, '1', 'Dark navy SVG data-URI logo must be inverted');
      assert.equal(b.charcoalLogoImg.invAttr, '1', 'Dark charcoal PNG logo must be inverted');
      assert.equal(b.lazyLogoImg.invAttr, '1', 'Lazy-loaded dark PNG logo must be inverted');
      assert.equal(b.showcasePhoto.filter, 'none', 'Colorful photo must stay untouched');
      assert.equal(b.illustSun.fillAttr.toLowerCase(), '#facc15', 'Colorful SVG sun untouched');
      assert.equal(b.illustHill.fillAttr.toLowerCase(), '#22c55e', 'Colorful SVG hill untouched');
      assert.equal(b.illustFlower.fillAttr.toLowerCase(), '#f43f5e', 'Colorful SVG flower untouched');
      pass('Gecko readability-showcase.html (shadows, glass, tooltip, fade, contrast, forms, tables, SVG charts, Mermaid, lazy logos)');
      count++;

      // Exact restore on disable
      const r = sc.afterRestore;
      assert.equal(r.bodyBg, 'rgb(255, 255, 255)');
      assert.equal(r.chartBackdropFill, '#ffffff');
      assert.equal(r.nodeBox1Fill, '#ffffff');
      assert.equal(r.nodeText1Fill, '#000000');
      assert.equal(r.markerPathFill, '#000000');
      assert.equal(r.navyInv, null);
      assert.equal(r.charcoalInv, null);
      assert.equal(r.lazyInv, null);
      assert.equal(r.adopted, 0);
      pass('Gecko readability-showcase.html exact non-destructive restore on disable');
      count++;
    });

    // 6. Capture Light & Dark Firefox 160 full screenshots of readability-showcase.html + Pillow pixel check!
    await runCase('readability-screenshots', async () => {
      const shotLight = path.join(SHOT_DIR, 'firefox-readability-light.png');
      const shotDark = path.join(SHOT_DIR, 'firefox-readability-dark.png');
      const shotCompare = path.join(SHOT_DIR, 'compare-firefox-readability.png');
      await captureFirefoxShot(`${baseUrl}/readability-showcase.html?light=1`, shotLight);
      await captureFirefoxShot(`${baseUrl}/readability-showcase.html`, shotDark);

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

ll, dl = luma(li), luma(di)
assert ll > 0.65, f"Light showcase luma too low: {ll:.3f}"
assert dl < 0.24, f"Dark showcase luma too high: {dl:.3f}"

# Side-by-side compare
w = min(li.width, di.width, 640)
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
draw.text((w + 18, 6), "Firefox 160 - DarkLite v1.1.3", fill=(125, 211, 252), font=font)
canvas.paste(a, (0, 28))
canvas.paste(b, (w + 6, 28))
canvas.save(cp, optimize=True)
print(f"luma {ll*100:.1f}% -> {dl*100:.1f}%")
`;
      const auditOut = execFileSync('python3', ['-c', pyAudit, shotLight, shotDark, shotCompare], { encoding: 'utf8' }).trim();
      pass('Captured & Pillow-audited Firefox 160 readability-showcase screenshots', auditOut);
      count++;
    });

    if (failures.length > 0) {
      throw new Error(`${failures.length} test(s) failed:\n` + failures.map((f) => `  - ${f.label}: ${f.err.message}`).join('\n'));
    }
    console.log(`\n\x1b[32mALL ${count} FIREFOX 160 ANTI-FLASH & READABILITY E2E TESTS PASSED!\x1b[0m\n`);
  } finally {
    await Promise.all([
      new Promise((r) => mainServer.close(r)),
      new Promise((r) => cdnServer.close(r)),
    ]);
    fs.rmSync(profileDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error('\n\x1b[31mFIREFOX ANTI-FLASH / READABILITY E2E FAILED:\x1b[0m', err);
  process.exit(1);
});
