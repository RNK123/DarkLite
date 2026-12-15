#!/usr/bin/env node
/**
 * Zero-dependency development & interactive preview server for DarkLite.
 * Serves on 0.0.0.0:3000 (configurable via PORT):
 *   - /                  Live Extension Workbench (Fixture viewport + real Popup & Options UI)
 *   - /fixtures/:name    Test fixtures with real DarkLite MV3 engine injected (?raw=1 for light original)
 *   - /ext/*             Built Chromium MV3 extension assets from dist/chromium/
 *   - /dist/*            Packaged .zip (Chromium) and .xpi (Firefox) builds
 *   - /shim.js           Browser-extension chrome.* bridge connecting fixture iframe & Popup/Options
 */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = __dirname;
const DIST_DIR = path.join(ROOT, 'dist');
const EXT_DIR = path.join(DIST_DIR, 'chromium');
const FIXTURES_DIR = path.join(ROOT, 'tests', 'fixtures');
const PKG = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));

const PORT = Number(process.env.PORT) || 3000;
const HOST = '0.0.0.0';

// Ensure extension bundle is built before serving
if (!fs.existsSync(path.join(EXT_DIR, 'content.js'))) {
  execFileSync(process.execPath, [path.join(ROOT, 'scripts', 'build.mjs')], { stdio: 'inherit' });
}

const MANIFEST = JSON.parse(fs.readFileSync(path.join(EXT_DIR, 'manifest.json'), 'utf8'));

// ---- Pure Node.js PNG encoder (zero Python/Pillow dependency) ----

const CRC_TABLE = new Uint32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
  CRC_TABLE[n] = c >>> 0;
}

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const body = Buffer.concat([typeBuf, data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body), 0);
  return Buffer.concat([len, body, crc]);
}

function encodePng(width, height, colorType, rawScanlines) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = colorType; // 2 = RGB, 6 = RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;
  const idat = zlib.deflateSync(rawScanlines, { level: 6 });
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', idat),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function generateSamplePhotoPng() {
  const w = 640;
  const h = 220;
  const stride = 1 + w * 3;
  const raw = Buffer.alloc(stride * h);
  for (let y = 0; y < h; y++) {
    const rowOff = y * stride;
    raw[rowOff] = 0; // filter None
    for (let x = 0; x < w; x++) {
      let r, g, b;
      if (y < h * 0.68) {
        const s = y / (h * 0.68);
        r = Math.trunc(40 + 215 * (s ** 1.1));
        g = Math.trunc(105 + 90 * Math.sin(s * Math.PI * 0.85));
        b = Math.trunc(215 * (1 - s * 0.72));
        const d = Math.hypot(x - w * 0.72, y - h * 0.42);
        if (d < 36) {
          const f = Math.max(0, 1 - d / 36);
          r = Math.min(255, Math.trunc(r + f * 90));
          g = Math.min(255, Math.trunc(g + f * 110));
          b = Math.min(255, Math.trunc(b + f * 40));
        }
      } else {
        const ridge = h * 0.68 + Math.sin(x * 0.025) * 14;
        if (y < ridge) { r = 34; g = 118; b = 66; }
        else { r = 32; g = 92; b = 148; }
      }
      const p = rowOff + 1 + x * 3;
      raw[p] = r;
      raw[p + 1] = g;
      raw[p + 2] = b;
    }
  }
  return encodePng(w, h, 2, raw);
}

function generateDarkLogoPng() {
  const w = 120;
  const h = 32;
  const stride = 1 + w * 4;
  const raw = Buffer.alloc(stride * h);
  for (let y = 0; y < h; y++) {
    const rowOff = y * stride;
    raw[rowOff] = 0;
    for (let x = 0; x < w; x++) {
      const dx = x - 16;
      const dy = y - 16;
      const inCircle = (dx * dx + dy * dy) <= 144;
      const inBar1 = x >= 36 && x <= 112 && y >= 10 && y <= 16;
      const inBar2 = x >= 36 && x <= 92 && y >= 20 && y <= 25;
      if (inCircle || inBar1 || inBar2) {
        const c = inCircle ? 12 : 15;
        const p = rowOff + 1 + x * 4;
        raw[p] = c;
        raw[p + 1] = c;
        raw[p + 2] = c;
        raw[p + 3] = 255;
      }
    }
  }
  return encodePng(w, h, 6, raw);
}

