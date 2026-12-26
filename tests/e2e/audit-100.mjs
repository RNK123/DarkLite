#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { AUDIT_SITES_100 } from './audit-sites-100.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '../..');
const EXT_DIR = path.join(ROOT, 'dist', 'chromium');
const _outArg = (process.argv.slice(2).find(x => x.startsWith('--out=')) || '').slice(6);
const OUT_DIR = _outArg ? path.resolve(ROOT, _outArg) : path.join(__dirname, 'audit-report', 'crawl-100');
const WORST_DIR = path.join(OUT_DIR, 'worst-shots');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function percentile(arr, p) { if (!arr.length) return null; const s = [...arr].sort((a,b)=>a-b); return s[Math.min(s.length-1, Math.floor(s.length*p))]; }
function mean(arr){ return arr.length ? arr.reduce((a,b)=>a+b,0)/arr.length : null; }
function median(arr){ return percentile(arr,0.5); }

// buildVisualAuditBundle (standalone)
function buildVisualAuditBundle() {
  const visited = new Set(); const chunks = [];
  function load(absPath) {
    if (visited.has(absPath)) return; visited.add(absPath);
    let src = fs.readFileSync(absPath, 'utf8');
    const dir = path.dirname(absPath);
    src = src.replace(/^\s*import\s+[\s\S]*?from\s+['"]([^'"]+)['"]\s*;?\s*$/gm, (_, rel) => { load(path.resolve(dir, rel)); return ''; });
    src = src.replace(/^\s*export\s*\{[^}]*\}\s*;?\s*$/gm, '');
    src = src.replace(/^\s*export\s+(?=(?:async\s+)?(?:function|class|const|let|var)\b)/gm, '');
    chunks.push(`// --- ${path.basename(absPath)} ---\n${src}`);
  }
  load(path.join(ROOT, 'src', 'core', 'visual-audit.js'));
  return `(() => {\n${chunks.join('\n')}\nreturn runVisualAudit(document, { maxViewports: 2.5 });\n})()`;
}

class CdpClient {
  constructor(wsUrl) {
    this.ws = new WebSocket(wsUrl); this.id = 0; this.pending = new Map(); this.events = new Map(); this.sessionHandlers = new Map();
    this.ready = new Promise((resolve, reject) => { this.ws.addEventListener('open', resolve, { once: true }); this.ws.addEventListener('error', reject, { once: true }); });
    this.ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id); this.pending.delete(msg.id);
        if (msg.error) reject(new Error(`${msg.error.code}: ${msg.error.message}`)); else resolve(msg.result);
      } else if (msg.method) {
        const handlers = this.events.get(msg.method);
        if (handlers) for (const fn of handlers) fn(msg.params, msg.sessionId);
        const sh = this.sessionHandlers.get(msg.sessionId);
        if (sh && sh[msg.method]) for (const fn of sh[msg.method]) fn(msg.params);
      }
    });
  }
  send(method, params = {}, sessionId = undefined, timeoutMs = 20000) {
    const id = ++this.id;
    const payload = sessionId ? { id, method, params, sessionId } : { id, method, params };
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error(`CDP timeout (${timeoutMs}ms): ${method}`)); }, timeoutMs);
      this.pending.set(id, { resolve: (r) => { clearTimeout(timer); resolve(r); }, reject: (e) => { clearTimeout(timer); reject(e); } });
      this.ws.send(JSON.stringify(payload));
    });
  }
  on(method, fn) { if (!this.events.has(method)) this.events.set(method, new Set()); this.events.get(method).add(fn); }
  off(method, fn) { const s = this.events.get(method); if (s) s.delete(fn); }
  sessionOn(sessionId, method, fn) { if (!this.sessionHandlers.has(sessionId)) this.sessionHandlers.set(sessionId, {}); const m = this.sessionHandlers.get(sessionId); if (!m[method]) m[method] = new Set(); m[method].add(fn); }
  sessionOff(sessionId) { this.sessionHandlers.delete(sessionId); }
  close() { try { this.ws.close(); } catch {} }
}

