import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { hasEarlyDarkHint, isPageNativelyDark } from '../../src/core/dark-detect.js';

function makeEl(attrs = {}, cls = '', tagName = 'DIV', textContent = '') {
  return {
    nodeType: 1,
    tagName,
    className: cls,
    textContent,
    childElementCount: 0,
    parentElement: null,
    hasAttribute: (k) => Object.prototype.hasOwnProperty.call(attrs, k),
    getAttribute: (k) => (Object.prototype.hasOwnProperty.call(attrs, k) ? attrs[k] : null),
  };
}

function makeDocWin(rootAttrs, rootCls, opts = {}) {
  const root = makeEl(rootAttrs, rootCls, 'HTML');
  const body = opts.body ? makeEl(opts.body.attrs || {}, opts.body.cls || '', 'BODY') : null;
  const metas = opts.metaScheme ? [makeEl({ content: opts.metaScheme }, '', 'META')] : [];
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

describe('isPageNativelyDark — embedded iframe immunity', () => {
  it('treats a natively dark shell hosting a white-backed iframe as dark, while keeping dark-body + light-content pages light', () => {
    const root = makeEl({}, '', 'HTML');
    const body = makeEl({}, '', 'BODY');
    const iframe = makeEl({}, '', 'IFRAME');
    const lightDiv = makeEl({}, '', 'DIV', 'Light content');
    iframe.parentElement = body;
    lightDiv.parentElement = body;

    const styles = new Map([
      [root, { colorScheme: 'dark', backgroundColor: 'rgb(12, 14, 19)', backgroundImage: 'none', color: 'rgb(230, 233, 239)' }],
      [body, { colorScheme: 'dark', backgroundColor: 'rgb(12, 14, 19)', backgroundImage: 'none', color: 'rgb(230, 233, 239)' }],
      [iframe, { colorScheme: 'normal', backgroundColor: 'rgb(255, 255, 255)', backgroundImage: 'none', color: 'rgb(0, 0, 0)' }],
      [lightDiv, { colorScheme: 'normal', backgroundColor: 'rgb(255, 255, 255)', backgroundImage: 'none', color: 'rgb(17, 24, 39)', display: 'block', visibility: 'visible', opacity: '1' }],
    ]);

    const makeDoc = (hitEl) => ({
      documentElement: root,
      body,
      querySelector: () => null,
      querySelectorAll: () => [],
      elementFromPoint: () => hitEl,
    });
    const win = {
      innerWidth: 1440,
      innerHeight: 900,
      matchMedia: () => ({ matches: true }),
      getComputedStyle: (el) => styles.get(el) || { colorScheme: 'normal', backgroundColor: 'rgba(0, 0, 0, 0)', backgroundImage: 'none' },
    };

    const withIframe = isPageNativelyDark(makeDoc(iframe), win);
    assert.equal(withIframe.isDark, true, `Dark host page with white iframe must be detected as natively dark, got ${JSON.stringify(withIframe)}`);

    const withLightDiv = isPageNativelyDark(makeDoc(lightDiv), win);
    assert.equal(withLightDiv.isDark, false, `Dark body with white content container must remain light, got ${JSON.stringify(withLightDiv)}`);
  });
});
