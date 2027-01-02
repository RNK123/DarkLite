import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { dirname, resolve } from 'node:path';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

test('content.js has single ND storage flush and readBootState fallback', () => {
  const src = readFileSync(resolve(root, 'src/extension/content.js'), 'utf8');
  assert.equal((src.match(/storageGetKeys\(ND_STORE_KEY\)/g) || []).length, 1);
  assert.match(src, /Promise\.resolve\(\)\.then\(flushPendingNdHints\)/);
  assert.match(src, /function readBootState\(\)/);
  assert.match(src, /window\.wrappedJSObject && window\.wrappedJSObject\.__dlBootState/);
  assert.match(src, /window\.__dlBootState/);
});

test('background.js imports UPDATE_ALARM_NAME from bg-updater.js', () => {
  const src = readFileSync(resolve(root, 'src/extension/bg-lifecycle.js'), 'utf8');
  assert.match(src, /import\s+(?:\/\*@lazy\*\/\s+)?\{[^}]*UPDATE_ALARM_NAME[^}]*\}\s*from\s*['"]\.\/bg-updater\.js['"]/);
  assert.equal((src.match(/const\s+UPDATE_ALARM_NAME/g) || []).length, 0);
});

test('bg-cache.js exports and runs in Node', async () => {
  const mod = await import(pathToFileURL(resolve(root, 'src/extension/bg-cache.js')).href);
  for (const name of ['getCacheStats','clearL1Caches','lruGet','putCompiledCache','putImgCache','resolveCssRequest','fetchRemoteCss','persistGet','persistPut','persistCount','persistClear']) {
    assert.equal(typeof mod[name], 'function', name);
  }
  assert.ok(mod.imgProbeCache instanceof Map, 'imgProbeCache should be a Map');
  mod.clearL1Caches();
  assert.equal(typeof mod.getCacheStats(), 'object');
});
