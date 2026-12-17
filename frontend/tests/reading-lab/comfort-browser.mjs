/**
 * Local browser smoke test. A canvas substitutes for the camera, without
 * requesting any real capture permission or making an external request.
 * Usage in frontend: node tests/reading-lab/comfort-browser.mjs
 */
import assert from "node:assert/strict";
import { chromium } from "@playwright/test";

const origin = new URL(process.env.VIREAD_LAB_ORIGIN || "http://127.0.0.1:3000")
  .origin;
assert(["127.0.0.1", "localhost", "[::1]"].includes(new URL(origin).hostname));
const browser = await chromium.launch({
  headless: true,
  args: ["--use-fake-device-for-media-stream"],
});

async function scenario(mode, width) {
  const context = await browser.newContext({
    viewport: { width, height: 860 },
    serviceWorkers: "block",
    permissions: [],
  });
  try {
    const assets = new Set();
    const external = [];
    await context.route("**/*", (route) => {
      const request = route.request();
      const url = new URL(request.url());
      if (url.origin !== origin) {
        external.push(url.hostname);
        return route.abort();
      }
      if (url.pathname.startsWith("/reading-lab-assets/")) {
        assert.equal(request.method(), "GET");
        assert.equal(url.search, "");
        assets.add(url.pathname.split("/").at(-1));
      }
      return route.continue();
    });
    const page = await context.newPage();
    await page.addInitScript((mode) => {
      const probe = { requests: 0, frameCount: 0, tracks: [] };
      window.__comfortTest = probe;
      Object.defineProperty(navigator, "hardwareConcurrency", {
        value: mode === "slow" ? 2 : 8,
      });
      Object.defineProperty(navigator, "deviceMemory", { value: 8 });
      Object.defineProperty(navigator, "mediaDevices", {
        value: {
          async getUserMedia(options) {
            probe.requests++;
            if (options.audio !== false || !options.video)
              throw Error("Unexpected audio or camera access");
            if (mode === "denied")
              throw new DOMException("Denied", "NotAllowedError");
            const canvas = document.createElement("canvas");
            canvas.width = 320;
            canvas.height = 240;
            const ctx = canvas.getContext("2d");
            const paint = () => {
              ctx.fillStyle = "#aaa";
              ctx.fillRect(0, 0, 320, 240);
            };
            paint();
            const stream = canvas.captureStream(6);
            const track = stream.getVideoTracks()[0];
            probe.tracks.push(track);
            const draw = window.setInterval(() => {
              if (track.readyState === "ended") window.clearInterval(draw);
              else paint();
            }, 150);
            return stream;
          },
        },
      });
      const makeBitmap = window.createImageBitmap.bind(window);
      window.createImageBitmap = (...args) => {
        if (args[0] instanceof HTMLVideoElement) probe.frameCount++;
        return makeBitmap(...args);
      };
    }, mode);
    await page.goto(origin + "/reading-lab", {
      waitUntil: "load",
      timeout: 90_000,
    });
    // The server-rendered menu can be visible before Next attaches its events.
    // Retry only navigation, never permissions, camera start or stop actions.
    const tab = page.getByRole("button", { name: "Tư thế đọc", exact: true });
    await tab.click();
    try {
      await page
        .getByRole("button", { name: "Tư thế đọc", pressed: true })
        .waitFor({ timeout: 2_000 });
    } catch (error) {
      if (
        error.name !== "TimeoutError" ||
        (await tab.getAttribute("aria-pressed")) !== "false"
      )
        throw error;
      await tab.click();
    }
    const panel = page.getByRole("region", { name: "Nhắc bé đọc thoải mái" });
    await panel.waitFor();
    const byName = (name) => panel.getByRole("button", { name, exact: true });
    await byName("Chớp mắt").click();
    await panel.getByText("Không nhắc", { exact: true }).waitFor();
    const timeline = panel.getByText("Khi nào ba mẹ thấy lời nhắn?", {
      exact: true,
    });
    await timeline.click();
    await panel
      .getByText("0 lần nhắc bé · Không nhắn ba mẹ", { exact: true })
      .waitFor();
    await byName("Nheo mắt").click();
    await panel
      .getByText("3 lần nhắc bé · Có lời nhắn cho ba mẹ", { exact: true })
      .waitFor();
    await byName("Một lần duy nhất").click();
    await panel
      .getByText("1 lần nhắc bé · Không nhắn ba mẹ", { exact: true })
      .waitFor();
    await byName("Ba lần riêng biệt").click();
    await byName("Nghiêng đầu").click();
    await panel
      .getByText("3 lần nhắc bé · Không nhắn ba mẹ", { exact: true })
      .waitFor();
    await timeline.click();
    await panel.getByText(/chỉnh lại màn hình/).waitFor();
    await byName("Lặp lại sớm").click();
    await panel.getByText(/Không nhắc dồn/).waitFor();
    assert(
      await panel.evaluate(
        (element) => element.scrollWidth <= element.clientWidth + 1,
      ),
    );
    await panel.getByRole("button", { name: /Thử với camera/ }).click();
    const start = byName("Bật camera trước");
    assert(await start.isDisabled());
    await panel.getByLabel(/Ba mẹ đồng ý/).check();
    assert(await start.isDisabled());
    await panel.getByLabel(/Con muốn thử/).check();
    assert(await start.isEnabled());
    assert.equal(assets.size, 0);
    assert.equal(await page.evaluate(() => window.__comfortTest.requests), 0);
    await start.click();
    if (mode === "slow") {
      await panel.getByText(/xử lý chậm/).waitFor();
      assert.equal(assets.size, 0);
    } else {
      if (mode === "denied") {
        await panel.getByText(/đã từ chối quyền camera/).waitFor();
        assert(await start.isDisabled());
      } else {
        await panel.getByText(/Chưa thấy rõ một khuôn mặt/).waitFor();
        await page.waitForFunction(() => window.__comfortTest.frameCount >= 2);
        const stopped = () =>
          page.evaluate(() =>
            window.__comfortTest.tracks.every(
              (track) => track.readyState === "ended",
            ),
          );
        assert.equal(await stopped(), false);
        if (mode === "hide") {
          await page.evaluate(() => {
            Object.defineProperty(document, "hidden", {
              configurable: true,
              value: true,
            });
            document.dispatchEvent(new Event("visibilitychange"));
          });
          await panel.getByText(/Đã tắt camera khi bạn rời trang/).waitFor();
          assert(await start.isDisabled());
        } else {
          await page
            .getByRole("button", { name: "Cùng đọc", exact: true })
            .click();
          await panel.waitFor({ state: "detached" });
        }
        assert.equal(await stopped(), true);
      }
      assert.deepEqual([...assets].sort(), [
        "comfort-vision-worker.mjs",
        "face_landmarker.task",
        "vision_bundle.mjs",
        "vision_wasm_module_internal.js",
        "vision_wasm_module_internal.wasm",
      ]);
    }
    assert.deepEqual(external, []);
    const result = await page.evaluate(() => ({
      requests: window.__comfortTest.requests,
      frames: window.__comfortTest.frameCount,
    }));
    assert.equal(result.requests, mode === "slow" ? 0 : 1);
    console.log({
      mode,
      width,
      localAssets: assets.size,
      external: external.length,
      ...result,
    });
  } finally {
    await context.close();
  }
}

try {
  for (const [mode, width] of [
    ["slow", 360],
    ["denied", 390],
    ["hide", 390],
    ["leave", 1366],
  ])
    await scenario(mode, width);
} finally {
  await browser.close();
}
