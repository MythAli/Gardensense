/*
A short summary strip of the plant's latest state: the overall verdict (plant health from RGB + NDRE, combined
with soil moisture) and the reasons behind it, the two soil sensor readings, and the latest result of each
analysis (RGB, NDRE from the NIR + red edge images, and thermal). Anything without data shows "NA".
*/

// CSS IMPORTS
import classes from "./StatusStrip.module.css";

// The only status values with their own color, anything else is styled as "no data"
const STATUSES = ["healthy", "warning", "alert"];
const statusOf = (value) => (STATUSES.includes(value) ? value : "none");

// MAIN COMPONENT
const StatusStrip = ({ plant }) => {
  const { soilMoisturePct, soilTempC, cameraAnalysis, ndre, verdict } =
    plant || {};

  const hasMoisture = soilMoisturePct !== null && soilMoisturePct !== undefined;
  const hasTemp = soilTempC !== null && soilTempC !== undefined;
  const hasPct = verdict?.pct !== null && verdict?.pct !== undefined;

  // One chip per analysis, NDRE replaces the separate NIR and red edge results
  const results = [
    { name: "RGB", result: cameraAnalysis?.rgb },
    { name: "NDRE", result: ndre },
    { name: "Thermal", result: cameraAnalysis?.thermal },
  ];

  return (
    <div className={classes.strip}>
      {/* The overall verdict */}
      <div>
        <p className={classes.sectionLabel}>Overall Health</p>
        <div className={`${classes.verdict} ${classes[`status_${statusOf(verdict?.status)}`]}`}>
          <span className={classes.verdictLabel}>{verdict?.label || "NA"}</span>
          {hasPct && <span className={classes.verdictPct}>{verdict.pct}%</span>}
          {verdict?.reasons?.length > 0 && (
            <ul className={classes.reasons}>
              {verdict.reasons.map((reason) => (
                <li key={reason}>{reason}</li>
              ))}
            </ul>
          )}
        </div>
      </div>

      {/* The 2 soil sensors */}
      <div>
        <p className={classes.sectionLabel}>Sensors</p>
        <div className={classes.sensorGrid}>
          <div className={classes.sensorBox}>
            <span className={classes.sensorTitle}>Soil Moisture</span>
            <span className={classes.sensorValue}>
              {hasMoisture ? `${soilMoisturePct}%` : "NA"}
            </span>
          </div>
          <div className={classes.sensorBox}>
            <span className={classes.sensorTitle}>Soil Temp</span>
            <span className={classes.sensorValue}>
              {hasTemp ? `${soilTempC}°C` : "NA"}
            </span>
          </div>
        </div>
      </div>

      {/* The latest result of each analysis */}
      <div>
        <p className={classes.sectionLabel}>Image Analysis</p>
        <div className={classes.cameraGrid}>
          {results.map(({ name, result }) => (
            <div
              key={name}
              className={`${classes.cameraChip} ${classes[`chip_${statusOf(result?.status)}`]}`}
            >
              <span className={classes.cameraName}>{name}</span>
              <span className={classes.cameraResult}>{result?.label || "NA"}</span>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
};

export default StatusStrip;
