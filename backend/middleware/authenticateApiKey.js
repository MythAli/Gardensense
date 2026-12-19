/* A middleware method for verifying that a request is coming from the Pi, using the shared API key
    sent in the "X-API-Key" header */

// GENERAL IMPORTS
const crypto = require("crypto"); // For comparing the keys in constant time
require("dotenv").config(); // For allowing access to environment variables

// HELPERS
const errorHandler = require("../helpers/errorHandler");

// THE VALIDATION METHOD
const authenticateApiKey = (req, res, next) => {
  const expected = process.env.INGEST_API_KEY;

  // Refuse everything if the server was started without a key
  if (!expected) {
    return errorHandler(res, new Error("INGEST_API_KEY is not set"));
  }

  const provided = Buffer.from(String(req.headers["x-api-key"] || ""));
  const expectedBuffer = Buffer.from(expected);

  const valid =
    provided.length === expectedBuffer.length &&
    crypto.timingSafeEqual(provided, expectedBuffer);

  if (!valid) {
    const keyError = new Error("Bad API key");
    keyError.statusCode = 401; // Return 401 (Unauthorized) status code
    return errorHandler(res, keyError);
  }

  next(); // If the key matches, proceed to the route handler function
};

module.exports = authenticateApiKey;
