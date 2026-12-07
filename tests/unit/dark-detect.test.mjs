import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { hasEarlyDarkHint } from '../../src/core/dark-detect.js';

function makeEl(attrs = {}, cls = '') {
  return {
    nodeType: 1,
    className: cls,
    hasAttribute: (k) => Object.prototype.hasOwnProperty.call(attrs, k),
    getAttribute: (k) => (Object.prototype.hasOwnProperty.call(attrs, k) ? attrs[k] : null),
  };
}

function makeDocWin(rootAttrs, rootCls, opts = {}) {
  const root = makeEl(rootAttrs, rootCls);
  const body = opts.body ? makeEl(opts.body.attrs || {}, opts.body.cls || '') : null;
  const metas = opts.metaScheme ? [makeEl({ content: opts.metaScheme })] : [];
  const doc = {
    documentElement: root,
    body,
    styleSheets: [],
    querySelectorAll: (sel) => (sel.includes('meta') ? metas : []),
  };
  const win = {
    matchMedia: () => ({ matches: !!opts.prefersDark }),
    getComputedStyle: () => ({ colorScheme: 'normal', backgroundColor: 'rgba(0, 0, 0, 0)' }),
  };
  return { doc, win };
}

describe('hasEarlyDarkHint — instant zero-layout document_start detection', () => {
  it('detects YouTube, GitHub auto/dark, Twitch, Discord, Wikipedia night/os, meta color-scheme & inline bg', () => {
    // YouTube <html dark>
    let dw = makeDocWin({ dark: '' }, '');
    assert.equal(hasEarlyDarkHint(dw.doc, dw.win).isDark, true);

    // GitHub <html data-color-mode="auto" data-dark-theme="dark">
    dw = makeDocWin({ 'data-color-mode': 'auto', 'data-dark-theme': 'dark' }, '', { prefersDark: true });
    assert.equal(hasEarlyDarkHint(dw.doc, dw.win).isDark, true);
    dw = makeDocWin({ 'data-color-mode': 'auto', 'data-dark-theme': 'dark' }, '', { prefersDark: false });
    assert.equal(hasEarlyDarkHint(dw.doc, dw.win).isDark, false);

    // Twitch
    dw = makeDocWin({}, 'tw-root--hover tw-root--theme-dark');
    assert.equal(hasEarlyDarkHint(dw.doc, dw.win).isDark, true);

    // Discord theme-darker / theme-midnight
    dw = makeDocWin({}, 'app-focused theme-darker');
    assert.equal(hasEarlyDarkHint(dw.doc, dw.win).isDark, true);

    // Wikipedia Vector 2022 OS auto theme
    dw = makeDocWin({}, 'client-js skin-theme-clientpref-os', { prefersDark: true });
    assert.equal(hasEarlyDarkHint(dw.doc, dw.win).isDark, true);
    dw = makeDocWin({}, 'client-js skin-theme-clientpref-os', { prefersDark: false });
    assert.equal(hasEarlyDarkHint(dw.doc, dw.win).isDark, false);

    // <meta name="color-scheme" content="dark"> and "light dark"
    dw = makeDocWin({}, '', { metaScheme: 'dark' });
    assert.equal(hasEarlyDarkHint(dw.doc, dw.win).isDark, true);
    dw = makeDocWin({}, '', { metaScheme: 'light dark', prefersDark: true });
    assert.equal(hasEarlyDarkHint(dw.doc, dw.win).isDark, true);
    dw = makeDocWin({}, '', { metaScheme: 'light dark', prefersDark: false });
    assert.equal(hasEarlyDarkHint(dw.doc, dw.win).isDark, false);

    // X / Twitter inline dark body background
    dw = makeDocWin({}, '', { body: { attrs: { style: 'background-color: rgb(0, 0, 0);' } } });
    assert.equal(hasEarlyDarkHint(dw.doc, dw.win).isDark, true);

    // Mantine / MUI / Radix
    dw = makeDocWin({ 'data-mantine-color-scheme': 'dark' }, '');
    assert.equal(hasEarlyDarkHint(dw.doc, dw.win).isDark, true);

    // Explicitly light pages stay false
    dw = makeDocWin({ 'data-theme': 'light', dark: 'false' }, 'theme-light');
    assert.equal(hasEarlyDarkHint(dw.doc, dw.win).isDark, false);
    dw = makeDocWin({}, '', { body: { attrs: { style: 'background-color: #ffffff;' } } });
    assert.equal(hasEarlyDarkHint(dw.doc, dw.win).isDark, false);
  });
});
