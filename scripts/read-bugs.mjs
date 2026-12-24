#!/usr/bin/env node
/**
 * Zero-dependency CLI Bug Inbox reader for DarkLite across Firefox, Brave, and Helium.
 * Reads `dlBugInbox` directly from browser extension storage.local, clusters captures
 * by root-cause family, and writes `tests/e2e/audit-report/BUG_INBOX.md` + `bug-inbox.json`.
 * The extension prunes captures from older versions on `runtime.onInstalled` update;
 * this CLI reads whatever reports remain in the live browser profile.
 *
 * Usage:
 *   node scripts/read-bugs.mjs [--browser=all|firefox|brave|helium] [--json] [--no-write]
 */
import fs from 'node:fs';
import path from 'node:path';
import {
  BUG_INBOX_KEY,
  hydrateBugInbox,
  clusterBugInbox,
  formatBugInboxMarkdown,
} from '../src/core/bug-capture-model.js';
import { readDarkLiteStorageAcrossBrowsers } from './lib/browser-storage.mjs';

const REPORT_DIR = path.resolve(process.cwd(), 'tests/e2e/audit-report');

function parseArgs(argv) {
  const opts = { browser: 'all', json: false, write: true };
  for (const arg of argv) {
    if (arg === '--json') opts.json = true;
    else if (arg === '--no-write') opts.write = false;
    else if (arg.startsWith('--browser=')) opts.browser = arg.split('=')[1].toLowerCase();
  }
  return opts;
}

export function loadMergedBugInbox(browser = 'all') {
  const sources = readDarkLiteStorageAcrossBrowsers(BUG_INBOX_KEY, browser);
  const byId = new Map();
  let updatedAt = 0;
  for (const src of sources) {
    const hydrated = hydrateBugInbox(src.raw);
    if (hydrated.updatedAt > updatedAt) updatedAt = hydrated.updatedAt;
    for (const item of hydrated.items) {
      const prev = byId.get(item.id);
      if (!prev || item.ts >= prev.ts) {
        byId.set(item.id, { ...item, _browser: src.browser, _profile: src.profile });
      }
    }
  }
  const items = [...byId.values()].sort((a, b) => b.ts - a.ts);
  return {
    sources: sources.map((s) => ({ browser: s.browser, profile: s.profile, extId: s.extId })),
    inbox: { version: 1, updatedAt, items },
  };
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  const { sources, inbox } = loadMergedBugInbox(opts.browser);
  const clustered = clusterBugInbox(inbox);
  const markdown = formatBugInboxMarkdown(inbox);

  if (opts.write) {
    fs.mkdirSync(REPORT_DIR, { recursive: true });
    fs.writeFileSync(path.join(REPORT_DIR, 'BUG_INBOX.md'), markdown);
    fs.writeFileSync(path.join(REPORT_DIR, 'bug-inbox.json'), JSON.stringify({ sources, inbox, clustered }, null, 2));
  }

  if (opts.json) {
    console.log(JSON.stringify({ sources, clustered, items: inbox.items }, null, 2));
    return;
  }

  console.log(`\n=== DarkLite Bug Capture Inbox (browser=${opts.browser}) ===`);
  console.log(`  Captures: ${clustered.total} across ${clustered.uniqueHosts} host(s)`);
  if (clustered.groups.length > 0) {
    console.log('  Root-cause families:');
    for (const g of clustered.groups) {
      console.log(`    - ${g.key}: ${g.count}x (${g.hosts.join(', ')})`);
    }
  } else {
    console.log('  Inbox empty — press Alt+Shift+B in the browser to capture visual bugs in 1 click.');
  }
  if (opts.write) {
    console.log(`  Report written: ${path.relative(process.cwd(), path.join(REPORT_DIR, 'BUG_INBOX.md'))}\n`);
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main();
}
