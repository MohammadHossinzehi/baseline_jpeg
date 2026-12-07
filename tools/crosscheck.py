#!/usr/bin/env python3
"""Cross check this codec against libjpeg (through Pillow) in both directions.

  1. Files written by OUR encoder must decode in libjpeg, and libjpeg's pixels
     must match OUR decoder's pixels to within a couple of levels.
  2. Files written by LIBJPEG must decode in OUR decoder and match libjpeg's
     own decode to within the same tolerance.

Only needs Python 3, Pillow and NumPy (pip install pillow numpy). The JS test
suite itself has no dependencies; this script is the independent oracle.

    python3 tools/crosscheck.py
"""
import io
import os
import subprocess
import sys
import tempfile

import numpy as np
from PIL import Image

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
CLI = os.path.join(ROOT, "bin", "jpeg.js")


def test_image(w, h, seed=1):
    """Smooth gradients, hard edges and noise: hits every part of the codec."""
    rng = np.random.default_rng(seed)
    y, x = np.mgrid[0:h, 0:w]
    r = 128 + 100 * np.sin(x / 7.0) * np.cos(y / 11.0)
    g = 255.0 * x / max(w - 1, 1)
    b = np.where((x // 9 + y // 9) % 2 == 0, 40.0, 220.0)
    img = np.stack([r, g, b], -1) + rng.normal(0, 6, (h, w, 3))
    return np.clip(img, 0, 255).astype(np.uint8)


def node(*args):
    subprocess.run(["node", CLI, *args], check=True, capture_output=True)


def ours_decode(path, tmp):
    out = os.path.join(tmp, "ours.pnm")
    node("decode", path, out)
    return np.asarray(Image.open(out))


def compare(label, ref, got, limit):
    ref = ref.astype(int)
    got = got.astype(int)
    if ref.shape != got.shape:
        print(f"FAIL {label}: shape {got.shape} vs {ref.shape}")
        return False
    diff = np.abs(ref - got)
    mse = (diff ** 2).mean()
    psnr = float("inf") if mse == 0 else 10 * np.log10(255 ** 2 / mse)
    # libjpeg uses a fixed point IDCT and fixed point colour tables; we use
    # float. Rare +-3 differences are rounding, a real bug shows up as a large
    # max or a mean far above 0.1.
    ok = diff.max() <= limit and (diff.size < 300 or diff.mean() < 0.1)
    print(f"{'ok  ' if ok else 'FAIL'} {label:<46} max diff {diff.max():>2}  mean {diff.mean():.3f}  PSNR vs libjpeg {psnr:6.2f} dB")
    return ok


def main():
    ok = True
    with tempfile.TemporaryDirectory() as tmp:
        for (w, h) in [(64, 48), (37, 23), (1, 1), (17, 300)]:
            src = test_image(w, h)
            ppm = os.path.join(tmp, "in.ppm")
            Image.fromarray(src).save(ppm)

            # Direction 1: our encoder, both decoders.
            variants = [
                ["--quality", "90", "--subsampling", "4:4:4"],
                ["--quality", "75", "--subsampling", "4:2:0"],
                ["--quality", "60", "--subsampling", "4:2:2", "--optimize"],
                ["--quality", "50", "--subsampling", "4:2:0", "--restart", "3", "--optimize"],
                ["--quality", "80", "--subsampling", "4:2:0", "--progressive-scans"],
                ["--quality", "85", "--gray"],
            ]
            for v in variants:
                jpg = os.path.join(tmp, "ours.jpg")
                node("encode", ppm, jpg, *v)
                ref = np.asarray(Image.open(jpg))
                ok &= compare(f"ours->libjpeg {w}x{h} {' '.join(v)}", ref, ours_decode(jpg, tmp), 3)

            # Direction 2: libjpeg's encoder, both decoders.
            for kw in [
                dict(quality=90, subsampling=0),
                dict(quality=75, subsampling=2),
                dict(quality=60, subsampling=1, optimize=True),
                dict(quality=70, subsampling=2, restart_marker_blocks=2),
            ]:
                jpg = os.path.join(tmp, "lib.jpg")
                Image.fromarray(src).save(jpg, "JPEG", **kw)
                ref = np.asarray(Image.open(jpg))
                ok &= compare(f"libjpeg->ours {w}x{h} {kw}", ref, ours_decode(jpg, tmp), 3)
            jpg = os.path.join(tmp, "lib_gray.jpg")
            Image.fromarray(src).convert("L").save(jpg, "JPEG", quality=80)
            ok &= compare(f"libjpeg->ours {w}x{h} gray", np.asarray(Image.open(jpg)), ours_decode(jpg, tmp), 3)
    print("all cross checks passed" if ok else "SOME CROSS CHECKS FAILED")
    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(main())
