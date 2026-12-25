// DarkLite visual bug capture data model, normalization, clustering & Markdown export.
// Shared between the MV3 extension (bug-capture.js / bg-bugs.js) and Node CLI tools (read-bugs.mjs / triage.mjs).

export const BUG_INBOX_KEY = 'dlBugInbox';
export const MAX_BUG_ENTRIES = 60;
const BUG_TAGS = ['auto', 'contrast', 'flicker', 'icon', 'bg', 'layout', 'other'];

const TAG_SET = new Set(BUG_TAGS);
const DESTRUCTIVE_BLENDS = new Set(['multiply', 'darken', 'color-burn', 'difference', 'exclusion']);

function capStr(v, max) {
  if (typeof v !== 'string') return '';
  return v.length > max ? v.slice(0, max) : v;
}

export function sanitizeCaptureUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return '';
  try {
    const u = new URL(rawUrl);
    if (u.protocol === 'http:' || u.protocol === 'https:') {
      return `${u.origin}${u.pathname}`;
    }
    return capStr(`${u.protocol}//${u.host}${u.pathname}`, 260);
  } catch {
    return capStr(rawUrl.split(/[?#]/)[0], 260);
  }
}

function stripScripts(html) {
  return capStr(
    String(html || '').replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, ''),
    1400
  );
}

function normalizePlainObj(obj, maxEntries, maxValLen) {
  const out = {};
  if (!obj || typeof obj !== 'object') return out;
  let count = 0;
  for (const [k, v] of Object.entries(obj)) {
    if (count >= maxEntries) break;
    if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
    if (v === undefined || v === null || v === '') continue;
    out[capStr(String(k), 64)] = capStr(String(v), maxValLen);
    count++;
  }
  return out;
}

export function normalizeBugCapture(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const ts = typeof src.ts === 'number' && Number.isFinite(src.ts) ? src.ts : Date.now();
  const id = capStr(typeof src.id === 'string' && src.id.trim() ? src.id.trim() : `bug-${ts}-${Math.random().toString(36).slice(2, 7)}`, 64);
  const url = sanitizeCaptureUrl(src.url || '');
  let host = capStr(typeof src.host === 'string' ? src.host.trim().toLowerCase() : '', 120);
  if (!host && url) {
    try { host = new URL(url).hostname.toLowerCase(); } catch {}
  }
  const tag = TAG_SET.has(src.tag) ? src.tag : 'auto';
  const mode = src.mode === 'page' || src.mode === 'flicker' ? src.mode : 'element';
  const r = src.rect && typeof src.rect === 'object' ? src.rect : {};
  const rect = {
    x: Math.round(Number(r.x) || 0),
    y: Math.round(Number(r.y) || 0),
    w: Math.max(0, Math.round(Number(r.w) || 0)),
    h: Math.max(0, Math.round(Number(r.h) || 0)),
  };

  const ancestors = Array.isArray(src.ancestors)
    ? src.ancestors.slice(0, 6).map((a) => ({
        sel: capStr(a?.sel || '', 120),
        bg: capStr(a?.bg || '', 80),
        color: capStr(a?.color || '', 80),
        filter: capStr(a?.filter || '', 80),
        blend: capStr(a?.blend || '', 32),
        dlAttrs: normalizePlainObj(a?.dlAttrs, 8, 40),
      }))
    : [];

  const matchedRules = Array.isArray(src.matchedRules)
    ? src.matchedRules.slice(0, 12).map((s) => capStr(String(s || ''), 320)).filter(Boolean)
    : [];

  const auditHits = Array.isArray(src.auditHits)
    ? src.auditHits.slice(0, 10).map((h) => ({
        type: capStr(h?.type || '', 40),
        severity: h?.severity === 'high' ? 'high' : 'medium',
        pattern: capStr(h?.pattern || '', 64),
        selector: capStr(h?.selector || '', 160),
        summary: capStr(h?.summary || '', 160),
      }))
    : [];

  const flickerTimeline = Array.isArray(src.flickerTimeline)
    ? src.flickerTimeline.slice(0, 24).map((ev) => ({
        tMs: Math.max(0, Math.round(Number(ev?.tMs) || 0)),
        kind: capStr(ev?.kind || 'style', 32),
        target: capStr(ev?.target || '', 120),
        detail: capStr(ev?.detail || '', 180),
      }))
    : [];

  return {
    id,
    ts,
    url,
    host: host || 'unknown',
    title: capStr(src.title || '', 120),
    version: capStr(src.version || '', 24),
    tag,
    note: capStr(src.note || '', 240),
    mode,
    selector: capStr(src.selector || '', 240),
    tagName: capStr(String(src.tagName || '').toUpperCase(), 32),
    outerHTML: stripScripts(src.outerHTML || ''),
    rect,
    computed: normalizePlainObj(src.computed, 20, 140),
    dlAttrs: normalizePlainObj(src.dlAttrs, 12, 48),
    ancestors,
    cssVars: normalizePlainObj(src.cssVars, 24, 100),
    matchedRules,
    auditHits,
    flickerTimeline,
    engineState: src.engineState && typeof src.engineState === 'object'
      ? normalizePlainObj(src.engineState, 10, 64)
      : null,
  };
}

export function inferRootCauseKey(entry) {
  if (!entry || typeof entry !== 'object') return 'auto:unknown';
  const timeline = entry.flickerTimeline || [];
  const dlAttrs = entry.dlAttrs || {};
  const hasInvCtrl = Boolean(
    dlAttrs['data-dl-inv-ctrl'] ||
    (entry.ancestors || []).some((a) => a.dlAttrs && a.dlAttrs['data-dl-inv-ctrl']) ||
    timeline.some((e) => (e.detail || '').includes('data-dl-inv-ctrl'))
  );

  if (entry.tag === 'flicker' || entry.mode === 'flicker' || timeline.length > 0) {
    return hasInvCtrl ? 'flicker:inv-ctrl' : 'flicker:transition-or-style';
  }
  if (entry.auditHits && entry.auditHits.length > 0 && entry.auditHits[0].pattern) {
    return `audit:${entry.auditHits[0].pattern}`;
  }
  const blend = (entry.computed?.mixBlendMode || '').toLowerCase();
  if (DESTRUCTIVE_BLENDS.has(blend)) {
    return 'media:destructive-blend-mode';
  }
  if (entry.tag === 'icon' || entry.tagName === 'SVG' || entry.tagName === 'IMG') {
    return entry.tagName === 'SVG' ? 'icon:svg-or-wordmark' : 'icon:media-or-logo';
  }
  if (entry.tag === 'contrast') {
    const colorStr = entry.computed?.color || '';
    if (/rgba?\([^)]*,\s*0?\.\d+\)/i.test(colorStr) || /color-mix/i.test((entry.matchedRules || []).join(' '))) {
      return 'contrast:translucent-or-color-mix';
    }
    return 'contrast:text-readability';
  }
  if (entry.tag === 'bg') {
    return (entry.computed?.backgroundImage || 'none') !== 'none'
      ? 'surface:gradient-or-bg-image'
      : 'surface:background';
  }
  if (entry.mode === 'page') return `page:${entry.tag || 'auto'}`;
  return `${entry.tag || 'auto'}:${(entry.tagName || 'el').toLowerCase()}`;
}

