/*
A full-screen image viewer: shows one image in a square in the middle of the page (the full height of the window,
or its full width on a narrow screen) over a dimmed background, with the image's caption along the bottom.
Closes with the back arrow, a click on the dimmed background, or the Escape key.
*/

// LIBRARY IMPORTS
import { useEffect } from "react";
import { createPortal } from "react-dom";
import { MdArrowBack } from "react-icons/md";

// CSS IMPORTS
import classes from "./ImageViewer.module.css";

// MAIN COMPONENT
const ImageViewer = ({ image, onClose }) => {
  // Escape closes the viewer, and the page behind it doesn't scroll while it's open
  useEffect(() => {
    if (!image) return undefined;
    const onKey = (event) => {
      if (event.key === "Escape") onClose();
    };
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    window.addEventListener("keydown", onKey);
    return () => {
      document.body.style.overflow = previousOverflow;
      window.removeEventListener("keydown", onKey);
    };
  }, [image, onClose]);

  if (!image) return null;

  // Rendered at the end of <body>, so nothing on the page can clip or cover it
  return createPortal(
    <div className={classes.backdrop} onClick={onClose} role="dialog" aria-modal="true" aria-label={image.alt}>
      {/* Clicks inside the square don't close it, only the dimmed background does */}
      <div className={classes.square} onClick={(event) => event.stopPropagation()}>
        <button className={classes.back} onClick={onClose} aria-label="Close image" autoFocus>
          <MdArrowBack size={28} />
        </button>
        <img className={classes.image} src={image.url} alt={image.alt} />
        {image.caption && <p className={classes.caption}>{image.caption}</p>}
      </div>
    </div>,
    document.body,
  );
};

export default ImageViewer;
