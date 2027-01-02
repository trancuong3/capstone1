/**
 * Offline deterministic browser experiment. Run with Node 24 and the bundled
 * scikit-image astronaut.png or Matplotlib grace_hopper.jpg. Pin both hashes.
 * Add --edge 640 --adaptive --distance to exercise tiny faces, moving in
 * from a distance and a second reader at each edge. With --edge 960,
 * include even smaller faces and all four corners. Add --framing to
 * isolate high and low seating positions and two-person scenes. Use
 * --seated-motion to test sustained approaches from those positions, or
 * --lateral for side seats, brief movement, obstructions and a second reader.
 * These synthetic scenes cannot establish physical distances or health conditions.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { chromium } from "@playwright/test";
import {
  ComfortMonitor,
  COMFORT_HOLD_MS,
} from "../lib/reading-lab/comfort-monitor.ts";
import {
  MAX_COMFORT_EDGE,
  START_COMFORT_EDGE,
  nextComfortEdge,
} from "../lib/reading-lab/comfort-frame-size.ts";

const hash = (input) => createHash("sha256").update(input).digest("hex");
assert(process.argv[2], "Pass the path to astronaut.png or grace_hopper.jpg");
const portrait = await readFile(process.argv[2]);
const glasses =
  hash(portrait) ===
  "a8ca6d734765703b09728ab47fe59f473d93ae3967fc24c7c0288c3c7adb7130";
assert(
  glasses ||
    hash(portrait) ===
      "88431cd9653ccd539741b555fb0a46b61558b301d4110412b5bc28b5e3ea6cb5",
  "Only the public calibration images are allowed.",
);
const assets = [
  "comfort-vision-worker.mjs",
  "vision_bundle.mjs",
  "face_landmarker_reader.task",
  "wasm/vision_wasm_module_internal.js",
  "wasm/vision_wasm_module_internal.wasm",
];
const root = new URL("../public/reading-comfort/v1/", import.meta.url);
const worker = await readFile(new URL(assets[0], root));
assert.equal(
  hash(worker),
  hash(
    await readFile(
      new URL("../lib/reading-lab/comfort-vision-worker.mjs", import.meta.url),
    ),
  ),
  "Run npm run comfort:prepare first",
);
const origin = "http://127.0.0.1:3807";
const framing = process.argv.includes("--framing");
const seatedMotion = process.argv.includes("--seated-motion");
const lateral = process.argv.includes("--lateral");
assert(
  [framing, seatedMotion, lateral].filter(Boolean).length <= 1,
  "Select one seating suite",
);
// Fractions of the original image, not the detection window. The inner
// positions cross the detector's middle crop as the reader moves closer.
const sideSeats = {
  approachLeft: 0.26,
  approachRight: 0.74,
  approachInnerLeft: 0.31,
  approachInnerRight: 0.69,
  tiltLeft: 0.26,
  tiltRight: 0.74,
  briefApproach: 0.26,
  shiftRight: 0.74,
  covered: 0.26,
  oneCovered: 0.74,
  pairSides: 0.26,
  pairMiddle: 0.74,
};
const challengeFrames = framing ? 6 : Math.ceil(COMFORT_HOLD_MS / 400) + 5;
const target = {
  near: "near",
  veryNear: "near",
  roll: "tilted",
  approachFromFar: "near",
  tiltFromFar: "tilted",
  approachHigh: "near",
  approachLow: "near",
  tiltHigh: "tilted",
  tiltLow: "tilted",
  approachLeft: "near",
  approachRight: "near",
  approachInnerLeft: "near",
  approachInnerRight: "near",
  tiltLeft: "tilted",
  tiltRight: "tilted",
};
const standard = [
  "seated",
  "near",
  "veryNear",
  "roll",
  "shift",
  "croppedChin",
  "startClose",
  "lamp",
  "backlight",
  "covered",
  "oneCovered",
  "two",
  "dark",
  "page",
  "far",
  "approachFromFar",
  "tiltFromFar",
  "verticalShift",
  "shortApproach",
  "interrupted",
  "leaving",
];
const edgeArg = process.argv.indexOf("--edge");
const edge = edgeArg < 0 ? 320 : Number(process.argv[edgeArg + 1]);
const adaptive = process.argv.includes("--adaptive");
const distance = process.argv.includes("--distance");
if (framing || seatedMotion || lateral)
  assert.ok(distance, "Choose --distance for seat tests");
const detail = distance && edge === MAX_COMFORT_EDGE;
if (distance)
  assert.ok(
    adaptive && (edge === START_COMFORT_EDGE || detail),
    "Use --edge 640 or 960 with --adaptive",
  );
const scenarios = lateral
  ? Object.keys(sideSeats)
  : framing
    ? ["highSeat", "lowSeat", "pairVertical", "pairHighLeft", "pairLowRight"]
    : seatedMotion
      ? ["approachHigh", "approachLow", "tiltHigh", "tiltLow"]
      : distance
        ? [
            "far",
            "offset",
            "approachFromFar",
            "tiltFromFar",
            "oneCovered",
            "covered",
            "pairRight",
            "pairLeft",
            "pairAbove",
            "pairBelow",
            ...(detail
              ? [
                  "pairNorthLeft",
                  "pairNorthRight",
                  "pairSouthLeft",
                  "pairSouthRight",
                ]
              : []),
          ]
        : standard;
assert.ok([320, 384, 640, 960, 1280].includes(edge), "Unknown sensor size");
assert.ok(
  adaptive || edge <= MAX_COMFORT_EDGE,
  "Use --adaptive for larger sources",
);
const sizes = [
  [edge, (edge * 3) / 4],
  [(edge * 3) / 4, edge],
  [edge, (edge * 9) / 16],
  [(edge * 9) / 16, edge],
];
const browser = await chromium.launch({ headless: true });
try {
  const context = await browser.newContext({
    permissions: [],
    serviceWorkers: "block",
  });
  const page = await context.newPage();
  if (adaptive) await page.exposeFunction("chooseFrameEdge", nextComfortEdge);
  const requests = [],
    errors = [];
  await context.route("**/*", async (route) => {
    const req = route.request();
    if (req.url() === origin + "/" && req.isNavigationRequest())
      return route.fulfill({
        contentType: "text/html",
        body: "<!doctype html><title>Optics test</title>",
      });
    const url = new URL(req.url()),
      file = url.pathname.slice(1);
    if (
      url.origin !== origin ||
      req.method() !== "GET" ||
      req.postData() !== null ||
      url.search ||
      !assets.includes(file)
    ) {
      errors.push("Unexpected network request");
      return route.abort();
    }
    requests.push(file);
    const body = await readFile(new URL(file, root));
    return route.fulfill({
      body,
      contentType: file.endsWith(".wasm")
        ? "application/wasm"
        : file.endsWith(".task")
          ? "application/octet-stream"
          : "text/javascript",
    });
  });
  page.on("pageerror", () => errors.push("Page error"));
  await page.goto(origin);
  const data = await page.evaluate(
    async ({
      encoded,
      sizes,
      scenarios,
      seats,
      glasses,
      distance,
      adaptive,
      startEdge,
      detail,
      challengeFrames,
    }) => {
      const image = new Image();
      image.src =
        (glasses ? "data:image/jpeg;base64," : "data:image/png;base64,") +
        encoded;
      await image.decode();
      const canvas = document.createElement("canvas");
      const ctx = canvas.getContext("2d", { alpha: false });
      const w = new Worker("/comfort-vision-worker.mjs", {
        type: "module",
        credentials: "omit",
      });
      function next() {
        return new Promise((resolve, reject) => {
          const timer = setTimeout(
            () => reject(new Error("Vision timed out")),
            20_000,
          );
          w.onmessage = ({ data }) => {
            clearTimeout(timer);
            if (data.type === "unavailable")
              reject(new Error("Vision unavailable"));
            else resolve(data);
          };
          w.onerror = () => {
            clearTimeout(timer);
            reject(new Error("Worker failed"));
          };
        });
      }
      const start = performance.now();
      const ready = await next();
      if (ready.type !== "ready") throw Error("Worker did not start.");
      const loadedMs = Math.round(performance.now() - start);
      const rows = [];
      let now = 0;
      try {
        for (const [width, height] of sizes) {
          canvas.width = width;
          canvas.height = height;
          for (const scene of scenarios) {
            const samples = [];
            let requested = startEdge;
            for (let n = -9; n < challengeFrames; n++) {
              let mode = n < 0 && scene !== "startClose" ? "seated" : scene;
              if (mode === "startClose") mode = "veryNear";
              if (scene === "far" || (scene.endsWith("FromFar") && n < 0))
                mode = "far";
              if (distance && n < 0)
                mode =
                  scene === "offset" || scene.endsWith("Seat") ? scene : "far";
              if (scene.endsWith("High") || scene.endsWith("Low")) {
                if (n < 0) mode = "far";
                else
                  mode = scene.startsWith("tilt")
                    ? "tiltFromFar"
                    : "approachFromFar";
              }
              if (mode === "shortApproach") mode = n < 27 ? "near" : "seated";
              if (mode === "interrupted") mode = n === 8 ? "two" : "near";
              if (mode === "leaving") mode = n < 5 ? "near" : "page";
              if (seats && n >= 0) {
                if (scene.startsWith("approach")) mode = "approachFromFar";
                if (scene.startsWith("tilt")) mode = "tiltFromFar";
                if (scene === "briefApproach")
                  mode = n < 15 ? "approachFromFar" : "far";
                if (scene === "shiftRight") mode = "far";
              }
              const k = Math.min(width / 320, height / 240);
              const seat =
                seats && (scene !== "shiftRight" || n >= 0)
                  ? seats[scene]
                  : undefined;
              const x =
                width *
                  (seat ??
                    (mode === "shift"
                      ? 0.32
                      : mode === "offset"
                        ? 0.38
                        : 0.5)) +
                ((n % 5) - 2) * 0.38;
              const y =
                height *
                  (mode === "croppedChin"
                    ? 0.83
                    : mode === "verticalShift"
                      ? 0.62
                      : scene.endsWith("High") ||
                          mode === "highSeat" ||
                          mode === "pairVertical" ||
                          mode === "pairHighLeft"
                        ? 0.22
                        : scene.endsWith("Low") ||
                            mode === "lowSeat" ||
                            mode === "pairLowRight"
                          ? 0.76
                          : 0.48) +
                ((n % 3) - 1) * 0.5;
              const scale = distance
                ? Math.max(width, height) /
                  (mode === "approachFromFar"
                    ? detail
                      ? 820
                      : 640
                    : detail
                      ? 1475
                      : 1100)
                : (k * 320) /
                  (mode === "near"
                    ? 179
                    : mode === "veryNear"
                      ? 142
                      : mode === "far" || mode === "tiltFromFar"
                        ? 480
                        : mode === "approachFromFar"
                          ? 300
                          : 240);
              ctx.fillStyle = mode === "backlight" ? "#fff" : "#999";
              ctx.fillRect(0, 0, width, height);
              if (mode.startsWith("pair")) {
                // Clip the two portraits separately. Drawing one whole photo
                // over another can hide the first face behind its background.
                const draw = (cx, cy) => {
                  ctx.save();
                  ctx.translate(cx, cy);
                  ctx.scale(scale, scale);
                  if (glasses)
                    ctx.drawImage(image, 136, 98, 252, 258, -63, -56, 126, 129);
                  else
                    ctx.drawImage(image, 161, 57, 126, 129, -63, -56, 126, 129);
                  ctx.restore();
                };
                draw(x, y);
                draw(
                  width *
                    (mode === "pairSides"
                      ? 0.74
                      : mode.endsWith("Left")
                        ? 0.18
                        : mode.endsWith("Right")
                          ? 0.82
                          : 0.5),
                  height *
                    (mode === "pairAbove" || mode.startsWith("pairNorth")
                      ? 0.17
                      : mode === "pairBelow" ||
                          mode.startsWith("pairSouth") ||
                          mode === "pairVertical"
                        ? 0.82
                        : 0.48),
                );
              } else if (mode === "two") {
                // Keep the pair moving slightly, just like the solo scenes.
                // A bit-identical still would exercise the frozen-feed guard
                // instead of checking both faces on every frame.
                const unit = Math.min(width * 0.47, height * 0.72);
                for (const center of [0.26, 0.74])
                  ctx.drawImage(
                    image,
                    glasses ? 52 : 120,
                    glasses ? 8 : 12,
                    glasses ? 420 : 210,
                    glasses ? 480 : 240,
                    width * center - unit / 2 + (n % 3),
                    (height - (unit * 8) / 7) / 2 + (n % 5) - 2,
                    unit,
                    (unit * 8) / 7,
                  );
              } else if (mode === "page") {
                ctx.fillStyle = "#fffbed";
                ctx.fillRect(0, 0, width, height);
                ctx.fillStyle = "#182523";
                ctx.font = "19px Arial";
                for (let i = 1; i <= 6; i++)
                  ctx.fillText("Nắng ấm trên đồi.", 10 + (n % 3), 32 * i);
              } else {
                ctx.save();
                ctx.translate(x, y);
                ctx.rotate(
                  (((mode === "roll" || mode === "tiltFromFar" ? 18 : 0) +
                    Math.sin(n) * 0.36) *
                    Math.PI) /
                    180,
                );
                ctx.scale(scale, scale);
                // Fix an equivalent image scale and eye line, not a face label.
                if (glasses) ctx.drawImage(image, -131, -105, 256, 300);
                else ctx.drawImage(image, -224, -113);
                if (mode === "covered" || mode === "oneCovered") {
                  ctx.fillStyle = "#46322c";
                  ctx.fillRect(-54, -27, mode === "covered" ? 108 : 54, 38);
                }
                ctx.restore();
              }
              if (mode === "backlight") {
                ctx.fillStyle = "#fff";
                ctx.fillRect(0, 0, x - 84 * k, height);
                ctx.fillRect(x + 84 * k, 0, width, height);
                ctx.fillStyle = "rgba(0,0,0,.86)";
                ctx.fillRect(x - 84 * k, 0, 168 * k, height);
              } else if (mode === "dark" || mode === "lamp") {
                ctx.fillStyle =
                  mode === "dark" ? "rgba(0,0,0,.94)" : "rgba(0,0,0,.54)";
                ctx.fillRect(0, 0, width, height);
              }
              const factor = Math.min(1, requested / Math.max(width, height));
              const frame = adaptive
                ? await createImageBitmap(canvas, {
                    resizeWidth: Math.round(width * factor),
                    resizeHeight: Math.round(height * factor),
                  })
                : await createImageBitmap(canvas);
              const pixels = frame.width * frame.height;
              const response = next(),
                begin = performance.now();
              w.postMessage({ type: "frame", frame, time: (now += 400) }, [
                frame,
              ]);
              const { sample } = await response;
              samples.push({
                n,
                sample,
                ms: performance.now() - begin,
                pixels,
                requested,
              });
              if (adaptive)
                requested = await window.chooseFrameEdge(requested, sample);
            }
            rows.push({ width, height, scene, samples });
          }
        }
      } finally {
        w.terminate();
      }
      return { loadedMs, rows };
    },
    {
      encoded: portrait.toString("base64"),
      sizes,
      scenarios,
      seats: lateral ? sideSeats : null,
      glasses,
      distance,
      adaptive,
      startEdge: START_COMFORT_EDGE,
      detail,
      challengeFrames,
    },
  );
  assert.deepEqual(errors, []);
  assert.deepEqual(requests.sort(), assets.sort());
  const elapsed = [];
  const results = data.rows.map(({ width, height, scene, samples }) => {
    const monitor = new ComfortMonitor();
    const kinds = {};
    let calibrated = false,
      prompt = null,
      firstMs = null;
    for (const { n, sample, ms } of samples) {
      const status =
        sample.kind === "missing" && sample.unchanged
          ? null
          : monitor.observe(sample, n * 400);
      if (n < 0) {
        if (status === "ready" || status === "limited") calibrated = true;
        continue;
      }
      elapsed.push(ms);
      kinds[sample.kind] = (kinds[sample.kind] ?? 0) + 1;
      if (
        ["near", "tilted", "lowered", "narrow"].includes(status) &&
        prompt === null
      ) {
        prompt = status;
        firstMs = n * 400;
      }
    }
    return {
      width,
      height,
      scene,
      kinds,
      calibrated,
      prompt,
      firstMs,
      expected: target[scene] ?? null,
    };
  });
  elapsed.sort((a, b) => a - b);
  const percentile = (q) =>
    Math.round(elapsed[Math.ceil(q * elapsed.length) - 1] * 10) / 10;
  const positives = results.filter((r) => r.expected);
  const controls = results.filter((r) => !r.expected);
  const summary = {
    browser: browser.version(),
    edge,
    distance,
    framing,
    seatedMotion,
    lateral,
    adaptive,
    framesAtLowerLimit: data.rows
      .flatMap((r) => r.samples)
      .filter((s) => s.requested === 320).length,
    pixels: data.rows
      .flatMap((r) => r.samples)
      .reduce((sum, s) => sum + s.pixels, 0),
    fixture: hash(portrait),
    worker: hash(worker),
    requests: requests.length,
    loadedMs: data.loadedMs,
    frames: results.length * (challengeFrames + 9),
    challengeFrames: elapsed.length,
    p50Ms: percentile(0.5),
    p95Ms: percentile(0.95),
    trials: results.length,
    calibrated: results.filter((r) => r.calibrated).length,
    positiveTrials: positives.length,
    correctPrompt: positives.filter((r) => r.expected === r.prompt).length,
    controlTrials: controls.length,
    unexpectedPrompt: controls.filter((r) => r.prompt !== null).length,
  };
  console.log(JSON.stringify({ summary, results }, null, 2));
  assert.equal(results.length, sizes.length * scenarios.length);
  // An older checkout can generate the same comparison report even if
  // it missed a prompt. Privacy and asset checks always run.
  for (const r of process.argv.includes("--report-only") ? [] : results) {
    const trial = `${r.scene} ${r.width}×${r.height}`;
    assert.equal(r.prompt, r.expected, trial);
    if (distance) {
      assert.equal(r.calibrated, true, trial);
      if (r.scene.startsWith("pair")) {
        if (detail) {
          // On tiny faces, uncertainty may also result in no observation.
          // It must never yield a usable single-reader measurement.
          assert.equal(
            (r.kinds.multiple ?? 0) + (r.kinds.missing ?? 0),
            challengeFrames,
            trial,
          );
        } else assert.equal(r.kinds.multiple, challengeFrames, trial);
      }
      if (r.scene === "far" || r.scene === "offset" || r.scene.endsWith("Seat"))
        assert.equal(r.kinds.partial, challengeFrames, trial);
    }
    if (r.expected) {
      assert.equal(r.calibrated, true, trial);
      assert.ok(r.firstMs >= COMFORT_HOLD_MS, trial);
    }
    const invalid = {
      covered: "missing",
      oneCovered: "missing",
      two: "multiple",
      backlight: "lighting",
      dark: "lighting",
    }[r.scene];
    if (invalid) assert.equal(r.kinds[invalid], challengeFrames, trial);
  }
} finally {
  await browser.close();
}
