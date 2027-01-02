// Background SW lifecycle, schedule alarm (cached in RAM), badge memoization, and storage sync.
import { mergeConfig, isScheduleActive } from '../core/config.js';
import {
  MENU_TOGGLE_SITE,
  MENU_TOGGLE_ELEMENT,
  MENU_CAPTURE_BUG,
  isValidTabIdLocal as isValidTabId,
  isInjectableTabUrl,
  injectTab,
  hotInjectMatchingTabs,
  execTabScript,
  syncContextMenus,
  toggleSiteForTab,
} from './bg-sync.js';
import {
  api,
  STORAGE_KEY,
  storageGet,
  storageGetRaw,
  storageSet,
  storageSetLocalOnly,
  pickLang,
  canonicalJson,
  shallowEqualObject,
  shallowEqualSchedule,
} from './storage.js';
import /*@lazy*/ { trackConfigUserSignals, flushTelemetryNow } from './bg-telemetry.js';
import /*@lazy*/ { checkForUpdates, syncUpdateAlarm, UPDATE_ALARM_NAME } from './bg-updater.js';
import /*@lazy*/ { pruneBugInboxOnUpdate } from './bg-bugs.js';
import { purgeLegacyPersistCaches } from './bg-cache.js';
import {
  SCRIPT_ID_EARLY,
  SCRIPT_ID_HOOK,
  SCRIPT_ID_CONTENT,
  scriptRulesInputChanged,
  syncContentScripts,
} from './bg-content-scripts.js';

const ALARM_NAME = 'darklite_schedule_tick';

let cachedSchedule = null; // null = unknown (read storage once); object = cached cfg.schedule
let lastScheduleActive = null;
const tabBadgeCache = new Map(); // tabId -> `${text}\0${color}`

function safeSwallowPromise(p) {
  if (p && typeof p.then === 'function') p.then(undefined, () => {});
}

// ---- Toolbar Badge Memoization ----

export function updateTabBadge(tabId, state, actionApi = api && api.action) {
  if (!isValidTabId(tabId) || !actionApi) return false;
  const isCanvas = !!(state && state.reason === 'canvas-app');
  const text = isCanvas ? 'CAN' : '';
  const color = isCanvas ? '#475569' : '';
  const sig = `${text}\0${color}`;
  if (tabBadgeCache.get(tabId) === sig) return false;
  tabBadgeCache.set(tabId, sig);
  try {
    safeSwallowPromise(actionApi.setBadgeText({ tabId, text }));
    if (isCanvas && typeof actionApi.setBadgeBackgroundColor === 'function') {
      safeSwallowPromise(actionApi.setBadgeBackgroundColor({ tabId, color }));
    }
    return true;
  } catch {
    return false;
  }
}

export function clearTabBadgeCache(tabId) {
  if (tabId === undefined) tabBadgeCache.clear();
  else tabBadgeCache.delete(tabId);
}

// ---- Schedule Alarm ----

async function syncScheduleAlarm(cfg) {
  cachedSchedule = cfg && cfg.schedule ? { ...cfg.schedule } : { mode: 'off', start: '20:00', end: '07:00' };
  lastScheduleActive = cachedSchedule.mode === 'time' ? isScheduleActive(cachedSchedule) : null;
  if (!api.alarms) return;
  if (cachedSchedule.mode === 'time') {
    api.alarms.create(ALARM_NAME, { periodInMinutes: 1 });
  } else {
    try { await api.alarms.clear(ALARM_NAME); } catch {}
  }
}

export async function initBackground(hotInject = false) {
  const cfg = await storageGet();
  await syncScheduleAlarm(cfg);
  await syncUpdateAlarm(cfg);
  await syncContentScripts(cfg);
  syncContextMenus(cfg);
  if (hotInject) {
    await hotInjectMatchingTabs(cfg);
  }
}

function configDiffersFromRaw(raw, merged) {
  if (!raw || typeof raw !== 'object') return true;
  const keys = Object.keys(merged);
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i];
    if (!Object.prototype.hasOwnProperty.call(raw, k)) return true;
    const rv = raw[k];
    const mv = merged[k];
    if (rv === mv) continue;
    if (typeof mv !== 'object' || mv === null) return true;
    if (canonicalJson(rv) !== canonicalJson(mv)) return true;
  }
  return false;
}

