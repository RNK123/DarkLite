// Ultra-light zero-framework DarkLite popup controller.
import { DEFAULT_CONFIG, PRESETS, mergeConfig, normalizeHost, hostMatchesPattern } from '../core/config.js';
import { isCanvasApp } from '../core/site-rules.js';
import { pickLang, applyI18n } from './i18n.js';
import { api, storageGet, storageSet, sendRuntimeMessage } from './storage.js';

let config = mergeConfig(DEFAULT_CONFIG);
let dict = {};
let lang = 'fr';
let activeTab = null;
let currentHost = '';
let tabState = null;
let scope = 'global'; // 'global' | 'site'
let activeTabView = 'main'; // 'main' | 'advanced'
let saveTimer = 0;

const $ = (id) => document.getElementById(id);
const SLIDER_BINDINGS = [
  ['sBrightness', 'vBrightness', 'brightness'],
  ['sContrast', 'vContrast', 'contrast'],
  ['sSepia', 'vSepia', 'sepia'],
  ['sGrayscale', 'vGrayscale', 'grayscale'],
  ['sImageDim', 'vImageDim', 'imageDim'],
];

function queryTabState(tabId) {
  return new Promise((resolve) => {
    if (!tabId) return resolve(null);
    try {
      const p = api.tabs.sendMessage(tabId, { type: 'GET_STATE' }, (resp) => {
        if (api.runtime.lastError) resolve(null);
        else resolve(resp || null);
      });
      if (p && typeof p.then === 'function') p.then(resolve, () => resolve(null));
    } catch {
      resolve(null);
    }
  });
}

function sendPreview(cfg) {
  if (!activeTab || !activeTab.id) return;
  try {
    const p = api.tabs.sendMessage(activeTab.id, { type: 'PREVIEW_CONFIG', config: cfg }, (resp) => {
      if (!api.runtime.lastError && resp) {
        tabState = resp;
        renderStatus();
        renderPerf();
      }
    });
    if (p && typeof p.then === 'function') {
      p.then((resp) => {
        if (resp) { tabState = resp; renderStatus(); renderPerf(); }
      }, () => {});
    }
  } catch {}
}

function scheduleSave(immediate = false) {
  clearTimeout(saveTimer);
  if (immediate) {
    storageSet(config).then(() => setTimeout(refreshTabState, 80));
  } else {
    sendPreview(config);
    saveTimer = setTimeout(() => storageSet(config), 140);
  }
}

async function refreshTabState() {
  if (activeTab && activeTab.id) {
    const st = await queryTabState(activeTab.id);
    if (st) tabState = st;
  }
  renderStatus();
  renderPerf();
}

function getTargetObj() {
  if (scope === 'site' && currentHost) {
    if (!config.siteOverrides[currentHost]) {
      config.siteOverrides[currentHost] = {};
    }
    return config.siteOverrides[currentHost];
  }
  return config;
}

function getEffectiveValue(key) {
  if (scope === 'site' && currentHost && config.siteOverrides[currentHost] && config.siteOverrides[currentHost][key] !== undefined) {
    return config.siteOverrides[currentHost][key];
  }
  return config[key];
}

function getQuickCssKey() {
  return (scope === 'site' && currentHost && currentHost !== 'local-file') ? currentHost : '*';
}

function buildPresets() {
  const grid = $('presetsGrid');
  grid.replaceChildren();
  for (const p of Object.values(PRESETS)) {
    const btn = document.createElement('button');
    btn.className = 'preset-chip';
    btn.dataset.preset = p.id;
    const sw = document.createElement('span');
    sw.className = 'swatch';
    sw.style.backgroundColor = p.bgColor;
    sw.style.color = p.textColor;
    sw.textContent = 'Aa';
    const lbl = document.createElement('span');
    lbl.textContent = lang === 'en' ? p.labelEn : p.labelFr;
    btn.append(sw, lbl);
    btn.addEventListener('click', () => {
      const target = getTargetObj();
      target.preset = p.id;
      target.bgColor = p.bgColor;
      target.textColor = p.textColor;
      target.brightness = p.brightness;
      target.contrast = p.contrast;
      target.sepia = p.sepia;
      target.grayscale = p.grayscale;
      renderControls();
      scheduleSave(true);
    });
    grid.appendChild(btn);
  }
}

