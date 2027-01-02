// DarkLite 1-Click Visual Bug Capture Picker (on-demand Shadow DOM overlay, 0 KB when unused).
// Triggered via Alt+Shift+B, context menu, popup button, or audit overlay.
import { runVisualAudit } from '../core/visual-audit.js';
import { sanitizeCaptureUrl } from '../core/bug-capture-model.js';
import { api, sendRuntimeMessage } from './storage.js';

const HOST_ID = 'dl-bug-capture-host';
const TAG_CHOICES = [
  { id: 'contrast', label: 'Contraste' },
  { id: 'flicker', label: 'Flicker (2s)' },
  { id: 'icon', label: 'Icône/Logo' },
  { id: 'bg', label: 'Fond' },
  { id: 'other', label: 'Autre' },
];

function getReadableSelector(el) {
  if (!el || el.nodeType !== 1) return '';
  const parts = [];
  let cur = el;
  for (let d = 0; cur && cur.nodeType === 1 && d < 4; d++) {
    let seg = (cur.tagName || '').toLowerCase();
    if (cur.id && typeof cur.id === 'string') {
      seg += `#${cur.id.slice(0, 32)}`;
      parts.unshift(seg);
      break;
    }
    const cls = typeof cur.className === 'string'
      ? cur.className.trim().split(/\s+/).filter(Boolean).slice(0, 2)
      : [];
    if (cls.length) seg += '.' + cls.map((c) => c.slice(0, 28)).join('.');
    parts.unshift(seg);
    cur = cur.parentElement;
  }
  return parts.join(' > ');
}

function getDlAttrs(el) {
  const out = {};
  if (!el || !el.attributes) return out;
  for (const attr of el.attributes) {
    if (attr.name.startsWith('data-dl-')) out[attr.name] = attr.value;
  }
  return out;
}

function getElView(el) {
  const doc = (el && el.ownerDocument) || document;
  return { doc, win: doc.defaultView || window };
}

function deepElementFromPoint(clientX, clientY) {
  let doc = document;
  let x = clientX;
  let y = clientY;
  let offsetX = 0;
  let offsetY = 0;
  let el = null;
  for (let depth = 0; depth < 3; depth++) {
    el = typeof doc.elementFromPoint === 'function' ? doc.elementFromPoint(x, y) : null;
    if (!el || el.tagName !== 'IFRAME') break;
    try {
      const idoc = el.contentDocument;
      if (!idoc || !idoc.documentElement) break;
      const ir = el.getBoundingClientRect();
      offsetX += ir.left;
      offsetY += ir.top;
      x -= ir.left;
      y -= ir.top;
      doc = idoc;
    } catch {
      break;
    }
  }
  return { el, offsetX, offsetY };
}

function snapshotComputed(el) {
  try {
    const { win } = getElView(el);
    const cs = win.getComputedStyle(el);
    return {
      color: cs.color,
      backgroundColor: cs.backgroundColor,
      backgroundImage: cs.backgroundImage !== 'none' ? cs.backgroundImage.slice(0, 140) : 'none',
      borderColor: cs.borderColor,
      opacity: cs.opacity,
      filter: cs.filter,
      mixBlendMode: cs.mixBlendMode,
      fill: cs.fill,
      stroke: cs.stroke,
      transition: cs.transition,
      fontSize: cs.fontSize,
      fontWeight: cs.fontWeight,
      position: cs.position,
      zIndex: cs.zIndex,
      inlineStyle: (el.getAttribute('style') || '').slice(0, 140),
    };
  } catch {
    return {};
  }
}

