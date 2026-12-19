/* This file is responsible for managing the routes the Raspberry Pi sends data to. They are all protected
    by the shared API key, these routes include:
    - Post Telemetry (For receiving batches of stake readings: soil moisture and soil temp)
    - Post Capture (For receiving a set of camera images along with their checksums)
*/

// IMPORTS
const ingestRoutes = require("express").Router(); // The express router class for setting up routes

// REQUEST HANDLER IMPORTS
const postTelemetryHandler = require("./postTelemetry.js");
const postCaptureHandler = require("./postCapture.js");

// MIDDLEWARE AND HELPER IMPORTS
const authenticateApiKey = require("../middleware/authenticateApiKey.js");
const uploadCapture = require("../middleware/uploadCapture.js");

// ASSIGNING ROUTES TO THEIR SPECIFIED TASK HANDLER FUNCTION
ingestRoutes.post("/telemetry", authenticateApiKey, postTelemetryHandler);

ingestRoutes.post(
  "/captures",
  authenticateApiKey, // Check the key BEFORE reading the upload
  uploadCapture,
  postCaptureHandler,
);

module.exports = ingestRoutes;
