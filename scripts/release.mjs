#!/usr/bin/env node
/**
 * Zero-dependency release version manager & packager for DarkLite (Chromium + Firefox).
 *
 * Usage:
 *   node scripts/release.mjs <patch|minor|major|X.Y.Z> [--tag] [--dry-run]
 *   node scripts/release.mjs --package-only [--out-dir dist/release]
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

const VERSION_FILES = [
  'package.json',
  path.join('src', 'extension', 'manifest.chromium.json'),
  path.join('src', 'extension', 'manifest.firefox.json'),
];

const SEMVER_RE = /^(\d+)\.(\d+)\.(\d+)$/;

export function parseSemver(version) {
  const m = SEMVER_RE.exec(String(version || '').trim());
  if (!m) return null;
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}

export function computeNextVersion(currentVersion, bumpOrExact) {
  const cur = parseSemver(currentVersion);
  if (!cur) throw new Error(`Current version is not valid X.Y.Z: "${currentVersion}"`);
  const spec = String(bumpOrExact || '').trim();
  if (spec === 'patch') return `${cur[0]}.${cur[1]}.${cur[2] + 1}`;
  if (spec === 'minor') return `${cur[0]}.${cur[1] + 1}.0`;
  if (spec === 'major') return `${cur[0] + 1}.0.0`;
  const exact = parseSemver(spec);
  if (!exact) {
    throw new Error(`Invalid version target "${spec}" — use patch, minor, major, or X.Y.Z`);
  }
  return `${exact[0]}.${exact[1]}.${exact[2]}`;
}

export function syncVersionFiles(rootDir, nextVersion, { dryRun = false } = {}) {
  if (!parseSemver(nextVersion)) {
    throw new Error(`Refusing to write non-X.Y.Z WebExtension version "${nextVersion}"`);
  }
  const updated = [];
  for (const rel of VERSION_FILES) {
    const abs = path.join(rootDir, rel);
    const raw = fs.readFileSync(abs, 'utf8');
    const parsed = JSON.parse(raw);
    const prev = parsed.version;
    const nextRaw = raw.replace(
      /("version"\s*:\s*")([^"]+)(")/,
      (_, pre, _old, post) => `${pre}${nextVersion}${post}`
    );
    if (JSON.parse(nextRaw).version !== nextVersion) {
      throw new Error(`Failed to update "version" cleanly in ${rel}`);
    }
    if (!dryRun && nextRaw !== raw) {
      fs.writeFileSync(abs, nextRaw, 'utf8');
    }
    updated.push({ file: rel, from: prev, to: nextVersion });
  }
  return updated;
}

export function sha256File(filePath) {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

export function prepareReleaseArtifacts(rootDir, version, outDirRel = path.join('dist', 'release')) {
  const distDir = path.join(rootDir, 'dist');
  const outDir = path.isAbsolute(outDirRel) ? outDirRel : path.join(rootDir, outDirRel);
  const srcChr = path.join(distDir, 'darklite-chromium.zip');
  const srcFf = path.join(distDir, 'darklite-firefox.xpi');
  if (!fs.existsSync(srcChr) || !fs.existsSync(srcFf)) {
    throw new Error('Missing built dist archives. Run "node scripts/build.mjs" first.');
  }

  fs.mkdirSync(outDir, { recursive: true });
  const chrName = `darklite-v${version}-chromium.zip`;
  const ffName = `darklite-v${version}-firefox.xpi`;
  const dstChr = path.join(outDir, chrName);
  const dstFf = path.join(outDir, ffName);
  fs.copyFileSync(srcChr, dstChr);
  fs.copyFileSync(srcFf, dstFf);

  const lines = [
    `${sha256File(dstChr)}  ${chrName}`,
    `${sha256File(dstFf)}  ${ffName}`,
  ];
  const sumsPath = path.join(outDir, 'SHA256SUMS.txt');
  fs.writeFileSync(sumsPath, lines.join('\n') + '\n', 'utf8');

  return { outDir, chrPath: dstChr, ffPath: dstFf, sumsPath };
}

function parseCliArgs(argv) {
  const opts = { target: '', packageOnly: false, outDir: path.join('dist', 'release'), tag: false, dryRun: false, help: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '-h' || a === '--help') opts.help = true;
    else if (a === '--package-only') opts.packageOnly = true;
    else if (a === '--tag') opts.tag = true;
    else if (a === '--dry-run') opts.dryRun = true;
    else if (a === '--out-dir' && i + 1 < argv.length) opts.outDir = argv[++i];
    else if (a.startsWith('--out-dir=')) opts.outDir = a.slice(10);
    else if (!a.startsWith('-') && !opts.target) opts.target = a;
    else throw new Error(`Unknown argument: ${a}`);
  }
  return opts;
}

function printHelp() {
  console.log(`Usage:
  node scripts/release.mjs <patch|minor|major|X.Y.Z> [--tag] [--dry-run]
  node scripts/release.mjs --package-only [--out-dir dist/release]

Options:
  --package-only   Copy built dist archives into versioned release filenames + SHA256SUMS.txt
  --out-dir <dir>  Output directory for versioned artifacts (default: dist/release)
  --tag            Create git commit + annotated tag vX.Y.Z after build & verification
  --dry-run        Preview version bump without modifying files
  -h, --help       Show this help`);
}

function main() {
  const opts = parseCliArgs(process.argv.slice(2));
  if (opts.help || (!opts.packageOnly && !opts.target)) {
    printHelp();
    process.exit(opts.help ? 0 : 1);
  }

  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  if (opts.packageOnly) {
    const art = prepareReleaseArtifacts(ROOT, pkg.version, opts.outDir);
    console.log(`Prepared release artifacts for v${pkg.version} in ${path.relative(ROOT, art.outDir)}:`);
    console.log(`  - ${path.basename(art.chrPath)}`);
    console.log(`  - ${path.basename(art.ffPath)}`);
    console.log(`  - ${path.basename(art.sumsPath)}`);
    return;
  }

  const nextVersion = computeNextVersion(pkg.version, opts.target);
  const updates = syncVersionFiles(ROOT, nextVersion, { dryRun: opts.dryRun });
  for (const u of updates) {
    console.log(`${opts.dryRun ? '[dry-run] ' : ''}${u.file}: ${u.from} -> ${u.to}`);
  }
  if (opts.dryRun) return;

  execFileSync(process.execPath, [path.join(ROOT, 'scripts', 'lint.mjs')], { cwd: ROOT, stdio: 'inherit' });
  execFileSync(process.execPath, [path.join(ROOT, 'scripts', 'build.mjs')], { cwd: ROOT, stdio: 'inherit' });
  execFileSync(process.execPath, ['--test', ...fs.readdirSync(path.join(ROOT, 'tests', 'unit'))
    .filter((f) => f.endsWith('.test.mjs'))
    .map((f) => path.join(ROOT, 'tests', 'unit', f))], { cwd: ROOT, stdio: 'inherit' });

  const art = prepareReleaseArtifacts(ROOT, nextVersion, opts.outDir);
  console.log(`\nRelease v${nextVersion} ready in ${path.relative(ROOT, art.outDir)}`);

  if (opts.tag) {
    execFileSync('git', ['add', ...VERSION_FILES], { cwd: ROOT, stdio: 'inherit' });
    execFileSync('git', ['commit', '-m', `chore(release): v${nextVersion}`], { cwd: ROOT, stdio: 'inherit' });
    execFileSync('git', ['tag', '-a', `v${nextVersion}`, '-m', `DarkLite v${nextVersion}`], { cwd: ROOT, stdio: 'inherit' });
    console.log(`Created commit and tag v${nextVersion}. Push with: git push origin HEAD --follow-tags`);
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  try {
    main();
  } catch (err) {
    console.error(`Release error: ${err.message}`);
    process.exit(1);
  }
}