function collectMatchedRulesAndVars(el) {
  const rules = [];
  const varNames = new Set();
  const extractVars = (txt) => {
    for (const m of txt.matchAll(/var\(\s*(--[a-zA-Z0-9_-]+)/g)) {
      if (varNames.size < 24) varNames.add(m[1]);
    }
  };
  const inline = el.getAttribute('style') || '';
  if (inline) extractVars(inline);

  const scanRuleList = (ruleList, srcLabel) => {
    if (!ruleList) return;
    for (let i = 0; i < ruleList.length && rules.length < 12; i++) {
      const r = ruleList[i];
      if (r.type === 1 && r.selectorText) {
        try {
          if (el.matches(r.selectorText)) {
            const txt = r.style ? r.style.cssText : '';
            if (txt) {
              extractVars(txt);
              rules.push(`${srcLabel}${r.selectorText} { ${txt.slice(0, 200)} }`);
            }
          }
        } catch {}
      } else if (r.cssRules && r.cssRules.length) {
        scanRuleList(r.cssRules, srcLabel);
      }
    }
  };

  const { doc, win } = getElView(el);
  try {
    for (const sheet of doc.styleSheets || []) {
      try {
        scanRuleList(sheet.cssRules, '');
      } catch {}
      if (rules.length >= 12) break;
    }
  } catch {}
  try {
    for (const sheet of doc.adoptedStyleSheets || []) {
      try {
        scanRuleList(sheet.cssRules, '[adopted] ');
      } catch {}
      if (rules.length >= 12) break;
    }
  } catch {}

  const cssVars = {};
  try {
    const cs = win.getComputedStyle(el);
    const rootCs = doc.documentElement ? win.getComputedStyle(doc.documentElement) : cs;
    for (const name of varNames) {
      const val = (cs.getPropertyValue(name) || rootCs.getPropertyValue(name) || '').trim();
      if (val) cssVars[name] = val.slice(0, 100);
    }
  } catch {}

  return { matchedRules: rules, cssVars };
}

function collectAncestors(el) {
  const out = [];
  const { win } = getElView(el);
  let cur = el.parentElement;
  for (let i = 0; cur && i < 6; i++, cur = cur.parentElement) {
    try {
      const cs = win.getComputedStyle(cur);
      out.push({
        sel: getReadableSelector(cur),
        bg: cs.backgroundColor,
        color: cs.color,
        filter: cs.filter !== 'none' ? cs.filter : '',
        blend: cs.mixBlendMode !== 'normal' ? cs.mixBlendMode : '',
        dlAttrs: getDlAttrs(cur),
      });
    } catch {}
  }
  return out;
}

function rectOverlap(a, b) {
  const x1 = Math.max(a.x, b.x);
  const y1 = Math.max(a.y, b.y);
  const x2 = Math.min(a.x + a.w, b.x + b.w);
  const y2 = Math.min(a.y + a.h, b.y + b.h);
  return x2 > x1 && y2 > y1;
}

function summarizeAuditIssue(it) {
  const d = it.details || {};
  return {
    type: it.type,
    severity: it.severity,
    pattern: it.pattern,
    selector: it.selector,
    summary: d.contrast ? `CR=${d.contrast} (${d.fg} on ${d.bg})` : (d.bg ? `bg=${d.bg}` : (d.mixBlendMode || '')),
  };
}

function buildElementCapture(el, tag = 'auto', mode = 'element', note = '') {
  const { doc, win } = getElView(el);
  const inSubframe = doc !== document;
  const r = el.getBoundingClientRect();
  const rect = { x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height) };
  const { matchedRules, cssVars } = collectMatchedRulesAndVars(el);
  let auditHits = [];
  try {
    const audit = runVisualAudit(doc, { maxViewports: 2 });
    auditHits = (audit.issues || [])
      .filter((it) => it.rect && rectOverlap(rect, it.rect))
      .slice(0, 6)
      .map(summarizeAuditIssue);
  } catch {}

  let version = '';
  try { version = api?.runtime?.getManifest?.().version || ''; } catch {}

  return {
    id: `bug-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    ts: Date.now(),
    url: sanitizeCaptureUrl(location.href),
    host: (location.hostname || 'local-file').toLowerCase(),
    title: (document.title || '').slice(0, 120),
    version,
    tag,
    note,
    mode,
    selector: (inSubframe ? 'iframe >>> ' : '') + getReadableSelector(el),
    tagName: el.tagName || '',
    outerHTML: (el.outerHTML || '').slice(0, 1400),
    rect,
    computed: snapshotComputed(el),
    dlAttrs: getDlAttrs(el),
    ancestors: collectAncestors(el),
    cssVars,
    matchedRules,
    auditHits,
    flickerTimeline: [],
    engineState: {
      active: doc.documentElement?.getAttribute('data-dl-active') || '',
      scheme: doc.documentElement ? (win.getComputedStyle(doc.documentElement).colorScheme || '') : '',
      adoptedCount: String((doc.adoptedStyleSheets || []).length),
      subframe: inSubframe ? '1' : '0',
    },
  };
}

function buildPageCapture(tag = 'auto', note = '') {
  let auditHits = [];
  try {
    const audit = runVisualAudit(document, { maxViewports: 2.5 });
    auditHits = (audit.issues || []).slice(0, 10).map(summarizeAuditIssue);
  } catch {}
  let version = '';
  try { version = api?.runtime?.getManifest?.().version || ''; } catch {}
  return {
    id: `bug-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    ts: Date.now(),
    url: sanitizeCaptureUrl(location.href),
    host: (location.hostname || 'local-file').toLowerCase(),
    title: (document.title || '').slice(0, 120),
    version,
    tag,
    note,
    mode: 'page',
    selector: 'html',
    tagName: 'HTML',
    outerHTML: '',
    rect: { x: 0, y: 0, w: window.innerWidth, h: window.innerHeight },
    computed: snapshotComputed(document.body || document.documentElement),
    dlAttrs: getDlAttrs(document.documentElement),
    ancestors: [],
    cssVars: {},
    matchedRules: [],
    auditHits,
    flickerTimeline: [],
    engineState: {
      active: document.documentElement?.getAttribute('data-dl-active') || '',
      scheme: getComputedStyle(document.documentElement).colorScheme || '',
      adoptedCount: String((document.adoptedStyleSheets || []).length),
    },
  };
}

