<div align="center">

# 🌱 GardenSense AI

**Multispectral plant-stress monitoring: RGB, NIR, red-edge and thermal cameras, soil sensors, and one dashboard.**

![Node.js](https://img.shields.io/badge/Node.js-18%2B-339933?logo=node.js&logoColor=white)
![Express](https://img.shields.io/badge/Express-5-000000?logo=express&logoColor=white)
![PostgreSQL](https://img.shields.io/badge/PostgreSQL-database-4169E1?logo=postgresql&logoColor=white)
![Python](https://img.shields.io/badge/Python-3.12-3776AB?logo=python&logoColor=white)
![React](https://img.shields.io/badge/React-19-61DAFB?logo=react&logoColor=black)
![TensorFlow Lite](https://img.shields.io/badge/TFLite-classifier-FF6F00?logo=tensorflow&logoColor=white)

*UT Dallas · UTDesign Senior Design · Fall 2026*

</div>

---

## 📖 Contents

- [What it does](#-what-it-does)
- [How it fits together](#-how-it-fits-together)
- [Repository layout](#-repository-layout)
- [Prerequisites](#-prerequisites)
- [Setup](#-setup)
  - [1. Database](#1-database)
  - [2. Backend](#2-backend)
  - [3. Python analysis worker](#3-python-analysis-worker)
  - [4. SAM3 server (Windows GPU PC)](#4-sam3-server-windows-gpu-pc)
  - [5. Dashboard](#5-dashboard)
- [Running everything](#-running-everything)
- [Trying it without the Raspberry Pi](#-trying-it-without-the-raspberry-pi)
- [Calibration](#-calibration)
- [API reference](#-api-reference)
- [Troubleshooting](#-troubleshooting)
- [Security notes](#-security-notes)

---

## ✨ What it does

A Raspberry Pi capture rig photographs a plant through four cameras (**RGB, NIR, red edge, thermal**) and a soil stake reports **soil moisture and soil temperature**. Everything is sent to the **Central Monitoring Station**, which:

| Camera | Analysis | Result |
|---|---|---|
| 🟢 **RGB** | SAM3 cuts out up to 5 leaves → TFLite classifier (39 PlantVillage classes), averaged over the leaves | `Tomato: Healthy (91%, 4/5 leaves)` |
| 🔴 **NIR + red edge** | Panel-calibrated **NDRE**, compared with the plant's own baseline (z-score) | `NDRE 0.312 · normal / watch / alert` |
| 🌡️ **Thermal** | Leaf temperature vs. a black-taped reference (FLIR Lepton 3.5, radiometric) | `Leaves 21.4°C · −1.0°C vs ref · cooling` |
| 💧 **Soil stake** | Moisture thresholds | `Getting Dry` |

A fusion step combines them into **one verdict** (Healthy, Early Stress, Possible Problem, Problem Confirmed…) with a score and the reasons behind it, shown on a React dashboard with an image timeline and trend charts.

---

## 🧭 How it fits together

```mermaid
flowchart LR
    subgraph Rig["📷 Capture rig"]
        Pi["Raspberry Pi<br/>4 cameras · filter wheel · LEDs"]
        Stake["Soil stake (ESP32)"]
    end

    subgraph CMS["🖥️ Central Monitoring Station"]
        API["Express API<br/>:8080"]
        DB[("PostgreSQL<br/>+ image storage")]
        Worker["Python worker<br/>RGB · NDRE · thermal"]
        Fusion["Fusion + verdict"]
        Dash["React dashboard<br/>:3000"]
    end

    GPU["🎮 Windows GPU PC<br/>SAM3 leaf segmentation :8000"]

    Stake -->|telemetry| Pi
    Pi -->|"POST /api/captures<br/>POST /api/telemetry"| API
    API --> DB
    API -->|"analysis queue<br/>(JSON lines)"| Worker
    Worker <-->|"photo → leaf crops<br/>(Tailscale)"| GPU
    Worker --> Fusion --> DB
    Dash <-->|"/api/plants/*"| API
    API -.->|Capture now| Pi
```

**Pipeline for one capture:** the Pi uploads → checksums are verified → files are saved → the Pi gets its answer → analysis runs in the background (one capture at a time, in arrival order) → the dashboard picks up the results.

---

## 📁 Repository layout

```
.
├── backend/
│   ├── app.js                  # Express server (port 8080)
│   ├── db/                     # schema.sql, seed_demo.sql, clear_demo.sql, main.js (pg pool)
│   ├── ingestRoutes/           # POST /api/telemetry, POST /api/captures   (Pi → backend)
│   ├── plantsRoutes/           # GET /latest, GET /:id/history, POST /capture (dashboard)
│   ├── services/               # analyzeCapture, fusion, computeVerdict, gardensenseClient
│   ├── helpers/                # constants (verdict rules), errorHandler, timestamps…
│   ├── middleware/             # API-key check, multipart upload
│   ├── inference/              # Python worker, TFLite model, vigor.py, thermal.py, analysis.config.json
│   ├── scripts/                # fake Pi, demo data, calibration and cleanup tools
│   └── .env.example
├── frontend/                   # React dashboard (Create React App)
└── sam3_server/                # SAM3 leaf-segmentation server (runs on the Windows GPU PC)
```

---

## 🧰 Prerequisites

**Central Monitoring Station** (developed on macOS, Intel i7):

| Tool | Version |
|---|---|
| Node.js | 18 or newer |
| PostgreSQL | any recent version |
| Python | **3.12** |

**Windows GPU PC** (for SAM3 only):

| Tool | Version |
|---|---|
| NVIDIA GPU | tested on RTX 3060 Ti (8 GB) |
| Python | **3.12** (3.15 crashed with an access violation) |
| PyTorch | CUDA build, tested with `2.14.1+cu130` (SAM3 needs **≥ 2.6**) |
| transformers | `5.3.0` |
| Hugging Face account | with access granted to the gated [`facebook/sam3`](https://huggingface.co/facebook/sam3) model |

> 💡 SAM3 runs on a separate machine because PyTorch stops at 2.2.2 on Intel Macs. If your monitoring station has a recent NVIDIA GPU, you can run SAM3 on it directly with `"crop": "sam3"`.

The machines talk over **[Tailscale](https://tailscale.com/)**, so the monitoring station can reach the GPU PC from any network.

---

## 🚀 Setup

### 1. Database

```zsh
createdb gardensense
psql -U postgres -d gardensense -f backend/db/schema.sql
```

This creates five tables and the first zone (`z1`, "Zone 1"):

| Table | Holds |
|---|---|
| `plants` | one row per zone (new zones are created automatically when a Pi first sends data for them) |
| `sensor_readings` | soil moisture / temp, unique per `reading_key` so resends are harmless |
| `captures` | one row per capture upload |
| `capture_images` | one row per camera image, with its dashboard caption and status |
| `analysis_results` | RGB, NDRE and the fused verdict per capture (full JSON kept for debugging) |

Optional, to show a nickname next to the zone name:

```sql
UPDATE plants SET nickname = 'Max' WHERE zone_id = 'z1';
```

### 2. Backend

```zsh
cd backend
npm install
cp .env.example .env
```

Then fill in `.env`:

| Variable | Example | What it is |
|---|---|---|
| `PORT` | `8080` | API port |
| `DB_CONFIG` | `{"user":"postgres","host":"localhost","database":"gardensense","password":"…","port":5432}` | PostgreSQL connection (JSON) |
| `INGEST_API_KEY` | long random string | Key the Pi sends in the `X-API-Key` header |
| `DEFAULT_ZONE_ID` | `z1` | Zone for captures that don't say which plant they are |
| `CAPTURES_DIR` | `storage/captures` | Where images are saved (optional) |
| `PI_CAPTURE_URL` | `http://<PI_IP>:5000/capture` | The Pi's endpoint for **Capture now** |
| `PYTHON` | `/abs/path/backend/.venv/bin/python` | Interpreter for the analysis worker |
| `SAM3_REMOTE_URL` | `http://<GPU PC tailnet IP>:8000/crop` | ⚠️ must end in **`/crop`** |
| `SAM3_REMOTE_KEY` | long random string | Must match `SAM3_SERVICE_KEY` on the GPU PC |
| `SAM3_REMOTE_TIMEOUT` | `240` | Seconds to wait for a crop (optional) |

> 🔑 Generate a key with `openssl rand -hex 32`. Use **different** keys for `INGEST_API_KEY` and `SAM3_REMOTE_KEY`.

### 3. Python analysis worker

```zsh
cd backend
python3.12 -m venv .venv
source .venv/bin/activate
pip install numpy pillow tensorflow        # or: ai-edge-litert (lighter, used first if installed)
```

Make sure `inference/` contains `plant_disease_rgb.tflite` and `class_names.txt`. The backend starts the worker itself on the first capture and keeps it running. You never start it by hand.

### 4. SAM3 server (Windows GPU PC)

In **Command Prompt**:

```bat
py -3.12 -m pip install torch --index-url https://download.pytorch.org/whl/cu130
py -3.12 -m pip install transformers==5.3.0 fastapi uvicorn numpy pillow
huggingface-cli login

cd sam3_server
set SAM3_SERVICE_KEY=<same value as SAM3_REMOTE_KEY>
py -3.12 sam3_local_server.py
```

The first run downloads several GB of weights. Then check it from the monitoring station:

```zsh
curl http://<GPU PC tailnet IP>:8000/health
# {"ok":true,"device":"cuda","gpu":"NVIDIA GeForce RTX 3060 Ti",...}
```

**To keep it available:**
- Allow port **8000** through Windows Firewall.
- Set the PC to **never sleep**.
- Put a `start_sam3.bat` (the two lines above) in `shell:startup` so it starts with Windows. Don't commit it, since it holds the key.
- Add `--half` if the GPU runs out of memory.

### 5. Dashboard

```zsh
cd frontend
npm install
```

The dashboard talks to `http://localhost:8080/api` (set in `src/utils/api.js`).

---

## ▶️ Running everything

| Where | Command | URL |
|---|---|---|
| Windows GPU PC | `py -3.12 sam3_local_server.py` | `:8000` |
| Monitoring station | `cd backend && npm start` (or `npm run dev` to auto-reload) | http://localhost:8080 |
| Monitoring station | `cd frontend && npm start` | http://localhost:3000 |

> ⚠️ Open the dashboard on **port 3000**. That's the only origin the backend's CORS setting allows.

Each capture prints three colored lines in the backend console:

```
[capture 20261204T161805Z] 1/3 upload received from the Pi (6 files)
[capture 20261204T161805Z] 2/3 3 leaf crop(s) back from the SAM3 server (4.2s)
[capture 20261204T161805Z] 3/3 analysis done in 31.6s | RGB: Tomato: Healthy (91%, 3/3 leaves) | NDRE: … | overall: healthy
```

---

## 🧪 Trying it without the Raspberry Pi

All scripts run from `backend/` while the backend is running. They read `INGEST_API_KEY` from `.env`.

### Demo data (no hardware, no analysis)

Fills the dashboard with 24 h of readings and 6 analyzed captures, timed relative to now:

```zsh
psql -d gardensense -f db/seed_demo.sql
npm run demo:images                 # placeholder images (or drop real PNGs into scripts/demo-images/<camera>/)
```

Pick the storyline at the top of `seed_demo.sql`:

| Storyline | What you'll see |
|---|---|
| `healthy` | steady moisture, every camera reports no stress |
| `drifting` *(default)* | moisture slowly falling, NDRE drops before RGB notices → **Early Stress** |
| `stressed` | moisture dropping fast, NDRE alert and RGB finds disease → **Problem Confirmed** |

Re-running the seed refreshes the timestamps. Demo rows never count toward the real NDRE baseline.

### Fake soil stake

```zsh
npm run demo:telemetry                                  # one reading every 5 s until Ctrl+C
node scripts/sendFakeTelemetry.js --count 20 --interval 5 --moisture 60
```

Resends are safe: run it twice with the same `--boot` and `--seq-start` and each reading is stored only once.

### Fake capture (full analysis)

A capture folder holds `plant_RGB.png`, `plant_NIR.png`, `plant_rededge.png`, `plant_thermal.png` and optionally `metadata.json`:

```zsh
node scripts/uploadSampleCapture.js ./data/corn/20261102T180000Z --zone z1 --now

# a whole folder of captures
for d in ./data/corn/2026*Z; do node scripts/uploadSampleCapture.js "$d" --zone z1 --now; sleep 2; done
```

`--now` stamps the capture with the current time, so it shows up as the newest column on the dashboard.

Sample NIR/red-edge bands as `.tif`? Convert them first, without losing precision:

```zsh
python scripts/convertSampleFolders.py ./data/corn          # add --keep to keep the .tif files
```

### Quick API checks

```zsh
# Server up?
curl http://localhost:8080/

# Wrong key → 401
curl -X POST http://localhost:8080/api/telemetry -H "Content-Type: application/json" \
     -H "X-API-Key: wrong" -d '{"items":[]}'

# Dashboard data
curl http://localhost:8080/api/plants/latest
curl http://localhost:8080/api/plants/1/history
```

### Cleaning up

```zsh
psql -d gardensense -f db/clear_demo.sql       # removes demo captures and fake ("fw":"fake") readings
node scripts/clearCaptureFiles.js              # deletes test capture folders (2026*) and leaf crops, asks first
```

---

## 🎯 Calibration

Every tunable value lives in **`backend/inference/analysis.config.json`**, so recalibrating after moving the camera, panel or LEDs needs no code changes.

```jsonc
"zones": {
  "z1": {
    "species": null,                          // e.g. "Tomato" to restrict the classifier
    "baselineStart": "2026-12-10T18:35:00Z",  // NDRE baseline restarts from here
    "vigor": {
      "refRoi": [1420, 1060, 120, 250],       // white PTFE panel  [x, y, w, h]
      "roi":    [0, 0, 1300, 1200],           // where to look for the plant
      "maskThreshold": 0.2,                   // NIR reflectance cutoff for plant pixels
      "fullScale": 4095,                      // 12-bit data in 16-bit PNGs
      "darkNir": 0.003, "darkRe": 0.003,      // lens-capped dark level
      "maskCleaning": { "open": 1, "close": 2, "minArea": 150 }
    },
    "thermal": {
      "refRoi":  [96, 68, 24, 20],            // black-taped reference
      "leafRoi": [4, 27, 24, 18],
      "coolBelow": -0.3, "warmAbove": 0.1     // ΔT thresholds in °C
    }
  }
}
```

**Steps:**

1. **Place the panel** in the lit area, flat, fully in view of the NIR camera.
2. **Set exposure** so the panel reads well below saturation, separately for NIR and red edge:
   ```zsh
   python scripts/checkPanel.py storage/captures/<id>/plant_NIR.png --full-scale 4095
   # → "Good: keep this exposure"   or   "Too bright: shorten the exposure"
   ```
3. **Dark level:** take one capture with the lens covered and use the median as `darkNir` / `darkRe`.
4. **Find the rectangles** (`refRoi`, `roi`, thermal `refRoi` / `leafRoi`) by opening a frame in any image viewer that shows pixel coordinates.
5. **Restart the baseline** by setting `baselineStart` to when real monitoring begins. The first **7** valid readings build the baseline (the dashboard shows *building baseline*), and the 8th is the first one assessed.
6. Restart the backend so the new config is read.

> 🌡️ Thermal needs the **raw Y16** `plant_thermal.png`, not a colorized image. If the Pi also uploads `plant_thermalColored.png`, the dashboard shows that one while the analysis reads the raw frame.

**Older captures:** NIR/red-edge frames stored before the brightened preview copies existed look almost black on the dashboard. To fix them:

```zsh
node scripts/brightenCaptures.js
```

---

## 🔌 API reference

| Method | Route | Auth | Used by | Purpose |
|---|---|---|---|---|
| `POST` | `/api/telemetry` | `X-API-Key` | Pi | Batch of soil readings → `{ ok, accepted, rejected }` |
| `POST` | `/api/captures` | `X-API-Key` | Pi | Multipart: `capture_id`, `manifest` (sha256 per file), `zone_id`, files (max 8 × 25 MB) |
| `GET` | `/api/plants/latest` | none | Dashboard | Latest readings, camera results, NDRE and verdict per plant |
| `GET` | `/api/plants/:id/history` | none | Dashboard | Last 6 captures with images, sensors and NDRE per column |
| `POST` | `/api/plants/capture` | none | Dashboard | Asks the Pi to capture now (`202`, or `409` if one is already running) |
| `GET` | `/captures/<capture_id>/<file>` | none | Dashboard | Stored images |

<details>
<summary><b>Telemetry item format</b></summary>

```json
{
  "items": [
    {
      "key": "z1-s1:1734567890:42",
      "data": {
        "zone_id": "z1",
        "stake_id": "z1-s1",
        "boot": 1734567890,
        "seq": 42,
        "ts": null,
        "pi_rx_ts": "2026-12-18T22:00:00Z",
        "soil_moisture_raw": 2100,
        "soil_moisture_pct": 61.2,
        "soil_temp_c": 22.4,
        "rssi": -61,
        "fw": "0.2.0"
      }
    }
  ]
}
```

`ts` may be `null` (the ESP32's clock hasn't synced yet), in which case `pi_rx_ts` is used. `soil_temp_c` may be `null` when the probe fails.
</details>

<details>
<summary><b>Capture upload details</b></summary>

- Files are matched by name: `plant_RGB.png`, `plant_NIR.png`, `plant_rededge.png`, `plant_thermal.png` (+ optional `plant_thermalColored.png`, `metadata.json`).
- A checksum mismatch returns **422** with the computed digests, and nothing is saved.
- Images marked `"ok": false` in `metadata.json` are skipped.
- Zone: form `zone_id` → `metadata.zone_id` → `DEFAULT_ZONE_ID`.
- Capture time: earliest `images[].captured_at` → time in the capture id (`20261102T180000Z`) → `metadata.captured_at` → now.
</details>

---

## 🛠️ Troubleshooting

| Symptom | Fix |
|---|---|
| Every RGB result says *SAM3 server failed*, but `curl` to the GPU PC works | **macOS:** System Settings → Privacy & Security → **Local Network** → allow your terminal app. Python gets `No route to host` without it. |
| SAM3 crops always fail | Check that `SAM3_REMOTE_URL` ends in **`/crop`** and that both keys match (`401 bad key`). |
| `CUDA out of memory` on the GPU PC | Start the server with `--half`. |
| Pi gets `401 Bad API key` | `X-API-Key` doesn't match `INGEST_API_KEY`. |
| Pi gets `422 checksum mismatch` | A file changed after its sha256 was computed. Rebuild the manifest from the bytes being sent. |
| **Capture now** says *Couldn't reach the Pi* | `PI_CAPTURE_URL` is still a placeholder, or the Pi's server isn't running. |
| Dashboard shows *Can't reach the backend* | Backend not running on 8080, or the dashboard isn't on port 3000 (CORS). |
| NDRE says *unreliable* | Read the backend warning: panel too dark or saturated (adjust exposure), or too few plant pixels (check `roi` / `maskThreshold`). |
| NDRE stuck on *building baseline* | It needs 7 valid readings after `baselineStart`. |
| `NDRE skipped … no vigor settings` | The zone has no `vigor` block in `analysis.config.json`. |
| Thermal says *not a raw Y16 frame* | The Pi sent the colorized image as `plant_thermal.png`. |

---

## 🔒 Security notes

- `.env` and `start_sam3.bat` hold secrets and are **git-ignored**. Never commit them.
- Use separate random keys for ingest and SAM3, and rotate them if they're ever shared.
- The dashboard routes have no login. Keep the backend on a private network or a Tailscale tailnet, not on the open internet.

---

<div align="center">

Made with 🌿 for UTDesign · The University of Texas at Dallas

</div>