async function launchBrave() {
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'darklite-audit100-'));
  const args = ['--headless=new','--no-first-run','--no-default-browser-check','--disable-background-networking','--disable-component-update','--disable-crash-reporter','--noerrdialogs','--disable-sync','--disable-gpu','--disable-dev-shm-usage','--metrics-recording-only','--window-size=1280,820','--remote-debugging-port=0',`--user-data-dir=${userDataDir}`,`--disable-extensions-except=${EXT_DIR}`,`--load-extension=${EXT_DIR}`,'about:blank'];
  const braveBin = process.env.BRAVE_BIN || (fs.existsSync('/usr/bin/brave') ? '/usr/bin/brave' : 'brave');
  const usePrlimit = process.platform === 'linux' && fs.existsSync('/usr/bin/prlimit');
  const proc = spawn(usePrlimit ? '/usr/bin/prlimit' : braveBin, usePrlimit ? ['--core=0','--',braveBin,...args] : args, { stdio: ['ignore','pipe','pipe'], env: { ...process.env, XDG_CONFIG_HOME: userDataDir, XDG_CACHE_HOME: userDataDir } });
  let stderr = '';
  const wsUrl = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Brave failed:\n${stderr}`)), 25000);
    proc.stderr.on('data', (c) => { stderr += c.toString(); const m = stderr.match(/DevTools listening on (ws:\/\/[^\s]+)/); if (m) { clearTimeout(timer); resolve(m[1]); } });
    proc.on('exit', (code) => { clearTimeout(timer); reject(new Error(`Brave exited (${code}):\n${stderr}`)); });
  });
  const cdp = new CdpClient(wsUrl); await cdp.ready;
  return {
    cdp, proc, userDataDir,
    close: async () => {
      cdp.close();
      const exited = new Promise((r) => { if (proc.exitCode !== null) r(); else proc.once('exit', r); });
      try { proc.kill('SIGTERM'); } catch {}
      await Promise.race([exited, sleep(1500)]);
      if (proc.exitCode === null) { try { proc.kill('SIGKILL'); } catch {} await Promise.race([exited, sleep(500)]); }
      try { fs.rmSync(userDataDir, { recursive: true, force: true }); } catch {}
    },
  };
}

const ANTI_BOT_RE = /\b(just a moment|verify you are human|attention required|access denied|checking your browser|enable javascript and cookies|captcha|cloudflare)\b/i;

// CLI
const argv = process.argv.slice(2);
const get = (k, def) => { const a = argv.find(x=>x.startsWith('--'+k+'=')); return a ? a.split('=')[1] : def; };
const limit = parseInt(get('limit','0')) || 0;
const concurrency = parseInt(get('concurrency','3')) || 3;
const categories = get('category','').split(',').filter(Boolean);
const siteIds = get('sites','').split(',').filter(Boolean);
const sitesFile = get('sites-file','');
const timeout = parseInt(get('timeout','12000')) || 12000;
const settle = parseInt(get('settle','1400')) || 1400;
const saveWorst = parseInt(get('save-worst','15')) || 15;
const noPixels = argv.includes('--no-pixels');
const forensic = argv.includes('--forensic');

let sites = [...AUDIT_SITES_100];
if (sitesFile) {
  const mod = await import(pathToFileURL(path.resolve(sitesFile)).href);
  sites = [...(mod.AUDIT_SITES_50_EXTRA || mod.AUDIT_SITES_100 || mod.AUDIT_SITES || mod.default || [])];
}
if (categories.length) sites = sites.filter(s => categories.includes(s.category));
if (siteIds.length) sites = sites.filter(s => siteIds.includes(s.id));
if (limit > 0) sites = sites.slice(0, limit);

// Python pixel worker (single persistent line-buffered FIFO queue)
let pyProc = null; let pyAvailable = false; let pyBuf = ''; const pyQueue = [];
function drainPyQueue(val = null) {
  while (pyQueue.length) { const item = pyQueue.shift(); clearTimeout(item.timer); item.resolve(val); }
}
function startPython() {
  try {
    pyProc = spawn('python3', ['-u', '-c', `
import sys, json, base64, io
try:
    from PIL import Image
    import numpy as np
    HAVE_NP = True
except Exception:
    from PIL import Image
    HAVE_NP = False
print(json.dumps({'ready': True, 'np': HAVE_NP}), flush=True)
for line in sys.stdin:
    line=line.strip()
    if not line: continue
    try:
        o=json.loads(line)
        img=Image.open(io.BytesIO(base64.b64decode(o['pngBase64']))).convert('L')
        if HAVE_NP:
            a=np.asarray(img, dtype='float64').ravel()
            mean=float(a.mean()); p95=float(np.percentile(a,95))
            bright=float((a>=230).mean()*100); vdark=float((a<=20).mean()*100)
        else:
            hist=img.histogram()
            tot=sum(hist) or 1
            mean=sum(i*n for i,n in enumerate(hist))/tot
            cum=0; p95=255
            for i in range(256):
                cum+=hist[i]
                if cum/tot>=0.95: p95=i; break
            bright=sum(hist[230:])/tot*100
            vdark=sum(hist[:21])/tot*100
        print(json.dumps({'meanLuma':mean,'p95Luma':p95,'brightPct':bright,'veryDarkPct':vdark}), flush=True)
    except Exception as e:
        print(json.dumps({'error':str(e)}), flush=True)
