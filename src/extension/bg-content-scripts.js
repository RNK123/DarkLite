// Dynamic MV3 content script registration (0 bytes parsed on excluded sites / when OFF).
import { buildDynamicScriptRules } from '../core/site-rules.js';
import { api, shallowEqualArray, shallowEqualSiteOverrides } from './storage.js';

export const SCRIPT_ID_EARLY = 'dl-early-curtain';
export const SCRIPT_ID_HOOK = 'dl-page-hook';
export const SCRIPT_ID_CONTENT = 'dl-z-content';
const LEGACY_SCRIPT_ID_CONTENT = 'dl-content';

let lastScriptSpec = null;
let lastScriptSpecJson = '';
let scriptSyncChain = Promise.resolve();

function scriptSpecEqual(a, b) {
  if (!a || !b) return false;
  if (a.register !== b.register) return false;
  return shallowEqualArray(a.matches, b.matches)
    && shallowEqualArray(a.excludeMatches, b.excludeMatches);
}

export function scriptRulesInputChanged(prev, next) {
  if (!prev || !next) return true;
  if (prev.enabled !== next.enabled) return true;
  if (prev.listMode !== next.listMode) return true;
  return !shallowEqualArray(prev.includedSites, next.includedSites)
    || !shallowEqualArray(prev.excludedSites, next.excludedSites)
    || !shallowEqualSiteOverrides(prev.siteOverrides, next.siteOverrides);
}

export function syncContentScripts(cfg, force = false) {
  if (!api.scripting || typeof api.scripting.registerContentScripts !== 'function') {
    return Promise.resolve();
  }
  scriptSyncChain = scriptSyncChain.then(async () => {
    const spec = buildDynamicScriptRules(cfg);
    if (!force && lastScriptSpec && scriptSpecEqual(spec, lastScriptSpec)) return;
    const specJson = JSON.stringify(spec);
    if (!force && lastScriptSpecJson && specJson === lastScriptSpecJson) return;

    let existing = [];
    try {
      existing = await api.scripting.getRegisteredContentScripts({
        ids: [SCRIPT_ID_EARLY, SCRIPT_ID_HOOK, SCRIPT_ID_CONTENT, LEGACY_SCRIPT_ID_CONTENT],
      });
    } catch {
      existing = [];
    }

    const existingIds = new Set(existing.map((s) => s.id));
    const hasExactScripts = existing.length === 3
      && existingIds.has(SCRIPT_ID_EARLY)
      && existingIds.has(SCRIPT_ID_HOOK)
      && existingIds.has(SCRIPT_ID_CONTENT);

    if (!force && specJson === lastScriptSpecJson) {
      if (!spec.register && existing.length === 0) return;
      if (spec.register && hasExactScripts) return;
    }

    if (!spec.register) {
      if (existing.length > 0) {
        try {
          await api.scripting.unregisterContentScripts({ ids: existing.map((s) => s.id) });
        } catch {}
      }
      lastScriptSpec = spec;
      lastScriptSpecJson = specJson;
      return;
    }

    const baseOpts = {
      matches: spec.matches,
      runAt: 'document_start',
      allFrames: true,
      persistAcrossSessions: true,
      matchOriginAsFallback: true,
    };
    if (spec.excludeMatches.length > 0) {
      baseOpts.excludeMatches = spec.excludeMatches;
    } else if (hasExactScripts) {
      baseOpts.excludeMatches = [];
    }

    // Register early-curtain.js separately from content.js with sorted IDs
    const scripts = [
      { id: SCRIPT_ID_EARLY, js: ['early-curtain.js'], world: 'ISOLATED', ...baseOpts },
      { id: SCRIPT_ID_HOOK, js: ['page-hook.js'], world: 'MAIN', ...baseOpts },
      { id: SCRIPT_ID_CONTENT, js: ['content.js'], world: 'ISOLATED', ...baseOpts },
    ];

    const applyScripts = async (list) => {
      if (hasExactScripts && typeof api.scripting.updateContentScripts === 'function') {
        await api.scripting.updateContentScripts(list);
      } else {
        if (existing.length > 0) {
          await api.scripting.unregisterContentScripts({ ids: existing.map((s) => s.id) }).catch(() => {});
        }
        const regList = list.map((s) => {
          if (Array.isArray(s.excludeMatches) && s.excludeMatches.length === 0) {
            const copy = { ...s };
            delete copy.excludeMatches;
            return copy;
          }
          return s;
        });
        await api.scripting.registerContentScripts(regList);
      }
    };

    try {
      await applyScripts(scripts);
      lastScriptSpec = spec;
      lastScriptSpecJson = specJson;
    } catch {
      const fallbackScripts = scripts.map((s) => {
        const copy = { ...s };
        delete copy.matchOriginAsFallback;
        return copy;
      });
      try {
        await applyScripts(fallbackScripts);
        lastScriptSpec = spec;
        lastScriptSpecJson = specJson;
      } catch {}
    }
  }).catch(() => {});
  return scriptSyncChain;
}
