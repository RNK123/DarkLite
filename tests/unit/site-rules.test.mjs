import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_CONFIG, mergeConfig, isScheduleActive, hostMatchesPattern } from '../../src/core/constants.js';
import { resolveSiteState } from '../../src/core/site-rules.js';
import { getSiteFixCss } from '../../src/core/sheet-base-css.js';

describe('hostMatchesPattern & schedule', () => {
  it('matches exact host and subdomains without false positives', () => {
    assert.equal(hostMatchesPattern('wikipedia.org', 'wikipedia.org'), true);
    assert.equal(hostMatchesPattern('fr.wikipedia.org', 'wikipedia.org'), true);
    assert.equal(hostMatchesPattern('notwikipedia.org', 'wikipedia.org'), false);
    assert.equal(hostMatchesPattern('https://EN.Wikipedia.org/wiki/Test', '*.wikipedia.org'), true);
  });

  it('handles overnight and daytime schedules properly', () => {
    const night = { mode: 'time', start: '21:00', end: '07:00' };
    assert.equal(isScheduleActive(night, new Date(2026, 0, 1, 22, 30)), true);
    assert.equal(isScheduleActive(night, new Date(2026, 0, 1, 3, 15)), true);
    assert.equal(isScheduleActive(night, new Date(2026, 0, 1, 12, 0)), false);

    const day = { mode: 'time', start: '09:00', end: '17:00' };
    assert.equal(isScheduleActive(day, new Date(2026, 0, 1, 10, 0)), true);
    assert.equal(isScheduleActive(day, new Date(2026, 0, 1, 20, 0)), false);

    assert.equal(isScheduleActive({ mode: 'system' }, new Date(), true), true);
    assert.equal(isScheduleActive({ mode: 'system' }, new Date(), false), false);
  });
});

describe('resolveSiteState', () => {
  it('respects global toggle, exclude list, include list, canvas apps, and force override', () => {
    const off = mergeConfig({ ...DEFAULT_CONFIG, enabled: false });
    assert.equal(resolveSiteState(off, 'example.com').active, false);

    const excl = mergeConfig({ excludedSites: ['example.com'] });
    assert.equal(resolveSiteState(excl, 'sub.example.com').active, false);
    assert.equal(resolveSiteState(excl, 'sub.example.com').reason, 'site-excluded');
    assert.equal(resolveSiteState(excl, 'other.com').active, true);

    const incl = mergeConfig({ listMode: 'include', includedSites: ['docs.rs'] });
    assert.equal(resolveSiteState(incl, 'docs.rs').active, true);
    assert.equal(resolveSiteState(incl, 'other.com').active, false);
    assert.equal(resolveSiteState(incl, 'other.com').reason, 'not-included');

    const canvas = mergeConfig({ skipCanvasApps: true });
    assert.equal(resolveSiteState(canvas, 'www.figma.com').active, false);
    assert.equal(resolveSiteState(canvas, 'www.figma.com').reason, 'canvas-app');

    const forced = mergeConfig({ skipCanvasApps: true, siteOverrides: { 'figma.com': { enabled: true, preset: 'oled', bgColor: '#000000' } } });
    const st = resolveSiteState(forced, 'www.figma.com');
    assert.equal(st.active, true);
    assert.equal(st.theme.preset, 'oled');
    assert.equal(st.theme.bgColor, '#000000');
  });

  it('returns curated fix CSS for wikipedia', () => {
    assert.ok(getSiteFixCss('fr.wikipedia.org').includes('mwe-math-fallback-image-inline'));
    assert.equal(getSiteFixCss('example.com'), '');
  });
});
