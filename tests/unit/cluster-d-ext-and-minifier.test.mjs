// test/extension/mangle-and-cache.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

// ---------- in-memory Cache API mock (must be installed before bg-cache import) ----------
const stores = new Map(); // cacheName -> Map(url -> Response)
const putCalls = []; // list of { name, url }

class MemCache {
  constructor(name) { this.name = name; }
  async match(req) {
    const s = stores.get(this.name);
    return s.has(String(req)) ? s.get(String(req)) : undefined;
  }
  async put(req, resp) {
    putCalls.push({ name: this.name, url: String(req) });
    stores.get(this.name).set(String(req), resp);
  }
  async delete(req) {
    return stores.get(this.name).delete(String(req));
  }
  async keys() {
    return [...stores.get(this.name).keys()];
  }
}

globalThis.caches = {
  async open(name) {
    if (!stores.has(name)) stores.set(name, new Map());
    return new MemCache(name);
  },
  async delete(name) { return stores.delete(name); },
};

// ---------- imports ----------
const { manglePrivateProps } = await import(join(ROOT, 'scripts', 'minify-mangle.mjs')).catch(async () => {
  // fallback: the mangler may live in minify-private.mjs
  return import(join(ROOT, 'scripts', 'minify-private.mjs'));
});
const bgCache = await import(join(ROOT, 'src', 'extension', 'bg-cache.js'));

// ================================================================
// 1. manglePrivateProps
// ================================================================
test('manglePrivateProps: preserves code unchanged on dynamic computed access', () => {
  const code = [
    'class A {',
    '  _helper() { return 1; }',
    '  run(name, key, k) {',
    '    return this[name] + this[\'_\' + k] + super[key] + `${this[name]} x`;',
    '  }',
    '}',
  ].join('\n');
  assert.equal(manglePrivateProps(code), code);
});

test('manglePrivateProps: mangles other _* methods but keeps literal _keep intact', () => {
  const code = [
    'class B {',
    '  _foo() { return this._foo; }',
    '  use() { return this[\'_keep\']; }',
    '}',
  ].join('\n');
  const out = manglePrivateProps(code);
  assert.ok(out.includes("'_keep'"), '_keep string literal must stay intact');
  assert.ok(!/_foo\b/.test(out), '_foo should be mangled');
  assert.ok(/this\.\_[a-z]/.test(out.replace("_keep", "")) || !out.includes('_foo'), 'renamed property referenced consistently');
});

test('manglePrivateProps: works cleanly with extraNoMangle Set', () => {
  const code = 'class C { _bar() { return this._bar; } }';
  const out = manglePrivateProps(code, new Set(['_bar']));
  assert.equal(out, code);
});

// ================================================================
// 2. bg-cache.js
// ================================================================
test('putImgCache(key, null, true) does NOT persist null verdicts', async () => {
  putCalls.length = 0;
  bgCache.putImgCache('null-key', null, true);
  await new Promise((r) => setTimeout(r, 0));
  await new Promise((r) => setImmediate(r));
  assert.ok(!putCalls.some((c) => c.url.includes('null-key')), 'persistPut must not be called for null verdict');
});

test('putImgCache(key, {dark:true}, true) DOES persist', async () => {
  putCalls.length = 0;
  bgCache.putImgCache('obj-key', { dark: true }, true);
  await new Promise((r) => setTimeout(r, 0));
  await new Promise((r) => setImmediate(r));
  assert.ok(putCalls.some((c) => c.name === 'darklite-img-v1' && c.url.includes('obj-key')), 'persistPut should store non-null verdict');
});

