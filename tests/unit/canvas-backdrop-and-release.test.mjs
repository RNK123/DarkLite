import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ThemeTransformer } from '../../src/core/color-math.js';
import { InlineEngine } from '../../src/core/inline-engine.js';
import { CANVAS_DARK_FILTER, isExcludedCanvasBackdrop } from '../../src/core/inline-canvas-backdrop.js';
import {
  parseSemver,
  computeNextVersion,
  syncVersionFiles,
  prepareReleaseArtifacts,
} from '../../scripts/release.mjs';

function makeMockEl(tag, opts = {}) {
  const attrs = new Map(Object.entries(opts.attrs || {}));
  const styleProps = new Map();
  const rect = opts.rect || { left: 0, top: 0, right: 1440, bottom: 900, width: 1440, height: 900 };
  const el = {
    nodeType: 1,
    tagName: tag,
    id: opts.id || '',
    className: opts.className || '',
    isConnected: true,
    width: opts.width ?? 1440,
    height: opts.height ?? 900,
    childElementCount: 0,
    childNodes: opts.childNodes || [],
    textContent: opts.textContent || '',
    parentElement: opts.parentElement || null,
    offsetParent: opts.offsetParent || null,
    style: {
      getPropertyValue: (k) => styleProps.get(k)?.val || '',
      getPropertyPriority: (k) => styleProps.get(k)?.prio || '',
      setProperty: (k, val, prio = '') => styleProps.set(k, { val: String(val), prio }),
      removeProperty: (k) => styleProps.delete(k),
    },
    getAttribute: (k) => (k === 'style' ? [...styleProps.entries()].map(([p, v]) => `${p}:${v.val}`).join(';') : (attrs.get(k) ?? null)),
    setAttribute: (k, v) => attrs.set(k, String(v)),
    removeAttribute: (k) => attrs.delete(k),
    hasAttribute: (k) => attrs.has(k),
    getBoundingClientRect: () => rect,
    querySelector: () => null,
    querySelectorAll: () => [],
    contains: (other) => other === el,
    compareDocumentPosition: () => 4,
  };
  return el;
}

