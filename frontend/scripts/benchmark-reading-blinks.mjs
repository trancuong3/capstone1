// Called from scripts/benchmark_viread_blinks.py with the public archive only.
// Python holds the annotations. The actual detector receives pixels and time,
// with no access to the network, camera, identity or answer labels.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { stripTypeScriptTypes } from "node:module";
import { createInterface } from "node:readline";
import { chromium } from "@playwright/test";
import {
  START_COMFORT_EDGE,
  nextComfortEdge,
} from "../lib/reading-lab/comfort-frame-size.ts";

const revision = "92abc50fe359f1232eff725b9b7822d62dc551d7";
const [split, edgeText, archive] = process.argv.slice(2);
const edge = Number(edgeText);
const baseline = process.argv.includes("--baseline");
const adaptive = process.argv.includes("--adaptive");
const smallFace = process.argv.includes("--small-face");
const offset = Number(process.argv[process.argv.indexOf("--small-face") + 1]);
assert.ok(!smallFace || (adaptive && [0, 60_000].includes(offset)));
assert.ok(!adaptive || (!baseline && edge === START_COMFORT_EDGE));
assert(
  ["first", "second", "smoke"].includes(split) &&
    [320, 384, 448, 640].includes(edge),
);
assert.equal(
  archive,
  "856cb82f3437f3c0d94633027cb74cf74186920ca5926aeebb630d715eba9295",
);
const hash = (s) => createHash("sha256").update(s).digest("hex");
const source = async (name) => {
  const p = "frontend/lib/reading-lab/" + name;
  return (
    baseline
      ? execFileSync("git", ["show", revision + ":" + p], { encoding: "utf8" })
      : await readFile(p, "utf8")
  ).replaceAll("\r\n", "\n");
};
const moduleName = "comfort-vision-worker.mjs";
const modelName = baseline
  ? "face_landmarker.task"
  : "face_landmarker_reader.task";