function recordFlickerWindow(targetEl, durationMs = 2000) {
  return new Promise((resolve) => {
    const t0 = performance.now();
    const events = [];
    const watched = new Set();
    if (targetEl && targetEl.nodeType === 1) watched.add(targetEl);
    try {
      const controls = document.querySelectorAll('button,[role="button"],[role="tab"],[data-dl-inv-ctrl]');
      for (let i = 0; i < controls.length && watched.size < 14; i++) {
        const r = controls[i].getBoundingClientRect();
        if (r.width > 0 && r.height > 0 && r.top >= -40 && r.top <= window.innerHeight + 40) {
          watched.add(controls[i]);
        }
      }
    } catch {}

    const prevState = new Map();
    const snap = (el) => {
      const cs = getComputedStyle(el);
      return `${cs.backgroundColor}|${cs.color}|${cs.filter}|${el.getAttribute('data-dl-inv-ctrl') || ''}`;
    };
    for (const el of watched) {
      try { prevState.set(el, snap(el)); } catch {}
    }

    const mo = new MutationObserver((muts) => {
      const tMs = Math.round(performance.now() - t0);
      for (const m of muts) {
        if (events.length >= 24) break;
        if (m.type === 'childList') {
          for (const n of m.addedNodes) {
            if (n.nodeName === 'STYLE') {
              events.push({ tMs, kind: 'style-add', target: 'head', detail: `<style> added (${(n.textContent || '').length}c)` });
            }
          }
          for (const n of m.removedNodes) {
            if (n.nodeName === 'STYLE') {
              events.push({ tMs, kind: 'style-rm', target: 'head', detail: `<style> removed (${(n.textContent || '').length}c)` });
            }
          }
        } else if (m.type === 'attributes' && m.attributeName && m.attributeName.startsWith('data-dl-')) {
          events.push({
            tMs,
            kind: 'dl-attr',
            target: getReadableSelector(m.target),
            detail: `${m.attributeName}="${m.target.getAttribute(m.attributeName) ?? ''}"`,
          });
        }
      }
    });
    try {
      if (document.head) mo.observe(document.head, { childList: true });
      mo.observe(document.documentElement, { attributes: true, subtree: true, attributeFilter: ['data-dl-inv-ctrl', 'data-dl-inv', 'data-dl-recheck'] });
    } catch {}

    const interval = setInterval(() => {
      const tMs = Math.round(performance.now() - t0);
      for (const el of watched) {
        if (events.length >= 24 || !el.isConnected) continue;
        try {
          const cur = snap(el);
          const prev = prevState.get(el);
          if (cur !== prev) {
            events.push({ tMs, kind: 'style-flip', target: getReadableSelector(el), detail: `${prev} -> ${cur}` });
            prevState.set(el, cur);
          }
        } catch {}
      }
      if (performance.now() - t0 >= durationMs) {
        clearInterval(interval);
        mo.disconnect();
        resolve(events);
      }
    }, 50);
  });
}

