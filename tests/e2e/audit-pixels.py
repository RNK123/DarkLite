#!/usr/bin/env python3
"""
Pixel-level visual analyzer & annotated Before/After report generator for DarkLite audit-crawler.
Reads tests/e2e/audit-report/raw-results.json + shots/{before,after}-<id>.png and computes:
  - Mean luminance Before vs After (detects missed light pages OR corrupted already-dark pages)
  - Unmasked bright-pixel ratio (% pixels luma > 0.80 outside photo bounding boxes)
  - Photo region preservation (mean RGB abs diff inside photoRects between Before and After)
  - Annotated side-by-side compare-<id>.png grids with color-coded defect overlays
  - Ranked REPORT.md grouped by root-cause pattern + baseline regression comparison
"""
import argparse
import json
import sys
from pathlib import Path
from PIL import Image, ImageDraw, ImageChops, ImageFont

ROOT = Path(__file__).resolve().parent
REPORT_DIR = ROOT / "audit-report"
SHOT_DIR = REPORT_DIR / "shots"
COMPARE_DIR = REPORT_DIR / "compare"
BASELINE_PATH = ROOT / "audit-baseline.json"


def load_font(size=13):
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


def mean_luma(img):
    g = img.convert("L")
    hist = g.histogram()
    total = sum(hist) or 1
    return sum(i * c for i, c in enumerate(hist)) / (total * 255.0)


def mean_abs_diff(a, b):
    if a.size != b.size:
        b = b.resize(a.size)
    diff = ImageChops.difference(a.convert("RGB"), b.convert("RGB"))
    getter = getattr(diff, "get_flattened_data", diff.getdata)
    data = list(getter())
    if not data:
        return 0.0
    return sum(r + g + bl for r, g, bl in data) / (len(data) * 3.0)


def bright_pixel_ratio(img, photo_rects, threshold=205):
    """Fraction of pixels with luma >= threshold (out of 255) outside photo rects."""
    w, h = img.size
    g = img.convert("L").copy()
    # Mask out photo rects so bright clouds/snow in photos don't count as white UI blocks
    if photo_rects:
        draw = ImageDraw.Draw(g)
        for r in photo_rects:
            x1 = max(0, min(w, int(r.get("x", 0))))
            y1 = max(0, min(h, int(r.get("y", 0))))
            x2 = max(0, min(w, int(r.get("x", 0) + r.get("w", 0))))
            y2 = max(0, min(h, int(r.get("y", 0) + r.get("h", 0))))
            if x2 > x1 and y2 > y1:
                draw.rectangle([x1, y1, x2, y2], fill=0)
    hist = g.histogram()
    total = max(1, w * h)
    bright = sum(hist[threshold:])
    return bright / total


def photo_preservation_diff(before_img, after_img, photo_rects):
    """Average RGB abs diff inside detected photo rects (0 = pixel-identical)."""
    if not photo_rects:
        return None
    w, h = before_img.size
    if after_img.size != before_img.size:
        after_img = after_img.resize((w, h))
    diffs = []
    for r in photo_rects[:12]:
        x1 = max(0, min(w, int(r.get("x", 0))))
        y1 = max(0, min(h, int(r.get("y", 0))))
        x2 = max(0, min(w, int(r.get("x", 0) + r.get("w", 0))))
        y2 = max(0, min(h, int(r.get("y", 0) + r.get("h", 0))))
        if x2 - x1 < 48 or y2 - y1 < 48:
            continue
        c1 = before_img.crop((x1, y1, x2, y2))
        c2 = after_img.crop((x1, y1, x2, y2))
        diffs.append(mean_abs_diff(c1, c2))
    if not diffs:
        return None
    return round(sum(diffs) / len(diffs), 2)


