"""GardenSense SAM3 crop service. This file is DEPLOYED TO MODAL (a serverless GPU platform), it is NOT run on
the laptop. The laptop can't run current SAM3 (it needs PyTorch 2.6+, which isn't available for Intel Macs), so
the backend's worker sends each RGB image here, SAM3 finds the leaf on a GPU, and the cropped leaf comes back.

The crop logic is the same as the Colab notebook: text prompt "leaf", the largest mask among the confident ones,
5% padding, and everything except the leaf filled with gray. gardensense_infer.py sends these settings with
every request, so they are still changed in one place.

One-time setup, from the backend folder with the virtualenv active:
    python -m pip install modal
    modal setup
    modal secret create gardensense-sam3 HF_TOKEN=hf_your_token SAM3_SERVICE_KEY=any_long_random_string
    modal deploy inference/sam3_service.py

"modal deploy" prints the endpoint URL. Put it, and the same key, in the backend's .env:
    SAM3_REMOTE_URL=https://....modal.run
    SAM3_REMOTE_KEY=any_long_random_string
"""

import modal

MODEL_ID = "facebook/sam3"

app = modal.App("gardensense-sam3")

# The SAM3 weights (several GB) are downloaded once into this volume, so new containers don't download them again
hf_cache = modal.Volume.from_name("gardensense-hf-cache", create_if_missing=True)

image = modal.Image.debian_slim(python_version="3.12").uv_pip_install(
    "torch", "transformers==5.3.0", "accelerate", "pillow", "numpy", "fastapi[standard]"
)


def select_largest_confident(masks, scores, fraction=0.7):
    import numpy as np

    if len(masks) == 0:
        return None
    areas = masks.reshape(len(masks), -1).sum(axis=1)
    confident = np.nonzero(scores >= fraction * scores.max())[0]
    return int(confident[np.argmax(areas[confident])])


def crop_to_mask(image, mask, padding_fraction=0.05, background_fill=None):
    import numpy as np
    from PIL import Image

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


def handle_crop_request(item, run):
    """Checks the key, runs SAM3 through run(image, prompt, threshold, mask_threshold) -> (masks, scores),
    and returns the cropped leaf as a base64 PNG (or "sam3_no_detection" when no leaf is found)."""
    import base64
    import hmac
    import io
    import os

    from fastapi import HTTPException
    from PIL import Image

    expected = os.environ.get("SAM3_SERVICE_KEY", "")
    if not expected or not hmac.compare_digest(str(item.get("key", "")), expected):
        raise HTTPException(status_code=401, detail="bad key")

    try:
        image = Image.open(io.BytesIO(base64.b64decode(item["image"]))).convert("RGB")
    except Exception:
        raise HTTPException(status_code=400, detail="image must be a base64-encoded picture")

    settings = item.get("settings") or {}
    masks, scores = run(
        image,
        settings.get("prompt", "leaf"),
        float(settings.get("threshold", 0.3)),
        float(settings.get("mask_threshold", 0.5)),
    )

    selected = select_largest_confident(masks, scores)
    if selected is None:
        return {"method": "sam3_no_detection", "objects": 0, "score": None, "image": None}

    fill = settings.get("background_fill", [128, 128, 128])
    cropped = crop_to_mask(
        image, masks[selected], float(settings.get("padding_fraction", 0.05)), tuple(fill) if fill else None
    )
    buffer = io.BytesIO()
    cropped.save(buffer, format="PNG")
    return {
        "method": "sam3",
        "objects": int(len(masks)),
        "score": round(float(scores[selected]), 4),
        "image": base64.b64encode(buffer.getvalue()).decode("ascii"),
    }


@app.cls(
    image=image,
    gpu="T4",  # the same GPU the Colab notebook used
    secrets=[modal.Secret.from_name("gardensense-sam3")],  # HF_TOKEN and SAM3_SERVICE_KEY
    volumes={"/root/.cache/huggingface": hf_cache},
    scaledown_window=30,  # shut down 30 s after a crop: captures are 20 min apart and idle time is billed
    timeout=600,
)
class Sam3Service:
    @modal.enter()
    def load(self):
        import torch
        from transformers import Sam3Model, Sam3Processor

        self.torch = torch
        self.model = Sam3Model.from_pretrained(MODEL_ID).to("cuda").eval()
        self.processor = Sam3Processor.from_pretrained(MODEL_ID)
        hf_cache.commit()  # keep the downloaded weights for the next container

    def run(self, image, prompt, threshold, mask_threshold):
        inputs = self.processor(images=image, text=prompt, return_tensors="pt").to("cuda")
        with self.torch.no_grad():
            outputs = self.model(**inputs)
        results = self.processor.post_process_instance_segmentation(
            outputs,
            threshold=threshold,
            mask_threshold=mask_threshold,
            target_sizes=inputs.get("original_sizes").tolist(),
        )[0]
        masks = results["masks"].cpu().numpy().astype(bool)
        scores = results["scores"].cpu().numpy()
        if masks.ndim == 2:
            masks = masks[None]
        return masks, scores

    @modal.fastapi_endpoint(method="POST")
    def crop(self, item: dict):
        return handle_crop_request(item, self.run)
