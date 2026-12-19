"""GardenSense SAM3 crop service for a local GPU machine (the Windows desktop with the RTX 3060 Ti). This file runs
ON THE DESKTOP, not on the laptop. The backend's "sam3-remote" crop mode sends each RGB image here.

SAM3 finds every leaf for the text prompt "leaf". Up to "max_leaves" of them are returned as separate crops (padded
by 10% of the leaf's size, everything except the leaf filled with gray, and the leaf brightened to
"target_brightness" when the request asks for it), so the backend can classify several leaves and average the
results instead of trusting one. A leaf is skipped when it is:
    - tiny (smaller than a quarter of the biggest usable leaf, or 1% of the photo)
    - cut off by the photo's edge (unless every leaf is)
    - mostly the same leaf as one already picked (SAM3 often finds a leaflet AND the whole leaf)
    - blurry (much less sharp than the sharpest leaf picked)
The settings arrive with each request. The reply keeps the old "image" field (the first crop), so an older backend
still works with this server.

Run it on the desktop (Command Prompt):
    set SAM3_SERVICE_KEY=the same value as SAM3_REMOTE_KEY in the backend's .env
    py -3.12 sam3_local_server.py

Then point the backend at it:  SAM3_REMOTE_URL=http://<desktop IP>:8000/crop
Add --half if the GPU runs out of memory (loads SAM3 in half precision, about half the memory).
"""

import argparse
import base64
import hmac
import io
import os
import sys
import threading

import numpy as np
from PIL import Image

MODEL_ID = "facebook/sam3"


def select_largest_confident(masks, scores, fraction=0.7):
    if len(masks) == 0:
        return None
    areas = masks.reshape(len(masks), -1).sum(axis=1)
    confident = np.nonzero(scores >= fraction * scores.max())[0]
    return int(confident[np.argmax(areas[confident])])


def crop_to_mask(image, mask, padding_fraction=0.05, background_fill=None):
    arr = np.array(image.convert("RGB"))
    if mask.shape != arr.shape[:2]:
        mask = np.array(
            Image.fromarray(mask.astype(np.uint8) * 255).resize((arr.shape[1], arr.shape[0]), Image.NEAREST)
        ) > 0
    ys, xs = np.nonzero(mask)
    if len(ys) == 0:
        return image
    height, width = mask.shape
    pad_y = int(height * padding_fraction)
    pad_x = int(width * padding_fraction)
    y1, y2 = max(0, ys.min() - pad_y), min(height, ys.max() + 1 + pad_y)
    x1, x2 = max(0, xs.min() - pad_x), min(width, xs.max() + 1 + pad_x)
    if background_fill is not None:
        arr = np.where(mask[..., None], arr, np.array(background_fill, dtype=np.uint8))
    return Image.fromarray(arr[y1:y2, x1:x2].astype(np.uint8))


# SAM3 works on a copy of the image shrunk to this size (it resizes its input to about 1008 pixels internally
#    anyway). Running it on the full camera photo made the server enlarge EVERY candidate mask to full size,
#    several GB of GPU memory, before choosing one. Only the chosen mask is enlarged, and the crop is cut from
#    the original full-resolution image, so the crop keeps its full quality.
MAX_SIDE = 1008


def shrink_for_sam3(image, max_side=MAX_SIDE):
    width, height = image.size
    scale = max(width, height) / max_side
    if scale <= 1:
        return image
    return image.resize((max(1, round(width / scale)), max(1, round(height / scale))), Image.BILINEAR)


# Crops bigger than this are shrunk before being sent back (the classifier only uses 224x224)
MAX_CROP_SIDE = 1024

# The leaf selection defaults (each can be overridden by the request's settings)
LEAF_DEFAULTS = {
    "max_leaves": 5,
    "confident_fraction": 0.7,  # A leaf's score must be at least 70% of the best score
    "min_area_fraction": 0.01,  # At least 1% of the photo
    "min_relative_area": 0.25,  # At least a quarter of the biggest usable leaf
    "max_overlap": 0.6,  # Skip a leaf that is 60%+ covered by one already picked
    "skip_edge_leaves": True,
    "min_relative_sharpness": 0.35,  # Skip a leaf less than 35% as sharp as the sharpest one picked
}


def touches_edge(mask):
    return bool(mask[0, :].any() or mask[-1, :].any() or mask[:, 0].any() or mask[:, -1].any())


def overlap(a, b):
    """How much of the smaller mask the other one covers (0 to 1)."""
    smaller = min(a.sum(), b.sum())
    return float((a & b).sum()) / smaller if smaller else 0.0


def erode(mask, radius):
    out = mask.copy()
    for _ in range(radius):
        shrunk = out.copy()
        shrunk[1:, :] &= out[:-1, :]
        shrunk[:-1, :] &= out[1:, :]
        shrunk[:, 1:] &= out[:, :-1]
        shrunk[:, :-1] &= out[:, 1:]
        out = shrunk
    return out


