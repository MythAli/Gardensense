import argparse
import glob
import json
import os
import re
import sys
import tempfile
from datetime import datetime, timezone

import numpy as np
from PIL import Image

SATURATION_LEVEL = 0.98
MIN_REF_SIGNAL = 0.05
MAX_REF_SATURATED_FRACTION = 0.01
MAX_REF_RELATIVE_STD = 0.15
MIN_PLANT_PIXELS = 500
MIN_DENOMINATOR = 0.02
MAX_PLANT_SATURATED_FRACTION = 0.05
MIN_STD_FLOOR = 0.01


def load_band(path, channel=None):
    if path.lower().endswith(".npy"):
        arr = np.load(path)
    else:
        arr = np.array(Image.open(path))
    if arr.ndim == 3:
        arr = arr[..., channel] if channel is not None else arr.mean(axis=2).astype(arr.dtype)
    return arr


def to_float(arr, full_scale=None):
    if np.issubdtype(arr.dtype, np.integer):
        scale = float(full_scale) if full_scale else float(np.iinfo(arr.dtype).max)
        return arr.astype(np.float32) / scale
    return arr.astype(np.float32)


def _resolve_band(source, channel, full_scale):
    raw = load_band(source, channel) if isinstance(source, str) else np.asarray(source)
    return to_float(raw, full_scale), raw.dtype


def _per_band(value, band, default):
    if isinstance(value, dict):
        return value.get(band, default)
    return value


def _resolve_dark(dark, shape, full_scale):
    if isinstance(dark, str):
        return to_float(load_band(dark), full_scale)
    if isinstance(dark, np.ndarray):
        return dark.astype(np.float32)
    return np.float32(dark)


def _check_roi(roi, shape):
    x, y, w, h = [int(v) for v in roi]
    if w <= 0 or h <= 0 or x < 0 or y < 0 or y + h > shape[0] or x + w > shape[1]:
        raise ValueError(f"reference ROI {roi} does not fit inside an image of shape {shape}")
    return x, y, w, h


def calibrate_band(band, ref_roi, dark, ref_reflectance):
    x, y, w, h = _check_roi(ref_roi, band.shape)
    dark_full = np.broadcast_to(dark, band.shape)
    ref_pixels = band[y:y + h, x:x + w]
    ref_signal = float(np.mean(ref_pixels - dark_full[y:y + h, x:x + w]))
    stats = {
        "signal": round(ref_signal, 5),
        "relative_std": round(float(np.std(ref_pixels) / max(np.mean(ref_pixels), 1e-9)), 4),
        "saturated_fraction": round(float(np.mean(ref_pixels >= SATURATION_LEVEL)), 4),
    }
    problems = []
    warnings = []
    if ref_signal < MIN_REF_SIGNAL:
        problems.append("reference panel signal is too low; check the ROI, lighting, or exposure")
    if stats["saturated_fraction"] > MAX_REF_SATURATED_FRACTION:
        problems.append("reference panel is saturated; reduce exposure or gain")
    if stats["relative_std"] > MAX_REF_RELATIVE_STD:
        warnings.append("reference panel is unevenly lit or the ROI includes non-panel pixels")
    if ref_signal <= 0:
        return None, stats, problems, warnings
    reflectance = (band - dark_full) / ref_signal * ref_reflectance
    return np.clip(reflectance, 0, None), stats, problems, warnings


def otsu_threshold(values):
    values = values[np.isfinite(values)]
    if values.size == 0:
        return None
    high = float(np.percentile(values, 99.5))
    if high <= 0:
        return None
    hist, edges = np.histogram(np.clip(values, 0, high), bins=256, range=(0, high))
    centers = (edges[:-1] + edges[1:]) / 2
    weight_low = np.cumsum(hist)
    weight_high = np.cumsum(hist[::-1])[::-1]
    mean_low = np.cumsum(hist * centers) / np.maximum(weight_low, 1)
    mean_high = (np.cumsum((hist * centers)[::-1]) / np.maximum(np.cumsum(hist[::-1]), 1))[::-1]
    variance = weight_low[:-1] * weight_high[1:] * (mean_low[:-1] - mean_high[1:]) ** 2
    return float(centers[int(np.argmax(variance))])


