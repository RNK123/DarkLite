#!/usr/bin/env node
/**
 * Automated multi-site real-world visual & contrast crawler for DarkLite.
 * Launches Brave via zero-dependency CDP in two modes:
 *   1) Baseline (no extension) -> captures clean Before screenshots
 *   2) With real built dist/chromium/ DarkLite MV3 extension -> captures After screenshots + runs visual-audit.js
 * Then invokes tests/e2e/audit-pixels.py for pixel-level checks, annotated Before/After PNG grids, and REPORT.md.
 *
 * Usage:
 *   node tests/e2e/audit-crawler.mjs                         # Audit all curated sites
 *   node tests/e2e/audit-crawler.mjs --modern                # Audit modern SPA/UI sites + interactive flicker probe
 *   node tests/e2e/audit-crawler.mjs --interactive           # Enable mid-page scroll + dropdown/tab flicker probe
 *   node tests/e2e/audit-crawler.mjs --sites=wikipedia,mdn   # Audit subset
 *   node tests/e2e/audit-crawler.mjs --save-baseline         # Save current run as regression baseline
 *   node tests/e2e/audit-crawler.mjs --compare-baseline      # Compare against saved baseline
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { AUDIT_SITES } from './audit-sites.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '../..');
const EXT_DIR = path.join(ROOT, 'dist', 'chromium');
const REPORT_DIR = path.join(__dirname, 'audit-report');
const SHOT_DIR = path.join(REPORT_DIR, 'shots');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------------------
// Minimal zero-dependency ES module bundler for injecting visual-audit.js into pages
// ---------------------------------------------------------------------------
function buildVisualAuditBundle() {
  const visited = new Set();
  const chunks = [];
  function load(absPath) {
    if (visited.has(absPath)) return;
    visited.add(absPath);
    let src = fs.readFileSync(absPath, 'utf8');
    const dir = path.dirname(absPath);
    src = src.replace(/^\s*import\s+[\s\S]*?from\s+['"]([^'"]+)['"]\s*;?\s*$/gm, (_, rel) => {
      load(path.resolve(dir, rel));
      return '';
    });
    src = src.replace(/^\s*export\s*\{[^}]*\}\s*;?\s*$/gm, '');
    src = src.replace(/^\s*export\s+(?=(?:async\s+)?(?:function|class|const|let|var)\b)/gm, '');
    chunks.push(`// --- ${path.basename(absPath)} ---\n${src}`);
  }
  load(path.join(ROOT, 'src', 'core', 'visual-audit.js'));
  return `(() => {\n${chunks.join('\n')}\nreturn runVisualAudit(document, { maxViewports: 2.5 });\n})()`;
}

// ---------------------------------------------------------------------------
// Minimal CDP client (matches tests/e2e/cdp-test.mjs)
// ---------------------------------------------------------------------------
class CdpClient {
  constructor(wsUrl) {
    this.ws = new WebSocket(wsUrl);
    this.id = 0;
    this.pending = new Map();
    this.events = new Map();
    this.ready = new Promise((resolve, reject) => {
      this.ws.addEventListener('open', resolve, { once: true });
      this.ws.addEventListener('error', reject, { once: true });
    });
    this.ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(`${msg.error.code}: ${msg.error.message}`));
        else resolve(msg.result);
      } else if (msg.method) {
        const handlers = this.events.get(msg.method);
        if (handlers) for (const fn of handlers) fn(msg.params, msg.sessionId);
      }
    });
  }
  send(method, params = {}, sessionId = undefined, timeoutMs = 20000) {
    const id = ++this.id;
    const payload = sessionId ? { id, method, params, sessionId } : { id, method, params };
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP timeout (${timeoutMs}ms): ${method}`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (r) => { clearTimeout(timer); resolve(r); },
        reject: (e) => { clearTimeout(timer); reject(e); },
      });
      this.ws.send(JSON.stringify(payload));
    });
  }
  on(method, fn) {
    if (!this.events.has(method)) this.events.set(method, new Set());
    this.events.get(method).add(fn);
  }
  close() {
    try { this.ws.close(); } catch {}
  }
}

async function launchBrave(extraArgs = []) {
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'darklite-audit-'));
  const args = [
    '--headless=new',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-networking',
    '--disable-component-update',
    '--disable-crash-reporter',
    '--noerrdialogs',
    '--disable-sync',
    '--disable-gpu',
    '--disable-dev-shm-usage',
    '--metrics-recording-only',
    '--window-size=1280,820',
    '--remote-debugging-port=0',
    `--user-data-dir=${userDataDir}`,
    ...extraArgs,
    'about:blank',
  ];
  const braveBin = process.env.BRAVE_BIN || (fs.existsSync('/usr/bin/brave') ? '/usr/bin/brave' : 'brave');
  const usePrlimit = process.platform === 'linux' && fs.existsSync('/usr/bin/prlimit');
  const proc = spawn(usePrlimit ? '/usr/bin/prlimit' : braveBin, usePrlimit ? ['--core=0', '--', braveBin, ...args] : args, {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, XDG_CONFIG_HOME: userDataDir, XDG_CACHE_HOME: userDataDir },
  });
  let stderr = '';
  const wsUrl = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Brave failed to start:\n${stderr}`)), 25000);
    proc.stderr.on('data', (chunk) => {
      stderr += chunk.toString();
      const m = stderr.match(/DevTools listening on (ws:\/\/[^\s]+)/);
      if (m) {
        clearTimeout(timer);
        resolve(m[1]);
      }
    });
    proc.on('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`Brave exited early (${code}):\n${stderr}`));
    });
  });

  const cdp = new CdpClient(wsUrl);
  await cdp.ready;

  return {
    cdp,
    close: async () => {
      cdp.close();
      proc.kill('SIGTERM');
      await sleep(250);
      try { proc.kill('SIGKILL'); } catch {}
      fs.rmSync(userDataDir, { recursive: true, force: true });
    },
  };
}

const ANTI_BOT_RE = /\b(just a moment|verify you are human|attention required|access denied|checking your browser|enable javascript and cookies|captcha|cloudflare)\b/i;

const INTERACTIVE_FLICKER_PROBE = `(async () => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const UNSAFE_RE = /\\b(sign|log\\s*in|log\\s*out|buy|pay|checkout|delete|remove|submit|accept|reject|cookie|subscribe)\\b/i;
  const parseRgbLum = (str) => {
    const m = /rgba?\\(\\s*(\\d+)[,\\s]+(\\d+)[,\\s]+(\\d+)(?:\\s*[,/]\\s*([\\d.]+))?/.exec(str || '');
    if (!m) return null;
    if (m[4] !== undefined && parseFloat(m[4]) < 0.15) return null;
    return (0.2126 * Number(m[1]) + 0.7152 * Number(m[2]) + 0.0722 * Number(m[3])) / 255;
  };
  const selOf = (el) => {
    if (!el) return '';
    let s = el.tagName.toLowerCase();
    if (el.id) return s + '#' + el.id.slice(0, 28);
    const cls = typeof el.className === 'string' ? el.className.trim().split(/\\s+/).filter(Boolean).slice(0, 2) : [];
    return cls.length ? s + '.' + cls.join('.') : s;
  };

  const candidates = [...document.querySelectorAll('[role="tab"],[aria-haspopup="menu"],[aria-expanded],[data-state="closed"]')].filter((el) => {
    if (el.tagName === 'A' || el.type === 'submit' || el.disabled) return false;
    if (UNSAFE_RE.test((el.innerText || el.getAttribute('aria-label') || '').slice(0, 80))) return false;
    const r = el.getBoundingClientRect();
    return r.width >= 16 && r.height >= 16 && r.top >= 0 && r.bottom <= window.innerHeight;
  }).slice(0, 3);

  const watched = [...document.querySelectorAll('button,[role="button"],[data-dl-inv-ctrl]')].filter((el) => {
    const r = el.getBoundingClientRect();
    return r.width >= 20 && r.height >= 16 && r.top >= 0 && r.bottom <= window.innerHeight;
  }).slice(0, 16);

  const findings = [];
  for (const trigger of candidates) {
    const before = new Map();
    for (const w of watched) {
      if (w === trigger || trigger.contains(w)) continue;
      const cs = getComputedStyle(w);
      before.set(w, {
        bg: cs.backgroundColor,
        lum: parseRgbLum(cs.backgroundColor),
        inv: w.getAttribute('data-dl-inv-ctrl') || '',
        maxSwing: 0,
        invChanged: false,
      });
    }
    try { trigger.click(); } catch { continue; }
    for (let step = 0; step < 5; step++) {
      await sleep(45);
      for (const [w, st] of before.entries()) {
        if (!w.isConnected) continue;
        const cs = getComputedStyle(w);
        const lum = parseRgbLum(cs.backgroundColor);
        if (st.lum !== null && lum !== null) st.maxSwing = Math.max(st.maxSwing, Math.abs(lum - st.lum));
        if ((w.getAttribute('data-dl-inv-ctrl') || '') !== st.inv) st.invChanged = true;
      }
    }
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    for (let step = 0; step < 6; step++) {
      await sleep(45);
      for (const [w, st] of before.entries()) {
        if (!w.isConnected) continue;
        const cs = getComputedStyle(w);
        const lum = parseRgbLum(cs.backgroundColor);
        if (st.lum !== null && lum !== null) st.maxSwing = Math.max(st.maxSwing, Math.abs(lum - st.lum));
        if ((w.getAttribute('data-dl-inv-ctrl') || '') !== st.inv) st.invChanged = true;
      }
    }
    for (const [w, st] of before.entries()) {
      if (!w.isConnected) continue;
      const cs = getComputedStyle(w);
      const endLum = parseRgbLum(cs.backgroundColor);
      const endInv = w.getAttribute('data-dl-inv-ctrl') || '';
      const stuckInv = endInv !== st.inv && st.maxSwing >= 0.20;
      const transientFlicker = st.maxSwing >= 0.28 && st.lum !== null && endLum !== null && Math.abs(endLum - st.lum) < 0.12;
      if (stuckInv || transientFlicker) {
        const r = w.getBoundingClientRect();
        findings.push({
          type: 'flicker',
          severity: 'high',
          pattern: stuckInv ? 'interaction-stuck-inv-ctrl' : 'interaction-color-flicker',
          selector: selOf(w),
          rect: { x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height) },
          details: {
            trigger: selOf(trigger),
            startBg: st.bg,
            endBg: cs.backgroundColor,
            maxLumSwing: +st.maxSwing.toFixed(3),
            invBefore: st.inv,
            invAfter: endInv,
          },
        });
      }
    }
  }
  return findings;
})()`;

function mergeAuditIssues(baseAudit, extraIssues) {
  if (!baseAudit || !Array.isArray(extraIssues) || extraIssues.length === 0) return baseAudit;
  const seen = new Set((baseAudit.issues || []).map((it) => `${it.pattern}|${it.selector}`));
  const merged = (baseAudit.issues || []).slice();
  for (const it of extraIssues) {
    const key = `${it.pattern}|${it.selector}`;
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push(it);
  }
  const byPattern = {};
  const countsByType = {
    'low-contrast-text': 0,
    'bright-surface': 0,
    'invisible-icon': 0,
    'inverted-media': 0,
    'extra-frame': 0,
    flicker: 0,
  };
  let high = 0;
  let medium = 0;
  for (const it of merged) {
    if (it.severity === 'high') high++;
    else medium++;
    byPattern[it.pattern] = (byPattern[it.pattern] || 0) + 1;
    countsByType[it.type] = (countsByType[it.type] || 0) + 1;
  }
  const penalty = Math.min(100, high * 7 + medium * 2.5);
  return {
    ...baseAudit,
    score: Math.max(0, Math.round(100 - penalty)),
    counts: { total: merged.length, high, medium, ...countsByType },
    byPattern,
    issues: merged,
  };
}

async function captureSite(cdp, site, { withExt, auditScript, shotPath, interactive = false }) {
  const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
  try {
    await cdp.send('Page.enable', {}, sessionId);
    await cdp.send('Runtime.enable', {}, sessionId);
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: 1280,
      height: 820,
      deviceScaleFactor: 1,
      mobile: false,
    }, sessionId);
    // Force prefers-color-scheme: light so light sites don't switch to native dark from OS preference
    await cdp.send('Emulation.setEmulatedMedia', {
      features: [{ name: 'prefers-color-scheme', value: 'light' }],
    }, sessionId);

    const loadDone = new Promise((resolve) => {
      const timer = setTimeout(resolve, 14000);
      const onLoad = (_p, sid) => {
        if (sid === sessionId) {
          clearTimeout(timer);
          resolve();
        }
      };
      cdp.on('Page.loadEventFired', onLoad);
    });

    await cdp.send('Page.navigate', { url: site.url }, sessionId, 20000);
    await loadDone;
    // Let DarkLite async remote CSS fetch, inline scans, and SPA hydration settle
    await sleep(withExt ? 2400 : 1600);

    // Check for bot/CAPTCHA/error pages (never attempt to bypass — skip cleanly!)
    const pageCheck = await cdp.send('Runtime.evaluate', {
      expression: `(() => ({
        title: document.title || '',
        href: location.href,
        textLen: (document.body && document.body.innerText ? document.body.innerText.trim().length : 0),
        headText: (document.body && document.body.innerText ? document.body.innerText.slice(0, 400) : ''),
        dlActive: (() => {
          try {
            const ad = document.adoptedStyleSheets || [];
            for (let i = 0; i < ad.length; i++) {
              const r0 = ad[i].cssRules && ad[i].cssRules[0] ? ad[i].cssRules[0].cssText : '';
              if (r0.includes('color-scheme: dark') || r0.includes('--_dl-')) return true;
            }
          } catch {}
          return !!document.getElementById('__darklite_base__');
        })(),
        dlMode: '',
      }))()`,
      returnByValue: true,
    }, sessionId);
    const meta = (pageCheck.result && pageCheck.result.value) || {};
    if (ANTI_BOT_RE.test(meta.title) || ANTI_BOT_RE.test(meta.headText)) {
      return { status: 'skipped', reason: 'anti-bot/challenge page' };
    }
    if (!meta.textLen || meta.textLen < 40) {
      return { status: 'skipped', reason: 'empty/unloaded page' };
    }

    // Dismiss simple cookie consent banners ONLY if they're pure modal overlays? Better: leave as-is so DarkLite is tested on real modals too!
    const shot = await cdp.send('Page.captureScreenshot', { format: 'png' }, sessionId, 20000);
    fs.writeFileSync(shotPath, Buffer.from(shot.data, 'base64'));

    let audit = null;
    if (withExt && auditScript) {
      const res = await cdp.send('Runtime.evaluate', {
        expression: auditScript,
        returnByValue: true,
      }, sessionId, 20000);
      if (res.exceptionDetails) {
        return { status: 'error', reason: res.exceptionDetails.text || 'audit eval error' };
      }
      audit = res.result && res.result.value;

      if (interactive && audit) {
        // Mid-page scroll audit (catches below-the-fold cards, charts, footers, lazy images)
        try {
          await cdp.send('Runtime.evaluate', {
            expression: 'window.scrollTo(0, Math.round((document.documentElement.scrollHeight || 0) * 0.45))',
          }, sessionId, 10000);
          await sleep(280);
          const scrollRes = await cdp.send('Runtime.evaluate', {
            expression: auditScript,
            returnByValue: true,
          }, sessionId, 15000);
          const scrollAudit = scrollRes.result && scrollRes.result.value;
          if (scrollAudit && Array.isArray(scrollAudit.issues)) {
            audit = mergeAuditIssues(audit, scrollAudit.issues);
          }
          await cdp.send('Runtime.evaluate', { expression: 'window.scrollTo(0, 0)' }, sessionId, 5000);
          await sleep(160);
        } catch {}

        // Safe interactive dropdown/tab flicker probe
        try {
          const flkRes = await cdp.send('Runtime.evaluate', {
            expression: INTERACTIVE_FLICKER_PROBE,
            awaitPromise: true,
            returnByValue: true,
          }, sessionId, 15000);
          const flkIssues = flkRes.result && flkRes.result.value;
          if (Array.isArray(flkIssues) && flkIssues.length > 0) {
            audit = mergeAuditIssues(audit, flkIssues);
          }
        } catch {}
      }
    }

    return {
      status: 'ok',
      title: meta.title,
      finalUrl: meta.href,
      engineState: {
        status: meta.dlActive ? 'active' : 'inactive',
        mode: meta.dlMode || (meta.dlActive ? 'dynamic' : 'bypassed'),
      },
      audit,
    };
  } catch (err) {
    return { status: 'error', reason: err.message.slice(0, 120) };
  } finally {
    try { await cdp.send('Target.closeTarget', { targetId }); } catch {}
  }
}

async function runPool(items, concurrency, fn) {
  const results = new Array(items.length);
  let next = 0;
  async function worker() {
    while (true) {
      const idx = next++;
      if (idx >= items.length) return;
      results[idx] = await fn(items[idx], idx);
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, worker));
  return results;
}

async function main() {
  if (!fs.existsSync(path.join(EXT_DIR, 'manifest.json'))) {
    console.error('dist/chromium/ not built yet. Run: node scripts/build.mjs');
    process.exit(1);
  }

  const argv = process.argv.slice(2);
  const sitesArg = argv.find((a) => a.startsWith('--sites='));
  const modernOnly = argv.includes('--modern');
  const interactive = !argv.includes('--no-interactive') && (argv.includes('--interactive') || modernOnly);
  const saveBaseline = argv.includes('--save-baseline');
  const compareBaseline = argv.includes('--compare-baseline');

  let sites = AUDIT_SITES;
  if (modernOnly) {
    sites = AUDIT_SITES.filter((s) => s.tier === 'modern');
  }
  if (sitesArg) {
    const wanted = new Set(sitesArg.slice('--sites='.length).split(',').map((s) => s.trim()).filter(Boolean));
    sites = AUDIT_SITES.filter((s) => wanted.has(s.id));
  }

  fs.mkdirSync(SHOT_DIR, { recursive: true });
  const auditScript = buildVisualAuditBundle();
  const t0 = performance.now();

  console.log(`\nDarkLite Automated Multi-Site Visual Audit (${sites.length} sites${interactive ? ', interactive+scroll' : ''})\n`);

  // Phase 1: Baseline (no extension) — captures Before screenshots
  console.log('Phase 1/2: Capturing Light/Baseline screenshots (no extension)...');
  const baseBrowser = await launchBrave();
  let baseResults;
  try {
    baseResults = await runPool(sites, 3, async (site) => {
      const r = await captureSite(baseBrowser.cdp, site, {
        withExt: false,
        auditScript: null,
        shotPath: path.join(SHOT_DIR, `before-${site.id}.png`),
      });
      console.log(`  [before] ${site.id.padEnd(16)} ${r.status}${r.reason ? ` (${r.reason})` : ''}`);
      return r;
    });
  } finally {
    await baseBrowser.close();
  }

  // Phase 2: DarkLite enabled (real MV3 extension from dist/chromium/)
  console.log('\nPhase 2/2: Capturing DarkLite screenshots + running DOM visual audit...');
  const extBrowser = await launchBrave([
    `--disable-extensions-except=${EXT_DIR}`,
    `--load-extension=${EXT_DIR}`,
  ]);
  let extResults;
  try {
    // Wait briefly for MV3 service worker to register dynamic content scripts
    await sleep(1200);
    extResults = await runPool(sites, 3, async (site, i) => {
      if (baseResults[i].status !== 'ok') {
        console.log(`  [after ] ${site.id.padEnd(16)} skipped (${baseResults[i].reason})`);
        return { ...site, status: baseResults[i].status, reason: baseResults[i].reason };
      }
      const r = await captureSite(extBrowser.cdp, site, {
        withExt: true,
        auditScript,
        shotPath: path.join(SHOT_DIR, `after-${site.id}.png`),
        interactive,
      });
      const sc = r.audit ? `score=${r.audit.score}/100 issues=${r.audit.counts.total} (H:${r.audit.counts.high})` : r.reason;
      console.log(`  [after ] ${site.id.padEnd(16)} ${r.status} | ${sc}`);
      return { ...site, ...r };
    });
  } finally {
    await extBrowser.close();
  }

  const rawOut = {
    timestamp: new Date().toISOString(),
    durationSec: +((performance.now() - t0) / 1000).toFixed(1),
    sites: extResults,
  };
  fs.writeFileSync(path.join(REPORT_DIR, 'raw-results.json'), JSON.stringify(rawOut, null, 2));

  // Phase 3: Pixel analysis + annotated grids + REPORT.md
  const pyArgs = [path.join(__dirname, 'audit-pixels.py')];
  if (saveBaseline) pyArgs.push('--save-baseline');
  if (compareBaseline) pyArgs.push('--compare-baseline');
  execFileSync('python3', pyArgs, { stdio: 'inherit' });
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
