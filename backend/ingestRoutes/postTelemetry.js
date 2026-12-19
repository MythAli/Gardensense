/* The postTelemetryHandler is the handler method responsible for accepting a POST request from the Pi
    with a batch of stake readings, storing each reading once, and replying with the keys it accepted.
    The Pi only marks a reading as delivered if its key is in the "accepted" list, so a reading that was
    already stored (a resend) is still accepted, but a reading that could not be stored is not. */

// DATABASE ACCESS HELPERS
const { executeTransaction } = require("../db/main.js");

// HELPERS
const errorHandler = require("../helpers/errorHandler.js"); // For handling return errors
const resolveTimestamp = require("../helpers/resolveTimestamp.js");
const getPlantId = require("../helpers/getPlantId.js");

const isNumber = (value) => typeof value === "number" && Number.isFinite(value);
const intOrNull = (value) => (Number.isInteger(value) ? value : null);

// Returns the reason an item can't be stored, or null if it is fine
const validateItem = (item) => {
  if (!item || typeof item.key !== "string" || item.key === "") {
    return "Missing item key";
  }
  const data = item.data;
  if (!data || typeof data !== "object") return "Missing item data";
  if (typeof data.zone_id !== "string" || !/^[A-Za-z0-9_-]{1,32}$/.test(data.zone_id)) {
    return "Missing or invalid zone_id";
  }
  if (!isNumber(data.soil_moisture_pct)) return "soil_moisture_pct must be a number";
  // The temperature probe can fail, so null is allowed
  if (data.soil_temp_c != null && !isNumber(data.soil_temp_c)) {
    return "soil_temp_c must be a number or null";
  }
  return null;
};

// MAIN HANDLER
const postTelemetryHandler = async (req, res) => {
  try {
    const items = req.body?.items;
    if (!Array.isArray(items)) {
      const badBody = new Error("Request body must contain an 'items' array");
      badBody.statusCode = 400; // Return 400 (Bad Request) status code
      throw badBody;
    }

    // Split the batch into items that can be stored and items that can't
    const valid = [];
    const rejected = [];
    for (const item of items) {
      const problem = validateItem(item);
      if (problem) rejected.push({ key: item?.key ?? null, reason: problem });
      else valid.push(item);
    }

    // Store every valid item in ONE transaction, if anything fails nothing is accepted and the Pi resends
    await executeTransaction(async (client) => {
      for (const { key, data } of valid) {
        const plantId = await getPlantId(client, data.zone_id);

        // "ON CONFLICT DO NOTHING": a resend of a reading we already have is ignored, not duplicated
        await client.query(
          `INSERT INTO sensor_readings
             (plant_id, reading_key, stake_id, boot, seq, recorded_at,
              soil_moisture_raw, soil_moisture_pct, soil_temp_c, rssi, fw)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
           ON CONFLICT (reading_key) DO NOTHING;`,
          [
            plantId,
            key,
            data.stake_id ?? null,
            intOrNull(data.boot),
            intOrNull(data.seq),
            resolveTimestamp(data.ts, data.pi_rx_ts),
            intOrNull(data.soil_moisture_raw),
            data.soil_moisture_pct,
            data.soil_temp_c ?? null,
            intOrNull(data.rssi),
            data.fw ?? null,
          ],
        );

        console.log(plantId,
            key,
            data.stake_id ?? null,
            intOrNull(data.boot),
            intOrNull(data.seq),
            resolveTimestamp(data.ts, data.pi_rx_ts),
            intOrNull(data.soil_moisture_raw),
            data.soil_moisture_pct,
            data.soil_temp_c ?? null,
            intOrNull(data.rssi),
            data.fw ?? null);
      }
    });

    

    // If queries succeed
    // Return 200 (OK) status code
    res.status(200).json({ ok: true, accepted: valid.map((i) => i.key), rejected });
  } catch (error) {
    errorHandler(res, error);
  }
};

module.exports = postTelemetryHandler;