def _disk_offsets(radius):
    r = int(radius)
    return [(dy, dx) for dy in range(-r, r + 1) for dx in range(-r, r + 1) if dy * dy + dx * dx <= r * r + 0.5]


def _morph(mask, radius, dilate):
    mask = np.asarray(mask, dtype=bool)
    r = int(radius)
    if r <= 0:
        return mask.copy()
    height, width = mask.shape
    padded = np.pad(mask, r, mode="edge")
    out = None
    for dy, dx in _disk_offsets(r):
        window = padded[r + dy:r + dy + height, r + dx:r + dx + width]
        if out is None:
            out = window.copy()
        elif dilate:
            out |= window
        else:
            out &= window
    return out


def binary_opening(mask, radius):
    return _morph(_morph(mask, radius, dilate=False), radius, dilate=True)


def binary_closing(mask, radius):
    return _morph(_morph(mask, radius, dilate=True), radius, dilate=False)


def remove_small_components(mask, min_pixels, connectivity=8):
    mask = np.asarray(mask, dtype=bool)
    if min_pixels <= 0 or not mask.any():
        return mask.copy(), {"components": int(mask.any()), "removed_components": 0}

    height, width = mask.shape
    runs = []
    row_ranges = []
    for y in range(height):
        first = len(runs)
        row = mask[y]
        if row.any():
            edges = np.diff(np.concatenate(([0], row.astype(np.int8), [0])))
            runs.extend((y, int(a), int(b)) for a, b in zip(np.flatnonzero(edges == 1), np.flatnonzero(edges == -1)))
        row_ranges.append((first, len(runs)))

    parent = list(range(len(runs)))

    def find(i):
        while parent[i] != i:
            parent[i] = parent[parent[i]]
            i = parent[i]
        return i

    slack = 1 if connectivity == 8 else 0
    for y in range(1, height):
        prev_lo, prev_hi = row_ranges[y - 1]
        cur_lo, cur_hi = row_ranges[y]
        if prev_lo == prev_hi or cur_lo == cur_hi:
            continue
        i = prev_lo
        for j in range(cur_lo, cur_hi):
            start, end = runs[j][1], runs[j][2]
            while i < prev_hi and runs[i][2] + slack <= start:
                i += 1
            k = i
            while k < prev_hi and runs[k][1] < end + slack:
                root_j, root_k = find(j), find(k)
                if root_j != root_k:
                    parent[root_k] = root_j
                k += 1

    areas = {}
    for index, (_, a, b) in enumerate(runs):
        root = find(index)
        areas[root] = areas.get(root, 0) + (b - a)
    keep = {root for root, area in areas.items() if area >= min_pixels}
    out = np.zeros_like(mask)
    for index, (y, a, b) in enumerate(runs):
        if find(index) in keep:
            out[y, a:b] = True
    return out, {"components": len(areas), "removed_components": len(areas) - len(keep)}


def clean_mask(mask, open_radius=0, close_radius=0, min_component=0, connectivity=8):
    out = np.asarray(mask, dtype=bool)
    stats = {"raw_pixels": int(out.sum())}
    if open_radius > 0:
        out = binary_opening(out, open_radius)
        stats["after_open"] = int(out.sum())
    if close_radius > 0:
        out = binary_closing(out, close_radius)
        stats["after_close"] = int(out.sum())
    if min_component > 0:
        out, info = remove_small_components(out, min_component, connectivity)
        stats["after_components"] = int(out.sum())
        stats["components_kept"] = info["components"] - info["removed_components"]
        stats["components_removed"] = info["removed_components"]
    stats["final_pixels"] = int(out.sum())
    return out, stats


def _stretch(band):
    low, high = float(np.percentile(band, 1)), float(np.percentile(band, 99.5))
    if high <= low:
        high = low + 1e-6
    return (np.clip((band - low) / (high - low), 0, 1) ** 0.6 * 255).astype(np.uint8)


