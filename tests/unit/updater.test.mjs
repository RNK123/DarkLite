import test from 'node:test';
import assert from 'node:assert/strict';

import {
  GITHUB_RELEASES_PAGE,
  parseVersion,
  compareVersions,
  isSafeGitHubUrl,
  selectReleaseAsset,
  summarizeReleaseNotes,
  reconcileUpdateState,
  evaluateReleasePayload,
} from '../../src/core/updater.js';
import { DEFAULT_CONFIG, mergeConfig } from '../../src/core/config.js';

test('parseVersion & compareVersions handle semver, v-prefix, and prereleases', () => {
  assert.deepEqual(parseVersion('v1.3.11'), {
    major: 1, minor: 3, patch: 11, prerelease: '', normalized: '1.3.11',
  });
  assert.equal(parseVersion('not-a-version'), null);

  assert.equal(compareVersions('1.3.11', '1.3.2'), 1);
  assert.equal(compareVersions('v1.4.0', '1.3.99'), 1);
  assert.equal(compareVersions('1.3.11', 'v1.3.11'), 0);
  assert.equal(compareVersions('1.3.10', '1.3.11'), -1);
  assert.equal(compareVersions('1.4.0', '1.4.0-rc.1'), 1);
  assert.equal(compareVersions('1.4.0-rc.2', '1.4.0-rc.1'), 1);
  assert.equal(compareVersions('1.4.0-beta.1', '1.3.11'), 1);
});

test('isSafeGitHubUrl allows only HTTPS GitHub release hosts', () => {
  assert.equal(isSafeGitHubUrl('https://github.com/RNK123/DarkLite/releases/tag/v1.3.12'), true);
  assert.equal(isSafeGitHubUrl('https://objects.githubusercontent.com/github-production-release-asset/123'), true);
  assert.equal(isSafeGitHubUrl('http://github.com/RNK123/DarkLite/releases'), false);
  assert.equal(isSafeGitHubUrl('javascript:alert(1)'), false);
  assert.equal(isSafeGitHubUrl('https://evil.example/darklite.xpi'), false);
});

test('selectReleaseAsset picks signed Firefox XPI, unsigned fallback, and Chromium ZIP', () => {
  const assets = [
    { name: 'darklite-v1.4.0-chromium.zip', size: 120000, browser_download_url: 'https://github.com/RNK123/DarkLite/releases/download/v1.4.0/darklite-v1.4.0-chromium.zip' },
    { name: 'darklite-v1.4.0-firefox.xpi', size: 121000, browser_download_url: 'https://github.com/RNK123/DarkLite/releases/download/v1.4.0/darklite-v1.4.0-firefox.xpi' },
    { name: 'darklite-v1.4.0-firefox-signed.xpi', size: 125000, browser_download_url: 'https://github.com/RNK123/DarkLite/releases/download/v1.4.0/darklite-v1.4.0-firefox-signed.xpi' },
    { name: 'SHA256SUMS.txt', size: 300, browser_download_url: 'https://github.com/RNK123/DarkLite/releases/download/v1.4.0/SHA256SUMS.txt' },
  ];

  const ffSigned = selectReleaseAsset(assets, 'firefox');
  assert.equal(ffSigned.name, 'darklite-v1.4.0-firefox-signed.xpi');
  assert.equal(ffSigned.signed, true);

  const ffUnsigned = selectReleaseAsset(assets.filter((a) => !a.name.includes('signed')), 'firefox');
  assert.equal(ffUnsigned.name, 'darklite-v1.4.0-firefox.xpi');
  assert.equal(ffUnsigned.signed, false);

  const chr = selectReleaseAsset(assets, 'chromium');
  assert.equal(chr.name, 'darklite-v1.4.0-chromium.zip');
  assert.equal(chr.signed, false);

  // Reject unsafe asset hosts
  const bad = selectReleaseAsset([
    { name: 'darklite-v1.4.0-chromium.zip', size: 100, browser_download_url: 'https://attacker.invalid/evil.zip' },
  ], 'chromium');
  assert.equal(bad, null);
});

test('summarizeReleaseNotes strips SHA-256 block and truncates cleanly', () => {
  const body = [
    '## DarkLite v1.4.0',
    '',
    '### Highlights',
    '- Added GitHub update checker',
    '- Improved SVG contrast',
    '',
    '### SHA-256',
    '```',
    'deadbeef  darklite-v1.4.0-chromium.zip',
    '```',
  ].join('\n');
  const summary = summarizeReleaseNotes(body);
  assert.ok(summary.includes('Added GitHub update checker'));
  assert.ok(!summary.includes('deadbeef'));
  assert.ok(summarizeReleaseNotes('x'.repeat(500), 40).endsWith('…'));
  assert.equal(summarizeReleaseNotes('x'.repeat(500), 40).length, 40);
});

test('evaluateReleasePayload & reconcileUpdateState handle updates, dismissal, and post-upgrade clearing', () => {
  const payload = {
    tag_name: 'v1.4.0',
    html_url: 'https://github.com/RNK123/DarkLite/releases/tag/v1.4.0',
    published_at: '2026-12-15T12:00:00Z',
    body: '## DarkLite v1.4.0\n- Faster CSS engine',
    draft: false,
    assets: [
      { name: 'darklite-v1.4.0-chromium.zip', size: 110000, browser_download_url: 'https://github.com/RNK123/DarkLite/releases/download/v1.4.0/darklite-v1.4.0-chromium.zip' },
    ],
  };

  const st1 = evaluateReleasePayload(payload, '1.3.11', 'chromium', null, 1000, '"etag-1"');
  assert.equal(st1.hasUpdate, true);
  assert.equal(st1.latestVersion, '1.4.0');
  assert.equal(st1.assetName, 'darklite-v1.4.0-chromium.zip');
  assert.equal(st1.etag, '"etag-1"');
  assert.equal(st1.error, null);

  // Preserve dismissal for the same version
  const stDismissed = evaluateReleasePayload(payload, '1.3.11', 'chromium', { ...st1, dismissedVersion: '1.4.0' }, 2000);
  assert.equal(stDismissed.dismissedVersion, '1.4.0');

  // Clear dismissal when a newer version ships
  const stNewer = evaluateReleasePayload({ ...payload, tag_name: 'v1.4.1' }, '1.3.11', 'chromium', stDismissed, 3000);
  assert.equal(stNewer.dismissedVersion, '');

  // After user upgrades to 1.4.0, reconcileUpdateState clears hasUpdate immediately
  const afterUpgrade = reconcileUpdateState(st1, '1.4.0');
  assert.equal(afterUpgrade.hasUpdate, false);
  assert.equal(afterUpgrade.currentVersion, '1.4.0');

  // Draft releases are rejected
  const draftRes = evaluateReleasePayload({ ...payload, draft: true }, '1.3.11', 'chromium', null, 4000);
  assert.equal(draftRes.error, 'invalid_response');
  assert.equal(draftRes.releaseUrl, GITHUB_RELEASES_PAGE);
});

test('config autoCheckUpdates defaults to true and respects explicit false', () => {
  assert.equal(DEFAULT_CONFIG.autoCheckUpdates, true);
  assert.equal(mergeConfig({}).autoCheckUpdates, true);
  assert.equal(mergeConfig({ autoCheckUpdates: false }).autoCheckUpdates, false);
});
