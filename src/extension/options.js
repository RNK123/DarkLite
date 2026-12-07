// DarkLite full Options page controller.
import { DEFAULT_CONFIG, mergeConfig, normalizeHost } from '../core/config.js';
import { pickLang, applyI18n } from './i18n.js';
import { api, storageGet, storageSet, storageGetRaw, sendRuntimeMessage } from './storage.js';

const $ = (id) => document.getElementById(id);

let config = mergeConfig(DEFAULT_CONFIG);
let dict = {};
let toastTimer = 0;

async function save() {
  await storageSet(config);
  const t = $('toast');
  t.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove('show'), 1400);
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

async function init() {
  config = await storageGet();
  render();
  refreshCacheStats();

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
