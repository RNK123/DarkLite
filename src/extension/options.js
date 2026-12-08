// DarkLite full Options page controller.
import { DEFAULT_CONFIG, mergeConfig, normalizeHost } from '../core/config.js';
import { pickLang, applyI18n } from './i18n.js';
import { api, storageGet, storageSet, storageGetRaw, sendRuntimeMessage } from './storage.js';

const $ = (id) => document.getElementById(id);

let config = mergeConfig(DEFAULT_CONFIG);
let dict = {};
let toastTimer = 0;
let lastTelemetryReport = null;

function showToast(msg) {
  const t = $('toast');
  if (msg) t.textContent = msg;
  t.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    t.classList.remove('show');
    if (dict.optSaved) t.textContent = dict.optSaved;
  }, 1500);
}

async function save() {
  await storageSet(config);
  showToast(dict.optSaved);
}

async function refreshShortcuts() {
  if (!api.commands || typeof api.commands.getAll !== 'function') return;
  try {
    const cmds = await new Promise((resolve) => {
      const p = api.commands.getAll((list) => resolve(list || []));
      if (p && typeof p.then === 'function') p.then(resolve, () => resolve([]));
    });
    for (const c of cmds) {
      if (c.name === 'toggle-global' && $('kbdGlobal')) {
        $('kbdGlobal').textContent = c.shortcut || dict.scUnset;
      } else if (c.name === 'toggle-site' && $('kbdSite')) {
        $('kbdSite').textContent = c.shortcut || dict.scUnset;
      }
    }
  } catch {}
}

function render() {
  const lang = pickLang(config.language);
  dict = applyI18n(document, lang);

  $('selLang').value = config.language || 'auto';
  $('colBg').value = config.bgColor || '#181a1b';
  $('hexBg').textContent = config.bgColor || '#181a1b';
  $('colText').value = config.textColor || '#e8e6e3';
  $('hexText').textContent = config.textColor || '#e8e6e3';
  $('chkSkipCanvas').checked = !!config.skipCanvasApps;
  $('chkSyncSettings').checked = !!config.syncSettings;
  if (!(api.storage && api.storage.sync)) {
    $('chkSyncSettings').disabled = true;
  }

  document.querySelectorAll('input[name="sched"]').forEach((r) => {
    r.checked = r.value === config.schedule.mode;
  });
  $('timeStart').value = config.schedule.start;
  $('timeEnd').value = config.schedule.end;
  $('timeRow').classList.toggle('disabled', config.schedule.mode !== 'time');

  document.querySelectorAll('input[name="listMode"]').forEach((r) => {
    r.checked = r.value === config.listMode;
  });

  // Site list
  const listKey = config.listMode === 'include' ? 'includedSites' : 'excludedSites';
  const listEl = $('siteList');
  listEl.replaceChildren();
  const items = config[listKey];
  if (!items.length) {
    const li = document.createElement('li');
    li.className = 'muted small';
    li.textContent = dict.emptyList;
    listEl.appendChild(li);
  } else {
    for (const host of items) {
      const li = document.createElement('li');
      li.className = 'tag';
      const span = document.createElement('span');
      span.textContent = host;
      const rm = document.createElement('button');
      rm.textContent = '×';
      rm.title = dict.remove;
      rm.addEventListener('click', () => {
        config[listKey] = config[listKey].filter((x) => x !== host);
        save();
        render();
      });
      li.append(span, rm);
      listEl.appendChild(li);
    }
  }

  // Overrides list
  const ovEl = $('overridesList');
  ovEl.replaceChildren();
  const ovEntries = Object.entries(config.siteOverrides);
  if (!ovEntries.length) {
    const empty = document.createElement('div');
    empty.className = 'muted small';
    empty.textContent = dict.emptyOverrides;
    ovEl.appendChild(empty);
  } else {
    for (const [host, ov] of ovEntries) {
      const row = document.createElement('div');
      row.className = 'kv-row';
      const summary = Object.entries(ov).map(([k, v]) => `${k}: ${v}`).join(' · ');
      const info = document.createElement('div');
      const b = document.createElement('b');
      b.textContent = host + ' ';
      const sp = document.createElement('span');
      sp.className = 'muted small';
      sp.textContent = summary;
      info.append(b, sp);
      const rm = document.createElement('button');
      rm.className = 'btn sm';
      rm.textContent = dict.remove;
      rm.addEventListener('click', () => {
        delete config.siteOverrides[host];
        save();
        render();
      });
      row.append(info, rm);
      ovEl.appendChild(row);
    }
  }

  // Custom CSS list
  const cssHost = $('inpCssHost').value.trim() || '*';
  $('txtCss').value = config.customCss[cssHost] || '';
  const cssList = $('cssRulesList');
  cssList.replaceChildren();
  for (const [pat, code] of Object.entries(config.customCss)) {
    if (!code) continue;
    const row = document.createElement('div');
    row.className = 'kv-row';
    const info = document.createElement('div');
    const b = document.createElement('b');
    b.textContent = pat + ' ';
    const sp = document.createElement('span');
    sp.className = 'muted small';
    sp.textContent = `${code.length} chars`;
    info.append(b, sp);
    info.style.cursor = 'pointer';
    info.addEventListener('click', () => {
      $('inpCssHost').value = pat;
      $('txtCss').value = code;
    });
    const rm = document.createElement('button');
    rm.className = 'btn sm';
    rm.textContent = dict.remove;
    rm.addEventListener('click', () => {
      delete config.customCss[pat];
      save();
      render();
    });
    row.append(info, rm);
    cssList.appendChild(row);
  }

  refreshShortcuts();
}

