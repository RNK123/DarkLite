// Background SW runtime.onMessage router.
import { isValidTabIdLocal as isValidTabId, injectTab, execTabScript } from './bg-sync.js';
import { api } from './storage.js';
import { probeRemoteImage } from './bg-image-probe.js';
import { updateTabBadge } from './bg-lifecycle.js';
import /*@lazy*/ { ingestTelemetryEvent, ingestTelemetryUpdate, getTelemetryReport, clearTelemetry } from './bg-telemetry.js';
import /*@lazy*/ { getUpdateState, checkForUpdates, dismissUpdate } from './bg-updater.js';
import /*@lazy*/ { saveBugCapture, getBugInbox, deleteBugCapture, clearBugInbox } from './bg-bugs.js';
import {
  persistCount,
  persistClear,
  putCompiledCache,
  getCacheStats,
  clearL1Caches,
  resolveCssRequest,
} from './bg-cache.js';

function replyAsync(promise, sendResponse, fallback) {
  Promise.resolve(promise).then((res) => sendResponse(res), () => sendResponse(fallback));
  return true;
}

export function registerMessageRouter() {
  api.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (!msg || typeof msg !== 'object') return false;

    if (msg.type === 'FETCH_CSS') {
      return replyAsync(resolveCssRequest(msg.url, msg.themeHash), sendResponse, null);
    }

    if (msg.type === 'CACHE_CSS') {
      if (typeof msg.url === 'string' && typeof msg.compiledCss === 'string') {
        putCompiledCache(msg.url + '\0' + (msg.themeHash || ''), msg.compiledCss, true);
      }
      sendResponse({ ok: true });
      return false;
    }

    if (msg.type === 'PROBE_IMAGE') {
      return replyAsync(probeRemoteImage(msg), sendResponse, null);
    }

    if (msg.type === 'INJECT_TAB') {
      const tabId = msg.tabId || (sender && sender.tab && sender.tab.id);
      return replyAsync(injectTab(tabId).then((ok) => ({ ok })), sendResponse, { ok: false });
    }

    if (msg.type === 'RUN_VISUAL_AUDIT' || msg.type === 'START_BUG_CAPTURE') {
      const tabId = msg.tabId || (sender && sender.tab && sender.tab.id);
      const file = msg.type === 'START_BUG_CAPTURE' ? 'bug-capture.js' : 'audit-overlay.js';
      return replyAsync(execTabScript(tabId, file).then((ok) => ({ ok })), sendResponse, { ok: false });
    }

    if (msg.type === 'SAVE_BUG_CAPTURE') return replyAsync(saveBugCapture(msg.capture), sendResponse, null);
    if (msg.type === 'GET_BUG_INBOX') return replyAsync(getBugInbox(), sendResponse, null);
    if (msg.type === 'DELETE_BUG_CAPTURE') return replyAsync(deleteBugCapture(msg.id), sendResponse, null);
    if (msg.type === 'CLEAR_BUG_INBOX') return replyAsync(clearBugInbox(), sendResponse, null);

    if (msg.type === 'TAB_STATE') {
      if (sender && sender.tab && isValidTabId(sender.tab.id)) {
        updateTabBadge(sender.tab.id, msg.state);
      }
      sendResponse({ ok: true });
      return false;
    }

    if (msg.type === 'GET_CACHE_STATS') {
      const base = getCacheStats();
      return replyAsync(persistCount().then((persistEntries) => ({ ...base, persistEntries })), sendResponse, { ...base, persistEntries: 0 });
    }

    if (msg.type === 'CLEAR_CACHE') {
      clearL1Caches();
      return replyAsync(persistClear().then(() => ({ ok: true })), sendResponse, { ok: false });
    }

    if (msg.type === 'TELEMETRY_EVENT') return replyAsync(ingestTelemetryEvent(msg.sample).then((ok) => ({ ok })), sendResponse, { ok: false });
    if (msg.type === 'TELEMETRY_UPDATE') return replyAsync(ingestTelemetryUpdate(msg.sample).then((ok) => ({ ok })), sendResponse, { ok: false });
    if (msg.type === 'GET_TELEMETRY') return replyAsync(getTelemetryReport(), sendResponse, null);
    if (msg.type === 'CLEAR_TELEMETRY') return replyAsync(clearTelemetry(), sendResponse, null);
    if (msg.type === 'GET_UPDATE_STATE') return replyAsync(getUpdateState(), sendResponse, null);
    if (msg.type === 'CHECK_UPDATES') return replyAsync(checkForUpdates({ force: !!msg.force }), sendResponse, null);
    if (msg.type === 'DISMISS_UPDATE') return replyAsync(dismissUpdate(msg.version), sendResponse, null);

    return false;
  });
}