const SAMPLE_PHOTO_PNG = fs.existsSync(path.join(FIXTURES_DIR, 'sample-photo.png'))
  ? fs.readFileSync(path.join(FIXTURES_DIR, 'sample-photo.png'))
  : generateSamplePhotoPng();

const DARK_LOGO_PNG = fs.existsSync(path.join(FIXTURES_DIR, 'dark-logo.png'))
  ? fs.readFileSync(path.join(FIXTURES_DIR, 'dark-logo.png'))
  : generateDarkLogoPng();

let stressHtmlCache = null;
function getStressHtml() {
  if (stressHtmlCache) return stressHtmlCache;
  const ruleCount = 10000;
  const nodeCount = 2500;
  const inlineCount = 400;
  const varCount = 300;
  const vars = [];
  for (let i = 0; i < varCount; i++) {
    const shade = 240 + (i % 15);
    vars.push(`--tok-bg-${i}: rgb(${shade}, ${shade}, ${shade});`);
    vars.push(`--tok-fg-${i}: rgb(${20 + (i % 40)}, ${24 + (i % 40)}, ${30 + (i % 40)});`);
    vars.push(`--tok-sp-${i}: ${(i % 16) + 2}px;`);
  }
  const rules = [
    `:root { ${vars.join(' ')} }`,
    `body { margin: 0; padding: 16px; background: #ffffff; color: #1f2937; font: 13px/1.4 system-ui, sans-serif; }`,
  ];
  for (let i = 0; i < ruleCount; i++) {
    const m = i % 12;
    if (m === 0) {
      rules.push(`.c-${i} { background-color: var(--tok-bg-${i % varCount}); color: var(--tok-fg-${i % varCount}); border: 1px solid #e5e7eb; }`);
    } else if (m === 4) {
      rules.push(`.c-${i} { background: linear-gradient(90deg, #ffffff, #f3f4f6); color: #0969da; box-shadow: 0 1px 3px rgba(0,0,0,0.08); }`);
    } else if (m === 8) {
      const r = 220 + (i % 35);
      rules.push(`.c-${i} { background-color: rgb(${r},${r},${Math.min(255, r + 5)}); border-bottom: 1px solid rgba(0,0,0,0.1); }`);
    } else {
      rules.push(`.c-${i} { display: block; padding: ${(i % 8) + 2}px; margin: 1px 0; font-size: ${12 + (i % 4)}px; line-height: 1.4; }`);
    }
  }
  const nodes = [];
  for (let i = 0; i < nodeCount; i++) {
    const cls = `c-${(i * 4) % ruleCount}`;
    const inl = i < inlineCount ? ` style="background-color:#fafafa;color:#222;border:1px solid #ddd"` : '';
    nodes.push(`<div class="${cls}"${inl}>Row #${i} — stress benchmark item <a href="#">link</a></div>`);
  }
  stressHtmlCache = `<!DOCTYPE html><html><head><meta charset="utf-8"><title>Stress ${ruleCount} Rules</title><style id="bigSheet">${rules.join('\n')}</style></head><body><h1>Stress Page (${ruleCount} CSS rules, ${nodeCount} DOM nodes, ${varCount * 3} vars, ${inlineCount} inline)</h1><div id="rows">${nodes.join('')}</div></body></html>`;
  return stressHtmlCache;
}

const FIXTURES = [
  { file: 'news-portal.html', label: 'News Portal (Photos, Cards, Dark Logo)' },
  { file: 'tailwind-shadcn.html', label: 'Tailwind & shadcn Components' },
  { file: 'readability-showcase.html', label: 'Readability Showcase' },
  { file: 'selected-pills-showcase.html', label: 'Selected Pills & Tabs' },
  { file: 'text-on-image-showcase.html', label: 'Text on Image Readability' },
  { file: 'ui-icons-showcase.html', label: 'UI Icons & Monochrome SVGs' },
  { file: 'spa-shadow-dom.html', label: 'SPA & Shadow DOM' },
  { file: 'dark-hero-light-page.html', label: 'Dark Hero + Light Page' },
  { file: 'already-dark.html', label: 'Already Dark (Auto-Detect)' },
  { file: 'bare-html.html', label: 'Bare Unstyled HTML' },
  { file: 'cross-origin.html', label: 'Cross-Origin Stylesheet' },
  { file: 'stress-10k.html', label: 'Stress Test (10,000 CSS Rules)' },
];

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.zip': 'application/zip',
  '.xpi': 'application/x-xpinstall',
};

