// Ultra-light zero-framework DarkLite popup controller.
import { DEFAULT_CONFIG, PRESETS, mergeConfig, normalizeHost, hostMatchesPattern, isCanvasApp } from '../core/config.js';
import { pickLang, applyI18n } from './i18n.js';
import { api, storageGet, storageSet, sendRuntimeMessage, callWebExt } from './storage.js';

let config = mergeConfig(DEFAULT_CONFIG);
let dict = {};
let lang = 'fr';
let activeTab = null;
let currentHost = '';
let tabState = null;
let scope = 'global'; // 'global' | 'site'
let activeTabView = 'main'; // 'main' | 'advanced'
let saveTimer = 0;
let dirtyConfig = false;
let updateState = null;

const $ = (id) => document.getElementById(id);
const SLIDER_BINDINGS = [
  ['sBrightness', 'vBrightness', 'brightness'],
  ['sContrast', 'vContrast', 'contrast'],
  ['sSepia', 'vSepia', 'sepia'],
  ['sGrayscale', 'vGrayscale', 'grayscale'],
  ['sImageDim', 'vImageDim', 'imageDim'],
];

function queryTabState(tabId) {
  return tabId ? callWebExt(api.tabs.sendMessage, api.tabs, null, tabId, { type: 'GET_STATE' }) : Promise.resolve(null);
}

let previewRaf = 0;
let pendingPreviewCfg = null;

function flushPreview() {
  previewRaf = 0;
  if (!pendingPreviewCfg || !activeTab || !activeTab.id) return;
  const cfg = pendingPreviewCfg;
  pendingPreviewCfg = null;
  callWebExt(api.tabs.sendMessage, api.tabs, null, activeTab.id, { type: 'PREVIEW_CONFIG', config: cfg }).then((resp) => {
    if (resp) { tabState = resp; renderStatus(); renderPerf(); }
  }).catch(() => {});
}

function sendPreview(cfg) {
  if (!activeTab || !activeTab.id) return;
  pendingPreviewCfg = cfg;
  if (!previewRaf) {
    previewRaf = typeof requestAnimationFrame === 'function'
      ? requestAnimationFrame(flushPreview)
      : setTimeout(flushPreview, 16);
  }
}

function cancelPreview() {
  if (previewRaf) {
    if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(previewRaf);
    else clearTimeout(previewRaf);
    previewRaf = 0;
  }
  pendingPreviewCfg = null;
}

function flushPendingSave() {
  cancelPreview();
  if (!dirtyConfig) return;
  clearTimeout(saveTimer);
  saveTimer = 0;
  dirtyConfig = false;
  storageSet(config);
}

