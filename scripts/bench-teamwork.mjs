#!/usr/bin/env node
/**
 * Deterministic Teamwork optimization benchmark harness for DarkLite.
 *
 * Rebuilds dist/, runs the real-browser headless Brave benchmark (which already
 * takes medians across 7 runs per fixture), enforces anti-gaming correctness
 * invariants, and prints a single primary scalar score (SCORE_MS, lower=better)
 * alongside component latency, heap, and bundle-size metrics.
 *
 * Usage:
 *   bench-run node scripts/bench-teamwork.mjs [--runs=1] [--json] [--skip-build]
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const RESULTS_PATH = path.join(ROOT, 'tests', 'e2e', 'benchmark-results.json');

const ACTIVE_SLUGS = ['news-portal', 'tailwind-shadcn', 'spa-shadow-dom', 'stress-10k'];

function parseArgs(argv) {
  let runs = 1;
  let json = false;
  let skipBuild = false;
  for (const arg of argv) {
    if (arg === '--json') json = true;
    else if (arg === '--skip-build') skipBuild = true;
    else if (arg.startsWith('--runs=')) {
      const n = Number(arg.slice('--runs='.length));
      if (!Number.isInteger(n) || n < 1 || n > 9) {
        throw new Error(`Invalid --runs value: ${arg} (expected integer 1..9)`);
      }
      runs = n;
    }
  }
  return { runs, json, skipBuild };
}

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function geoMean(values) {
  let sumLog = 0;
  for (const v of values) {
    sumLog += Math.log(Math.max(0.05, v));
  }
  return Math.exp(sumLog / values.length);
}

function getBundleBytes() {
  const files = ['content.js', 'early-curtain.js', 'page-hook.js'];
  let total = 0;
  for (const name of files) {
    const p = path.join(ROOT, 'dist', 'chromium', name);
    if (!fs.existsSync(p)) {
      throw new Error(`Missing built artifact: ${p}`);
    }
    total += fs.statSync(p).size;
  }
  return total;
}

function validateAndExtract(report) {
  if (!report || !Array.isArray(report.summary)) {
    throw new Error('Malformed benchmark-results.json: missing summary array');
  }
  const bySlug = new Map(report.summary.map((r) => [r.slug, r]));

  const activeMeds = [];
  const activeInits = [];
  const activeHeaps = [];

  for (const slug of ACTIVE_SLUGS) {
    const row = bySlug.get(slug);
    if (!row) throw new Error(`Missing fixture result: ${slug}`);
    if (row.status !== 'active') {
      throw new Error(`Anti-gaming violation: fixture "${slug}" status="${row.status}" (expected "active")`);
    }
    const m = row.metrics || {};
    if (Array.isArray(m.errors) && m.errors.length > 0) {
      throw new Error(`Fixture "${slug}" reported errors: ${m.errors.join('; ')}`);
    }
    if (m.curtainTimedOut) {
      throw new Error(`Fixture "${slug}" curtainTimedOut=true`);
    }
    if (!Number.isFinite(row.dlMed) || row.dlMed <= 0 || !Number.isFinite(row.dlInitMed) || row.dlInitMed <= 0) {
      throw new Error(`Fixture "${slug}" produced invalid timing (dlMed=${row.dlMed}, dlInitMed=${row.dlInitMed})`);
    }
    const minRules = slug === 'spa-shadow-dom' ? 1 : 2;
    if ((m.rulesRewritten || 0) < minRules) {
      throw new Error(`Anti-gaming violation: fixture "${slug}" rulesRewritten=${m.rulesRewritten}`);
    }
    if (slug === 'news-portal' && (m.inlineTouched || 0) < 1) {
      throw new Error(`Anti-gaming violation: news-portal inlineTouched=${m.inlineTouched}`);
    }
    if (slug === 'spa-shadow-dom' && (m.shadowRoots || 0) < 200) {
      throw new Error(`Anti-gaming violation: spa-shadow-dom shadowRoots=${m.shadowRoots}`);
    }
    if (slug === 'stress-10k' && ((m.rulesRewritten || 0) < 2000 || (m.inlineTouched || 0) < 300)) {
      throw new Error(
        `Anti-gaming violation: stress-10k rulesRewritten=${m.rulesRewritten}, inlineTouched=${m.inlineTouched}`
      );
    }
    activeMeds.push(row.dlMed);
    activeInits.push(row.dlInitMed);
    if (Number.isFinite(row.dlHeapKb) && row.dlHeapKb > 0) activeHeaps.push(row.dlHeapKb);
  }

  const alreadyDark = bySlug.get('already-dark');
  if (!alreadyDark || alreadyDark.status !== 'paused-native-dark') {
    throw new Error(`Anti-gaming violation: already-dark status="${alreadyDark?.status}"`);
  }
  if (Array.isArray(alreadyDark.metrics?.errors) && alreadyDark.metrics.errors.length > 0) {
    throw new Error(`already-dark reported errors: ${alreadyDark.metrics.errors.join('; ')}`);
  }

  const incRuleMs = Number(report.incMs?.engineUpdateMs);
  const rethemeMs = Number(report.rethemeMs);
  const domStormMs = Number(report.domStormMs);
  if (!Number.isFinite(incRuleMs) || !Number.isFinite(rethemeMs) || !Number.isFinite(domStormMs)) {
    throw new Error(`Invalid dynamic metrics: inc=${incRuleMs}, retheme=${rethemeMs}, domStorm=${domStormMs}`);
  }

  const geomeanActiveMedMs = geoMean(activeMeds);
  const geomeanActiveInitMs = geoMean(activeInits);
  const geomeanHeapKb = geoMean(activeHeaps);
  const alreadyDarkMs = Math.max(0.05, Number(alreadyDark.dlMed) || 0.05);

  const scoreMs = Math.exp(
    0.35 * Math.log(Math.max(0.05, geomeanActiveMedMs)) +
    0.25 * Math.log(Math.max(0.05, geomeanActiveInitMs)) +
    0.15 * Math.log(Math.max(0.05, rethemeMs)) +
    0.10 * Math.log(Math.max(0.05, incRuleMs)) +
    0.10 * Math.log(Math.max(0.05, domStormMs)) +
    0.05 * Math.log(alreadyDarkMs)
  );

  return {
    scoreMs,
    geomeanActiveMedMs,
    geomeanActiveInitMs,
    alreadyDarkMs,
    incRuleMs,
    rethemeMs,
    domStormMs,
    geomeanHeapKb,
    fixtures: Object.fromEntries(
      ACTIVE_SLUGS.map((slug) => [slug, { dlMed: bySlug.get(slug).dlMed, dlInitMed: bySlug.get(slug).dlInitMed }])
    ),
  };
}

function main() {
  const { runs, json, skipBuild } = parseArgs(process.argv.slice(2));

  if (!skipBuild) {
    execFileSync(process.execPath, [path.join(ROOT, 'scripts', 'build.mjs')], {
      cwd: ROOT,
      stdio: json ? 'pipe' : 'inherit',
    });
  }

  const samples = [];
  for (let i = 0; i < runs; i++) {
    execFileSync(process.execPath, [path.join(ROOT, 'tests', 'e2e', 'benchmark.mjs')], {
      cwd: ROOT,
      stdio: json ? 'pipe' : 'inherit',
    });
    const report = JSON.parse(fs.readFileSync(RESULTS_PATH, 'utf8'));
    samples.push(validateAndExtract(report));
  }

  const bundleBytes = getBundleBytes();
  const agg = {
    scoreMs: median(samples.map((s) => s.scoreMs)),
    geomeanActiveMedMs: median(samples.map((s) => s.geomeanActiveMedMs)),
    geomeanActiveInitMs: median(samples.map((s) => s.geomeanActiveInitMs)),
    rethemeMs: median(samples.map((s) => s.rethemeMs)),
    incRuleMs: median(samples.map((s) => s.incRuleMs)),
    domStormMs: median(samples.map((s) => s.domStormMs)),
    alreadyDarkMs: median(samples.map((s) => s.alreadyDarkMs)),
    geomeanHeapKb: median(samples.map((s) => s.geomeanHeapKb)),
    bundleBytes,
    runs,
    fixtures: Object.fromEntries(
      ACTIVE_SLUGS.map((slug) => [
        slug,
        {
          dlMed: median(samples.map((s) => s.fixtures[slug].dlMed)),
          dlInitMed: median(samples.map((s) => s.fixtures[slug].dlInitMed)),
        },
      ])
    ),
  };

  if (json) {
    console.log(JSON.stringify(agg, null, 2));
    return;
  }

  console.log('=== DARKLITE TEAMWORK BENCHMARK SUMMARY ===');
  console.log(`SCORE_MS=${agg.scoreMs.toFixed(4)}`);
  console.log(`GEOMEAN_ACTIVE_MED_MS=${agg.geomeanActiveMedMs.toFixed(4)}`);
  console.log(`GEOMEAN_ACTIVE_INIT_MS=${agg.geomeanActiveInitMs.toFixed(4)}`);
  console.log(`RETHEME_MS=${agg.rethemeMs.toFixed(4)}`);
  console.log(`INC_RULE_MS=${agg.incRuleMs.toFixed(4)}`);
  console.log(`DOM_STORM_MS=${agg.domStormMs.toFixed(4)}`);
  console.log(`ALREADY_DARK_MS=${agg.alreadyDarkMs.toFixed(4)}`);
  console.log(`GEOMEAN_HEAP_KB=${agg.geomeanHeapKb.toFixed(2)}`);
  console.log(`BUNDLE_BYTES=${agg.bundleBytes}`);
}

try {
  main();
} catch (err) {
  console.error(`DARKLITE TEAMWORK BENCHMARK FAILED: ${err.message}`);
  process.exit(1);
}
