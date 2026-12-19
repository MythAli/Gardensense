/*
The "Capture now" button: asks the backend to have the Pi take a capture right away (POST /plants/capture), then
reloads the page's data every few seconds (the route loader) until the new capture shows up in the timeline and
has been analyzed. Gives up after 4 minutes. Used on demo day to switch plants and capture without waiting.
*/

// LIBRARY IMPORTS
import { useEffect, useRef, useState } from "react";
import { useRevalidator } from "react-router-dom";
import { MdCameraAlt } from "react-icons/md";

// HELPERS IMPORTS
import api from "../utils/api";

// CSS IMPORTS
import classes from "./CaptureButton.module.css";

const POLL_MS = 5000; // How often the page data is reloaded while waiting
const GIVE_UP_MS = 4 * 60 * 1000; // The Pi's capture + upload + analysis should be well under this
const DONE_SHOWN_MS = 8000; // How long "New capture added" stays before the button goes back to normal

// The line shown next to the button for each step
const MESSAGES = {
  requesting: "Asking the Pi to capture…",
  waiting: "Waiting for the new capture…",
  analyzing: "Capture received, analyzing…",
  done: "New capture added",
};

// MAIN COMPONENT
const CaptureButton = ({ zoneId = "z1", latestCapturedAt = null, latestAnalyzed = false }) => {
  const revalidator = useRevalidator();
  const revalidatorRef = useRef(revalidator); // Always the current one, without restarting the timer below
  revalidatorRef.current = revalidator;

  const [step, setStep] = useState("idle"); // idle | requesting | waiting | analyzing | done | error
  const [error, setError] = useState("");
  const startRef = useRef({ before: null, startedAt: 0 }); // The newest capture before the request, and when

  const busy = step === "requesting" || step === "waiting" || step === "analyzing";

  // While waiting, reload the page data every few seconds
  useEffect(() => {
    if (step !== "waiting" && step !== "analyzing") return undefined;
    const timer = setInterval(() => {
      if (Date.now() - startRef.current.startedAt > GIVE_UP_MS) {
        setError("No new capture arrived after 4 minutes, check the Pi");
        setStep("error");
        return;
      }
      if (revalidatorRef.current.state === "idle") revalidatorRef.current.revalidate();
    }, POLL_MS);
    return () => clearInterval(timer);
  }, [step]);

  // Each time new data arrives: has the new capture shown up, and has it been analyzed?
  useEffect(() => {
    const arrived = latestCapturedAt && latestCapturedAt !== startRef.current.before;
    if (step === "waiting" && arrived) setStep(latestAnalyzed ? "done" : "analyzing");
    else if (step === "analyzing" && latestAnalyzed) setStep("done");
  }, [step, latestCapturedAt, latestAnalyzed]);

  // "New capture added" goes away on its own
  useEffect(() => {
    if (step !== "done") return undefined;
    const timer = setTimeout(() => setStep("idle"), DONE_SHOWN_MS);
    return () => clearTimeout(timer);
  }, [step]);

  const requestCapture = async () => {
    setError("");
    setStep("requesting");
    try {
      await api.post("/plants/capture", { zone_id: zoneId });
      startRef.current = { before: latestCapturedAt, startedAt: Date.now() };
      setStep("waiting");
    } catch (err) {
      setError(err.response?.data?.error || "Can't reach the backend");
      setStep("error");
    }
  };

  const message = step === "error" ? error : MESSAGES[step];

  return (
    <div className={classes.wrap}>
      <button type="button" className={classes.button} onClick={requestCapture} disabled={busy}>
        <MdCameraAlt size={20} className={busy ? classes.pulse : undefined} />
        {busy ? "Capturing…" : "Capture now"}
      </button>
      {message && (
        <span className={`${classes.message} ${classes[`message_${step}`] || ""}`} role="status">
          {message}
        </span>
      )}
    </div>
  );
};

export default CaptureButton;
