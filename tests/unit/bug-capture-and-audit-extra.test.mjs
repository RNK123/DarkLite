import test from 'node:test';
import assert from 'node:assert/strict';
import {
  MAX_BUG_ENTRIES,
  sanitizeCaptureUrl,
  normalizeBugCapture,
  appendBugCapture,
  inferRootCauseKey,
  clusterBugInbox,
  formatBugInboxMarkdown,
} from '../../src/core/bug-capture-model.js';
import { runVisualAudit } from '../../src/core/visual-audit.js';

function createMockDoc(childrenSpecs, { bg = 'rgb(20, 22, 26)', url = 'https://app.example.com/dash' } = {}) {
  const styleMap = new WeakMap();
  const makeEl = (spec, parent = null) => {
    const el = {
      nodeType: 1,
      tagName: (spec.tag || 'div').toUpperCase(),
      id: spec.id || '',
      className: spec.className || '',
      attributes: Object.entries(spec.attrs || {}).map(([name, value]) => ({ name, value })),
      parentElement: parent,
      children: [],
      get childElementCount() { return this.children.length; },
      firstChild: null,
      nextSibling: null,
      currentSrc: spec.src || '',
      alt: spec.alt || '',
      getAttribute(name) {
        if (name === 'style') return spec.inlineStyle || null;
        if (name === 'src') return spec.src || null;
        return (spec.attrs && spec.attrs[name]) ?? null;
      },
      hasAttribute(name) {
        return !!(spec.attrs && Object.prototype.hasOwnProperty.call(spec.attrs, name));
      },
      getBoundingClientRect() {
        const r = spec.rect || { left: 10, top: 10, width: 200, height: 40 };
        return { left: r.left, top: r.top, width: r.width, height: r.height, right: r.left + r.width, bottom: r.top + r.height };
      },
      getRootNode() { return doc; },
      contains(other) {
        let cur = other;
        while (cur) {
          if (cur === el) return true;
          cur = cur.parentElement;
        }
        return false;
      },
      querySelectorAll(sel) {
        const out = [];
        const tags = sel === '*' ? null : new Set(sel.toLowerCase().split(',').map((s) => s.trim()));
        const walk = (n) => {
          for (const c of n.children) {
            if (!tags || tags.has(c.tagName.toLowerCase())) out.push(c);
            walk(c);
          }
        };
        walk(el);
        return out;
      },
    };
    if (spec.contentDocument !== undefined) {
      el.contentDocument = spec.contentDocument;
    } else if (spec.throwCrossOrigin) {
      Object.defineProperty(el, 'contentDocument', {
        get() { throw new Error('SecurityError: blocked cross-origin frame'); },
      });
    }
    const cs = {
      display: 'block',
      visibility: 'visible',
      opacity: '1',
      overflow: 'visible',
      clip: 'auto',
      clipPath: 'none',
      textIndent: '0px',
      colorScheme: 'dark',
      color: 'rgb(230, 234, 240)',
      backgroundColor: 'rgba(0, 0, 0, 0)',
      backgroundImage: 'none',
      filter: 'none',
      mixBlendMode: 'normal',
      fontSize: '14px',
      fontWeight: '400',
      textShadow: 'none',
      boxShadow: 'none',
      borderTopWidth: '0px',
      borderTopStyle: 'none',
      borderTopColor: 'rgba(0, 0, 0, 0)',
      borderTopLeftRadius: '0px',
      fill: 'none',
      stroke: 'none',
      strokeWidth: '1px',
      cursor: 'auto',
      ...(spec.style || {}),
    };
    styleMap.set(el, cs);
    if (spec.text) {
      const txt = { nodeType: 3, nodeValue: spec.text, nextSibling: null };
      el.firstChild = txt;
    }
    for (const cSpec of spec.children || []) {
      const child = makeEl(cSpec, el);
      el.children.push(child);
    }
    return el;
  };

  const doc = {
    location: { href: url, hostname: new URL(url).hostname },
    defaultView: null,
    documentElement: null,
    body: null,
    querySelectorAll(sel) {
      return doc.documentElement.querySelectorAll(sel);
    },
  };
  doc.defaultView = {
    innerWidth: 1280,
    innerHeight: 820,
    location: doc.location,
    getComputedStyle: (el) => styleMap.get(el) || null,
  };
  doc.documentElement = makeEl({
    tag: 'html',
    rect: { left: 0, top: 0, width: 1280, height: 820 },
    style: { backgroundColor: bg },
    children: [{
      tag: 'body',
      rect: { left: 0, top: 0, width: 1280, height: 820 },
      style: { backgroundColor: bg },
      children: childrenSpecs,
    }],
  });
  doc.body = doc.documentElement.children[0];
  return doc;
}

