import argparse
import base64
import contextlib
import io
import json
import os
import sys
import threading
import time
import urllib.request
from datetime import datetime, timezone

import numpy as np
from PIL import Image, ImageOps

IMG_SIZE = (224, 224)
REVIEW_THRESHOLD = 0.70
MAX_LEAVES = 5  # How many leaf crops the SAM3 server may send back per photo
FLIP_CHECK = True  # Also classify a mirrored copy of each leaf and average the two (a cheap accuracy boost)
# With a species filter, the share of the model's belief that must already be on that species. Below it, the
#    filtered result is mostly noise, so it is marked uncertain instead of being blown up to a confident answer.
SPECIES_MIN_MASS = 0.20
# Sent to the SAM3 server with every request, so they can be tuned here without restarting the desktop:
LEAF_PADDING = 0.10  # Gray margin around each leaf crop, as a fraction of the leaf's size
TARGET_BRIGHTNESS = 100  # Average leaf brightness (0-255) the crops are adjusted to, None turns it off
# The smallest leaf the SAM3 server keeps, as a fraction of the photo's area. The server's own default (1%) only let
#    the single biggest tomato leaflet through in the Pi photos; 0.4% is about a 160 x 110 pixel leaf in a
#    2304 x 1296 photo. Lower lets more (but smaller, blurrier) leaves in.
MIN_LEAF_AREA = 0.004
# Photos bigger than this on their long side (e.g. a phone's 50 or 200 MP mode) are shrunk before anything else:
#    SAM3 works at ~1000 px and the leaf crops are capped at 1024 px, so the extra pixels only slow the upload to the
#    SAM3 server. 4608 is the Pi camera's full resolution, so Pi photos are never shrunk. The file on disk is untouched.
MAX_IMAGE_SIDE = 4608
# Pillow refuses images over ~179 MP as a safety check against malicious files. Capture photos come from our own
#    cameras, so the limit is raised to fit a 200 MP phone photo (16320 x 12240) before it gets shrunk.
Image.MAX_IMAGE_PIXELS = 250_000_000
GRAY = (128, 128, 128)
BACKGROUND_CLASS = "Background_without_leaves"
CONDITION_GROUPS = {"Early_blight": "Blight", "Late_blight": "Blight"}
DEFAULT_MODEL = "plant_disease_rgb.tflite"
DEFAULT_LABELS = "class_names.txt"
VALID_EXTENSIONS = (".jpg", ".jpeg", ".png", ".bmp")
CROP_MODES = ("none", "sam3", "sam3-remote")


def load_interpreter(model_path):
    interpreter_class = None
    for module_name in ("ai_edge_litert.interpreter", "tflite_runtime.interpreter"):
        try:
            module = __import__(module_name, fromlist=["Interpreter"])
            interpreter_class = module.Interpreter
            break
        except ImportError:
            continue
    if interpreter_class is None:
        import tensorflow as tf
        interpreter_class = tf.lite.Interpreter
    interpreter = interpreter_class(model_path=model_path)
    interpreter.allocate_tensors()
    return interpreter


def load_labels(path):
    with open(path, "r") as f:
        return [line.strip() for line in f if line.strip()]


def parse_label(label):
    if "___" in label:
        species, condition = label.split("___", 1)
    else:
        species, condition = label, None
    healthy = condition is not None and condition.lower() == "healthy"
    return species, condition, healthy


def species_mask(labels, species):
    wanted = species.lower().replace(" ", "_")
    return np.array([parse_label(label)[0].lower().startswith(wanted) for label in labels])


def restrict_to_species(probabilities, mask):
    restricted = probabilities * mask
    total = restricted.sum()
    if total <= 0:
        return None
    return restricted / total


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