def make_annotated_compare(site_id, title, before_path, after_path, issues, metrics, out_path):
    before = Image.open(before_path).convert("RGB")
    after = Image.open(after_path).convert("RGB")
    if after.size != before.size:
        after = after.resize(before.size)

    # Annotate issues directly on the After image
    ann = after.copy()
    draw = ImageDraw.Draw(ann)
    w, h = ann.size
    colors = {
        "low-contrast-text": (255, 70, 70),
        "bright-surface": (255, 195, 0),
        "invisible-icon": (220, 70, 255),
        "inverted-media": (0, 210, 255),
    }
    for it in issues[:60]:
        r = it.get("rect") or {}
        x1 = max(0, min(w - 1, int(r.get("x", 0))))
        y1 = max(0, min(h - 1, int(r.get("y", 0))))
        x2 = max(0, min(w - 1, int(r.get("x", 0) + r.get("w", 0))))
        y2 = max(0, min(h - 1, int(r.get("y", 0) + r.get("h", 0))))
        if x2 <= x1 or y2 <= y1 or y1 >= h:
            continue
        col = colors.get(it.get("type"), (255, 80, 80))
        width = 3 if it.get("severity") == "high" else 2
        draw.rectangle([x1, y1, x2, y2], outline=col, width=width)

    # Downscale to 640px wide per panel for compact side-by-side review
    tw = 640
    th = int(h * (tw / w))
    b_small = before.resize((tw, th), Image.Resampling.LANCZOS)
    a_small = ann.resize((tw, th), Image.Resampling.LANCZOS)

    header_h = 34
    canvas = Image.new("RGB", (tw * 2 + 12, th + header_h + 6), (20, 22, 24))
    cd = ImageDraw.Draw(canvas)
    font = load_font(13)
    hdr = (
        f"{title}  |  Score {metrics['finalScore']}/100  |  "
        f"Luma {metrics['lumaBefore']:.2f}->{metrics['lumaAfter']:.2f}  |  "
        f"BrightPx {metrics['brightPxPct']:.1f}%  |  "
        f"Issues {metrics['domIssues']} (H:{metrics['highIssues']})"
    )
    cd.text((10, 9), hdr, fill=(235, 235, 235), font=font)
    canvas.paste(b_small, (0, header_h))
    canvas.paste(a_small, (tw + 12, header_h))
    out_path.parent.mkdir(parents=True, exist_ok=True)
    canvas.save(out_path, optimize=True)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--save-baseline", action="store_true")
    parser.add_argument("--compare-baseline", action="store_true")
    args = parser.parse_args()

    raw_path = REPORT_DIR / "raw-results.json"
    if not raw_path.exists():
        print(f"Missing {raw_path}", file=sys.stderr)
        sys.exit(1)

    raw = json.loads(raw_path.read_text(encoding="utf-8"))
    sites_out = []
    global_patterns = {}
    pixel_flags_total = 0

    for entry in raw.get("sites", []):
        sid = entry["id"]
        if entry.get("status") != "ok":
            sites_out.append(entry)
            continue

        before_p = SHOT_DIR / f"before-{sid}.png"
        after_p = SHOT_DIR / f"after-{sid}.png"
        audit = entry.get("audit") or {}
        photo_rects = audit.get("photoRects") or []
        issues = audit.get("issues") or []

        luma_b = luma_a = bright_pct = full_diff = 0.0
        photo_diff = None
        pixel_issues = []

        if before_p.exists() and after_p.exists():
            im_b = Image.open(before_p)
            im_a = Image.open(after_p)
            luma_b = round(mean_luma(im_b), 3)
            luma_a = round(mean_luma(im_a), 3)
            bright_pct = round(bright_pixel_ratio(im_a, photo_rects) * 100.0, 2)
            full_diff = round(mean_abs_diff(im_b, im_a), 2)
            photo_diff = photo_preservation_diff(im_b, im_a, photo_rects)

            expected = entry.get("expected", "light")
            if expected == "dark":
                # Native dark site should remain virtually untouched
                if full_diff > 18.0:
                    pixel_issues.append(f"native-dark-altered (diff={full_diff}/255)")
            else:
                # Originally light site should actually be darkened
                if luma_b > 0.55 and luma_a > 0.38:
                    pixel_issues.append(f"page-still-bright (luma={luma_a:.2f})")
                if bright_pct > 10.0:
                    pixel_issues.append(f"excess-bright-pixels ({bright_pct:.1f}% > 10%)")

            # Note: dynamic carousels/ads can change photos between two loads,
            # so only flag severe uniform inversion (> 95/255 avg diff across multiple photos)
            if photo_diff is not None and photo_diff > 95.0 and len(photo_rects) >= 2:
                pixel_issues.append(f"possible-photo-shift (diff={photo_diff}/255)")

        pixel_flags_total += len(pixel_issues)

        # Combine DOM audit score + pixel penalties
        expected = entry.get("expected", "light")
        dl_st = (entry.get("engineState") or {}).get("status", "?")
        # On native-dark sites that DarkLite cleanly bypassed, do not blame DarkLite for the site's own design contrast
        bypassed_native_dark = expected == "dark" and dl_st != "active"
        if bypassed_native_dark:
            issues = []
            dom_score = 100
        else:
            dom_score = audit.get("score", 100)
        px_penalty = 0
        for pi in pixel_issues:
            if pi.startswith("page-still-bright") or pi.startswith("native-dark-altered"):
                px_penalty += 35
            elif pi.startswith("excess-bright-pixels"):
                px_penalty += min(25, int(bright_pct - 8))
            else:
                px_penalty += 8
        final_score = max(0, dom_score - px_penalty)

        counts = {} if bypassed_native_dark else (audit.get("counts") or {})
        metrics = {
            "domScore": dom_score,
            "finalScore": final_score,
            "lumaBefore": luma_b,
            "lumaAfter": luma_a,
            "brightPxPct": bright_pct,
            "fullDiff": full_diff,
            "photoDiff": photo_diff,
            "domIssues": counts.get("total", 0),
            "highIssues": counts.get("high", 0),
            "mediumIssues": counts.get("medium", 0),
            "lowContrastText": counts.get("low-contrast-text", 0),
            "brightSurface": counts.get("bright-surface", 0),
            "invisibleIcon": counts.get("invisible-icon", 0),
            "invertedMedia": counts.get("inverted-media", 0),
            "pixelIssues": pixel_issues,
        }

        if not bypassed_native_dark:
            for pat, cnt in (audit.get("byPattern") or {}).items():
                rec = global_patterns.setdefault(pat, {"count": 0, "sites": []})
                rec["count"] += cnt
                rec["sites"].append(f"{sid}({cnt})")
        for pi in pixel_issues:
            pkey = "px:" + pi.split(" ")[0]
            rec = global_patterns.setdefault(pkey, {"count": 0, "sites": []})
            rec["count"] += 1
            rec["sites"].append(sid)

        if before_p.exists() and after_p.exists():
            make_annotated_compare(
                sid,
                entry.get("name", sid),
                before_p,
                after_p,
                issues,
                metrics,
                COMPARE_DIR / f"compare-{sid}.png",
            )

        out_entry = dict(entry)
        if bypassed_native_dark and out_entry.get("audit"):
            out_entry["audit"] = dict(out_entry["audit"], issues=[], byPattern={})
        out_entry["metrics"] = metrics
        sites_out.append(out_entry)

    ok_sites = [s for s in sites_out if s.get("status") == "ok"]
    avg_score = round(sum(s["metrics"]["finalScore"] for s in ok_sites) / max(1, len(ok_sites)), 1)
    total_high = sum(s["metrics"]["highIssues"] for s in ok_sites)
    total_med = sum(s["metrics"]["mediumIssues"] for s in ok_sites)

    summary = {
        "timestamp": raw.get("timestamp"),
        "sitesAudited": len(ok_sites),
        "sitesSkipped": len(sites_out) - len(ok_sites),
        "avgScore": avg_score,
        "totalHighIssues": total_high,
        "totalMediumIssues": total_med,
        "pixelFlags": pixel_flags_total,
        "globalPatterns": dict(sorted(global_patterns.items(), key=lambda kv: -kv[1]["count"])),
        "sites": sites_out,
    }
    (REPORT_DIR / "results.json").write_text(json.dumps(summary, indent=2), encoding="utf-8")

    # Baseline comparison if requested
    baseline_diffs = []
    if args.compare_baseline and BASELINE_PATH.exists():
        base = json.loads(BASELINE_PATH.read_text(encoding="utf-8"))
        base_map = {s["id"]: s for s in base.get("sites", []) if s.get("status") == "ok"}
        for s in ok_sites:
            b = base_map.get(s["id"])
            if not b:
                continue
            ds = s["metrics"]["finalScore"] - b["metrics"]["finalScore"]
            dh = s["metrics"]["highIssues"] - b["metrics"]["highIssues"]
            if ds != 0 or dh != 0:
                baseline_diffs.append((s["id"], b["metrics"]["finalScore"], s["metrics"]["finalScore"], ds, dh))

    if args.save_baseline:
        compact_base = {
            "timestamp": summary["timestamp"],
            "avgScore": avg_score,
            "sites": [
                {"id": s["id"], "status": s["status"], "metrics": s.get("metrics")}
                for s in sites_out
            ],
        }
        BASELINE_PATH.write_text(json.dumps(compact_base, indent=2), encoding="utf-8")

    # Write concise ranked REPORT.md
    lines = [
        "# DarkLite Automated Multi-Site Visual Audit Report",
        "",
        f"- **Sites audited**: {len(ok_sites)} (skipped/blocked: {len(sites_out) - len(ok_sites)})",
        f"- **Average Score**: **{avg_score}/100**",
        f"- **Total Issues**: **{total_high} high**, {total_med} medium, {pixel_flags_total} pixel alerts",
        "",
        "## Root-Cause Bug Families (Ranked Across All Sites)",
        "",
        "| Pattern | Total Hits | Affected Sites |",
        "| --- | ---: | --- |",
    ]
    for pat, info in summary["globalPatterns"].items():
        lines.append(f"| `{pat}` | {info['count']} | {', '.join(info['sites'][:8])} |")

    lines += [
        "",
        "## Per-Site Scorecard (Worst First)",
        "",
        "| Site | Status | Score | Luma B->A | BrightPx | Text | Bright | Icons | Media | Pixel Alerts |",
        "| --- | --- | ---: | --- | ---: | ---: | ---: | ---: | ---: | --- |",
    ]
    sorted_sites = sorted(
        sites_out,
        key=lambda s: (1 if s.get("status") != "ok" else 0, (s.get("metrics") or {}).get("finalScore", 999)),
    )
    for s in sorted_sites:
        if s.get("status") != "ok":
            lines.append(f"| {s['name']} | {s.get('status')} ({s.get('reason','')}) | - | - | - | - | - | - | - | - |")
            continue
        m = s["metrics"]
        dl_st = (s.get("engineState") or {}).get("status", "?")
        px = "; ".join(m["pixelIssues"]) if m["pixelIssues"] else "OK"
        lines.append(
            f"| {s['name']} | {dl_st} | **{m['finalScore']}** | {m['lumaBefore']:.2f}->{m['lumaAfter']:.2f} | "
            f"{m['brightPxPct']:.1f}% | {m['lowContrastText']} | {m['brightSurface']} | "
            f"{m['invisibleIcon']} | {m['invertedMedia']} | {px} |"
        )

    if baseline_diffs:
        lines += ["", "## Baseline Diff", "", "| Site | Before | After | Delta Score | Delta High |", "| --- | ---: | ---: | ---: | ---: |"]
        for sid, old_s, new_s, ds, dh in baseline_diffs:
            sign = "+" if ds > 0 else ""
            lines.append(f"| {sid} | {old_s} | {new_s} | {sign}{ds} | {dh:+d} |")

    lines += ["", "## Detailed Top Findings Per Failing Site", ""]
    for s in sorted_sites:
        if s.get("status") != "ok":
            continue
        issues = (s.get("audit") or {}).get("issues") or []
        if not issues and not s["metrics"]["pixelIssues"]:
            continue
        lines.append(f"### {s['name']} (`{s['url']}`) — Score {s['metrics']['finalScore']}/100")
        if s["metrics"]["pixelIssues"]:
            lines.append(f"- Pixel alerts: {', '.join(s['metrics']['pixelIssues'])}")
        top = sorted(issues, key=lambda x: (0 if x.get("severity") == "high" else 1))[:8]
        for it in top:
            d = it.get("details") or {}
            if it["type"] == "low-contrast-text":
                desc = f"fg={d.get('fg')} bg={d.get('bg')} cr={d.get('contrast')}:1 text={json.dumps(d.get('text',''))}"
            elif it["type"] == "bright-surface":
                desc = f"bg={d.get('bg')} lum={d.get('bgLum')} {it['rect']['w']}x{it['rect']['h']} bgImg={d.get('bgImage') or '-'}"
            elif it["type"] == "invisible-icon":
                desc = f"fg={d.get('fg','?')} bg={d.get('bg')} cr={d.get('contrast','?')} filter={d.get('filter','-')}"
            else:
                desc = f"netInvert={d.get('netInvert')} src={d.get('src','')}"
            lines.append(f"- **[{it['severity'].upper()}] `{it['pattern']}`** `{it['selector']}` — {desc}")
        lines.append("")

    report_path = REPORT_DIR / "REPORT.md"
    report_path.write_text("\n".join(lines), encoding="utf-8")
    print(f"\nVisual audit complete: {len(ok_sites)} sites, avg score {avg_score}/100, {total_high} high / {total_med} medium issues, {pixel_flags_total} pixel alerts.")
    print(f"Report: {report_path}")


if __name__ == "__main__":
    main()