describe('Bright decorative <canvas> hero backdrops (DeepSeek sky canvas regression)', () => {
  const tr = new ThemeTransformer({ bgColor: '#181a1b', textColor: '#e8e6e3' });

  it('excludes interactive maps, charts, and application canvases from backdrop inversion', () => {
    const heroCanvas = makeMockEl('CANVAS', { className: '' });
    heroCanvas.parentElement = makeMockEl('DIV', { className: 'absolute inset-0 z-0 overflow-hidden' });
    assert.equal(isExcludedCanvasBackdrop(heroCanvas), false);

    const mapCanvas = makeMockEl('CANVAS', { className: 'mapboxgl-canvas' });
    assert.equal(isExcludedCanvasBackdrop(mapCanvas), true);

    const gmapCanvas = makeMockEl('CANVAS', { attrs: { 'aria-label': 'Map' } });
    assert.equal(isExcludedCanvasBackdrop(gmapCanvas), true);

    const chartWrap = makeMockEl('DIV', { className: 'echarts-container' });
    const chartCanvas = makeMockEl('CANVAS', { parentElement: chartWrap });
    assert.equal(isExcludedCanvasBackdrop(chartCanvas), true);

    const appCanvas = makeMockEl('CANVAS', { attrs: { role: 'application' } });
    assert.equal(isExcludedCanvasBackdrop(appCanvas), true);

    const focusCanvas = makeMockEl('CANVAS', { attrs: { tabindex: '0' } });
    assert.equal(isExcludedCanvasBackdrop(focusCanvas), true);
  });

  it('darkens bright hero <canvas> with hue-preserving inversion without forcing dark ink onto overlaid text, and retries unpainted hydrating canvases', async () => {
    const prevWin = globalThis.window;
    const prevDoc = globalThis.document;
    let sheetsDetached = false;
    let canvasPixels = new Uint8ClampedArray(16 * 16 * 4); // Initially unpainted (all alpha 0!)

    try {
      const html = makeMockEl('HTML');
      const body = makeMockEl('BODY', { parentElement: html });
      const section = makeMockEl('SECTION', {
        className: 'ds-hero-section',
        parentElement: body,
        textContent: 'Into the Unknown',
      });
      const canvasWrap = makeMockEl('DIV', {
        className: 'absolute inset-0 z-0',
        parentElement: section,
        offsetParent: section,
      });
      const canvas = makeMockEl('CANVAS', {
        width: 300,
        height: 150,
        parentElement: canvasWrap,
        offsetParent: canvasWrap,
      });
      const heading = makeMockEl('H1', {
        parentElement: section,
        textContent: 'Into the Unknown',
        childNodes: [{ nodeType: 3, nodeValue: 'Into the Unknown' }],
        rect: { left: 420, top: 320, right: 1020, bottom: 400, width: 600, height: 80 },
      });
      section.querySelectorAll = (sel) => (sel === '*' ? [canvasWrap, canvas, heading] : (sel.includes('canvas') ? [canvas] : []));
      canvasWrap.contains = (n) => n === canvasWrap || n === canvas;

      const styleMap = new Map([
        [html, { position: 'static', zIndex: 'auto', backgroundColor: 'rgb(24, 26, 27)', backgroundImage: 'none', filter: 'none', opacity: '1', visibility: 'visible' }],
        [body, { position: 'static', zIndex: 'auto', backgroundColor: 'rgb(24, 26, 27)', backgroundImage: 'none', filter: 'none', opacity: '1', visibility: 'visible' }],
        [section, { position: 'relative', zIndex: 'auto', backgroundColor: 'rgba(0, 0, 0, 0)', backgroundImage: 'none', filter: 'none', opacity: '1', visibility: 'visible' }],
        [canvasWrap, { position: 'absolute', zIndex: '0', backgroundColor: 'rgba(0, 0, 0, 0)', backgroundImage: 'none', filter: 'none', opacity: '1', visibility: 'visible' }],
        [canvas, { position: 'absolute', zIndex: 'auto', backgroundColor: 'rgba(0, 0, 0, 0)', backgroundImage: 'none', filter: 'none', opacity: '1', visibility: 'visible' }],
      ]);

      globalThis.window = {
        innerWidth: 1440,
        innerHeight: 900,
        getComputedStyle: (el) => {
          if (el === heading) {
            return {
              position: 'relative', zIndex: '10', visibility: 'visible', opacity: '1',
              backgroundColor: 'rgba(0, 0, 0, 0)', backgroundImage: 'none', filter: 'none',
              color: sheetsDetached ? 'rgb(21, 36, 67)' : 'rgb(183, 204, 243)',
            };
          }
          return styleMap.get(el) || {
            position: 'static', zIndex: 'auto', backgroundColor: 'rgba(0, 0, 0, 0)',
            backgroundImage: 'none', filter: 'none', opacity: '1', visibility: 'visible',
          };
        },
      };

      globalThis.document = {
        documentElement: html,
        body,
        createElement: (tag) => {
          if (tag === 'canvas') {
            return {
              width: 16,
              height: 16,
              getContext: () => ({
                clearRect: () => {},
                drawImage: () => {},
                getImageData: () => ({ data: canvasPixels }),
              }),
            };
          }
          return makeMockEl(tag.toUpperCase());
        },
      };

      const ie = new InlineEngine(tr, null, {
        smartIcons: true,
        withoutOwnSheets: (fn) => { sheetsDetached = true; try { fn(); } finally { sheetsDetached = false; } },
      });

      // 1. Initial SSR scan (plus burst of rapid hydration mutations) while canvas is unpainted:
      // must NOT invert prematurely and must NOT burn through retry slots or stack duplicate timers.
      for (let k = 0; k < 5; k++) ie.scanBrightBackdrops(section);
      assert.equal(canvas.getAttribute('data-dl-dim'), null, 'Unpainted canvas must not be inverted prematurely');
      assert.equal(ie.canvasTimers.size, 1, 'Unpainted canvas backdrop must schedule exactly one deduplicated retry timer');
      assert.equal(ie.canvasRetryCount.get(canvas), 1, 'Rapid repeated scans must not burn through canvas retry budget');

      // 2. Simulate Next.js hydration resizing canvas and painting bright sky pixels (#eaf0fa)
      canvas.width = 1440;
      canvas.height = 900;
      canvasPixels = new Uint8ClampedArray(16 * 16 * 4);
      for (let i = 0; i < canvasPixels.length; i += 4) {
        canvasPixels[i] = 234;
        canvasPixels[i + 1] = 240;
        canvasPixels[i + 2] = 250;
        canvasPixels[i + 3] = 255;
      }

      // Wait for first retry (120ms) to fire
      await new Promise((r) => setTimeout(r, 220));

      assert.equal(canvas.getAttribute('data-dl-dim'), '1', 'Hydrated bright hero canvas must be marked dimmed');
      assert.equal(canvas.style.getPropertyValue('filter'), CANVAS_DARK_FILTER,
        'Bright hero canvas must receive hue-preserving dark inversion filter');
      assert.equal(heading.getAttribute('data-dl-on-light'), null,
        'Overlaid hero text must stay light-on-dark (no data-dl-on-light dark ink stamped)');

      // 3. Exact clean teardown on restoreAll()
      ie.restoreAll();
      assert.equal(canvas.getAttribute('data-dl-dim'), null, 'restoreAll must clear data-dl-dim');
      assert.equal(canvas.style.getPropertyValue('filter'), '', 'restoreAll must restore canvas filter');
      assert.equal(ie.canvasTimers.size, 0, 'restoreAll must clear pending canvas timers');
    } finally {
      if (prevWin === undefined) delete globalThis.window;
      else globalThis.window = prevWin;
      if (prevDoc === undefined) delete globalThis.document;
      else globalThis.document = prevDoc;
    }
  });
});