export function registerLifecycleListeners() {
  if (api.tabs && api.tabs.onRemoved) {
    api.tabs.onRemoved.addListener((tabId) => {
      tabBadgeCache.delete(tabId);
    });
  }

  if (api.tabs && api.tabs.onUpdated) {
    api.tabs.onUpdated.addListener((tabId, changeInfo) => {
      if (changeInfo && (changeInfo.status === 'loading' || changeInfo.url)) {
        tabBadgeCache.delete(tabId);
      }
    });
  }

  if (api.contextMenus && api.contextMenus.onClicked) {
    api.contextMenus.onClicked.addListener(async (info, tab) => {
      try {
        if (!tab || !isValidTabId(tab.id)) return;
        if (info.menuItemId === MENU_TOGGLE_SITE) {
          await toggleSiteForTab(tab);
          return;
        }
        if (info.menuItemId === MENU_CAPTURE_BUG) {
          execTabScript(tab.id, 'bug-capture.js');
          return;
        }
        if (info.menuItemId === MENU_TOGGLE_ELEMENT) {
          const opts = typeof info.frameId === 'number' && Number.isInteger(info.frameId) && info.frameId >= 0
            ? { frameId: info.frameId }
            : undefined;
          try {
            await api.tabs.sendMessage(tab.id, { type: 'TOGGLE_CONTEXT_ELEMENT', srcUrl: info.srcUrl || '' }, opts);
          } catch {
            // Content script wasn't injected yet -> inject and notify
            if (isInjectableTabUrl(tab.url)) {
              await injectTab(tab.id);
              try {
                await api.tabs.sendMessage(tab.id, { type: 'TOGGLE_CONTEXT_ELEMENT', srcUrl: info.srcUrl || '' }, opts);
              } catch {}
            }
          }
        }
      } catch {}
    });
  }

  api.runtime.onInstalled.addListener(async (details) => {
    if (details && details.reason === 'update') {
      await purgeLegacyPersistCaches();
      await pruneBugInboxOnUpdate();
    }
    const raw = await storageGetRaw('local');
    const cfg = mergeConfig(raw);
    if (configDiffersFromRaw(raw, cfg)) {
      await storageSetLocalOnly(cfg);
    }
    await syncScheduleAlarm(cfg);
    await syncUpdateAlarm(cfg);
    await syncContentScripts(cfg, false);
    syncContextMenus(cfg);
    await hotInjectMatchingTabs(cfg);
  });

  if (api.runtime.onStartup) {
    api.runtime.onStartup.addListener(() => {
      initBackground(false);
    });
  }

  if (api.permissions && api.permissions.onAdded) {
    api.permissions.onAdded.addListener(async () => {
      const cfg = await storageGet();
      await syncContentScripts(cfg, true);
      await hotInjectMatchingTabs(cfg);
    });
  }

  // On Service Worker wakeups, avoid redundant updateContentScripts / contextMenus.removeAll churn:
  // only run full init if our 3 dynamic scripts aren't already registered.
  (async () => {
    try {
      if (api.scripting && typeof api.scripting.getRegisteredContentScripts === 'function') {
        const cur = await api.scripting.getRegisteredContentScripts({ ids: [SCRIPT_ID_EARLY, SCRIPT_ID_HOOK, SCRIPT_ID_CONTENT] });
        if (cur && cur.length === 3) return;
      }
    } catch {}
    initBackground(false);
  })();

  api.storage.onChanged.addListener(async (changes, area) => {
    if (!changes[STORAGE_KEY]) return;

    if (area === 'sync') {
      const localCfg = await storageGet('local');
      if (!localCfg.syncSettings) return;
      const remoteCfg = mergeConfig(changes[STORAGE_KEY].newValue);
      remoteCfg.syncSettings = true;
      if (!shallowEqualObject(remoteCfg, localCfg) && canonicalJson(remoteCfg) !== canonicalJson(localCfg)) {
        await storageSetLocalOnly(remoteCfg);
      }
      return;
    }

    if (area === 'local') {
      const prev = mergeConfig(changes[STORAGE_KEY].oldValue);
      const next = mergeConfig(changes[STORAGE_KEY].newValue);
      if (!shallowEqualSchedule(prev.schedule, next.schedule)) {
        syncScheduleAlarm(next);
      }
      if ((prev.autoCheckUpdates !== false) !== (next.autoCheckUpdates !== false)) {
        syncUpdateAlarm(next);
      }
      if (scriptRulesInputChanged(prev, next)) {
        await syncContentScripts(next);
      }
      if (pickLang(prev.language) !== pickLang(next.language)) {
        syncContextMenus(next);
      }
      trackConfigUserSignals(prev, next);
      // If DarkLite was just turned ON globally, hot-inject open matching tabs immediately
      if (!prev.enabled && next.enabled) {
        await hotInjectMatchingTabs(next);
      }
    }
  });

  if (api.alarms) {
    api.alarms.onAlarm.addListener(async (alarm) => {
      if (alarm.name === UPDATE_ALARM_NAME) {
        const cfg = await storageGet();
        if (cfg.autoCheckUpdates !== false) {
          await checkForUpdates({ force: false });
        }
        return;
      }
      if (alarm.name !== ALARM_NAME) return;
      try {
        let sched = cachedSchedule;
        if (!sched) {
          const cfg = await storageGet();
          sched = cfg.schedule ? { ...cfg.schedule } : { mode: 'off' };
          cachedSchedule = sched;
        }
        if (!sched || sched.mode !== 'time') { lastScheduleActive = null; return; }
        const active = isScheduleActive(sched);
        if (lastScheduleActive !== null && active === lastScheduleActive) return;
        lastScheduleActive = active;
        const tabs = await api.tabs.query({});
        for (const tab of tabs) {
          if (tab.discarded) continue;
          if (isValidTabId(tab.id) && tab.url && /^https?:|^file:/i.test(tab.url)) {
            try { safeSwallowPromise(api.tabs.sendMessage(tab.id, { type: 'RECHECK_SCHEDULE' })); } catch {}
          }
        }
      } catch {}
    });
  }

  if (api.commands) {
    api.commands.onCommand.addListener(async (command) => {
      const cfg = await storageGet();
      if (command === 'toggle-global') {
        cfg.enabled = !cfg.enabled;
        await storageSet(cfg);
        return;
      }
      if (command === 'toggle-site' || command === 'capture-bug') {
        try {
          const tabs = await api.tabs.query({ active: true, currentWindow: true });
          const tab = tabs && tabs[0];
          if (!tab) return;
          if (command === 'toggle-site') await toggleSiteForTab(tab);
          else if (isValidTabId(tab.id)) execTabScript(tab.id, 'bug-capture.js');
        } catch {}
      }
    });
  }

  api.runtime?.onSuspend?.addListener?.(() => { flushTelemetryNow().catch(() => {}); });
}