def render_mask_preview(nir, raw_mask, final_mask, roi=None):
    from PIL import ImageDraw

    base = np.stack([_stretch(nir)] * 3, axis=-1).astype(np.float32)

    def panel(mask, color, label):
        out = base.copy()
        if mask is not None:
            out[mask] = 0.45 * out[mask] + 0.55 * np.array(color, dtype=np.float32)
        image = Image.fromarray(out.astype(np.uint8))
        draw = ImageDraw.Draw(image)
        if roi is not None:
            x, y, w, h = roi
            draw.rectangle([x, y, x + w - 1, y + h - 1], outline=(255, 255, 0))
        draw.text((4, 4), label, fill=(255, 255, 0))
        return np.array(image)

    kept = int(final_mask.sum())
    raw = int(raw_mask.sum())
    return np.hstack([
        panel(None, (0, 0, 0), "NIR"),
        panel(raw_mask, (255, 60, 60), f"raw mask ({raw} px)"),
        panel(final_mask, (60, 255, 60), f"final mask ({kept} px)"),
    ])


def save_mask_outputs(directory, key, debug):
    os.makedirs(directory, exist_ok=True)
    safe = re.sub(r"[^A-Za-z0-9._-]+", "_", str(key)).strip("_") or "image"
    Image.fromarray(debug["mask"].astype(np.uint8) * 255).save(os.path.join(directory, f"{safe}_mask.png"))
    preview = render_mask_preview(debug["nir"], debug["raw_mask"], debug["mask"], debug.get("roi"))
    Image.fromarray(preview).save(os.path.join(directory, f"{safe}_preview.png"))
    return safe


def build_plant_mask(nir_reflectance, nir_raw, ref_roi, mask=None, cleaning=None, analysis_roi=None,
                     mask_threshold=None):
    exclude = np.zeros(nir_reflectance.shape, dtype=bool)
    if ref_roi is not None:
        x, y, w, h = ref_roi
        exclude[y:y + h, x:x + w] = True
    if analysis_roi is not None:
        # Only look for the plant inside this rectangle, so the rest of the white panel is never counted as leaves
        x, y, w, h = analysis_roi
        outside = np.ones(nir_reflectance.shape, dtype=bool)
        outside[y:y + h, x:x + w] = False
        exclude |= outside
    threshold = None
    if mask is not None:
        mask = np.asarray(mask).astype(bool)
        if mask.shape != nir_reflectance.shape:
            raise ValueError(f"mask shape {mask.shape} does not match image shape {nir_reflectance.shape}")
        base = mask
        source = "provided"
    elif mask_threshold is not None:
        # Fixed NIR reflectance cutoff: steadier than Otsu when the LEDs light some leaves much more than others
        threshold = float(mask_threshold)
        base = nir_reflectance > threshold
        source = "fixed_nir"
    else:
        threshold = otsu_threshold(nir_reflectance[~exclude])
        base = nir_reflectance > threshold if threshold is not None else np.zeros_like(exclude)
        source = "otsu_nir"
    base = base & ~exclude
    raw_mask = base.copy()
    cleaning_stats = None
    if cleaning and any(cleaning.get(k, 0) for k in ("open_radius", "close_radius", "min_component")):
        base, cleaning_stats = clean_mask(base, **cleaning)
    saturated = nir_raw >= SATURATION_LEVEL
    final = base & ~saturated
    saturated_fraction = float(np.mean(saturated[base])) if np.any(base) else 0.0
    return final, {"source": source, "threshold": threshold, "saturated_fraction": saturated_fraction,
                   "cleaning": cleaning_stats, "raw": raw_mask}


def index_stats(values):
    return {
        "median": round(float(np.median(values)), 4),
        "mean": round(float(np.mean(values)), 4),
        "std": round(float(np.std(values)), 4),
        "p10": round(float(np.percentile(values, 10)), 4),
        "p90": round(float(np.percentile(values, 90)), 4),
    }


