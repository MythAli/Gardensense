/*
The Home page, and the only page: the monitored plant's status strip (overall verdict, sensor readings, and the
latest RGB / NDRE / thermal results), the last 6 captures from all 4 cameras (labeled with how long ago each was
taken), and the soil moisture, soil temp and NDRE at each of those captures.
*/

// LIBRARY IMPORTS
import { useLoaderData } from "react-router-dom";

// COMPONENT IMPORTS
import StatusStrip from "../components/StatusStrip";
import ImageTimeline from "../components/ImageTimeline";
import SensorChart from "../components/SensorChart";
import CaptureButton from "../components/CaptureButton";

// HELPERS IMPORTS
import api from "../utils/api";

// CSS IMPORTS
import classes from "./Home.module.css";

// The one zone being monitored (the backend itself still supports more zones)
const PLANT_ID = 1;
const ZONE_ID = "z1"; // The same zone, as the Pi names it (sent with "Capture now")

// Used while there is no history to show (backend down, or no data yet) so the layout stays intact
const DEFAULT_TIMESTAMPS = Array(6).fill("—");

// MAIN COMPONENT
const HomePage = () => {
  const { plant, history, error } = useLoaderData(); // Extracting loader data

  const zoneName = history?.zoneName || plant?.zoneName || "Zone 1";
  const nickname = history?.nickname || plant?.nickname;
  const timestamps = history?.timestamps || DEFAULT_TIMESTAMPS;
  const images = history?.images || {};
  const sensors = history?.sensors || { soilMoisturePct: [], soilTempC: [], ndre: [] };

  // The newest capture (the last column), so "Capture now" can tell when a new one has arrived and been analyzed
  const lastColumn = timestamps.length - 1;
  const latestCapturedAt = history?.capturedAt?.[lastColumn] || null;
  const latestAnalyzed = Object.values(images).some(
    (frames) => frames?.[lastColumn]?.url && frames[lastColumn].label !== "Not analyzed",
  );

  return (
    <div className={classes.page}>
      <div className={classes.header}>
        <div>
          <p className={classes.eyebrow}>GardenSense Monitor</p>
          <p className={classes.title}>
            {zoneName}
            {nickname && <span className={classes.nickname}> "{nickname}"</span>}
          </p>
        </div>
        <CaptureButton zoneId={ZONE_ID} latestCapturedAt={latestCapturedAt} latestAnalyzed={latestAnalyzed} />
      </div>

      {error && (
        <p className={classes.message}>Can't reach the backend right now.</p>
      )}

      <StatusStrip plant={plant} />

      <p className={classes.sectionTitle}>Latest Captures</p>
      <div className={classes.timelineWrap}>
        <ImageTimeline timestamps={timestamps} images={images} />
      </div>

      <p className={classes.sectionTitle}>Trends (at each capture)</p>
      <div className={classes.chartsGrid}>
        <SensorChart
          title="Soil Moisture"
          unit="%"
          data={sensors.soilMoisturePct}
          timestamps={timestamps}
          color="rgb(94, 201, 133)"
        />
        <SensorChart
          title="Soil Temp"
          unit="°C"
          data={sensors.soilTempC}
          timestamps={timestamps}
          color="rgb(255, 159, 28)"
        />
        <SensorChart
          title="NDRE (plant vigor)"
          unit=""
          data={sensors.ndre}
          timestamps={timestamps}
          color="rgb(169, 144, 251)"
        />
      </div>
    </div>
  );
};

export default HomePage;

// PAGE LOADER: RUNS BEFORE THE PAGE OPENS TO LOAD DATA
export const loader = async () => {
  // Both requests run together, and each one can fail without taking the other down
  const [latestResult, historyResult] = await Promise.allSettled([
    api.get(`/plants/latest`), // The latest readings + analysis, used for the status strip
    api.get(`/plants/${PLANT_ID}/history`), // The last 2 hours of images and sensor data
  ]);

  const plants =
    latestResult.status === "fulfilled"
      ? latestResult.value?.data?.plants || []
      : [];

  return {
    plant: plants.find((p) => p.id === PLANT_ID) || null,
    history:
      historyResult.status === "fulfilled"
        ? historyResult.value?.data?.history || null
        : null,
    // Only an error if the backend couldn't be reached at all
    error:
      latestResult.status === "rejected" && historyResult.status === "rejected",
  };
};
