/* The main backend express server file, responsible for:
    - Setting up the express server.
    - Attaching all available routes.
    - Launching the server to accept requests at a given port number.
*/

// IMPORTS
const express = require("express"); // The main library used for API routing and server management
const cors = require("cors"); // Library used for allowing browser communication with express server
const fs = require("fs");
const ingestRouter = require("./ingestRoutes"); // Importing the routes the Raspberry Pi sends data to
const plantsRouter = require("./plantsRoutes"); // Importing the routes the dashboard reads data from
const { CAPTURES_DIR } = require("./helpers/constants");
const { stopWorker } = require("./services/analyzeCapture"); // The Python analysis worker
require("dotenv").config(); // For allowing access to environment variables

// Staring our express app
const app = express();
const port = process.env.PORT; // Extracting port number from ".env" file

// Make sure the folder for capture images exists
fs.mkdirSync(CAPTURES_DIR, { recursive: true });

// Injecting cors
app.use(
  cors({
    origin: "http://localhost:3000", // Giving access to the browser at this URL
    allowedHeaders: ["Content-Type", "Authorization"], // The only headers allowed
  }),
);

app.use(express.json({ limit: "1mb" })); // To be able to read the JSON data being sent by requests

app.use("/captures", express.static(CAPTURES_DIR)); // Serve the stored capture images to the dashboard
app.use("/api", ingestRouter); // Use "/api" route for the Pi's data routes (/api/telemetry, /api/captures)
app.use("/api/plants", plantsRouter); // Use "/api/plants" route for the dashboard's data routes

// Optional response to verify server communication
app.get("/", (req, res) => {
  res.json("GardenSense backend is running!");
});

// Run the application on this specific port
app.listen(port, () => {
  console.log(`Server running at port http://localhost:${port}`); // Log to the console the full server URL
});

// Stop the Python analysis worker together with the server
const shutdown = () => {
  stopWorker();
  process.exit(0);
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