def assess(history, current, baseline_mode="fixed", baseline_n=7, window=14,
           watch_z=2.0, alert_z=3.0, min_std=MIN_STD_FLOOR):
    history = [float(v) for v in history]
    out = {
        "status": None, "baseline_mode": baseline_mode, "baseline_mean": None, "baseline_std": None,
        "z_score": None, "percent_change": None, "consecutive_low": 0,
        "readings_needed": 0, "notes": [],
    }
    if len(history) < baseline_n:
        out["status"] = "calibrating"
        out["readings_needed"] = baseline_n - len(history)
        return out

    base_values = history[:baseline_n] if baseline_mode == "fixed" else history[-window:]
    mean = float(np.mean(base_values))
    std = max(float(np.std(base_values, ddof=1)) if len(base_values) > 1 else 0.0, min_std)
    z = (current - mean) / std

    sequence = (history[baseline_n:] if baseline_mode == "fixed" else history) + [current]
    consecutive = 0
    for value in reversed(sequence):
        if (value - mean) / std <= -watch_z:
            consecutive += 1
        else:
            break

    if z <= -alert_z or consecutive >= 2:
        status = "alert"
    elif z <= -watch_z:
        status = "watch"
    else:
        status = "normal"
    if z >= alert_z:
        out["notes"].append("reading is well above baseline: growth, a lighting change, or calibration drift")

    out.update(
        status=status,
        baseline_mean=round(mean, 4),
        baseline_std=round(std, 4),
        z_score=round(z, 2),
        percent_change=round((current - mean) / abs(mean) * 100, 1) if mean else None,
        consecutive_low=consecutive,
    )
    return out


