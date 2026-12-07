// Dual-origin local HTTP server for DarkLite E2E tests and benchmarks.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PHOTO_PATH = path.join(__dirname, 'sample-photo.png');
const LOGO_PATH = path.join(__dirname, 'dark-logo.png');

export function ensureFixtureImages() {
  if (fs.existsSync(PHOTO_PATH) && fs.existsSync(LOGO_PATH)) return;
  const py = `
import math, sys
from PIL import Image, ImageDraw

photo_path, logo_path = sys.argv[1], sys.argv[2]

# Rich colorful sunset landscape PNG (must NEVER be inverted!)
w, h = 640, 220
img = Image.new("RGB", (w, h))
px = img.load()
for y in range(h):
    t = y / (h - 1)
    for x in range(w):
        if y < h * 0.68:
            # Vibrant blue-to-warm-orange sky gradient
            s = y / (h * 0.68)
            r = int(40 + 215 * (s ** 1.1))
            g = int(105 + 90 * math.sin(s * math.pi * 0.85))
            b = int(215 * (1 - s * 0.72))
            # Sun disc
            d = math.hypot(x - w * 0.72, y - h * 0.42)
            if d < 36:
                f = max(0, 1 - d / 36)
                r = min(255, int(r + f * 90))
                g = min(255, int(g + f * 110))
                b = min(255, int(b + f * 40))
        else:
            # Green hills & blue water reflection
            ridge = h * 0.68 + math.sin(x * 0.025) * 14
            if y < ridge:
                r, g, b = 34, 118, 66
            else:
                r, g, b = 32, 92, 148
        px[x, y] = (r, g, b)
img.save(photo_path, optimize=True)

# Transparent monochrome black navbar wordmark PNG (SHOULD be inverted by smartIcons!)
logo = Image.new("RGBA", (120, 32), (0, 0, 0, 0))
draw = ImageDraw.Draw(logo)
draw.ellipse((4, 4, 28, 28), fill=(12, 12, 12, 255))
draw.rectangle((36, 10, 112, 16), fill=(15, 15, 15, 255))
draw.rectangle((36, 20, 92, 25), fill=(15, 15, 15, 255))
logo.save(logo_path, optimize=True)
`;
  execFileSync('python3', ['-c', py, PHOTO_PATH, LOGO_PATH], { stdio: 'inherit' });
}

function buildStressHtml(ruleCount = 10000, nodeCount = 2500, inlineCount = 400, varCount = 300) {
  const vars = [];
  for (let i = 0; i < varCount; i++) {
    const shade = 240 + (i % 15);
    vars.push(`--tok-bg-${i}: rgb(${shade}, ${shade}, ${shade});`);
    vars.push(`--tok-fg-${i}: rgb(${20 + (i % 40)}, ${24 + (i % 40)}, ${30 + (i % 40)});`);
    vars.push(`--tok-sp-${i}: ${(i % 16) + 2}px;`);
  }
  const rules = [`:root { ${vars.join(' ')} }`, `body { margin: 0; padding: 16px; background: #ffffff; color: #1f2937; font: 13px/1.4 system-ui, sans-serif; }`];
  // ~75% layout-only rules, ~25% color-bearing rules (realistic distribution like Tailwind/Bootstrap/GitHub!)
  for (let i = 0; i < ruleCount; i++) {
    const m = i % 12;
    if (m === 0) {
      rules.push(`.c-${i} { background-color: var(--tok-bg-${i % varCount}); color: var(--tok-fg-${i % varCount}); border: 1px solid #e5e7eb; }`);
    } else if (m === 4) {
      rules.push(`.c-${i} { background: linear-gradient(90deg, #ffffff, #f3f4f6); color: #0969da; box-shadow: 0 1px 3px rgba(0,0,0,0.08); }`);
    } else if (m === 8) {
      const r = 220 + (i % 35);
      rules.push(`.c-${i} { background-color: rgb(${r},${r},${Math.min(255, r + 5)}); border-bottom: 1px solid rgba(0,0,0,0.1); }`);
    } else {
      rules.push(`.c-${i} { display: block; padding: ${(i % 8) + 2}px; margin: 1px 0; font-size: ${12 + (i % 4)}px; line-height: 1.4; }`);
    }
  }
  const nodes = [];
  for (let i = 0; i < nodeCount; i++) {
    const cls = `c-${(i * 4) % ruleCount}`;
    const inl = i < inlineCount ? ` style="background-color:#fafafa;color:#222;border:1px solid #ddd"` : '';
    nodes.push(`<div class="${cls}"${inl}>Row #${i} — stress benchmark item <a href="#">link</a></div>`);
  }
  return `<!DOCTYPE html><html><head><meta charset="utf-8"><title>Stress ${ruleCount} Rules</title><style id="bigSheet">${rules.join('\n')}</style></head><body><h1>Stress Page (${ruleCount} CSS rules, ${nodeCount} DOM nodes, ${varCount * 3} vars, ${inlineCount} inline)</h1><div id="rows">${nodes.join('')}</div></body></html>`;
}

export async function startFixtureServers() {
  ensureFixtureImages();
  const stressCache = buildStressHtml(10000, 2500, 400, 300);

  // Secondary CDN server WITHOUT Access-Control-Allow-Origin (triggers genuine SecurityError!)
  const cdnServer = http.createServer((req, res) => {
    if (req.url === '/cross-origin.css') {
      res.writeHead(200, { 'Content-Type': 'text/css; charset=utf-8' });
      res.end(fs.readFileSync(path.join(__dirname, 'cross-origin.css')));
      return;
    }
    res.writeHead(404);
    res.end('Not found');
  });

  await new Promise((resolve) => cdnServer.listen(0, '127.0.0.1', resolve));
  const cdnPort = cdnServer.address().port;
  const cdnCssUrl = `http://127.0.0.1:${cdnPort}/cross-origin.css`;

  const mainServer = http.createServer((req, res) => {
    const urlPath = (req.url || '/').split('?')[0];
    if (urlPath === '/sample-photo.png') {
      res.writeHead(200, { 'Content-Type': 'image/png' });
      res.end(fs.readFileSync(PHOTO_PATH));
      return;
    }
    if (urlPath === '/dark-logo.png') {
      res.writeHead(200, { 'Content-Type': 'image/png' });
      res.end(fs.readFileSync(LOGO_PATH));
      return;
    }
    if (urlPath === '/stress-10k.html') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(stressCache);
      return;
    }
    const safe = path.basename(urlPath === '/' ? 'news-portal.html' : urlPath);
    const fp = path.join(__dirname, safe);
    if (fs.existsSync(fp) && fp.endsWith('.html')) {
      let html = fs.readFileSync(fp, 'utf8');
      if (safe === 'cross-origin.html') {
        html = html.replace('CROSS_ORIGIN_CSS_URL', cdnCssUrl);
      }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(html);
      return;
    }
    res.writeHead(404);
    res.end('Not found');
  });

  await new Promise((resolve) => mainServer.listen(0, '127.0.0.1', resolve));
  const mainPort = mainServer.address().port;

  return {
    baseUrl: `http://127.0.0.1:${mainPort}`,
    cdnUrl: `http://127.0.0.1:${cdnPort}`,
    close: () => Promise.all([
      new Promise((r) => mainServer.close(r)),
      new Promise((r) => cdnServer.close(r)),
    ]),
  };
}
