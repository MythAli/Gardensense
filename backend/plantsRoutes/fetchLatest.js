/* The fetchLatestHandler is the handler method responsible for accepting a GET request from the dashboard,
    and returns the latest sensor readings, camera results, NDRE result, and overall verdict for every plant,
    this data is used for the dashboard's status strip */

// DATABASE ACCESS HELPERS
const { dbQuery } = require("../db/main.js");

// HELPERS
const errorHandler = require("../helpers/errorHandler.js"); // For handling return errors
const buildImageUrl = require("../helpers/buildImageUrl.js");

// SERVICES
const computeVerdict = require("../services/computeVerdict.js");
const { formatNdre } = computeVerdict;

const round1 = (value) =>
  value === null || value === undefined ? null : Math.round(value * 10) / 10;

// MAIN HANDLER
const fetchLatestHandler = async (req, res) => {
  try {
    // All the plants
    const plantsResult = await dbQuery(
      "SELECT id, zone_name, nickname FROM plants ORDER BY id ASC;",
    );

    // The most recent reading for each plant
    const readingsResult = await dbQuery(`
      SELECT DISTINCT ON (plant_id) plant_id, soil_moisture_pct, soil_temp_c
      FROM sensor_readings
      ORDER BY plant_id, recorded_at DESC;
    `);

    // The most recent image of each camera type for each plant
    const imagesResult = await dbQuery(`
      SELECT DISTINCT ON (c.plant_id, ci.modality)
        c.plant_id, ci.modality, ci.file_path, ci.analysis_label, ci.analysis_status
      FROM capture_images ci
      JOIN captures c ON c.id = ci.capture_row_id
      WHERE c.plant_id IS NOT NULL
      ORDER BY c.plant_id, ci.modality, c.captured_at DESC;
    `);

    // The latest analyzed capture of each plant (its fused RGB + NDRE result)
    const analysisResult = await dbQuery(`
      SELECT DISTINCT ON (plant_id) plant_id, vigor_status, ndre_median, ndre_valid, vigor, fused
      FROM analysis_results
      WHERE plant_id IS NOT NULL
      ORDER BY plant_id, analyzed_at DESC;
    `);

    // Hourly average moisture over the past 24 hours, for the card's trend chart
    const trendResult = await dbQuery(`
      SELECT plant_id, date_trunc('hour', recorded_at) AS bucket,
             AVG(soil_moisture_pct)::float8 AS moisture
      FROM sensor_readings
      WHERE recorded_at > now() - interval '24 hours' AND recorded_at <= now()
      GROUP BY plant_id, bucket
      ORDER BY plant_id, bucket ASC;
    `);

    // Group the rows by plant
    const readings = new Map(readingsResult.rows.map((row) => [row.plant_id, row]));
    const analyses = new Map(analysisResult.rows.map((row) => [row.plant_id, row]));

    const imagesByPlant = new Map();
    for (const row of imagesResult.rows) {
      if (!imagesByPlant.has(row.plant_id)) imagesByPlant.set(row.plant_id, {});
      imagesByPlant.get(row.plant_id)[row.modality] = row;
    }

    const trends = new Map();
    for (const row of trendResult.rows) {
      if (!trends.has(row.plant_id)) trends.set(row.plant_id, []);
      trends.get(row.plant_id).push(round1(row.moisture));
    }

    // Formating return data
    const plants = plantsResult.rows.map((plant) => {
      const reading = readings.get(plant.id);
      const images = imagesByPlant.get(plant.id) || {};

      // Only camera types that have already been analyzed are included. A result can have a label but no
      //    status (e.g. "NDRE 0.294 · building baseline" or "No plant detected"), it's shown without a color
      const cameraAnalysis = {};
      for (const [modality, row] of Object.entries(images)) {
        if (row.analysis_label) {
          cameraAnalysis[modality] = {
            label: row.analysis_label,
            status: row.analysis_status,
          };
        }
      }

      const analysis = analyses.get(plant.id);
      const soilMoisturePct = round1(reading?.soil_moisture_pct);
      const verdict = computeVerdict({ soilMoisturePct, fused: analysis?.fused || null });

      return {
        id: plant.id,
        zoneName: plant.zone_name,
        nickname: plant.nickname,
        photoUrl: images.rgb ? buildImageUrl(req, images.rgb.file_path) : null,
        soilMoisturePct,
        soilTempC: round1(reading?.soil_temp_c),
        cameraAnalysis,
        ndre: formatNdre(analysis),
        verdict,
        status: verdict.status,
        moistureHistory: trends.get(plant.id) || [],
      };
    });

    // If queries succeed
    // Return 200 (OK) status code
    res.status(200).json({ message: "Latest Plant Data Retrieved!", plants });
  } catch (error) {
    errorHandler(res, error);
  }
};

module.exports = fetchLatestHandler;