def analyze_vigor(nir, red_edge, ref_roi=None, red=None, zone=None, dark=0.0, ref_reflectance=1.0,
                  mask=None, history=None, full_scale=None, nir_channel=None, re_channel=None,
                  red_channel=None, red_ref_roi=None, mask_cleaning=None, debug=None, analysis_roi=None,
                  mask_threshold=None, **assess_options):
    problems = []
    warnings = []
    reference = {}

    nir_f, nir_dtype = _resolve_band(nir, nir_channel, full_scale)
    re_f, re_dtype = _resolve_band(red_edge, re_channel, full_scale)
    if nir_f.shape != re_f.shape:
        raise ValueError(f"NIR {nir_f.shape} and red-edge {re_f.shape} images must have the same shape")
    for name, dtype in (("NIR", nir_dtype), ("red-edge", re_dtype)):
        if dtype == np.uint8:
            warnings.append(f"{name} is 8-bit and likely gamma-encoded; ratios are less reliable than with linear 12/16-bit data")

    roi = _check_roi(ref_roi, nir_f.shape) if ref_roi is not None else None
    if roi is None:
        warnings.append("no reference panel: indices are uncalibrated and only comparable across captures "
                        "with identical exposure, gain, and illumination")
    calibrated = {}
    for name, band_f in (("nir", nir_f), ("red_edge", re_f)):
        band_key = "re" if name == "red_edge" else "nir"
        dark_band = _resolve_dark(_per_band(dark, band_key, 0.0), band_f.shape, full_scale)
        if roi is None:
            calibrated[name] = np.clip(band_f - np.broadcast_to(dark_band, band_f.shape), 0, None)
            continue
        refl, stats, band_problems, band_warnings = calibrate_band(
            band_f, roi, dark_band, _per_band(ref_reflectance, band_key, 1.0))
        reference[name] = stats
        problems += [f"{name}: {p}" for p in band_problems]
        warnings += [f"{name}: {w}" for w in band_warnings]
        calibrated[name] = refl

    result = {
        "zone": zone,
        "analyzed_at": datetime.now(timezone.utc).isoformat(),
        "valid": False,
        "calibrated": roi is not None,
        "indices": {"ndre": None, "ndvi": None},
        "plant": None,
        "reference": reference,
        "quality": {"problems": problems, "warnings": warnings},
        "assessment": {"status": "invalid"},
    }
    if problems or calibrated["nir"] is None or calibrated["red_edge"] is None:
        return result

    plant_area = _check_roi(analysis_roi, nir_f.shape) if analysis_roi is not None else None
    plant_mask, mask_info = build_plant_mask(calibrated["nir"], nir_f, roi, mask, cleaning=mask_cleaning,
                                             analysis_roi=plant_area, mask_threshold=mask_threshold)
    source, threshold, saturated_fraction = mask_info["source"], mask_info["threshold"], mask_info["saturated_fraction"]
    if debug is not None:
        debug.update(nir=nir_f, raw_mask=mask_info["raw"], mask=plant_mask, roi=roi)
    plant_pixels = int(plant_mask.sum())
    if plant_area is not None:
        usable = plant_area[2] * plant_area[3]
    else:
        usable = nir_f.size - (roi[2] * roi[3] if roi is not None else 0)
    result["plant"] = {
        "pixels": plant_pixels,
        "fraction": round(plant_pixels / usable, 4) if usable else 0.0,
        "mask_source": source,
        "otsu_threshold": round(threshold, 4) if threshold is not None else None,
        "saturated_fraction": round(saturated_fraction, 4),
        "mask_cleaning": mask_info["cleaning"],
    }
    if saturated_fraction > MAX_PLANT_SATURATED_FRACTION:
        warnings.append("many plant pixels are saturated; reduce exposure")
    if plant_pixels < MIN_PLANT_PIXELS:
        problems.append(f"only {plant_pixels} plant pixels found (need {MIN_PLANT_PIXELS}); check framing or the mask")
        return result

    nir_r, re_r = calibrated["nir"][plant_mask], calibrated["red_edge"][plant_mask]
    valid = (nir_r + re_r) > MIN_DENOMINATOR
    if valid.sum() < MIN_PLANT_PIXELS:
        problems.append("too few plant pixels with usable signal")
        return result
    ndre = (nir_r[valid] - re_r[valid]) / (nir_r[valid] + re_r[valid])
    result["indices"]["ndre"] = index_stats(ndre)
    if result["indices"]["ndre"]["median"] < 0:
        warnings.append("NDRE is negative; check that the NIR and red-edge inputs are not swapped")

    if red is not None:
        red_f, red_dtype = _resolve_band(red, red_channel, full_scale)
        if red_f.shape != nir_f.shape:
            warnings.append("red image shape differs from NIR; NDVI skipped (the images must be registered)")
        else:
            dark_red = _resolve_dark(_per_band(dark, "red", 0.0), red_f.shape, full_scale)
            if roi is None:
                red_refl, red_problems, red_warnings = (
                    np.clip(red_f - np.broadcast_to(dark_red, red_f.shape), 0, None), [], [])
            else:
                red_roi = _check_roi(red_ref_roi or roi, red_f.shape)
                red_refl, red_stats, red_problems, red_warnings = calibrate_band(
                    red_f, red_roi, dark_red, _per_band(ref_reflectance, "red", 1.0))
                reference["red"] = red_stats
            warnings += [f"red: {w}" for w in red_warnings]
            if red_problems or red_refl is None:
                warnings += [f"red: {p}; NDVI skipped" for p in red_problems]
            else:
                red_r = red_refl[plant_mask]
                ok = (nir_r + red_r) > MIN_DENOMINATOR
                if ok.sum() >= MIN_PLANT_PIXELS:
                    ndvi = (nir_r[ok] - red_r[ok]) / (nir_r[ok] + red_r[ok])
                    result["indices"]["ndvi"] = index_stats(ndvi)

    result["valid"] = True
    result["assessment"] = assess([] if history is None else list(history),
                                  result["indices"]["ndre"]["median"], **assess_options)
    return result


class VigorTracker:
    def __init__(self, path):
        self.path = path
        self.data = {}
        if path and os.path.exists(path):
            with open(path, "r") as f:
                self.data = json.load(f)

    @staticmethod
    def _key(zone):
        return "default" if zone is None else str(zone)

    def history(self, zone):
        return [r["ndre"] for r in self.data.get(self._key(zone), []) if r.get("ndre") is not None]

    def add(self, zone, result):
        if not result.get("valid"):
            return False
        self.data.setdefault(self._key(zone), []).append({
            "timestamp": result["analyzed_at"],
            "ndre": result["indices"]["ndre"]["median"],
            "ndvi": result["indices"]["ndvi"]["median"] if result["indices"]["ndvi"] else None,
        })
        self.save()
        return True

    def save(self):
        if not self.path:
            return
        directory = os.path.dirname(os.path.abspath(self.path))
        fd, temp_path = tempfile.mkstemp(dir=directory, suffix=".tmp")
        with os.fdopen(fd, "w") as f:
            json.dump(self.data, f, indent=2)
        os.replace(temp_path, self.path)