test('sanitizeCaptureUrl strips sensitive query params and hashes', () => {
  assert.equal(
    sanitizeCaptureUrl('https://console.subq.ai/api-keys?token=sk_secret_123#section'),
    'https://console.subq.ai/api-keys'
  );
  assert.equal(sanitizeCaptureUrl('not a valid url?secret=1#hash'), 'not a valid url');
  assert.equal(sanitizeCaptureUrl(''), '');
});

test('normalizeBugCapture strips scripts, caps huge fields, and validates tags', () => {
  const bigHtml = '<div><script>alert(1)</script>' + 'x'.repeat(2000) + '</div>';
  const norm = normalizeBugCapture({
    url: 'https://example.com/app?auth=secret',
    tag: 'invalid-tag',
    outerHTML: bigHtml,
    ancestors: Array.from({ length: 10 }, (_, i) => ({ sel: `div.a${i}` })),
    matchedRules: Array.from({ length: 20 }, (_, i) => `.r${i} { color: red; }`),
  });
  assert.equal(norm.url, 'https://example.com/app');
  assert.equal(norm.host, 'example.com');
  assert.equal(norm.tag, 'auto');
  assert.equal(norm.outerHTML.includes('<script'), false);
  assert.ok(norm.outerHTML.length <= 1400);
  assert.equal(norm.ancestors.length, 6);
  assert.equal(norm.matchedRules.length, 12);
});

test('appendBugCapture updates existing id in-place and caps FIFO at MAX_BUG_ENTRIES', () => {
  let inbox = null;
  inbox = appendBugCapture(inbox, { id: 'bug-1', url: 'https://a.test/1', tag: 'auto' });
  inbox = appendBugCapture(inbox, { id: 'bug-1', url: 'https://a.test/1', tag: 'contrast', note: 'muted label' });
  assert.equal(inbox.items.length, 1);
  assert.equal(inbox.items[0].tag, 'contrast');
  assert.equal(inbox.items[0].note, 'muted label');

  for (let i = 0; i < MAX_BUG_ENTRIES + 12; i++) {
    inbox = appendBugCapture(inbox, { id: `bug-n-${i}`, url: `https://s${i}.test/` });
  }
  assert.equal(inbox.items.length, MAX_BUG_ENTRIES);
  assert.equal(inbox.items[inbox.items.length - 1].id, `bug-n-${MAX_BUG_ENTRIES + 11}`);
});