async function refreshCacheStats() {
  const st = await sendRuntimeMessage({ type: 'GET_CACHE_STATS' });
  if (!st) return;
  const mb = (st.rawBytes / (1024 * 1024)).toFixed(2);
  const imgs = st.imgEntries || 0;
  const persist = st.persistEntries || 0;
  $('cacheStats').textContent = `${st.rawEntries} CSS (${mb} Mo) · ${st.compiledEntries} delta · ${imgs} img · ${persist} persist`;
}

function renderTelemetry(report) {
  lastTelemetryReport = report;
  if (!report || !report.summary) return;
  const s = report.summary;
  $('telVisits').textContent = `${s.visits} (${s.uniqueSites} sites)`;
  $('telInit').textContent = `${s.avgInitMs} / ${s.maxInitMs} ms`;
  $('telCache').textContent = `${s.cacheHitPct}%`;
  $('telAnom').textContent = `${s.anomalies} / ${s.errors}`;
  $('telBreakdown').textContent = `Actif: ${s.active} · Natif sombre: ${s.nativeDark} · Désactivé: ${s.disabled} · CORS KO: ${s.remoteFailed} · Timeouts rideau: ${s.curtainTimeouts}`;

  const listEl = $('telSitesList');
  listEl.replaceChildren();
  const sites = report.slowestSites || [];
  if (!sites.length) {
    const empty = document.createElement('div');
    empty.className = 'muted small';
    empty.textContent = dict.telEmpty || 'No telemetry recorded yet.';
    listEl.appendChild(empty);
  } else {
    for (const site of sites.slice(0, 10)) {
      const row = document.createElement('div');
      row.className = 'kv-row';
      const left = document.createElement('div');
      const b = document.createElement('b');
      b.textContent = site.host;
      left.appendChild(b);
      for (const tag of (site.lastAnomalies || [])) {
        const badge = document.createElement('span');
        badge.className = tag === 'runtime-error' || tag === 'cors-fail' ? 'badge' : 'badge warn';
        badge.textContent = tag;
        left.appendChild(badge);
      }
      const right = document.createElement('span');
      right.className = 'muted small';
      const kb = (site.avgDeltaBytes / 1024).toFixed(1);
      right.textContent = `${site.visits}× · ${site.avgInitMs}/${site.maxInitMs} ms · ${site.maxInlineTouched} inl · ${kb} Ko`;
      row.append(left, right);
      listEl.appendChild(row);
    }
  }

  const errs = report.recentErrors || [];
  const errWrap = $('telErrorsWrap');
  const errList = $('telErrorsList');
  errList.replaceChildren();
  errWrap.hidden = errs.length === 0;
  for (const e of errs.slice(0, 8)) {
    const row = document.createElement('div');
    row.className = 'kv-row';
    const left = document.createElement('div');
    const b = document.createElement('b');
    b.textContent = `${e.host} [${e.phase}] `;
    const sp = document.createElement('span');
    sp.className = 'muted small';
    sp.textContent = e.msg;
    left.append(b, sp);
    row.appendChild(left);
    errList.appendChild(row);
  }
}

async function refreshTelemetry() {
  const report = await sendRuntimeMessage({ type: 'GET_TELEMETRY' });
  if (report) renderTelemetry(report);
}

