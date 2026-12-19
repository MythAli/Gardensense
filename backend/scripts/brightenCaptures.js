/* Makes brightened copies of the NIR and red-edge images of captures that are already on the dashboard, and
    points the dashboard at them (new captures get theirs automatically in services/analyzeCapture.js).
    Run from the backend folder:  node scripts/brightenCaptures.js */

// GENERAL IMPORTS
require("dotenv").config(); // For allowing access to environment variables
const fs = require("fs");
const path = require("path");

// DATABASE ACCESS HELPERS
const { dbQuery } = require("../db/main.js");

// HELPERS
const { CAPTURES_DIR, MODALITY_FILES } = require("../helpers/constants.js");

// SERVICES
const GardenSenseClient = require("../services/gardensenseClient.js");

const INFERENCE_DIR = path.join(__dirname, "..", "inference");

const main = async () => {
  const worker = new GardenSenseClient({
    python: process.env.PYTHON || "python3",
    script: path.join(INFERENCE_DIR, "gardensense_worker.py"),
    cwd: INFERENCE_DIR,
    args: [],
    timeoutMs: 60000,
  });

  const rows = await dbQuery(
    `SELECT ci.capture_row_id, ci.modality, c.capture_id
     FROM capture_images ci JOIN captures c ON c.id = ci.capture_row_id
     WHERE ci.modality IN ('nir', 'redEdge');`,
  );

  let done = 0;
  for (const row of rows.rows) {
    const raw = path.join(CAPTURES_DIR, row.capture_id, MODALITY_FILES[row.modality]);
    if (!fs.existsSync(raw)) continue;
    try {
      const { output } = await worker.preview({ image: raw });
      await dbQuery(`UPDATE capture_images SET file_path = $1 WHERE capture_row_id = $2 AND modality = $3;`, [
        path.relative(CAPTURES_DIR, output).split(path.sep).join("/"),
        row.capture_row_id,
        row.modality,
      ]);
      done += 1;
    } catch (error) {
      console.warn(`Skipped ${row.capture_id} ${row.modality}: ${error.message}`);
    }
  }

  worker.stop();
  console.log(`Brightened ${done} images`);
  process.exit(0);
};

main().catch((error) => {
  console.error(error.message);
  process.exit(1);
});
