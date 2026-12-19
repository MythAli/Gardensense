"""Reads a saved NIR or red-edge image and reports how bright the reference panel is, to set the exposure.
The white panel is the brightest thing in the frame, so the brightest pixels are (mostly) the panel.

Usage (on the Pi or the Mac, with Python, numpy and Pillow installed):
    python3 checkPanel.py <image> [--full-scale 4095] [--roi X Y W H]

    --full-scale  The sensor's maximum value. Guessed from the data if left out: 255 (8-bit), 1023 (Mono10),
                  4095 (Mono12) or 65535 (16-bit).
    --roi         Measure only this rectangle (e.g. just the white part of the panel) instead of guessing.

Goal: the panel at about 70-85% of full scale, and (almost) no pixels at the maximum.
"""

import argparse

import numpy as np
from PIL import Image


def guess_full_scale(arr):
    if arr.dtype == np.uint8:
        return 255
    peak = int(arr.max())
    for scale in (1023, 4095, 65535):
        if peak <= scale:
            return scale
    return int(np.iinfo(arr.dtype).max)


def main():
    parser = argparse.ArgumentParser(description="How bright is the reference panel?")
    parser.add_argument("image")
    parser.add_argument("--full-scale", type=float, default=None)
    parser.add_argument("--roi", type=int, nargs=4, metavar=("X", "Y", "W", "H"), default=None)
    args = parser.parse_args()

    arr = np.array(Image.open(args.image))
    if arr.ndim == 3:
        print("Note: color image, using the average of its channels (NIR and red-edge images should be single-channel)")
        arr = arr.mean(axis=2)
    full = args.full_scale or guess_full_scale(arr)
    print(f"{args.image}: {arr.shape[1]}x{arr.shape[0]}, {arr.dtype}, full scale {full:g}")

    if args.roi:
        x, y, w, h = args.roi
        panel = arr[y:y + h, x:x + w].astype(np.float64)
        label = f"rectangle {args.roi}"
    else:
        # The brightest 1% of the picture: the panel, if it covers at least ~1% of the frame
        cutoff = np.percentile(arr, 99)
        panel = arr[arr >= cutoff].astype(np.float64)
        label = "brightest 1% of the picture"

    level = float(np.median(panel))
    saturated_panel = float(np.mean(panel >= 0.98 * full))
    saturated_all = float(np.mean(arr >= 0.98 * full))
    print(f"Panel ({label}): median {level:.0f} = {level / full:.0%} of full scale")
    print(f"Saturated pixels: {saturated_panel:.1%} of the panel, {saturated_all:.2%} of the whole picture")

    percent = level / full
    if saturated_panel > 0.01 or percent > 0.90:
        print("-> Too bright: shorten the exposure")
    elif percent < 0.60:
        print("-> Too dark: lengthen the exposure")
    else:
        print("-> Good: keep this exposure")


if __name__ == "__main__":
    main()