test('inferRootCauseKey, clusterBugInbox, and formatBugInboxMarkdown cluster accurately', () => {
  let inbox = null;
  inbox = appendBugCapture(inbox, {
    id: 'c1',
    url: 'https://console.subq.ai/keys',
    tag: 'flicker',
    dlAttrs: { 'data-dl-inv-ctrl': '1' },
    flickerTimeline: [{ tMs: 60, kind: 'style-flip', target: 'button', detail: 'data-dl-inv-ctrl toggled' }],
  });
  inbox = appendBugCapture(inbox, {
    id: 'c2',
    url: 'https://app.other.dev/settings',
    tag: 'flicker',
    dlAttrs: { 'data-dl-inv-ctrl': '1' },
  });
  inbox = appendBugCapture(inbox, {
    id: 'c3',
    url: 'https://shop.example.com/item',
    tag: 'auto',
    computed: { mixBlendMode: 'multiply' },
  });
  inbox = appendBugCapture(inbox, {
    id: 'c4',
    url: 'https://docs.example.com/ui',
    tag: 'contrast',
    computed: { color: 'rgba(200, 200, 200, 0.5)' },
  });

  assert.equal(inferRootCauseKey(inbox.items[0]), 'flicker:inv-ctrl');
  assert.equal(inferRootCauseKey(inbox.items[2]), 'media:destructive-blend-mode');
  assert.equal(inferRootCauseKey(inbox.items[3]), 'contrast:translucent-or-color-mix');

  const clustered = clusterBugInbox(inbox);
  assert.equal(clustered.total, 4);
  assert.equal(clustered.uniqueHosts, 4);
  assert.equal(clustered.groups[0].key, 'flicker:inv-ctrl');
  assert.equal(clustered.groups[0].count, 2);

  const md = formatBugInboxMarkdown(inbox);
  assert.match(md, /# DarkLite Browser Bug Capture Inbox/);
  assert.match(md, /`flicker:inv-ctrl` \| 2/);
  assert.match(md, /Flicker timeline \(1 events\)/);
});

test('visual-audit-extra detects destructive mix-blend-mode, dark wordmark SVGs, dark swatches & same-origin iframes', () => {
  const iframeDoc = createMockDoc([
    {
      tag: 'p',
      className: 'sub-text',
      text: 'Unreadable dark text inside same-origin iframe',
      rect: { left: 10, top: 10, width: 220, height: 24 },
      style: { color: 'rgb(28, 30, 34)' },
    },
  ]);

  const doc = createMockDoc([
    // 1. Destructive mix-blend-mode on IMG (should flag) + normal IMG (should NOT flag)
    {
      tag: 'img',
      id: 'blend-bad',
      src: 'https://cdn.example.com/photo.jpg',
      rect: { left: 10, top: 10, width: 120, height: 80 },
      style: { mixBlendMode: 'multiply' },
    },
    {
      tag: 'img',
      id: 'blend-ok',
      src: 'https://cdn.example.com/photo2.jpg',
      rect: { left: 150, top: 10, width: 120, height: 80 },
      style: { mixBlendMode: 'normal' },
    },
    // 2. Wide dark wordmark SVG > 72px (should flag dark-wordmark-svg)
    {
      tag: 'svg',
      id: 'navy-wordmark',
      rect: { left: 10, top: 110, width: 180, height: 36 },
      children: [
        { tag: 'path', style: { fill: 'rgb(17, 24, 39)' } },
        { tag: 'path', style: { fill: 'rgb(20, 30, 48)' } },
      ],
    },
    // 3. Two-tone wordmark SVG: 1 bright orange dot + 3 dark navy letters (should flag two-tone-dark-wordmark-svg)
    {
      tag: 'svg',
      id: 'twotone-wordmark',
      rect: { left: 220, top: 110, width: 180, height: 36 },
      children: [
        { tag: 'circle', style: { fill: 'rgb(249, 115, 22)' } },
        { tag: 'path', style: { fill: 'rgb(16, 32, 64)' } },
        { tag: 'path', style: { fill: 'rgb(16, 32, 64)' } },
        { tag: 'path', style: { fill: 'rgb(16, 32, 64)' } },
      ],
    },
    // 4. Small chart legend swatch: dark collapsed swatch (flag) vs bright swatch (no flag)
    {
      tag: 'div',
      id: 'legend-wrap',
      rect: { left: 10, top: 170, width: 200, height: 28 },
      style: { backgroundColor: 'rgb(20, 22, 26)' },
      children: [
        {
          tag: 'span',
          id: 'swatch-dark',
          rect: { left: 12, top: 174, width: 14, height: 14 },
          style: { backgroundColor: 'rgb(28, 30, 36)', borderTopLeftRadius: '4px' },
        },
        {
          tag: 'span',
          id: 'swatch-bright',
          rect: { left: 40, top: 174, width: 14, height: 14 },
          style: { backgroundColor: 'rgb(34, 197, 94)', borderTopLeftRadius: '4px' },
        },
      ],
    },
    // 5. Same-origin iframe + cross-origin iframe (should audit first, skip second safely)
    {
      tag: 'iframe',
      id: 'same-origin-frame',
      rect: { left: 10, top: 220, width: 320, height: 120 },
      contentDocument: iframeDoc,
    },
    {
      tag: 'iframe',
      id: 'cross-origin-frame',
      rect: { left: 360, top: 220, width: 320, height: 120 },
      throwCrossOrigin: true,
    },
  ]);

  const res = runVisualAudit(doc);
  const patterns = new Set(res.issues.map((it) => it.pattern));

  assert.ok(patterns.has('destructive-blend-mode'), `expected destructive-blend-mode in ${[...patterns]}`);
  assert.ok(!res.issues.some((it) => it.selector.includes('blend-ok')), 'normal img must not be flagged');
  assert.ok(patterns.has('dark-wordmark-svg'), `expected dark-wordmark-svg in ${[...patterns]}`);
  assert.ok(patterns.has('two-tone-dark-wordmark-svg'), `expected two-tone-dark-wordmark-svg in ${[...patterns]}`);
  assert.ok(patterns.has('dark-swatch-on-dark'), `expected dark-swatch-on-dark in ${[...patterns]}`);
  assert.ok(!res.issues.some((it) => it.selector.includes('swatch-bright')), 'bright swatch must not be flagged');
  assert.ok(
    res.issues.some((it) => it.selector.startsWith('iframe > ') && it.type === 'low-contrast-text'),
    'expected same-origin iframe low-contrast issue prefixed with iframe >'
  );
});
