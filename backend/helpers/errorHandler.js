/* A method dedicated to sit in the error catch block of all routes. It captures and formats any error,
    then send a response back and log it to the console. */

const errorHandler = (res, error) => {
  // Color escape sequences
  const red = "\x1b[31m";
  const yellow = "\x1b[33m";
  const reset = "\x1b[0m";

  // An error without a status code was not thrown on purpose (database down, a bug, etc.)
  const statusCode = error.statusCode || 500;

  // If something unexpected failed
  if (statusCode === 500) {
    console.error(red + "Internal Server Error: " + error.message + reset);

    // Return 500 (Internal Server Error) status code
    return res.status(500).json({
      ok: false,
      error: "Internal Server Error",
    });
  }
  // If validation error, return messages array alongside the error
  else if (statusCode === 400) {
    console.error(yellow + error.message + reset);
    return res.status(400).json({
      ok: false,
      error: "Bad Request: Invalid or missing request data.",
      messages: error.messages || [error.message],
    });
  }
  // Return custom errors (any extra fields in "details" are sent along, like the checksums)
  else {
    console.error(yellow + error.message + reset);
    return res.status(statusCode).json({
      ok: false,
      error: error.message || "Something went wrong!",
      ...(error.details || {}),
    });
  }
};

module.exports = errorHandler;
