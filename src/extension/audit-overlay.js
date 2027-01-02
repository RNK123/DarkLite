// On-demand visual & contrast debug overlay injected only when the user clicks "Audit" in the popup.
// Zero runtime overhead when closed; uses an isolated Shadow DOM marked with data-dl-audit-ui="1".
import { runVisualAudit, formatAuditReport } from '../core/visual-audit.js';

const TYPE_META = {
  'low-contrast-text': { label: 'Contraste', color: '#ff4d4f', bg: 'rgba(255,77,79,0.14)' },
  'bright-surface': { label: 'Bloc blanc', color: '#faad14', bg: 'rgba(250,173,20,0.14)' },
  'invisible-icon': { label: 'Icône', color: '#d36bff', bg: 'rgba(211,107,255,0.16)' },
  'inverted-media': { label: 'Média', color: '#36cfc9', bg: 'rgba(54,207,201,0.16)' },
};

function mountAuditOverlay() {
  if (typeof window.__dlAuditOverlayCleanup === 'function') {
    window.__dlAuditOverlayCleanup();
    return;
  }

  const host = document.createElement('div');
  host.id = '__darklite_audit_overlay__';
  host.setAttribute('data-dl-audit-ui', '1');
  host.style.cssText = 'position:fixed;inset:0;z-index:2147483647;pointer-events:none;';
  const shadow = host.attachShadow({ mode: 'open' });

  const style = document.createElement('style');
  style.textContent =
    ':host{all:initial;font-family:system-ui,-apple-system,sans-serif;color:#eaecef}' +
    '.layer{position:fixed;inset:0;pointer-events:none;overflow:hidden}' +
    '.box{position:fixed;box-sizing:border-box;pointer-events:auto;cursor:pointer;border-radius:3px;transition:background .12s ease}' +
    '.box:hover{z-index:2;box-shadow:0 0 0 2px #fff}' +
    '.tag{position:absolute;top:-18px;left:0;font-size:10px;font-weight:700;padding:1px 5px;border-radius:3px;color:#111;white-space:nowrap;pointer-events:none;line-height:14px}' +
    '.hud{position:fixed;top:14px;right:14px;width:320px;max-height:calc(100vh - 28px);display:flex;flex-direction:column;gap:8px;background:rgba(18,20,23,.96);color:#eceff4;border:1px solid rgba(255,255,255,.14);border-radius:12px;box-shadow:0 12px 36px rgba(0,0,0,.55);padding:12px;pointer-events:auto;backdrop-filter:blur(8px);font-size:12px}' +
    '.hdr{display:flex;align-items:center;justify-content:space-between;gap:8px}' +
    '.title{font-weight:700;font-size:13px;display:flex;align-items:center;gap:6px}' +
    '.score{padding:2px 7px;border-radius:99px;font-weight:700;font-size:11px}' +
    '.score.ok{background:rgba(82,196,26,.22);color:#95de64}.score.warn{background:rgba(250,173,20,.22);color:#ffd666}.score.bad{background:rgba(255,77,79,.24);color:#ff7875}' +
    '.close{background:transparent;border:none;color:#a6adb8;cursor:pointer;font-size:16px;line-height:1;padding:2px 6px;border-radius:6px}' +
    '.close:hover{background:rgba(255,255,255,.1);color:#fff}' +
    '.chips{display:flex;flex-wrap:wrap;gap:5px}' +
    '.chip{border:1px solid rgba(255,255,255,.14);background:rgba(255,255,255,.05);color:#d8dee9;border-radius:99px;padding:3px 8px;font-size:11px;cursor:pointer;display:inline-flex;align-items:center;gap:5px}' +
    '.chip.active{background:rgba(92,163,255,.22);border-color:#69b1ff;color:#fff}' +
    '.dot{width:7px;height:7px;border-radius:50%;display:inline-block}' +
    '.list{overflow-y:auto;max-height:260px;display:flex;flex-direction:column;gap:5px;padding-right:2px}' +
    '.item{padding:6px 8px;border-radius:7px;background:rgba(255,255,255,.04);border-left:3px solid #ff4d4f;cursor:pointer}' +
    '.item:hover{background:rgba(255,255,255,.09)}' +
    '.item-top{display:flex;justify-content:space-between;gap:6px;font-weight:600;font-size:11px}' +
    '.item-sel{color:#9aa4b2;font-family:ui-monospace,monospace;font-size:10px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;margin-top:2px}' +
    '.item-meta{color:#cbd2dc;font-size:11px;margin-top:2px}' +
    '.empty{color:#95de64;text-align:center;padding:14px 6px;font-weight:600}' +
    '.actions{display:flex;gap:6px}' +
    '.btn{flex:1;border:1px solid rgba(255,255,255,.16);background:rgba(255,255,255,.08);color:#fff;border-radius:8px;padding:6px 10px;font-size:11.5px;font-weight:600;cursor:pointer}' +
    '.btn:hover{background:rgba(255,255,255,.15)}.btn.primary{background:#1677ff;border-color:#1677ff}.btn.primary:hover{background:#4096ff}';
  shadow.appendChild(style);

  const boxLayer = document.createElement('div');
  boxLayer.className = 'layer';
  shadow.appendChild(boxLayer);

  const hud = document.createElement('div');
  hud.className = 'hud';
  shadow.appendChild(hud);

  let activeFilter = 'all';
  let lastResult = null;

  function render() {
    if (!lastResult) return;
    const res = lastResult;
    const filtered = activeFilter === 'all'
      ? res.issues
      : res.issues.filter((it) => it.type === activeFilter);

    // Draw bounding boxes on current viewport
    boxLayer.textContent = '';
    for (let i = 0; i < filtered.length; i++) {
      const it = filtered[i];
      const r = it.rect;
      if (!r || r.w < 2 || r.h < 2) continue;
      if (r.y + r.h < 0 || r.y > window.innerHeight) continue;
      const meta = TYPE_META[it.type] || { label: it.type, color: '#ff4d4f', bg: 'rgba(255,77,79,0.15)' };
      const box = document.createElement('div');
      box.className = 'box';
      box.style.left = `${Math.max(0, r.x)}px`;
      box.style.top = `${Math.max(0, r.y)}px`;
      box.style.width = `${r.w}px`;
      box.style.height = `${r.h}px`;
      box.style.border = `${it.severity === 'high' ? 2 : 1.5}px solid ${meta.color}`;
      box.style.background = meta.bg;
      box.title = `[${it.severity.toUpperCase()}] ${it.pattern}\n${it.selector}`;

      const tag = document.createElement('span');
      tag.className = 'tag';
      tag.style.background = meta.color;
      tag.textContent = it.type === 'low-contrast-text' && it.details?.contrast
        ? `${it.details.contrast}:1`
        : meta.label;
      box.appendChild(tag);
      boxLayer.appendChild(box);
    }

    const scoreCls = res.score >= 90 ? 'ok' : res.score >= 70 ? 'warn' : 'bad';
    hud.textContent = '';

    const hdr = document.createElement('div');
    hdr.className = 'hdr';
    const title = document.createElement('div');
    title.className = 'title';
    title.textContent = 'DarkLite Audit ';
    const badge = document.createElement('span');
    badge.className = `score ${scoreCls}`;
    badge.textContent = `${res.score}/100`;
    title.appendChild(badge);
    const closeBtn = document.createElement('button');
    closeBtn.className = 'close';
    closeBtn.textContent = '✕';
    closeBtn.title = 'Fermer (Échap)';
    closeBtn.addEventListener('click', cleanup);
    hdr.append(title, closeBtn);
    hud.appendChild(hdr);

    const chips = document.createElement('div');
    chips.className = 'chips';
    const filterDefs = [
      ['all', `Tout (${res.counts.total})`, null],
      ['low-contrast-text', `Contraste (${res.counts['low-contrast-text']})`, TYPE_META['low-contrast-text'].color],
      ['bright-surface', `Blocs (${res.counts['bright-surface']})`, TYPE_META['bright-surface'].color],
      ['invisible-icon', `Icônes (${res.counts['invisible-icon']})`, TYPE_META['invisible-icon'].color],
      ['inverted-media', `Médias (${res.counts['inverted-media']})`, TYPE_META['inverted-media'].color],
    ];
    for (const [key, label, dotCol] of filterDefs) {
      const btn = document.createElement('button');
      btn.className = `chip${activeFilter === key ? ' active' : ''}`;
      if (dotCol) {
        const dot = document.createElement('span');
        dot.className = 'dot';
        dot.style.background = dotCol;
        btn.appendChild(dot);
      }
      btn.appendChild(document.createTextNode(label));
      btn.addEventListener('click', () => {
        activeFilter = key;
        render();
      });
      chips.appendChild(btn);
    }
    hud.appendChild(chips);

    const list = document.createElement('div');
    list.className = 'list';
    if (filtered.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'empty';
      empty.textContent = 'Aucun défaut détecté sur cette vue ✓';
      list.appendChild(empty);
    } else {
      const sorted = [...filtered].sort((a, b) => (a.severity === b.severity ? 0 : a.severity === 'high' ? -1 : 1));
      for (const it of sorted.slice(0, 25)) {
        const meta = TYPE_META[it.type] || { label: it.type, color: '#ff4d4f' };
        const row = document.createElement('div');
        row.className = 'item';
        row.style.borderLeftColor = meta.color;
        const d = it.details || {};
        const top = document.createElement('div');
        top.className = 'item-top';
        const patSpan = document.createElement('span');
        patSpan.textContent = `${it.pattern}`;
        const sevSpan = document.createElement('span');
        sevSpan.style.color = meta.color;
        sevSpan.textContent = it.severity.toUpperCase();
        top.append(patSpan, sevSpan);

        const sel = document.createElement('div');
        sel.className = 'item-sel';
        sel.textContent = it.selector;
        sel.title = it.selector;

        const metaDiv = document.createElement('div');
        metaDiv.className = 'item-meta';
        if (it.type === 'low-contrast-text') {
          metaDiv.textContent = `CR ${d.contrast}:1 (${d.fg} sur ${d.bg}) "${(d.text || '').slice(0, 32)}"`;
        } else if (it.type === 'bright-surface') {
          metaDiv.textContent = `Fond ${d.bg} (lum ${d.bgLum}) — ${it.rect.w}×${it.rect.h}px`;
        } else if (it.type === 'invisible-icon') {
          metaDiv.textContent = `Icône ${d.fg || '?'} sur ${d.bg} (CR ${d.contrast ?? '?'})`;
        } else {
          metaDiv.textContent = `Média inversé (invert=${d.netInvert})`;
        }

        row.append(top, sel, metaDiv);
        row.addEventListener('click', () => {
          window.scrollBy({ top: it.rect.y - Math.round(window.innerHeight / 3), behavior: 'smooth' });
          setTimeout(rescan, 320);
        });
        list.appendChild(row);
      }
    }
    hud.appendChild(list);

    const actions = document.createElement('div');
    actions.className = 'actions';
    const rescanBtn = document.createElement('button');
    rescanBtn.className = 'btn';
    rescanBtn.textContent = '↻ Re-scanner';
    rescanBtn.addEventListener('click', rescan);

    const pickBtn = document.createElement('button');
    pickBtn.className = 'btn';
    pickBtn.textContent = '⊕ Capturer';
    pickBtn.addEventListener('click', () => {
      cleanup();
      try {
        const extApi = typeof browser !== 'undefined' ? browser : chrome;
        extApi?.runtime?.sendMessage?.({ type: 'START_BUG_CAPTURE' });
      } catch {}
    });

    const copyBtn = document.createElement('button');
    copyBtn.className = 'btn primary';
    copyBtn.textContent = 'Copier le rapport';
    copyBtn.addEventListener('click', async () => {
      const report = formatAuditReport(res);
      try {
        await navigator.clipboard.writeText(report);
        copyBtn.textContent = 'Copié ✓';
      } catch {
        const ta = document.createElement('textarea');
        ta.value = report;
        ta.style.cssText = 'position:fixed;opacity:0;';
        document.body.appendChild(ta);
        ta.select();
        document.execCommand('copy');
        ta.remove();
        copyBtn.textContent = 'Copié ✓';
      }
      setTimeout(() => { copyBtn.textContent = 'Copier le rapport'; }, 1500);
    });

    actions.append(rescanBtn, pickBtn, copyBtn);
    hud.appendChild(actions);
  }

  let scrollTimer = 0;
  let idleHandle = 0;
  function cancelScheduledScan() {
    if (scrollTimer) { clearTimeout(scrollTimer); scrollTimer = 0; }
    if (idleHandle) {
      if (typeof cancelIdleCallback === 'function') cancelIdleCallback(idleHandle);
      else clearTimeout(idleHandle);
      idleHandle = 0;
    }
  }
  function rescan() {
    cancelScheduledScan();
    lastResult = runVisualAudit(document, { maxViewports: 2.5 });
    render();
  }
  function onScrollOrResize() {
    cancelScheduledScan();
    scrollTimer = setTimeout(() => {
      scrollTimer = 0;
      if (typeof requestIdleCallback === 'function') {
        idleHandle = requestIdleCallback(() => {
          idleHandle = 0;
          lastResult = runVisualAudit(document, { maxViewports: 2.5 });
          render();
        }, { timeout: 600 });
      } else {
        rescan();
      }
    }, 260);
  }
  function onKeyDown(e) {
    if (e.key === 'Escape') cleanup();
  }
  function cleanup() {
    cancelScheduledScan();
    window.removeEventListener('scroll', onScrollOrResize, true);
    window.removeEventListener('resize', onScrollOrResize);
    window.removeEventListener('keydown', onKeyDown, true);
    host.remove();
    delete window.__dlAuditOverlayCleanup;
  }

  window.__dlAuditOverlayCleanup = cleanup;
  (document.documentElement || document.body).appendChild(host);
  window.addEventListener('scroll', onScrollOrResize, true);
  window.addEventListener('resize', onScrollOrResize);
  window.addEventListener('keydown', onKeyDown, true);
  rescan();
}

mountAuditOverlay();