function mountBugCapture() {
  if (typeof window.__dlBugCaptureCleanup === 'function') {
    window.__dlBugCaptureCleanup();
    return;
  }

  const host = document.createElement('div');
  host.id = HOST_ID;
  host.setAttribute('data-dl-audit-ui', '1');
  host.style.cssText = 'position:fixed;inset:0;z-index:2147483647;pointer-events:none;';
  const shadow = host.attachShadow({ mode: 'open' });

  const style = document.createElement('style');
  style.textContent = `
    * { box-sizing: border-box; font-family: system-ui, -apple-system, sans-serif; }
    .shield { position: fixed; inset: 0; pointer-events: auto; cursor: crosshair; background: transparent; }
    .box { position: fixed; border: 2px solid #38bdf8; background: rgba(56,189,248,0.14); border-radius: 4px; pointer-events: none; transition: all 40ms linear; display: none; }
    .tip { position: fixed; max-width: 340px; padding: 4px 8px; border-radius: 6px; background: #0f172a; color: #e2e8f0; border: 1px solid rgba(56,189,248,0.45); font: 11px/1.35 ui-monospace, monospace; pointer-events: none; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; display: none; box-shadow: 0 6px 20px rgba(0,0,0,.45); }
    .bar { position: fixed; top: 14px; left: 50%; transform: translateX(-50%); pointer-events: auto; display: flex; align-items: center; gap: 8px; flex-wrap: wrap; max-width: 92vw; padding: 8px 12px; border-radius: 12px; background: rgba(15,23,42,0.95); color: #f1f5f9; border: 1px solid rgba(148,163,184,0.3); box-shadow: 0 12px 32px rgba(0,0,0,0.55); font-size: 12px; backdrop-filter: blur(8px); }
    .dot { width: 8px; height: 8px; border-radius: 50%; background: #38bdf8; flex: none; }
    .dot.ok { background: #4ade80; }
    .dot.rec { background: #f87171; }
    .btn { padding: 4px 9px; border-radius: 7px; border: 1px solid rgba(148,163,184,0.3); background: rgba(255,255,255,0.06); color: #e2e8f0; font-size: 11.5px; cursor: pointer; }
    .btn:hover { background: rgba(255,255,255,0.14); }
    .btn.active { background: #0284c7; border-color: #38bdf8; color: #fff; }
    .btn.danger { border-color: rgba(248,113,113,0.45); color: #fca5a5; }
    .note { padding: 4px 8px; border-radius: 7px; border: 1px solid rgba(148,163,184,0.35); background: rgba(2,6,23,0.75); color: #f8fafc; font-size: 11.5px; width: 170px; outline: none; }
    .note:focus { border-color: #38bdf8; }
    .kbd { padding: 1px 5px; border-radius: 4px; background: rgba(255,255,255,0.12); font-size: 10.5px; font-family: ui-monospace, monospace; }
  `;
  const shield = document.createElement('div');
  shield.className = 'shield';
  const box = document.createElement('div');
  box.className = 'box';
  const tip = document.createElement('div');
  tip.className = 'tip';
  const bar = document.createElement('div');
  bar.className = 'bar';
  shadow.append(style, shield, box, tip, bar);

  let picking = true;
  let hovered = null;
  let dismissTimer = 0;
  let lastCapture = null;
  let lastTargetEl = null;

  function renderPickingBar() {
    bar.textContent = '';
    const dot = document.createElement('span');
    dot.className = 'dot';
    const msg = document.createElement('span');
    msg.textContent = 'DarkLite Bug Capture — Clique sur l’élément cassé';
    const btnFlicker = document.createElement('button');
    btnFlicker.className = 'btn';
    btnFlicker.textContent = 'Flicker 2s (F)';
    btnFlicker.addEventListener('click', (e) => { e.stopPropagation(); triggerFlickerMode(null); });
    const btnPage = document.createElement('button');
    btnPage.className = 'btn';
    btnPage.textContent = 'Page entière (P)';
    btnPage.addEventListener('click', (e) => { e.stopPropagation(); capturePage(); });
    const btnClose = document.createElement('button');
    btnClose.className = 'btn';
    btnClose.textContent = '✕';
    btnClose.addEventListener('click', (e) => { e.stopPropagation(); cleanup(); });
    bar.append(dot, msg, btnFlicker, btnPage, btnClose);
  }

  function scheduleDismiss(ms = 3200) {
    clearTimeout(dismissTimer);
    dismissTimer = setTimeout(cleanup, ms);
  }

  async function persistCapture(capture) {
    lastCapture = capture;
    return sendRuntimeMessage({ type: 'SAVE_BUG_CAPTURE', capture });
  }

  async function triggerFlickerMode(targetEl) {
    picking = false;
    shield.style.display = 'none';
    box.style.display = 'none';
    tip.style.display = 'none';
    clearTimeout(dismissTimer);
    bar.textContent = '';
    const dot = document.createElement('span');
    dot.className = 'dot rec';
    const msg = document.createElement('span');
    msg.textContent = 'Observation flicker (2s)… reproduis l’action (clic dropdown/hover)';
    bar.append(dot, msg);

    const timeline = await recordFlickerWindow(targetEl || lastTargetEl, 2000);
    const capture = lastCapture
      ? { ...lastCapture, tag: 'flicker', mode: 'flicker', flickerTimeline: timeline }
      : { ...(targetEl ? buildElementCapture(targetEl, 'flicker', 'flicker') : buildPageCapture('flicker')), flickerTimeline: timeline };
    const res = await persistCapture(capture);
    renderSavedBar(res?.count || 1, `Flicker capturé (${timeline.length} évts)`);
  }

  function renderSavedBar(count, label = '') {
    bar.textContent = '';
    const dot = document.createElement('span');
    dot.className = 'dot ok';
    const msg = document.createElement('span');
    msg.textContent = label || `Capturé (#${count}) — tag optionnel :`;
    bar.append(dot, msg);

    for (const ch of TAG_CHOICES) {
      const b = document.createElement('button');
      b.className = 'btn' + (lastCapture && lastCapture.tag === ch.id ? ' active' : '');
      b.textContent = ch.label;
      b.addEventListener('click', async (e) => {
        e.stopPropagation();
        if (ch.id === 'flicker') {
          await triggerFlickerMode(lastTargetEl);
          return;
        }
        if (lastCapture) {
          lastCapture.tag = ch.id;
          const res = await persistCapture(lastCapture);
          renderSavedBar(res?.count || count, `Tag "${ch.label}" enregistré (#${res?.count || count})`);
        }
      });
      bar.appendChild(b);
    }

    const noteInput = document.createElement('input');
    noteInput.className = 'note';
    noteInput.placeholder = 'Note rapide (Entrée)…';
    noteInput.value = (lastCapture && lastCapture.note) || '';
    noteInput.addEventListener('focus', () => clearTimeout(dismissTimer));
    noteInput.addEventListener('keydown', async (e) => {
      e.stopPropagation();
      if (e.key === 'Enter' && lastCapture) {
        lastCapture.note = noteInput.value.trim();
        await persistCapture(lastCapture);
        cleanup();
      } else if (e.key === 'Escape') {
        cleanup();
      }
    });
    bar.appendChild(noteInput);

    const undoBtn = document.createElement('button');
    undoBtn.className = 'btn danger';
    undoBtn.textContent = 'Annuler';
    undoBtn.addEventListener('click', async (e) => {
      e.stopPropagation();
      if (lastCapture?.id) {
        await sendRuntimeMessage({ type: 'DELETE_BUG_CAPTURE', id: lastCapture.id });
      }
      cleanup();
    });
    bar.appendChild(undoBtn);

    bar.onmouseenter = () => clearTimeout(dismissTimer);
    bar.onmouseleave = () => scheduleDismiss(2600);
    scheduleDismiss(3800);
  }

  async function captureElement(el) {
    picking = false;
    shield.style.display = 'none';
    lastTargetEl = el;
    box.style.display = 'none';
    tip.style.display = 'none';
    const capture = buildElementCapture(el, 'auto', 'element');
    const res = await persistCapture(capture);
    renderSavedBar(res?.count || 1);
  }

  async function capturePage() {
    picking = false;
    shield.style.display = 'none';
    box.style.display = 'none';
    tip.style.display = 'none';
    const capture = buildPageCapture('auto');
    const res = await persistCapture(capture);
    renderSavedBar(res?.count || 1, `Page capturée (#${res?.count || 1})`);
  }

  function pickAtPoint(clientX, clientY) {
    shield.style.pointerEvents = 'none';
    const hit = deepElementFromPoint(clientX, clientY);
    if (picking) shield.style.pointerEvents = 'auto';
    return hit;
  }

  let moveRaf = 0;
  let lastMoveX = 0;
  let lastMoveY = 0;

  function flushMouseMove() {
    moveRaf = 0;
    if (!picking) return;
    const { el, offsetX, offsetY } = pickAtPoint(lastMoveX, lastMoveY);
    if (!el || el === host || host.contains(el)) return;
    // Element-identity skip: avoid expensive getComputedStyle + DOM updates when hovering the same node
    if (el === hovered) return;
    hovered = el;
    const r = el.getBoundingClientRect();
    const left = r.left + offsetX;
    const top = r.top + offsetY;
    const bottom = r.bottom + offsetY;
    box.style.display = 'block';
    box.style.left = `${left}px`;
    box.style.top = `${top}px`;
    box.style.width = `${Math.max(2, r.width)}px`;
    box.style.height = `${Math.max(2, r.height)}px`;

    let info = (el.ownerDocument !== document ? 'iframe › ' : '') + getReadableSelector(el);
    try {
      const { win } = getElView(el);
      const cs = win.getComputedStyle(el);
      info += ` | fg:${cs.color} bg:${cs.backgroundColor}`;
    } catch {}
    tip.textContent = info;
    tip.style.display = 'block';
    tip.style.left = `${Math.min(window.innerWidth - 350, Math.max(8, left))}px`;
    tip.style.top = `${top > 36 ? top - 28 : Math.min(window.innerHeight - 32, bottom + 6)}px`;
  }

  function onMouseMove(e) {
    if (!picking) return;
    const path = typeof e.composedPath === 'function' ? e.composedPath() : [];
    if (path.includes(bar)) return;
    lastMoveX = e.clientX;
    lastMoveY = e.clientY;
    if (!moveRaf) {
      moveRaf = typeof requestAnimationFrame === 'function'
        ? requestAnimationFrame(flushMouseMove)
        : setTimeout(flushMouseMove, 16);
    }
  }

  function onClick(e) {
    if (!picking) return;
    const path = typeof e.composedPath === 'function' ? e.composedPath() : [];
    if (path.includes(bar)) return;
    e.preventDefault();
    e.stopPropagation();
    e.stopImmediatePropagation();
    const target = hovered || pickAtPoint(e.clientX, e.clientY).el;
    if (target && target !== host) captureElement(target);
  }

  function onKeyDown(e) {
    if (e.key === 'Escape') {
      e.preventDefault();
      cleanup();
      return;
    }
    if (!picking) return;
    if (e.key === 'f' || e.key === 'F') {
      e.preventDefault();
      triggerFlickerMode(hovered);
    } else if (e.key === 'p' || e.key === 'P') {
      e.preventDefault();
      capturePage();
    }
  }

  function cleanup() {
    clearTimeout(dismissTimer);
    if (moveRaf) {
      if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(moveRaf);
      else clearTimeout(moveRaf);
      moveRaf = 0;
    }
    window.removeEventListener('mousemove', onMouseMove, true);
    window.removeEventListener('click', onClick, true);
    window.removeEventListener('keydown', onKeyDown, true);
    host.remove();
    delete window.__dlBugCaptureCleanup;
  }

  window.__dlBugCaptureCleanup = cleanup;
  (document.documentElement || document.body).appendChild(host);
  renderPickingBar();
  window.addEventListener('mousemove', onMouseMove, true);
  window.addEventListener('click', onClick, true);
  window.addEventListener('keydown', onKeyDown, true);
}

mountBugCapture();
