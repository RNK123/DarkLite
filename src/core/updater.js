// Pure, zero-dependency GitHub Releases update logic for DarkLite.
// Kept browser-API free so it can be unit-tested directly in Node.

export const GITHUB_OWNER = 'RNK123';
export const GITHUB_REPO = 'DarkLite';
export const GITHUB_RELEASES_API = `https://api.github.com/repos/${GITHUB_OWNER}/${GITHUB_REPO}/releases/latest`;
export const GITHUB_RELEASES_PAGE = `https://github.com/${GITHUB_OWNER}/${GITHUB_REPO}/releases`;
export const UPDATE_CHECK_INTERVAL_MIN = 720; // 12 hours
export const UPDATE_CHECK_TTL_MS = UPDATE_CHECK_INTERVAL_MIN * 60 * 1000;

const SEMVER_RE = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;
const SAFE_GITHUB_HOSTS = new Set([
  'github.com',
  'objects.githubusercontent.com',
  'release-assets.githubusercontent.com',
]);

export function parseVersion(raw) {
  const m = SEMVER_RE.exec(String(raw || '').trim());
  if (!m) return null;
  return {
    major: Number(m[1]),
    minor: Number(m[2]),
    patch: Number(m[3]),
    prerelease: m[4] || '',
    normalized: `${Number(m[1])}.${Number(m[2])}.${Number(m[3])}${m[4] ? '-' + m[4] : ''}`,
  };
}

export function compareVersions(aRaw, bRaw) {
  const a = parseVersion(aRaw);
  const b = parseVersion(bRaw);
  if (!a || !b) return 0;
  if (a.major !== b.major) return a.major > b.major ? 1 : -1;
  if (a.minor !== b.minor) return a.minor > b.minor ? 1 : -1;
  if (a.patch !== b.patch) return a.patch > b.patch ? 1 : -1;
  if (a.prerelease === b.prerelease) return 0;
  if (!a.prerelease) return 1;  // stable > prerelease
  if (!b.prerelease) return -1;
  const ap = a.prerelease.split('.');
  const bp = b.prerelease.split('.');
  const len = Math.max(ap.length, bp.length);
  for (let i = 0; i < len; i++) {
    if (ap[i] === undefined) return -1;
    if (bp[i] === undefined) return 1;
    const an = /^\d+$/.test(ap[i]) ? Number(ap[i]) : null;
    const bn = /^\d+$/.test(bp[i]) ? Number(bp[i]) : null;
    if (an !== null && bn !== null) {
      if (an !== bn) return an > bn ? 1 : -1;
    } else if (an !== null) {
      return -1;
    } else if (bn !== null) {
      return 1;
    } else if (ap[i] !== bp[i]) {
      return ap[i] > bp[i] ? 1 : -1;
    }
  }
  return 0;
}

export function isSafeGitHubUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl) return false;
  try {
    const u = new URL(rawUrl);
    return u.protocol === 'https:' && SAFE_GITHUB_HOSTS.has(u.hostname);
  } catch {
    return false;
  }
}

export function selectReleaseAsset(assets, platform = 'chromium') {
  if (!Array.isArray(assets) || !assets.length) return null;
  const valid = assets.filter((a) => a && typeof a.name === 'string' && isSafeGitHubUrl(a.browser_download_url));
  if (!valid.length) return null;

  const findBy = (pred) => valid.find(pred) || null;
  let picked = null;
  let signed = false;

  if (platform === 'firefox') {
    picked = findBy((a) => /firefox-signed\.xpi$/i.test(a.name))
      || findBy((a) => /signed.*\.xpi$/i.test(a.name));
    if (picked) {
      signed = true;
    } else {
      picked = findBy((a) => /firefox\.xpi$/i.test(a.name))
        || findBy((a) => /\.xpi$/i.test(a.name));
    }
  } else {
    picked = findBy((a) => /chromium\.zip$/i.test(a.name))
      || findBy((a) => /\.zip$/i.test(a.name));
  }

  if (!picked) return null;
  return {
    name: picked.name,
    url: picked.browser_download_url,
    size: typeof picked.size === 'number' && picked.size >= 0 ? picked.size : 0,
    signed,
  };
}

