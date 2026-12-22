#!/usr/bin/env python3
"""Generate web shortcut icons from the Android app logo.

The GitHub integration cannot push binary PNGs, so the generated icons in
frontend/public/ are recreated from the committed Android logo
(frontend/assets/images/ortho-logo-app-padded.png) before every web export:

    python3 scripts/generate-web-icons.py
    cd frontend && npx expo export --platform web --clear
"""
import shutil
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
SRC = ROOT / "frontend/assets/images/ortho-logo-app-padded.png"
OUT = ROOT / "frontend/public"
SIZES = {
    "icon-192.png": 192,
    "icon-512.png": 512,
    "icon-maskable-512.png": 512,
    "apple-touch-icon.png": 180,
    "favicon.png": 64,
}


def main() -> None:
    OUT.mkdir(parents=True, exist_ok=True)
    try:
        from PIL import Image

        logo = Image.open(SRC).convert("RGBA")
        for name, size in SIZES.items():
            canvas = Image.new("RGBA", (size, size), (255, 255, 255, 255))
            # Maskable icons need safe-zone padding; others fill more.
            inner = int(size * (0.72 if "maskable" in name else 0.92))
            resized = logo.resize((inner, inner), Image.LANCZOS)
            offset = (size - inner) // 2
            canvas.alpha_composite(resized, (offset, offset))
            canvas.convert("RGB").save(OUT / name, "PNG")
    except ImportError:
        # No Pillow: copy the Android logo as-is; browsers scale it.
        for name in SIZES:
            shutil.copyfile(SRC, OUT / name)
    print("web icons generated from", SRC.name)


if __name__ == "__main__":
    main()
