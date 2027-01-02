// Tab injection, context menu, and site-toggle helpers extracted from background.js.

import { normalizeHost, hostMatchesPattern } from '../core/config.js';
import { resolveSiteState } from '../core/site-rules.js';
import { api, storageGet, storageSet, pickLang } from './storage.js';

export const MENU_TOGGLE_SITE = 'darklite-toggle-site';
export const MENU_TOGGLE_ELEMENT = 'darklite-toggle-element';
export const MENU_CAPTURE_BUG = 'darklite-capture-bug';

let lastMenuLang = '';

const HOT_INJECT_CONCURRENCY = 4;

export function isValidTabIdLocal(tabId) {
  return typeof tabId === 'number' && Number.isInteger(tabId) && tabId > 0;
}

export function isInjectableTabUrl(url) {
  if (!url || typeof url !== 'string') return false;
  if (!/^https?:\/\//i.test(url)) return false;
  // Never attempt injection on browser extension stores
  if (/^https?:\/\/(?:chrome\.google\.com\/webstore|chromewebstore\.google\.com|addons\.mozilla\.org|microsoftedge\.microsoft\.com\/addons)\b/i.test(url)) {
    return false;
  }
  return true;
}

export async function injectTab(tabId) {
  if (!isValidTabIdLocal(tabId) || !api.scripting || typeof api.scripting.executeScript !== 'function') return false;
  try {
    await api.scripting.executeScript({
      target: { tabId, allFrames: true },
      files: ['page-hook.js'],
      world: 'MAIN',
    }).catch(() => {});
    await api.scripting.executeScript({
      target: { tabId, allFrames: true },
      files: ['content.js'],
      world: 'ISOLATED',
    });
    return true;
  } catch {
    return false;
  }
}

export async function hotInjectMatchingTabs(cfg, deps = null) {
  if (!cfg || !cfg.enabled) return 0;
  const queryTabs = (deps && deps.queryTabs) || (api.tabs && api.tabs.query && ((q) => api.tabs.query(q)));
  const doInject = (deps && deps.injectTab) || injectTab;
  if (!queryTabs || (!deps && !api.scripting)) return 0;
  try {
    const tabs = await queryTabs({});
    const targetIds = [];
    for (const tab of tabs) {
      if (!tab || !isValidTabIdLocal(tab.id) || tab.discarded || !isInjectableTabUrl(tab.url)) continue;
      const host = normalizeHost(tab.url);
      if (!host) continue;
      const st = resolveSiteState(cfg, host);
      if (st.active) targetIds.push(tab.id);
    }
    if (targetIds.length === 0) return 0;
    let cursor = 0;
    const workerCount = Math.min(HOT_INJECT_CONCURRENCY, targetIds.length);
    const workers = [];
    for (let w = 0; w < workerCount; w++) {
      workers.push((async () => {
        while (cursor < targetIds.length) {
          const id = targetIds[cursor++];
          await doInject(id);
        }
      })());
    }
    await Promise.all(workers);
    return targetIds.length;
  } catch {
    return 0;
  }
}

export function execTabScript(tabId, file) {
  if (!isValidTabIdLocal(tabId) || !api.scripting || typeof api.scripting.executeScript !== 'function') {
    return Promise.resolve(false);
  }
  try {
    return Promise.resolve(api.scripting.executeScript({ target: { tabId }, files: [file] })).then(() => true, () => false);
  } catch {
    return Promise.resolve(false);
  }
}

export function syncContextMenus(cfg) {
  if (!api.contextMenus || typeof api.contextMenus.create !== 'function') return;
  const lang = pickLang(cfg && cfg.language);
  if (lang === lastMenuLang) return;
  lastMenuLang = lang;
  const isEn = lang === 'en';
  try {
    api.contextMenus.removeAll(() => {
      if (api.runtime && api.runtime.lastError) { /* ignore */ }
      try {
        api.contextMenus.create({
          id: MENU_TOGGLE_SITE,
          title: isEn ? 'DarkLite: Toggle on this site' : 'DarkLite : Activer / désactiver sur ce site',
          contexts: ['page', 'frame'],
          documentUrlPatterns: ['http://*/*', 'https://*/*'],
        });
        api.contextMenus.create({
          id: MENU_TOGGLE_ELEMENT,
          title: isEn ? 'DarkLite: Invert / restore this element' : 'DarkLite : Inverser / restaurer cet élément',
          contexts: ['image', 'page'],
          documentUrlPatterns: ['http://*/*', 'https://*/*'],
        });
        api.contextMenus.create({
          id: MENU_CAPTURE_BUG,
          title: isEn ? 'DarkLite: Capture visual bug' : 'DarkLite : Signaler un bug visuel',
          contexts: ['page', 'image', 'selection', 'link'],
          documentUrlPatterns: ['http://*/*', 'https://*/*'],
        });
      } catch {}
    });
  } catch {}
}

export async function toggleSiteForTab(tab) {
  const host = tab && tab.url ? normalizeHost(tab.url) : '';
  if (!host) return;
  const cfg = await storageGet();
  let becameEnabled = false;
  const ov = cfg.siteOverrides[host];
  if (ov && typeof ov.enabled === 'boolean') {
    ov.enabled = !ov.enabled;
    becameEnabled = ov.enabled;
  } else if (cfg.listMode === 'include') {
    const exists = cfg.includedSites.some((p) => hostMatchesPattern(host, p));
    cfg.includedSites = exists
      ? cfg.includedSites.filter((p) => !hostMatchesPattern(host, p))
      : [...cfg.includedSites, host];
    becameEnabled = !exists;
  } else {
    const exists = cfg.excludedSites.some((p) => hostMatchesPattern(host, p));
    cfg.excludedSites = exists
      ? cfg.excludedSites.filter((p) => !hostMatchesPattern(host, p))
      : [...cfg.excludedSites, host];
    becameEnabled = exists;
  }
  await storageSet(cfg);
  if (becameEnabled && cfg.enabled && tab && isValidTabIdLocal(tab.id)) {
    await injectTab(tab.id);
  }
}
