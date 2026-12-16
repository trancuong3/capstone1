// Optional browser parity check. Playwright fulfills every resource in memory,
// with no server, microphone or camera. Only Worker inference enters "ms".
import { readFile } from "node:fs/promises";
import { chromium } from "../../frontend/node_modules/playwright/index.mjs";

const worker = `
import { Rnnoise } from "./rnnoise.mjs";
import { denoiseClip, FRAME } from "./core.mjs";
const engine = await Rnnoise.load();
if (engine.frameSize !== FRAME) throw new Error("Unexpected frame size");
onmessage = ({ data }) => {
  const frameTimes = data.stats ? [] : undefined;
  const start = performance.now();
  const audio = denoiseClip(engine, data.source, frameTimes);
  const ms = performance.now() - start;
  postMessage({ audio, ms, frameTimes }, [audio.buffer]);
};
postMessage("ready");
`;

export async function chromiumEngine(cache) {
  const browser = await chromium.launch({ headless: true });
  try {
    const context = await browser.newContext({
      permissions: [],
      offline: true,
      serviceWorkers: "block",
    });
    const origin = "https://viread.invalid";
    const resources = new Map([
      ["/", "<!doctype html><title>Local RNNoise benchmark</title>"],
      ["/worker.mjs", worker],
      [
        "/core.mjs",
        await readFile(new URL("./rnnoise-web-core.mjs", import.meta.url)),
      ],
      ["/rnnoise.mjs", await readFile(new URL("rnnoise.mjs", cache))],
    ]);
    await context.route("**/*", (route) => {
      const request = route.request();
      const url = new URL(request.url());
      if (
        url.origin !== origin ||
        request.method() !== "GET" ||
        !resources.has(url.pathname)
      ) {
        return route.abort();
      }
      return route.fulfill({
        body: resources.get(url.pathname),
        contentType: url.pathname === "/" ? "text/html" : "text/javascript",
      });
    });
    const page = await context.newPage();
    await page.goto(origin);
    await page.evaluate(() => {
      const processor = new Worker("/worker.mjs", { type: "module" });
      window.exchange = (payload) =>
        new Promise((resolve, reject) => {
          const timer = setTimeout(
            () => reject(new Error("Worker timed out")),
            90_000,
          );
          processor.onmessage = ({ data }) => {
            clearTimeout(timer);
            resolve(data);
          };
          processor.onerror = (event) => {
            clearTimeout(timer);
            reject(new Error(event.message || "Worker failed"));
          };
          if (payload) processor.postMessage(payload, [payload.source.buffer]);
        });
      return window.exchange();
    });
    return {
      async run(source, stats) {
        const encoded = Buffer.from(
          source.buffer,
          source.byteOffset,
          source.byteLength,
        ).toString("base64");
        const result = await page.evaluate(
          async ({ base64, stats }) => {
            const bytes = Uint8Array.from(atob(base64), (x) => x.charCodeAt(0));
            const { audio, ms, frameTimes } = await window.exchange({
              source: new Float32Array(bytes.buffer),
              stats,
            });
            const data = new Uint8Array(audio.buffer);
            let binary = "";
            for (let pos = 0; pos < data.length; pos += 16384) {
              binary += String.fromCharCode(...data.subarray(pos, pos + 16384));
            }
            return { base64: btoa(binary), ms, frameTimes };
          },
          { base64: encoded, stats },
        );
        const raw = Buffer.from(result.base64, "base64");
        return {
          audio: new Float32Array(raw.buffer, raw.byteOffset, raw.length / 4),
          ms: result.ms,
          frameTimes: result.frameTimes,
        };
      },
      close: () => browser.close(),
    };
  } catch (error) {
    await browser.close();
    throw error;
  }
}
