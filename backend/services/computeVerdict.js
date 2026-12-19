/* Builds the dashboard's overall verdict for a plant: the plant health from the latest fused RGB + NDRE result
    (services/fusion.js), combined with the latest soil moisture and, when it's usable, the thermal leaf cooling.
    Whichever is worst decides the status, each takes points off a 100 score, and the reasons say why. Thermal
    only counts when the leaves stopped cooling, and it's skipped when the capture had no usable thermal result. Also formats the latest NDRE result for the dashboard.
    The limits and labels live in helpers/constants.js. */

// HELPERS
const { STATUSES, VERDICT_RULES } = require("../helpers/constants.js");

const rank = (status) => (status ? STATUSES.indexOf(status) : -1);

// The status and wording the soil moisture reading alone points to
const moistureCheck = (pct) => {
  const { alertBelow, warningBelow, warningAbove } = VERDICT_RULES.moisture;
  if (pct < alertBelow) return { status: "alert", label: "Water Stressed", note: "very dry" };
  if (pct < warningBelow) return { status: "warning", label: "Getting Dry", note: "getting dry" };
  if (pct > warningAbove) return { status: "warning", label: "Too Wet", note: "very wet" };
  return { status: "healthy", label: "Well Watered", note: null };
};

const hasValue = (value) => value !== null && value !== undefined;

// MAIN SERVICE
// fused: the "fused" object saved in analysis_results (or null when nothing has been analyzed yet)
const computeVerdict = ({ soilMoisturePct, fused }) => {
  const moisture = hasValue(soilMoisturePct) ? moistureCheck(soilMoisturePct) : null;
  const plant = fused ? VERDICT_RULES.plant[fused.status] || VERDICT_RULES.plant.unknown : null;
  const thermal = fused?.thermal ? VERDICT_RULES.thermal[fused.thermal.status] || null : null;

  if (!moisture && !plant) return { label: "NA", pct: null, status: "none", reasons: [] };

  // Reasons: the moisture reading, then the fusion's own explanations (not its raw "RGB: ..." lines)
  const reasons = [];
  if (moisture) {
    reasons.push(`Soil moisture ${soilMoisturePct}%${moisture.note ? `, ${moisture.note}` : ""}`);
  }
  if (thermal) {
    const dry = moisture && moisture.status !== "healthy" && soilMoisturePct < VERDICT_RULES.moisture.warningBelow;
    const delta = fused.thermal.deltaC;
    reasons.push(
      dry
        ? `Leaves not cooling (${delta > 0 ? "+" : ""}${delta.toFixed(1)}°C vs ref) and soil is dry: water stress`
        : `Leaves not cooling (${delta > 0 ? "+" : ""}${delta.toFixed(1)}°C vs ref)`,
    );
  }
  for (const reason of fused?.reasons || []) {
    if (!/^(RGB|Vigor):/.test(reason)) reasons.push(reason.charAt(0).toUpperCase() + reason.slice(1));
  }

  const moistureStatus = moisture?.status || null;
  const plantStatus = plant?.status || null;
  const thermalStatus = thermal?.status || null;

  // No usable status at all (e.g. no moisture reading and no plant detected)
  if (!moistureStatus && !plantStatus) {
    return { label: plant?.label || "NA", pct: null, status: "none", reasons: reasons.slice(0, 3) };
  }

  const worst = Math.max(rank(moistureStatus), rank(plantStatus), rank(thermalStatus));
  const status = STATUSES[worst];
  const penalty =
    (moistureStatus ? VERDICT_RULES.penalty[moistureStatus] : 0) +
    (plantStatus ? VERDICT_RULES.penalty[plantStatus] : 0) +
    (thermalStatus ? VERDICT_RULES.penalty[thermalStatus] : 0);

  // The label comes from whichever side is worst (moisture, then plant, then thermal on a tie);
  //    when everything is fine it's the plant's "Healthy"
  let label;
  if (rank(moistureStatus) === worst && rank(moistureStatus) > rank(plantStatus)) label = moisture.label;
  else if (plantStatus && rank(plantStatus) === worst) label = plant.label;
  else if (thermalStatus && rank(thermalStatus) === worst) label = thermal.label;
  else label = moisture?.label || plant.label; // Only moisture is known (the plant itself couldn't be assessed)

  return { label, pct: Math.max(0, 100 - penalty), status, reasons: reasons.slice(0, 3) };
};

// Formats an analysis_results row's NDRE part for the dashboard (null when the capture had no NDRE)
const VIGOR_TO_STATUS = { normal: "healthy", watch: "warning", alert: "alert" };

const formatNdre = (row) => {
  if (!row || (!row.vigor_status && !row.ndre_valid && row.ndre_median === null)) return null;
  if (!row.ndre_valid || row.ndre_median === null) {
    return { value: null, status: "none", label: "Unreliable capture", level: "invalid" };
  }
  const value = Math.round(row.ndre_median * 1000) / 1000;
  const level = row.vigor_status || "calibrating";
  const word = level === "calibrating" ? "building baseline" : level;
  const assessment = row.vigor?.assessment || {};
  return {
    value,
    level,
    status: VIGOR_TO_STATUS[level] || "none",
    label: `${value.toFixed(3)} · ${word}`,
    zScore: assessment.z_score ?? null,
    percentChange: assessment.percent_change ?? null,
  };
};

module.exports = computeVerdict;
module.exports.formatNdre = formatNdre;