async function init() {
  config = await storageGet();
  render();
  refreshCacheStats();
  refreshTelemetry();

  $('selLang').addEventListener('change', (e) => { config.language = e.target.value; save(); render(); });
  $('colBg').addEventListener('input', (e) => { config.bgColor = e.target.value; config.preset = 'custom'; $('hexBg').textContent = e.target.value; save(); });
  $('colText').addEventListener('input', (e) => { config.textColor = e.target.value; config.preset = 'custom'; $('hexText').textContent = e.target.value; save(); });
  $('chkSkipCanvas').addEventListener('change', (e) => { config.skipCanvasApps = e.target.checked; save(); });
  $('chkSyncSettings').addEventListener('change', async (e) => {
    config.syncSettings = e.target.checked;
    if (config.syncSettings) {
      // If remote sync already has settings and local is still default, offer nothing disruptive: push current local config cleanly
      const remote = await storageGetRaw('sync');
      if (remote && typeof remote === 'object' && Object.keys(remote).length > 0 && JSON.stringify(mergeConfig(config)) === JSON.stringify(mergeConfig({ ...DEFAULT_CONFIG, syncSettings: true }))) {
        config = mergeConfig({ ...remote, syncSettings: true });
        render();
      }
    }
    save();
  });

  document.querySelectorAll('input[name="sched"]').forEach((r) => {
    r.addEventListener('change', () => {
      config.schedule.mode = r.value;
      save();
      render();
    });
  });
  $('timeStart').addEventListener('change', (e) => { config.schedule.start = e.target.value; save(); });
  $('timeEnd').addEventListener('change', (e) => { config.schedule.end = e.target.value; save(); });

  document.querySelectorAll('input[name="listMode"]').forEach((r) => {
    r.addEventListener('change', () => { config.listMode = r.value; save(); render(); });
  });

  $('formAddSite').addEventListener('submit', (e) => {
    e.preventDefault();
    const h = normalizeHost($('inpHost').value);
    if (!h) return;
    const key = config.listMode === 'include' ? 'includedSites' : 'excludedSites';
    if (!config[key].includes(h)) config[key].push(h);
    $('inpHost').value = '';
    save();
    render();
  });

  $('inpCssHost').addEventListener('change', () => {
    const k = $('inpCssHost').value.trim() || '*';
    $('txtCss').value = config.customCss[k] || '';
  });

  $('btnSaveCss').addEventListener('click', () => {
    const rawKey = $('inpCssHost').value.trim();
    const key = rawKey === '*' ? '*' : normalizeHost(rawKey);
    if (!key) return;
    const val = $('txtCss').value.trim();
    if (val) config.customCss[key] = val;
    else delete config.customCss[key];
    save();
    render();
  });

  $('btnTelRefresh').addEventListener('click', refreshTelemetry);
  $('btnTelCopy').addEventListener('click', async () => {
    const report = lastTelemetryReport || await sendRuntimeMessage({ type: 'GET_TELEMETRY' });
    if (!report) return;
    try {
      await navigator.clipboard.writeText(JSON.stringify(report, null, 2));
      showToast(dict.telCopied || 'Copied');
    } catch {}
  });
  $('btnTelExport').addEventListener('click', async () => {
    const report = lastTelemetryReport || await sendRuntimeMessage({ type: 'GET_TELEMETRY' });
    if (!report) return;
    const blob = new Blob([JSON.stringify(report, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `darklite-telemetry-${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  });
  $('btnTelClear').addEventListener('click', async () => {
    const report = await sendRuntimeMessage({ type: 'CLEAR_TELEMETRY' });
    if (report) renderTelemetry(report);
  });

  $('btnClearCache').addEventListener('click', async () => {
    await sendRuntimeMessage({ type: 'CLEAR_CACHE' });
    refreshCacheStats();
  });

  $('btnExport').addEventListener('click', () => {
    const blob = new Blob([JSON.stringify(config, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'darklite-settings.json';
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  });

  $('btnImport').addEventListener('click', () => $('fileImport').click());
  $('fileImport').addEventListener('change', async (e) => {
    const file = e.target.files && e.target.files[0];
    if (!file) return;
    try {
      const parsed = JSON.parse(await file.text());
      config = mergeConfig(parsed);
      await save();
      render();
    } catch {
      alert('Invalid JSON');
    }
    e.target.value = '';
  });

  $('btnResetAll').addEventListener('click', async () => {
    if (!confirm(dict.resetConfirm)) return;
    config = mergeConfig(DEFAULT_CONFIG);
    await save();
    render();
  });
}

init();
