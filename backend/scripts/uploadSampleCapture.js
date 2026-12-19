/* Uploads a capture folder to the backend exactly the way the Raspberry Pi does (multipart upload with a
    checksum manifest), so the capture route can be tested without the Pi.

    Usage (from the backend folder, with the backend running):
      node scripts/uploadSampleCapture.js <captureFolder> [--zone z1] [--now] [--url http://localhost:8080]

    <captureFolder>  A folder like 20261102T180000Z/ holding plant_*.png and metadata.json. Every file
                     is uploaded except "READY" (the Pi's own "capture is finished" marker).
    --zone z1        Sent as the "zone_id" form field. Needed until the Pi says which plant a capture is of.
    --now            Rewrites the capture id and timestamps in metadata.json to the current time, so the
                     capture lands in the "last 2 hours" window of the detail page and can be re-uploaded
                     as a new capture each time. Without it the files are sent exactly as they are.
    --url            The backend address (defaults to http://localhost:$PORT).

    The API key is read from INGEST_API_KEY in ".env". */

// GENERAL IMPORTS
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
require("dotenv").config(); // For allowing access to environment variables

// Reading the command line
const args = process.argv.slice(2);
const folder = args[0] && !args[0].startsWith("--") ? args[0] : null;
const option = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : null);
const zoneId = option("--zone");
const useNow = args.includes("--now");
const baseUrl = option("--url") || `http://localhost:${process.env.PORT || 8080}`;

if (!folder || !fs.existsSync(folder)) {
  console.error("Usage: node scripts/uploadSampleCapture.js <captureFolder> [--zone z1] [--now] [--url ...]");
  process.exit(1);
}

const sha256 = (buffer) => crypto.createHash("sha256").update(buffer).digest("hex");
const compact = (date) => date.toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z"); // 20261102T180000Z

// The files to send (everything but the READY marker)
const files = fs
  .readdirSync(folder)
  .filter((name) => name !== "READY" && fs.statSync(path.join(folder, name)).isFile())
  .map((name) => ({ name, buffer: fs.readFileSync(path.join(folder, name)) }));

// The capture id comes from metadata.json, or the folder name
let captureId = path.basename(path.resolve(folder));
const metaFile = files.find((f) => f.name === "metadata.json");

if (metaFile) {
  const metadata = JSON.parse(metaFile.buffer.toString("utf8"));
  captureId = metadata.capture_id || captureId;

  if (useNow) {
    const now = new Date();
    captureId = compact(now);
    metadata.capture_id = captureId;
    Object.values(metadata.images || {}).forEach((info, i) => {
      info.captured_at = new Date(now.getTime() + i * 2000).toISOString().replace(/\.\d+Z$/, "Z");
    });
    metaFile.buffer = Buffer.from(JSON.stringify(metadata, null, 2));
  }
}

// The manifest is built from the bytes actually being sent, like the Pi does
const manifest = Object.fromEntries(files.map((f) => [f.name, sha256(f.buffer)]));

const form = new FormData();
form.append("capture_id", captureId);
form.append("manifest", JSON.stringify(manifest));
if (zoneId) form.append("zone_id", zoneId);
for (const f of files) form.append("files", new Blob([f.buffer]), f.name);

(async () => {
  const response = await fetch(`${baseUrl}/api/captures`, {
    method: "POST",
    headers: { "X-API-Key": process.env.INGEST_API_KEY || "" },
    body: form,
  });
  const body = await response.json();
  console.log(`${response.status} ${response.ok ? "OK" : "FAILED"}  capture_id=${captureId}  files=${files.map((f) => f.name).join(", ")}`);
  if (!response.ok) console.log(JSON.stringify(body));
})().catch((error) => {
  console.error(`Could not reach ${baseUrl}: ${error.message}`);
  process.exit(1);
});