function renderStatus() {
  const hostEl = $('siteHost');
  const dot = $('statusDot');
  const txt = $('statusText');
  const btn = $('btnToggleSite');

  if (!currentHost) {
    hostEl.textContent = dict.internalPage;
    dot.className = 'dot';
    txt.textContent = dict.statusUnavailable;
    btn.textContent = '—';
    btn.disabled = true;
    btn.className = 'site-btn';
    $('scopeSite').disabled = true;
    return;
  }

  hostEl.textContent = currentHost;
  $('scopeSite').disabled = false;

  const ov = config.siteOverrides[currentHost];
  const isForced = ov && ov.enabled === true;
  const isSiteOff = ov && ov.enabled === false;

  if (!config.enabled) {
    dot.className = 'dot';
    txt.textContent = dict.globalOff;
    btn.textContent = dict.globalOff;
    btn.disabled = true;
    btn.className = 'site-btn';
    return;
  }

  btn.disabled = false;

  if (tabState) {
    if (tabState.active) {
      dot.className = 'dot ok';
      const ms = tabState.metrics ? tabState.metrics.initMs : 0;
      txt.textContent = `${dict.statusActive} · ${ms.toFixed(1)} ms`;
      btn.textContent = dict.btnDisableSite;
      btn.className = 'site-btn on';
      return;
    }
    if (tabState.status === 'paused-native-dark') {
      dot.className = 'dot nat';
      txt.textContent = dict.statusNative;
      btn.textContent = dict.btnForceSite;
      btn.className = 'site-btn';
      return;
    }
    if (tabState.reason === 'canvas-app') {
      dot.className = 'dot warn';
      txt.textContent = dict.statusCanvas;
      btn.textContent = dict.btnForceSite;
      btn.className = 'site-btn';
      return;
    }
    if (tabState.reason === 'schedule-off') {
      dot.className = 'dot warn';
      txt.textContent = dict.statusSchedule;
      btn.textContent = dict.btnForceSite;
      btn.className = 'site-btn';
      return;
    }
    if (tabState.reason === 'not-included') {
      dot.className = 'dot';
      txt.textContent = dict.statusNotIncluded;
      btn.textContent = dict.btnEnableSite;
      btn.className = 'site-btn';
      return;
    }
    if (tabState.reason === 'site-excluded') {
      dot.className = 'dot';
      txt.textContent = dict.statusExcluded;
      btn.textContent = dict.btnEnableSite;
      btn.className = 'site-btn';
      return;
    }
  }

  // Fallback when content script is not loaded in this tab (e.g. excluded via dynamic scripting, canvas app, or pre-install tab)
  const isNotIncluded = !isForced && config.listMode === 'include' && !config.includedSites.some((p) => hostMatchesPattern(currentHost, p));
  const isExcluded = isSiteOff || (!isForced && config.listMode === 'exclude' && config.excludedSites.some((p) => hostMatchesPattern(currentHost, p)));
  const isCanvas = !isForced && config.skipCanvasApps && isCanvasApp(currentHost);

  if (isCanvas) {
    dot.className = 'dot warn';
    txt.textContent = dict.statusCanvas;
    btn.textContent = dict.btnForceSite;
    btn.className = 'site-btn';
  } else if (isNotIncluded) {
    dot.className = 'dot';
    txt.textContent = dict.statusNotIncluded;
    btn.textContent = dict.btnEnableSite;
    btn.className = 'site-btn';
  } else if (isExcluded) {
    dot.className = 'dot';
    txt.textContent = dict.statusExcluded;
    btn.textContent = dict.btnEnableSite;
    btn.className = 'site-btn';
  } else {
    dot.className = 'dot warn';
    txt.textContent = dict.statusReadyToInject;
    btn.textContent = dict.btnApplyNow;
    btn.className = 'site-btn on';
  }
}