def pad_to_square(image, fill=GRAY):
    """Centers the image on a square of the fill color, so resizing to 224x224 doesn't stretch the leaf."""
    image = image.convert("RGB")
    width, height = image.size
    side = max(width, height)
    if width == height:
        return image
    square = Image.new("RGB", (side, side), tuple(fill))
    square.paste(image, ((side - width) // 2, (side - height) // 2))
    return square


class Sam3Segmenter:
    def __init__(self, prompt="leaf", threshold=0.3, mask_threshold=0.5, padding_fraction=0.05,
                 background_fill=GRAY, model_id="facebook/sam3", device=None):
        import torch
        from transformers import Sam3Model, Sam3Processor

        self.prompt = prompt
        self.threshold = threshold
        self.mask_threshold = mask_threshold
        self.padding_fraction = padding_fraction
        self.background_fill = background_fill
        self.torch = torch
        self.device = device or ("cuda" if torch.cuda.is_available() else "cpu")
        if self.device == "cpu":
            print("Warning: SAM3 is running on CPU and will be very slow", file=sys.stderr)
        self.model = Sam3Model.from_pretrained(model_id).to(self.device).eval()
        self.processor = Sam3Processor.from_pretrained(model_id)

    def _run(self, image):
        inputs = self.processor(images=image, text=self.prompt, return_tensors="pt").to(self.device)
        with self.torch.no_grad():
            outputs = self.model(**inputs)
        results = self.processor.post_process_instance_segmentation(
            outputs,
            threshold=self.threshold,
            mask_threshold=self.mask_threshold,
            target_sizes=inputs.get("original_sizes").tolist(),
        )[0]
        masks = results["masks"].cpu().numpy().astype(bool)
        scores = results["scores"].cpu().numpy()
        if masks.ndim == 2:
            masks = masks[None]
        return masks, scores

    def __call__(self, image):
        """Returns (crops, method, info). Running SAM3 on this machine keeps the single largest leaf; the
        multi-leaf selection lives in the desktop server (sam3_local_server.py)."""
        masks, scores = self._run(image)
        selected = select_largest_confident(masks, scores)
        if selected is None:
            return [image], "sam3_no_detection", {"objects": 0, "crops": []}
        cropped = crop_to_mask(image, masks[selected], self.padding_fraction, self.background_fill)
        return [cropped], "sam3", {"objects": int(len(masks)), "crops": [{"score": round(float(scores[selected]), 4)}]}


class RemoteSam3Segmenter:
    """SAM3 on a remote GPU machine (sam3_local_server.py on the desktop), for machines that can't run SAM3
    themselves. The server sends back up to max_leaves leaf crops (an older server, or the Modal version, sends
    one). If the service can't be reached or fails, the full image is classified instead (crop method
    "sam3_remote_failed"), so the analysis still completes."""

    def __init__(self, url, key, timeout=240.0, prompt="leaf", threshold=0.3, mask_threshold=0.5,
                 padding_fraction=0.05, background_fill=GRAY, max_leaves=MAX_LEAVES):
        self.url = url
        self.key = key
        self.timeout = timeout
        self.settings = {
            "prompt": prompt,
            "threshold": threshold,
            "mask_threshold": mask_threshold,
            "padding_fraction": padding_fraction,
            "background_fill": list(background_fill) if background_fill else None,
            "max_leaves": max_leaves,
            "leaf_padding": LEAF_PADDING,
            "target_brightness": TARGET_BRIGHTNESS,
            "min_area_fraction": MIN_LEAF_AREA,
        }

    @classmethod
    def from_env(cls):
        url = os.environ.get("SAM3_REMOTE_URL")
        key = os.environ.get("SAM3_REMOTE_KEY")
        if not url or not key:
            raise ValueError("crop 'sam3-remote' needs SAM3_REMOTE_URL and SAM3_REMOTE_KEY (set them in the backend's .env)")
        return cls(url, key, timeout=float(os.environ.get("SAM3_REMOTE_TIMEOUT", "240")))

    def __call__(self, image):
        buffer = io.BytesIO()
        image.convert("RGB").save(buffer, format="JPEG", quality=95)
        body = json.dumps({
            "key": self.key,
            "image": base64.b64encode(buffer.getvalue()).decode("ascii"),
            "settings": self.settings,
        }).encode("utf-8")
        request = urllib.request.Request(self.url, data=body, headers={"Content-Type": "application/json"},
                                         method="POST")
        try:
            with urllib.request.urlopen(request, timeout=self.timeout) as response:
                reply = json.loads(response.read().decode("utf-8"))
            crops = reply.get("crops")
            if not crops and reply.get("image"):
                crops = [{"image": reply["image"], "score": reply.get("score")}]  # An older single-crop server
            if reply.get("method") != "sam3" or not crops:
                return [image], "sam3_no_detection", {"objects": 0, "crops": []}
            images = [Image.open(io.BytesIO(base64.b64decode(c["image"]))).convert("RGB") for c in crops]
            info = {
                "objects": reply.get("objects"),
                "crops": [{k: v for k, v in c.items() if k != "image"} for c in crops],
            }
            return images, "sam3", info
        except Exception as error:
            print(f"Remote SAM3 failed ({type(error).__name__}: {error}); classifying the full image", file=sys.stderr)
            return [image], "sam3_remote_failed", {"objects": None, "crops": []}


class GardenSensePipeline:
    def __init__(self, model_path=DEFAULT_MODEL, labels_path=DEFAULT_LABELS, segmenter=None,
                 review_threshold=REVIEW_THRESHOLD, save_crop_dir=None, interpreter=None):
        self.model_path = model_path
        self.labels = load_labels(labels_path)
        self.segmenter = segmenter
        self.review_threshold = review_threshold
        self.save_crop_dir = save_crop_dir
        self.interpreter = interpreter or load_interpreter(model_path)
        self.input_details = self.interpreter.get_input_details()
        self.output_details = self.interpreter.get_output_details()
        self.lock = threading.Lock()
        if save_crop_dir:
            os.makedirs(save_crop_dir, exist_ok=True)

    def _predict(self, image):
        resized = image.convert("RGB").resize(IMG_SIZE)
        batch = np.expand_dims(np.array(resized, dtype=np.uint8), axis=0)
        self.interpreter.set_tensor(self.input_details[0]["index"], batch)
        self.interpreter.invoke()
        output = self.interpreter.get_tensor(self.output_details[0]["index"])[0]
        return output.astype(np.float32) / 255.0

    def _predict_leaf(self, crop):
        """One leaf's class probabilities: the crop is padded to a square (so it isn't stretched), and with
        FLIP_CHECK a mirrored copy is classified too and the two are averaged."""
        square = pad_to_square(crop)
        probabilities = self._predict(square)
        if FLIP_CHECK:
            probabilities = (probabilities + self._predict(ImageOps.mirror(square))) / 2
        return probabilities, square

    def analyze(self, image_path, species=None, zone=None):
        warnings = []
        mask = None
        if species:
            mask = species_mask(self.labels, species)
            if not mask.any():
                available = sorted({parse_label(label)[0] for label in self.labels})
                raise ValueError(f"No classes match species '{species}'. Available: {available}")

        image = Image.open(image_path)
        original_size = image.size
        if max(original_size) > MAX_IMAGE_SIDE:
            image.draft("RGB", (MAX_IMAGE_SIDE, MAX_IMAGE_SIDE))  # A JPEG can be decoded at reduced size directly
            image = image.convert("RGB")
            image.thumbnail((MAX_IMAGE_SIDE, MAX_IMAGE_SIDE), Image.LANCZOS, reducing_gap=3.0)
            warnings.append(f"photo shrunk from {original_size[0]}x{original_size[1]} to "
                            f"{image.size[0]}x{image.size[1]} before analysis")
        image = image.convert("RGB")

        # Every leaf crop is classified, and the plant's result is the AVERAGE of the leaves' probabilities
        #    (more reliable than trusting one leaf, or the most confident one)
        with self.lock:
            crops, crop_method, crop_info = [image], "none", {"objects": None, "crops": []}
            if self.segmenter is not None:
                sent_at = time.time()
                crops, crop_method, crop_info = self.segmenter(image)
                # Shows in the backend's console (the worker's stderr), next to the backend's own capture lines
                capture_id = os.path.basename(os.path.dirname(os.path.abspath(image_path)))
                outcome = {
                    "sam3": f"{len(crops)} leaf crop(s) back from the SAM3 server",
                    "sam3_no_detection": "SAM3 server answered but found no leaf, using the full photo",
                    "sam3_remote_failed": "SAM3 server failed or couldn't be reached, using the full photo",
                }.get(crop_method, f"crop method {crop_method}")
                # Magenta, yellow when no leaf was found, red when the SAM3 server failed
                color = {"sam3": "35", "sam3_no_detection": "33"}.get(crop_method, "31")
                print(f"\x1b[1;{color}m[capture {capture_id}] 2/3\x1b[0;{color}m {outcome} "
                      f"({time.time() - sent_at:.1f}s)\x1b[0m", file=sys.stderr, flush=True)
            leaf_results = [self._predict_leaf(crop) for crop in crops]
        leaf_probabilities = [p for p, _ in leaf_results]
        squares = [s for _, s in leaf_results]
        probabilities = np.mean(leaf_probabilities, axis=0)

        force_uncertain = False
        species_mass = None
        if mask is not None:
            species_mass = float((probabilities * mask).sum())
            restricted = restrict_to_species(probabilities, mask)
            if restricted is None:
                warnings.append("species filter had no probability mass; result is unrestricted")
            else:
                probabilities = restricted
                restricted_leaves = [restrict_to_species(p, mask) for p in leaf_probabilities]
                leaf_probabilities = [r if r is not None else p for r, p in zip(restricted_leaves, leaf_probabilities)]
                if species_mass < SPECIES_MIN_MASS:
                    force_uncertain = True
                    warnings.append(f"only {species_mass:.0%} of the model's belief was on {species}; "
                                    "the result is marked uncertain")

        if crop_method == "sam3_no_detection":
            warnings.append("SAM3 found no leaf; the full image was classified")
        elif crop_method == "sam3_remote_failed":
            warnings.append("the remote SAM3 service failed or couldn't be reached; the full image was classified")

        order = np.argsort(probabilities)[::-1][:3]
        top_predictions = [
            {"label": self.labels[i], "confidence": round(float(probabilities[i]), 4)} for i in order
        ]

        best_index = int(order[0])
        best_label = self.labels[best_index]
        confidence = float(probabilities[best_index])
        best_species, condition, healthy = parse_label(best_label)

        # How many leaves, on their own, came to the same answer as the average
        leaf_tops = [int(np.argmax(p)) for p in leaf_probabilities]
        used = len(leaf_tops)
        agree = sum(1 for top in leaf_tops if top == best_index)
        leaves_disagree = used >= 2 and agree * 2 < used
        if leaves_disagree:
            warnings.append(f"only {agree} of {used} leaves agree with the result")

        if best_species == BACKGROUND_CLASS:
            status = "no_plant_detected"
        elif confidence < self.review_threshold or force_uncertain or leaves_disagree:
            status = "uncertain"
        elif healthy:
            status = "healthy"
        else:
            status = "needs_attention"

        needs_review = status in ("uncertain", "no_plant_detected") or crop_method in ("sam3_no_detection", "sam3_remote_failed")

        crop_paths = []
        if self.save_crop_dir:
            # Named after the image's folder too, so each capture keeps its own crops instead of overwriting
            #    the last ones (every capture's image is called plant_RGB.png, its folder is the capture id):
            #    storage/captures/20261201T043711Z/plant_RGB.png -> crops/20261201T043711Z_plant_RGB_crop1.jpg
            #    The saved crops are the padded squares the classifier actually sees.
            base = os.path.splitext(os.path.basename(image_path))[0]
            folder = os.path.basename(os.path.dirname(os.path.abspath(image_path)))
            name = f"{folder}_{base}" if folder else base
            for index, square in enumerate(squares, start=1):
                path = os.path.join(self.save_crop_dir, f"{name}_crop{index}.jpg")
                square.save(path)
                crop_paths.append(path)

        sam3_crops = crop_info.get("crops") or []
        leaf_details = []
        for index, top in enumerate(leaf_tops):
            detail = {
                "label": self.labels[top],
                "confidence": round(float(leaf_probabilities[index][top]), 4),
            }
            if index < len(sam3_crops):
                detail.update({k: sam3_crops[index].get(k) for k in ("score", "area_fraction", "sharpness")
                               if k in sam3_crops[index]})
            leaf_details.append(detail)

        return {
            "image": image_path,
            "analyzed_at": datetime.now(timezone.utc).isoformat(),
            "zone": zone,
            "species_filter": species,
            "crop_method": crop_method,
            "crop_path": crop_paths[0] if crop_paths else None,
            "crop_paths": crop_paths,
            "status": status,
            "needs_review": needs_review,
            "prediction": {
                "label": best_label,
                "species": best_species,
                "species_display": best_species.replace("_", " "),
                "condition": condition,
                "condition_display": condition.replace("_", " ") if condition else None,
                "condition_group": CONDITION_GROUPS.get(condition, condition),
                "healthy": healthy,
                "confidence": round(confidence, 4),
            },
            "top_predictions": top_predictions,
            "leaves": {
                "used": used,
                "agree": agree,
                "sam3_objects": crop_info.get("objects"),
                "detail": leaf_details,
            },
            "species_mass": round(species_mass, 4) if species_mass is not None else None,
            "warnings": warnings,
            "model": os.path.basename(self.model_path),
        }


_PIPELINES = {}


def get_pipeline(model_path=DEFAULT_MODEL, labels_path=DEFAULT_LABELS, crop="none",
                 save_crop_dir=None, review_threshold=REVIEW_THRESHOLD):
    if crop not in CROP_MODES:
        raise ValueError("crop must be 'none', 'sam3' or 'sam3-remote'")
    key = (model_path, labels_path, crop, save_crop_dir, review_threshold)
    if key not in _PIPELINES:
        if crop == "sam3":
            segmenter = Sam3Segmenter()
        elif crop == "sam3-remote":
            segmenter = RemoteSam3Segmenter.from_env()
        else:
            segmenter = None
        _PIPELINES[key] = GardenSensePipeline(
            model_path, labels_path, segmenter=segmenter,
            review_threshold=review_threshold, save_crop_dir=save_crop_dir,
        )
    return _PIPELINES[key]


def analyze_image(image_path, species=None, zone=None, **config):
    return get_pipeline(**config).analyze(image_path, species=species, zone=zone)


def collect_image_paths(paths):
    collected = []
    for path in paths:
        if os.path.isdir(path):
            for filename in sorted(os.listdir(path)):
                if filename.lower().endswith(VALID_EXTENSIONS):
                    collected.append(os.path.join(path, filename))
        else:
            collected.append(path)
    return collected


def run_worker(pipeline, stdin, stdout):
    def send(message):
        stdout.write(json.dumps(message) + "\n")
        stdout.flush()

    send({"ready": True})
    for line in stdin:
        line = line.strip()
        if not line:
            continue
        request_id = None
        try:
            request = json.loads(line)
            request_id = request.get("id")
            with contextlib.redirect_stdout(sys.stderr):
                result = pipeline.analyze(
                    request["image"], species=request.get("species"), zone=request.get("zone")
                )
            send({"id": request_id, "ok": True, "result": result})
        except Exception as error:
            send({"id": request_id, "ok": False, "error": f"{type(error).__name__}: {error}"})


def build_parser():
    parser = argparse.ArgumentParser(description="GardenSense inference: crop, classify, restrict, flag")
    parser.add_argument("--model", default=DEFAULT_MODEL)
    parser.add_argument("--labels", default=DEFAULT_LABELS)
    parser.add_argument("--crop", choices=list(CROP_MODES), default="none",
                        help="'sam3' needs a GPU machine and approved Hugging Face access, "
                             "'sam3-remote' uses the SAM3 service in sam3_service.py")
    parser.add_argument("--species", default=None, help="restrict to the zone's known plant, e.g. Tomato")
    parser.add_argument("--zone", default=None, help="zone id to echo back in the result")
    parser.add_argument("--save-crops", default=None, help="folder to save the processed crops in")
    parser.add_argument("--review-below", type=float, default=REVIEW_THRESHOLD)
    parser.add_argument("--worker", action="store_true",
                        help="long-running mode: read JSON lines on stdin, write JSON lines on stdout")
    parser.add_argument("inputs", nargs="*", help="image files and/or folders (one-shot mode)")
    return parser


def main(argv=None):
    args = build_parser().parse_args(argv)
    if not args.worker and not args.inputs:
        raise SystemExit("Provide image paths, or use --worker")

    with contextlib.redirect_stdout(sys.stderr):
        pipeline = get_pipeline(
            model_path=args.model, labels_path=args.labels, crop=args.crop,
            save_crop_dir=args.save_crops, review_threshold=args.review_below,
        )

    if args.worker:
        run_worker(pipeline, sys.stdin, sys.stdout)
        return

    results = []
    for path in collect_image_paths(args.inputs):
        try:
            results.append(pipeline.analyze(path, species=args.species, zone=args.zone))
        except Exception as error:
            results.append({"image": path, "error": f"{type(error).__name__}: {error}"})
    print(json.dumps(results, indent=2))


if __name__ == "__main__":
    main()
