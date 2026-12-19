-- Run once against the "gardensense" database:  psql -d gardensense -f db/schema.sql

-- One row per plant zone. The system currently monitors a single plant (zone "z1"), the table is kept so
-- more zones can be added later (a new zone is also created automatically the first time the Pi sends data for it)
CREATE TABLE IF NOT EXISTS plants (
  id SERIAL PRIMARY KEY,
  zone_id TEXT UNIQUE NOT NULL,        -- The Pi/ESP32 side's id for the zone (e.g. "z1")
  zone_name TEXT NOT NULL,             -- Display name for the dashboard (e.g. "Zone 1")
  nickname TEXT
);

INSERT INTO plants (zone_id, zone_name) VALUES
  ('z1', 'Zone 1')
ON CONFLICT (zone_id) DO NOTHING;

-- Stake readings (soil moisture + soil temp) sent by the Pi
CREATE TABLE IF NOT EXISTS sensor_readings (
  id BIGSERIAL PRIMARY KEY,
  plant_id INT NOT NULL REFERENCES plants(id) ON DELETE CASCADE,
  reading_key TEXT UNIQUE NOT NULL,    -- The Pi's "zone-stake:boot:seq" key, makes resends harmless
  stake_id TEXT,
  boot INT,
  seq INT,
  recorded_at TIMESTAMPTZ NOT NULL,    -- ESP32 "ts" when it has one, otherwise the Pi's "pi_rx_ts"
  soil_moisture_raw INT,
  soil_moisture_pct DOUBLE PRECISION NOT NULL,
  soil_temp_c DOUBLE PRECISION,        -- NULL when the probe failed
  rssi INT,
  fw TEXT,
  received_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_readings_plant_time
  ON sensor_readings (plant_id, recorded_at DESC);

-- One row per capture event (one upload = one capture_id)
CREATE TABLE IF NOT EXISTS captures (
  id SERIAL PRIMARY KEY,
  capture_id TEXT UNIQUE NOT NULL,     -- The Pi's capture id, makes resends harmless
  plant_id INT REFERENCES plants(id) ON DELETE SET NULL,
  captured_at TIMESTAMPTZ NOT NULL,
  metadata JSONB,                      -- The raw metadata.json from the Pi
  received_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_captures_plant_time
  ON captures (plant_id, captured_at DESC);

-- One row per image in a capture, plus that image's analysis result once the model has run
CREATE TABLE IF NOT EXISTS capture_images (
  id SERIAL PRIMARY KEY,
  capture_row_id INT NOT NULL REFERENCES captures(id) ON DELETE CASCADE,
  modality TEXT NOT NULL,              -- rgb | nir | redEdge | thermal
  file_path TEXT NOT NULL,             -- Relative to the captures folder: "<capture_id>/<file>"
  sha256 TEXT NOT NULL,
  analysis_label TEXT,                 -- e.g. "No visible stress"
  analysis_status TEXT CHECK (analysis_status IN ('healthy', 'warning', 'alert')),
  UNIQUE (capture_row_id, modality)
);

-- One row per analyzed capture: the raw RGB and NDRE results, and their fused verdict (services/fusion.js).
-- The NDRE values here are also the plant's own baseline: each new NDRE reading is compared against them.
CREATE TABLE IF NOT EXISTS analysis_results (
  id BIGSERIAL PRIMARY KEY,
  capture_row_id INT UNIQUE NOT NULL REFERENCES captures(id) ON DELETE CASCADE,
  plant_id INT REFERENCES plants(id) ON DELETE CASCADE,
  analyzed_at TIMESTAMPTZ NOT NULL,      -- The capture's time, so results line up with the images
  rgb_status TEXT,                       -- healthy | needs_attention | uncertain | no_plant_detected
  rgb_label TEXT,                        -- e.g. "Tomato___Early_blight"
  rgb_confidence DOUBLE PRECISION,
  vigor_status TEXT,                     -- normal | watch | alert | calibrating
  ndre_median DOUBLE PRECISION,
  ndre_valid BOOLEAN NOT NULL DEFAULT FALSE,
  fused_status TEXT NOT NULL,            -- healthy | early_stress | problem_confirmed | problem_unconfirmed | ...
  needs_review BOOLEAN NOT NULL DEFAULT FALSE,
  rgb JSONB,                             -- The full results, for debugging and later use
  vigor JSONB,
  fused JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_analysis_plant_time
  ON analysis_results (plant_id, analyzed_at DESC);