export function summarizeReleaseNotes(body, maxLen = 360) {
  if (typeof body !== 'string' || !body.trim()) return '';
  // Drop SHA-256 block and installation boilerplate to keep the preview focused
  const cleaned = body
    .replace(/###\s*SHA-256[\s\S]*$/i, '')
    .replace(/```[\s\S]*?```/g, '')
    .replace(/^#+\s*/gm, '')
    .replace(/\r/g, '')
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l && !/^DarkLite v\d/i.test(l))
    .join('\n')
    .trim();
  if (cleaned.length <= maxLen) return cleaned;
  return cleaned.slice(0, maxLen - 1).trimEnd() + '…';
}

export function reconcileUpdateState(state, currentVersion) {
  const curParsed = parseVersion(currentVersion);
  const curNorm = curParsed ? curParsed.normalized : String(currentVersion || '0.0.0');
  if (!state || typeof state !== 'object') {
    return {
      currentVersion: curNorm,
      latestVersion: '',
      hasUpdate: false,
      releaseUrl: GITHUB_RELEASES_PAGE,
      downloadUrl: GITHUB_RELEASES_PAGE,
      assetName: '',
      assetSize: 0,
      assetSigned: false,
      publishedAt: '',
      releaseNotes: '',
      checkedAt: 0,
      etag: '',
      dismissedVersion: '',
      error: null,
    };
  }
  const latest = state.latestVersion ? (parseVersion(state.latestVersion)?.normalized || '') : '';
  const hasUpdate = !!(latest && compareVersions(latest, curNorm) > 0);
  return {
    currentVersion: curNorm,
    latestVersion: latest,
    hasUpdate,
    releaseUrl: isSafeGitHubUrl(state.releaseUrl) ? state.releaseUrl : GITHUB_RELEASES_PAGE,
    downloadUrl: isSafeGitHubUrl(state.downloadUrl) ? state.downloadUrl : (isSafeGitHubUrl(state.releaseUrl) ? state.releaseUrl : GITHUB_RELEASES_PAGE),
    assetName: typeof state.assetName === 'string' ? state.assetName : '',
    assetSize: typeof state.assetSize === 'number' ? state.assetSize : 0,
    assetSigned: !!state.assetSigned,
    publishedAt: typeof state.publishedAt === 'string' ? state.publishedAt : '',
    releaseNotes: typeof state.releaseNotes === 'string' ? state.releaseNotes : '',
    checkedAt: typeof state.checkedAt === 'number' ? state.checkedAt : 0,
    etag: typeof state.etag === 'string' ? state.etag : '',
    dismissedVersion: typeof state.dismissedVersion === 'string' ? state.dismissedVersion : '',
    error: state.error ? String(state.error) : null,
  };
}

export function evaluateReleasePayload(payload, currentVersion, platform = 'chromium', prevState = null, now = Date.now(), etag = '') {
  const base = reconcileUpdateState(prevState, currentVersion);
  if (!payload || typeof payload !== 'object' || payload.draft) {
    return { ...base, checkedAt: now, error: 'invalid_response' };
  }
  const parsed = parseVersion(payload.tag_name || payload.name || '');
  if (!parsed) {
    return { ...base, checkedAt: now, error: 'invalid_version' };
  }
  const releaseUrl = isSafeGitHubUrl(payload.html_url) ? payload.html_url : GITHUB_RELEASES_PAGE;
  const asset = selectReleaseAsset(payload.assets, platform);
  const latestVersion = parsed.normalized;
  const hasUpdate = compareVersions(latestVersion, base.currentVersion) > 0;
  const dismissedVersion = base.dismissedVersion === latestVersion ? latestVersion : '';

  return {
    currentVersion: base.currentVersion,
    latestVersion,
    hasUpdate,
    releaseUrl,
    downloadUrl: asset ? asset.url : releaseUrl,
    assetName: asset ? asset.name : '',
    assetSize: asset ? asset.size : 0,
    assetSigned: asset ? asset.signed : false,
    publishedAt: typeof payload.published_at === 'string' ? payload.published_at : '',
    releaseNotes: summarizeReleaseNotes(payload.body || ''),
    checkedAt: now,
    etag: etag || base.etag || '',
    dismissedVersion,
    error: null,
  };
}
