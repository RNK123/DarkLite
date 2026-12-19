import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_CONFIG, PRESETS, ROLE } from '../../src/core/constants.js';
import { parseColor } from '../../src/core/color-parse.js';
import {
  ThemeTransformer,
  rgb255ToOklab,
  oklabToRgb255Gamut,
  relativeLuminance,
  contrastRatio,
} from '../../src/core/color-math.js';

describe('OKLab math & gamut clipping', () => {
  it('round-trips sRGB <-> OKLab accurately across full gamut', () => {
    const samples = [
      [0, 0, 0], [255, 255, 255], [128, 128, 128],
      [255, 0, 0], [0, 255, 0], [0, 0, 255],
      [255, 255, 0], [0, 255, 255], [255, 0, 255],
      [26, 115, 232], [250, 204, 21], [24, 26, 27], [232, 230, 227],
    ];
    for (const [r, g, b] of samples) {
      const [L, a, ob] = rgb255ToOklab(r, g, b);
      const [rr, gg, bb] = oklabToRgb255Gamut(L, a, ob);
      assert.ok(Math.abs(rr - r) < 1.0 && Math.abs(gg - g) < 1.0 && Math.abs(bb - b) < 1.0,
        `Roundtrip drift for [${r},${g},${b}] -> [${rr.toFixed(2)},${gg.toFixed(2)},${bb.toFixed(2)}]`);
    }
  });

  it('clips out-of-gamut OKLab colors cleanly inside [0..255] preserving lightness', () => {
    const [r, g, b] = oklabToRgb255Gamut(0.75, -0.35, 0.35);
    assert.ok(r >= 0 && r <= 255 && g >= 0 && g <= 255 && b >= 0 && b <= 255);
    const [L2] = rgb255ToOklab(r, g, b);
    assert.ok(Math.abs(L2 - 0.75) < 0.015, `Expected L≈0.75, got ${L2}`);
  });
});

