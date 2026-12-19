/* Fuses one capture's RGB result (plant type + disease) and NDRE result (vigor compared to the plant's own
    baseline) into a single plant-health status, with the reasons behind it. Written in the other thread,
    unchanged apart from these comments:
      - RGB healthy + NDRE dropping        -> early_stress       (stress before it's visible)
      - RGB problem + NDRE dropping        -> problem_confirmed
      - RGB problem + NDRE stable/missing  -> problem_unconfirmed
      - RGB unsure                         -> uncertain
      - RGB no leaves found                -> no_plant */

const DROPPING = new Set(["watch", "alert"]);
const SEVERITY = { normal: "none", watch: "moderate", alert: "high" };

function vigorLevel(vigor) {
  if (!vigor) return "missing";
  if (!vigor.valid) return "invalid";
  return (vigor.assessment && vigor.assessment.status) || "invalid";
}

function vigorSummary(vigor, level) {
  if (!vigor || !vigor.valid) return null;
  const assessment = vigor.assessment || {};
  const ndre = vigor.indices && vigor.indices.ndre ? vigor.indices.ndre.median : null;
  return {
    status: level,
    ndre,
    zScore: assessment.z_score ?? null,
    percentChange: assessment.percent_change ?? null,
  };
}

function fuse(rgb, vigor) {
  const rgbStatus = rgb ? rgb.status : "missing";
  const level = vigorLevel(vigor);
  const dropping = DROPPING.has(level);
  const reasons = [];
  const label = rgb && rgb.prediction ? rgb.prediction.label : null;
  let status;
  let needsReview = false;

  if (rgb) reasons.push(`RGB: ${rgbStatus}${label ? ` (${label})` : ""}`);
  if (vigor) reasons.push(`Vigor: ${level}`);

  const noVigorNote = () => {
    if (level === "calibrating") reasons.push("vigor is still building its baseline");
    else if (level === "invalid") reasons.push("the vigor capture was rejected as unreliable");
    else if (level === "missing") reasons.push("no vigor reading in this analysis");
  };

  if (rgbStatus === "no_plant_detected") {
    status = "no_plant";
    needsReview = true;
  } else if (rgbStatus === "healthy") {
    if (dropping) {
      status = "early_stress";
      needsReview = true;
      reasons.push("RGB sees no problem, but vigor is below the plant's own baseline");
    } else {
      status = "healthy";
      needsReview = Boolean(rgb.needs_review);
      if (level !== "normal") noVigorNote();
    }
  } else if (rgbStatus === "needs_attention") {
    if (dropping) {
      status = "problem_confirmed";
      reasons.push("RGB flags a problem and vigor is dropping");
    } else {
      status = "problem_unconfirmed";
      needsReview = true;
      if (level === "normal") reasons.push("RGB flags a problem but vigor is stable");
      else noVigorNote();
    }
  } else if (rgbStatus === "uncertain") {
    status = "uncertain";
    needsReview = true;
    if (level === "alert") reasons.push("vigor alert while RGB is unsure");
  } else if (dropping) {
    status = "early_stress";
    needsReview = true;
    reasons.push("vigor only: no RGB result in this analysis");
  } else if (level === "normal") {
    status = "healthy";
    reasons.push("vigor only: no RGB result in this analysis");
  } else {
    status = "unknown";
    needsReview = true;
    noVigorNote();
  }

  return {
    status,
    needsReview,
    severity: SEVERITY[level] || null,
    reasons,
    rgb: rgb ? { status: rgbStatus, label, confidence: rgb.prediction ? rgb.prediction.confidence : null } : null,
    vigor: vigorSummary(vigor, level),
  };
}

module.exports = { fuse, vigorLevel };