def leaf_sharpness(gray, mask):
    """How sharp a leaf is: the variance of the Laplacian (an edge filter) inside the leaf. The mask is shrunk a few
    pixels first, so the leaf's own outline doesn't count as detail. Only meaningful compared with other leaves of
    the SAME photo."""
    lap = np.zeros_like(gray)
    lap[1:-1, 1:-1] = (gray[:-2, 1:-1] + gray[2:, 1:-1] + gray[1:-1, :-2] + gray[1:-1, 2:]
                       - 4 * gray[1:-1, 1:-1])
    inner = erode(mask, 3)
    values = lap[inner] if inner.sum() >= 50 else lap[mask]
    return float(values.var()) if values.size else 0.0


def select_leaves(masks, scores, gray, settings=None):
    """Picks the leaves to crop, biggest first. Returns a list of (index, sharpness, touches_edge)."""
    s = {**LEAF_DEFAULTS, **(settings or {})}
    if len(masks) == 0:
        return []
    count = len(masks)
    height, width = masks.shape[1:]
    areas = masks.reshape(count, -1).sum(axis=1)
    confident = scores >= float(s["confident_fraction"]) * scores.max()

    candidates = [int(i) for i in np.argsort(-areas)
                  if confident[i] and areas[i] >= float(s["min_area_fraction"]) * height * width]
    if not candidates:
        # Nothing passes the filters: fall back to the old behavior (the largest confident leaf)
        return [(select_largest_confident(masks, scores), None, None)]

    edges = {i: touches_edge(masks[i]) for i in candidates}
    if s["skip_edge_leaves"]:
        inside = [i for i in candidates if not edges[i]]
        if inside:
            candidates = inside

    largest = areas[candidates[0]]
    chosen = []
    for i in candidates:
        if areas[i] < float(s["min_relative_area"]) * largest:
            break  # Sorted biggest first, so every leaf after this one is smaller too
        if any(overlap(masks[i], masks[j]) > float(s["max_overlap"]) for j in chosen):
            continue
        chosen.append(i)
        if len(chosen) >= int(s["max_leaves"]):
            break

    sharpness = {i: leaf_sharpness(gray, masks[i]) for i in chosen}
    sharpest = max(sharpness.values())
    kept = [i for i in chosen if sharpness[i] >= float(s["min_relative_sharpness"]) * sharpest]
    return [(i, sharpness[i], edges[i]) for i in kept]


def crop_leaf(image, mask, leaf_padding=0.10, background_fill=None, target_brightness=None):
    """Cuts one leaf out of the full-resolution photo. The padding is a fraction of the LEAF's size (not the
    photo's), so the leaf fills most of the crop like the training images. With target_brightness (0-255), the
    leaf's pixels are brightened (or darkened) so their average brightness matches it, with the gain kept between
    0.6x and 3x. The training photos are evenly lit and much brighter than leaves under the grow light."""
    arr = np.array(image.convert("RGB")).astype(np.float32)
    if mask.shape != arr.shape[:2]:
        mask = np.array(
            Image.fromarray(mask.astype(np.uint8) * 255).resize((arr.shape[1], arr.shape[0]), Image.NEAREST)
        ) > 0
    ys, xs = np.nonzero(mask)
    if len(ys) == 0:
        return image
    height, width = mask.shape
    pad = int(max(ys.max() - ys.min(), xs.max() - xs.min()) * leaf_padding)
    y1, y2 = max(0, ys.min() - pad), min(height, ys.max() + 1 + pad)
    x1, x2 = max(0, xs.min() - pad), min(width, xs.max() + 1 + pad)
    if target_brightness:
        brightness = float((arr[mask] @ np.array([0.299, 0.587, 0.114], dtype=np.float32)).mean())
        if brightness > 0:
            gain = float(np.clip(float(target_brightness) / brightness, 0.6, 3.0))
            arr[mask] = np.clip(arr[mask] * gain, 0, 255)
    if background_fill is not None:
        arr = np.where(mask[..., None], arr, np.array(background_fill, dtype=np.float32))
    return Image.fromarray(arr[y1:y2, x1:x2].astype(np.uint8))


def encode_crop(crop):
    if max(crop.size) > MAX_CROP_SIDE:
        crop = crop.copy()
        crop.thumbnail((MAX_CROP_SIDE, MAX_CROP_SIDE), Image.LANCZOS)
    buffer = io.BytesIO()
    crop.save(buffer, format="JPEG", quality=95)
    return base64.b64encode(buffer.getvalue()).decode("ascii")