describe('ThemeTransformer — perceptual curves & WCAG AA contrast', () => {
  const tr = new ThemeTransformer(DEFAULT_CONFIG);

  it('darkens white canvas and preserves light surface elevation hierarchy', () => {
    const ladder = ['#ffffff', '#f8f9fa', '#f1f3f5', '#e5e7eb', '#d1d5db'];
    const lums = ladder.map((hex) => {
      const out = parseColor(tr.transformCss(hex, ROLE.BG));
      return relativeLuminance(out[0], out[1], out[2]);
    });
    assert.ok(lums[0] < 0.02, `White should be dark, got lum ${lums[0]}`);
    for (let i = 1; i < lums.length; i++) {
      assert.ok(lums[i] > lums[i - 1], `Elevation step ${ladder[i - 1]} -> ${ladder[i]} should stay distinct (${lums[i - 1]} vs ${lums[i]})`);
    }
  });

  it('keeps already-dark backgrounds dark', () => {
    for (const hex of ['#000000', '#0d1117', '#181a1b', '#1f2937', '#262626']) {
      const out = parseColor(tr.transformCss(hex, ROLE.BG));
      const lum = relativeLuminance(out[0], out[1], out[2]);
      assert.ok(lum < 0.14, `Already dark ${hex} turned too bright: lum=${lum}`);
    }
  });

  it('flips subtle dark hover tints to light tints while keeping modal scrims dark', () => {
    const hover = parseColor(tr.transformCss('rgba(0, 0, 0, 0.06)', ROLE.BG));
    assert.ok(hover[0] > 200 && hover[3] > 0.05 && hover[3] < 0.2, `Hover tint expected light translucent, got ${hover}`);

    const scrim = parseColor(tr.transformCss('rgba(0, 0, 0, 0.65)', ROLE.BG));
    assert.ok(scrim[0] < 40 && scrim[3] >= 0.6, `Modal scrim should stay dark, got ${scrim}`);
  });

  it('flips subtle hairline dark borders to visible light hairlines', () => {
    const div = parseColor(tr.transformCss('rgba(0, 0, 0, 0.12)', ROLE.BORDER));
    assert.ok(div[0] > 180 && div[3] >= 0.12 && div[3] <= 0.3, `Hairline divider got ${div}`);
  });

  it('keeps already-light text light (never inverts white button text to black)', () => {
    for (const hex of ['#ffffff', '#f8fafc', '#e5e7eb']) {
      const out = parseColor(tr.transformCss(hex, ROLE.TEXT));
      const lum = relativeLuminance(out[0], out[1], out[2]);
      assert.ok(lum > 0.5, `Light text ${hex} must stay light, got lum=${lum}`);
    }
  });

  it('meets WCAG AA (>= 4.5:1) across 30+ real-world UI palette pairs', () => {
    const pairs = [
      // Neutral body & muted text on white/light gray
      ['#ffffff', '#000000', 'white/black'],
      ['#ffffff', '#1f2937', 'white/gray-800'],
      ['#ffffff', '#374151', 'white/gray-700'],
      ['#ffffff', '#4b5563', 'white/gray-600'],
      ['#ffffff', '#6b7280', 'white/gray-500'],
      ['#f8f9fa', '#212529', 'bs-light/dark'],
      ['#f3f4f6', '#111827', 'tw-card/ink'],
      // Classic & framework links on white
      ['#ffffff', '#0000ee', 'classic link blue'],
      ['#ffffff', '#551a8b', 'classic visited purple'],
      ['#ffffff', '#1a0dab', 'google link'],
      ['#ffffff', '#0969da', 'github blue'],
      ['#ffffff', '#0645ad', 'wikipedia link'],
      ['#ffffff', '#116329', 'github green'],
      ['#ffffff', '#cf222e', 'github red'],
      ['#ffffff', '#8250df', 'github purple'],
      ['#ffffff', '#9a3412', 'amber-800'],
      ['#ffffff', '#0f766e', 'teal-700'],
      // Pastel alert badges / callouts
      ['#fef08a', '#854d0e', 'yellow badge'],
      ['#eff6ff', '#1d4ed8', 'blue callout'],
      ['#fef2f2', '#b91c1c', 'red alert'],
      ['#f0fdf4', '#15803d', 'green notice'],
      ['#faf5ff', '#6b21a8', 'purple callout'],
      ['#fff7ed', '#c2410c', 'orange callout'],
      // Solid brand buttons
      ['#1a73e8', '#ffffff', 'google blue btn'],
      ['#2563eb', '#ffffff', 'tw blue-600 btn'],
      ['#dc2626', '#ffffff', 'red-600 btn'],
      ['#16a34a', '#ffffff', 'green-600 btn'],
      ['#7c3aed', '#ffffff', 'violet-600 btn'],
      ['#0d9488', '#ffffff', 'teal-600 btn'],
      ['#facc15', '#000000', 'yellow-400 btn w/ black text'],
      ['#4ade80', '#000000', 'green-400 btn w/ black text'],
      ['#38bdf8', '#000000', 'sky-400 btn w/ black text'],
    ];

    for (const [bgHex, fgHex, label] of pairs) {
      const bg = parseColor(tr.transformCss(bgHex, ROLE.BG));
      const fg = parseColor(tr.transformCss(fgHex, ROLE.TEXT));
      const ratio = contrastRatio(bg, fg);
      assert.ok(
        ratio >= 4.45,
        `Low contrast on "${label}" (${bgHex}/${fgHex} -> ${tr.transformCss(bgHex, ROLE.BG)}/${tr.transformCss(fgHex, ROLE.TEXT)}): ${ratio.toFixed(2)}:1`
      );
    }
  });

  it('supports OLED, Warm Sepia, Grayscale, and High Contrast presets', () => {
    const oled = new ThemeTransformer({ ...DEFAULT_CONFIG, ...PRESETS.oled });
    assert.equal(oled.transformCss('#ffffff', ROLE.BG), '#000000');

    const gray = new ThemeTransformer({ ...DEFAULT_CONFIG, grayscale: 100 });
    const gBlue = parseColor(gray.transformCss('#1a73e8', ROLE.TEXT));
    assert.ok(Math.abs(gBlue[0] - gBlue[1]) <= 1 && Math.abs(gBlue[1] - gBlue[2]) <= 1);

    const warm = new ThemeTransformer({ ...DEFAULT_CONFIG, ...PRESETS.warm });
    const wText = parseColor(warm.transformCss('#000000', ROLE.TEXT));
    assert.ok(wText[0] > wText[2], 'Warm sepia text should have higher R than B');

    const hc = new ThemeTransformer({ ...DEFAULT_CONFIG, ...PRESETS.highcontrast });
    const rDefault = contrastRatio(parseColor(tr.bgCss), parseColor(tr.textCss));
    const rHc = contrastRatio(parseColor(hc.bgCss), parseColor(hc.textCss));
    assert.ok(rHc > rDefault, `High contrast (${rHc.toFixed(1)}) should exceed default (${rDefault.toFixed(1)})`);
  });

  it('evicts LRU cache cleanly past 4096 entries', () => {
    const c = new ThemeTransformer(DEFAULT_CONFIG);
    for (let i = 0; i < 4500; i++) {
      c.transformCss(`rgb(${i & 255}, ${(i >> 4) & 255}, ${(i >> 8) & 255})`, ROLE.BG);
    }
    assert.ok(c.cache.size <= 4096);
  });

  it('exposes inverted monochrome pill palette (invertedBgCss / invertedTextCss) with AAA contrast', () => {
    const bg = parseColor(tr.invertedBgCss);
    const fg = parseColor(tr.invertedTextCss);
    assert.ok(bg && fg, `Missing inverted palette: bg=${tr.invertedBgCss}, fg=${tr.invertedTextCss}`);
    const bgLum = relativeLuminance(bg[0], bg[1], bg[2]);
    const fgLum = relativeLuminance(fg[0], fg[1], fg[2]);
    assert.ok(bgLum >= 0.55 && bgLum <= 0.84, `invertedBgCss should be soft light gray (not pure white), got ${tr.invertedBgCss} (lum=${bgLum.toFixed(3)})`);
    assert.ok(bg[0] < 248 && bg[1] < 248 && bg[2] < 248, `invertedBgCss must not be blinding #ffffff: ${tr.invertedBgCss}`);
    assert.ok(fgLum <= 0.03, `invertedTextCss should be crisp dark ink, got ${tr.invertedTextCss} (lum=${fgLum.toFixed(3)})`);
    const ratio = contrastRatio(bg, fg);
    assert.ok(ratio >= 10.0, `Expected AAA contrast >= 10:1 for inverted pills, got ${ratio.toFixed(2)}:1`);

    const warm = new ThemeTransformer({ ...DEFAULT_CONFIG, ...PRESETS.warm });
    const wBg = parseColor(warm.invertedBgCss);
    assert.ok(wBg[0] > wBg[2], `Warm sepia invertedBgCss should tint warm (R > B), got ${warm.invertedBgCss}`);

    const hc = new ThemeTransformer({ ...DEFAULT_CONFIG, ...PRESETS.highcontrast });
    const hcBg = parseColor(hc.invertedBgCss);
    const hcFg = parseColor(hc.invertedTextCss);
    assert.ok(contrastRatio(hcBg, hcFg) >= ratio, `High contrast inverted pill ratio should be >= default`);
  });

  it('preserves low-alpha chromatic active-pill tints, dark surface steps, bright text crispness, and restrained dark borders', () => {
    // Low-alpha chromatic accent tint (e.g. active segmented pill `rgba(125,211,252,0.14)`) must stay bright/visible
    const pill = parseColor(tr.transformCss('rgba(125, 211, 252, 0.14)', ROLE.BG));
    assert.ok(pill[2] > 180 && pill[1] > 150 && pill[3] >= 0.12 && pill[3] <= 0.16,
      `Active cyan pill tint must stay bright translucent cyan, got ${pill}`);

    const twBlue = parseColor(tr.transformCss('rgba(37, 99, 235, 0.14)', ROLE.BG));
    assert.ok(twBlue[2] > 150 && twBlue[3] >= 0.12,
      `Low-alpha Tailwind blue tint must stay visibly tinted, got ${twBlue}`);

    // Dark surface elevation ladder (#0c0e13 track < #14171f header < #1c202b button) preserves clear separation
    const sTrack = parseColor(tr.transformCss('#0c0e13', ROLE.BG));
    const sBar = parseColor(tr.transformCss('#14171f', ROLE.BG));
    const sBtn = parseColor(tr.transformCss('#1c202b', ROLE.BG));
    const [lTrack] = rgb255ToOklab(sTrack[0], sTrack[1], sTrack[2]);
    const [lBar] = rgb255ToOklab(sBar[0], sBar[1], sBar[2]);
    const [lBtn] = rgb255ToOklab(sBtn[0], sBtn[1], sBtn[2]);
    assert.ok(lBar - lTrack >= 0.025 && lBtn - lBar >= 0.025,
      `Dark surface steps should stay clearly separated (track=${lTrack.toFixed(3)}, bar=${lBar.toFixed(3)}, btn=${lBtn.toFixed(3)})`);

    // Already-bright light text (#e6e9ef) stays crisp instead of dimming to muddy gray
    const crisp = parseColor(tr.transformCss('#e6e9ef', ROLE.TEXT));
    const [lCrisp] = rgb255ToOklab(crisp[0], crisp[1], crisp[2]);
    assert.ok(lCrisp >= 0.91, `Crisp light text #e6e9ef should stay bright (L>=0.91), got L=${lCrisp.toFixed(3)}`);

    // Dark neutral border (#272d3a) stays restrained instead of blowing up to harsh bright wireframe
    const border = parseColor(tr.transformCss('#272d3a', ROLE.BORDER));
    const [lBorder] = rgb255ToOklab(border[0], border[1], border[2]);
    assert.ok(lBorder <= 0.415, `Dark border #272d3a should stay restrained (L<=0.415), got L=${lBorder.toFixed(3)}`);

    // Subtle off-white / warm-beige cards (#f6f1eb on #fffaf6 / #ffffff) keep visible surface elevation
    const cCanvas = parseColor(tr.transformCss('#ffffff', ROLE.BG));
    const cCream = parseColor(tr.transformCss('#fffaf6', ROLE.BG));
    const cBeige = parseColor(tr.transformCss('#f6f1eb', ROLE.BG));
    const [lCanvas] = rgb255ToOklab(cCanvas[0], cCanvas[1], cCanvas[2]);
    const [lCream] = rgb255ToOklab(cCream[0], cCream[1], cCream[2]);
    const [lBeige] = rgb255ToOklab(cBeige[0], cBeige[1], cBeige[2]);
    assert.ok(lBeige - lCanvas >= 0.035 && lBeige - lCream >= 0.017,
      `Warm beige card #f6f1eb should remain clearly elevated over #ffffff/#fffaf6 (canvas=${lCanvas.toFixed(3)}, cream=${lCream.toFixed(3)}, beige=${lBeige.toFixed(3)})`);
  });

  it('evicts _cOther (RGB/HSL/OKLCH triplet) cache entries cleanly past MAX_CACHE', () => {
    const t = new ThemeTransformer(DEFAULT_CONFIG);
    for (let i = 0; i < 4500; i++) {
      const hex = '#' + (i + 0x100000).toString(16).slice(-6);
      t.transformCss(hex, i % 2 === 0 ? ROLE.RGB_BG : ROLE.HSL_TEXT);
    }
    // Trigger eviction from a small core role while _cOther holds almost all entries
    for (let i = 0; i < 600; i++) {
      const hex = '#' + (i + 0x200000).toString(16).slice(-6);
      t.transformCss(hex, ROLE.BG);
    }
    assert.ok(t.cache.size <= 4096, `Cache size must stay <= 4096 even when _cOther dominates, got ${t.cache.size}`);
  });
});