function renderControls() {
  $('toggleGlobal').checked = !!config.enabled;
  $('controlsArea').classList.toggle('dimmed', !config.enabled);

  $('scopeGlobal').classList.toggle('active', scope === 'global');
  $('scopeSite').classList.toggle('active', scope === 'site');

  const mode = getEffectiveValue('mode') || 'dynamic';
  $('modeDynamic').classList.toggle('active', mode === 'dynamic');
  $('modeFilter').classList.toggle('active', mode === 'filter');

  const curPreset = getEffectiveValue('preset') || 'default';
  $('presetsGrid').querySelectorAll('.preset-chip').forEach((el) => {
    el.classList.toggle('active', el.dataset.preset === curPreset);
  });

  for (const [sid, vid, key] of SLIDER_BINDINGS) {
    const val = getEffectiveValue(key) ?? DEFAULT_CONFIG[key];
    $(sid).value = val;
    $(vid).textContent = `${val}%`;
  }

  $('chkAutoDetect').checked = !!getEffectiveValue('autoDetectDark');
  $('chkSmartIcons').checked = !!getEffectiveValue('smartIcons');

  // Custom colors & quick CSS drawer
  const bgVal = getEffectiveValue('bgColor') || DEFAULT_CONFIG.bgColor;
  const fgVal = getEffectiveValue('textColor') || DEFAULT_CONFIG.textColor;
  $('pColBg').value = bgVal;
  $('pHexBg').textContent = bgVal;
  $('pColText').value = fgVal;
  $('pHexText').textContent = fgVal;

  const cssKey = getQuickCssKey();
  $('quickCssTarget').textContent = `CSS (${cssKey})`;
  $('txtQuickCss').value = (config.customCss && config.customCss[cssKey]) || '';
}

function fmtBytes(b) {
  if (b < 1024) return `${b} o`;
  return `${(b / 1024).toFixed(1)} Ko`;
}

function setTabView(view) {
  activeTabView = view === 'advanced' ? 'advanced' : 'main';
  const isMain = activeTabView === 'main';
  $('tabMain').classList.toggle('active', isMain);
  $('tabMain').setAttribute('aria-selected', String(isMain));
  $('tabAdvanced').classList.toggle('active', !isMain);
  $('tabAdvanced').setAttribute('aria-selected', String(!isMain));
  $('panelMain').classList.toggle('hidden', !isMain);
  $('panelAdvanced').classList.toggle('hidden', isMain);
}

function renderPerf() {
  const sum = $('perfSummary');
  const grid = $('perfGrid');
  if (!tabState || !tabState.metrics) {
    sum.textContent = `⚡ ${dict.perfTitle} : —`;
    grid.replaceChildren();
    return;
  }
  const m = tabState.metrics;
  const ms = (m.lastUpdateMs || m.initMs || 0).toFixed(1);
  sum.textContent = `⚡ ${ms} ms · ${m.rulesRewritten}/${m.rulesScanned} ${dict.rules} · ${fmtBytes(m.deltaBytes)}`;

  const rows = [
    [dict.sheets, `${m.sheetsTotal} (${m.sheetsCached} ${dict.cached})`],
    [dict.vars, `${m.varsMapped}`],
    [dict.shadows, `${m.shadowRoots}`],
    [dict.inline, `${m.inlineTouched} · ${m.iconsInverted} ${dict.icons}`],
  ];
  const frag = document.createDocumentFragment();
  for (const [k, v] of rows) {
    const item = document.createElement('div');
    item.className = 'perf-item';
    const sp = document.createElement('span');
    sp.textContent = k;
    const b = document.createElement('b');
    b.textContent = v;
    item.append(sp, b);
    frag.appendChild(item);
  }
  grid.replaceChildren(frag);
}

