import argparse
import contextlib
import inspect
import json
import os
import sys

import gardensense_infer
import preview
import thermal
import vigor

ANALYSIS_KEYS = {
    "refReflectance": "ref_reflectance",
    "fullScale": "full_scale",
    "roi": "analysis_roi",
    "maskThreshold": "mask_threshold",
    "minPlantFraction": "min_plant_fraction",
    "maxPlantFraction": "max_plant_fraction",
    "register": "register",
    "maxShift": "max_shift",
}
ASSESS_KEYS = {
    "baselineMode": "baseline_mode",
    "baselineN": "baseline_n",
    "watchZ": "watch_z",
    "alertZ": "alert_z",
}
UNSUPPORTED = "is not supported by the installed vigor.py (an older version); remove it from the request or zone config"


def vigor_params():
    return set(inspect.signature(vigor.analyze_vigor).parameters)


def vigor_supports(python_name):
    return python_name in vigor_params()


def parse_rect(value, name):
    if value is None:
        return None
    valid = (isinstance(value, (list, tuple)) and len(value) == 4
             and all(isinstance(v, (int, float)) and not isinstance(v, bool) for v in value))
    if not valid:
        raise ValueError(f"{name} must be [x, y, width, height]")
    return tuple(int(v) for v in value)


def build_vigor_settings(request):
    no_reference = bool(request.get("noReference"))
    ref_roi = None if no_reference else parse_rect(request.get("refRoi"), "refRoi")
    if not no_reference and ref_roi is None:
        raise ValueError("refRoi is required unless noReference is true")

    supported = vigor_params()
    analysis = {}
    for js_name, py_name in ANALYSIS_KEYS.items():
        value = request.get(js_name)
        if value is None:
            continue
        if py_name == "analysis_roi":
            value = parse_rect(value, "roi")
        if py_name not in supported:
            if py_name == "register" and value == "off":
                continue
            raise ValueError(f"{js_name} {UNSUPPORTED}")
        analysis[py_name] = value

    dark = request.get("dark", 0.0)
    if request.get("darkNir") is not None or request.get("darkRe") is not None:
        analysis["dark"] = {
            "nir": request["darkNir"] if request.get("darkNir") is not None else dark,
            "re": request["darkRe"] if request.get("darkRe") is not None else dark,
        }
    else:
        analysis["dark"] = dark

    assess = {py: request[js] for js, py in ASSESS_KEYS.items() if request.get(js) is not None}

    cleaning = request.get("maskCleaning")
    mask_cleaning = None
    if cleaning:
        mask_cleaning = {
            "open_radius": int(cleaning.get("open", 0)),
            "close_radius": int(cleaning.get("close", 0)),
            "min_component": int(cleaning.get("minArea", 0)),
        }
        if not any(mask_cleaning.values()):
            mask_cleaning = None
    return ref_roi, analysis, assess, mask_cleaning


def handle_vigor(request):
    ref_roi, analysis, assess, mask_cleaning = build_vigor_settings(request)
    zone = request.get("zone")
    history = request.get("history") or []
    save_dir = request.get("saveMasksDir")

    def run(nir, red_edge, mask_path, frame_history, key):
        mask = vigor.load_mask(mask_path) if mask_path else None
        debug = {} if save_dir else None
        result = vigor.analyze_vigor(nir, red_edge, ref_roi, zone=zone, mask=mask, history=frame_history,
                                     mask_cleaning=mask_cleaning, debug=debug, **analysis, **assess)
        if debug and "mask" in debug:
            vigor.save_mask_outputs(save_dir, key, debug)
        result["key"] = key
        return result

    frames = request.get("frames")
    if frames:
        results = []
        for index, frame in enumerate(frames):
            key = frame.get("key") or f"frame_{index}"
            try:
                results.append(run(frame["nir"], frame["redEdge"], frame.get("maskPath"), None, key))
            except Exception as error:
                results.append({"key": key, "valid": False, "error": f"{type(error).__name__}: {error}"})
        return vigor.combine_results(results, zone, history, assess)

    if not request.get("nir") or not request.get("redEdge"):
        raise ValueError("nir and redEdge are required (or frames)")
    key = request.get("key") or os.path.splitext(os.path.basename(request["nir"]))[0]
    return run(request["nir"], request["redEdge"], request.get("maskPath"), history, key)


