/* The postCaptureHandler is the handler method responsible for accepting a multipart POST request from
    the Pi with one capture's images and metadata. It verifies every file against the checksums in the
    manifest, saves the files to disk, records the capture and its images in the database, and then
    starts the image analysis in the background. A resend of a capture we already have is harmless. */

// GENERAL IMPORTS
const crypto = require("crypto"); // For checking the file checksums
const fs = require("fs/promises");
const path = require("path");

// DATABASE ACCESS HELPERS
const { executeTransaction } = require("../db/main.js");

// HELPERS
const errorHandler = require("../helpers/errorHandler.js"); // For handling return errors
const { toDate } = require("../helpers/resolveTimestamp.js");
const getPlantId = require("../helpers/getPlantId.js");
const { CAPTURES_DIR, MODALITY_FILES } = require("../helpers/constants.js");

// SERVICES
const analyzeCapture = require("../services/analyzeCapture.js");

// The dashboard shows the Pi's colorized thermal preview when the capture has one (the raw Y16 frame looks
//    flat grey on screen), the analysis still reads the raw plant_thermal.png from the same folder
const THERMAL_DISPLAY_FILE = "plant_thermalColored.png";

const sha256 = (buffer) => crypto.createHash("sha256").update(buffer).digest("hex");

const badRequest = (message) => {
  const error = new Error(message);
  error.statusCode = 400; // Return 400 (Bad Request) status code
  return error;
};

// Every manifest entry must match an uploaded file's checksum, and no file may be missing from the manifest
const manifestMatches = (digests, manifest) => {
  const names = Object.keys(digests);
  return (
    names.length === Object.keys(manifest).length &&
    names.every((name) => String(manifest[name]).toLowerCase() === digests[name])
  );
};

