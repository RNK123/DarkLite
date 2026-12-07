#!/usr/bin/env python3
"""
Automated pixel-level visual verification & Before/After comparison grid generator.
Checks:
  1. Light fixtures are actually bright and darkened fixtures are genuinely dark.
  2. Already-dark native fixture stays pixel-identical before vs after.
  3. Colorful hero photo inside news-portal.html is pixel-identical (zero accidental inversion!).
  4. Saves crisp side-by-side comparison PNGs in tests/e2e/screenshots/compare-*.png.
"""
import sys
from pathlib import Path
from PIL import Image, ImageDraw, ImageChops, ImageFont

SHOT = Path(__file__).resolve().parent / "screenshots"


def mean_luma(img: Image.Image) -> float:
    g = img.convert("L")
    hist = g.histogram()
    total = sum(hist)
    return sum(i * c for i, c in enumerate(hist)) / (total * 255.0)


def mean_abs_diff(a: Image.Image, b: Image.Image) -> float:
    diff = ImageChops.difference(a.convert("RGB"), b.convert("RGB"))
    getter = getattr(diff, "get_flattened_data", diff.getdata)
    data = list(getter())
    return sum(r + g + b for r, g, b in data) / (len(data) * 3.0)


def load_label_font(size=13):
    for p in (
        "/usr/share/fonts/TTF/DejaVuSans-Bold.ttf",
        "/usr/share/fonts/TTF/DejaVuSans.ttf",
        "/usr/share/fonts/noto/NotoSans-Regular.ttf",
    ):
        if Path(p).exists():
            try:
                return ImageFont.truetype(p, size)
            except Exception:
                pass
    return ImageFont.load_default()


def make_side_by_side(left_path: Path, right_path: Path, out_path: Path, left_lbl="Avant (Clair)", right_lbl="Après (DarkLite)"):
    a = Image.open(left_path).convert("RGB")
    b = Image.open(right_path).convert("RGB")
    w = min(a.width, b.width, 640)
    ha = int(a.height * w / a.width)
    hb = int(b.height * w / b.width)
    h = max(ha, hb)
    a = a.resize((w, ha), Image.Resampling.LANCZOS)
    b = b.resize((w, hb), Image.Resampling.LANCZOS)
    bar = 28
    gap = 6
    canvas = Image.new("RGB", (w * 2 + gap, h + bar), (18, 20, 26))
    draw = ImageDraw.Draw(canvas)
    font = load_label_font(12)
    draw.text((12, 6), left_lbl, fill=(210, 215, 224), font=font)
    draw.text((w + gap + 12, 6), right_lbl, fill=(125, 211, 252), font=font)
    canvas.paste(a, (0, bar))
    canvas.paste(b, (w + gap, bar))
    canvas.save(out_path, optimize=True)


def main():
    failures = []
    darken_pages = [
        "news-portal",
        "tailwind-shadcn",
        "spa-shadow-dom",
        "cross-origin",
        "dark-hero-light-page",
        "bare-html",
    ]
    print("\nVisual pixel-level screenshot audit:")
    for name in darken_pages:
        lp = SHOT / f"{name}-light.png"
        dp = SHOT / f"{name}-dark.png"
        if not lp.exists() or not dp.exists():
            failures.append(f"Missing screenshot pair for {name}")
            continue
        li = Image.open(lp)
        di = Image.open(dp)
        ll = mean_luma(li)
        dl = mean_luma(di)
        ok = ll > 0.62 and dl < 0.24
        mark = "✔" if ok else "✖"
        print(f"  {mark} {name:22s}  luma: {ll*100:5.1f}% -> {dl*100:5.1f}%")
        if not ok:
            failures.append(f"{name} luminance check failed ({ll:.2f} -> {dl:.2f})")
        make_side_by_side(lp, dp, SHOT / f"compare-{name}.png")

    # 1. Verify colorful hero photo in news-portal is pixel-identical!
    np_l = Image.open(SHOT / "news-portal-light.png")
    np_d = Image.open(SHOT / "news-portal-dark.png")
    # Crop safe center box inside #heroPhoto (left column around x=160..680, y=220..360)
    box = (180, 235, 650, 355)
    photo_diff = mean_abs_diff(np_l.crop(box), np_d.crop(box))
    ok_photo = photo_diff < 1.5
    print(f"  {'✔' if ok_photo else '✖'} {'hero-photo preserved':22s}  mean pixel diff: {photo_diff:.3f} / 255")
    if not ok_photo:
        failures.append(f"Hero photo changed! mean abs diff = {photo_diff:.2f}")

    # 2. Verify already-dark native page is pixel-identical!
    ad_l = Image.open(SHOT / "already-dark-light.png")
    ad_d = Image.open(SHOT / "already-dark-dark.png")
    ad_diff = mean_abs_diff(ad_l, ad_d)
    ok_ad = ad_diff < 1.5
    print(f"  {'✔' if ok_ad else '✖'} {'already-dark untouched':22s}  mean pixel diff: {ad_diff:.3f} / 255")
    if not ok_ad:
        failures.append(f"Already-dark page altered! mean abs diff = {ad_diff:.2f}")

    # 3. Verify OLED is strictly darker than Default, and generate preset compare strip
    if (SHOT / "news-portal-oled.png").exists() and (SHOT / "news-portal-warm.png").exists():
        oled_l = mean_luma(Image.open(SHOT / "news-portal-oled.png"))
        def_l = mean_luma(np_d)
        ok_oled = oled_l < def_l
        print(f"  {'✔' if ok_oled else '✖'} {'OLED darker than def':22s}  luma: {oled_l*100:5.1f}% < {def_l*100:5.1f}%")
        if not ok_oled:
            failures.append(f"OLED ({oled_l:.3f}) not darker than default ({def_l:.3f})")
        make_side_by_side(
            SHOT / "news-portal-oled.png",
            SHOT / "news-portal-warm.png",
            SHOT / "compare-presets.png",
            "Preset: OLED Noir (#000)",
            "Preset: Nuit chaude (Sépia 22%)",
        )

    # 4. Compare Brave vs Firefox rendering if Firefox shot exists
    ff_shot = SHOT / "firefox-news-portal-dark.png"
    if ff_shot.exists():
        ffl = mean_luma(Image.open(ff_shot))
        ok_ff = ffl < 0.24
        print(f"  {'✔' if ok_ff else '✖'} {'Firefox news-portal':22s}  luma: {ffl*100:5.1f}%")
        if not ok_ff:
            failures.append(f"Firefox screenshot not dark enough ({ffl:.2f})")
        make_side_by_side(
            SHOT / "news-portal-dark.png",
            ff_shot,
            SHOT / "compare-chromium-vs-firefox.png",
            "Brave (Chromium 158)",
            "Firefox (Gecko 160)",
        )

    if failures:
        print("\nFAILURES:\n  - " + "\n  - ".join(failures))
        sys.exit(1)
    print("\nALL VISUAL PIXEL CHECKS PASSED!\n")


if __name__ == "__main__":
    main()
