/* This file is responsible for managing all the dashboard routes that follow the "/api/plants" route,
    these routes include:
    - Fetch Latest (For getting the latest readings, image analysis, and water health for every plant)
    - Fetch History (For getting the last 6 captures and their sensor data for a single plant)
    - Request Capture (For the dashboard's "Capture now" button: asks the Pi to take a capture right away)
*/

// IMPORTS
const plantsRoutes = require("express").Router(); // The express router class for setting up routes

// REQUEST HANDLER IMPORTS
const fetchLatestHandler = require("./fetchLatest.js");
const fetchHistoryHandler = require("./fetchHistory.js");
const requestCaptureHandler = require("./requestCapture.js");

// ASSIGNING ROUTES TO THEIR SPECIFIED TASK HANDLER FUNCTION
plantsRoutes.get("/latest", fetchLatestHandler);

plantsRoutes.get("/:plantId/history", fetchHistoryHandler);

plantsRoutes.post("/capture", requestCaptureHandler);

module.exports = plantsRoutes;