def crop_reply(item, run, expected_key):
    """Checks the key, runs SAM3 through run(image, prompt, threshold, mask_threshold) -> (masks, scores), and
    returns the picked leaves as base64 JPEG crops (or "sam3_no_detection" when no leaf is found)."""
    from fastapi import HTTPException

    if not hmac.compare_digest(str(item.get("key", "")), expected_key):
        raise HTTPException(status_code=401, detail="bad key")
    try:
        image = Image.open(io.BytesIO(base64.b64decode(item["image"]))).convert("RGB")
    except Exception:
        raise HTTPException(status_code=400, detail="image must be a base64-encoded picture")

    settings = item.get("settings") or {}
    small = shrink_for_sam3(image)
    masks, scores = run(
        small,
        settings.get("prompt", "leaf"),
        float(settings.get("threshold", 0.3)),
        float(settings.get("mask_threshold", 0.5)),
    )

    gray = np.array(small.convert("L"), dtype=np.float32)
    leaves = select_leaves(masks, scores, gray, settings)
    if not leaves:
        return {"method": "sam3_no_detection", "objects": 0, "score": None, "image": None, "crops": []}

    fill = settings.get("background_fill", [128, 128, 128])
    leaf_padding = float(settings.get("leaf_padding", 0.10))
    target_brightness = settings.get("target_brightness")
    pixels = masks.shape[1] * masks.shape[2]
    crops = []
    for index, sharpness, edge in leaves:
        cropped = crop_leaf(image, masks[index], leaf_padding, tuple(fill) if fill else None, target_brightness)
        crops.append({
            "image": encode_crop(cropped),
            "score": round(float(scores[index]), 4),
            "area_fraction": round(float(masks[index].sum()) / pixels, 4),
            "sharpness": round(sharpness, 2) if sharpness is not None else None,
            "touches_edge": edge,
        })

    return {
        "method": "sam3",
        "objects": int(len(masks)),
        "score": crops[0]["score"],
        "image": crops[0]["image"],  # The old single-crop field, for older backends
        "crops": crops,
    }


def build_app(run, expected_key, info):
    from fastapi import FastAPI

    app = FastAPI(title="GardenSense SAM3 crop service")
    gpu_lock = threading.Lock()  # one image at a time on the GPU

    @app.get("/health")
    def health():
        return {"ok": True, **info}

    @app.post("/crop")
    def crop(item: dict):
        with gpu_lock:
            return crop_reply(item, run, expected_key)

    return app


def load_sam3(half=False):
    import torch
    from transformers import Sam3Model, Sam3Processor

    if not torch.cuda.is_available():
        sys.exit("CUDA isn't available to PyTorch on this machine (check the CUDA build of PyTorch and the NVIDIA driver)")

    dtype = torch.float16 if half else torch.float32
    model = Sam3Model.from_pretrained(MODEL_ID).to("cuda", dtype=dtype).eval()
    processor = Sam3Processor.from_pretrained(MODEL_ID)

    def run(image, prompt, threshold, mask_threshold):
        inputs = processor(images=image, text=prompt, return_tensors="pt").to("cuda")
        if half:
            inputs["pixel_values"] = inputs["pixel_values"].to(dtype)
        with torch.no_grad():
            outputs = model(**inputs)
        results = processor.post_process_instance_segmentation(
            outputs,
            threshold=threshold,
            mask_threshold=mask_threshold,
            target_sizes=inputs.get("original_sizes").tolist(),
        )[0]
        masks = results["masks"].cpu().numpy().astype(bool)
        scores = results["scores"].float().cpu().numpy()
        if masks.ndim == 2:
            masks = masks[None]
        return masks, scores

    info = {
        "device": "cuda",
        "gpu": torch.cuda.get_device_name(0),
        "half": half,
        "gpu_memory_used_gb": round(torch.cuda.memory_allocated() / 1e9, 2),
    }
    return run, info


def main():
    parser = argparse.ArgumentParser(description="GardenSense SAM3 crop service (local GPU)")
    parser.add_argument("--port", type=int, default=8000)
    parser.add_argument("--half", action="store_true",
                        help="load SAM3 in half precision (about half the GPU memory), try this if you get CUDA out of memory")
    args = parser.parse_args()

    key = os.environ.get("SAM3_SERVICE_KEY")
    if not key:
        sys.exit("Set SAM3_SERVICE_KEY first (the same value as SAM3_REMOTE_KEY in the backend's .env)")

    print("Loading SAM3 (the first run downloads several GB)...", flush=True)
    run, info = load_sam3(args.half)
    print(f"SAM3 ready on {info['gpu']} ({info['gpu_memory_used_gb']} GB of GPU memory in use)", flush=True)

    import uvicorn

    uvicorn.run(build_app(run, key, info), host="0.0.0.0", port=args.port)


if __name__ == "__main__":
    main()