export function hydrateBugInbox(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const items = Array.isArray(src.items) ? src.items.map(normalizeBugCapture) : [];
  return {
    version: 1,
    updatedAt: typeof src.updatedAt === 'number' ? src.updatedAt : 0,
    items: items.slice(-MAX_BUG_ENTRIES),
  };
}

/**
 * Drop captures from older extension versions after an update.
 * Reports already tagged with `currentVersion` (captured after the update) are kept.
 */
export function pruneBugInboxForVersion(inbox, currentVersion) {
  const cur = hydrateBugInbox(inbox);
  const ver = typeof currentVersion === 'string' ? currentVersion.trim() : '';
  const items = ver ? cur.items.filter((it) => it.version === ver) : [];
  return {
    version: 1,
    updatedAt: Date.now(),
    items,
  };
}

export function appendBugCapture(inbox, rawEntry) {
  const cur = hydrateBugInbox(inbox);
  const entry = normalizeBugCapture(rawEntry);
  const idx = cur.items.findIndex((it) => it.id === entry.id);
  const nextItems = cur.items.slice();
  if (idx >= 0) {
    nextItems[idx] = entry;
  } else {
    nextItems.push(entry);
  }
  const trimmed = nextItems.length > MAX_BUG_ENTRIES
    ? nextItems.slice(nextItems.length - MAX_BUG_ENTRIES)
    : nextItems;
  return {
    version: 1,
    updatedAt: Date.now(),
    items: trimmed,
  };
}

