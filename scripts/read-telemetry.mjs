#!/usr/bin/env node
/**
 * Zero-dependency CLI telemetry reader for DarkLite across Firefox, Brave, and Helium.
 * Strictly read-only: reads browser extension storage.local directly from disk.
 *
 * Usage:
 *   node scripts/read-telemetry.mjs [--browser=all|firefox|brave|helium] [--json] [--raw]
 */
import { TELEMETRY_STORE_KEY, hydrateTelemetry, buildTelemetryReport } from '../src/core/telemetry.js';
import { readDarkLiteStorageAcrossBrowsers } from './lib/browser-storage.mjs';

function parseSince(val) {
  if (!val) return 0;
  const rel = /^(\d+(?:\.\d+)?)([mhdw])$/i.exec(val.trim());
  if (rel) {
    const num = Number(rel[1]);
    const unit = rel[2].toLowerCase();
    const mult = unit === 'm' ? 60_000 : unit === 'h' ? 3_600_000 : unit === 'd' ? 86_400_000 : 604_800_000;
    return Date.now() - Math.round(num * mult);
  }
  const parsed = Date.parse(val);
  return Number.isFinite(parsed) ? parsed : 0;
}

function parseArgs(argv) {
  const opts = { browser: 'all', json: false, raw: false, top: 10, version: '', since: 0 };
  for (const arg of argv) {
    if (arg === '--json') opts.json = true;
    else if (arg === '--raw') opts.raw = true;
    else if (arg.startsWith('--browser=')) opts.browser = arg.split('=')[1].toLowerCase();
    else if (arg.startsWith('--top=')) opts.top = Math.max(1, parseInt(arg.split('=')[1], 10) || 10);
    else if (arg.startsWith('--version=')) opts.version = arg.split('=')[1].trim();
    else if (arg.startsWith('--since=')) opts.since = parseSince(arg.split('=')[1]);
  }
  return opts;
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  const items = readDarkLiteStorageAcrossBrowsers(TELEMETRY_STORE_KEY, opts.browser);

  const reportOpts = { topN: opts.top, version: opts.version, since: opts.since };
  const reports = items.map((it) => ({
    browser: it.browser,
    profile: it.profile,
    extId: it.extId,
    report: buildTelemetryReport(hydrateTelemetry(it.raw), reportOpts),
    ...(opts.raw ? { raw: it.raw } : {}),
  }));

  if (opts.json) {
    console.log(JSON.stringify(reports, null, 2));
    return;
  }

  if (reports.length === 0) {
    console.log(`No DarkLite telemetry (${TELEMETRY_STORE_KEY}) found for browser=${opts.browser}.`);
    return;
  }

  for (const entry of reports) {
    const s = entry.report.summary || {};
    const errs = entry.report.recentErrors || [];
    const sites = (entry.report.slowestSites || []).slice(0, opts.top);
    const verSuffix = entry.report.lastVersion ? ` v${entry.report.lastVersion}` : '';
    const filterTag = s.filtered ? ' [filtered]' : '';
    console.log(`\n=== DarkLite Telemetry [${entry.browser} / ${entry.profile}] (${entry.extId}${verSuffix})${filterTag} ===`);
    const filterStr = s.filter > 0 ? ` | Filter: ${s.filter}` : '';
    const postUpdStr = s.postLoadUpdates > 0 ? ` | PostLoadUpd: ${s.postLoadUpdates}` : '';
    console.log(
      `  Visits: ${s.visits ?? 0} (${s.uniqueSites ?? 0} sites) | Active: ${s.active ?? 0} | NativeDark: ${s.nativeDark ?? 0} | Disabled: ${s.disabled ?? 0}${filterStr}`
    );
    const activeInitStr = s.activeAvgInitMs > 0
      ? `Active init: avg=${s.activeAvgInitMs}ms p50=${s.p50InitMs}ms p95=${s.p95InitMs}ms max=${s.activeMaxInitMs}ms`
      : `Init: avg=${s.avgInitMs ?? 0}ms max=${s.maxInitMs ?? 0}ms`;
    const remoteStr = s.avgRemoteMs > 0 ? ` | AvgRemote: ${s.avgRemoteMs}ms` : '';
    console.log(`  ${activeInitStr} | MaxUpdate: ${s.maxUpdateMs ?? 0}ms${postUpdStr}${remoteStr}`);
    console.log(
      `  Cache hit: ${s.cacheHitPct ?? 0}%${s.sheetsCacheable > 0 ? ` (${s.sheetsCached ?? 0}/${s.sheetsCacheable})` : ''} | Anomalies: ${s.anomalies ?? 0} | Errors: ${s.errors ?? 0} | RemoteFailed: ${s.remoteFailed ?? 0} | CurtainTimeouts: ${s.curtainTimeouts ?? 0} | UserDisabled: ${s.userDisabled ?? 0} | UserFilter: ${s.userFilter ?? 0}`
    );
    if ((s.rulesScanned || 0) > 0 || (s.shadowRoots || 0) > 0 || (s.iconsInverted || 0) > 0 || (s.sheetsCrossOrigin || 0) > 0) {
      console.log(
        `  Engine: rules=${s.rulesRewritten ?? 0}/${s.rulesScanned ?? 0} (skip=${s.rulesSkipped ?? 0}) | vars=${s.varsMapped ?? 0} | xorigin=${s.sheetsCrossOrigin ?? 0} | shadow=${s.shadowRoots ?? 0} (reused=${s.shadowSheetsReused ?? 0}) | icons=${s.iconsInverted ?? 0}`
      );
    }
    if (errs.length > 0) {
      console.log(`  Recent errors (${errs.length}):`);
      for (const e of errs.slice(0, 10)) {
        const when = e.ts ? new Date(e.ts).toISOString() : '';
        const vTag = e.v ? ` v${e.v}` : '';
        console.log(`    - [${when}${vTag}] ${e.host || '?'} (${e.phase || 'engine'}): ${e.msg}`);
      }
    } else {
      console.log('  Recent errors: 0');
    }
    if (sites.length > 0) {
      console.log(`  Top ${sites.length} impact/problem sites:`);
      for (const site of sites) {
        const initAvg = site.activeAvgInitMs > 0 ? site.activeAvgInitMs : site.avgInitMs;
        const kb = (site.avgDeltaBytes / 1024).toFixed(0);
        const tags = (site.lastAnomalies && site.lastAnomalies.length) ? ` [${site.lastAnomalies.join(',')}]` : '';
        const vTag = site.lastVersion ? ` v${site.lastVersion}` : '';
        const upStr = site.maxUpdateMs > 0 ? ` upd=${site.maxUpdateMs}ms` : '';
        console.log(
          `    - ${site.host}${vTag}: ${site.visits}x (${site.anomalies} anom) init=${initAvg}/${site.maxInitMs}ms sheets=${site.avgSheetsMs}ms inl=${site.avgInlineMs}ms delta=${kb}KB${upStr}${tags}`
        );
      }
    }
  }
}

main();
