-- Removes ONLY the demo data (real readings and captures are untouched):
--     psql -d gardensense -f db/clear_demo.sql
--   - the rows created by db/seed_demo.sql
--   - the readings sent by scripts/sendFakeTelemetry.js (they are tagged with the firmware version "fake")
-- The demo image files stay on disk, delete them with:  rm -rf storage/captures/demo-*

-- BEGIN;
-- DELETE FROM captures WHERE capture_id LIKE 'demo-%';        -- Also removes their capture_images rows
-- DELETE FROM sensor_readings WHERE reading_key LIKE 'demo:%' OR fw = 'fake';
-- COMMIT;


BEGIN;
DELETE FROM captures;
DELETE FROM sensor_readings;
COMMIT;