function scheduleSave(immediate = false) {
  clearTimeout(saveTimer);
  saveTimer = 0;
  if (immediate) {
    cancelPreview();
    dirtyConfig = false;
    storageSet(config);
  } else {
    dirtyConfig = true;
    sendPreview(config);
    saveTimer = setTimeout(() => {
      saveTimer = 0;
      dirtyConfig = false;
      storageSet(config);
    }, 140);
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
  const setSt = (d, t, b, bc = 'site-btn') => {
    dot.className = d; txt.textContent = t; btn.textContent = b; btn.className = bc;
  };

  if (tabState) {
    if (tabState.active) {
      const ms = tabState.metrics ? tabState.metrics.initMs : 0;
      return setSt('dot ok', `${dict.statusActive} · ${ms.toFixed(1)} ms`, dict.btnDisableSite, 'site-btn on');
    }
    if (tabState.status === 'paused-native-dark') return setSt('dot nat', dict.statusNative, dict.btnForceSite);
    if (tabState.reason === 'canvas-app') return setSt('dot warn', dict.statusCanvas, dict.btnForceSite);
    if (tabState.reason === 'schedule-off') return setSt('dot warn', dict.statusSchedule, dict.btnForceSite);
    if (tabState.reason === 'not-included') return setSt('dot', dict.statusNotIncluded, dict.btnEnableSite);
    if (tabState.reason === 'site-excluded') return setSt('dot', dict.statusExcluded, dict.btnEnableSite);
  }

  const isNotIncluded = !isForced && config.listMode === 'include' && !config.includedSites.some((p) => hostMatchesPattern(currentHost, p));
  const isExcluded = isSiteOff || (!isForced && config.listMode === 'exclude' && config.excludedSites.some((p) => hostMatchesPattern(currentHost, p)));
  const isCanvas = !isForced && config.skipCanvasApps && isCanvasApp(currentHost);

  if (isCanvas) setSt('dot warn', dict.statusCanvas, dict.btnForceSite);
  else if (isNotIncluded) setSt('dot', dict.statusNotIncluded, dict.btnEnableSite);
  else if (isExcluded) setSt('dot', dict.statusExcluded, dict.btnEnableSite);
  else setSt('dot warn', dict.statusReadyToInject, dict.btnApplyNow, 'site-btn on');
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
  if ($('chkAutoUpdates')) $('chkAutoUpdates').checked = config.autoCheckUpdates !== false;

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

let bannerNoticeTimer = 0;

function openUpdateUrl() {
  const url = (updateState && (updateState.downloadUrl || updateState.releaseUrl)) || '';
  if (!url) return;
  if (api.tabs && typeof api.tabs.create === 'function') {
    api.tabs.create({ url });
  } else {
    window.open(url, '_blank', 'noopener');
  }
}

function renderUpdateUi(st, { checking = false, showFeedback = false } = {}) {
  if (st) updateState = st;
  const curVer = (st && st.currentVersion)
    || ($('extVersion') && $('extVersion').textContent)
    || '—';
  const hdrBtn = $('btnCheckUpdate');
  const banner = $('updateBanner');
  const bannerText = $('updateBannerText');
  const btnOpen = $('btnUpdateOpen');

  if (hdrBtn) {
    hdrBtn.classList.toggle('spinning', checking);
    hdrBtn.disabled = checking;
    hdrBtn.classList.toggle('has-update', !!(st && st.hasUpdate && !checking));
  }
  if (checking || !banner) return;

  clearTimeout(bannerNoticeTimer);
  const hasUpd = !!(st && st.hasUpdate && st.latestVersion);

  if (hasUpd && (showFeedback || st.dismissedVersion !== st.latestVersion)) {
    banner.className = 'update-banner';
    bannerText.textContent = `${dict.updateAvailShort} · v${st.latestVersion}`;
    if (btnOpen) btnOpen.classList.remove('hidden');
  } else if (showFeedback && st && st.error) {
    banner.className = 'update-banner err';
    bannerText.textContent = st.error === 'rate_limit'
      ? dict.updErrRateLimit
      : (st.error === 'no_release' ? dict.updErrNoRelease : dict.updErrNetwork);
    if (btnOpen) btnOpen.classList.add('hidden');
    bannerNoticeTimer = setTimeout(() => banner.classList.add('hidden'), 4000);
  } else if (showFeedback) {
    banner.className = 'update-banner ok';
    bannerText.textContent = `${dict.updateUpToDateShort} · v${curVer}`;
    if (btnOpen) btnOpen.classList.add('hidden');
    bannerNoticeTimer = setTimeout(() => banner.classList.add('hidden'), 3200);
  } else {
    banner.classList.add('hidden');
  }
}

async function checkUpdateBanner() {
  const st = await sendRuntimeMessage({ type: 'GET_UPDATE_STATE' });
  renderUpdateUi(st || null, { checking: false, showFeedback: false });
}

async function runManualUpdateCheck() {
  renderUpdateUi(updateState, { checking: true });
  const st = await sendRuntimeMessage({ type: 'CHECK_UPDATES', force: true });
  renderUpdateUi(st || updateState, { checking: false, showFeedback: true });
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
  const tabStatePromise = refreshTabState();

  const deferAfterPaint = (fn) => {
    if (typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(() => setTimeout(fn, 0));
    } else {
      setTimeout(fn, 0);
    }
  };
  deferAfterPaint(() => {
    checkHostPermission();
    checkUpdateBanner();
  });

  window.addEventListener('pagehide', flushPendingSave);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') flushPendingSave();
  });

  // Wire listeners before awaiting tab state so controls respond immediately
  if ($('btnCaptureBug')) {
    deferAfterPaint(() => {
      sendRuntimeMessage({ type: 'GET_BUG_INBOX' }).then((inbox) => {
        const n = inbox && Array.isArray(inbox.items) ? inbox.items.length : 0;
        if (n > 0) {
          $('btnCaptureBug').classList.add('has-bugs');
          $('btnCaptureBug').setAttribute('data-bug-count', n > 9 ? '9+' : String(n));
        }
      }).catch(() => {});
    });
    $('btnCaptureBug').addEventListener('click', async () => {
      if (!activeTab || !activeTab.id || !currentHost) return;
      await sendRuntimeMessage({ type: 'START_BUG_CAPTURE', tabId: activeTab.id });
      window.close();
    });
  }
  $('btnAudit').addEventListener('click', async () => {
    if (!activeTab || !activeTab.id || !currentHost) return;
    await sendRuntimeMessage({ type: 'RUN_VISUAL_AUDIT', tabId: activeTab.id });
    window.close();
  });
  $('btnOptions').addEventListener('click', () => api.runtime.openOptionsPage());

  if ($('btnCheckUpdate')) {
    $('btnCheckUpdate').addEventListener('click', runManualUpdateCheck);
  }
  if ($('btnUpdateOpen')) {
    $('btnUpdateOpen').addEventListener('click', openUpdateUrl);
  }
  if ($('btnUpdateDismiss')) {
    $('btnUpdateDismiss').addEventListener('click', async () => {
      $('updateBanner').classList.add('hidden');
      if (updateState && updateState.latestVersion) {
        await sendRuntimeMessage({ type: 'DISMISS_UPDATE', version: updateState.latestVersion });
      }
    });
  }

  $('toggleGlobal').addEventListener('change', async (e) => {
    config.enabled = e.target.checked;
    if (!config.enabled && tabState) {
      tabState = { ...tabState, active: false, status: 'disabled', reason: 'global-off' };
    } else if (config.enabled && tabState && tabState.reason === 'global-off') {
      tabState = { ...tabState, active: true, status: 'active', reason: 'active' };
    }
    renderControls();
    renderStatus();
    await storageSet(config);
    if (config.enabled && activeTab && activeTab.id && !tabState) {
      await sendRuntimeMessage({ type: 'INJECT_TAB', tabId: activeTab.id });
      setTimeout(refreshTabState, 120);
    }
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
      if (tabState) tabState = { ...tabState, active: true, status: 'active', reason: 'forced' };
    } else if (tabState && tabState.active) {
      if (config.listMode === 'include') {
        config.includedSites = config.includedSites.filter((p) => !hostMatchesPattern(currentHost, p));
        if (config.siteOverrides[currentHost]) delete config.siteOverrides[currentHost].enabled;
        tabState = { ...tabState, active: false, status: 'disabled', reason: 'not-included' };
      } else {
        if (config.siteOverrides[currentHost] && config.siteOverrides[currentHost].enabled === true) {
          delete config.siteOverrides[currentHost].enabled;
        }
        if (!config.excludedSites.some((p) => hostMatchesPattern(currentHost, p))) {
          config.excludedSites.push(currentHost);
        }
        tabState = { ...tabState, active: false, status: 'disabled', reason: 'site-excluded' };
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
      if (tabState) tabState = { ...tabState, active: true, status: 'active', reason: 'active' };
    }

    renderControls();
    renderStatus();
    await storageSet(config);
    if (needsInject && activeTab && activeTab.id) {
      await sendRuntimeMessage({ type: 'INJECT_TAB', tabId: activeTab.id });
      setTimeout(refreshTabState, 120);
    }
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

  for (const [elId, hexId, key] of [['pColBg', 'pHexBg', 'bgColor'], ['pColText', 'pHexText', 'textColor']]) {
    $(elId).addEventListener('input', (e) => {
      const target = getTargetObj();
      target[key] = e.target.value;
      target.preset = 'custom';
      $(hexId).textContent = e.target.value;
      $('presetsGrid').querySelectorAll('.preset-chip').forEach((el) => el.classList.remove('active'));
      scheduleSave(false);
    });
  }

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
  if ($('chkAutoUpdates')) {
    $('chkAutoUpdates').addEventListener('change', (e) => {
      config.autoCheckUpdates = e.target.checked;
      scheduleSave(true);
    });
  }
  await tabStatePromise;
}

init();