def _parse_dark(text):
    try:
        return float(text)
    except ValueError:
        return text


def natural_key(text):
    return [int(part) if part.isdigit() else part.lower() for part in re.split(r"(\d+)", text)]


def expand_glob(pattern):
    regex = re.compile("^" + re.escape(pattern).replace(r"\*", "(.+?)") + "$")
    found = {}
    for path in glob.glob(pattern):
        match = regex.match(path)
        key = "|".join(match.groups()) if match and match.groups() else os.path.basename(path)
        found[key] = path
    return found


def collect_pairs(nir_glob, re_glob, red_glob=None, mask_glob=None):
    nir_files, re_files = expand_glob(nir_glob), expand_glob(re_glob)
    red_files = expand_glob(red_glob) if red_glob else {}
    mask_files = expand_glob(mask_glob) if mask_glob else {}
    keys = sorted(set(nir_files) & set(re_files), key=natural_key)
    unpaired = sorted(set(nir_files) ^ set(re_files), key=natural_key)
    pairs = [{"key": k, "nir": nir_files[k], "red_edge": re_files[k],
              "red": red_files.get(k), "mask": mask_files.get(k)} for k in keys]
    return pairs, unpaired


def combine_results(results, zone, history, assess_options):
    valid = [r for r in results if r.get("valid")]
    frames = [{
        "key": r.get("key"),
        "valid": bool(r.get("valid")),
        "ndre_median": r["indices"]["ndre"]["median"] if r.get("valid") else None,
        "problems": r.get("error") or (r.get("quality", {}).get("problems") or None),
    } for r in results]
    combined = {
        "zone": zone,
        "analyzed_at": datetime.now(timezone.utc).isoformat(),
        "mode": "combined",
        "valid": bool(valid),
        "frames": {"total": len(results), "valid": len(valid), "detail": frames},
        "indices": {"ndre": None, "ndvi": None},
        "quality": {"problems": [], "warnings": []},
        "assessment": {"status": "invalid"},
    }
    if not valid:
        combined["quality"]["problems"].append("no usable frames in this batch")
        return combined
    if len(valid) * 2 < len(results):
        combined["quality"]["warnings"].append("fewer than half of the frames were usable")

    def summarize(values):
        values = np.array(values, dtype=float)
        return {"median": round(float(np.median(values)), 4), "min": round(float(values.min()), 4),
                "max": round(float(values.max()), 4), "spread": round(float(values.std()), 4)}

    combined["indices"]["ndre"] = summarize([r["indices"]["ndre"]["median"] for r in valid])
    ndvi_values = [r["indices"]["ndvi"]["median"] for r in valid if r["indices"]["ndvi"]]
    if ndvi_values:
        combined["indices"]["ndvi"] = summarize(ndvi_values)
    combined["assessment"] = assess(history, combined["indices"]["ndre"]["median"], **assess_options)
    return combined


def format_table(output):
    lines = []
    if output["mode"] == "per_pair":
        lines.append(f"{'pair':<28}{'valid':<8}{'NDRE':>8}{'z':>8}  status")
        for r in output["results"]:
            if "error" in r:
                lines.append(f"{r['key']:<28}{'ERROR':<8}{'':>8}{'':>8}  {r['error']}")
                continue
            ndre = f"{r['indices']['ndre']['median']:.3f}" if r["valid"] else "-"
            z = r["assessment"].get("z_score")
            z_text = f"{z:.1f}" if z is not None else "-"
            lines.append(f"{r['key']:<28}{str(r['valid']):<8}{ndre:>8}{z_text:>8}  {r['assessment']['status']}")
    else:
        c = output["combined"]
        lines.append(f"frames used: {c['frames']['valid']} of {c['frames']['total']}")
        if c["valid"]:
            ndre = c["indices"]["ndre"]
            lines.append(f"NDRE median {ndre['median']:.3f} (min {ndre['min']:.3f}, max {ndre['max']:.3f})")
        z = c["assessment"].get("z_score")
        lines.append(f"status: {c['assessment']['status']}" + (f"  (z = {z:.1f})" if z is not None else ""))
    if output.get("unpaired"):
        lines.append(f"unpaired files ignored: {', '.join(output['unpaired'])}")
    return "\n".join(lines)


