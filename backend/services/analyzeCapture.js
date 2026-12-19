/* Runs the image analysis on a stored capture and saves the results, using the Python worker in inference/
    (gardensense_worker.py), which stays running between captures:
      - RGB:            plant type + disease (TFLite classifier, with the leaves cropped by SAM3 first)
      - NIR + red edge: NDRE vigor (vigor.py), compared against the plant's own earlier NDRE readings
      - Thermal:        leaf temperature vs the taped reference (thermal.py), shown on the dashboard only,
                        not part of the fused verdict yet
    Each camera's short result goes into capture_images (the captions on the dashboard), and the full RGB and
    NDRE results plus their fused verdict (services/fusion.js) go into analysis_results. This runs AFTER the Pi
    has been answered, and captures are analyzed one at a time in the order they arrive (so each NDRE reading
    is compared against all the readings before it, and a backlog can't overload the worker).

    Settings (model files, crop mode, timeouts, and each zone's NDRE settings) are in
    inference/analysis.config.json. If inference/gardensense_worker.py isn't there, captures are simply
    stored without analysis. */

// GENERAL IMPORTS
const fs = require("fs");
const path = require("path");

// DATABASE ACCESS HELPERS
const { dbQuery } = require("../db/main.js");

// HELPERS
const { CAPTURES_DIR, MODALITY_FILES } = require("../helpers/constants.js");

// SERVICES
const GardenSenseClient = require("./gardensenseClient.js");
const { fuse } = require("./fusion.js");

const INFERENCE_DIR = path.join(__dirname, "..", "inference");
const WORKER_SCRIPT = path.join(INFERENCE_DIR, "gardensense_worker.py");
const CONFIG_PATH = path.join(INFERENCE_DIR, "analysis.config.json");

// What is saved when the worker couldn't produce a result for a camera
const FAILED = { label: "Analysis failed", status: null };

let config = null;
let client = null;

// Reads analysis.config.json once, returns false if analysis can't run on this machine
const loadConfig = () => {
  if (config) return true;
  if (!fs.existsSync(WORKER_SCRIPT)) return false;
  try {
    config = JSON.parse(fs.readFileSync(CONFIG_PATH, "utf8"));
    return true;
  } catch (error) {
    console.error(`Analysis skipped, can't read ${CONFIG_PATH}: ${error.message}`);
    return false;
  }
};

// The one worker shared by every analysis (started on the first capture)
const getClient = () => {
  if (client) return client;
  const worker = config.worker || {};
  const args = [];
  if (worker.model) args.push("--model", worker.model);
  if (worker.labels) args.push("--labels", worker.labels);
  if (worker.crop) args.push("--crop", worker.crop);
  if (worker.saveCrops) args.push("--save-crops", worker.saveCrops);
  if (worker.reviewBelow != null) args.push("--review-below", String(worker.reviewBelow));

  client = new GardenSenseClient({
    python: process.env.PYTHON || worker.python || "python3", // PYTHON in ".env" can point at a virtualenv
    script: WORKER_SCRIPT,
    cwd: INFERENCE_DIR, // Model and label paths in the config are relative to inference/
    args,
    timeoutMs: worker.timeoutMs || 300000,
  });
  return client;
};

// RGB RESULT -> DASHBOARD LABEL
// "Pepper,_bell___Bacterial_spot" -> "Pepper, bell: Bacterial spot"
const readableLabel = (label) => {
  const clean = (text) => text.replace(/_/g, " ").replace(/\s+/g, " ").trim();
  const [species, condition = ""] = String(label).split("___");
  if (!condition) return clean(species);
  const conditionText = clean(condition).toLowerCase() === "healthy" ? "Healthy" : clean(condition);
  return `${clean(species)}: ${conditionText}`;
};

const RGB_STATUS = { healthy: "healthy", needs_attention: "alert", uncertain: "warning" };

