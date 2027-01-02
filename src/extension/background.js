// DarkLite MV3 background worker / event page (Chromium & Firefox compatible).
// Decomposed into focused modules:
// - bg-cache.js: L1 RAM LRU + L2 persistent Cache API with bounded index & composite in-flight dedup.
// - bg-image-probe.js: Cross-origin image/logo & backdrop pixel probing via OffscreenCanvas.
// - bg-content-scripts.js: Dynamic MV3 scripting.registerContentScripts registration.
// - bg-sync.js: Tab injection (capped concurrency), context menus, and site toggling.
// - bg-lifecycle.js: Lifecycle, schedule alarm (RAM-cached), badge memoization, and storage sync.
// - bg-message-router.js: runtime.onMessage dispatcher.

import /*@lazy*/ { recordBackgroundError } from './bg-telemetry.js';
import { registerLifecycleListeners } from './bg-lifecycle.js';
import { registerMessageRouter } from './bg-message-router.js';

try {
  if (typeof globalThis.addEventListener === 'function') {
    globalThis.addEventListener('error', (ev) => {
      recordBackgroundError('sw-error', ev?.error || ev?.message || 'Unknown error').catch(() => {});
    });
    globalThis.addEventListener('unhandledrejection', (ev) => {
      recordBackgroundError('sw-rejection', ev?.reason || 'Unhandled rejection').catch(() => {});
    });
  }
} catch {}

registerLifecycleListeners();
registerMessageRouter();
