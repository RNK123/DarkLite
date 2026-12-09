// Lightweight configuration, presets, schedule, and hostname helpers.
// Kept separate from CSS color/property tables so background/popup/options bundles stay ultra-small.

export const PRESETS = Object.freeze({
  default: {
    id: 'default',
    labelFr: 'Classique',
    labelEn: 'Classic',
    bgColor: '#181a1b',
    textColor: '#e8e6e3',
    brightness: 100,
    contrast: 100,
    sepia: 0,
    grayscale: 0,
  },
  oled: {
    id: 'oled',
    labelFr: 'OLED Noir',
    labelEn: 'OLED Black',
    bgColor: '#000000',
    textColor: '#e6e6e6',
    brightness: 100,
    contrast: 106,
    sepia: 0,
    grayscale: 0,
  },
  slate: {
    id: 'slate',
    labelFr: 'Ardoise',
    labelEn: 'Slate',
    bgColor: '#0d1117',
    textColor: '#e6edf3',
    brightness: 100,
    contrast: 102,
    sepia: 0,
    grayscale: 0,
  },
  warm: {
    id: 'warm',
    labelFr: 'Nuit chaude',
    labelEn: 'Warm Night',
    bgColor: '#1c1917',
    textColor: '#e7e1d6',
    brightness: 100,
    contrast: 98,
    sepia: 22,
    grayscale: 0,
  },
  nord: {
    id: 'nord',
    labelFr: 'Nord',
    labelEn: 'Nord',
    bgColor: '#1c2128',
    textColor: '#dce3ec',
    brightness: 102,
    contrast: 96,
    sepia: 0,
    grayscale: 0,
  },
  midnight: {
    id: 'midnight',
    labelFr: 'Minuit',
    labelEn: 'Midnight',
    bgColor: '#101522',
    textColor: '#e2e8f5',
    brightness: 100,
    contrast: 102,
    sepia: 0,
    grayscale: 0,
  },
  amethyst: {
    id: 'amethyst',
    labelFr: 'Crépuscule',
    labelEn: 'Twilight',
    bgColor: '#1a1826',
    textColor: '#e4e0f2',
    brightness: 100,
    contrast: 100,
    sepia: 0,
    grayscale: 0,
  },
  highcontrast: {
    id: 'highcontrast',
    labelFr: 'Contraste +',
    labelEn: 'High Contrast',
    bgColor: '#0b0c0d',
    textColor: '#f7f7f5',
    brightness: 104,
    contrast: 118,
    sepia: 0,
    grayscale: 0,
  },
});

export const DEFAULT_CONFIG = Object.freeze({
  enabled: true,
  mode: 'dynamic',
  preset: 'default',
  bgColor: '#181a1b',
  textColor: '#e8e6e3',
  brightness: 100,
  contrast: 100,
  sepia: 0,
  grayscale: 0,
  imageDim: 100,
  smartIcons: true,
  autoDetectDark: true,
  skipCanvasApps: true,
  syncSettings: false,
  listMode: 'exclude',
  excludedSites: [],
  includedSites: [],
  siteOverrides: {},
  customCss: {},
  schedule: {
    mode: 'manual',
    start: '20:00',
    end: '07:00',
  },
  language: 'auto',
});

export function mergeConfig(raw) {
  const c = raw && typeof raw === 'object' ? raw : {};
  const sched = c.schedule && typeof c.schedule === 'object' ? c.schedule : {};
  return {
    ...DEFAULT_CONFIG,
    ...c,
    syncSettings: !!c.syncSettings,
    excludedSites: Array.isArray(c.excludedSites) ? c.excludedSites.filter(Boolean) : [],
    includedSites: Array.isArray(c.includedSites) ? c.includedSites.filter(Boolean) : [],
    siteOverrides: c.siteOverrides && typeof c.siteOverrides === 'object' ? { ...c.siteOverrides } : {},
    customCss: c.customCss && typeof c.customCss === 'object' ? { ...c.customCss } : {},
    schedule: {
      mode: sched.mode === 'system' || sched.mode === 'time' ? sched.mode : 'manual',
      start: typeof sched.start === 'string' && /^\d{2}:\d{2}$/.test(sched.start) ? sched.start : '20:00',
      end: typeof sched.end === 'string' && /^\d{2}:\d{2}$/.test(sched.end) ? sched.end : '07:00',
    },
  };
}

export function isScheduleActive(schedule, now = new Date(), prefersDark = false) {
  if (!schedule || schedule.mode === 'manual') return true;
  if (schedule.mode === 'system') return !!prefersDark;
  if (schedule.mode === 'time') {
    const [sh, sm] = schedule.start.split(':').map(Number);
    const [eh, em] = schedule.end.split(':').map(Number);
    const cur = now.getHours() * 60 + now.getMinutes();
    const start = sh * 60 + sm;
    const end = eh * 60 + em;
    if (start === end) return true;
    return start < end ? (cur >= start && cur < end) : (cur >= start || cur < end);
  }
  return true;
}

export function normalizeHost(hostOrUrl) {
  if (!hostOrUrl) return '';
  const raw = typeof hostOrUrl === 'string' ? hostOrUrl : String(hostOrUrl);
  const len = raw.length;
  // Fast zero-regex path for already-clean lowercase hostnames (99% of `location.hostname` calls!)
  if (len > 0 && raw.charCodeAt(0) > 32 && raw.charCodeAt(len - 1) > 32) {
    let clean = true;
    for (let i = 0; i < len; i++) {
      const c = raw.charCodeAt(i);
      if ((c >= 65 && c <= 90) || c === 47 || c === 58 || c === 42) { clean = false; break; }
    }
    if (clean) return raw;
  }
  let s = raw.trim().toLowerCase();
  if (s.includes('://')) {
    try { s = new URL(s).hostname.toLowerCase(); } catch { return ''; }
  }
  return s.replace(/\/.*$/, '').replace(/:\d+$/, '').replace(/^\*\./, '');
}

export function hostMatchesPattern(host, pattern) {
  const h = normalizeHost(host);
  const p = normalizeHost(pattern);
  if (!h || !p) return false;
  return h === p || h.endsWith('.' + p);
}

export function computeThemeHash(theme) {
  return [
    'c10',
    theme.mode || 'dynamic',
    theme.bgColor || '#181a1b',
    theme.textColor || '#e8e6e3',
    theme.brightness ?? 100,
    theme.contrast ?? 100,
    theme.sepia ?? 0,
    theme.grayscale ?? 0,
    theme.imageDim ?? 100,
    theme.smartIcons ? 1 : 0,
  ].join('|');
}

export const CANVAS_APP_HOSTS = [
  'figma.com', 'excalidraw.com', 'miro.com', 'canva.com', 'photopea.com',
  'tldraw.com', 'app.diagrams.net', 'draw.io', 'framer.com', 'sketch.com',
  'spline.design', 'vectr.com', 'pixlr.com',
];
const CANVAS_APP_SET = new Set(CANVAS_APP_HOSTS);

export function isCanvasApp(host) {
  let h = normalizeHost(host);
  if (!h) return false;
  while (h) {
    if (CANVAS_APP_SET.has(h)) return true;
    const dot = h.indexOf('.');
    if (dot === -1) break;
    h = h.slice(dot + 1);
  }
  return false;
}