async function checkHostPermission() {
  if (!api.permissions || !api.permissions.contains) return;
  try {
    const has = await api.permissions.contains({ origins: ['<all_urls>'] });
    if (!has) {
      $('permBanner').classList.remove('hidden');
      $('btnGrantPerm').addEventListener('click', async () => {
        const granted = await api.permissions.request({ origins: ['<all_urls>'] });
        if (granted) {
          $('permBanner').classList.add('hidden');
          setTimeout(refreshTabState, 160);
        }
      });
    }
  } catch {}
}

async function init() {
  // Display live manifest version (never stale!)
  try {
    const mf = api.runtime && api.runtime.getManifest && api.runtime.getManifest();
    if (mf && mf.version && $('extVersion')) $('extVersion').textContent = mf.version;
  } catch {}

  config = await storageGet();
  lang = pickLang(config.language);
  dict = applyI18n(document, lang);

  try {
    const tabs = await api.tabs.query({ active: true, currentWindow: true });
    activeTab = tabs && tabs[0];
    if (activeTab && activeTab.url && /^(?:https?|file):/i.test(activeTab.url)) {
      currentHost = activeTab.url.startsWith('file:') ? 'local-file' : normalizeHost(activeTab.url);
    }
  } catch {}

  if (currentHost && config.siteOverrides[currentHost] && Object.keys(config.siteOverrides[currentHost]).some((k) => k !== 'enabled')) {
    scope = 'site';
  }

  buildPresets();
  renderControls();
  await refreshTabState();
  checkHostPermission();

  // Wire listeners
  $('btnAudit').addEventListener('click', async () => {
    if (!activeTab || !activeTab.id || !currentHost) return;
    await sendRuntimeMessage({ type: 'RUN_VISUAL_AUDIT', tabId: activeTab.id });
    window.close();
  });
  $('btnOptions').addEventListener('click', () => api.runtime.openOptionsPage());

  $('toggleGlobal').addEventListener('change', async (e) => {
    config.enabled = e.target.checked;
    renderControls();
    renderStatus();
    await storageSet(config);
    if (config.enabled && activeTab && activeTab.id && !tabState) {
      await sendRuntimeMessage({ type: 'INJECT_TAB', tabId: activeTab.id });
    }
    setTimeout(refreshTabState, 120);
  });

  $('btnToggleSite').addEventListener('click', async () => {
    if (!currentHost || !config.enabled) return;

    const ov = config.siteOverrides[currentHost];
    const isForced = ov && ov.enabled === true;
    const isSiteOff = ov && ov.enabled === false;
    const isNotIncluded = !isForced && config.listMode === 'include' && !config.includedSites.some((p) => hostMatchesPattern(currentHost, p));
    const isExcluded = isSiteOff || (!isForced && config.listMode === 'exclude' && config.excludedSites.some((p) => hostMatchesPattern(currentHost, p)));
    const isCanvas = !isForced && config.skipCanvasApps && isCanvasApp(currentHost);

    // Tab had no content script yet, and site is already supposed to be active -> hot-inject immediately!
    if (!tabState && !isExcluded && !isNotIncluded && !isCanvas) {
      if (activeTab && activeTab.id) {
        await sendRuntimeMessage({ type: 'INJECT_TAB', tabId: activeTab.id });
        setTimeout(refreshTabState, 140);
      }
      return;
    }

    let needsInject = false;
    const isPausedNative = (tabState && (tabState.status === 'paused-native-dark' || tabState.reason === 'canvas-app' || tabState.reason === 'schedule-off')) || isCanvas;
    if (isPausedNative) {
      config.siteOverrides[currentHost] = { ...(config.siteOverrides[currentHost] || {}), enabled: true };
      needsInject = !tabState;
    } else if (tabState && tabState.active) {
      if (config.listMode === 'include') {
        config.includedSites = config.includedSites.filter((p) => !hostMatchesPattern(currentHost, p));
        if (config.siteOverrides[currentHost]) delete config.siteOverrides[currentHost].enabled;
      } else {
        if (config.siteOverrides[currentHost] && config.siteOverrides[currentHost].enabled === true) {
          delete config.siteOverrides[currentHost].enabled;
        }
        if (!config.excludedSites.some((p) => hostMatchesPattern(currentHost, p))) {
          config.excludedSites.push(currentHost);
        }
      }
    } else {
      // Currently disabled/excluded -> re-enable cleanly and hot-inject if needed
      config.excludedSites = config.excludedSites.filter((p) => !hostMatchesPattern(currentHost, p));
      if (config.siteOverrides[currentHost] && config.siteOverrides[currentHost].enabled === false) {
        delete config.siteOverrides[currentHost].enabled;
      }
      if (config.listMode === 'include' && !config.includedSites.some((p) => hostMatchesPattern(currentHost, p))) {
        config.includedSites.push(currentHost);
      }
      needsInject = !tabState;
    }

    await storageSet(config);
    renderControls();
    if (needsInject && activeTab && activeTab.id) {
      await sendRuntimeMessage({ type: 'INJECT_TAB', tabId: activeTab.id });
    }
    setTimeout(refreshTabState, 120);
  });

  $('tabMain').addEventListener('click', () => setTabView('main'));
  $('tabAdvanced').addEventListener('click', () => setTabView('advanced'));

  $('scopeGlobal').addEventListener('click', () => { scope = 'global'; renderControls(); });
  $('scopeSite').addEventListener('click', () => { if (!currentHost) return; scope = 'site'; renderControls(); });

  for (const btn of [$('modeDynamic'), $('modeFilter')]) {
    btn.addEventListener('click', () => {
      getTargetObj().mode = btn.dataset.mode;
      renderControls();
      scheduleSave(true);
    });
  }

  for (const [sid, vid, key] of SLIDER_BINDINGS) {
    $(sid).addEventListener('input', (e) => {
      const val = Number(e.target.value);
      $(vid).textContent = `${val}%`;
      getTargetObj()[key] = val;
      scheduleSave(false);
    });
  }

  $('pColBg').addEventListener('input', (e) => {
    const target = getTargetObj();
    target.bgColor = e.target.value;
    target.preset = 'custom';
    $('pHexBg').textContent = e.target.value;
    $('presetsGrid').querySelectorAll('.preset-chip').forEach((el) => el.classList.remove('active'));
    scheduleSave(false);
  });

  $('pColText').addEventListener('input', (e) => {
    const target = getTargetObj();
    target.textColor = e.target.value;
    target.preset = 'custom';
    $('pHexText').textContent = e.target.value;
    $('presetsGrid').querySelectorAll('.preset-chip').forEach((el) => el.classList.remove('active'));
    scheduleSave(false);
  });

  $('btnQuickCssApply').addEventListener('click', () => {
    const key = getQuickCssKey();
    const val = $('txtQuickCss').value.trim();
    if (val) config.customCss[key] = val;
    else delete config.customCss[key];
    scheduleSave(true);
    const btn = $('btnQuickCssApply');
    btn.textContent = dict.quickCssSaved;
    setTimeout(() => { btn.textContent = dict.quickCssApply; }, 1100);
  });

  $('btnReset').addEventListener('click', () => {
    if (scope === 'site' && currentHost) {
      const en = config.siteOverrides[currentHost]?.enabled;
      if (typeof en === 'boolean') config.siteOverrides[currentHost] = { enabled: en };
      else delete config.siteOverrides[currentHost];
    } else {
      const p = PRESETS.default;
      config.preset = p.id;
      config.bgColor = p.bgColor;
      config.textColor = p.textColor;
      config.brightness = p.brightness;
      config.contrast = p.contrast;
      config.sepia = p.sepia;
      config.grayscale = p.grayscale;
      config.imageDim = 100;
    }
    renderControls();
    scheduleSave(true);
  });

  $('chkAutoDetect').addEventListener('change', (e) => {
    getTargetObj().autoDetectDark = e.target.checked;
    scheduleSave(true);
  });
  $('chkSmartIcons').addEventListener('change', (e) => {
    getTargetObj().smartIcons = e.target.checked;
    scheduleSave(true);
  });
}

init();