class Handlers:
    def __init__(self, model, labels, crop="none", save_crops=None, review_below=0.70, pipeline_factory=None):
        self.model = model
        self.labels = labels
        self.crop = crop
        self.save_crops = save_crops
        self.review_below = review_below
        self.pipeline_factory = pipeline_factory
        self.pipeline = None

    def get_pipeline(self):
        if self.pipeline is None:
            factory = self.pipeline_factory or (lambda: gardensense_infer.get_pipeline(
                model_path=self.model, labels_path=self.labels, crop=self.crop,
                save_crop_dir=self.save_crops, review_threshold=self.review_below))
            self.pipeline = factory()
        return self.pipeline

    def classify(self, request):
        if not request.get("image"):
            raise ValueError("image is required")
        return self.get_pipeline().analyze(request["image"], species=request.get("species"),
                                           zone=request.get("zone"))

    def vigor(self, request):
        return handle_vigor(request)

    def thermal(self, request):
        if not request.get("image"):
            raise ValueError("image is required")
        if request.get("refRoi") is None or request.get("leafRoi") is None:
            raise ValueError("refRoi and leafRoi are required for thermal")
        options = {}
        if request.get("coolBelow") is not None:
            options["cool_below"] = float(request["coolBelow"])
        if request.get("warmAbove") is not None:
            options["warm_above"] = float(request["warmAbove"])
        return thermal.analyze_thermal(request["image"], parse_rect(request["refRoi"], "refRoi"),
                                       parse_rect(request["leafRoi"], "leafRoi"), **options)

    def preview(self, request):
        if not request.get("image"):
            raise ValueError("image is required")
        return preview.make_view(request["image"], request.get("output"))

    def ping(self, request):
        return {"pong": True}

    def capabilities(self, request):
        supported = vigor_params()
        options = {js: py in supported for js, py in ANALYSIS_KEYS.items()}
        return {"vigorOptions": options, "unsupportedVigorOptions": sorted(k for k, v in options.items() if not v)}

    def dispatch(self, request):
        handler = {"classify": self.classify, "vigor": self.vigor, "thermal": self.thermal, "preview": self.preview,
                   "ping": self.ping,
                   "capabilities": self.capabilities}.get(request.get("type"))
        if handler is None:
            raise ValueError(f"unknown request type {request.get('type')!r}; "
                             "expected classify, vigor, thermal, preview, capabilities or ping")
        return handler(request)


def serve(handlers, stdin, stdout):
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
                result = handlers.dispatch(request)
            send({"id": request_id, "ok": True, "result": result})
        except Exception as error:
            send({"id": request_id, "ok": False, "error": f"{type(error).__name__}: {error}"})


def main(argv=None):
    parser = argparse.ArgumentParser(description="GardenSense worker: RGB classification and NDRE over JSON lines")
    parser.add_argument("--model", default=gardensense_infer.DEFAULT_MODEL)
    parser.add_argument("--labels", default=gardensense_infer.DEFAULT_LABELS)
    parser.add_argument("--crop", choices=["none", "sam3", "sam3-remote"], default="none",
                        help="'sam3' needs a GPU machine and approved Hugging Face access, "
                             "'sam3-remote' uses the SAM3 service in sam3_service.py")
    parser.add_argument("--save-crops", default=None)
    parser.add_argument("--review-below", type=float, default=gardensense_infer.REVIEW_THRESHOLD)
    args = parser.parse_args(argv)
    handlers = Handlers(args.model, args.labels, args.crop, args.save_crops, args.review_below)
    serve(handlers, sys.stdin, sys.stdout)


if __name__ == "__main__":
    main()
