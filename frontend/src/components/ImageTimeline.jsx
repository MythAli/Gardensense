/*
Shows the last 6 captures (whenever they happened, each column labeled with how long ago it was taken) for each
of the 4 camera modalities, laid out as a row-per-camera grid so it's easy to scan how each modality's
read on the plant changed over the window - similar in spirit to the VIS/NIR/HyperNIR row
layout used in published hyperspectral plant-imaging figures. A slot with no capture (or an
image that can't be loaded) shows an empty box with "NA". Clicking an image opens it full size (ImageViewer).
*/

// LIBRARY IMPORTS
import { useState } from "react";

// COMPONENT IMPORTS
import ImageViewer from "./ImageViewer";

// CSS IMPORTS
import classes from "./ImageTimeline.module.css";

// Camera keys in fixed row order, with a short row label
const CAMERAS = [
  { key: "rgb", label: "RGB" },
  { key: "nir", label: "NIR" },
  { key: "redEdge", label: "Red Edge" },
  { key: "thermal", label: "Thermal" },
];

// A SINGLE FRAME OF THE TIMELINE
const Frame = ({ frame, alt, onOpen }) => {
  const [failed, setFailed] = useState(false); // If the image file can't be loaded
  const status = frame?.status || "none";

  return (
    <div
      className={[classes.frame, classes[`frame_${status}`]]
        .filter(Boolean)
        .join(" ")}
    >
      {frame?.url && !failed ? (
        <button
          type="button"
          className={classes.imageButton}
          onClick={() => onOpen({ url: frame.url, alt, caption: `${alt} · ${frame.label || "NA"}` })}
          aria-label={`Open ${alt}`}
        >
          <img src={frame.url} alt={alt} onError={() => setFailed(true)} />
        </button>
      ) : (
        <div className={classes.frameEmpty} />
      )}
      <span className={classes.frameCaption}>{frame?.label || "NA"}</span>
    </div>
  );
};

// MAIN COMPONENT
const ImageTimeline = ({ timestamps = [], images = {} }) => {
  const [openImage, setOpenImage] = useState(null); // The image shown full size, if any

  return (
    <div className={classes.scroll}>
      <ImageViewer image={openImage} onClose={() => setOpenImage(null)} />

      <div className={classes.timeline}>
        {/* Header row: blank corner + one time label per column */}
        <div className={classes.headerRow}>
          <span className={classes.rowLabel} />
          {timestamps.map((t, i) => (
            <span key={i} className={classes.timeLabel}>
              {t}
            </span>
          ))}
        </div>

        {/* One row per camera modality */}
        {CAMERAS.map(({ key, label }) => (
          <div key={key} className={classes.row}>
            <span className={classes.rowLabel}>{label}</span>
            {timestamps.map((t, i) => (
              <Frame
                key={i}
                frame={images[key]?.[i]}
                alt={`${label} capture at ${t}`}
                onOpen={setOpenImage}
              />
            ))}
          </div>
        ))}
      </div>
    </div>
  );
};

export default ImageTimeline;