export function clusterBugInbox(inbox) {
  const hydrated = hydrateBugInbox(inbox);
  const map = new Map();
  const hostSet = new Set();
  for (const item of hydrated.items) {
    if (item.host) hostSet.add(item.host);
    const key = inferRootCauseKey(item);
    let grp = map.get(key);
    if (!grp) {
      grp = { key, count: 0, hosts: new Set(), items: [] };
      map.set(key, grp);
    }
    grp.count++;
    if (item.host) grp.hosts.add(item.host);
    grp.items.push(item);
  }
  const groups = [...map.values()]
    .map((g) => ({ key: g.key, count: g.count, hosts: [...g.hosts], items: g.items }))
    .sort((a, b) => b.count - a.count || a.key.localeCompare(b.key));
  return {
    total: hydrated.items.length,
    uniqueHosts: hostSet.size,
    groups,
  };
}

export function formatBugInboxMarkdown(inbox) {
  const hydrated = hydrateBugInbox(inbox);
  const clustered = clusterBugInbox(hydrated);
  const lines = [
    '# DarkLite Browser Bug Capture Inbox',
    '',
    `- **Captures**: ${clustered.total} across **${clustered.uniqueHosts}** host(s)`,
    `- **Updated**: ${hydrated.updatedAt ? new Date(hydrated.updatedAt).toISOString() : 'n/a'}`,
    '',
  ];
  if (clustered.total === 0) {
    lines.push('_No captured bugs in inbox._');
    return lines.join('\n');
  }

  lines.push('## Root-Cause Clusters', '', '| Family | Hits | Hosts |', '| --- | ---: | --- |');
  for (const g of clustered.groups) {
    lines.push(`| \`${g.key}\` | ${g.count} | ${g.hosts.join(', ')} |`);
  }
  lines.push('', '## Captured Repros', '');

  for (const g of clustered.groups) {
    lines.push(`### ${g.key} (${g.count})`, '');
    for (const it of g.items) {
      const when = it.ts ? new Date(it.ts).toISOString().slice(0, 19).replace('T', ' ') : '';
      lines.push(`- **${it.host}** \`[${it.tag}/${it.mode}]\` (${when}, v${it.version || '?'}) — ${it.url}`);
      if (it.note) lines.push(`  - **Note**: ${it.note}`);
      if (it.selector) lines.push(`  - **Selector**: \`${it.selector}\` (${it.rect.w}×${it.rect.h}px)`);
      const c = it.computed || {};
      const styleBits = [
        c.color && `color=${c.color}`,
        c.backgroundColor && `bg=${c.backgroundColor}`,
        c.backgroundImage && c.backgroundImage !== 'none' && `bgImg=${c.backgroundImage.slice(0, 70)}`,
        c.filter && c.filter !== 'none' && `filter=${c.filter}`,
        c.mixBlendMode && c.mixBlendMode !== 'normal' && `blend=${c.mixBlendMode}`,
        c.transition && c.transition !== 'all 0s ease 0s' && c.transition !== 'none' && `transition=${c.transition.slice(0, 60)}`,
      ].filter(Boolean);
      if (styleBits.length) lines.push(`  - **Computed**: ${styleBits.join(' | ')}`);
      const dlKeys = Object.entries(it.dlAttrs || {});
      if (dlKeys.length) lines.push(`  - **DL Attrs**: ${dlKeys.map(([k, v]) => `${k}="${v}"`).join(', ')}`);
      if (it.auditHits.length) {
        lines.push(`  - **Audit hits**: ${it.auditHits.slice(0, 4).map((h) => `${h.pattern} (${h.severity})`).join(', ')}`);
      }
      const varEntries = Object.entries(it.cssVars || {});
      if (varEntries.length) {
        lines.push(`  - **CSS vars**: ${varEntries.slice(0, 10).map(([k, v]) => `\`${k}: ${v}\``).join(', ')}`);
      }
      if (it.matchedRules.length) {
        lines.push(`  - **Matched rules**: \`${it.matchedRules.slice(0, 4).join(' ; ')}\``);
      }
      if (it.flickerTimeline.length) {
        lines.push(`  - **Flicker timeline (${it.flickerTimeline.length} events)**:`);
        for (const ev of it.flickerTimeline.slice(0, 10)) {
          lines.push(`    - \`+${ev.tMs}ms\` [${ev.kind}] \`${ev.target}\`: ${ev.detail}`);
        }
      }
      if (it.outerHTML) {
        lines.push(`  - **HTML**: \`${it.outerHTML.replace(/\s+/g, ' ').slice(0, 260)}\``);
      }
    }
    lines.push('');
  }
  return lines.join('\n');
}
