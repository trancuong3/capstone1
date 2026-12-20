import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { expect, type Page } from "@playwright/test";

// Use the same pinned public scikit-image sample as the Lab. The page receives
// only a local canvas stream. The real worker and reading UI remain unmodified.
export async function installComfortFeed(page: Page, file: string) {
  const bytes = await readFile(file);
  expect(createHash("sha256").update(bytes).digest("hex")).toBe(
    "88431cd9653ccd539741b555fb0a46b61558b301d4110412b5bc28b5e3ea6cb5",
  );
  const files = new Set<string>();
  let released = false;
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (url.pathname.startsWith("/reading-comfort/v1/")) {
      expect(url.origin).toBe(new URL(page.url()).origin);
      expect(request.method()).toBe("GET");
      files.add(url.pathname.split("/").at(-1)!);
    }
  });
  page.on("worker", (worker) => {
    if (worker.url().includes("/reading-comfort/v1/comfort-vision-worker.mjs"))
      worker.once("close", () => {
        released = true;
      });
  });
  await page.evaluate(async (png) => {
    const portrait = new Image();
    portrait.src = "data:image/png;base64," + png;
    await portrait.decode();
    const mobile = innerWidth < 640;
    for (const key of ["hardwareConcurrency", "deviceMemory"])
      Object.defineProperty(navigator, key, { value: mobile ? 2 : 8 });
    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: {
        async getUserMedia(options: MediaStreamConstraints) {
          if (options.audio !== false || !options.video)
            throw new Error("Unexpected capture");
          const log = document.body.dataset;
          log.comfortStarts = String(Number(log.comfortStarts ?? 0) + 1);
          const canvas = document.createElement("canvas");
          canvas.width = mobile ? 960 : 640;
          canvas.height = (canvas.width * 3) / 4;
          const ctx = canvas.getContext("2d")!;
          const stream = canvas.captureStream(6);
          const track = stream.getVideoTracks()[0];
          const start = performance.now();
          const paint = () => {
            if (track.readyState === "ended") {
              log.comfortEnded = "yes";
              return;
            }
            const elapsed = performance.now() - start;
            // Calibrate at a distance, lean closer briefly, return to the
            // reference, then stay closer long enough to warrant a hint.
            const near = (elapsed >= 4000 && elapsed < 6500) || elapsed >= 9500;
            if (elapsed >= 7500) log.comfortBrief = "yes";
            if (elapsed >= 9500) log.comfortLong ??= String(performance.now());
            const zoom = (near ? 0.84 : 0.56) * (canvas.width / 320);
            ctx.fillStyle = "#aaa";
            ctx.fillRect(0, 0, canvas.width, canvas.height);
            ctx.save();
            ctx.translate(
              canvas.width / 2 + (Math.floor(elapsed / 210) % 5) - 2,
              canvas.height * (112 / 240),
            );
            ctx.scale(zoom, zoom);
            ctx.drawImage(portrait, -224, -113);
            ctx.restore();
            window.setTimeout(paint, 140);
          };
          paint();
          return stream;
        },
      },
    });
  }, bytes.toString("base64"));
  return {
    checkHint: async () => {
      const elapsed = await page.evaluate(
        () => performance.now() - Number(document.body.dataset.comfortLong),
      );
      expect(elapsed).toBeGreaterThanOrEqual(12_000);
      expect(files.size).toBe(5);
    },
    checkClosed: () => expect.poll(() => released).toBe(true),
  };
}
