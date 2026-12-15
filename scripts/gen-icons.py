#!/usr/bin/env python3
"""Generate crisp antialiased DarkLite icons (active + paused) from assets/logo.svg."""
import io
import shutil
import subprocess
from pathlib import Path
from PIL import Image, ImageEnhance

ROOT = Path(__file__).resolve().parent.parent
SRC_SVG = ROOT / "assets" / "logo.svg"
OUT = ROOT / "src" / "extension" / "icons"
OUT.mkdir(parents=True, exist_ok=True)


def render_svg(svg_path: Path, size: int) -> Image.Image:
    """Render SVG via rsvg-convert at 4x supersampling and downsample with Lanczos."""
    hi = size * 4
    png_bytes = subprocess.check_output(
        ["rsvg-convert", "-w", str(hi), "-h", str(hi), str(svg_path)]
    )
    img = Image.open(io.BytesIO(png_bytes)).convert("RGBA")
    return img.resize((size, size), Image.Resampling.LANCZOS)


def make_paused(img: Image.Image) -> Image.Image:
    """Create a muted slate-gray paused/disabled variant preserving alpha."""
    r, g, b, a = img.split()
    gray = Image.merge("RGB", (r, g, b)).convert("L")
    # Lift dark background slightly into muted slate gray while keeping moon legible
    gray = gray.point(lambda v: int(48 + v * 0.62))
    rgb = Image.merge("RGB", (gray, gray, gray))
    rgb = ImageEnhance.Contrast(rgb).enhance(0.9)
    return Image.merge("RGBA", (*rgb.split(), a))


def main() -> None:
    if not SRC_SVG.is_file():
        raise FileNotFoundError(f"Missing source logo: {SRC_SVG}")

    shutil.copyfile(SRC_SVG, OUT / "icon.svg")

    for sz in (16, 32, 48, 128):
        active = render_svg(SRC_SVG, sz)
        active.save(OUT / f"icon-{sz}.png", optimize=True)
        make_paused(active).save(OUT / f"icon-off-{sz}.png", optimize=True)

    print("Generated icons from", SRC_SVG, "into", OUT)


if __name__ == "__main__":
    main()