describe('Automatic release helper (Chromium & Firefox)', () => {
  it('validates and computes next semver versions cleanly', () => {
    assert.deepEqual(parseSemver('1.3.3'), [1, 3, 3]);
    assert.equal(parseSemver('v1.3.3'), null);
    assert.equal(computeNextVersion('1.3.3', 'patch'), '1.3.4');
    assert.equal(computeNextVersion('1.3.3', 'minor'), '1.4.0');
    assert.equal(computeNextVersion('1.3.3', 'major'), '2.0.0');
    assert.equal(computeNextVersion('1.3.3', '2.1.5'), '2.1.5');
    assert.throws(() => computeNextVersion('1.3.3', 'not-a-version'));
  });

  it('syncs package.json + Chromium/Firefox manifests and packages versioned archives with SHA256SUMS', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'darklite-rel-test-'));
    try {
      fs.mkdirSync(path.join(tmp, 'src', 'extension'), { recursive: true });
      fs.mkdirSync(path.join(tmp, 'dist'), { recursive: true });
      fs.writeFileSync(path.join(tmp, 'package.json'), JSON.stringify({ name: 'darklite', version: '1.3.3' }, null, 2) + '\n');
      fs.writeFileSync(path.join(tmp, 'src', 'extension', 'manifest.chromium.json'), JSON.stringify({ manifest_version: 3, version: '1.3.3' }, null, 2) + '\n');
      fs.writeFileSync(path.join(tmp, 'src', 'extension', 'manifest.firefox.json'), JSON.stringify({ manifest_version: 3, version: '1.3.3' }, null, 2) + '\n');
      fs.writeFileSync(path.join(tmp, 'dist', 'darklite-chromium.zip'), Buffer.from('PK\x03\x04chr'));
      fs.writeFileSync(path.join(tmp, 'dist', 'darklite-firefox.xpi'), Buffer.from('PK\x03\x04ff'));

      syncVersionFiles(tmp, '1.3.4');
      assert.equal(JSON.parse(fs.readFileSync(path.join(tmp, 'package.json'), 'utf8')).version, '1.3.4');
      assert.equal(JSON.parse(fs.readFileSync(path.join(tmp, 'src', 'extension', 'manifest.chromium.json'), 'utf8')).version, '1.3.4');
      assert.equal(JSON.parse(fs.readFileSync(path.join(tmp, 'src', 'extension', 'manifest.firefox.json'), 'utf8')).version, '1.3.4');

      const art = prepareReleaseArtifacts(tmp, '1.3.4');
      assert.ok(fs.existsSync(art.chrPath) && path.basename(art.chrPath) === 'darklite-v1.3.4-chromium.zip');
      assert.ok(fs.existsSync(art.ffPath) && path.basename(art.ffPath) === 'darklite-v1.3.4-firefox.xpi');
      const sums = fs.readFileSync(art.sumsPath, 'utf8');
      assert.ok(sums.includes('darklite-v1.3.4-chromium.zip'), 'SHA256SUMS must list Chromium zip');
      assert.ok(sums.includes('darklite-v1.3.4-firefox.xpi'), 'SHA256SUMS must list Firefox xpi');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
