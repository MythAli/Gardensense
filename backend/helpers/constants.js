/* A file for storing global variables or types */

// GENERAL IMPORTS
const path = require("path");
require("dotenv").config(); // For allowing access to environment variables

// WHERE CAPTURE IMAGES ARE SAVED ON DISK (THE DATABASE ONLY STORES PATHS RELATIVE TO THIS FOLDER)
const CAPTURES_DIR = path.resolve(
  process.env.CAPTURES_DIR || path.join(__dirname, "..", "storage", "captures"),
);

// MAPS EACH CAMERA TYPE TO THE FILENAME THE PI UPLOADS IT UNDER
// NOTE: The red edge image comes from the NIR camera with a different filter, but it has its own
//    filename, and files are matched by filename (not by the "camera" field in metadata.json).
const MODALITY_FILES = Object.freeze({
  rgb: "plant_RGB.png",
  nir: "plant_NIR.png",
  redEdge: "plant_rededge.png",
  thermal: "plant_thermal.png",
});

// THE ONLY STATUS VALUES THE DASHBOARD UNDERSTANDS
const STATUSES = Object.freeze(["healthy", "warning", "alert"]);

// THE DASHBOARD TIMELINE: THE LAST 6 CAPTURES (WHENEVER THEY HAPPENED). EACH CAPTURE IS MATCHED WITH THE SENSOR
//    READING CLOSEST TO ITS TIME, IF ONE IS WITHIN 30 MINUTES OF IT
const HISTORY = Object.freeze({ columns: 6, sensorMatchMinutes: 30 });

// THE RULES FOR THE OVERALL VERDICT (plant health from RGB + NDRE, combined with soil moisture)
// NOTE: These are starting values to tune once there is real data to compare against
const VERDICT_RULES = Object.freeze({
  moisture: { alertBelow: 35, warningBelow: 50, warningAbove: 90 }, // Soil moisture %
  penalty: { healthy: 0, warning: 20, alert: 45 }, // Points off the 100 score, for moisture and plant health each
  // The fused RGB + NDRE status (services/fusion.js) -> dashboard status and label
  plant: {
    healthy: { status: "healthy", label: "Healthy" },
    early_stress: { status: "warning", label: "Early Stress" },
    problem_unconfirmed: { status: "warning", label: "Possible Problem" },
    uncertain: { status: "warning", label: "Uncertain" },
    problem_confirmed: { status: "alert", label: "Problem Confirmed" },
    no_plant: { status: null, label: "No Plant Detected" },
    unknown: { status: null, label: "Not Enough Data" },
  },
  // Thermal only confirms: leaves that stopped cooling (warmer than the taped reference) add a warning, the
  //    "cooling" and "weak cooling" results never change the verdict. A capture without a usable thermal result
  //    is judged on the cameras and soil alone.
  thermal: {
    no_cooling: { status: "warning", label: "Leaves Not Cooling" },
  },
});

module.exports = { CAPTURES_DIR, MODALITY_FILES, STATUSES, HISTORY, VERDICT_RULES };
