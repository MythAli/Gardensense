/* Pretends to be the Raspberry Pi sending stake readings (soil moisture + soil temp) to the backend, in the
    exact format the Pi uses, so the telemetry route and the live dashboard can be tested without hardware.

    Usage (from the backend folder, with the backend running):
      node scripts/sendFakeTelemetry.js [--zone z1] [--interval 5] [--count 0] [--url http://localhost:8080]
                                        [--moisture 65] [--with-ts] [--boot N] [--seq-start N]

    --zone z1        The zone the fake stake belongs to (the stake id becomes "z1-s1").
    --interval 5     Seconds between readings.
    --count 0        How many readings to send, 0 keeps going until you press Ctrl+C.
    --url            The backend address (defaults to http://localhost:$PORT).
    --moisture 65    The starting soil moisture %. It slowly dries out, and jumps back up when it gets too
                     dry (as if the plant was watered).
    --with-ts        Also fill in the ESP32's own "ts" (normally null until its clock syncs, then the
                     backend uses the Pi's "pi_rx_ts" instead).
    --boot N         The ESP32 boot number used in the reading keys. By default every run gets a new one,
                     so a restarted script never reuses old keys. Running twice with the same --boot and
                     --seq-start resends the same keys, which is a good way to check that duplicates are
                     stored only once.
    --seq-start N    The first reading number (defaults to 0).

    The readings are tagged with the firmware version "fake", db/clear_demo.sql removes them again.

    Like the real Pi, a reading is only treated as delivered once its key comes back in the "accepted" list.
    If the backend is down or answers with an error, the readings wait in a queue and are resent with the
    next one. The API key is read from INGEST_API_KEY in ".env". */

// GENERAL IMPORTS
require("dotenv").config(); // For allowing access to environment variables

// Reading the command line
const args = process.argv.slice(2);
const option = (name, fallback) => {
  const index = args.indexOf(name);
  return index !== -1 && args[index + 1] !== undefined ? args[index + 1] : fallback;
};

const zone = option("--zone", "z1");
const stakeId = `${zone}-s1`;
const intervalSeconds = Number(option("--interval", 5));
const maxReadings = Number(option("--count", 0));
const baseUrl = option("--url", `http://localhost:${process.env.PORT || 8080}`);
const withTs = args.includes("--with-ts");
const boot = Number(option("--boot", Math.floor(Date.now() / 1000)));
let seq = Number(option("--seq-start", 0));
let moisture = Number(option("--moisture", 65));

if (!Number.isFinite(intervalSeconds) || intervalSeconds <= 0) {
  console.error("--interval must be a number of seconds above 0");
  process.exit(1);
}

const startedAt = Date.now();
const isoNow = () => new Date().toISOString().replace(/\.\d+Z$/, "Z"); // 2026-11-02T18:00:02Z
const round1 = (value) => Math.round(value * 10) / 10;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const clock = () => new Date().toLocaleTimeString();

// Makes the next reading, shaped like the Pi's
const nextReading = () => {
  // Moisture: a slow drift down with a little noise, "watered" when it gets too dry
  moisture += -0.02 + (Math.random() - 0.5) * 0.2;
  if (moisture < 28) moisture = 72 + Math.random() * 4;
  moisture = Math.max(0, Math.min(100, moisture));

  // Temperature: a slow wave around 22 C, and now and then the probe fails (null)
  const wave = 0.8 * Math.sin((Date.now() - startedAt) / 600000);
  const probeFailed = Math.random() < 0.04;
  const moisturePct = round1(moisture);
  const now = isoNow();

  const reading = {
    kind: "telemetry",
    key: `${stakeId}:${boot}:${seq}`,
    data: {
      schema: 1,
      zone_id: zone,
      stake_id: stakeId,
      boot,
      seq,
      ts: withTs ? now : null,
      soil_moisture_raw: Math.round(3200 - moisturePct * 18),
      soil_moisture_pct: moisturePct,
      soil_temp_c: probeFailed ? null : round1(22 + wave + (Math.random() - 0.5) * 0.2),
      rssi: -55 - Math.floor(Math.random() * 20),
      fw: "fake", // Marks these readings as fake, so db/clear_demo.sql can remove them
      pi_rx_ts: now,
    },
  };
  seq++;
  return reading;
};

const queue = []; // Readings that haven't been confirmed by the backend yet
let generated = 0;
let delivered = 0;

// Sends everything in the queue, and removes only the readings whose key came back in "accepted"
const flush = async () => {
  if (queue.length === 0) return;

  try {
    const response = await fetch(`${baseUrl}/api/telemetry`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-API-Key": process.env.INGEST_API_KEY || "" },
      body: JSON.stringify({ schema: 1, items: queue }),
    });
    const body = await response.json().catch(() => ({}));

    if (!response.ok) {
      console.log(`${clock()}  x HTTP ${response.status} ${body.error || ""}  (${queue.length} waiting)`);
      return;
    }

    // Keep only the readings the backend did NOT accept, and log the delivered ones in order
    const accepted = new Set(body.accepted || []);
    const waiting = [];
    for (const reading of queue) {
      if (!accepted.has(reading.key)) {
        waiting.push(reading);
        continue;
      }
      const d = reading.data;
      console.log(
        `${clock()}  ${reading.key}  moisture ${d.soil_moisture_pct}%  temp ${d.soil_temp_c === null ? "NULL" : d.soil_temp_c + " C"}  -> accepted`,
      );
      delivered++;
    }
    queue.length = 0;
    queue.push(...waiting);
    if (body.rejected?.length) console.log(`${clock()}  ! rejected: ${JSON.stringify(body.rejected)}`);
  } catch (error) {
    console.log(`${clock()}  x could not reach ${baseUrl} (${error.message})  (${queue.length} waiting)`);
  }
};

const summary = () => {
  console.log(`\nGenerated ${generated}, delivered ${delivered}, still waiting ${queue.length}`);
};

process.on("SIGINT", () => {
  summary();
  process.exit(queue.length === 0 ? 0 : 1);
});

// MAIN LOOP
(async () => {
  console.log(`Sending fake readings for ${stakeId} (boot ${boot}) to ${baseUrl} every ${intervalSeconds}s. Ctrl+C to stop.`);

  while (maxReadings === 0 || generated < maxReadings) {
    queue.push(nextReading());
    generated++;
    await flush();
    if (maxReadings === 0 || generated < maxReadings) await sleep(intervalSeconds * 1000);
  }

  // All readings made: give anything still waiting a few more chances to get through
  for (let attempt = 0; attempt < 3 && queue.length > 0; attempt++) {
    await sleep(1000);
    await flush();
  }

  summary();
  process.exit(queue.length === 0 ? 0 : 1);
})();
