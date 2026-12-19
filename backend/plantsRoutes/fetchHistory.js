/* The fetchHistoryHandler is the handler method responsible for accepting a GET request from the dashboard,
    and returns a single plant's last 6 captures (whenever they happened), oldest first: each capture's images
    with their results, its NDRE, and the soil moisture and soil temp reading closest to its time. Each column is
    labeled with how long ago it was captured ("-1m", "-37m", "-2h 5m"). Also returns the overall verdict.
    This data is used for the dashboard's home page. */

// DATABASE ACCESS HELPERS
const { dbQuery } = require("../db/main.js");

// HELPERS
const errorHandler = require("../helpers/errorHandler.js"); // For handling return errors
const buildImageUrl = require("../helpers/buildImageUrl.js");
const { MODALITY_FILES, HISTORY } = require("../helpers/constants.js");

// SERVICES
const computeVerdict = require("../services/computeVerdict.js");

const { columns, sensorMatchMinutes } = HISTORY;
const modalities = Object.keys(MODALITY_FILES);

const round1 = (value) =>
  value === null || value === undefined ? null : Math.round(value * 10) / 10;
const round3 = (value) =>
  value === null || value === undefined ? null : Math.round(value * 1000) / 1000;

// How long ago a capture was taken, seconds rounded up: "Now", "-1m", "-37m", "-2h 5m", "-1d 3h"
const agoLabel = (capturedAt, now) => {
  const minutes = Math.max(0, Math.ceil((now - new Date(capturedAt).getTime()) / 60000));
  if (minutes === 0) return "Now";
  if (minutes < 60) return `-${minutes}m`;
  const hours = Math.floor(minutes / 60);
  const restMinutes = minutes % 60;
  if (hours < 24) return restMinutes ? `-${hours}h ${restMinutes}m` : `-${hours}h`;
  const days = Math.floor(hours / 24);
  const restHours = hours % 24;
  return restHours ? `-${days}d ${restHours}h` : `-${days}d`;
};

const emptyFrame = () => ({ url: null, status: "none", label: "NA" });

// MAIN HANDLER
const fetchHistoryHandler = async (req, res) => {
  try {
    const plantId = Number(req.params.plantId); // Extracting plantId injected into URL parameter

    // Query database for the plant
    const plantResult = Number.isInteger(plantId)
      ? await dbQuery("SELECT id, zone_name, nickname FROM plants WHERE id = $1;", [plantId])
      : { rows: [] };

    if (plantResult.rows.length === 0) {
      const notFoundError = new Error("Plant not found");
      notFoundError.statusCode = 404; // Return 404 (Not found) status code
      throw notFoundError;
    }
    const plant = plantResult.rows[0];

    // The plant's last captures, each with its NDRE and the sensor reading closest to its time
    const capturesResult = await dbQuery(
      `SELECT c.id, c.captured_at, ar.ndre_median, ar.ndre_valid, sr.soil_moisture_pct, sr.soil_temp_c
       FROM captures c
       LEFT JOIN analysis_results ar ON ar.capture_row_id = c.id
       LEFT JOIN LATERAL (
         SELECT s.soil_moisture_pct, s.soil_temp_c
         FROM sensor_readings s
         WHERE s.plant_id = c.plant_id
           AND s.recorded_at BETWEEN c.captured_at - make_interval(mins => $3::int)
                                 AND c.captured_at + make_interval(mins => $3::int)
         ORDER BY abs(EXTRACT(EPOCH FROM (s.recorded_at - c.captured_at))) ASC
         LIMIT 1
       ) sr ON TRUE
       WHERE c.plant_id = $1
       ORDER BY c.captured_at DESC
       LIMIT $2;`,
      [plantId, columns, sensorMatchMinutes],
    );
    const captures = capturesResult.rows.reverse(); // Oldest first

    // Every image of those captures
    const imagesResult = captures.length
      ? await dbQuery(
          `SELECT capture_row_id, modality, file_path, analysis_label, analysis_status
           FROM capture_images WHERE capture_row_id = ANY($1::int[]);`,
          [captures.map((c) => c.id)],
        )
      : { rows: [] };

    // The latest fused RGB + NDRE result and the latest moisture reading, for the verdict
    const analysisResult = await dbQuery(
      `SELECT fused FROM analysis_results
       WHERE plant_id = $1 ORDER BY analyzed_at DESC LIMIT 1;`,
      [plantId],
    );
    const latestResult = await dbQuery(
      `SELECT soil_moisture_pct FROM sensor_readings
       WHERE plant_id = $1 ORDER BY recorded_at DESC LIMIT 1;`,
      [plantId],
    );

    // With fewer captures than columns, the oldest columns stay empty so the layout doesn't change
    const padding = columns - captures.length;
    const now = Date.now();

    const timestamps = [...Array(padding).fill("—"), ...captures.map((c) => agoLabel(c.captured_at, now))];

    const images = {};
    for (const modality of modalities) images[modality] = Array.from({ length: columns }, emptyFrame);
    const columnOf = new Map(captures.map((c, i) => [c.id, padding + i]));
    for (const row of imagesResult.rows) {
      if (!images[row.modality]) continue;
      images[row.modality][columnOf.get(row.capture_row_id)] = {
        url: buildImageUrl(req, row.file_path),
        status: row.analysis_status || "none",
        label: row.analysis_label || "Not analyzed",
      };
    }

    // Chart values per column, null where there's no value (shown as a gap, not made up)
    const sensorColumn = (pick) => [...Array(padding).fill(null), ...captures.map(pick)];

    const verdict = computeVerdict({
      soilMoisturePct: round1(latestResult.rows[0]?.soil_moisture_pct),
      fused: analysisResult.rows[0]?.fused || null,
    });

    // If queries succeed
    // Return 200 (OK) status code
    res.status(200).json({
      message: "Plant History Retrieved!",
      history: {
        zoneName: plant.zone_name,
        nickname: plant.nickname,
        timestamps,
        capturedAt: [...Array(padding).fill(null), ...captures.map((c) => c.captured_at)],
        verdict,
        images,
        sensors: {
          soilMoisturePct: sensorColumn((c) => round1(c.soil_moisture_pct)),
          soilTempC: sensorColumn((c) => round1(c.soil_temp_c)),
          ndre: sensorColumn((c) => (c.ndre_valid ? round3(c.ndre_median) : null)),
        },
      },
    });
  } catch (error) {
    errorHandler(res, error);
  }
};

module.exports = fetchHistoryHandler;
