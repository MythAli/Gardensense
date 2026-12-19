-- CLEART
BEGIN;
DELETE FROM captures;
DELETE FROM sensor_readings;
COMMIT;



-- Demo data for the single monitored plant (zone "z1"). Run against the "gardensense" database
-- (psql, or paste/run it in Azure Data Studio, it only uses standard SQL):
--     psql -d gardensense -f db/seed_demo.sql
--
-- Everything is timed relative to now(), so the dashboard always shows "recent" data. Re-running it
-- deletes the earlier demo rows first and rebuilds them, which refreshes the timestamps. Demo rows are
-- tagged ("demo:" reading keys, "demo-" capture ids) so db/clear_demo.sql removes only them.
--
-- The capture rows point at image files in storage/captures/demo-z1-<slot>/ , create those with:
--     node scripts/generateDemoImages.js

BEGIN;

-- CHOOSE THE STORYLINE (change the word below, then run the script):
--     healthy   steady moisture, every camera reports no stress
--     drifting  moisture slowly falling, NDRE dropping below baseline before RGB notices   (verdict: "Getting Dry" / early stress)
--     stressed  moisture dropping fast, NDRE alert and RGB finds disease                  (verdict: "Problem Confirmed")
CREATE TEMP TABLE demo_params (
  storyline TEXT NOT NULL CHECK (storyline IN ('healthy', 'drifting', 'stressed'))
) ON COMMIT DROP;
INSERT INTO demo_params VALUES ('drifting');

-- Remove any earlier demo data (this also clears the demo rows of the zones the old 4-plant seed created)
DELETE FROM captures WHERE capture_id LIKE 'demo-%';        -- Also removes their capture_images rows
DELETE FROM sensor_readings WHERE reading_key LIKE 'demo:%';

-- Remove the extra zones (z2-z4) the old 4-plant seed created, but only if no data is left on them
DELETE FROM plants p
WHERE p.zone_id IN ('z2', 'z3', 'z4')
  AND NOT EXISTS (SELECT 1 FROM sensor_readings r WHERE r.plant_id = p.id)
  AND NOT EXISTS (SELECT 1 FROM captures c WHERE c.plant_id = p.id);

-- Make sure the plant exists
INSERT INTO plants (zone_id, zone_name) VALUES ('z1', 'Zone 1')
ON CONFLICT (zone_id) DO NOTHING;

-- Optional, to see a nickname next to the zone name on the dashboard:
-- UPDATE plants SET nickname = 'Max' WHERE zone_id = 'z1';

-- SENSOR READINGS: one every 5 minutes for the last 24 hours (288).
-- Every 40th reading has a failed temperature probe (NULL), like the real data can.
INSERT INTO sensor_readings
  (plant_id, reading_key, stake_id, boot, seq, recorded_at,
   soil_moisture_raw, soil_moisture_pct, soil_temp_c, rssi, fw)
SELECT
  r.plant_id,
  'demo:' || r.zone_id || ':' || r.i,
  r.zone_id || '-s1',
  1,
  r.i,
  now() - make_interval(mins => (287 - r.i) * 5),
  (3200 - r.moisture * 18)::int,
  r.moisture,
  CASE WHEN r.i % 40 = 0 THEN NULL ELSE r.temp END,
  -55 - (abs(sin(r.i * 0.9)) * 20)::int,
  '0.2.0'
FROM (
  SELECT
    p.id AS plant_id,
    p.zone_id,
    s.i,
    round(GREATEST(0, LEAST(100, CASE d.storyline
      WHEN 'healthy'  THEN 73 + 2 * sin(s.i / 25.0) + 0.5 * sin(s.i * 1.7)
      WHEN 'drifting' THEN 70 - 12 * (s.i / 287.0) + 0.5 * sin(s.i * 1.3)
      ELSE                 62 - 30 * power(s.i / 287.0, 2) + 0.5 * sin(s.i * 2.1)
    END))::numeric, 1)::float8 AS moisture,
    round((CASE d.storyline
      WHEN 'healthy'  THEN 21.3 + 0.4 * sin(s.i / 40.0)
      WHEN 'drifting' THEN 21.7 + 0.3 * sin(s.i / 35.0)
      ELSE                 22.3 + 1.1 * (s.i / 287.0)
    END)::numeric, 1)::float8 AS temp
  FROM plants p
  CROSS JOIN demo_params d
  CROSS JOIN generate_series(0, 287) AS s(i)
  WHERE p.zone_id = 'z1'
) r;