def build_parser():
    parser = argparse.ArgumentParser(description="GardenSense vigor: NDRE/NDVI from calibrated bands, tracked per plant")
    parser.add_argument("--zone", default=None)
    parser.add_argument("--nir", help="NIR band image (.tif/.png/.jpg/.npy)")
    parser.add_argument("--red-edge", help="red-edge band image")
    parser.add_argument("--red", default=None, help="optional red band image, registered to the NIR image, for NDVI")
    parser.add_argument("--nir-glob", help="batch mode: quoted pattern for NIR images, e.g. 'zone2/nir_*.tif'")
    parser.add_argument("--re-glob", help="batch mode: quoted pattern for red-edge images, e.g. 'zone2/re_*.tif'")
    parser.add_argument("--red-glob", default=None, help="batch mode: optional pattern for red images")
    parser.add_argument("--mask-glob", default=None, help="batch mode: optional pattern for per-image plant masks")
    parser.add_argument("--combine", action="store_true",
                        help="batch mode: treat the whole batch as ONE reading (several frames of the same plant)")
    parser.add_argument("--table", action="store_true", help="print a readable summary instead of JSON")
    parser.add_argument("--nir-channel", type=int, default=None, help="channel index if the NIR file is multi-channel")
    parser.add_argument("--re-channel", type=int, default=None, help="channel index if the red-edge file is multi-channel")
    parser.add_argument("--red-channel", type=int, default=None)
    parser.add_argument("--ref-roi", type=int, nargs=4, default=None, metavar=("X", "Y", "W", "H"),
                        help="white reference panel rectangle in pixels")
    parser.add_argument("--no-reference", action="store_true",
                        help="run without a white panel: uncalibrated, only comparable across captures with "
                             "identical exposure, gain, and illumination")
    parser.add_argument("--mask-open", type=int, default=0, metavar="R",
                        help="remove small specks: morphological opening with radius R pixels (0 = off)")
    parser.add_argument("--mask-close", type=int, default=0, metavar="R",
                        help="fill small gaps: morphological closing with radius R pixels (0 = off)")
    parser.add_argument("--mask-min-area", type=int, default=0, metavar="PX",
                        help="drop disconnected blobs smaller than PX pixels (0 = off)")
    parser.add_argument("--save-masks", default=None, metavar="DIR",
                        help="write each plant mask (*_mask.png) and a preview (*_preview.png) to DIR")
    parser.add_argument("--save-masks-every", type=int, default=1, metavar="K",
                        help="with --save-masks, save every Kth image only (useful for big batches)")
    parser.add_argument("--ref-reflectance", type=float, default=1.0,
                        help="1.00 for uncalibrated PTFE (relative reflectance); ~0.99 for a certified standard")
    parser.add_argument("--dark", type=_parse_dark, default=0.0,
                        help="dark level as a fraction of full scale, or a path to a dark frame")
    parser.add_argument("--full-scale", type=float, default=None,
                        help="sensor full scale, e.g. 4095 for 12-bit data stored in 16-bit files")
    parser.add_argument("--mask", default=None, help="optional plant mask image (nonzero = plant)")
    parser.add_argument("--history", default=None, help="JSON file that stores each zone's reading history")
    parser.add_argument("--no-save", action="store_true", help="do not append readings to the history")
    parser.add_argument("--baseline-mode", choices=["fixed", "rolling"], default="fixed")
    parser.add_argument("--baseline-n", type=int, default=7)
    parser.add_argument("--watch-z", type=float, default=2.0)
    parser.add_argument("--alert-z", type=float, default=3.0)
    return parser


def load_mask(path):
    return np.array(Image.open(path).convert("L")) > 0


