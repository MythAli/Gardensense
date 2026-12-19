/* Fills storage/captures with sample images for the demo capture rows created by db/seed_demo.sql
    (folders named "demo-z<zone>-<slot>", one image per camera type in each).

    Run it from the backend folder:   node scripts/generateDemoImages.js

    - With no setup it generates labeled placeholder images (zone, camera type, and how long ago), which
      makes it easy to check that the right image shows up in the right place on the dashboard.
    - To use real sample photos instead, drop PNG files into these folders and run it again:
          scripts/demo-images/rgb/       scripts/demo-images/nir/
          scripts/demo-images/redEdge/   scripts/demo-images/thermal/
      Any camera type with PNGs in its folder uses them (cycling through the files), the others stay
      placeholders. */

// GENERAL IMPORTS
const fs = require("fs");
const path = require("path");
const zlib = require("zlib"); // For compressing the PNG data (no image library needed)

// HELPERS
const { CAPTURES_DIR, MODALITY_FILES } = require("../helpers/constants.js");

const ZONES = [1]; // The single monitored plant
const SLOTS = 6; // Matches the 6 captures per zone created by seed_demo.sql
const WIDTH = 320;
const HEIGHT = 240;
const SAMPLES_DIR = path.join(__dirname, "demo-images");
const SHORT_NAME = { rgb: "RGB", nir: "NIR", redEdge: "RE", thermal: "TH" };

// A tiny 3x5 pixel font, only the characters the placeholder labels use
const FONT = {
  0: ["111", "101", "101", "101", "111"],
  1: ["010", "110", "010", "010", "111"],
  2: ["111", "001", "111", "100", "111"],
  3: ["111", "001", "111", "001", "111"],
  4: ["101", "101", "111", "001", "001"],
  5: ["111", "100", "111", "001", "111"],
  6: ["111", "100", "111", "101", "111"],
  7: ["111", "001", "001", "001", "001"],
  8: ["111", "101", "111", "101", "111"],
  9: ["111", "101", "111", "001", "111"],
  Z: ["111", "001", "010", "100", "111"],
  R: ["110", "101", "110", "101", "101"],
  G: ["111", "100", "101", "101", "111"],
  B: ["110", "101", "110", "101", "110"],
  N: ["101", "111", "111", "111", "101"],
  I: ["111", "010", "010", "010", "111"],
  E: ["111", "100", "110", "100", "111"],
  T: ["111", "010", "010", "010", "010"],
  H: ["101", "101", "111", "101", "101"],
  M: ["101", "111", "111", "101", "101"],
  "-": ["000", "000", "111", "000", "000"],
  " ": ["000", "000", "000", "000", "000"],
};

// The background colors for each camera type, u and v go from 0 to 1 across the image
const BACKGROUNDS = {
  rgb: (u, v) => [40 + 50 * v, 110 + 70 * u, 55 + 25 * v],
  nir: (u, v) => {
    const g = 90 + 120 * u * (1 - 0.4 * v);
    return [g, g, g];
  },
  redEdge: (u, v) => [120 + 100 * u, 55 + 50 * v, 50],
  thermal: (u, v) => {
    const heat = Math.max(0, 1 - Math.hypot(u - 0.5, v - 0.5) * 1.6);
    return [60 + 195 * heat, 20 + 160 * heat * heat, 110 - 90 * heat];
  },
};

// PNG ENCODING
const crcTable = new Uint32Array(256).map((_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});

const crc32 = (buffer) => {
  let c = 0xffffffff;
  for (const byte of buffer) c = crcTable[(c ^ byte) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
};

const pngChunk = (type, data) => {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([length, body, crc]);
};

const encodePng = (width, height, rgb) => {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8; // 8 bits per channel
  header[9] = 2; // RGB color

  // Each row starts with a filter byte (0 = none)
  const rowBytes = width * 3;
  const raw = Buffer.alloc((rowBytes + 1) * height);
  for (let y = 0; y < height; y++) {
    rgb.copy(raw, y * (rowBytes + 1) + 1, y * rowBytes, (y + 1) * rowBytes);
  }

  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk("IHDR", header),
    pngChunk("IDAT", zlib.deflateSync(raw)),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
};

// PLACEHOLDER IMAGE DRAWING
const fillRect = (rgb, x, y, w, h, color) => {
  for (let yy = y; yy < y + h; yy++) {
    for (let xx = x; xx < x + w; xx++) {
      if (xx < 0 || yy < 0 || xx >= WIDTH || yy >= HEIGHT) continue;
      const i = (yy * WIDTH + xx) * 3;
      rgb[i] = color[0];
      rgb[i + 1] = color[1];
      rgb[i + 2] = color[2];
    }
  }
};

const drawText = (rgb, text, x, y, scale) => {
  const textWidth = text.length * 4 * scale - scale;
  fillRect(rgb, x - 6, y - 6, textWidth + 12, 5 * scale + 12, [0, 0, 0]); // Dark box behind the text
  let cursor = x;
  for (const char of text) {
    const glyph = FONT[char] || FONT[" "];
    glyph.forEach((row, r) => {
      [...row].forEach((bit, c) => {
        if (bit === "1") fillRect(rgb, cursor + c * scale, y + r * scale, scale, scale, [255, 255, 255]);
      });
    });
    cursor += 4 * scale;
  }
};

const makePlaceholder = (modality, zone, slot) => {
  const rgb = Buffer.alloc(WIDTH * HEIGHT * 3);
  const shade = 0.75 + 0.05 * ((zone + slot) % 6); // So the frames of a row don't all look identical
  for (let y = 0; y < HEIGHT; y++) {
    for (let x = 0; x < WIDTH; x++) {
      const [r, g, b] = BACKGROUNDS[modality](x / WIDTH, y / HEIGHT);
      const i = (y * WIDTH + x) * 3;
      rgb[i] = Math.min(255, r * shade);
      rgb[i + 1] = Math.min(255, g * shade);
      rgb[i + 2] = Math.min(255, b * shade);
    }
  }
  drawText(rgb, `Z${zone} ${SHORT_NAME[modality]}`, 16, 16, 6);
  drawText(rgb, `-${slot * 20}M`, 16, 72, 6);
  return encodePng(WIDTH, HEIGHT, rgb);
};

// The real sample PNGs (if any) for a camera type
const loadSamples = (modality) => {
  const dir = path.join(SAMPLES_DIR, modality);
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter((name) => /\.png$/i.test(name))
    .sort()
    .map((name) => path.join(dir, name));
};

// MAIN
const samples = Object.fromEntries(Object.keys(MODALITY_FILES).map((m) => [m, loadSamples(m)]));
let written = 0;

for (const zone of ZONES) {
  for (let slot = 0; slot < SLOTS; slot++) {
    const folder = path.join(CAPTURES_DIR, `demo-z${zone}-${slot}`);
    fs.mkdirSync(folder, { recursive: true });

    for (const [modality, fileName] of Object.entries(MODALITY_FILES)) {
      const destination = path.join(folder, fileName);
      const pool = samples[modality];
      if (pool.length > 0) {
        fs.copyFileSync(pool[(zone * SLOTS + slot) % pool.length], destination);
      } else {
        fs.writeFileSync(destination, makePlaceholder(modality, zone, slot));
      }
      written++;
    }
  }
}

console.log(`Wrote ${written} images into ${CAPTURES_DIR}`);
for (const [modality, pool] of Object.entries(samples)) {
  console.log(`  ${modality.padEnd(8)} ${pool.length ? `${pool.length} sample PNG(s) from scripts/demo-images/${modality}` : "placeholders"}`);
}
