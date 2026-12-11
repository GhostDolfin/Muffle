#!/usr/bin/env python3
"""Draws Muffle's toolbar icons (icons/*.png). Needs Pillow: pip install pillow

A filled circle with a white bar: teal when blocking, grey when paused on a site.
"""
from pathlib import Path

from PIL import Image, ImageDraw

ROOT = Path(__file__).resolve().parent.parent
SIZES = (16, 32, 48, 128)
COLORS = {"icon": "#0F766E", "icon-off": "#9CA3AF"}
BIG = 1024  # draw large, then scale down for smooth edges


def draw(color: str) -> Image.Image:
    img = Image.new("RGBA", (BIG, BIG), (0, 0, 0, 0))
    d = ImageDraw.Draw(img)
    pad = BIG * 0.045
    d.ellipse((pad, pad, BIG - pad, BIG - pad), fill=color)
    bar_w, bar_h = BIG * 0.56, BIG * 0.15
    x0, y0 = (BIG - bar_w) / 2, (BIG - bar_h) / 2
    d.rounded_rectangle((x0, y0, x0 + bar_w, y0 + bar_h), radius=bar_h / 2, fill="white")
    return img


def main() -> None:
    out = ROOT / "icons"
    out.mkdir(exist_ok=True)
    for name, color in COLORS.items():
        big = draw(color)
        for size in SIZES:
            big.resize((size, size), Image.LANCZOS).save(out / f"{name}-{size}.png", optimize=True)
    # 1x1 transparent GIF used as a stand-in for blocked tracking pixels
    Image.new("P", (1, 1), 0).save(ROOT / "src/surrogates/1x1.gif", transparency=0)
    print("icons written to", out)


if __name__ == "__main__":
    main()
