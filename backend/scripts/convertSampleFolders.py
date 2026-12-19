"""Converts the NIR and red-edge .tif images in every sample capture folder into the PNGs the backend expects
(plant_NIR.tif -> plant_NIR.png, plant_rededge.tif -> plant_rededge.png), keeping their precision, and deletes
each .tif once its PNG has been saved and checked. Uses the same conversion as scripts/tifToPng.py.

Usage (with the virtualenv active, from the backend folder):
    python scripts/convertSampleFolders.py <parent folder>            converts, then deletes the .tif files
    python scripts/convertSampleFolders.py <parent folder> --keep     converts, keeps the .tif files

    <parent folder> is the folder that holds the capture folders (20261102T180000Z, 20261102T180001Z, ...).
    Any subfolder with plant_NIR.tif or plant_rededge.tif in it is converted (.tiff works too).
"""

import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from tifToPng import convert  # noqa: E402

BANDS = ("plant_NIR", "plant_rededge")


def find_tif(folder, band):
    for name in os.listdir(folder):
        stem, ext = os.path.splitext(name)
        if stem == band and ext.lower() in (".tif", ".tiff"):
            return os.path.join(folder, name)
    return None


def main():
    args = [a for a in sys.argv[1:] if a != "--keep"]
    keep = "--keep" in sys.argv
    if len(args) != 1 or not os.path.isdir(args[0]):
        sys.exit("Usage: python scripts/convertSampleFolders.py <parent folder> [--keep]")
    parent = args[0]

    folders = sorted(
        os.path.join(parent, name) for name in os.listdir(parent) if os.path.isdir(os.path.join(parent, name))
    )
    converted, failed, deleted = 0, 0, 0

    for folder in folders:
        tifs = {band: find_tif(folder, band) for band in BANDS}
        if not any(tifs.values()):
            continue
        print(f"\n=== {os.path.basename(folder)} ===")
        for band, tif in tifs.items():
            if not tif:
                print(f"  Missing {band}.tif in this folder")
                failed += 1
                continue
            if convert(tif, os.path.join(folder, f"{band}.png")):
                converted += 1
                if not keep:
                    os.remove(tif)
                    deleted += 1
                    print(f"  Deleted {os.path.basename(tif)}")
            else:
                failed += 1
                print(f"  Kept {os.path.basename(tif)} (conversion failed)")

    print(f"\nConverted {converted}, failed {failed}, deleted {deleted} .tif files")
    if converted == 0 and failed == 0:
        print("No plant_NIR.tif or plant_rededge.tif found in any subfolder of", parent)
    sys.exit(1 if failed else 0)


if __name__ == "__main__":
    main()
