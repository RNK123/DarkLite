import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { DEFAULT_CONFIG, mergeConfig } from '../../src/core/config.js';
import { hostToMatchPatterns, buildDynamicScriptRules } from '../../src/core/site-rules.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '../..');

describe('v1.3.0 MV3 Dynamic Scripting Rules', () => {
  it('converts domains, wildcards, URLs, and IPv4 to valid match patterns while skipping invalid hosts', () => {
    assert.deepEqual(hostToMatchPatterns('example.com'), ['*://example.com/*', '*://*.example.com/*']);
    assert.deepEqual(hostToMatchPatterns('*.Sub.Example.org'), ['*://sub.example.org/*', '*://*.sub.example.org/*']);
    assert.deepEqual(hostToMatchPatterns('https://docs.github.com/en/pages'), ['*://docs.github.com/*', '*://*.docs.github.com/*']);
    assert.deepEqual(hostToMatchPatterns('127.0.0.1'), ['*://127.0.0.1/*']);
    assert.deepEqual(hostToMatchPatterns(''), []);
    assert.deepEqual(hostToMatchPatterns('[::1]'), []);
    assert.deepEqual(hostToMatchPatterns('bad host!@#'), []);
  });

  it('unregisters all scripts when globally disabled (0 bytes injected on new tabs)', () => {
    const rules = buildDynamicScriptRules(mergeConfig({ enabled: false }));
    assert.equal(rules.register, false);
    assert.deepEqual(rules.matches, []);
  });

  it('excludes excludedSites, disabled overrides, and canvas apps in exclude mode while protecting forced subdomain overrides', () => {
    const cfg = mergeConfig({
      enabled: true,
      listMode: 'exclude',
      skipCanvasApps: true,
      excludedSites: ['bank.example.com', 'docs.example.org'],
      siteOverrides: {
        'sub.figma.com': { enabled: true },
        'off.news.test': { enabled: false },
      },
    });
    const rules = buildDynamicScriptRules(cfg);
    assert.equal(rules.register, true);
    assert.deepEqual(rules.matches, ['<all_urls>']);
    assert.ok(rules.excludeMatches.includes('*://bank.example.com/*'));
    assert.ok(rules.excludeMatches.includes('*://*.bank.example.com/*'));
    assert.ok(rules.excludeMatches.includes('*://off.news.test/*'));
    assert.ok(rules.excludeMatches.includes('*://excalidraw.com/*'));
    // figma.com MUST NOT be excluded because sub.figma.com is explicitly forced ON!
    assert.ok(!rules.excludeMatches.includes('*://figma.com/*'));
    assert.ok(!rules.excludeMatches.includes('*://*.figma.com/*'));
  });

  it('registers only includedSites + forced overrides in include mode (and unregisters if empty)', () => {
    const empty = buildDynamicScriptRules(mergeConfig({ enabled: true, listMode: 'include', includedSites: [] }));
    assert.equal(empty.register, false);

    const cfg = mergeConfig({
      enabled: true,
      listMode: 'include',
      includedSites: ['news.ycombinator.com'],
      siteOverrides: {
        'en.wikipedia.org': { enabled: true },
        'bad.news.ycombinator.com': { enabled: false },
      },
    });
    const rules = buildDynamicScriptRules(cfg);
    assert.equal(rules.register, true);
    assert.ok(rules.matches.includes('*://news.ycombinator.com/*'));
    assert.ok(rules.matches.includes('*://en.wikipedia.org/*'));
    assert.ok(!rules.matches.includes('<all_urls>'));
    assert.ok(rules.excludeMatches.includes('*://bad.news.ycombinator.com/*'));
  });

  it('supports syncSettings boolean and ignores legacy preferNativeDark cleanly', () => {
    assert.equal(DEFAULT_CONFIG.syncSettings, false);
    assert.equal('preferNativeDark' in DEFAULT_CONFIG, false);
    const merged = mergeConfig({ syncSettings: true, preferNativeDark: true });
    assert.equal(merged.syncSettings, true);
  });
});

describe('v1.3.0 early-curtain.js — include mode, time schedule & zero localStorage pollution', () => {
  const earlyCode = fs.readFileSync(path.join(ROOT, 'dist', 'chromium', 'early-curtain.js'), 'utf8');

  function runEarlyCurtain({ hostname, sessionCfg, nowHour = 22 }) {
    const ssMap = new Map();
    if (sessionCfg) ssMap.set('__dl_cfg_v1__', JSON.stringify(sessionCfg));
    const adopted = [];
    class FakeSheet {
      constructor() { this.cssText = ''; }
      replaceSync(t) { this.cssText = t; }
    }
    const RealDate = Date;
    class FixedDate extends RealDate {
      constructor(...a) { super(...(a.length ? a : [2026, 5, 1, nowHour, 30, 0])); }
    }
    const doc = {
      contentType: 'text/html',
      documentElement: { nodeType: 1, className: '', hasAttribute: () => false, getAttribute: () => null },
      body: null,
      head: null,
      querySelectorAll: () => [],
      getElementById: () => null,
      get adoptedStyleSheets() { return adopted; },
      set adoptedStyleSheets(v) { adopted.length = 0; adopted.push(...v); },
      defaultView: null,
    };
    const win = {
      location: { hostname },
      document: doc,
      sessionStorage: { getItem: (k) => (ssMap.has(k) ? ssMap.get(k) : null) },
      matchMedia: () => ({ matches: false }),
      CSSStyleSheet: FakeSheet,
      Date: FixedDate,
      setTimeout: () => 1,
      clearTimeout: () => {},
    };
    doc.defaultView = win;
    win.window = win;
    vm.runInNewContext(earlyCode, win);
    return { attached: adopted.length > 0, css: adopted[0]?.cssText || '' };
  }

  it('has zero localStorage references and zero userscript #__darklite_panel_host__ relics', () => {
    assert.ok(!earlyCode.includes('localStorage'), 'early-curtain.js must never touch page localStorage');
    assert.ok(!earlyCode.includes('__darklite_panel_host__'), 'dead userscript panel selector must be removed');
  });

  it('engages curtain for matched hosts in include mode and skips unmatched hosts', () => {
    const cfg = { enabled: true, listMode: 'include', includedSites: ['example.com'], excludedSites: [], siteOverrides: {} };
    assert.equal(runEarlyCurtain({ hostname: 'docs.example.com', sessionCfg: cfg }).attached, true);
    assert.equal(runEarlyCurtain({ hostname: 'other.org', sessionCfg: cfg }).attached, false);
  });

  it('evaluates time-window schedules accurately in early-curtain.js (including overnight windows)', () => {
    const cfg = {
      enabled: true,
      listMode: 'exclude',
      excludedSites: [],
      siteOverrides: {},
      schedule: { mode: 'time', start: '20:00', end: '07:00' },
    };
    assert.equal(runEarlyCurtain({ hostname: 'example.com', sessionCfg: cfg, nowHour: 22 }).attached, true);
    assert.equal(runEarlyCurtain({ hostname: 'example.com', sessionCfg: cfg, nowHour: 3 }).attached, true);
    assert.equal(runEarlyCurtain({ hostname: 'example.com', sessionCfg: cfg, nowHour: 13 }).attached, false);
  });
});