const rgbOutcome = (result) => {
  if (result?.status === "no_plant_detected") return { label: "No plant detected", status: null };
  const prediction = result?.prediction;
  if (!prediction?.label) return { label: "No result", status: null };
  // "Tomato: Healthy (91%, 4/5 leaves)", the leaf count only shows when more than one leaf was classified
  const details = [];
  if (typeof prediction.confidence === "number") details.push(`${Math.round(prediction.confidence * 100)}%`);
  const leaves = result.leaves;
  if (leaves?.used > 1) details.push(`${leaves.agree}/${leaves.used} leaves`);
  const unsure = result.status === "uncertain" ? "?" : "";
  return {
    label: `${readableLabel(prediction.label)}${unsure}${details.length ? ` (${details.join(", ")})` : ""}`,
    status: RGB_STATUS[result.status] || null,
  };
};

// NDRE RESULT -> DASHBOARD LABEL (the same result is shown on both the NIR and red edge images)
const VIGOR_STATUS = { normal: "healthy", watch: "warning", alert: "alert" };

const vigorOutcome = (result) => {
  const ndre = result?.indices?.ndre?.median;
  if (!result?.valid || typeof ndre !== "number") return { label: "NDRE unreliable", status: null };
  const level = result.assessment?.status;
  const word = level === "calibrating" ? "building baseline" : level;
  return { label: `NDRE ${ndre.toFixed(3)} · ${word}`, status: VIGOR_STATUS[level] || null };
};

// THERMAL RESULT -> DASHBOARD LABEL
const THERMAL_STATUS = { cooling: "healthy", weak_cooling: "warning", no_cooling: "alert" };
const THERMAL_WORDS = { cooling: "cooling", weak_cooling: "weak cooling", no_cooling: "no cooling" };

const thermalOutcome = (result) => {
  if (!result?.valid || typeof result.delta_c !== "number") return { label: "Thermal unreliable", status: null };
  // "Leaves 21.4°C · −1.0°C vs ref · cooling"
  const sign = result.delta_c > 0 ? "+" : result.delta_c < 0 ? "−" : "";
  return {
    label: `Leaves ${result.leaf_c.toFixed(1)}°C · ${sign}${Math.abs(result.delta_c).toFixed(1)}°C vs ref · ${
      THERMAL_WORDS[result.status] || result.status
    }`,
    status: THERMAL_STATUS[result.status] || null,
  };
};

// The plant's earlier valid NDRE readings (oldest first), the baseline the new reading is compared against.
//    vigor.py builds the baseline from the first 7 of these, so demo rows are never included, and the zone's
//    "baselineStart" in analysis.config.json (an ISO date) restarts the baseline from that time, e.g. after
//    test uploads, a new plant, or a camera change.
const NDRE_HISTORY_LIMIT = 500;

const ndreHistory = async (plantId, before, baselineStart = null) => {
  if (!plantId) return [];
  const result = await dbQuery(
    `SELECT ndre_median FROM analysis_results
     WHERE plant_id = $1 AND ndre_valid AND analyzed_at < $2
       AND vigor->>'demo' IS NULL
       AND ($3::timestamptz IS NULL OR analyzed_at >= $3::timestamptz)
     ORDER BY analyzed_at DESC
     LIMIT $4;`,
    [plantId, before, baselineStart, NDRE_HISTORY_LIMIT],
  );
  return result.rows.map((row) => Number(row.ndre_median)).reverse();
};

// The thermal result the verdict may use. Fail-safe: a missing or failed thermal analysis, or one with a warning
//    (e.g. something warm on the reference tape), is left out, and the verdict falls back to cameras + soil
const usableThermal = (heat) => {
  if (!heat?.valid || typeof heat.delta_c !== "number" || heat.warnings?.length) return null;
  return { status: heat.status, deltaC: heat.delta_c, leafC: heat.leaf_c, referenceC: heat.reference_c };
};