-- CAPTURES: one every 20 minutes for the last 2 hours (slot 0 = newest, 5 minutes ago)
INSERT INTO captures (capture_id, plant_id, captured_at, metadata)
SELECT
  'demo-' || p.zone_id || '-' || s.k,
  p.id,
  now() - make_interval(mins => s.k * 20 + 5),
  jsonb_build_object('zone_id', p.zone_id, 'demo', true)
FROM plants p
CROSS JOIN generate_series(0, 5) AS s(k)
WHERE p.zone_id = 'z1';

-- WHAT EACH DEMO CAPTURE "SAW" (slot k = 0 is the newest, 5 the oldest, so problems develop towards now):
--   rgb_s:  the RGB result as a dashboard status (healthy / warning = model unsure / alert = disease found)
--   vigor:  the NDRE assessment against the plant's baseline (normal / watch / alert)
--   ndre:   the NDRE value, dropping when the plant is stressed
--   th_s:   the thermal placeholder result
CREATE TEMP TABLE demo_story ON COMMIT DROP AS
SELECT
  c.id AS capture_row_id,
  c.plant_id,
  c.captured_at,
  c.capture_id,
  k.k,
  CASE d.storyline
    WHEN 'stressed' THEN CASE WHEN k.k <= 2 THEN 'alert' WHEN k.k <= 4 THEN 'warning' ELSE 'healthy' END
    ELSE 'healthy'   -- drifting: the RGB camera sees nothing wrong yet, NDRE catches it first
  END AS rgb_s,
  CASE d.storyline
    WHEN 'drifting' THEN CASE WHEN k.k <= 2 THEN 'watch' ELSE 'normal' END
    WHEN 'stressed' THEN CASE WHEN k.k <= 3 THEN 'alert' WHEN k.k = 4 THEN 'watch' ELSE 'normal' END
    ELSE 'normal'
  END AS vigor,
  round((CASE d.storyline
    WHEN 'drifting' THEN 0.312 - 0.012 * (5 - k.k)
    WHEN 'stressed' THEN 0.305 - 0.030 * (5 - k.k)
    ELSE 0.310 + 0.003 * sin(k.k * 1.7)
  END)::numeric, 3)::float8 AS ndre,
  CASE d.storyline
    WHEN 'stressed' THEN CASE WHEN k.k <= 1 THEN 'alert' WHEN k.k <= 3 THEN 'warning' ELSE 'healthy' END
    ELSE 'healthy'
  END AS th_s
FROM captures c
CROSS JOIN demo_params d
CROSS JOIN LATERAL (SELECT split_part(c.capture_id, '-', 3)::int AS k) k
WHERE c.capture_id LIKE 'demo-%';

-- CAPTURE IMAGES: one row per camera type, with the short result shown as the image caption
WITH rgb_labels(status, label) AS (VALUES
  ('healthy', 'Tomato: Healthy (96%)'),
  ('warning', 'Tomato: Early blight? (58%)'),
  ('alert',   'Tomato: Early blight (91%)')
),
thermal_labels(status, label) AS (VALUES
  ('healthy', 'Canopy temp normal'),
  ('warning', 'Slightly elevated canopy temp'),
  ('alert',   'Elevated canopy temp')
)
INSERT INTO capture_images (capture_row_id, modality, file_path, sha256, analysis_label, analysis_status)
SELECT s.capture_row_id, 'rgb', s.capture_id || '/plant_RGB.png', repeat('0', 64), l.label, s.rgb_s
FROM demo_story s JOIN rgb_labels l ON l.status = s.rgb_s
UNION ALL
SELECT s.capture_row_id, m.modality, s.capture_id || '/' || m.file_name, repeat('0', 64),
       'NDRE ' || to_char(s.ndre, 'FM0.000') || ' · ' || s.vigor,
       CASE s.vigor WHEN 'normal' THEN 'healthy' WHEN 'watch' THEN 'warning' ELSE 'alert' END
