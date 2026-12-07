#!/usr/bin/env node
/**
 * Brutal Real Firefox 160 (Gecko / Stylo) Streaming-HTML Anti-Flash Suite for DarkLite v1.1.6:
 * Reproduces the real browser lifecycle where pages flash white during chunked HTML + delayed CSS:
 *   Test A — Streaming chunked HTML (80 ms chunk pause before <head>/<link>/<body> + 100 ms /app.css
 *            with `transition: background-color 0.4s`) on a known-light / warm visit:
 *            ZERO bright-white frame at start, after-chunk1, after-head, link-loaded, DCL, rAF1..25, load!
 *   Test B — Cold FIRST VISIT (`hostHint === null`, empty caches, `autoDetectDark: true`) on streaming
 *            chunked HTML with inline `<style>body{background:#fff}</style>` + 160 ms slow cross-origin `<link>`:
 *            ZERO bright-white flash mid-load + clean dark render after load!
 *   Test C — Same-origin slow `<link rel="stylesheet" href="/same-origin-slow.css">` (120 ms delay) race:
 *            ZERO white flash between `<link>` arrival and DarkLite compilation!
 *   Test D — Natively dark sites (cold first visit + streaming chunked slow external dark CSS!):
 *            YouTube, GitHub dark, streaming slow external dark CSS, deep SPA, Steam gradient dark:
 *            strict `maxOwned === 0`, `status === 'paused-native-dark'`, `active === false`, untouched colors!
 *   Test E — Hanging (5s) + 500 error cross-origin `<link>`s — NO stuck veil!
 *            Veil MUST release within safety timeout (~1.5s, well before 5s hang) leaving content visible & dark!
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { parseColor } from '../../src/core/color-parse.js';
import { relativeLuminance } from '../../src/core/color-math.js';
import { FIREFOX_BIN, loadFirefoxExtBundles, serveFirefoxExtBundle, buildFirefoxExtHeadHtml } from './ff-ext-shim.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '../..');

function lumOf(str) {
  const p = parseColor(str);
  if (!p) throw new Error(`Unparseable color: ${JSON.stringify(str)}`);
  return { r: p[0], g: p[1], b: p[2], a: p[3], lum: relativeLuminance(p[0], p[1], p[2]) };
}

function buildExtHead(initialConfig = null, preScript = '') {
  return buildFirefoxExtHeadHtml({ initialConfig, fetchProxyPath: '/__gm_fetch', preScript });
}

// In-page frame-by-frame luminance & visibility recorder installed immediately after darklite.user.js
const TIMELINE_RECORDER = `<script>
(function() {
  window.__dlTimeline = [];
  function parseRgb(str) {
    if (!str || str === 'transparent') return [255, 255, 255, 0];
    var m = str.match(/rgba?\\((\\d+)[,\\s]+(\\d+)[,\\s]+(\\d+)(?:[,\\s/]+([\\d.]+))?\\)/i);
    if (!m) return [255, 255, 255, 0];
    return [Number(m[1]), Number(m[2]), Number(m[3]), m[4] === undefined ? 1 : Number(m[4])];
  }
  function relLum(r, g, b) {
    var f = function(v) { v /= 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); };
    return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
  }
  function effectiveCanvasLum() {
    var root = document.documentElement;
    var body = document.body;
    var rcs = getComputedStyle(root);
    var bcs = body ? getComputedStyle(body) : null;
    // Check if an opaque dark veil/overlay hides the page
    var rootHidden = parseFloat(rcs.opacity) < 0.05 || rcs.visibility === 'hidden';
    var bodyHidden = bcs && (parseFloat(bcs.opacity) < 0.05 || bcs.visibility === 'hidden');
    var rc = parseRgb(rcs.backgroundColor);
    var bc = bcs ? parseRgb(bcs.backgroundColor) : [0, 0, 0, 0];
    // Canvas color: body opaque bg over root opaque bg over default white canvas
    var canvasRgb = [255, 255, 255];
    if (rc[3] > 0.5) canvasRgb = [rc[0], rc[1], rc[2]];
    if (bc[3] > 0.5 && !bodyHidden) canvasRgb = [bc[0], bc[1], bc[2]];
    var maxElLum = relLum(canvasRgb[0], canvasRgb[1], canvasRgb[2]);
    var culprit = 'canvas:' + (bcs ? bcs.backgroundColor : rcs.backgroundColor) + '|root:' + rcs.backgroundColor;
    if (!rootHidden && !bodyHidden && body) {
      var els = document.querySelectorAll('header, section, main, .card, .box, .sec');
      for (var i = 0; i < els.length; i++) {
        var cs = getComputedStyle(els[i]);
        if (cs.display === 'none' || cs.visibility === 'hidden' || parseFloat(cs.opacity) < 0.05) continue;
        var c = parseRgb(cs.backgroundColor);
        if (c[3] > 0.5) {
          var l = relLum(c[0], c[1], c[2]);
          if (l > maxElLum) {
            maxElLum = l;
            culprit = els[i].tagName + '.' + els[i].className + ':' + cs.backgroundColor;
          }
        }
      }
    }
    return {
      maxLum: rootHidden ? 0 : maxElLum,
      rootBg: rcs.backgroundColor,
      bodyBg: bcs ? bcs.backgroundColor : null,
      rootOpacity: rcs.opacity,
      bodyOpacity: bcs ? bcs.opacity : null,
      rootVis: rcs.visibility,
      bodyVis: bcs ? bcs.visibility : null,
      culprit: culprit,
      status: window.__darklite ? window.__darklite.getState().status : null,
      adopted: document.adoptedStyleSheets ? document.adoptedStyleSheets.length : 0,
    };
  }
  window.__dlRecord = function(phase) {
    var snap = effectiveCanvasLum();
    snap.phase = phase;
    snap.t = Math.round(performance.now());
    window.__dlTimeline.push(snap);
  };
  window.__dlRecord('start');
  var iv = setInterval(function() { window.__dlRecord('poll'); }, 18);
  var rafCount = 0;
  function onRaf() {
    window.__dlRecord('raf-' + (++rafCount));
    if (rafCount < 28) requestAnimationFrame(onRaf);
  }
  requestAnimationFrame(onRaf);
  document.addEventListener('DOMContentLoaded', function() { window.__dlRecord('dcl'); });
  window.addEventListener('load', function() {
    window.__dlRecord('load');
    setTimeout(function() { clearInterval(iv); }, 450);
  });
})();
</script>`;

function runFirefoxPage(url, waitReport, timeoutMs = 22000) {
  const prof = fs.mkdtempSync(path.join(os.tmpdir(), 'darklite-ff-stream-'));
  const proc = spawn(FIREFOX_BIN, [
    '--headless', '--no-remote', '--profile', prof,
    '--window-size=1280,820', url,
  ], { stdio: 'ignore' });
  return Promise.race([
    waitReport,
    new Promise((_, rej) => setTimeout(() => rej(new Error(`Firefox timeout for ${url}`)), timeoutMs)),
  ]).finally(async () => {
    proc.kill('SIGTERM');
    await new Promise((r) => setTimeout(r, 200));
    try { proc.kill('SIGKILL'); } catch {}
    fs.rmSync(prof, { recursive: true, force: true });
  });
}

async function main() {
  const EXT_BUNDLES = loadFirefoxExtBundles();
  const pass = (name, detail = '') => console.log(`  \x1b[32m✔\x1b[0m ${name}${detail ? ` — ${detail}` : ''}`);
  const failures = [];
  let count = 0;

  const runCase = async (label, fn) => {
    try {
      await fn();
    } catch (err) {
      console.log(`  \x1b[31m✖\x1b[0m ${label} — ${err.message}`);
      failures.push({ label, err });
    }
  };

  console.log('\nRunning Firefox 160 Streaming-HTML Brutal Anti-Flash Suite...');

  // Secondary cross-origin CDN server (NO CORS headers!)
  const pendingHangSockets = new Set();
  const cdnServer = http.createServer((req, res) => {
    if (req.url === '/slow-xo.css') {
      setTimeout(() => {
        res.writeHead(200, { 'Content-Type': 'text/css; charset=utf-8' });
        res.end('html, body { background-color: #ffffff; color: #111827; margin: 0; } .sec { background-color: #ffffff; color: #111827; padding: 24px; }');
      }, 160);
      return;
    }
    if (req.url === '/slow-dark-xo.css') {
      setTimeout(() => {
        res.writeHead(200, { 'Content-Type': 'text/css; charset=utf-8' });
        res.end('html, body { background-color: #0d1117; color: #e6edf3; margin: 0; } .dark-wrap { background: #161b22; color: #e6edf3; padding: 24px; }');
      }, 140);
      return;
    }
    if (req.url === '/hang-5s.css') {
      const timer = setTimeout(() => {
        pendingHangSockets.delete(timer);
        if (!res.writableEnded) {
          res.writeHead(200, { 'Content-Type': 'text/css; charset=utf-8' });
          res.end('.late-hung { color: #333; }');
        }
      }, 5000);
      pendingHangSockets.add(timer);
      req.on('close', () => { clearTimeout(timer); pendingHangSockets.delete(timer); });
      return;
    }
    if (req.url === '/err-500.css') {
      res.writeHead(500, { 'Content-Type': 'text/plain' });
      res.end('Internal Server Error');
      return;
    }
    if (req.url === '/tokens.css') {
      setTimeout(() => {
        res.writeHead(200, { 'Content-Type': 'text/css; charset=utf-8' });
        res.end(':root { --page-bg: #ffffff; --card-bg: #f8fafc; --ink-fg: #111827; }');
      }, 90);
      return;
    }
    if (req.url === '/vars-app.css') {
      setTimeout(() => {
        res.writeHead(200, { 'Content-Type': 'text/css; charset=utf-8' });
        res.end('html, body { background-color: var(--page-bg, #ffffff); color: var(--ink-fg, #111827); margin: 0; } .card { background-color: var(--card-bg, #ffffff); color: var(--ink-fg, #111827); padding: 24px; }');
      }, 150);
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
        res.writeHead(403); res.end('forbidden'); return;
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
    if (p === '/app.css') {
      setTimeout(() => {
        res.writeHead(200, { 'Content-Type': 'text/css; charset=utf-8' });
        res.end(`
          html, body { background-color: #ffffff; color: #111827; margin: 0; font-family: system-ui, sans-serif; transition: background-color 0.4s ease; }
          header { background-color: #ffffff; color: #0f172a; padding: 16px; border-bottom: 1px solid #e5e7eb; transition: background-color 0.4s ease; }
          main { background-color: #f8fafc; color: #1f2937; padding: 24px; }
          .card { background-color: #ffffff; color: #111827; padding: 20px; border: 1px solid #e5e7eb; }
        `);
      }, 100);
      return;
    }
    if (p === '/same-origin-slow.css') {
      setTimeout(() => {
        res.writeHead(200, { 'Content-Type': 'text/css; charset=utf-8' });
        res.end(`
          html, body { background-color: #ffffff; color: #111827; margin: 0; }
          .box { background-color: #ffffff; color: #111827; padding: 24px; }
        `);
      }, 120);
      return;
    }

    // Test A: Chunked streaming HTML on known-light / warm visit (80 ms pause before <link> & <body> + 100 ms /app.css w/ 0.4s transition)
    if (p === '/stream-warm.html') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Transfer-Encoding': 'chunked' });
      // Known-light via siteOverrides so full warm-visit non-soft curtain path runs at t=0ms!
      const warmCfg = { enabled: true, siteOverrides: { '127.0.0.1': { enabled: true } } };
      res.write(`<!doctype html><html><head><meta charset="utf-8"><title>Stream Warm</title>${buildExtHead(warmCfg)}${TIMELINE_RECORDER}`);
      setTimeout(() => {
        res.write(`
          <link id="appLink" rel="stylesheet" href="/app.css">
          <script>window.__dlRecord('after-head');</script>
        </head>
        <body>
          <header id="hdr">Streaming Header</header>
          <main id="mn"><div id="crd" class="card">Streaming Card Content</div></main>
          <script>
            window.__dlRecord('after-body');
            document.getElementById('appLink').addEventListener('load', () => window.__dlRecord('link-loaded'));
            window.addEventListener('load', () => {
              setTimeout(() => {
                window.__dlRecord('post-load');
                const hdr = getComputedStyle(document.getElementById('hdr'));
                const crd = getComputedStyle(document.getElementById('crd'));
                fetch('/__report', {
                  method: 'POST',
                  body: JSON.stringify({
                    timeline: window.__dlTimeline,
                    final: {
                      rootBg: getComputedStyle(document.documentElement).backgroundColor,
                      bodyBg: getComputedStyle(document.body).backgroundColor,
                      rootOp: getComputedStyle(document.documentElement).opacity,
                      bodyOp: getComputedStyle(document.body).opacity,
                      hdrBg: hdr.backgroundColor,
                      crdBg: crd.backgroundColor,
                      crdFg: crd.color,
                      state: window.__darklite ? window.__darklite.getState() : null,
                    },
                  }),
                });
              }, 520);
            });
          </script>
        </body></html>`);
        res.end();
      }, 80);
      return;
    }

    // Test B: Cold FIRST VISIT (empty cache, autoDetectDark: true) streaming HTML + inline <style> + slow cross-origin <link>
    if (p === '/stream-cold.html') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Transfer-Encoding': 'chunked' });
      res.write(`<!doctype html><html><head><meta charset="utf-8"><title>Stream Cold</title>${buildExtHead(null)}${TIMELINE_RECORDER}`);
      setTimeout(() => {
        res.write(`
          <style>html, body { background-color: #ffffff; color: #111827; margin: 0; } .sec { background-color: #ffffff; color: #111827; padding: 24px; }</style>
          <link id="xoLink" rel="stylesheet" href="${cdnBase}/slow-xo.css">
          <script>window.__dlRecord('after-head');</script>
        </head>
        <body>
          <section id="coldSec" class="sec">Cold First-Visit Light Section</section>
          <script>
            window.__dlRecord('after-body');
            window.addEventListener('load', () => {
              setTimeout(() => {
                window.__dlRecord('post-load');
                const sec = getComputedStyle(document.getElementById('coldSec'));
                fetch('/__report', {
                  method: 'POST',
                  body: JSON.stringify({
                    timeline: window.__dlTimeline,
                    final: {
                      rootBg: getComputedStyle(document.documentElement).backgroundColor,
                      bodyBg: getComputedStyle(document.body).backgroundColor,
                      rootOp: getComputedStyle(document.documentElement).opacity,
                      bodyOp: getComputedStyle(document.body).opacity,
                      secBg: sec.backgroundColor,
                      secFg: sec.color,
                      state: window.__darklite ? window.__darklite.getState() : null,
                    },
                  }),
                });
              }, 520);
            });
          </script>
        </body></html>`);
        res.end();
      }, 60);
      return;
    }

    // Test C: Same-origin slow <link> (120 ms delay) race
    if (p === '/same-origin-race.html') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Transfer-Encoding': 'chunked' });
      res.write(`<!doctype html><html><head><meta charset="utf-8"><title>Same-Origin Race</title>${buildExtHead(null)}${TIMELINE_RECORDER}`);
      setTimeout(() => {
        res.write(`
          <link id="soLink" rel="stylesheet" href="/same-origin-slow.css">
        </head>
        <body>
          <div id="soBox" class="box">Same-Origin Delayed Stylesheet Content</div>
          <script>
            window.__dlRecord('after-body');
            document.getElementById('soLink').addEventListener('load', () => window.__dlRecord('link-loaded'));
            window.addEventListener('load', () => {
              setTimeout(() => {
                window.__dlRecord('post-load');
                const box = getComputedStyle(document.getElementById('soBox'));
                fetch('/__report', {
                  method: 'POST',
                  body: JSON.stringify({
                    timeline: window.__dlTimeline,
                    final: {
                      bodyBg: getComputedStyle(document.body).backgroundColor,
                      boxBg: box.backgroundColor,
                      boxFg: box.color,
                      rootOp: getComputedStyle(document.documentElement).opacity,
                      bodyOp: getComputedStyle(document.body).opacity,
                      state: window.__darklite ? window.__darklite.getState() : null,
                    },
                  }),
                });
              }, 450);
            });
          </script>
        </body></html>`);
        res.end();
      }, 40);
      return;
    }

    // Test D: Natively dark streaming / cold variants (strict maxOwned === 0!)
    if (p.startsWith('/nd-stream-')) {
      const variant = p.replace('/nd-stream-', '').replace('.html', '');
      const monitor = `<script>
        window.__dlMaxOwned = 0;
        (function() {
          const check = () => {
            const adopted = document.adoptedStyleSheets ? Array.from(document.adoptedStyleSheets) : [];
            const activeAdopted = adopted.filter((s) => !s.__dlCurtain).length;
            const styles = document.querySelectorAll('style[data-darklite]').length;
            const owned = activeAdopted + styles;
            if (owned > window.__dlMaxOwned) window.__dlMaxOwned = owned;
          };
          check();
          const mo = new MutationObserver(check);
          mo.observe(document.documentElement, { childList: true, subtree: true, attributes: true });
          let f = 0;
          const tick = () => { check(); if (++f < 45) requestAnimationFrame(tick); };
          requestAnimationFrame(tick);
          window.__dlStopTrack = () => { check(); mo.disconnect(); return window.__dlMaxOwned; };
        })();
      </script>`;

      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Transfer-Encoding': 'chunked' });
      const htmlOpen = variant === 'youtube' ? '<html lang="en" dark>'
        : variant === 'github-dark' ? '<html lang="en" data-color-mode="dark" data-dark-theme="dark">'
        : '<html lang="en">';
      res.write(`<!doctype html>${htmlOpen}<head><meta charset="utf-8"><title>ND ${variant}</title>${buildExtHead(null, monitor)}`);
      const delay = variant === 'slow-dark-stream' ? 60 : 0;
      setTimeout(() => {
        let headRest = '';
        let bodyHtml = '<main><h1>Native Dark</h1><p>Untouched dark content.</p></main>';
        if (variant === 'youtube') headRest = '<style>html,body{background:#0f0f0f;color:#f1f1f1;margin:0;}</style>';
        else if (variant === 'github-dark') headRest = '<style>body{background:#0d1117;color:#e6edf3;margin:0;}</style>';
        else if (variant === 'slow-dark-stream') {
          headRest = `<link rel="stylesheet" href="${cdnBase}/slow-dark-xo.css">`;
          bodyHtml = '<div class="dark-wrap"><h1>Streaming Slow External Dark CSS</h1><p>Must not activate DarkLite.</p></div>';
        } else if (variant === 'deep-spa') {
          headRest = '<style>html,body{margin:0;height:100%;background:transparent;}#app{min-height:100vh;}.shell{min-height:100vh;background:#111827;color:#f3f4f6;padding:32px;}</style>';
          bodyHtml = '<div id="app"><div class="shell"><h1>Deep SPA Dark</h1><p>Untouched.</p></div></div>';
        } else if (variant === 'gradient-dark') {
          headRest = '<style>html,body{margin:0;min-height:100vh;background:linear-gradient(180deg,#1b2838,#171a21);color:#c7d5e0;}</style>';
        }
        res.write(`${headRest}</head><body>${bodyHtml}<script>
          window.addEventListener('load', () => {
            setTimeout(() => {
              const maxOwned = window.__dlStopTrack();
              const st = window.__darklite ? window.__darklite.getState() : null;
              fetch('/__report', {
                method: 'POST',
                body: JSON.stringify({
                  variant: ${JSON.stringify(variant)},
                  maxOwned,
                  state: st,
                  bodyBg: getComputedStyle(document.body).backgroundColor,
                  rootOp: getComputedStyle(document.documentElement).opacity,
                  bodyOp: getComputedStyle(document.body).opacity,
                }),
              });
            }, 460);
          });
        </script></body></html>`);
        res.end();
      }, delay);
      return;
    }

    // Test E: Hanging 5s + 500 error cross-origin <link>s — NO stuck veil!
    if (p === '/stuck-veil-test.html') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><html><head><meta charset="utf-8"><title>No Stuck Veil</title>
        ${buildExtHead({ enabled: true, siteOverrides: { '127.0.0.1': { enabled: true } } })}
        <style>html, body { background-color: #ffffff; color: #111827; margin: 0; } .card { background-color: #ffffff; color: #111827; padding: 24px; }</style>
        <link rel="stylesheet" href="${cdnBase}/err-500.css">
      </head><body>
        <div id="safeCard" class="card">Must never stay blank or stuck under veil!</div>
        <script>
          // Dynamically inject a 5-second hanging cross-origin stylesheet (non-parser-blocking so script runs!)
          const hangLink = document.createElement('link');
          hangLink.rel = 'stylesheet';
          hangLink.href = '${cdnBase}/hang-5s.css';
          document.head.appendChild(hangLink);

          setTimeout(() => {
            const rootCs = getComputedStyle(document.documentElement);
            const bodyCs = getComputedStyle(document.body);
            const cardCs = getComputedStyle(document.getElementById('safeCard'));
            fetch('/__report', {
              method: 'POST',
              body: JSON.stringify({
                t: Math.round(performance.now()),
                rootOp: rootCs.opacity,
                bodyOp: bodyCs.opacity,
                rootVis: rootCs.visibility,
                bodyVis: bodyCs.visibility,
                cardBg: cardCs.backgroundColor,
                cardFg: cardCs.color,
                cardOp: cardCs.opacity,
                state: window.__darklite ? window.__darklite.getState() : null,
              }),
            });
          }, 1600);
        </script>
      </body></html>`);
      return;
    }

    // Test F: F5 Refresh with split cross-origin tokens.css + vars-app.css (warm sessionStorage + simulated incomplete hv cache)
    if (p === '/reload-vars.html') {
      const visit = Number(u.searchParams.get('visit') || '1');
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><html><head><meta charset="utf-8"><title>Reload Vars #${visit}</title>
        ${buildExtHead({ enabled: true, siteOverrides: { '127.0.0.1': { enabled: true } } })}
        ${visit === 2 ? TIMELINE_RECORDER : ''}
        <link rel="stylesheet" href="${cdnBase}/tokens.css">
        <link rel="stylesheet" href="${cdnBase}/vars-app.css">
      </head><body>
        <div id="varCard" class="card">Cross-Origin Split Variable Reload Test</div>
        <script>
          const visit = ${visit};
          window.addEventListener('load', () => {
            setTimeout(() => {
              if (visit === 1) {
                // Simulate the exact v1.1.7 bug: poison tokens.css cache entry with incomplete { css:"", v:"", hv:true } before reload!
                try {
                  const raw = sessionStorage.getItem('__dl_xc_v2__');
                  if (raw) {
                    const store = JSON.parse(raw);
                    for (const k of Object.keys(store)) {
                      if (k.includes('/tokens.css')) store[k] = { css: '', v: '', hv: true, ts: Date.now() };
                    }
                    sessionStorage.setItem('__dl_xc_v2__', JSON.stringify(store));
                  }
                } catch {}
                location.href = '/reload-vars.html?visit=2';
              } else {
                window.__dlRecord('post-load');
                const card = getComputedStyle(document.getElementById('varCard'));
                fetch('/__report', {
                  method: 'POST',
                  body: JSON.stringify({
                    timeline: window.__dlTimeline,
                    final: {
                      bodyBg: getComputedStyle(document.body).backgroundColor,
                      cardBg: card.backgroundColor,
                      cardFg: card.color,
                      rootOp: getComputedStyle(document.documentElement).opacity,
                      bodyOp: getComputedStyle(document.body).opacity,
                      state: window.__darklite ? window.__darklite.getState() : null,
                    },
                  }),
                });
              }
            }, 520);
          });
        </script>
      </body></html>`);
      return;
    }

    res.writeHead(404);
    res.end('not found');
  });

  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const runProbe = (url) => {
    const p = new Promise((r) => { pendingResolve = r; });
    return runFirefoxPage(url, p);
  };

  try {
    // Test A: Streaming chunked HTML (warm / known-light) + 0.4s background transition
    await runCase('Test A: streaming warm + 0.4s transition', async () => {
      const res = await runProbe(`${baseUrl}/stream-warm.html`);
      const peak = res.timeline.reduce((best, s) => (s.maxLum > best.maxLum ? s : best), { maxLum: 0 });
      assert.ok(peak.maxLum < 0.12,
        `White flash detected in streaming warm load! peakLum=${peak.maxLum.toFixed(3)} at phase=${peak.phase} t=${peak.t}ms (${peak.culprit}, status=${peak.status}, adopted=${peak.adopted})`);
      assert.equal(Number(res.final.rootOp), 1, 'root opacity must be 1 after load');
      assert.equal(Number(res.final.bodyOp), 1, 'body opacity must be 1 after load');
      assert.ok(lumOf(res.final.hdrBg).lum < 0.06, `Final header not dark: ${res.final.hdrBg}`);
      assert.ok(lumOf(res.final.crdBg).lum < 0.06, `Final card not dark: ${res.final.crdBg}`);
      assert.ok(lumOf(res.final.crdFg).lum > 0.55, `Final card text not light: ${res.final.crdFg}`);
      pass('Test A: streaming chunked HTML (warm + 0.4s transition)', `peakLum=${peak.maxLum.toFixed(4)} across ${res.timeline.length} samples`);
      count++;
    });

    // Test B: Cold FIRST VISIT streaming HTML + inline <style> + slow cross-origin <link>
    await runCase('Test B: streaming cold first-visit', async () => {
      const res = await runProbe(`${baseUrl}/stream-cold.html`);
      const peak = res.timeline.reduce((best, s) => (s.maxLum > best.maxLum ? s : best), { maxLum: 0 });
      assert.ok(peak.maxLum < 0.12,
        `White flash detected in cold first-visit streaming load! peakLum=${peak.maxLum.toFixed(3)} at phase=${peak.phase} t=${peak.t}ms (${peak.culprit}, status=${peak.status}, adopted=${peak.adopted})`);
      assert.equal(Number(res.final.rootOp), 1, 'root opacity must be 1 after load');
      assert.equal(Number(res.final.bodyOp), 1, 'body opacity must be 1 after load');
      assert.ok(lumOf(res.final.secBg).lum < 0.06, `Final cold section not dark: ${res.final.secBg}`);
      assert.ok(lumOf(res.final.secFg).lum > 0.55, `Final cold text not light: ${res.final.secFg}`);
      pass('Test B: cold first-visit streaming HTML + slow cross-origin CSS', `peakLum=${peak.maxLum.toFixed(4)} across ${res.timeline.length} samples`);
      count++;
    });

    // Test C: Same-origin slow <link> (120 ms delay) race
    await runCase('Test C: same-origin slow <link> race', async () => {
      const res = await runProbe(`${baseUrl}/same-origin-race.html`);
      const peak = res.timeline.reduce((best, s) => (s.maxLum > best.maxLum ? s : best), { maxLum: 0 });
      assert.ok(peak.maxLum < 0.12,
        `White flash on same-origin slow <link> race! peakLum=${peak.maxLum.toFixed(3)} at phase=${peak.phase} t=${peak.t}ms (${peak.culprit}, status=${peak.status})`);
      assert.ok(lumOf(res.final.boxBg).lum < 0.06, `Final box not dark: ${res.final.boxBg}`);
      assert.ok(lumOf(res.final.boxFg).lum > 0.55, `Final box text not light: ${res.final.boxFg}`);
      pass('Test C: same-origin slow <link> (120 ms) zero-flash race', `peakLum=${peak.maxLum.toFixed(4)} across ${res.timeline.length} samples`);
      count++;
    });

    // Test D: Natively dark sites (5 streaming/cold variants) — strict maxOwned === 0!
    for (const variant of ['youtube', 'github-dark', 'slow-dark-stream', 'deep-spa', 'gradient-dark']) {
      await runCase(`Test D: native-dark ${variant}`, async () => {
        const nd = await runProbe(`${baseUrl}/nd-stream-${variant}.html`);
        assert.equal(nd.maxOwned, 0, `Native dark "${variant}" had maxOwned=${nd.maxOwned} (expected 0!)`);
        assert.equal(nd.state?.status, 'paused-native-dark', `Native dark "${variant}" status=${nd.state?.status}`);
        assert.equal(nd.state?.active, false, `Native dark "${variant}" must NOT activate`);
        assert.equal(Number(nd.rootOp), 1, `Native dark "${variant}" rootOp=${nd.rootOp}`);
        assert.equal(Number(nd.bodyOp), 1, `Native dark "${variant}" bodyOp=${nd.bodyOp}`);
        pass(`Test D: native-dark zero-activation (${variant})`, `maxOwned=0, status=${nd.state.status}`);
        count++;
      });
    }

    // Test E: Hanging 5s + 500 error cross-origin <link>s — NO stuck veil!
    await runCase('Test E: no stuck veil on hanging/500 <link>', async () => {
      const res = await runProbe(`${baseUrl}/stuck-veil-test.html`);
      assert.equal(Number(res.rootOp), 1, `Veil stuck on root! opacity=${res.rootOp}`);
      assert.equal(Number(res.bodyOp), 1, `Veil stuck on body! opacity=${res.bodyOp}`);
      assert.equal(res.rootVis, 'visible', `Veil stuck hidden on root! vis=${res.rootVis}`);
      assert.equal(res.bodyVis, 'visible', `Veil stuck hidden on body! vis=${res.bodyVis}`);
      assert.equal(Number(res.cardOp), 1, `Card hidden! opacity=${res.cardOp}`);
      assert.ok(lumOf(res.cardBg).lum < 0.06, `Card not darkened after veil timeout: ${res.cardBg}`);
      assert.ok(lumOf(res.cardFg).lum > 0.55, `Card text not light after veil timeout: ${res.cardFg}`);
      pass('Test E: no stuck veil on 5s hanging + 500 error cross-origin <link>s', `released cleanly before t=${res.t}ms`);
      count++;
    });

    // Test F: F5 Reload with split cross-origin CSS vars (`tokens.css` + `vars-app.css`) + incomplete `{css:"",v:"",hv:true}` cache
    await runCase('Test F: F5 reload with split cross-origin CSS vars', async () => {
      const res = await runProbe(`${baseUrl}/reload-vars.html?visit=1`);
      const peak = res.timeline.reduce((best, s) => (s.maxLum > best.maxLum ? s : best), { maxLum: 0 });
      assert.ok(peak.maxLum < 0.12,
        `White flash on F5 reload with split cross-origin vars! peakLum=${peak.maxLum.toFixed(3)} at phase=${peak.phase} t=${peak.t}ms (${peak.culprit}, status=${peak.status})`);
      assert.equal(Number(res.final.rootOp), 1, 'root opacity must be 1 after reload');
      assert.equal(Number(res.final.bodyOp), 1, 'body opacity must be 1 after reload');
      assert.ok(lumOf(res.final.bodyBg).lum < 0.06, `Reloaded body not dark: ${res.final.bodyBg}`);
      assert.ok(lumOf(res.final.cardBg).lum < 0.06, `Reloaded varCard not dark: ${res.final.cardBg}`);
      assert.ok(lumOf(res.final.cardFg).lum > 0.55, `Reloaded varCard text not light: ${res.final.cardFg}`);
      pass('Test F: F5 reload with split cross-origin CSS vars + incomplete hv cache', `peakLum=${peak.maxLum.toFixed(4)} across ${res.timeline.length} samples`);
      count++;
    });

    if (failures.length > 0) {
      throw new Error(`${failures.length} streaming anti-flash test(s) failed:\n` + failures.map((f) => `  - ${f.label}: ${f.err.message}`).join('\n'));
    }
    console.log(`\n\x1b[32mALL ${count} FIREFOX 160 STREAMING ANTI-FLASH TESTS PASSED!\x1b[0m\n`);
  } finally {
    for (const t of pendingHangSockets) clearTimeout(t);
    try { server.closeAllConnections?.(); } catch {}
    try { cdnServer.closeAllConnections?.(); } catch {}
    await Promise.all([
      new Promise((r) => server.close(r)),
      new Promise((r) => cdnServer.close(r)),
    ]);
  }
}

main().catch((err) => {
  console.error('\n\x1b[31mFIREFOX STREAMING ANTI-FLASH FAILED:\x1b[0m', err);
  process.exit(1);
});
