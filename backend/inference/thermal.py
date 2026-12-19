"""Thermal leaf cooling from the FLIR Lepton's raw Y16 frame (plant_thermal.png).

Each pixel of the Y16 PNG is a temperature in hundredths of a kelvin, so degrees C = value / 100 - 273.15.
The leaves are compared with the black-taped half of the reference panel (the tape reads close to the air
temperature next to the plant). A leaf that is transpiring normally stays cooler than its surroundings, and a
water-stressed leaf closes its pores and warms up towards (or above) the reference:

    delta = leaf temperature - reference temperature
      delta <= cool_below  -> "cooling"  (healthy)
      delta <= warm_above  -> "weak cooling" (warning)
      delta >  warm_above  -> "no cooling"   (alert)
"""

import numpy as np
from PIL import Image

KELVIN_OFFSET = 273.15
MIN_VALID_C = -20.0
MAX_VALID_C = 80.0
COOL_BELOW = -0.5
WARM_ABOVE = 0.0
MAX_REF_SPREAD_C = 1.0


def load_celsius(path):
    raw = np.array(Image.open(path))
    if raw.ndim != 2 or raw.dtype != np.uint16:
        raise ValueError(f"{path} is not a raw Y16 frame (got {raw.dtype}, shape {raw.shape}); "
                         "send plant_thermal.png, not the colorized preview")
    return raw.astype(np.float32) / 100.0 - KELVIN_OFFSET


def _patch(celsius, roi, name):
    x, y, w, h = [int(v) for v in roi]
    height, width = celsius.shape
    if w <= 0 or h <= 0 or x < 0 or y < 0 or x + w > width or y + h > height:
        raise ValueError(f"{name} {roi} does not fit inside a {width}x{height} thermal frame")
    return celsius[y:y + h, x:x + w]


def analyze_thermal(image, ref_roi, leaf_roi, cool_below=COOL_BELOW, warm_above=WARM_ABOVE):
    celsius = load_celsius(image)
    if not (MIN_VALID_C < float(np.median(celsius)) < MAX_VALID_C):
        raise ValueError(f"median {float(np.median(celsius)):.1f} C is outside a believable range; "
                         "check that this is a radiometric Y16 frame")

    ref = _patch(celsius, ref_roi, "refRoi")
    leaf = _patch(celsius, leaf_roi, "leafRoi")
    ref_c = float(np.median(ref))
    leaf_c = float(np.median(leaf))
    delta = leaf_c - ref_c

    warnings = []
    ref_spread = float(np.percentile(ref, 90) - np.percentile(ref, 10))
    if ref_spread > MAX_REF_SPREAD_C:
        warnings.append(f"reference patch is uneven ({ref_spread:.1f} C spread); something warm or cold is on it")

    if delta <= cool_below:
        status = "cooling"
    elif delta <= warm_above:
        status = "weak_cooling"
    else:
        status = "no_cooling"

    return {
        "valid": True,
        "leaf_c": round(leaf_c, 2),
        "reference_c": round(ref_c, 2),
        "delta_c": round(delta, 2),
        "scene_c": {"min": round(float(celsius.min()), 2), "max": round(float(celsius.max()), 2)},
        "status": status,
        "thresholds": {"cool_below": cool_below, "warm_above": warm_above},
        "warnings": warnings,
    }
