"""Converts a NIR or red-edge .tif band image (e.g. from the A&M dataset) into the PNG the backend expects,
without losing its precision, and prints what the image contains so the NDRE settings can be checked.

Usage (with the virtualenv active):
    python scripts/tifToPng.py <input.tif> <output.png>

    e.g.  python scripts/tifToPng.py ~/Downloads/cotton_nir.tif  20261102T180000Z/plant_NIR.png
          python scripts/tifToPng.py ~/Downloads/cotton_re.tif   20261102T180000Z/plant_rededge.png

- 16-bit images stay 16-bit and 8-bit images stay 8-bit (the raw values are kept exactly).
- Float images (usually reflectance already, 0 to 1) are stored as 16-bit, scaled so 1.0 = 65535, which
  vigor.py reads back as the same 0 to 1 values.
- Multi-band images keep only the first band (a warning is printed).
"""

import sys

import numpy as np
from PIL import Image


def convert(source, destination):
    """Converts one band image and checks the saved PNG holds exactly the converted values. Returns True on success."""
    arr = np.array(Image.open(source))
    print(f"{source}: shape {arr.shape}, type {arr.dtype}, min {arr.min()}, max {arr.max()}")

    if arr.ndim == 3:
        print(f"  Warning: {arr.shape[2]} bands found, keeping only the first one")
        arr = arr[..., 0]

    if np.issubdtype(arr.dtype, np.floating):
        finite = arr[np.isfinite(arr)]
        peak = float(finite.max()) if finite.size else 0.0
        if peak > 1.5:
            print(f"  Warning: float values go up to {peak:.2f}, so they are not 0-1 reflectance;"
                  " they are clipped to 0-65535 as raw counts")
            out = np.clip(np.nan_to_num(arr), 0, 65535).round().astype(np.uint16)
        else:
            out = (np.clip(np.nan_to_num(arr), 0, 1) * 65535).round().astype(np.uint16)
            print("  Float reflectance (0-1): stored as 16-bit, 1.0 = 65535")
    elif arr.dtype == np.uint8:
        out = arr
        print("  Warning: 8-bit data, NDRE will be coarse (vigor.py also warns about this)")
    else:
        if int(arr.max()) > 65535 or int(arr.min()) < 0:
            print("  Error: values don't fit in 16 bits, this image needs a different conversion")
            return False
        out = arr.astype(np.uint16)
        if int(arr.max()) <= 4095:
            print("  Values never exceed 4095: probably 12-bit data stored in 16 bits "
                  '(consider "fullScale": 4095 in the zone\'s vigor settings)')

    Image.fromarray(out).save(destination)
    check = np.array(Image.open(destination))
    if not np.array_equal(check, out):
        print(f"  Error: {destination} doesn't match the converted values")
        return False
    print(f"  Saved {destination}: shape {check.shape}, type {check.dtype}, min {check.min()}, max {check.max()}")
    return True


def main():
    if len(sys.argv) != 3:
        sys.exit("Usage: python scripts/tifToPng.py <input.tif> <output.png>")
    if not convert(sys.argv[1], sys.argv[2]):
        sys.exit(1)


if __name__ == "__main__":
    main()