FROM demo_story s
CROSS JOIN (VALUES ('nir', 'plant_NIR.png'), ('redEdge', 'plant_rededge.png')) AS m(modality, file_name)
UNION ALL
SELECT s.capture_row_id, 'thermal', s.capture_id || '/plant_thermal.png', repeat('0', 64), l.label, s.th_s
FROM demo_story s JOIN thermal_labels l ON l.status = s.th_s;

-- ANALYSIS RESULTS: the fused RGB + NDRE verdict per capture, following the same rules as services/fusion.js
INSERT INTO analysis_results
  (capture_row_id, plant_id, analyzed_at, rgb_status, rgb_label, rgb_confidence,
   vigor_status, ndre_median, ndre_valid, fused_status, needs_review, rgb, vigor, fused)
SELECT
  f.capture_row_id, f.plant_id, f.captured_at, f.rgb_status, f.rgb_label, f.rgb_conf,
  f.vigor, f.ndre, TRUE, f.fused_status, f.fused_status <> 'healthy',
  jsonb_build_object('status', f.rgb_status, 'demo', true,
                     'prediction', jsonb_build_object('label', f.rgb_label, 'confidence', f.rgb_conf)),
  jsonb_build_object('valid', true, 'demo', true,
                     'indices', jsonb_build_object('ndre', jsonb_build_object('median', f.ndre)),
                     'assessment', jsonb_build_object('status', f.vigor)),
  jsonb_build_object('status', f.fused_status, 'needsReview', f.fused_status <> 'healthy', 'demo', true,
                     'reasons', CASE f.fused_status
                       WHEN 'early_stress' THEN jsonb_build_array('RGB sees no problem, but vigor is below the plant''s own baseline')
                       WHEN 'problem_confirmed' THEN jsonb_build_array('RGB flags a problem and vigor is dropping')
                       WHEN 'problem_unconfirmed' THEN jsonb_build_array('RGB flags a problem but vigor is stable')
                       WHEN 'uncertain' THEN CASE WHEN f.vigor = 'alert'
                                               THEN jsonb_build_array('vigor alert while RGB is unsure')
                                               ELSE '[]'::jsonb END
                       ELSE '[]'::jsonb
                     END)
FROM (
  SELECT
    s.*,
    CASE s.rgb_s WHEN 'healthy' THEN 'healthy' WHEN 'warning' THEN 'uncertain' ELSE 'needs_attention' END AS rgb_status,
    CASE s.rgb_s WHEN 'healthy' THEN 'Tomato___healthy' ELSE 'Tomato___Early_blight' END AS rgb_label,
    CASE s.rgb_s WHEN 'healthy' THEN 0.96 WHEN 'warning' THEN 0.58 ELSE 0.91 END AS rgb_conf,
    CASE
      WHEN s.rgb_s = 'healthy' AND s.vigor IN ('watch', 'alert') THEN 'early_stress'
      WHEN s.rgb_s = 'healthy' THEN 'healthy'
      WHEN s.rgb_s = 'alert' AND s.vigor IN ('watch', 'alert') THEN 'problem_confirmed'
      WHEN s.rgb_s = 'alert' THEN 'problem_unconfirmed'
      ELSE 'uncertain'
    END AS fused_status
  FROM demo_story s
) f;

COMMIT;

-- Quick check of what was created
SELECT
  (SELECT count(*) FROM sensor_readings WHERE reading_key LIKE 'demo:%') AS demo_readings,
  (SELECT count(*) FROM captures WHERE capture_id LIKE 'demo-%') AS demo_captures,
  (SELECT count(*) FROM capture_images ci JOIN captures c ON c.id = ci.capture_row_id
    WHERE c.capture_id LIKE 'demo-%') AS demo_images,
  (SELECT count(*) FROM analysis_results a JOIN captures c ON c.id = a.capture_row_id
    WHERE c.capture_id LIKE 'demo-%') AS demo_analyses;