// Saves the full results and the fused verdict for one capture (a re-sent capture replaces its old row).
//    The usable thermal result rides along inside "fused", so the dashboard verdict can read it.
const saveAnalysis = ({ captureRowId, plantId, capturedAt, rgb, vigor, heat }) => {
  const fused = fuse(rgb, vigor);
  const thermal = usableThermal(heat);
  if (thermal) fused.thermal = thermal;
  const ndre = vigor?.indices?.ndre?.median;
  return dbQuery(
    `INSERT INTO analysis_results
       (capture_row_id, plant_id, analyzed_at, rgb_status, rgb_label, rgb_confidence,
        vigor_status, ndre_median, ndre_valid, fused_status, needs_review, rgb, vigor, fused)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)
     ON CONFLICT (capture_row_id) DO UPDATE SET
       plant_id = EXCLUDED.plant_id, analyzed_at = EXCLUDED.analyzed_at,
       rgb_status = EXCLUDED.rgb_status, rgb_label = EXCLUDED.rgb_label, rgb_confidence = EXCLUDED.rgb_confidence,
       vigor_status = EXCLUDED.vigor_status, ndre_median = EXCLUDED.ndre_median, ndre_valid = EXCLUDED.ndre_valid,
       fused_status = EXCLUDED.fused_status, needs_review = EXCLUDED.needs_review,
       rgb = EXCLUDED.rgb, vigor = EXCLUDED.vigor, fused = EXCLUDED.fused, created_at = now();`,
    [
      captureRowId,
      plantId,
      capturedAt,
      rgb?.status ?? null,
      rgb?.prediction?.label ?? null,
      rgb?.prediction?.confidence ?? null,
      vigor?.valid ? vigor.assessment?.status ?? null : null,
      typeof ndre === "number" ? ndre : null,
      Boolean(vigor?.valid && typeof ndre === "number"),
      fused.status,
      fused.needsReview,
      rgb ? JSON.stringify(rgb) : null,
      vigor ? JSON.stringify(vigor) : null,
      JSON.stringify(fused),
    ],
  );
};

const saveOutcome = (captureRowId, modalities, { label, status }) => {
  return dbQuery(
    `UPDATE capture_images
     SET analysis_label = $1, analysis_status = $2
     WHERE capture_row_id = $3 AND modality = ANY($4::text[]);`,
    [label, status, captureRowId, modalities],
  );
};

// Makes "plant_NIR_view.png" / "plant_rededge_view.png" next to the raw frames and points the dashboard at them,
//    a failure only means the dashboard keeps showing the dark raw frame
const showBrightened = async (worker, captureRowId, images) => {
  for (const modality of ["nir", "redEdge"]) {
    if (!images[modality]) continue;
    try {
      const { output } = await worker.preview({ image: images[modality] });
      await dbQuery(
        `UPDATE capture_images SET file_path = $1 WHERE capture_row_id = $2 AND modality = $3;`,
        [path.relative(CAPTURES_DIR, output).split(path.sep).join("/"), captureRowId, modality],
      );
    } catch (error) {
      console.warn(`Couldn't brighten the ${modality} image for the dashboard: ${error.message}`);
    }
  }
};