const SHIM_JS = `(() => {
  'use strict';
  const params = new URLSearchParams(location.search);
  const role = params.get('role') || 'ui';
  if (role === 'content') {
    window.__dlPreviewTop = true;
  }
  const bus = (window.parent && window.parent !== window && window.parent.__dlExtBus) || null;
  if (!bus) {
    // Standalone fallback if opened outside workbench
    const store = {};
    const noop = () => {};
    const api = {
      runtime: {
        lastError: null,
        getManifest: () => (${JSON.stringify(MANIFEST)}),
        sendMessage: (_m, cb) => { if (typeof cb === 'function') cb(null); return Promise.resolve(null); },
        onMessage: { addListener: noop, removeListener: noop },
        openOptionsPage: () => { location.href = '/ext/options.html'; },
      },
      storage: {
        local: {
          get: (_k, cb) => { if (typeof cb === 'function') cb(store); return Promise.resolve(store); },
          set: (obj, cb) => { Object.assign(store, obj); if (typeof cb === 'function') cb(); return Promise.resolve(); },
        },
        sync: {
          get: (_k, cb) => { if (typeof cb === 'function') cb({}); return Promise.resolve({}); },
          set: (_obj, cb) => { if (typeof cb === 'function') cb(); return Promise.resolve(); },
        },
        onChanged: { addListener: noop, removeListener: noop },
      },
      tabs: {
        query: (_q, cb) => { if (typeof cb === 'function') cb([]); return Promise.resolve([]); },
        sendMessage: (_id, _m, cb) => { if (typeof cb === 'function') cb(null); return Promise.resolve(null); },
      },
      permissions: {
        contains: (_p, cb) => { if (typeof cb === 'function') cb(true); return Promise.resolve(true); },
        request: (_p, cb) => { if (typeof cb === 'function') cb(true); return Promise.resolve(true); },
      },
      commands: {
        getAll: (cb) => { if (typeof cb === 'function') cb([]); return Promise.resolve([]); },
      },
    };
    window.chrome = api;
    return;
  }
  const api = bus.createFrameApi(window, role);
  window.chrome = api;
})();
`;

