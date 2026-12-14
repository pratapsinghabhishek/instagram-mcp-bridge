#!/usr/bin/env python3
"""Generate the Instagram Bridge icon set with Pillow.

Draws an original mark — a white bridge glyph (arch + suspenders + deck +
sun dot) on a purple-pink-orange gradient rounded square — at every size
Tauri needs, into desktop/src-tauri/icons/:

  32x32.png, 128x128.png, 128x128@2x.png (256), icon.png (512),
  icon.ico (Windows, multi-size), icon.icns (macOS, if Pillow supports it)

The glyph is deliberately a bridge, not a camera: it must not look like
Instagram's own logo. Re-run after tweaking colours/shape:
  python3 desktop/scripts/make-icons.py
Requires Pillow (`pip install Pillow`). No emoji, no third-party artwork.
"""
import math
from pathlib import Path

from PIL import Image, ImageDraw

ICONS_DIR = Path(__file__).resolve().parent.parent / "src-tauri" / "icons"
MASTER = 1024  # draw big, downscale for clean edges

# Gradient stops (top-left -> bottom-right): purple -> pink/red -> orange.
STOPS = [(0.0, (131, 58, 180)), (0.55, (253, 29, 29)), (1.0, (252, 176, 69))]


def gradient(size: int) -> Image.Image:
    img = Image.new("RGB", (size, size))
    px = img.load()
    for y in range(size):
        for x in range(size):
            t = (x + y) / (2 * (size - 1))
            for (t0, c0), (t1, c1) in zip(STOPS, STOPS[1:]):
                if t0 <= t <= t1:
                    f = 0.0 if t1 == t0 else (t - t0) / (t1 - t0)
                    px[x, y] = tuple(round(a + (b - a) * f) for a, b in zip(c0, c1))
                    break
    return img


def draw_master() -> Image.Image:
    s = MASTER
    img = Image.new("RGBA", (s, s), (0, 0, 0, 0))

    # Rounded-square tile with a small transparent margin (macOS style).
    margin = round(s * 0.06)
    tile = gradient(s).convert("RGBA")
    mask = Image.new("L", (s, s), 0)
    ImageDraw.Draw(mask).rounded_rectangle(
        [margin, margin, s - margin, s - margin], radius=round(s * 0.22), fill=255
    )
    img.paste(tile, (0, 0), mask)

    d = ImageDraw.Draw(img)
    white = (255, 255, 255, 255)
    stroke = round(s * 0.045)

    # Bridge mark: arch with suspenders over a deck line, piers below,
    # and a sun dot above the arch centre.
    deck_y = round(s * 0.66)
    left, right = round(s * 0.24), round(s * 0.76)
    arch_box = [left, round(s * 0.30), right, round(s * 1.02)]
    d.arc(arch_box, start=180, end=360, fill=white, width=stroke)
    d.line([round(s * 0.20), deck_y, round(s * 0.80), deck_y], fill=white, width=stroke)

    cx, cy = s / 2, (arch_box[1] + arch_box[3]) / 2
    rx, ry = (arch_box[2] - arch_box[0]) / 2, (arch_box[3] - arch_box[1]) / 2
    for fx in (0.34, 0.50, 0.66):
        x = s * fx
        y = cy - ry * math.sqrt(max(0.0, 1 - ((x - cx) / rx) ** 2))
        d.line([x, y, x, deck_y], fill=white, width=round(stroke * 0.8))

    for fx in (0.32, 0.68):
        x = round(s * fx)
        d.line([x, deck_y, x, round(s * 0.76)], fill=white, width=stroke)

    dr = round(s * 0.045)
    dx, dy = s // 2, round(s * 0.22)
    d.ellipse([dx - dr, dy - dr, dx + dr, dy + dr], fill=white)
    return img


def main() -> None:
    ICONS_DIR.mkdir(parents=True, exist_ok=True)
    master = draw_master()

    png_sizes = {"32x32.png": 32, "128x128.png": 128, "128x128@2x.png": 256, "icon.png": 512}
    for name, size in png_sizes.items():
        master.resize((size, size), Image.LANCZOS).save(ICONS_DIR / name)
        print(f"wrote {name} ({size}x{size})")

    master.save(
        ICONS_DIR / "icon.ico",
        sizes=[(16, 16), (24, 24), (32, 32), (48, 48), (64, 64), (128, 128), (256, 256)],
    )
    print("wrote icon.ico")

    try:
        master.save(ICONS_DIR / "icon.icns")
        print("wrote icon.icns")
    except Exception as exc:  # Pillow build without ICNS support
        print(f"WARNING: could not write icon.icns ({exc}).")
        print("Generate it on macOS or with `npm run tauri icon icons/icon.png`.")


if __name__ == "__main__":
    main()
