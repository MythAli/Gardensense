"""Brightened 8-bit copies of the NIR and red-edge frames, only for showing on the dashboard.

The raw frames are 12-bit values in a 16-bit PNG, so on screen they look almost black. The copy is stretched so
the darkest 1% of pixels are black and the brightest 0.5% (the white panel) are white, with a gamma that lifts
the leaves. The analysis never reads these copies.
"""

import os

import numpy as np
from PIL import Image

LOW_PERCENTILE = 1.0
HIGH_PERCENTILE = 99.5
GAMMA = 1.6


def view_path(path):
    base, _ = os.path.splitext(path)
    return f"{base}_view.png"


def make_view(path, output=None):
    output = output or view_path(path)
    image = np.array(Image.open(path)).astype(np.float32)
    if image.ndim == 3:
        image = image[..., :3].mean(axis=2)
    low, high = np.percentile(image, [LOW_PERCENTILE, HIGH_PERCENTILE])
    if high <= low:
        high = low + 1.0
    scaled = np.clip((image - low) / (high - low), 0.0, 1.0) ** (1.0 / GAMMA)
    Image.fromarray((scaled * 255).round().astype(np.uint8)).save(output)
    return {"output": output, "low": float(low), "high": float(high)}
