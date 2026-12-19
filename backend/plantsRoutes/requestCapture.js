/* The requestCaptureHandler is the handler method responsible for accepting a POST request from the dashboard's
    "Capture now" button, and asking the Raspberry Pi to take a capture right away. The Pi only confirms that it
    got the request: it then takes the pictures and uploads them to /api/captures like any other capture, and the
    dashboard reloads until the new capture appears.

    The Pi's address goes in ".env" as PI_CAPTURE_URL (e.g. http://<PI_IP>:5000/capture). The request carries the
    same X-API-Key the Pi already uses for its uploads (INGEST_API_KEY), so the Pi can check it came from us. */

// HELPERS
const errorHandler = require("../helpers/errorHandler.js"); // For handling return errors

const PI_TIMEOUT_MS = 10000; // The Pi only has to confirm the request, not finish the capture
const ZONE_PATTERN = /^[A-Za-z0-9_-]{1,32}$/;

const failure = (message, statusCode, details) => {
  const error = new Error(message);
  error.statusCode = statusCode;
  if (details) error.details = details;
  return error;
};

// MAIN HANDLER
const requestCaptureHandler = async (req, res) => {
  try {
    const url = process.env.PI_CAPTURE_URL;
    if (!url) {
      // Return 503 (Service Unavailable) status code
      throw failure("PI_CAPTURE_URL is not set in the backend's .env", 503);
    }

    const zoneId = ZONE_PATTERN.test(req.body?.zone_id || "") ? req.body.zone_id : "z1";

    let response;
    try {
      response = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-API-Key": process.env.INGEST_API_KEY || "" },
        body: JSON.stringify({ zone_id: zoneId, requested_at: new Date().toISOString() }),
        signal: AbortSignal.timeout(PI_TIMEOUT_MS),
      });
    } catch (error) {
      // e.g. "no answer within 10 s", "ECONNREFUSED" (nothing listening on that port), "EHOSTUNREACH" (wrong IP)
      const reason =
        error.name === "TimeoutError"
          ? `no answer within ${PI_TIMEOUT_MS / 1000} s`
          : error.cause?.code || error.message;
      // Return 502 (Bad Gateway) status code: the backend is fine, the Pi couldn't be reached
      throw failure(`Couldn't reach the Pi (${reason})`, 502);
    }

    const body = await response.json().catch(() => ({}));
    if (response.status === 409) {
      // Return 409 (Conflict) status code: the Pi says a capture is already running
      throw failure("The Pi is already taking a capture, try again in a moment", 409);
    }
    if (!response.ok) {
      throw failure(`The Pi refused the capture request (HTTP ${response.status})`, 502, { pi: body });
    }

    // If the Pi accepted
    // Return 202 (Accepted) status code: the capture will arrive later through /api/captures
    res.status(202).json({ ok: true, message: "Capture requested", zone_id: zoneId, pi: body });
  } catch (error) {
    errorHandler(res, error);
  }
};

module.exports = requestCaptureHandler;
