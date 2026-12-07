#!/usr/bin/env python3
"""Generate crisp antialiased DarkLite icons (active + paused) using Pillow."""
import math
from pathlib import Path
from PIL import Image, ImageDraw

ROOT = Path(__file__).resolve().parent.parent
OUT = ROOT / "src" / "extension" / "icons"
OUT.mkdir(parents=True, exist_ok=True)


def render_icon(size: int, active: bool = True) -> Image.Image:
    # 4x supersampling for razor-sharp antialiasing
    scale = 4
    s = size * scale
    img = Image.new("RGBA", (s, s), (0, 0, 0, 0))
    px = img.load()

    cx = cy = s / 2.0
    r_bg = s * 0.455
    corner = s * 0.24

    # Rounded square SDF helper
    half = r_bg - corner

    def sdf_rrect(x, y):
        dx = abs(x - cx) - half
        dy = abs(y - cy) - half
        return math.hypot(max(dx, 0.0), max(dy, 0.0)) + min(max(dx, dy), 0.0) - corner

    # Crescent moon SDF (union/subtraction of two circles)
    m_cx, m_cy, m_r = cx - s * 0.02, cy + s * 0.01, s * 0.265
    c_cx, c_cy, c_r = cx + s * 0.115, cy - s * 0.095, s * 0.225

    # Small lightning/sparkle star inside crescent cavity
    st_x, st_y, st_r = cx + s * 0.155, cy - s * 0.125, s * 0.078

    for y in range(s):
        for x in range(s):
            fx, fy = x + 0.5, y + 0.5
            d_box = sdf_rrect(fx, fy)
            if d_box > 1.5:
                continue

            alpha_box = max(0.0, min(1.0, 0.5 - d_box))
            t = (fx + fy) / (2.0 * s)

            if active:
                # Deep indigo-charcoal gradient background
                br = 20 + t * 18
                bg = 23 + t * 22
                bb = 34 + t * 34
                # Subtle outer rim highlight
                if -scale * 0.9 < d_box < 0:
                    rim = 1.0 - abs(d_box) / (scale * 0.9)
                    br += rim * 38
                    bg += rim * 48
                    bb += rim * 76
            else:
                # Muted slate gray when paused/disabled
                br = 64 + t * 18
                bg = 68 + t * 18
                bb = 75 + t * 18

            # Crescent moon
            dm = math.hypot(fx - m_cx, fy - m_cy) - m_r
            dc = math.hypot(fx - c_cx, fy - c_cy) - c_r
            d_moon = max(dm, -dc)
            a_moon = max(0.0, min(1.0, 0.5 - d_moon))

            # Subtle soft glow behind moon when active
            if active and d_moon < s * 0.14:
                glow = max(0.0, 1.0 - max(0.0, d_moon) / (s * 0.14)) ** 2 * 0.28
                br += glow * 95
                bg += glow * 145
                bb += glow * 255

            if a_moon > 0:
                mt = max(0.0, min(1.0, (fy - (m_cy - m_r)) / (2.0 * m_r)))
                if active:
                    mr = 248 - mt * 48
                    mg = 232 - mt * 36
                    mb = 165 + mt * 75
                else:
                    mr = mg = mb = 188 - mt * 26
                br = br * (1 - a_moon) + mr * a_moon
                bg = bg * (1 - a_moon) + mg * a_moon
                bb = bb * (1 - a_moon) + mb * a_moon

            # 4-point crisp speed spark (when size >= 24 or active)
            if active:
                sdx = abs(fx - st_x) / st_r
                sdy = abs(fy - st_y) / st_r
                # Astroid distance approximation: x^0.65 + y^0.65 <= 1
                if sdx < 1.3 and sdy < 1.3:
                    val = (sdx ** 0.62) + (sdy ** 0.62)
                    d_star = (val - 1.0) * st_r * 0.65
                    a_star = max(0.0, min(1.0, 0.5 - d_star))
                    if a_star > 0:
                        br = br * (1 - a_star) + 125 * a_star
                        bg = bg * (1 - a_star) + 211 * a_star
                        bb = bb * (1 - a_star) + 252 * a_star

            px[x, y] = (
                int(max(0, min(255, round(br)))),
                int(max(0, min(255, round(bg)))),
                int(max(0, min(255, round(bb)))),
                int(round(alpha_box * 255)),
            )

    return img.resize((size, size), Image.Resampling.LANCZOS)


for sz in (16, 32, 48, 128):
    render_icon(sz, True).save(OUT / f"icon-{sz}.png", optimize=True)
    render_icon(sz, False).save(OUT / f"icon-off-{sz}.png", optimize=True)

svg = """<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 128 128">
  <defs>
    <linearGradient id="bg" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0%" stop-color="#141722"/>
      <stop offset="100%" stop-color="#262d44"/>
    </linearGradient>
    <linearGradient id="moon" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0%" stop-color="#f8e8a5"/>
      <stop offset="100%" stop-color="#c8c4f0"/>
    </linearGradient>
  </defs>
  <rect x="6" y="6" width="116" height="116" rx="28" fill="url(#bg)" stroke="#3e4b73" stroke-width="3"/>
  <path d="M62 31a34 34 0 1 0 33 43 28 28 0 1 1-33-43z" fill="url(#moon)"/>
  <path d="M84 36l2.6 8.4L95 47l-8.4 2.6L84 58l-2.6-8.4L73 47l8.4-2.6z" fill="#7dd3fc"/>
</svg>
"""
(OUT / "icon.svg").write_text(svg, encoding="utf-8")
print("Generated icons in", OUT)