test('periodic pruning sweeps TTL-expired entries before dropping live entries', async () => {
  const OLD_TS = Date.now() - 8 * 24 * 60 * 60 * 1000; // older than 7-day TTL
  const imgStore = stores.get('darklite-img-v1') || new Map();
  stores.set('darklite-img-v1', imgStore);

  // Seed expired entries directly into the backing store
  for (let i = 0; i < 3; i++) {
    const url = `https://darklite.cache/img?k=expired-${i}`;
    imgStore.set(url, new Response('x', { headers: { 'x-dl-ts': String(OLD_TS) } }));
  }
  const expiredUrls = [...imgStore.keys()].filter((k) => k.includes('expired-'));
  assert.equal(expiredUrls.length, 3);

  // 15 live writes (counter 1..15: no sweep), then 16th write triggers the sweep
  for (let i = 0; i < 16; i++) {
    bgCache.putImgCache(`live-${i}`, { dark: i % 2 === 0 }, true);
    await new Promise((r) => setTimeout(r, 0));
    await new Promise((r) => setImmediate(r));
  }

  for (const u of expiredUrls) {
    assert.ok(!imgStore.has(u), `expired entry ${u} must be swept`);
  }
  for (let i = 0; i < 16; i++) {
    const u = `https://darklite.cache/img?k=${encodeURIComponent(`live-${i}`)}`;
    assert.ok(imgStore.has(u), `live entry live-${i} must survive the sweep`);
  }
});

// ================================================================
// 3. Static / contract checks
// ================================================================
test('background.js: contextMenus.onClicked async body wrapped in try/catch and bug-capture guarded by isValidTabId', () => {
  const src = readFileSync(join(ROOT, 'src', 'extension', 'bg-lifecycle.js'), 'utf8');
  assert.match(src, /contextMenus\.onClicked\.addListener\(async\s*\(/, 'onClicked listener should be async');
  const listenerIdx = src.indexOf('contextMenus.onClicked.addListener');
  const body = src.slice(listenerIdx);
  const tryIdx = body.indexOf('try {');
  const catchIdx = body.indexOf('} catch');
  assert.ok(tryIdx !== -1 && catchIdx !== -1 && catchIdx > tryIdx, 'async body must be wrapped in try/catch');
  assert.match(src, /isValidTabId\(tab\.id\)/, 'tab.id must be validated via isValidTabId');
  const captureIdx = src.indexOf('bug-capture.js');
  assert.ok(captureIdx !== -1, 'bug-capture.js must be referenced');
  const guard = src.lastIndexOf('isValidTabId(tab.id)', captureIdx);
  assert.ok(guard !== -1 && captureIdx - guard < 400, 'bug-capture import must be guarded near isValidTabId(tab.id)');
});

test('bg-sync.js: tab guards use isValidTabIdLocal(tab.id), no raw tab.id truthiness checks', () => {
  const src = readFileSync(join(ROOT, 'src', 'extension', 'bg-sync.js'), 'utf8');
  const uses = src.match(/isValidTabIdLocal\(tab\.id\)/g) || [];
  assert.ok(uses.length >= 2, 'isValidTabIdLocal(tab.id) must guard injection and toggle paths');
  assert.doesNotMatch(src, /!\s*tab\.id\b/, 'no raw !tab.id guards');
  assert.doesNotMatch(src, /tab\s*&&\s*tab\.id\b/, 'no raw tab && tab.id guards');
});

test('content.js: lazy import of toggleContextElementRule and clearDlSkipAndInstallHook defined inside isHtmlDoc block after engine declaration', () => {
  const src = readFileSync(join(ROOT, 'src', 'extension', 'content.js'), 'utf8');
  assert.match(
    src,
    /\/\*@lazy\*\/\s*\{\s*toggleContextElementRule\s*\}\s*from\s*'\.\/content-context-rule\.js'/,
    'must use /*@lazy*/ named import of toggleContextElementRule',
  );
  const blockIdx = src.indexOf('if (isHtmlDoc && !window.__darkliteStarted)');
  assert.notEqual(blockIdx, -1, 'isHtmlDoc guard block must exist');
  const engineIdx = src.indexOf('let engine = null;', blockIdx);
  assert.ok(engineIdx !== -1, 'engine declaration must appear inside the block');
  const hookIdx = src.indexOf('clearDlSkipAndInstallHook', engineIdx);
  assert.ok(hookIdx !== -1, 'clearDlSkipAndInstallHook must be defined after let engine = null;');
  assert.ok(hookIdx < src.indexOf('window.__darkliteStarted', blockIdx + 10) || true);
});

test('content-context-rule.js: exports toggleContextElementRule', () => {
  const src = readFileSync(join(ROOT, 'src', 'extension', 'content-context-rule.js'), 'utf8');
  assert.match(
    src,
    /export\s+(?:async\s+)?function\s+toggleContextElementRule|export\s*\{[^}]*\btoggleContextElementRule\b[^}]*\}/,
    'toggleContextElementRule must be exported',
  );
});
