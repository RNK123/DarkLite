import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { isPageNativelyDark } from '../../src/core/dark-detect.js';
import { shadowMethods } from '../../src/core/engine-shadow.js';

if (typeof globalThis.NodeFilter === 'undefined') {
  globalThis.NodeFilter = { SHOW_ELEMENT: 1 };
}

test('dark-detect: regression fixes', async (t) => {
  const setupDoc = (overrides = {}) => {
    const doc = {
      documentElement: {
        dataset: {},
        getAttribute: (n) => doc.documentElement.dataset[n.replace('data-', '')] || null,
        hasAttribute: (n) => doc.documentElement.getAttribute(n) !== null,
        hasAttributes: () => true,
        style: {},
        nodeType: 1,
        className: '',
      },
      body: {
        dataset: {},
        firstElementChild: { tagName: 'DIV', getAttribute: () => null, hasAttribute: () => false, hasAttributes: () => false, getBoundingClientRect: () => ({ width: 0, height: 0 }) },
        nodeType: 1,
        getAttribute: () => null,
        hasAttribute: () => false,
        hasAttributes: () => false,
        getBoundingClientRect: () => ({ width: 0, height: 0 }),
      },
      head: { querySelectorAll: () => [] },
      querySelector: () => null,
      createTreeWalker: () => ({ nextNode: () => null }),
      elementFromPoint: () => ({
        nodeType: 1,
        tagName: 'DIV',
        getAttribute: () => null,
        hasAttribute: () => false,
        hasAttributes: () => false,
        getBoundingClientRect: () => ({ width: 100, height: 100 }),
      }),
      styleSheets: [],
    };
    
    // Merge overrides
    Object.assign(doc, overrides);
    
    const win = {
      matchMedia: () => ({ matches: false }),
      getComputedStyle: (el) => ({
        backgroundColor: 'rgba(0,0,0,0)',
        colorScheme: 'normal',
        color: 'rgb(0,0,0)',
        ...el.style,
      }),
      innerWidth: 1024,
      innerHeight: 768,
    };
    return { doc, win };
  };

  await t.test('Light regression: explicit light signals override dark detections', () => {
    const { doc, win } = setupDoc();
    doc.documentElement.dataset.theme = 'light';
    doc.documentElement.style.colorScheme = 'light';
    // Ensure we trigger the 4 dark elements (simulating hero)
    doc.elementFromPoint = () => ({
      nodeType: 1,
      tagName: 'DIV',
      getAttribute: () => null,
      hasAttribute: () => false,
      hasAttributes: () => false,
      getBoundingClientRect: () => ({ width: 100, height: 100 }),
      style: { backgroundColor: 'rgb(59, 60, 56)' },
    });

    const result = isPageNativelyDark(doc, win);
    assert.equal(result.isDark, false);
    assert.equal(result.reason, 'light');
  });

  await t.test('Native dark regression: handle transparent body with dark content', () => {
    const { doc, win } = setupDoc();
    // No explicit light/dark signals
    doc.documentElement.style.colorScheme = 'normal';
    doc.elementFromPoint = () => ({
      nodeType: 1,
      tagName: 'DIV',
      getAttribute: () => null,
      hasAttribute: () => false,
      hasAttributes: () => false,
      getBoundingClientRect: () => ({ width: 100, height: 100 }),
      style: { backgroundColor: 'rgb(20, 20, 20)', color: 'rgb(255, 255, 255)' },
    });

    const result = isPageNativelyDark(doc, win);
    // Should trigger native-dark-viewport
    assert.equal(result.isDark, true);
    assert.equal(result.reason, 'native-dark-viewport');
  });

  await t.test('Explicit dark regression: honor styles', () => {
    const { doc, win } = setupDoc();
    doc.documentElement.style.colorScheme = 'dark';

    const result = isPageNativelyDark(doc, win);
    assert.equal(result.isDark, true);
  });
});

test('engine-shadow: MutationObserver regression', async (t) => {
  const mockEngine = {
    active: true,
    mode: 'dynamic',
    shadowMap: new Map(),
    pendingShadowRoots: [],
    _scheduleUrgentSync: t.mock.fn(),
    _ensureSharedShadowObserver: shadowMethods._ensureSharedShadowObserver,
  };

  const mockSR = { nodeType: 11, getRootNode: () => mockSR };
  mockEngine.shadowMap.set(mockSR, { settled: true });

  const capturedObs = {
    observe: t.mock.fn(),
  };
  global.MutationObserver = class {
    constructor(cb) {
      this.cb = cb;
      capturedObs.instance = this;
    }
    observe = capturedObs.observe;
  };

  await t.test('MutationObserver callback triggers correctly for STYLE', () => {
    const obs = mockEngine._ensureSharedShadowObserver();
    
    // Simulate childList record with STYLE target
    const styleEl = { nodeType: 1, tagName: 'STYLE', getRootNode: () => mockSR };
    const textNode = { nodeType: 3 };
    
    obs.cb([
      {
        type: 'childList',
        target: styleEl,
        addedNodes: [textNode]
      }
    ]);

    const rec = mockEngine.shadowMap.get(mockSR);
    assert.equal(rec.settled, false, 'Shadow root should be unsettled');
    assert.ok(mockEngine.pendingShadowRoots.includes(mockSR), 'Shadow root should be enqueued');
    assert.equal(mockEngine._scheduleUrgentSync.mock.callCount(), 1, '_scheduleUrgentSync should be called');
  });

  await t.test('Ensure attributeFilter includes href and rel', () => {
    const src = fs.readFileSync(new URL('../../src/core/engine-shadow.js', import.meta.url), 'utf8');
    const m = src.match(/attributeFilter:\s*\[([^\]]*)\]/);
    assert.ok(m, 'attributeFilter array should exist in source');
    const list = m[1];
    assert.ok(list.includes("'href'") || list.includes('"href"'), 'attributeFilter must include href');
    assert.ok(list.includes("'rel'") || list.includes('"rel"'), 'attributeFilter must include rel');
  });
});