`], { stdio: ['pipe','pipe','pipe'] });
    return new Promise((resolve) => {
      let resolved = false;
      const finish = (ok) => { if (!resolved) { resolved = true; pyAvailable = ok; resolve(ok); } };
      pyProc.on('error', () => { pyAvailable = false; drainPyQueue(null); finish(false); });
      pyProc.on('exit', () => { pyAvailable = false; drainPyQueue(null); finish(false); });
      pyProc.stdout.on('data', (chunk) => {
        pyBuf += chunk.toString();
        let idx;
        while ((idx = pyBuf.indexOf('\n')) !== -1) {
          const line = pyBuf.slice(0, idx).trim();
          pyBuf = pyBuf.slice(idx + 1);
          if (!line) continue;
          let obj = null;
          try { obj = JSON.parse(line); } catch { continue; }
          if (obj && obj.ready) { finish(true); continue; }
          const next = pyQueue.shift();
          if (next) { clearTimeout(next.timer); next.resolve(obj && !obj.error ? obj : null); }
        }
      });
      setTimeout(() => finish(false), 3000);
    });
  } catch { pyAvailable = false; return Promise.resolve(false); }
}
function pixelStats(pngBase64) {
  return new Promise((resolve) => {
    if (!pyAvailable || !pyProc || pyProc.exitCode !== null) return resolve(null);
    const entry = { resolve: (v) => resolve(v), timer: null };
    entry.timer = setTimeout(() => {
      const i = pyQueue.indexOf(entry);
      if (i !== -1) pyQueue.splice(i, 1);
      resolve(null);
    }, 8000);
    pyQueue.push(entry);
    try { pyProc.stdin.write(JSON.stringify({ pngBase64 }) + '\n'); }
    catch { const i = pyQueue.indexOf(entry); if (i !== -1) pyQueue.splice(i, 1); clearTimeout(entry.timer); resolve(null); }
  });
}

const auditScript = buildVisualAuditBundle();

let browser = null;
async function ensureBrowser() {
  if (browser) {
    try { await browser.cdp.send('Browser.getVersion', {}); return browser; } catch {}
    try { await browser.close(); } catch {}
  }
  browser = await launchBrave();
  await sleep(1200);
  return browser;
}

function makeSessionRouter(cdp) {
  const map = new Map();
  return {
    register(sessionId, handlers) { map.set(sessionId, handlers); },
    unregister(sessionId) { map.delete(sessionId); },
    dispatch(method, params, sessionId) {
      const h = map.get(sessionId);
      if (h && h[method]) for (const fn of h[method]) fn(params);
    }
  };
}

// We'll use direct cdp.on for all methods and filter by sessionId inside handlers
async function auditOne(site, idx, total) {
  const b = await ensureBrowser();
  const cdp = b.cdp;
  const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
  const mainHttpStatus = { v: null };
  const uncaught = [];
  const consoleErrors = [];
  const isDl = (s) => /chrome-extension:\/\/|__dl|darklite|dark-lite|dl-|content\.js|early-curtain|page-hook|adoptedStyleSheets/i.test(s || '');
  const onResp = (p, sid) => {
    if (sid !== sessionId) return;
    if (p.type === 'Document') mainHttpStatus.v = p.response && p.response.status;
  };
  const onExc = (p, sid) => {
    if (sid !== sessionId) return;
    if (uncaught.length >= 10) return;
    const d = p.exceptionDetails || {};
    const msg = (d.text || (d.exception && d.exception.description) || '').slice(0, 300);
    const stack = ((d.exception && d.exception.description) || (d.stackTrace && (d.stackTrace.callFrames || []).slice(0, 4).map(f => `${f.functionName||'<anon>'}@${f.url}:${f.lineNumber}`).join(' | ')) || '').slice(0, 300);
    const url = d.url || '';
    const line = d.lineNumber;
    uncaught.push({ message: msg, stack, url, line, isDarkLite: isDl(msg + ' ' + stack + ' ' + url) });
  };
  const onConsole = (p, sid) => {
    if (sid !== sessionId) return;
    if (p.type !== 'error' && p.type !== 'warning') return;
    if (consoleErrors.length >= 10) return;
    const args = (p.args || []).map(a => a.value || a.description || '').join(' ');
    consoleErrors.push({ type: p.type, text: args.slice(0, 300), isDarkLite: isDl(args) });
  };
  cdp.on('Network.responseReceived', onResp);
  cdp.on('Runtime.exceptionThrown', onExc);
  cdp.on('Runtime.consoleAPICalled', onConsole);

  let result = null;
  try {
    await cdp.send('Page.enable', {}, sessionId);
    await cdp.send('Runtime.enable', {}, sessionId);
    await cdp.send('Network.enable', {}, sessionId);
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 820, deviceScaleFactor: 1, mobile: false }, sessionId);
    await cdp.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'light' }] }, sessionId);

    const loadDone = new Promise((resolve) => {
      const timer = setTimeout(resolve, timeout);
      const onLoad = (_p, sid) => { if (sid === sessionId) { clearTimeout(timer); resolve(); } };
      cdp.on('Page.loadEventFired', onLoad);
    });
    const navStart = performance.now();
    try { await cdp.send('Page.navigate', { url: site.url }, sessionId, 20000); } catch (e) { /* nav error */ }
    await loadDone;
    const navMs = Math.round(performance.now() - navStart);
    await sleep(settle);

    // page check
    const pageCheck = await cdp.send('Runtime.evaluate', { expression: `(() => ({
      finalUrl: location.href || '',
      bodyClass: (document.body && typeof document.body.className === 'string') ? document.body.className : '',
      title: document.title || '',
      textLen: (document.body && document.body.innerText ? document.body.innerText.trim().length : 0),
      headText: (document.body && document.body.innerText ? document.body.innerText.slice(0, 400) : ''),
      domElements: document.querySelectorAll('*').length,
    }))()`, returnByValue: true }, sessionId);
    const meta = (pageCheck.result && pageCheck.result.value) || {};
    let status = 'OK';
    let reason = '';
    if ((meta.finalUrl || '').startsWith('chrome-error://') || /\b(neterror|ssl)\b/.test(meta.bodyClass || '')) {
      status = 'SKIPPED_NET'; reason = `chrome-error (${meta.bodyClass || 'unknown'})`;
    }
    if (status === 'OK' && mainHttpStatus.v !== null && mainHttpStatus.v >= 400) { status = 'SKIPPED_NET'; reason = `http ${mainHttpStatus.v}`; }
    if (status === 'OK' && (meta === null)) { status = 'SKIPPED_NET'; reason = 'nav error'; }
    if (status === 'OK' && (ANTI_BOT_RE.test(meta.title) || ANTI_BOT_RE.test(meta.headText))) { status = 'SKIPPED_BLOCKED'; reason = 'anti-bot'; }
    if (status === 'OK' && meta.textLen < 40 && (meta.domElements || 0) < 30) { status = 'SKIPPED_BLOCKED'; reason = 'empty shell'; }

    if (status !== 'OK') {
      result = { id: site.id, category: site.category, expected: site.expected, status, reason, httpStatus: mainHttpStatus.v, navMs };
      console.log(`[${idx+1}/${total}] ${site.id} ${status} ${mainHttpStatus.v || ''}`.trim());
      if (forensic) {
      const topIssues = (merged?.issues || []).slice(0, 5).map(it => ({
        pattern: it.pattern, severity: it.severity, selector: it.selector?.slice(0, 100),
        fg: it.details?.fg || it.details?.color, bg: it.details?.bg || it.details?.backgroundColor,
        cr: it.details?.contrast, note: it.details?.reason || it.details?.text?.slice(0, 40),
      }));
      console.log('FORENSIC ' + JSON.stringify({ id: site.id, score: merged?.score, pixels: pix, tel, auditMs, byPattern: merged?.byPattern, topIssues, uncaught }));
    }
    return result;
    }

    // telemetry
    const telExpr = `(() => {
      const lum = (c) => { const m = /rgba?\\(\\s*(\\d+)[,\\s]+(\\d+)[,\\s]+(\\d+)/.exec(c||''); if(!m) return null; return (0.2126*+m[1]+0.7152*+m[2]+0.0722*+m[3])/255; };
      const pageBg = getComputedStyle(document.documentElement).backgroundColor || getComputedStyle(document.body).backgroundColor;
      // adopted
      let adoptedSheetsCount=0, adoptedCssBytes=0;
      try { const ad = document.adoptedStyleSheets||[]; adoptedSheetsCount=ad.length; for(let i=0;i<ad.length;i++){ try{ const r=ad[i].cssRules||[]; for(let j=0;j<r.length;j++) adoptedCssBytes += (r[j].cssText||'').length; }catch{} } } catch{}
      let dlStyleTags=0, dlStyleBytes=0;
      for (const s of document.querySelectorAll('style')) {
        const id = (s.id||'') + ' ' + (s.getAttribute('data-dl')||'');
        if (/darklite|dl/i.test(id) || /darklite|dl-/i.test(s.textContent||'')) { dlStyleTags++; dlStyleBytes += (s.textContent||'').length; }
      }
      const hasDlSkip = document.documentElement.hasAttribute('data-dl-skip');
      const dlInvCount = document.querySelectorAll("[data-dl-inv='1']").length;
      const dlInvCtrlCount = document.querySelectorAll('[data-dl-inv-ctrl]').length;
      const dlDimCount = document.querySelectorAll("[data-dl-dim='1']").length;
      let shadowHostCount=0;
      const all = document.querySelectorAll('*');
      for (let i=0;i<Math.min(all.length,2000);i++) if (all[i].shadowRoot) shadowHostCount++;
      const bodyBg = getComputedStyle(document.body).backgroundColor;
      const htmlCS = getComputedStyle(document.documentElement).colorScheme || '';
      let dlStatus = 'inactive';
      if (hasDlSkip) dlStatus = 'skipped-native-dark';
      else if (adoptedCssBytes>0 || dlStyleBytes>0 || dlInvCount>0 || dlInvCtrlCount>0) dlStatus = 'active';
      const extra = {};
      if (${forensic}) {
        const dlAttrs = (el) => el ? [...el.attributes].filter(a => /^(data-dl|data-theme|data-color-mode|data-color-scheme|dark|class)$/.test(a.name) || a.name.includes('dark') || a.name.includes('theme')).map(a => a.name + '=' + String(a.value||'').slice(0,40)) : [];
        extra.finalUrl = location.href;
        extra.metaColorScheme = document.querySelector('meta[name="color-scheme"]')?.content || null;
        extra.htmlAttrs = dlAttrs(document.documentElement);
        extra.bodyAttrs = dlAttrs(document.body);
        extra.authorSheets = document.styleSheets.length;
        extra.canvases = [...document.querySelectorAll('canvas')].map(c => { const r = c.getBoundingClientRect(); return Math.round(r.width)+'x'+Math.round(r.height); }).slice(0,5);
        extra.adoptedSample = [];
        try { for (const sh of (document.adoptedStyleSheets||[]).slice(0,3)) { extra.adoptedSample.push({ rules: sh.cssRules.length, head: (sh.cssRules[0]?.cssText||'').slice(0,90) }); } } catch {}
        extra.layers = [];
        try { for (const sh of document.styleSheets) { try { for (const r of sh.cssRules) if (/Layer/.test(r.constructor?.name||'')) { extra.layers.push((r.cssText||'').slice(0,70)); if (extra.layers.length>=3) break; } } catch {} if (extra.layers.length>=3) break; } } catch {}
      }
      return {
        pageBg, pageBgLum: lum(pageBg), htmlColorScheme: htmlCS, bodyBg, bodyBgLum: lum(bodyBg),
        adoptedSheetsCount, adoptedCssBytes, dlStyleTags, dlStyleBytes, hasDlSkip, dlInvCount, dlInvCtrlCount, dlDimCount, shadowHostCount,
        jsHeapMB: (performance.memory ? performance.memory.usedJSHeapSize/1048576 : null),
        domElements: document.querySelectorAll('*').length,
        dlStatus,
        ...extra,
      };
    })()`;
    const telRes = await cdp.send('Runtime.evaluate', { expression: telExpr, returnByValue: true }, sessionId);
    const tel = (telRes.result && telRes.result.value) || {};

    // audit bundle
    const auditStart = performance.now();
    const r1 = await cdp.send('Runtime.evaluate', { expression: auditScript, returnByValue: true }, sessionId, 30000);
    const audit1 = (r1.result && r1.result.value) || null;
    const auditMs = Math.round(performance.now() - auditStart);

    // scroll
    await cdp.send('Runtime.evaluate', { expression: 'window.scrollTo(0, Math.round((document.documentElement.scrollHeight||0)*0.45))' }, sessionId);
    await sleep(450);
    const r2 = await cdp.send('Runtime.evaluate', { expression: auditScript, returnByValue: true }, sessionId, 30000);
    const audit2 = (r2.result && r2.result.value) || null;
    await cdp.send('Runtime.evaluate', { expression: 'window.scrollTo(0,0)' }, sessionId);
    let merged = audit1;
    let scrollNewIssues = 0; let scrollNewBright = 0;
    if (audit1 && audit2 && Array.isArray(audit2.issues)) {
      const seen = new Set((audit1.issues||[]).map(i=>i.pattern+'|'+i.selector));
      const extra = [];
      for (const it of audit2.issues) { const k = it.pattern+'|'+it.selector; if (seen.has(k)) continue; seen.add(k); extra.push(it); }
      scrollNewIssues = extra.length;
      scrollNewBright = extra.filter(i => /bright/i.test(i.pattern)).length;
      // merge
      const mergedIssues = [...(audit1.issues||[]), ...extra];
      const byPattern = {};
      let high=0, medium=0;
      for (const it of mergedIssues) { if (it.severity==='high') high++; else medium++; byPattern[it.pattern]=(byPattern[it.pattern]||0)+1; }
      const penalty = Math.min(100, high*7 + medium*2.5);
      merged = { ...audit1, score: Math.max(0, Math.round(100-penalty)), counts: { total: mergedIssues.length, high, medium }, byPattern, issues: mergedIssues };
    }

    // screenshot + pixels
    const shot = await cdp.send('Page.captureScreenshot', { format: 'png' }, sessionId, 20000);
    const pngBase64 = shot.data;
    let pix = null;
    if (!noPixels) pix = await pixelStats(pngBase64);

    const score = merged ? merged.score : null;
    result = {
      id: site.id, category: site.category, expected: site.expected, status: 'OK',
      url: site.url, title: meta.title, navMs, auditMs,
      tel, audit: merged, scrollNewIssues, scrollNewBright,
      pixels: pix, consoleErrors, uncaughtExceptions: uncaught,
      mainHttpStatus: mainHttpStatus.v,
    };
    // native dark classification
    if (site.expected === 'dark') {
      const skipped = (tel.dlStatus !== 'active' || tel.adoptedCssBytes === 0);
      const doubleDark = (tel.dlStatus === 'active' && pix && pix.veryDarkPct > 85);
      result.nativeDark = { skipped, doubleDark };
    }
    // worst buffer handling done later by score
    result._pngBase64 = pngBase64;
    const lumaStr = pix ? pix.meanLuma.toFixed(1) : '-';
    console.log(`[${idx+1}/${total}] ${site.id} OK score=${score} luma=${lumaStr} navMs=${navMs}`);
    if (forensic) {
      const topIssues = (merged?.issues || []).slice(0, 5).map(it => ({
        pattern: it.pattern, severity: it.severity, selector: it.selector?.slice(0, 100),
        fg: it.details?.fg || it.details?.color, bg: it.details?.bg || it.details?.backgroundColor,
        cr: it.details?.contrast, note: it.details?.reason || it.details?.text?.slice(0, 40),
      }));
      console.log('FORENSIC ' + JSON.stringify({ id: site.id, score: merged?.score, pixels: pix, tel, auditMs, byPattern: merged?.byPattern, topIssues, uncaught }));
    }
    if (forensic) {
      const topIssues = (merged?.issues || []).slice(0, 5).map(it => ({
        pattern: it.pattern, severity: it.severity, selector: it.selector?.slice(0, 100),
        fg: it.details?.fg || it.details?.color, bg: it.details?.bg || it.details?.backgroundColor,
        cr: it.details?.contrast, note: it.details?.reason || it.details?.text?.slice(0, 40),
      }));
      console.log('FORENSIC ' + JSON.stringify({ id: site.id, score: merged?.score, pixels: pix, tel, auditMs, byPattern: merged?.byPattern, topIssues, uncaught }));
    }
    return result;
  } catch (err) {
    result = { id: site.id, category: site.category, expected: site.expected, status: 'ERROR', reason: err.message.slice(0,120), navMs: null };
    console.log(`[${idx+1}/${total}] ${site.id} ERROR ${err.message.slice(0,60)}`);
    if (forensic) {
      const topIssues = (merged?.issues || []).slice(0, 5).map(it => ({
        pattern: it.pattern, severity: it.severity, selector: it.selector?.slice(0, 100),
        fg: it.details?.fg || it.details?.color, bg: it.details?.bg || it.details?.backgroundColor,
        cr: it.details?.contrast, note: it.details?.reason || it.details?.text?.slice(0, 40),
      }));
      console.log('FORENSIC ' + JSON.stringify({ id: site.id, score: merged?.score, pixels: pix, tel, auditMs, byPattern: merged?.byPattern, topIssues, uncaught }));
    }
    return result;
  } finally {
    cdp.off('Network.responseReceived', onResp);
    cdp.off('Runtime.exceptionThrown', onExc);
    cdp.off('Runtime.consoleAPICalled', onConsole);
    try { await cdp.send('Target.closeTarget', { targetId }); } catch {}
  }
}

// worker pool
async function runPool(items, conc, fn) {
  const results = new Array(items.length); let next = 0;
  async function worker() { while (true) { const idx = next++; if (idx >= items.length) return; results[idx] = await fn(items[idx], idx); } }
  await Promise.all(Array.from({ length: Math.min(conc, items.length) }, worker));
  return results;
}

async function main() {
  fs.mkdirSync(OUT_DIR, { recursive: true });
  fs.mkdirSync(WORST_DIR, { recursive: true });
  await startPython();
  await ensureBrowser();
  const total = sites.length;
  const results = await runPool(sites, concurrency, (site, idx) => auditOne(site, idx, total));
  // worst N by score (lowest first), audited only
  const audited = results.filter(r => r && r.status === 'OK');
  const worst = [...audited].sort((a,b) => (a.audit?.score ?? 100) - (b.audit?.score ?? 100)).slice(0, saveWorst);
  for (const w of worst) {
    if (w._pngBase64) {
      fs.writeFileSync(path.join(WORST_DIR, `${w.id}.png`), Buffer.from(w._pngBase64, 'base64'));
      delete w._pngBase64;
    }
  }
  for (const r of results) delete r?._pngBase64;

  // stats
  const scores = audited.map(r => r.audit?.score).filter(x=>typeof x==='number');
  const navMsArr = audited.map(r => r.navMs).filter(x=>typeof x==='number');
  const auditMsArr = audited.map(r => r.auditMs).filter(x=>typeof x==='number');
  const adoptedArr = audited.map(r => r.tel?.adoptedCssBytes).filter(x=>typeof x==='number');
  const heapArr = audited.map(r => r.tel?.jsHeapMB).filter(x=>typeof x==='number');
  const attempted = results.length;
  const skippedBlocked = results.filter(r=>r.status==='SKIPPED_BLOCKED').length;
  const skippedNet = results.filter(r=>r.status==='SKIPPED_NET').length;
  const errors = results.filter(r=>r.status==='ERROR').length;

  // root-cause cluster
  const patternMap = new Map();
  for (const r of audited) {
    const issues = r.audit?.issues || [];
    const seen = new Set();
    for (const it of issues) {
      const p = it.pattern;
      if (!patternMap.has(p)) patternMap.set(p, { count: 0, sites: new Set(), selectors: [], hosts: new Set() });
      const e = patternMap.get(p);
      e.count++;
      e.sites.add(r.id);
      if (e.selectors.length < 5 && it.selector) e.selectors.push(it.selector);
      try { e.hosts.add(new URL(r.url).hostname); } catch {}
      seen.add(p);
    }
  }
  const clusters = [...patternMap.entries()].map(([p,e]) => ({
    pattern: p, occurrences: e.count, affectedSites: e.sites.size, sampleSelectors: e.selectors, hosts: [...e.hosts].slice(0,5)
  })).sort((a,b)=>b.occurrences-a.occurrences);

  // by category
  const byCat = {};
  for (const r of audited) {
    const c = r.category;
    if (!byCat[c]) byCat[c] = { count:0, scores:[], navMs:[] };
    byCat[c].count++;
    if (typeof r.audit?.score === 'number') byCat[c].scores.push(r.audit.score);
    if (typeof r.navMs === 'number') byCat[c].navMs.push(r.navMs);
  }
  const byCatTable = Object.entries(byCat).map(([c,v]) => ({
    category: c, count: v.count, meanScore: v.scores.length ? +mean(v.scores).toFixed(1) : null, meanNavMs: v.navMs.length ? Math.round(mean(v.navMs)) : null
  }));

  // top 20 worst
  const topWorst = [...audited].sort((a,b)=> (a.audit?.score??100)-(b.audit?.score??100)).slice(0,20).map(r => ({
    id: r.id, score: r.audit?.score, meanLuma: r.pixels?.meanLuma, brightPct: r.pixels?.brightPct, topPatterns: Object.entries(r.audit?.byPattern||{}).sort((a,b)=>b[1]-a[1]).slice(0,3).map(x=>x[0]), sampleSelectors: (r.audit?.issues||[]).slice(0,3).map(i=>i.selector), dlStatus: r.tel?.dlStatus, consoleErrors: r.consoleErrors?.filter(e=>e.isDarkLite).length || 0
  }));

  const slowest = [...audited].sort((a,b)=>(b.navMs||0)-(a.navMs||0)).slice(0,10).map(r=>({id:r.id,navMs:r.navMs}));
  const heaviest = [...audited].sort((a,b)=>(b.tel?.domElements||0)-(a.tel?.domElements||0)).slice(0,10).map(r=>({id:r.id,domElements:r.tel?.domElements,adoptedCssBytes:r.tel?.adoptedCssBytes}));

  // native dark
  const nativeSites = audited.filter(r=>r.expected==='dark');
  const nativeSkipped = nativeSites.filter(r=>r.nativeDark?.skipped).length;
  const nativeActive = nativeSites.length - nativeSkipped;
  const doubleDark = nativeSites.filter(r=>r.nativeDark?.doubleDark).length;

  // console summary
  const dlErrors = results.flatMap(r => (r.consoleErrors||[]).filter(e=>e.isDarkLite).map(e=>({id:r.id,...e})));
  const allUncaught = results.flatMap(r => (r.uncaughtExceptions||[]).filter(e=>e.isDarkLite).map(e=>({id:r.id,...e})));

  const summary = {
    timestamp: new Date().toISOString(),
    totals: { attempted, audited: audited.length, skippedBlocked, skippedNet, errors },
    scoreDistribution: { pass: scores.filter(s=>s>=85).length, warn: scores.filter(s=>s>=60 && s<85).length, fail: scores.filter(s=>s<60).length, mean: mean(scores), median: median(scores), p10: percentile(scores,0.1) },
    latencyHeap: {
      navMs: { p50: percentile(navMsArr,0.5), p95: percentile(navMsArr,0.95), max: Math.max(...navMsArr,0) },
      auditMs: { p50: percentile(auditMsArr,0.5), p95: percentile(auditMsArr,0.95), max: Math.max(...auditMsArr,0) },
      adoptedCssBytes: { p50: percentile(adoptedArr,0.5), p95: percentile(adoptedArr,0.95), max: Math.max(...adoptedArr,0) },
      jsHeapMB: { p50: percentile(heapArr,0.5), p95: percentile(heapArr,0.95), max: Math.max(...heapArr,0) },
    },
    byCategory: byCatTable,
    clusters,
    topWorst,
    slowest10: slowest,
    heaviest10: heaviest,
    nativeDark: { total: nativeSites.length, skipped: nativeSkipped, active: nativeActive, doubleDarkCandidates: doubleDark },
    consoleSummary: { darkliteErrors: dlErrors.length, darkliteUncaught: allUncaught.length, sampleErrors: dlErrors.slice(0,20), sampleUncaught: allUncaught.slice(0,20) },
    sites: audited.map(r => ({
      id: r.id, category: r.category, expected: r.expected, score: r.audit?.score ?? null,
      meanLuma: r.pixels?.meanLuma ?? null, brightPct: r.pixels?.brightPct ?? null,
      dlStatus: r.tel?.dlStatus ?? null, adoptedCssBytes: r.tel?.adoptedCssBytes ?? 0,
      navMs: r.navMs ?? null, auditMs: r.auditMs ?? null,
      topPatterns: Object.entries(r.audit?.byPattern||{}).sort((a,b)=>b[1]-a[1]).slice(0,4).map(([k,v])=>`${k}:${v}`),
    })),
  };
  fs.writeFileSync(path.join(OUT_DIR, 'summary.json'), JSON.stringify(summary, null, 2));
  // REPORT.md
  const f1 = (v) => (typeof v === 'number' && Number.isFinite(v) ? v.toFixed(1) : '-');
  const f0 = (v) => (typeof v === 'number' && Number.isFinite(v) ? Math.round(v) : '-');
  const md = [
    `# DarkLite Crawl-100 Audit Report`,
    ``,
    `Generated ${summary.timestamp}`,
    ``,
    `## Totals`,
    `- Attempted: ${attempted}`,
    `- Audited: ${audited.length}`,
    `- Skipped blocked (bot wall/empty): ${skippedBlocked}`,
    `- Skipped net (HTTP 4xx/5xx/timeout): ${skippedNet}`,
    `- Errors: ${errors}`,
    ``,
    `## Score Distribution`,
    `- Pass (>=85): ${summary.scoreDistribution.pass}`,
    `- Warn (60-84): ${summary.scoreDistribution.warn}`,
    `- Fail (<60): ${summary.scoreDistribution.fail}`,
    `- Mean: ${f1(summary.scoreDistribution.mean)} | Median: ${f1(summary.scoreDistribution.median)} | p10: ${f1(summary.scoreDistribution.p10)}`,
    ``,
    `## Latency & Memory Percentiles`,
    `- navMs: p50=${f0(summary.latencyHeap.navMs.p50)}ms, p95=${f0(summary.latencyHeap.navMs.p95)}ms, max=${f0(summary.latencyHeap.navMs.max)}ms`,
    `- auditMs: p50=${f0(summary.latencyHeap.auditMs.p50)}ms, p95=${f0(summary.latencyHeap.auditMs.p95)}ms, max=${f0(summary.latencyHeap.auditMs.max)}ms`,
    `- adoptedCssBytes: p50=${f0(summary.latencyHeap.adoptedCssBytes.p50)}B, p95=${f0(summary.latencyHeap.adoptedCssBytes.p95)}B, max=${f0(summary.latencyHeap.adoptedCssBytes.max)}B`,
    `- jsHeapMB: p50=${f1(summary.latencyHeap.jsHeapMB.p50)}MB, p95=${f1(summary.latencyHeap.jsHeapMB.p95)}MB, max=${f1(summary.latencyHeap.jsHeapMB.max)}MB`,
    ``,
    `## By Category`,
    `| Category | Count | Mean Score | Mean navMs |`,
    `|---|---:|---:|---:|`,
    ...byCatTable.map((c) => `| ${c.category} | ${c.count} | ${f1(c.meanScore)} | ${f0(c.meanNavMs)} |`),
    ``,
    `## Root-Cause Clusters (Top 20)`,
    ...clusters.slice(0,20).map((c) => `- **${c.pattern}**: ${c.occurrences} occ / ${c.affectedSites} sites — samples: \`${(c.sampleSelectors || []).slice(0,2).join('`, `')}\` (${(c.hosts || []).slice(0,4).join(', ')})`),
    ``,
    `## Worst 20 Sites`,
    ...topWorst.map((w,i) => `${i+1}. **${w.id}** score=${w.score ?? '-'} luma=${f1(w.meanLuma)} bright=${f1(w.brightPct)}% dl=${w.dlStatus ?? '-'} errs=${w.consoleErrors} patterns=[${w.topPatterns.join(', ')}]`),
    ``,
    `## Slowest 10 Sites`,
    ...slowest.map((s) => `- ${s.id}: ${f0(s.navMs)}ms`),
    ``,
    `## Heaviest 10 DOM/CSS Sites`,
    ...heaviest.map((h) => `- ${h.id}: ${h.domElements ?? '-'} elems, ${h.adoptedCssBytes ?? '-'}B CSS`),
    ``,
    `## Native-Dark Sites`,
    `- Total expected dark: ${nativeSites.length}`,
    `- Cleanly skipped: ${nativeSkipped}`,
    `- Active (potential double-dark): ${nativeActive}`,
    `- Double-dark candidates: ${doubleDark}`,
    ``,
    `## Console & Runtime Errors (DarkLite-attributed)`,
    `- DarkLite console errors: ${dlErrors.length}`,
    `- DarkLite uncaught exceptions: ${allUncaught.length}`,
    ...dlErrors.slice(0,10).map((e) => `- [err ${e.id}] ${e.text || e.message || JSON.stringify(e)}`),
    ...allUncaught.slice(0,10).map((e) => `- [uncaught ${e.id}] ${e.message} | ${e.url}:${e.line ?? ''} | ${(e.stack || '').slice(0, 180)}`),
  ].join('\n') + '\n';
  fs.writeFileSync(path.join(OUT_DIR, 'REPORT.md'), md);

  // cleanup
  if (pyProc) { try { pyProc.stdin.end(); } catch {} try { pyProc.kill(); } catch {} }
  if (browser) await browser.close();
  console.log('\nDone. Report: ' + path.join(OUT_DIR, 'REPORT.md'));
}

// signal handling
process.on('SIGINT', async () => { if (pyProc) try { pyProc.kill(); } catch {} if (browser) try { await browser.close(); } catch {} process.exit(1); });

main().catch((err) => { console.error(err); process.exit(1); });
