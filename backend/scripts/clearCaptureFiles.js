/* Deletes the image files left behind by test uploads, to run after resetting the database (db/reset_demo.sql):
    - every file in inference/crops/ (the SAM3 leaf crops)
    - every folder starting with "2026" in the captures folder (storage/captures/, or CAPTURES_DIR in ".env")
    The demo image folders (demo-*) are kept, the demo data still uses them.

    Usage (from the backend folder):
      node scripts/clearCaptureFiles.js          lists what will be deleted and asks first
      node scripts/clearCaptureFiles.js --yes    deletes without asking */

// GENERAL IMPORTS
const fs = require("fs");
const path = require("path");
const readline = require("readline");

// HELPERS
const { CAPTURES_DIR } = require("../helpers/constants.js");

const CROPS_DIR = path.join(__dirname, "..", "inference", "crops");

// The files directly inside a folder (an empty list if the folder doesn't exist)
const filesIn = (dir) =>
  fs.existsSync(dir)
    ? fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.isFile()).map((e) => path.join(dir, e.name))
    : [];

// The capture folders from test uploads ("20261204T161805Z" ...)
const captureFolders = (dir) =>
  fs.existsSync(dir)
    ? fs
        .readdirSync(dir, { withFileTypes: true })
        .filter((e) => e.isDirectory() && e.name.startsWith("2026"))
        .map((e) => path.join(dir, e.name))
    : [];

const ask = (question) =>
  new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    rl.question(question, (answer) => {
      rl.close();
      resolve(answer);
    });
  });

// MAIN
(async () => {
  const crops = filesIn(CROPS_DIR);
  const captures = captureFolders(CAPTURES_DIR);

  console.log(`Crop images:      ${crops.length} in ${CROPS_DIR}`);
  console.log(`Capture folders:  ${captures.length} in ${CAPTURES_DIR}`);

  if (crops.length === 0 && captures.length === 0) {
    console.log("Nothing to delete.");
    return;
  }

  if (!process.argv.includes("--yes")) {
    const answer = await ask("Delete them? (y/n) ");
    if (!/^y/i.test(answer.trim())) {
      console.log("Nothing deleted.");
      return;
    }
  }

  for (const file of crops) fs.rmSync(file, { force: true });
  for (const folder of captures) fs.rmSync(folder, { recursive: true, force: true });
  console.log(`Deleted ${crops.length} crop images and ${captures.length} capture folders.`);
})();