// Reads metadata.json if the capture has one. The Pi's format looks like:
//   { "capture_id": "...", "images": { "plant_RGB.png": { "camera", "ok", "error", "captured_at" }, ... } }
const parseMetadata = (files) => {
  const file = files.find((f) => f.name === "metadata.json");
  if (!file) return {};
  try {
    const parsed = JSON.parse(file.buffer.toString("utf8"));
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
};

const ZONE_PATTERN = /^[A-Za-z0-9_-]{1,32}$/;

// Which zone a capture belongs to. The Pi's metadata.json doesn't say (yet), so it is read from, in order:
//    a "zone_id" form field, "zone_id" inside metadata.json, or the DEFAULT_ZONE_ID set in ".env"
//    (meant for testing with a single plant, a capture with no zone is saved but not shown on the dashboard)
const resolveZoneId = (body, metadata) => {
  const candidates = [body?.zone_id, metadata.zone_id, process.env.DEFAULT_ZONE_ID];
  return candidates.find((id) => typeof id === "string" && ZONE_PATTERN.test(id)) || null;
};

// Turns a capture id like "20261102T180000Z" into a Date, or null if it isn't in that format
const parseCaptureIdTime = (captureId) => {
  const m = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/.exec(captureId);
  return m ? new Date(`${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}Z`) : null;
};

// When the capture happened: the earliest per-image "captured_at" in metadata.json, else the time
//    in the capture id, else a top-level "captured_at", else now
const resolveCapturedAt = (captureId, metadata) => {
  const imageTimes = Object.values(metadata.images || {})
    .map((info) => toDate(info?.captured_at))
    .filter(Boolean)
    .sort((a, b) => a - b);
  return (
    imageTimes[0] ||
    parseCaptureIdTime(captureId) ||
    toDate(metadata.captured_at) ||
    new Date()
  );
};

// MAIN HANDLER
const postCaptureHandler = async (req, res) => {
  try {
    const captureId = req.body?.capture_id;
    console.log(
      `\x1b[1;36m[capture ${captureId}] 1/3\x1b[0;36m upload received from the Pi (${(req.files || []).length} files)\x1b[0m`,
    ); // Cyan

    // The capture id becomes a folder name, so only plain characters are allowed
    if (typeof captureId !== "string" || !/^[A-Za-z0-9._-]{1,128}$/.test(captureId)) {
      throw badRequest("Missing or invalid capture_id");
    }

    let manifest;
    try {
      manifest = JSON.parse(req.body.manifest);
    } catch {
      throw badRequest("manifest must be valid JSON");
    }
    if (!manifest || typeof manifest !== "object" || Array.isArray(manifest)) {
      throw badRequest("manifest must be an object of filename to sha256");
    }

    const files = (req.files || []).map((f) => ({
      name: path.basename(f.originalname),
      buffer: f.buffer,
    }));
    if (files.length === 0) throw badRequest("No files were uploaded");

    // Verify every file BEFORE saving anything
    const digests = {};
    for (const file of files) digests[file.name] = sha256(file.buffer);

    if (!manifestMatches(digests, manifest)) {
      const mismatch = new Error("checksum mismatch");
      mismatch.statusCode = 422; // Return 422 (Unprocessable Entity) status code
      mismatch.details = { sha256: digests };
      throw mismatch;
    }

    // Save the files to disk
    const folder = path.join(CAPTURES_DIR, captureId);
    await fs.mkdir(folder, { recursive: true });
    await Promise.all(
      files.map((file) => fs.writeFile(path.join(folder, file.name), file.buffer)),
    );

    // Work out which plant and what time this capture belongs to
    const metadata = parseMetadata(files);
    const zoneId = resolveZoneId(req.body, metadata);
    if (!zoneId) console.warn(`Capture ${captureId} has no zone_id, it won't be shown on the dashboard`);
    const capturedAt = resolveCapturedAt(captureId, metadata);

    // Record the capture and its images, "ON CONFLICT" keeps a resend from creating duplicates
    const captureRowId = await executeTransaction(async (client) => {
      const plantId = zoneId ? await getPlantId(client, zoneId) : null;

      const captureResult = await client.query(
        `INSERT INTO captures (capture_id, plant_id, captured_at, metadata)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (capture_id) DO UPDATE
           SET plant_id = EXCLUDED.plant_id,
               captured_at = EXCLUDED.captured_at,
               metadata = EXCLUDED.metadata
         RETURNING id;`,
        [captureId, plantId, capturedAt, JSON.stringify(metadata)],
      );
      const rowId = captureResult.rows[0].id;

      for (const [modality, fileName] of Object.entries(MODALITY_FILES)) {
        if (!digests[fileName]) continue; // This capture didn't include that camera

        // The Pi marks a camera that failed (e.g. "no frame from thermal camera") with ok: false
        const info = metadata.images?.[fileName];
        if (info && info.ok === false) {
          console.warn(`Capture ${captureId}: ${modality} camera failed: ${info.error || "unknown error"}`);
          continue;
        }
        const shownFile = modality === "thermal" && digests[THERMAL_DISPLAY_FILE] ? THERMAL_DISPLAY_FILE : fileName;
        await client.query(
          `INSERT INTO capture_images (capture_row_id, modality, file_path, sha256)
           VALUES ($1, $2, $3, $4)
           ON CONFLICT (capture_row_id, modality) DO UPDATE
             SET file_path = EXCLUDED.file_path, sha256 = EXCLUDED.sha256;`,
          [rowId, modality, `${captureId}/${shownFile}`, digests[shownFile]],
        );
      }
      return rowId;
    });

    // If queries succeed
    // Return 200 (OK) status code
    res.status(200).json({ ok: true, capture_id: captureId, sha256: digests });

    // Analysis runs after the Pi has its answer, a failure here only gets logged
    analyzeCapture(captureRowId).catch((error) => {
      console.error(`Analysis failed for capture ${captureId}: ${error.message}`);
    });
  } catch (error) {
    errorHandler(res, error);
  }
};

module.exports = postCaptureHandler;
