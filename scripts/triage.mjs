#!/usr/bin/env node
/**
 * One-command unified triage generator for DarkLite.
 * Merges:
 *   1. Live browser 1-click bug captures (`dlBugInbox` via read-bugs.mjs; pruned on extension update)
 *   2. Latest automated multi-site crawler results (`tests/e2e/audit-report/raw-results.json`)
 * into a single prioritized `tests/e2e/audit-report/TRIAGE.md` grouped by root-cause family.
 *
 * Usage:
 *   node scripts/triage.mjs [--browser=all|firefox|brave|helium]
 */
import fs from 'node:fs';
import path from 'node:path';
import { clusterBugInbox, formatBugInboxMarkdown } from '../src/core/bug-capture-model.js';
import { loadMergedBugInbox } from './read-bugs.mjs';

const REPORT_DIR = path.resolve(process.cwd(), 'tests/e2e/audit-report');
const RAW_AUDIT_PATH = path.join(REPORT_DIR, 'raw-results.json');
const TRIAGE_PATH = path.join(REPORT_DIR, 'TRIAGE.md');

function loadAuditIssues() {
  if (!fs.existsSync(RAW_AUDIT_PATH)) return null;
  try {
    const raw = JSON.parse(fs.readFileSync(RAW_AUDIT_PATH, 'utf8'));
    const sites = Array.isArray(raw.sites) ? raw.sites : [];
    const byPattern = new Map();
    let totalHigh = 0;
    let totalMed = 0;
    let totalFlickers = 0;

    for (const s of sites) {
      if (s.status !== 'ok' || !s.audit) continue;
      const issues = Array.isArray(s.audit.issues) ? s.audit.issues : [];
      for (const it of issues) {
        if (it.severity === 'high') totalHigh++;
        else totalMed++;
        if (it.type === 'flicker') totalFlickers++;
        const key = it.pattern || it.type || 'unknown';
        let grp = byPattern.get(key);
        if (!grp) {
          grp = { pattern: key, severity: it.severity, count: 0, sites: new Set(), samples: [] };
          byPattern.set(key, grp);
        }
        grp.count++;
        if (it.severity === 'high') grp.severity = 'high';
        grp.sites.add(s.id || s.name);
        if (grp.samples.length < 4) {
          grp.samples.push({ site: s.id || s.name, selector: it.selector, details: it.details });
        }
      }
    }

    const families = [...byPattern.values()]
      .map((g) => ({ ...g, sites: [...g.sites] }))
      .sort((a, b) => (a.severity !== b.severity ? (a.severity === 'high' ? -1 : 1) : b.count - a.count));

    return {
      generatedAt: raw.timestamp || raw.generatedAt || '',
      siteCount: sites.filter((s) => s.status === 'ok').length,
      totalHigh,
      totalMed,
      totalFlickers,
      families,
    };
  } catch {
    return null;
  }
}

function main() {
  const browserArg = process.argv.find((a) => a.startsWith('--browser='));
  const browser = browserArg ? browserArg.split('=')[1].toLowerCase() : 'all';

  const { inbox } = loadMergedBugInbox(browser);
  const clustered = clusterBugInbox(inbox);
  const audit = loadAuditIssues();

  const lines = [
    '# DarkLite Unified Batch-Fix Triage',
    '',
    `- **Generated**: ${new Date().toISOString()}`,
    `- **Live Browser Captures**: ${clustered.total} (${clustered.groups.length} root-cause families across ${clustered.uniqueHosts} host(s))`,
    audit
      ? `- **Automated Crawler Audit**: ${audit.siteCount} sites — **${audit.totalHigh} high**, ${audit.totalMed} medium, ${audit.totalFlickers} flickers (${audit.generatedAt || 'latest'})`
      : '- **Automated Crawler Audit**: _not run yet_ (`bg-build node tests/e2e/audit-crawler.mjs --modern --interactive`)',
    '',
  ];

  if (audit && audit.families.length > 0) {
    lines.push('## Automated Crawler Root-Cause Families', '', '| Pattern | Sev | Hits | Sites |', '| --- | --- | ---: | --- |');
    for (const f of audit.families) {
      lines.push(`| \`${f.pattern}\` | ${f.severity} | ${f.count} | ${f.sites.join(', ')} |`);
    }
    lines.push('');
    for (const f of audit.families.slice(0, 12)) {
      lines.push(`### \`${f.pattern}\` (${f.count} hits, ${f.severity})`);
      for (const sm of f.samples) {
        const det = sm.details ? JSON.stringify(sm.details).slice(0, 160) : '';
        lines.push(`- **${sm.site}**: \`${sm.selector}\` ${det}`);
      }
      lines.push('');
    }
  }

  lines.push('---', '', formatBugInboxMarkdown(inbox));

  fs.mkdirSync(REPORT_DIR, { recursive: true });
  fs.writeFileSync(TRIAGE_PATH, lines.join('\n'));

  console.log(`\nDarkLite Triage written to ${path.relative(process.cwd(), TRIAGE_PATH)}`);
  console.log(`  Browser captures : ${clustered.total} (${clustered.groups.length} families)`);
  if (audit) {
    console.log(`  Crawler findings : ${audit.totalHigh} high, ${audit.totalMed} medium, ${audit.totalFlickers} flickers across ${audit.siteCount} sites`);
  }
  console.log('');
}

main();
