/**
 * Real reader worker on synthetic frames only. No app login or camera permission.
 * With a local dev server, run node tests/reading-lab/reader-vision-browser.mjs.
 */
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { chromium } from "@playwright/test";

const origin = new URL(process.env.VIREAD_LAB_ORIGIN || "http://localhost:3000")
  .origin;
assert(["127.0.0.1", "localhost", "[::1]"].includes(new URL(origin).hostname));
const root = "/reading-comfort/v1/";
const workerUrl = new URL(root + "comfort-vision-worker.mjs?v=17", origin);
const expected = [
  "comfort-vision-worker.mjs",
  "vision_bundle.mjs",
  "face_landmarker_reader.task",
  "wasm/vision_wasm_module_internal.js",
  "wasm/vision_wasm_module_internal.wasm",
].sort();
const extra = Number(process.env.VIREAD_VISION_DELAY_MS || 0);
const repeats = Number(process.env.VIREAD_VISION_RUNS || 1);
assert(Number.isInteger(repeats) && repeats >= 1 && repeats <= 30);
assert(Number.isInteger(extra) && extra >= 0 && extra <= 2000);
const browser = await chromium.launch({ headless: true });
try {
  // A stale install, an offline miss or a damaged model must fail before
  // the host can ask for a camera. Exercise the real browser integrity checks.
  const failureCases = [
    { file: "face_landmarker_reader.task", status: 404 },
    { file: "face_landmarker_reader.task", status: 200 },
    { file: "wasm/vision_wasm_module_internal.wasm", status: 200 },
  ];
  for (let i = 0; i < repeats + failureCases.length; i++) {
    const fault = failureCases[i - repeats];
    const context = await browser.newContext({
      permissions: [],
      serviceWorkers: "block",
    });
    const received = [],
      errors = [];
    const page = await context.newPage();
    // Supply an empty same-origin host. Only the real five local assets may load.
    await context.route("**/*", async (route) => {
      const req = route.request();
      const url = new URL(req.url());
      if (req.url() === origin + "/worker-test" && req.isNavigationRequest())
        return route.fulfill({
          contentType: "text/html",
          body: "<!doctype html><title>Local vision test</title>",
        });
      const file = url.pathname.slice(root.length);
      if (
        url.origin !== origin ||
        !url.pathname.startsWith(root) ||
        !expected.includes(file) ||
        url.search !==
          (file === "comfort-vision-worker.mjs" ? workerUrl.search : "") ||
        req.method() !== "GET" ||
        req.postData() !== null
      ) {
        errors.push("Unexpected network request");
        return route.abort();
      }
      received.push(file);
      if (fault?.file === file)
        return route.fulfill({
          status: fault.status,
          contentType: file.endsWith(".wasm")
            ? "application/wasm"
            : "application/octet-stream",
          body: "synthetic damaged resource",
        });
      if (extra && !fault) await delay(extra);
      return route.continue();
    });
    page.on("pageerror", () => errors.push("Page script error"));
    page.on("console", (msg) => {
      if (/content security policy/i.test(msg.text())) errors.push("CSP");
    });
    await page.goto(origin + "/worker-test");
    const response = page.waitForResponse(workerUrl.href);
    const result = await page.evaluate(async (url) => {
      const start = performance.now();
      const worker = new Worker(url, {
        credentials: "omit",
        type: "module",
      });
      const samples = [];
      let loadedMs = 0;
      return new Promise((resolve) => {
        const timer = setTimeout(() => done("timeout"), 20_000);
        function done(reason) {
          clearTimeout(timer);
          worker.terminate();
          resolve({ reason, loadedMs, samples });
        }
        function draw() {
          const canvas = new OffscreenCanvas(320, 240);
          const c = canvas.getContext("2d");
          c.fillStyle = ["#000", "#aaa", "#fff"][samples.length];
          c.fillRect(0, 0, 320, 240);
          const frame = canvas.transferToImageBitmap();
          worker.postMessage(
            { type: "frame", frame, time: 400 * (samples.length + 1) },
            [frame],
          );
        }
        worker.onmessage = ({ data }) => {
          if (data.type === "ready") {
            loadedMs = Math.round(performance.now() - start);
            draw();
          } else if (data.type === "sample") {
            samples.push(data.sample);
            if (samples.length === 3) done("ok");
            else draw();
          } else done(data.type === "unavailable" ? "unavailable" : "error");
        };
        worker.onerror = () => done("worker error");
      });
    }, workerUrl.href);
    const headers = (await response).headers();
    assert.equal(headers["cross-origin-resource-policy"], "same-origin");
    assert.match(
      headers["content-security-policy"],
      /default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; connect-src 'self'; worker-src 'none'/,
    );
    if (fault) {
      assert.equal(result.reason, "unavailable");
      assert.equal(result.loadedMs, 0);
      assert.deepEqual(result.samples, []);
      assert(received.includes(fault.file));
      assert(!received.includes("wasm/vision_wasm_module_internal.js"));
      assert.deepEqual(errors, []);
      console.log(JSON.stringify({ ...fault, result: result.reason }));
      await context.close();
      continue;
    }
    assert.equal(result.reason, "ok");
    assert.deepEqual(result.samples, [
      { kind: "lighting" },
      { kind: "missing" },
      { kind: "lighting" },
    ]);
    assert.deepEqual(received.sort(), expected);
    assert.deepEqual(errors, []);
    console.log(
      JSON.stringify({
        run: i + 1,
        delayPerResourceMs: extra,
        loadedMs: result.loadedMs,
        localRequests: received.length,
      }),
    );
    await context.close();
  }
} finally {
  await browser.close();
}
