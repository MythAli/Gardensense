/* Starts the Python analysis worker (inference/gardensense_worker.py) once and keeps it running, so the heavy
    models (TFLite classifier, SAM3 cropping) are loaded one time instead of on every capture. Requests and
    replies travel as one JSON object per line over the worker's stdin/stdout, matched by an id.
    - If the worker crashes, every waiting request fails, and the next request starts a fresh worker.
    - Each request has a timeout, so a stuck worker can't hold up the backend forever.
    - The worker's own logs (stderr) show up in the backend's console, minus TensorFlow's startup info lines. */

// GENERAL IMPORTS
const { spawn } = require("child_process");
const readline = require("readline");

// TensorFlow's harmless startup messages, hidden from the console (everything else the worker prints still shows)
const NOISE = [
  /cpu_feature_guard/, // "This TensorFlow binary is optimized to use available CPU instructions..."
  /rebuild TensorFlow with the appropriate compiler flags/, // ...and the second line of that message
  /Created TensorFlow Lite XNNPACK delegate/,
];

// MAIN CLIENT
class GardenSenseClient {
  constructor({ python = "python3", script = "gardensense_worker.py", cwd = process.cwd(), args = [], timeoutMs = 120000 } = {}) {
    this.python = python;
    this.script = script;
    this.cwd = cwd;
    this.args = args;
    this.timeoutMs = timeoutMs;
    this.child = null;
    this.pending = new Map(); // Request id -> the promise waiting for its reply
    this.nextId = 1;
    this.readyPromise = null;
  }

  // Starts the worker if it isn't running, resolves once it reports { "ready": true }
  start() {
    if (this.readyPromise) return this.readyPromise;

    const child = spawn(this.python, [this.script, ...this.args], {
      cwd: this.cwd,
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env, TF_CPP_MIN_LOG_LEVEL: "2" }, // TensorFlow: warnings and errors only, no info lines
    });
    this.child = child;

    // The worker's logs, passed on to the backend's console without the TensorFlow noise
    readline.createInterface({ input: child.stderr }).on("line", (line) => {
      if (!NOISE.some((pattern) => pattern.test(line))) process.stderr.write(`${line}\n`);
    });

    this.readyPromise = new Promise((resolve, reject) => {
      const lines = readline.createInterface({ input: child.stdout });
      lines.on("line", (line) => {
        let message;
        try {
          message = JSON.parse(line);
        } catch {
          return; // Not part of the protocol
        }
        if (message.ready) {
          resolve();
          return;
        }
        const entry = this.pending.get(message.id);
        if (!entry) return;
        this.pending.delete(message.id);
        clearTimeout(entry.timer);
        if (message.ok) entry.resolve(message.result);
        else entry.reject(new Error(message.error));
      });

      // The worker failed to start or died: fail its waiting requests, the next request starts a new one
      const fail = (error) => {
        reject(error);
        this.failAll(error, child);
        if (this.child === child) {
          this.child = null;
          this.readyPromise = null;
        }
      };
      child.on("error", fail);
      child.on("exit", (code) => fail(new Error(`gardensense worker exited with code ${code}`)));
      child.stdin.on("error", fail);
    });

    return this.readyPromise;
  }

  // Sends one request and resolves with the worker's result
  async request(type, payload = {}, { timeoutMs = this.timeoutMs } = {}) {
    await this.start();
    if (!this.child || !this.child.stdin.writable) {
      this.child = null;
      this.readyPromise = null;
      await this.start();
    }
    const child = this.child;
    return new Promise((resolve, reject) => {
      const id = String(this.nextId++);
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`gardensense ${type} request timed out`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer, child });
      child.stdin.write(JSON.stringify({ ...payload, id, type }) + "\n", (error) => {
        if (!error) return;
        clearTimeout(timer);
        this.pending.delete(id);
        reject(error);
      });
    });
  }

  // RGB: plant type + disease
  classify({ image, species = null, zone = null }, options) {
    return this.request("classify", { image, species, zone }, options);
  }

  // NIR + red edge: NDRE vigor
  vigor(params, options) {
    return this.request("vigor", params, options);
  }

  // Thermal: leaf temperature compared with the taped reference
  thermal(params, options) {
    return this.request("thermal", params, options);
  }

  // A brightened 8-bit copy of a NIR or red-edge frame, only for the dashboard
  preview(params, options) {
    return this.request("preview", params, options);
  }

  capabilities() {
    return this.request("capabilities");
  }

  ping() {
    return this.request("ping");
  }

  failAll(error, child) {
    for (const [id, entry] of this.pending) {
      if (child && entry.child !== child) continue;
      clearTimeout(entry.timer);
      entry.reject(error);
      this.pending.delete(id);
    }
  }

  stop() {
    if (this.child) this.child.kill();
  }
}

module.exports = GardenSenseClient;
