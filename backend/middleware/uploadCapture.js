/* A middleware method for reading the multipart capture upload from the Pi. The files are kept in memory
    (so their checksums can be verified BEFORE anything is saved to disk) and handed to the route handler
    as "req.files", with the text fields in "req.body". */

// GENERAL IMPORTS
const multer = require("multer"); // For reading multipart/form-data requests

// HELPERS
const errorHandler = require("../helpers/errorHandler");

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 25 * 1024 * 1024, files: 8 }, // 25 MB per file, 8 files per capture
}).array("files");

const uploadCapture = (req, res, next) => {
  upload(req, res, (error) => {
    if (error) {
      error.statusCode = 400; // Return 400 (Bad Request) status code
      return errorHandler(res, error);
    }
    next();
  });
};

module.exports = uploadCapture;