function buildWorkbenchHtml() {
  const optionsHtml = FIXTURES.map(
    (f) => `<option value="${f.file}">${f.label}</option>`
  ).join('');

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <meta name="color-scheme" content="dark">
  <title>DarkLite v${PKG.version} — Live Extension Preview</title>
  <style>
    :root {
      color-scheme: dark;
      --bg: #0c0e13;
      --surface: #14171f;
      --surface2: #1c202b;
      --border: #272d3a;
      --text: #e6e9ef;
      --muted: #8f98a8;
      --accent: #7dd3fc;
      --accent-bg: rgba(125, 211, 252, 0.14);
      --ok: #4ade80;
    }
    * { box-sizing: border-box; margin: 0; padding: 0; }
    html, body { height: 100%; overflow: hidden; background: var(--bg); color: var(--text); font: 13px/1.4 system-ui, -apple-system, 'Segoe UI', Roboto, sans-serif; }
    .shell { display: flex; flex-direction: column; height: 100vh; }
    .topbar {
      display: flex; align-items: center; justify-content: space-between; gap: 12px;
      padding: 8px 14px;
      background: var(--surface);
      border-bottom: 1px solid var(--border);
      flex-shrink: 0;
      flex-wrap: wrap;
    }
    .brand { display: flex; align-items: center; gap: 8px; font-weight: 700; font-size: 14px; white-space: nowrap; }
    .brand img { width: 22px; height: 22px; border-radius: 6px; }
    .ver { font-size: 11px; font-weight: 500; color: var(--muted); background: var(--surface2); border: 1px solid var(--border); padding: 1px 6px; border-radius: 5px; }
    .controls { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; flex: 1; justify-content: center; }
    select {
      background: var(--surface2); color: var(--text); border: 1px solid var(--border);
      border-radius: 7px; padding: 5px 10px; font: inherit; font-size: 12.5px; cursor: pointer;
      min-width: 220px;
    }
    select:focus { outline: 1px solid var(--accent); border-color: var(--accent); }
    .seg { display: inline-flex; background: var(--bg); border: 1px solid var(--border); border-radius: 7px; padding: 2px; }
    .seg button {
      border: none; background: transparent; color: var(--muted);
      font: inherit; font-size: 12px; font-weight: 600; padding: 4px 10px; border-radius: 5px; cursor: pointer;
      white-space: nowrap;
    }
    .seg button:hover { color: var(--text); }
    .seg button.active { background: var(--accent-bg); color: var(--accent); }
    .btn {
      border: 1px solid var(--border); background: var(--surface2); color: var(--text);
      border-radius: 7px; padding: 5px 10px; font: inherit; font-size: 12px; font-weight: 600;
      cursor: pointer; text-decoration: none; display: inline-flex; align-items: center; gap: 5px;
      white-space: nowrap;
    }
    .btn:hover { border-color: #465066; background: #242a38; }
    .actions { display: flex; align-items: center; gap: 8px; }
    .workspace { display: flex; flex: 1; min-height: 0; }
    .stage { flex: 1; min-width: 0; display: flex; flex-direction: column; background: #090b0f; position: relative; }
    .stage iframe { width: 100%; height: 100%; border: none; background: #ffffff; }
    .sidebar {
      width: 356px; flex-shrink: 0;
      background: #111318;
      border-left: 1px solid var(--border);
      display: flex; flex-direction: column;
      transition: width .15s ease;
    }
    .sidebar.wide { width: 560px; }
    .sidebar-hdr {
      display: flex; align-items: center; justify-content: space-between;
      padding: 8px 12px;
      background: var(--surface);
      border-bottom: 1px solid var(--border);
      font-size: 11.5px; font-weight: 600; color: var(--muted);
    }
    .sidebar-frame-wrap { flex: 1; min-height: 0; display: flex; justify-content: center; overflow: auto; background: #111318; }
    .sidebar-frame-wrap iframe { width: 336px; height: 100%; border: none; background: #111318; }
    .sidebar.wide .sidebar-frame-wrap iframe { width: 100%; }
    @media (max-width: 900px) {
      .workspace { flex-direction: column; }
      .sidebar, .sidebar.wide { width: 100%; height: 420px; border-left: none; border-top: 1px solid var(--border); }
    }
  </style>
</head>
<body>
  <div class="shell">
    <header class="topbar">
      <div class="brand">
        <img src="/ext/icons/icon-32.png" alt="DarkLite">
        <span>DarkLite</span>
        <span class="ver">v${PKG.version}</span>
      </div>
      <div class="controls">
        <select id="fixtureSelect" aria-label="Select test fixture">${optionsHtml}</select>
        <div class="seg" role="group" aria-label="Render mode">
          <button id="btnModeExt" class="active">DarkLite Active</button>
          <button id="btnModeRaw">Original (Light)</button>
        </div>
        <button id="btnReload" class="btn" title="Reload preview page">↻ Reload</button>
      </div>
      <div class="actions">
        <div class="seg" role="group" aria-label="Extension panel">
          <button id="btnPanelPopup" class="active">Popup</button>
          <button id="btnPanelOptions">Options</button>
        </div>
        <a class="btn" href="/dist/darklite-chromium.zip?v=${PKG.version}" download="darklite-v${PKG.version}-chromium.zip">Chromium .zip</a>
        <a class="btn" href="/dist/darklite-firefox.xpi?v=${PKG.version}" download="darklite-v${PKG.version}-firefox.xpi">Firefox .xpi</a>
      </div>
    </header>
    <div class="workspace">
      <section class="stage">
        <iframe id="previewFrame" title="Fixture Preview"></iframe>
      </section>
      <aside class="sidebar" id="sidebar">
        <div class="sidebar-hdr">
          <span id="sidebarTitle">Extension Popup</span>
          <span id="badgeText">MV3 Bridge</span>
        </div>
        <div class="sidebar-frame-wrap">
          <iframe id="extFrame" title="DarkLite Extension UI"></iframe>
        </div>
      </aside>
    </div>
  </div>
  <script>
    (() => {
      'use strict';
      const MANIFEST = ${JSON.stringify(MANIFEST)};
      const LS_KEY = '__darklite_dev_store_v1__';
      const previewFrame = document.getElementById('previewFrame');
      const extFrame = document.getElementById('extFrame');
      const sidebar = document.getElementById('sidebar');
      const sidebarTitle = document.getElementById('sidebarTitle');
      const badgeText = document.getElementById('badgeText');
      const fixtureSelect = document.getElementById('fixtureSelect');
      const btnModeExt = document.getElementById('btnModeExt');
      const btnModeRaw = document.getElementById('btnModeRaw');
      const btnPanelPopup = document.getElementById('btnPanelPopup');
      const btnPanelOptions = document.getElementById('btnPanelOptions');
      const btnReload = document.getElementById('btnReload');

      let currentFixture = 'news-portal.html';
      let rawMode = false;
      let currentPanel = 'popup';

      // Shared WebExtension storage (persisted in localStorage)
      function loadStore() {
        try {
          const parsed = JSON.parse(localStorage.getItem(LS_KEY) || '{}');
          if (parsed && typeof parsed === 'object') return parsed;
        } catch {}
        return { local: {}, sync: {} };
      }
      const store = loadStore();
      if (!store.local) store.local = {};
      if (!store.sync) store.sync = {};

      function persistStore() {
        try { localStorage.setItem(LS_KEY, JSON.stringify(store)); } catch {}
      }

      const storageListeners = new Set(); // { win, fn }
      const contentMessageListeners = new Set(); // { win, fn }

      function pruneDead(set) {
        for (const rec of set) {
          try { if (!rec.win || rec.win.closed || !rec.win.document) set.delete(rec); }
          catch { set.delete(rec); }
        }
      }

      // In-memory CSS & Telemetry caches mimicking background.js
      const rawCssCache = new Map();
      const compiledCssCache = new Map();
      const telemetrySites = new Map();
      const telemetryTotals = { visits: 0, active: 0, nativeDark: 0, disabled: 0, remoteFailed: 0, curtainTimeouts: 0, sumInitMs: 0, maxInitMs: 0, anomalies: 0, errors: 0 };

      function buildTelemetryReport() {
        const slowestSites = [...telemetrySites.values()].sort((a, b) => b.maxInitMs - a.maxInitMs);
        return {
          summary: {
            visits: telemetryTotals.visits,
            uniqueSites: telemetrySites.size,
            avgInitMs: telemetryTotals.visits ? +(telemetryTotals.sumInitMs / telemetryTotals.visits).toFixed(1) : 0,
            maxInitMs: +telemetryTotals.maxInitMs.toFixed(1),
            cacheHitPct: rawCssCache.size ? 100 : 0,
            anomalies: telemetryTotals.anomalies,
            errors: telemetryTotals.errors,
            active: telemetryTotals.active,
            nativeDark: telemetryTotals.nativeDark,
            disabled: telemetryTotals.disabled,
            remoteFailed: telemetryTotals.remoteFailed,
            curtainTimeouts: telemetryTotals.curtainTimeouts,
          },
          slowestSites,
          recentErrors: [],
        };
      }

      async function handleRuntimeMessage(msg) {
        if (!msg || typeof msg !== 'object') return null;
        switch (msg.type) {
          case 'FETCH_CSS': {
            const key = msg.url + '\\0' + (msg.themeHash || '');
            if (compiledCssCache.has(key)) {
              const c = compiledCssCache.get(key);
              return { compiledCss: c, hasVars: c.charCodeAt(0) === 2 };
            }
            if (rawCssCache.has(msg.url)) return { css: rawCssCache.get(msg.url) };
            try {
              const r = await fetch(msg.url);
              if (r.ok) {
                const css = await r.text();
                rawCssCache.set(msg.url, css);
                return { css };
              }
            } catch {}
            return null;
          }
          case 'CACHE_CSS':
            if (typeof msg.url === 'string' && typeof msg.compiledCss === 'string') {
              compiledCssCache.set(msg.url + '\\0' + (msg.themeHash || ''), msg.compiledCss);
            }
            return { ok: true };
          case 'PROBE_IMAGE':
            return null;
          case 'INJECT_TAB':
            rawMode = false;
            updateModeButtons();
            loadFixture();
            return { ok: true };
          case 'RUN_VISUAL_AUDIT': {
            try {
              const doc = previewFrame.contentDocument;
              if (doc && doc.documentElement) {
                const s = doc.createElement('script');
                s.src = '/ext/audit-overlay.js?t=' + Date.now();
                doc.documentElement.appendChild(s);
                return { ok: true };
              }
            } catch {}
            return { ok: false };
          }
          case 'TAB_STATE': {
            const st = msg.state;
            if (st) {
              badgeText.textContent = st.active
                ? 'Active'
                : (st.status === 'paused-native-dark' ? 'Native Dark' : (st.reason || 'Paused'));
            }
            return { ok: true };
          }
          case 'GET_CACHE_STATS': {
            let rawBytes = 0;
            for (const v of rawCssCache.values()) rawBytes += v.length * 2;
            return {
              rawEntries: rawCssCache.size,
              rawBytes,
              compiledEntries: compiledCssCache.size,
              imgEntries: 0,
              persistEntries: 0,
            };
          }
          case 'CLEAR_CACHE':
            rawCssCache.clear();
            compiledCssCache.clear();
            return { ok: true };
          case 'TELEMETRY_EVENT': {
            const smp = msg.sample;
            if (smp && smp.host) {
              telemetryTotals.visits++;
              if (smp.status === 'active') telemetryTotals.active++;
              else if (smp.status === 'paused-native-dark') telemetryTotals.nativeDark++;
              else telemetryTotals.disabled++;
              const initMs = Number(smp.metrics && smp.metrics.initMs) || 0;
              telemetryTotals.sumInitMs += initMs;
              if (initMs > telemetryTotals.maxInitMs) telemetryTotals.maxInitMs = initMs;
              const prev = telemetrySites.get(smp.host) || {
                host: smp.host, visits: 0, avgInitMs: 0, maxInitMs: 0, maxInlineTouched: 0, avgDeltaBytes: 0, lastAnomalies: [],
              };
              prev.visits++;
              prev.avgInitMs = +(((prev.avgInitMs * (prev.visits - 1)) + initMs) / prev.visits).toFixed(1);
              prev.maxInitMs = +Math.max(prev.maxInitMs, initMs).toFixed(1);
              prev.maxInlineTouched = Math.max(prev.maxInlineTouched, Number(smp.metrics && smp.metrics.inlineTouched) || 0);
              prev.avgDeltaBytes = Number(smp.metrics && smp.metrics.deltaBytes) || prev.avgDeltaBytes;
              telemetrySites.set(smp.host, prev);
            }
            return { ok: true };
          }
          case 'GET_TELEMETRY':
            return buildTelemetryReport();
          case 'CLEAR_TELEMETRY':
            telemetrySites.clear();
            Object.keys(telemetryTotals).forEach((k) => { telemetryTotals[k] = 0; });
            return buildTelemetryReport();
          default:
            return null;
        }
      }

      function dispatchToContent(msg) {
        pruneDead(contentMessageListeners);
        return new Promise((resolve) => {
          let responded = false;
          const sendResponse = (val) => {
            if (!responded) { responded = true; resolve(val); }
          };
          let handledAsync = false;
          for (const rec of contentMessageListeners) {
            if (rec.win !== previewFrame.contentWindow) continue;
            try {
              const ret = rec.fn(msg, { id: 'darklite-dev' }, sendResponse);
              if (ret === true) handledAsync = true;
            } catch {}
          }
          if (!handledAsync && !responded) resolve(null);
        });
      }

      function makeStorageArea(areaName) {
        return {
          get(keys, cb) {
            const area = store[areaName] || {};
            let res = {};
            if (keys == null) {
              res = structuredClone(area);
            } else if (typeof keys === 'string') {
              if (keys in area) res[keys] = structuredClone(area[keys]);
            } else if (Array.isArray(keys)) {
              for (const k of keys) if (k in area) res[k] = structuredClone(area[k]);
            } else if (typeof keys === 'object') {
              for (const [k, def] of Object.entries(keys)) {
                res[k] = k in area ? structuredClone(area[k]) : def;
              }
            }
            if (typeof cb === 'function') { cb(res); return; }
            return Promise.resolve(res);
          },
          set(obj, cb) {
            const area = store[areaName] || (store[areaName] = {});
            const changes = {};
            for (const [k, v] of Object.entries(obj || {})) {
              const oldValue = area[k] !== undefined ? structuredClone(area[k]) : undefined;
              const newValue = structuredClone(v);
              area[k] = newValue;
              changes[k] = { oldValue, newValue };
            }
            persistStore();
            pruneDead(storageListeners);
            for (const rec of storageListeners) {
              try { rec.fn(structuredClone(changes), areaName); } catch {}
            }
            if (typeof cb === 'function') { cb(); return; }
            return Promise.resolve();
          },
        };
      }

      const COMMANDS = Object.entries(MANIFEST.commands || {}).map(([name, info]) => ({
        name,
        description: info.description || '',
        shortcut: (info.suggested_key && info.suggested_key.default) || '',
      }));

      window.__dlExtBus = {
        createFrameApi(frameWin, role) {
          return {
            runtime: {
              lastError: null,
              getManifest: () => structuredClone(MANIFEST),
              sendMessage(msg, cb) {
                const p = handleRuntimeMessage(msg);
                if (typeof cb === 'function') { p.then(cb); return; }
                return p;
              },
              onMessage: {
                addListener(fn) {
                  if (role === 'content') contentMessageListeners.add({ win: frameWin, fn });
                },
                removeListener(fn) {
                  for (const rec of contentMessageListeners) {
                    if (rec.win === frameWin && rec.fn === fn) contentMessageListeners.delete(rec);
                  }
                },
              },
              openOptionsPage() {
                setPanel('options');
              },
            },
            storage: {
              local: makeStorageArea('local'),
              sync: makeStorageArea('sync'),
              onChanged: {
                addListener(fn) { storageListeners.add({ win: frameWin, fn }); },
                removeListener(fn) {
                  for (const rec of storageListeners) {
                    if (rec.win === frameWin && rec.fn === fn) storageListeners.delete(rec);
                  }
                },
              },
            },
            tabs: {
              query(_q, cb) {
                let url = location.origin + '/fixtures/' + currentFixture;
                try {
                  if (previewFrame.contentWindow && previewFrame.contentWindow.location.href !== 'about:blank') {
                    url = previewFrame.contentWindow.location.href;
                  }
                } catch {}
                const tabs = [{ id: 1, active: true, url, title: currentFixture }];
                if (typeof cb === 'function') { cb(tabs); return; }
                return Promise.resolve(tabs);
              },
              sendMessage(_tabId, msg, cb) {
                const p = dispatchToContent(msg);
                if (typeof cb === 'function') { p.then(cb); return; }
                return p;
              },
            },
            permissions: {
              contains(_p, cb) {
                if (typeof cb === 'function') { cb(true); return; }
                return Promise.resolve(true);
              },
              request(_p, cb) {
                if (typeof cb === 'function') { cb(true); return; }
                return Promise.resolve(true);
              },
            },
            commands: {
              getAll(cb) {
                if (typeof cb === 'function') { cb(COMMANDS); return; }
                return Promise.resolve(COMMANDS);
              },
            },
          };
        },
      };

      function updateModeButtons() {
        btnModeExt.classList.toggle('active', !rawMode);
        btnModeRaw.classList.toggle('active', rawMode);
      }

      function setPanel(panel) {
        currentPanel = panel === 'options' ? 'options' : 'popup';
        const isOpt = currentPanel === 'options';
        btnPanelPopup.classList.toggle('active', !isOpt);
        btnPanelOptions.classList.toggle('active', isOpt);
        sidebar.classList.toggle('wide', isOpt);
        sidebarTitle.textContent = isOpt ? 'Extension Options' : 'Extension Popup';
        extFrame.src = isOpt ? '/ext/options.html' : '/ext/popup.html';
      }

      function loadFixture() {
        const qs = rawMode ? '?raw=1' : '';
        badgeText.textContent = rawMode ? 'Original Light' : 'Loading…';
        previewFrame.src = '/fixtures/' + encodeURIComponent(currentFixture) + qs;
      }

      previewFrame.addEventListener('load', () => {
        if (rawMode) {
          badgeText.textContent = 'Original Light';
        }
        // Refresh Popup status after the fixture page finishes booting
        if (currentPanel === 'popup') {
          setTimeout(() => { extFrame.src = '/ext/popup.html'; }, 120);
        }
      });

      fixtureSelect.addEventListener('change', (e) => {
        currentFixture = e.target.value;
        loadFixture();
      });
      btnModeExt.addEventListener('click', () => { rawMode = false; updateModeButtons(); loadFixture(); });
      btnModeRaw.addEventListener('click', () => { rawMode = true; updateModeButtons(); loadFixture(); });
      btnReload.addEventListener('click', () => loadFixture());
      btnPanelPopup.addEventListener('click', () => setPanel('popup'));
      btnPanelOptions.addEventListener('click', () => setPanel('options'));

      setPanel('popup');
      loadFixture();
    })();
  </script>
</body>
</html>`;
}

const WORKBENCH_HTML = buildWorkbenchHtml();

function send(res, status, contentType, body) {
  res.writeHead(status, {
    'Content-Type': contentType,
    'Cache-Control': 'no-cache',
  });
  res.end(body);
}

function safeJoin(baseDir, relPath) {
  const full = path.resolve(baseDir, relPath);
  if (!full.startsWith(baseDir + path.sep) && full !== baseDir) return null;
  return full;
}

const server = http.createServer((req, res) => {
  const parsed = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
  const pathname = decodeURIComponent(parsed.pathname);

  if (pathname === '/' || pathname === '/index.html') {
    return send(res, 200, 'text/html; charset=utf-8', WORKBENCH_HTML);
  }

  if (pathname === '/health') {
    return send(res, 200, 'application/json; charset=utf-8', JSON.stringify({ ok: true, version: PKG.version }));
  }

  if (pathname === '/shim.js') {
    return send(res, 200, 'application/javascript; charset=utf-8', SHIM_JS);
  }

  if (pathname === '/sample-photo.png' || pathname === '/fixtures/sample-photo.png') {
    return send(res, 200, 'image/png', SAMPLE_PHOTO_PNG);
  }

  if (pathname === '/dark-logo.png' || pathname === '/fixtures/dark-logo.png') {
    return send(res, 200, 'image/png', DARK_LOGO_PNG);
  }

  if (pathname.startsWith('/dist/')) {
    const file = path.basename(pathname.slice('/dist/'.length));
    if (file === 'darklite-chromium.zip' || file === 'darklite-firefox.xpi') {
      const fp = path.join(DIST_DIR, file);
      if (fs.existsSync(fp)) {
        const dlName = file === 'darklite-chromium.zip'
          ? `darklite-v${PKG.version}-chromium.zip`
          : `darklite-v${PKG.version}-firefox.xpi`;
        res.writeHead(200, {
          'Content-Type': MIME[path.extname(file)] || 'application/octet-stream',
          'Content-Disposition': `attachment; filename="${dlName}"`,
          'Cache-Control': 'no-store',
        });
        return fs.createReadStream(fp).pipe(res);
      }
    }
    return send(res, 404, 'text/plain; charset=utf-8', 'Not found');
  }

  if (pathname.startsWith('/ext/')) {
    const rel = pathname.slice('/ext/'.length);
    const fp = safeJoin(EXT_DIR, rel);
    if (!fp || !fs.existsSync(fp) || fs.statSync(fp).isDirectory()) {
      return send(res, 404, 'text/plain; charset=utf-8', 'Not found');
    }
    const ext = path.extname(fp).toLowerCase();
    const mime = MIME[ext] || 'application/octet-stream';

    if (rel === 'popup.html' || rel === 'options.html') {
      let html = fs.readFileSync(fp, 'utf8');
      html = html.replace(/<script\s+src="(popup|options)\.js"><\/script>/, '<script src="/shim.js?role=ui"></script><script src="$1.js"></script>');
      return send(res, 200, mime, html);
    }

    if (rel === 'content.js') {
      let js = fs.readFileSync(fp, 'utf8');
      js = js.replace('window.self===window.top', '(window.__dlPreviewTop||window.self===window.top)');
      return send(res, 200, mime, js);
    }

    return send(res, 200, mime, fs.readFileSync(fp));
  }

  if (pathname.startsWith('/fixtures/')) {
    const name = path.basename(pathname.slice('/fixtures/'.length));
    if (name === 'cross-origin.css') {
      return send(res, 200, 'text/css; charset=utf-8', fs.readFileSync(path.join(FIXTURES_DIR, 'cross-origin.css')));
    }

    let html = null;
    if (name === 'stress-10k.html') {
      html = getStressHtml();
    } else {
      const fp = safeJoin(FIXTURES_DIR, name);
      if (fp && fp.endsWith('.html') && fs.existsSync(fp)) {
        html = fs.readFileSync(fp, 'utf8');
      }
    }

    if (html !== null) {
      html = html.replace('CROSS_ORIGIN_CSS_URL', '/fixtures/cross-origin.css');
      const raw = parsed.searchParams.get('raw') === '1';
      if (!raw) {
        const inject =
          '<script src="/shim.js?role=content"></script>' +
          '<script src="/ext/page-hook.js"></script>' +
          '<script src="/ext/early-curtain.js"></script>' +
          '<script src="/ext/content.js"></script>';
        if (/<head[^>]*>/i.test(html)) {
          html = html.replace(/<head[^>]*>/i, (m) => m + inject);
        } else {
          html = inject + html;
        }
      }
      return send(res, 200, 'text/html; charset=utf-8', html);
    }
    return send(res, 404, 'text/plain; charset=utf-8', 'Fixture not found');
  }

  return send(res, 404, 'text/plain; charset=utf-8', 'Not found');
});

server.listen(PORT, HOST, () => {
  console.log(`DarkLite v${PKG.version} preview server listening on http://${HOST}:${PORT}`);
});