const assets = [
  moduleName,
  "vision_bundle.mjs",
  modelName,
  "wasm/vision_wasm_module_internal.js",
  "wasm/vision_wasm_module_internal.wasm",
];
const vision = await source(moduleName);
const controller = await source("comfort-monitor.ts");
const monitorLib = stripTypeScriptTypes(controller);
const { ComfortMonitor, COMFORT_HOLD_MS } = await import(
  "data:text/javascript;base64," + Buffer.from(monitorLib).toString("base64")
);
const origin = "http://127.0.0.1:18973";
const url = new URL("../public/reading-comfort/v1/", import.meta.url);
// Run prepare-reading-lab-vision.mjs --reader --baseline before benchmarking
// the earlier commit. Its worker checks the original full bundle's integrity.
const model = await readFile(
  new URL(
    modelName,
    baseline
      ? new URL("../../.cache/reading-research/lab-assets/", import.meta.url)
      : url,
  ),
);
const browser = await chromium.launch({ headless: true });
function metrics() {
  return {
    frames: 0,
    visible: 0,
    compared: 0,
    usable: 0,
    limited: 0,
    eyeComparisons: 0,
    calibrating: 0,
    hidden: 0,
    hiddenAccepted: 0,
    blink: 0,
    bothClosed: 0,
    narrowDuringBlink: 0,
    narrowDuringClosed: 0,
    criticalScaleError: 0,
    criticalRollError: 0,
    firstMs: null,
    recalibrations: 0,
    notes: 0,
    kinds: {},
    prompts: { near: 0, narrow: 0, tilted: 0, lowered: 0 },
    scaleErrors: [],
    tiltErrors: [],
    duration: [],
  };
}
function summary(m) {
  const { scaleErrors, tiltErrors, duration, ...out } = m;
  const pct = (v) => {
    if (!v.length) return null;
    v.sort((a, b) => a - b);
    return {
      p50: +v[Math.ceil(v.length * 0.5) - 1].toFixed(2),
      p95: +v[Math.ceil(v.length * 0.95) - 1].toFixed(2),
    };
  };
  return {
    ...out,
    spanAbsolutePct: pct(scaleErrors),
    rollAbsoluteDegrees: pct(tiltErrors),
    detectMs: pct(duration),
  };
}
try {
  const context = await browser.newContext({
    permissions: [],
    serviceWorkers: "block",
  });
  const page = await context.newPage();
  const calls = [],
    unexpected = [];
  await context.route("**/*", async (route) => {
    const request = route.request();
    const u = new URL(request.url());
    if (
      request.method() === "GET" &&
      u.origin === origin &&
      !u.search &&
      !request.postData()
    ) {
      if (request.isNavigationRequest() && u.pathname === "/")
        return route.fulfill({
          contentType: "text/html",
          body: "<!doctype html><title>Offline check</title>",
        });
      const name = u.pathname.slice(1);
      if (assets.includes(name)) {
        calls.push(name);
        return route.fulfill({
          body:
            name === moduleName
              ? vision
              : name === modelName
                ? model
                : await readFile(new URL(name, url)),
          contentType: name.endsWith(".wasm")
            ? "application/wasm"
            : name.endsWith(".task")
              ? "application/octet-stream"
              : "text/javascript",
        });
      }
    }
    unexpected.push("network");
    return route.abort();
  });
  page.on("pageerror", () => unexpected.push("pageerror"));
  await page.goto(origin);
  const all = metrics();
  const rows = [];
  let current, stats, monitor, lastStatus;
  let requested = edge,
    reduced = 0;
  for await (const line of createInterface({
    input: process.stdin,
    crlfDelay: Infinity,
  })) {
    const r = JSON.parse(line);
    if (r.clip !== current) {
      if (current) console.error("Completed video", current, stats.frames);
      current = r.clip;
      requested = edge;
      stats = metrics();
      rows.push({ clip: current, stats });
      lastStatus = null;
      monitor = new ComfortMonitor(() => {
        stats.notes++;
        all.notes++;
      });
      await page.evaluate(async () => {
        window.worker?.terminate();
        const worker = new Worker("/comfort-vision-worker.mjs", {
          type: "module",
          credentials: "omit",
        });
        window.worker = worker;
        window.receive = () =>
          new Promise((resolve, reject) => {
            const t = setTimeout(
              () => reject(Error("Detector timeout")),
              20000,
            );
            worker.onerror = () => {
              clearTimeout(t);
              reject(Error("Worker failed"));
            };
            worker.onmessage = ({ data }) => {
              clearTimeout(t);
              if (data.type === "unavailable") reject(Error("Unavailable"));
              else resolve(data);
            };
          });
        if ((await window.receive()).type !== "ready")
          throw Error("Detector failed");
      });
    }
    const { sample, ms } = await page.evaluate(
      async ({ image, time, target }) => {
        // Avoid registering thousands of temporary data URLs in the image cache.
        const bytes = Uint8Array.from(atob(image), (c) => c.charCodeAt(0));
        const png = new Blob([bytes], { type: "image/png" });
        const bitmap = target
          ? await createImageBitmap(png, {
              resizeWidth: target,
              resizeHeight: (target * 3) / 4,
            })
          : await createImageBitmap(png);
        const start = performance.now();
        const received = window.receive();
        window.worker.postMessage({ type: "frame", frame: bitmap, time }, [
          bitmap,
        ]);
        const message = await received;
        return { sample: message.sample, ms: performance.now() - start };
      },
      { image: r.image, time: r.t, target: requested < edge ? requested : 0 },
    );
    if (requested < edge) reduced++;
    if (adaptive) requested = nextComfortEdge(requested, sample);
    // Match the live feed. A repeated picture remains in the denominator,
    // but cannot confirm a pose or interrupt an existing observation.
    const repeated = sample.kind === "missing" && sample.unchanged === true;
    const status = repeated ? null : monitor.observe(sample, r.t);
    const usable = [
      "near",
      "narrow",
      "tilted",
      "lowered",
      "rest",
      "ready",
      "limited",
    ].includes(status);
    const eyes = !baseline && !repeated && monitor.preview(sample, status).eyes;
    for (const m of [all, stats]) {
      m.frames++;
      m.duration.push(ms);
      m.kinds[sample.kind] = (m.kinds[sample.kind] ?? 0) + 1;
      if (usable && m.firstMs === null && m !== all) m.firstMs = r.t;
      if (status === "calibrating") {
        m.calibrating++;
        if (lastStatus && lastStatus !== "calibrating") m.recalibrations++;
      }
      if (status !== lastStatus && Object.hasOwn(m.prompts, status)) {
        m.prompts[status]++;
        if (smallFace && m !== all) m.firstPromptMs ??= r.t;
      }
      if (r.blink) m.blink++;
      if (r.closed) m.bothClosed++;
      if (status === "narrow" && r.blink) m.narrowDuringBlink++;
      if (status === "narrow" && r.closed) m.narrowDuringClosed++;
      if (!r.visible) {
        m.hidden++;
        if (sample.kind === "face" || sample.kind === "partial")
          m.hiddenAccepted++;
      } else {
        m.visible++;
        if (usable) m.usable++;
        if (status === "limited") m.limited++;
        if (eyes && eyes !== "angle") m.eyeComparisons++;
        if (sample.kind === "face") {
          m.compared++;
          const err = Math.abs(sample.scale / r.scale - 1) * 100;
          const roll = Math.abs(sample.tilt - r.tilt);
          m.scaleErrors.push(err);
          m.tiltErrors.push(roll);
          if (err >= 24) m.criticalScaleError++;
          if (roll >= 14) m.criticalRollError++;
        }
      }
    }
    if (!repeated) lastStatus = status;
  }
  assert.deepEqual(unexpected, []);
  const clips = split === "smoke" ? 1 : 4;
  let motion;
  if (smallFace) {
    assert.equal(rows.length, clips * 5);
    const held = rows.filter((r) => r.clip.endsWith("-held"));
    assert.equal(held.length, clips);
    const prompts = (r) =>
      Object.values(r.stats.prompts).reduce((a, b) => a + b, 0);
    motion = {
      startMs: offset,
      initialEyeSpanPx: 26,
      sustained: held.length,
      correct: held.filter(
        (r) =>
          r.stats.prompts.near === 1 &&
          prompts(r) === 1 &&
          r.stats.firstPromptMs >= 5200 + COMFORT_HOLD_MS,
      ).length,
      early: held.filter((r) => r.stats.firstPromptMs < 5200 + COMFORT_HOLD_MS)
        .length,
      controls: rows.length - held.length,
      controlsWithPrompt: rows.filter(
        (r) => !held.includes(r) && prompts(r) > 0,
      ).length,
    };
  } else assert.equal(rows.length, clips);
  for (const name of assets) assert(calls.includes(name));
  delete all.firstMs;
  console.log(
    JSON.stringify({
      archive,
      split,
      edge,
      motion,
      ...(adaptive
        ? {
            adaptive: true,
            reduced,
            sizePolicy: hash(await source("comfort-frame-size.ts")),
          }
        : {}),
      revision: baseline ? revision : "candidate",
      browser: browser.version(),
      detector: hash(vision),
      controller: hash(controller),
      unexpectedRequests: unexpected.length,
      combined: summary(all),
      videos: rows.map(({ clip, stats }) => ({ clip, ...summary(stats) })),
    }),
  );
} finally {
  await browser.close();
}
