// Lazy-loaded content script telemetry reporter (top-level HTTP(S) pages with active engine only).
// Zero timers, closures, or event listeners registered on disabled, skipped, or native-dark sites.
import { api, sendRuntimeMessage } from './storage.js';

let started = false;

export function startContentTelemetry({ getEngine, getState }) {
  if (started) return;
  if (window.self !== window.top) return;
  if (location.protocol !== 'http:' && location.protocol !== 'https:') return;
  started = true;

  let telemetrySent = false;
  let postLoadSent = false;
  let telemetryTimer = 0;
  let baseMetrics = null;
  let extVersion = '';
  try {
    if (api && api.runtime && typeof api.runtime.getManifest === 'function') {
      extVersion = String(api.runtime.getManifest().version || '');
    }
  } catch {}

  const flushTelemetry = () => {
    if (telemetrySent) return;
    const engine = getEngine();
    const st = engine ? engine.getState() : getState();
    if (!st || !st.host || st.status === 'probing') return;
    telemetrySent = true;
    clearTimeout(telemetryTimer);
    const m = st.metrics || {};
    baseMetrics = {
      mutationPasses: m.mutationPasses || 0,
      totalUpdateMs: m.totalUpdateMs || 0,
      maxUpdateMs: m.maxUpdateMs || 0,
      sheetsFailed: m.sheetsFailed || 0,
      inlineTouched: m.inlineTouched || 0,
      errorsLen: Array.isArray(m.errors) ? m.errors.length : 0,
    };
    try {
      sendRuntimeMessage({
        type: 'TELEMETRY_EVENT',
        sample: {
          ts: Date.now(),
          v: extVersion,
          host: st.host,
          status: st.status,
          reason: st.reason,
          mode: st.mode,
          metrics: st.metrics,
        },
      });
    } catch {}
  };

  const flushPostLoadDelta = () => {
    const engine = getEngine();
    if (!telemetrySent || postLoadSent || !engine || !baseMetrics) return;
    const st = engine.getState();
    if (!st || !st.host || !st.metrics) return;
    const m = st.metrics;
    const deltaPasses = Math.max(0, (m.mutationPasses || 0) - baseMetrics.mutationPasses);
    const deltaUpdateMs = Math.max(0, Math.round(((m.totalUpdateMs || 0) - baseMetrics.totalUpdateMs) * 100) / 100);
    const maxUp = m.maxUpdateMs || 0;
    const deltaFailed = Math.max(0, (m.sheetsFailed || 0) - baseMetrics.sheetsFailed);
    const deltaInline = Math.max(0, (m.inlineTouched || 0) - baseMetrics.inlineTouched);
    const errs = Array.isArray(m.errors) ? m.errors.slice(baseMetrics.errorsLen) : [];
    const hasNotableActivity =
      errs.length > 0 ||
      deltaFailed > 0 ||
      maxUp >= 25 ||
      deltaUpdateMs >= 50 ||
      deltaInline >= 200;
    if (!hasNotableActivity) return;
    postLoadSent = true;
    try {
      sendRuntimeMessage({
        type: 'TELEMETRY_UPDATE',
        sample: {
          ts: Date.now(),
          v: extVersion,
          host: st.host,
          status: st.status,
          reason: st.reason,
          mode: st.mode,
          metrics: {
            maxUpdateMs: maxUp,
            totalUpdateMs: deltaUpdateMs,
            mutationPasses: deltaPasses,
            inlineTouched: m.inlineTouched || 0,
            sheetsFailed: deltaFailed,
            errors: errs,
          },
        },
      });
    } catch {}
  };

  const scheduleTelemetry = () => {
    if (telemetrySent) return;
    clearTimeout(telemetryTimer);
    telemetryTimer = setTimeout(() => {
      if (typeof requestIdleCallback === 'function') {
        requestIdleCallback(flushTelemetry, { timeout: 2000 });
      } else {
        flushTelemetry();
      }
    }, 2500);
  };

  if (document.readyState === 'complete') scheduleTelemetry();
  else window.addEventListener('load', scheduleTelemetry, { once: true });

  const onVisChange = () => {
    if (document.visibilityState === 'hidden') {
      if (!telemetrySent) flushTelemetry();
      else flushPostLoadDelta();
      if (telemetrySent && postLoadSent) document.removeEventListener('visibilitychange', onVisChange);
    }
  };
  document.addEventListener('visibilitychange', onVisChange, { passive: true });
  window.addEventListener('pagehide', () => {
    if (!telemetrySent) flushTelemetry();
    else flushPostLoadDelta();
  }, { once: true, passive: true });
}