// ANALYZES ONE CAPTURE
const runAnalysis = async (captureRowId) => {
  if (!loadConfig()) return;
  const startedAt = Date.now();

  const imagesResult = await dbQuery(
    `SELECT c.capture_id, c.plant_id, c.captured_at, p.zone_id, ci.modality, ci.file_path
     FROM captures c
     JOIN capture_images ci ON ci.capture_row_id = c.id
     LEFT JOIN plants p ON p.id = c.plant_id
     WHERE c.id = $1;`,
    [captureRowId],
  );
  if (imagesResult.rows.length === 0) return;

  const { capture_id: captureId, plant_id: plantId, captured_at: capturedAt, zone_id: zoneId } =
    imagesResult.rows[0];
  const images = {};
  for (const row of imagesResult.rows) images[row.modality] = path.join(CAPTURES_DIR, row.file_path);

  const zone = (zoneId && config.zones?.[zoneId]) || {};
  const worker = getClient();

  const wantsRgb = Boolean(images.rgb);
  const wantsNdre = Boolean(images.nir && images.redEdge);
  if (wantsNdre && !zone.vigor) {
    console.warn(`NDRE skipped for capture ${captureId}: no vigor settings for zone ${zoneId} in analysis.config.json`);
  }
  const runsNdre = wantsNdre && Boolean(zone.vigor);
  // The image rows can point at a copy made for the dashboard (the colorized thermal, the brightened NIR and red
  //    edge), the analysis always reads the raw frames, which are saved next to them in the capture folder
  for (const modality of ["nir", "redEdge", "thermal"]) {
    if (!images[modality]) continue;
    const raw = path.join(CAPTURES_DIR, captureId, MODALITY_FILES[modality]);
    if (fs.existsSync(raw)) images[modality] = raw;
  }
  const runsThermal = Boolean(images.thermal && zone.thermal);

  // RGB, NDRE and thermal run side by side, a failed one returns null and doesn't stop the others
  const [rgb, vigor, heat] = await Promise.all([
    wantsRgb
      ? worker.classify({ image: images.rgb, species: zone.species || null, zone: zoneId }).catch((error) => {
          console.error(`RGB analysis failed for capture ${captureId}: ${error.message}`);
          return null;
        })
      : null,
    runsNdre
      ? ndreHistory(plantId, capturedAt, zone.baselineStart || null)
          .then((history) =>
            worker.vigor({ ...zone.vigor, zone: zoneId, nir: images.nir, redEdge: images.redEdge, history }),
          )
          .catch((error) => {
            console.error(`NDRE analysis failed for capture ${captureId}: ${error.message}`);
            return null;
          })
      : null,
    runsThermal
      ? worker.thermal({ ...zone.thermal, image: images.thermal, zone: zoneId }).catch((error) => {
          console.error(`Thermal analysis failed for capture ${captureId}: ${error.message}`);
          return null;
        })
      : null,
  ]);

  if (heat?.warnings?.length) {
    console.warn(`Thermal warning for capture ${captureId}: ${heat.warnings.join("; ")}`);
  }

  if (vigor && !vigor.valid) {
    console.warn(`NDRE unreliable for capture ${captureId}: ${(vigor.quality?.problems || []).join("; ")}`);
  }

  // Brightened copies of NIR and red edge for the dashboard (the raw 12-bit frames look almost black on screen)
  await showBrightened(worker, captureRowId, images);

  // The short result per camera (the dashboard captions)
  if (wantsRgb) await saveOutcome(captureRowId, ["rgb"], rgb ? rgbOutcome(rgb) : FAILED);
  if (runsNdre) await saveOutcome(captureRowId, ["nir", "redEdge"], vigor ? vigorOutcome(vigor) : FAILED);
  if (runsThermal) await saveOutcome(captureRowId, ["thermal"], heat ? thermalOutcome(heat) : FAILED);

  // The full results and the fused verdict (only for captures that belong to a plant)
  if (plantId && (rgb || vigor)) {
    await saveAnalysis({ captureRowId, plantId, capturedAt, rgb, vigor, heat });
  }

  // One summary line once everything is saved and the dashboard can show it
  const seconds = ((Date.now() - startedAt) / 1000).toFixed(1);
  const parts = [];
  if (wantsRgb) parts.push(`RGB: ${(rgb ? rgbOutcome(rgb) : FAILED).label}`);
  if (runsNdre) parts.push(`NDRE: ${(vigor ? vigorOutcome(vigor) : FAILED).label}`);
  if (runsThermal) parts.push(`thermal: ${(heat ? thermalOutcome(heat) : FAILED).label}`);
  if (rgb || vigor) parts.push(`overall: ${fuse(rgb, vigor).status}`);
  // Green, or yellow when one of the cameras couldn't be analyzed
  const color = (wantsRgb && !rgb) || (runsNdre && !vigor) || (runsThermal && !heat) ? "33" : "32";
  console.log(
    `\x1b[1;${color}m[capture ${captureId}] 3/3\x1b[0;${color}m analysis done in ${seconds}s | ` +
      `${parts.join(" | ") || "nothing to analyze"}\x1b[0m`,
  );
};

// MAIN SERVICE: captures are analyzed one after another, a failed one never blocks the next
let queue = Promise.resolve();

const analyzeCapture = (captureRowId) => {
  const run = queue.then(() => runAnalysis(captureRowId));
  queue = run.catch(() => {});
  return run;
};

// Stops the worker (used when the server shuts down)
const stopWorker = () => {
  if (client) client.stop();
};

module.exports = analyzeCapture;
module.exports.stopWorker = stopWorker;