def main(argv=None):
    parser = build_parser()
    args = parser.parse_args(argv)

    single = bool(args.nir or args.red_edge)
    batch = bool(args.nir_glob or args.re_glob)
    if single and batch:
        parser.error("use either --nir/--red-edge (one pair) or --nir-glob/--re-glob (batch), not both")
    if not single and not batch:
        parser.error("provide --nir and --red-edge, or --nir-glob and --re-glob")
    if single and not (args.nir and args.red_edge):
        parser.error("--nir and --red-edge go together")
    if batch and not (args.nir_glob and args.re_glob):
        parser.error("--nir-glob and --re-glob go together")
    if args.combine and not batch:
        parser.error("--combine only applies to batch mode")
    if args.no_reference == bool(args.ref_roi):
        parser.error("give exactly one of --ref-roi or --no-reference")
    if min(args.mask_open, args.mask_close, args.mask_min_area) < 0:
        parser.error("--mask-open, --mask-close and --mask-min-area must be 0 or more")
    if args.save_masks_every < 1:
        parser.error("--save-masks-every must be 1 or more")

    tracker = VigorTracker(args.history)
    shared_mask = load_mask(args.mask) if args.mask else None
    options = dict(
        dark=args.dark, ref_reflectance=args.ref_reflectance, full_scale=args.full_scale,
        nir_channel=args.nir_channel, re_channel=args.re_channel, red_channel=args.red_channel,
    )
    assess_options = dict(baseline_mode=args.baseline_mode, baseline_n=args.baseline_n,
                          watch_z=args.watch_z, alert_z=args.alert_z)
    ref_roi = None if args.no_reference else args.ref_roi
    mask_cleaning = None
    if args.mask_open or args.mask_close or args.mask_min_area:
        mask_cleaning = dict(open_radius=args.mask_open, close_radius=args.mask_close,
                             min_component=args.mask_min_area)

    if single:
        debug = {} if args.save_masks else None
        result = analyze_vigor(args.nir, args.red_edge, ref_roi, red=args.red, zone=args.zone,
                               mask=shared_mask, history=tracker.history(args.zone), mask_cleaning=mask_cleaning,
                               debug=debug, **options, **assess_options)
        if debug and "mask" in debug:
            save_mask_outputs(args.save_masks, os.path.splitext(os.path.basename(args.nir))[0], debug)
        if args.history and not args.no_save:
            result["saved_to_history"] = tracker.add(args.zone, result)
        print(json.dumps(result, indent=2))
        return

    pairs, unpaired = collect_pairs(args.nir_glob, args.re_glob, args.red_glob, args.mask_glob)
    if not pairs:
        raise SystemExit("No matching NIR/red-edge pairs found. Check the patterns (quote them) and that "
                         "the part matched by * is identical in both.")

    def run(pair, history, index):
        mask = load_mask(pair["mask"]) if pair["mask"] else shared_mask
        debug = {} if args.save_masks else None
        result = analyze_vigor(pair["nir"], pair["red_edge"], ref_roi, red=pair["red"], zone=args.zone,
                               mask=mask, history=history, mask_cleaning=mask_cleaning, debug=debug,
                               **options, **assess_options)
        if debug and "mask" in debug and index % args.save_masks_every == 0:
            save_mask_outputs(args.save_masks, pair["key"], debug)
        result["key"] = pair["key"]
        return result

    results = []
    if args.combine:
        for index, pair in enumerate(pairs):
            try:
                results.append(run(pair, None, index))
            except Exception as error:
                results.append({"key": pair["key"], "valid": False, "error": f"{type(error).__name__}: {error}"})
        combined = combine_results(results, args.zone, tracker.history(args.zone), assess_options)
        if not args.no_save:
            combined["saved_to_history"] = tracker.add(args.zone, combined)
        output = {"mode": "combined", "unpaired": unpaired, "combined": combined}
    else:
        for index, pair in enumerate(pairs):
            try:
                result = run(pair, tracker.history(args.zone), index)
            except Exception as error:
                results.append({"key": pair["key"], "error": f"{type(error).__name__}: {error}"})
                continue
            if not args.no_save:
                result["saved_to_history"] = tracker.add(args.zone, result)
            results.append(result)
        output = {"mode": "per_pair", "count": len(pairs), "unpaired": unpaired, "results": results}

    print(format_table(output) if args.table else json.dumps(output, indent=2))


if __name__ == "__main__":
    main()
