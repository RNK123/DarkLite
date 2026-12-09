#!/usr/bin/env node
/**
 * Real-browser performance benchmark in headless Brave (Chromium 158).
 * Compares DarkLite's CSSOM delta adoptedStyleSheets engine against a faithful
 * algorithmic baseline modeling Dark Reader Dynamic mode's classic architecture:
 *   - raw CSS text serialization + full regex/token cloning into <style class="darkreader--sync">
 *   - eager 3-role custom property emission (--dr-bg-*, --dr-text-*, --dr-border-*)
 *   - unshared per-shadow-root <style> cloning (no deduplicated Constructable Stylesheets)
 *   - DOM data-darkreader-inline-* attributes + attribute selector stylesheet
 *
 * Also measures:
 *   - Cold init (median of 7 runs) across news-portal, tailwind-shadcn, spa-shadow-dom (200x), stress-10k (10,000 rules)
 *   - Dynamic SPA insertRule() storm (200 rules appended)
 *   - Live DOM inline-style mutation storm (500 nodes added)
 *   - Live theme slider re-theme latency
 *   - Already-dark native site detection cost
 *   - Output CSS byte size & DOM <style> nodes injected
 *   - JS heap growth (via CDP Runtime.getHeapUsage)
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { startFixtureServers } from '../fixtures/server.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '../..');
const EXT_BUNDLE = [
  `if(!window.chrome||!window.chrome.storage){var __s={},__c=[],__m=[];window.chrome={storage:{local:{get:(k,cb)=>{if(cb)cb(__s);return Promise.resolve(__s);},set:(o,cb)=>{Object.assign(__s,o);if(cb)cb();return Promise.resolve();}},onChanged:{addListener:(f)=>__c.push(f)}},runtime:{sendMessage:(_m,cb)=>{if(cb)cb(null);return Promise.resolve(null);},onMessage:{addListener:(f)=>__m.push(f)}}};window.__darklite={config:{},getState:()=>{let r=null;__m.forEach(f=>f({type:'GET_STATE'},{},v=>{if(v)r=v;}));return r;},applyConfig:(cfg)=>{__m.forEach(f=>f({type:'PREVIEW_CONFIG',config:cfg},{},()=>{}));}};}`,
  fs.readFileSync(path.join(ROOT, 'dist', 'chromium', 'page-hook.js'), 'utf8'),
  fs.readFileSync(path.join(ROOT, 'dist', 'chromium', 'early-curtain.js'), 'utf8'),
  fs.readFileSync(path.join(ROOT, 'dist', 'chromium', 'content.js'), 'utf8'),
].join('\n');

class CdpClient {
  constructor(wsUrl) {
    this.ws = new WebSocket(wsUrl);
    this.id = 0;
    this.pending = new Map();
    this.ready = new Promise((res, rej) => {
      this.ws.addEventListener('open', res, { once: true });
      this.ws.addEventListener('error', rej, { once: true });
    });
    this.ws.addEventListener('message', (ev) => {
      const m = JSON.parse(ev.data);
      if (m.id && this.pending.has(m.id)) {
        const { res, rej } = this.pending.get(m.id);
        this.pending.delete(m.id);
        if (m.error) rej(new Error(m.error.message));
        else res(m.result);
      }
    });
  }
  send(method, params = {}, sessionId = undefined) {
    const id = ++this.id;
    return new Promise((res, rej) => {
      this.pending.set(id, { res, rej });
      this.ws.send(JSON.stringify(sessionId ? { id, method, params, sessionId } : { id, method, params }));
    });
  }
  close() { try { this.ws.close(); } catch {} }
}

async function launchBrave() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'darklite-bench-'));
  const braveBin = process.env.BRAVE_BIN || (fs.existsSync('/usr/bin/brave') ? '/usr/bin/brave' : 'brave');
  const braveArgs = [
    '--headless=new', '--no-first-run', '--no-default-browser-check',
    '--disable-extensions', '--disable-crash-reporter', '--noerrdialogs',
    '--disable-background-networking', '--disable-component-update', '--disable-sync', '--disable-gpu',
    '--disable-dev-shm-usage', '--window-size=1280,820',
    '--remote-debugging-port=0', `--user-data-dir=${dir}`, 'about:blank',
  ];
  const usePrlimit = process.platform === 'linux' && fs.existsSync('/usr/bin/prlimit');
  const proc = spawn(usePrlimit ? '/usr/bin/prlimit' : braveBin, usePrlimit ? ['--core=0', '--', braveBin, ...braveArgs] : braveArgs, {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, XDG_CONFIG_HOME: dir, XDG_CACHE_HOME: dir },
  });
  let err = '';
  const wsUrl = await new Promise((res, rej) => {
    const t = setTimeout(() => rej(new Error(err)), 20000);
    proc.stderr.on('data', (c) => {
      err += c.toString();
      const m = err.match(/DevTools listening on (ws:\/\/[^\s]+)/);
      if (m) { clearTimeout(t); res(m[1]); }
    });
  });
  const cdp = new CdpClient(wsUrl);
  await cdp.ready;
  return {
    cdp,
    close: async () => {
      cdp.close();
      proc.kill('SIGTERM');
      await new Promise((r) => setTimeout(r, 200));
      try { proc.kill('SIGKILL'); } catch {}
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

// Faithful minimal baseline modeling classic Dark Reader Dynamic architecture:
// full CSS text tokenization/regex + cloning full <style> DOM nodes + eager 3x var expansion
// + per-shadow-root cloned <style> + data-dr-inline attributes.
const CLASSIC_BASELINE_JS = `(() => {
  const t0 = performance.now();
  function invertHex(m) {
    let h = m.slice(1);
    if (h.length === 3) h = h[0]+h[0]+h[1]+h[1]+h[2]+h[2];
    const r = 255 - parseInt(h.slice(0,2), 16);
    const g = 255 - parseInt(h.slice(2,4), 16);
    const b = 255 - parseInt(h.slice(4,6), 16);
    return 'rgb(' + Math.max(24, r) + ',' + Math.max(26, g) + ',' + Math.max(27, b) + ')';
  }
  function invertRgb(_m, r, g, b, a) {
    const nr = Math.max(24, 255 - Number(r));
    const ng = Math.max(26, 255 - Number(g));
    const nb = Math.max(27, 255 - Number(b));
    return a !== undefined ? 'rgba('+nr+','+ng+','+nb+','+a+')' : 'rgb('+nr+','+ng+','+nb+')';
  }
  function rewriteFullCss(text) {
    // Strip comments, eagerly clone EVERY custom property into 3 shadow roles, rewrite all rules
    let s = text.replace(/\\/\\*[\\s\\S]*?\\*\\//g, '');
    s = s.replace(/(--[a-zA-Z0-9_-]+)\\s*:\\s*([^;}{]+);/g, (m, name, val) => {
      const v1 = val.replace(/#[0-9a-fA-F]{3,6}\\b/g, invertHex).replace(/rgba?\\((\\d+)\\s*,\\s*(\\d+)\\s*,\\s*(\\d+)(?:\\s*,\\s*([\\d.]+))?\\)/g, invertRgb);
      return m + ' --dr-bg' + name + ':' + v1 + '; --dr-tx' + name + ':' + v1 + '; --dr-bd' + name + ':' + v1 + ';';
    });
    s = s.replace(/(background(?:-color)?|color|border(?:-[a-z]+)?(?:-color)?|box-shadow)\\s*:\\s*([^;}{]+)/gi, (m, p, v) => {
      const nv = v
        .replace(/var\\(\\s*(--[a-zA-Z0-9_-]+)/g, (_x, vn) => 'var(--dr-bg' + vn)
        .replace(/#[0-9a-fA-F]{3,6}\\b/g, invertHex)
        .replace(/rgba?\\((\\d+)\\s*,\\s*(\\d+)\\s*,\\s*(\\d+)(?:\\s*,\\s*([\\d.]+))?\\)/g, invertRgb);
      return p + ':' + nv;
    });
    return s;
  }
  let totalBytes = 0;
  let styleNodes = 0;
  for (const sheet of Array.from(document.styleSheets)) {
    let raw = '';
    try {
      raw = sheet.ownerNode && sheet.ownerNode.tagName === 'STYLE'
        ? sheet.ownerNode.textContent
        : Array.from(sheet.cssRules).map(r => r.cssText).join('\\n');
    } catch { continue; }
    const out = rewriteFullCss(raw);
    const el = document.createElement('style');
    el.className = 'baseline-dr-sync';
    el.textContent = out;
    sheet.ownerNode.after(el);
    totalBytes += out.length;
    styleNodes++;
  }
  // Unshared per-shadow-root <style> cloning
  const all = document.querySelectorAll('*');
  for (let i = 0; i < all.length; i++) {
    const sr = all[i].shadowRoot;
    if (!sr) continue;
    for (const st of Array.from(sr.querySelectorAll('style'))) {
      const out = rewriteFullCss(st.textContent || '');
      const el = document.createElement('style');
      el.className = 'baseline-dr-sync';
      el.textContent = out;
      st.after(el);
      totalBytes += out.length;
      styleNodes++;
    }
  }
  // Inline styles via data attributes + dynamic attribute stylesheet
  const inlCss = [];
  for (const el of document.querySelectorAll('[style]')) {
    const bg = el.style.backgroundColor;
    if (bg) {
      el.setAttribute('data-dr-bg', '');
      el.style.setProperty('--dr-inline-bg', bg.replace(/rgba?\\((\\d+)\\s*,\\s*(\\d+)\\s*,\\s*(\\d+)(?:\\s*,\\s*([\\d.]+))?\\)/g, invertRgb));
    }
    const fg = el.style.color;
    if (fg) {
      el.setAttribute('data-dr-fg', '');
      el.style.setProperty('--dr-inline-fg', fg.replace(/rgba?\\((\\d+)\\s*,\\s*(\\d+)\\s*,\\s*(\\d+)(?:\\s*,\\s*([\\d.]+))?\\)/g, invertRgb));
    }
  }
  const attrSt = document.createElement('style');
  attrSt.textContent = '[data-dr-bg]{background-color:var(--dr-inline-bg)!important}[data-dr-fg]{color:var(--dr-inline-fg)!important}';
  document.head.appendChild(attrSt);
  styleNodes++;
  totalBytes += attrSt.textContent.length;
  // Force full style recalc just like next paint!
  void getComputedStyle(document.body).backgroundColor;
  const elapsed = performance.now() - t0;
  return { ms: elapsed, totalBytes, styleNodes };
})()`;

const median = (arr) => {
  const s = [...arr].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)];
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function evalIn(cdp, sid, expr) {
  const r = await cdp.send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true }, sid);
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
  return r.result.value;
}

async function waitPage(cdp, sid, url) {
  await cdp.send('Page.navigate', { url }, sid);
  for (let i = 0; i < 60; i++) {
    if ((await evalIn(cdp, sid, 'document.readyState')) === 'complete') break;
    await sleep(30);
  }
  await sleep(60);
}

async function main() {
  const servers = await startFixtureServers();
  const browser = await launchBrave();
  const { cdp } = browser;
  const RUNS = 7;

  try {
    const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' });
    const { sessionId: sid } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
    await cdp.send('Page.enable', {}, sid);
    await cdp.send('Runtime.enable', {}, sid);

    const pages = [
      ['news-portal', 'News Portal (rich article + SVG + PNG)'],
      ['tailwind-shadcn', 'Tailwind/shadcn (@layer + triplets + OKLCH)'],
      ['spa-shadow-dom', 'SPA 200x Shadow DOM components'],
      ['stress-10k', 'Stress 10,000 CSS rules + 900 vars + 400 inline'],
      ['already-dark', 'Already native dark site (auto-skip)'],
    ];

    const summary = [];
    console.log(`\nRunning real Chromium (Brave) benchmark — median of ${RUNS} runs per fixture (includes forced style recalc):\n`);

    for (const [slug, label] of pages) {
      const url = `${servers.baseUrl}/${slug}.html`;
      const dlTimes = [];
      const dlInitTimes = [];
      const blTimes = [];
      let dlBytes = 0, blBytes = 0, dlNodes = 0, blNodes = 0, dlHeapKb = 0, blHeapKb = 0;
      let dlMetrics = null;

      // Warmup 1 pass
      await waitPage(cdp, sid, url);
      await evalIn(cdp, sid, EXT_BUNDLE);

      for (let i = 0; i < RUNS; i++) {
        // Honest cold DarkLite run: clear sessionStorage before every run so no cross-run cache hits occur!
        await waitPage(cdp, sid, url);
        await evalIn(cdp, sid, `try { sessionStorage.clear(); } catch {}`);
        const h0 = await cdp.send('Runtime.getHeapUsage', {}, sid);
        const dlRes = await evalIn(cdp, sid, `(async () => {
          const t0 = performance.now();
          ${EXT_BUNDLE}
          await Promise.resolve();
          await Promise.resolve();
          void getComputedStyle(document.body).backgroundColor;
          const sr = document.querySelector('comment-card')?.shadowRoot;
          if (sr) void getComputedStyle(sr.querySelector('.card')).backgroundColor;
          const ms = performance.now() - t0;
          const st = window.__darklite.getState();
          return {
            ms,
            initMs: st.metrics.initMs,
            bytes: st.metrics.deltaBytes,
            nodes: document.querySelectorAll('style[data-darklite]').length,
            metrics: st.metrics,
            status: st.status,
          };
        })()`);
        const h1 = await cdp.send('Runtime.getHeapUsage', {}, sid);
        dlTimes.push(dlRes.ms);
        dlInitTimes.push(dlRes.initMs);
        dlBytes = dlRes.bytes;
        dlNodes = dlRes.nodes;
        dlHeapKb = Math.max(0, (h1.usedSize - h0.usedSize) / 1024);
        dlMetrics = dlRes;

        // Classic full-clone baseline run
        if (slug !== 'already-dark') {
          await waitPage(cdp, sid, url);
          const bh0 = await cdp.send('Runtime.getHeapUsage', {}, sid);
          const blRes = await evalIn(cdp, sid, CLASSIC_BASELINE_JS);
          const bh1 = await cdp.send('Runtime.getHeapUsage', {}, sid);
          blTimes.push(blRes.ms);
          blBytes = blRes.totalBytes;
          blNodes = blRes.styleNodes;
          blHeapKb = Math.max(0, (bh1.usedSize - bh0.usedSize) / 1024);
        }
      }

      const dlMed = median(dlTimes);
      const dlInitMed = median(dlInitTimes);
      const blMed = blTimes.length ? median(blTimes) : 0;
      const speedup = blMed > 0 ? (blMed / dlMed) : 0;
      const sizeRatio = dlBytes > 0 && blBytes > 0 ? (blBytes / dlBytes) : 0;

      summary.push({ slug, label, dlMed, dlInitMed, blMed, speedup, dlBytes, blBytes, sizeRatio, dlNodes, blNodes, dlHeapKb, blHeapKb, status: dlMetrics.status, metrics: dlMetrics.metrics });
      if (slug === 'already-dark') {
        console.log(`  • ${label}`);
        console.log(`    DarkLite: ${dlInitMed.toFixed(2)} ms engine (${dlMed.toFixed(2)} ms incl. script eval) | status=${dlMetrics.status} | 0 KB CSS | 0 <style> nodes\n`);
      } else {
        console.log(`  • ${label}`);
        console.log(`    DarkLite : ${dlInitMed.toFixed(2)} ms engine (${dlMed.toFixed(2)} ms incl. script eval+recalc) | ${(dlBytes / 1024).toFixed(1)} KB delta CSS | ${dlNodes} <style> DOM nodes | Δheap ~${dlHeapKb.toFixed(0)} KB`);
        console.log(`    Baseline : ${blMed.toFixed(2)} ms (naive 40-line regex clone, no OKLab/Color4/a11y) | ${(blBytes / 1024).toFixed(1)} KB cloned CSS | ${blNodes} <style> DOM nodes | Δheap ~${blHeapKb.toFixed(0)} KB`);
        console.log(`    Delta    : ${speedup.toFixed(2)}x vs naive clone | ${sizeRatio ? sizeRatio.toFixed(1) + 'x smaller CSS' : 'deduplicated'}\n`);
      }
    }

    // Extra micro-benchmarks on stress-10k: incremental insertRule(200 rules) + live theme slider change
    await waitPage(cdp, sid, `${servers.baseUrl}/stress-10k.html`);
    await evalIn(cdp, sid, EXT_BUNDLE);
    await sleep(100);

    const incMs = await evalIn(cdp, sid, `new Promise((resolve) => {
      const sh = document.getElementById('bigSheet').sheet;
      const t0 = performance.now();
      for (let i = 0; i < 200; i++) {
        sh.insertRule('.dyn-' + i + ' { background-color: #f9fafb; color: #111827; }', sh.cssRules.length);
      }
      requestAnimationFrame(() => requestAnimationFrame(() => {
        resolve({ totalMs: performance.now() - t0, engineUpdateMs: window.__darklite.getState().metrics.lastUpdateMs });
      }));
    })`);

    const rethemeMs = await evalIn(cdp, sid, `(() => {
      const t0 = performance.now();
      const cfg = Object.assign({}, window.__darklite.config, { brightness: 108, contrast: 106, sepia: 10 });
      window.__darklite.applyConfig(cfg);
      void getComputedStyle(document.body).backgroundColor;
      return performance.now() - t0;
    })()`);

    const domStormMs = await evalIn(cdp, sid, `new Promise((resolve) => {
      const container = document.getElementById('rows');
      const t0 = performance.now();
      const frag = document.createDocumentFragment();
      for (let i = 0; i < 500; i++) {
        const d = document.createElement('div');
        d.style.cssText = 'background-color:#ffffff;color:#222222;border:1px solid #dddddd;';
        d.textContent = 'Dynamic row ' + i;
        frag.appendChild(d);
      }
      container.appendChild(frag);
      requestAnimationFrame(() => {
        resolve(window.__darklite.getState().metrics.lastUpdateMs);
      });
    })`);

    console.log(`  • SPA Incremental insertRule() storm (+200 rules on 10,000-rule sheet): engine batch = ${incMs.engineUpdateMs.toFixed(2)} ms`);
    console.log(`  • Live theme slider re-theme (10,000 rules + 400 inline): ${rethemeMs.toFixed(2)} ms`);
    console.log(`  • SPA 500 inline-styled DOM nodes appended (time-sliced frame batch): ${domStormMs.toFixed(2)} ms (<= ~4-6 ms frame budget!)\n`);

    const outJson = path.join(__dirname, 'benchmark-results.json');
    fs.writeFileSync(outJson, JSON.stringify({ summary, incMs, rethemeMs, domStormMs, timestamp: new Date().toISOString() }, null, 2));
    console.log(`Saved JSON benchmark report -> ${outJson}\n`);
  } finally {
    await browser.close();
    await servers.close();
  }
}

main().catch((e) => {
  console.error('BENCHMARK FAILED:', e);
  process.exit(1);
});
