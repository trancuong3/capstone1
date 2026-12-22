/**
 * Local browser smoke test. A canvas substitutes for the camera, without
 * requesting any real capture permission or making an external request.
 * Usage in frontend: node tests/reading-lab/comfort-browser.mjs
 */
import assert from "node:assert/strict";
import { chromium } from "@playwright/test";
import { readFile } from "node:fs/promises";
import { createHash } from "node:crypto";

// Optional full camera pipeline. Use only the pinned public scikit-image
// astronaut, never a private portrait or the computer's camera.
let portrait;
if (process.argv[2]) {
  const bytes = await readFile(process.argv[2]);
  assert.equal(
    createHash("sha256").update(bytes).digest("hex"),
    "88431cd9653ccd539741b555fb0a46b61558b301d4110412b5bc28b5e3ea6cb5",
  );
  portrait = bytes.toString("base64");
}

const origin = new URL(process.env.VIREAD_LAB_ORIGIN || "http://127.0.0.1:3000")
  .origin;
assert(["127.0.0.1", "localhost", "[::1]"].includes(new URL(origin).hostname));
const browser = await chromium.launch({
  headless: true,
  args: [
    "--use-fake-device-for-media-stream",
    "--use-fake-ui-for-media-stream",
  ],
});

async function scenario(mode, width) {
  const context = await browser.newContext({
    viewport: { width, height: 860 },
    serviceWorkers: "block",
    // This isolated Chromium instance only exposes its synthetic video device.
    permissions: mode === "blocked" ? [] : undefined,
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
      if (url.pathname.startsWith("/reading-comfort/v1/")) {
        assert.equal(request.method(), "GET");
        assert.equal(
          url.search,
          url.pathname.endsWith("comfort-vision-worker.mjs") ? "?v=17" : "",
        );
        assets.add(url.pathname.split("/").at(-1));
      } else if (url.pathname.startsWith("/reading-lab-assets/")) {
        throw new Error(
          "The Lab camera must use the same checked files as the reader",
        );
      }
      return route.continue();
    });
    const page = await context.newPage();
    await page.addInitScript(
      ({ mode, portrait, constrained }) => {
        const probe = { requests: 0, frameCount: 0, tracks: [] };
        window.__comfortTest = probe;
        Object.defineProperty(navigator, "hardwareConcurrency", {
          value: mode === "slow" ? 1 : constrained ? 2 : 8,
        });
        Object.defineProperty(navigator, "deviceMemory", {
          value: constrained ? 2 : 8,
        });
        const simulatedWebcam = navigator.mediaDevices.getUserMedia.bind(
          navigator.mediaDevices,
        );
        Object.defineProperty(navigator, "mediaDevices", {
          value: {
            async getUserMedia(options) {
              probe.requests++;
              probe.requestAt = performance.now();
              if (options.audio !== false || !options.video)
                throw Error("Unexpected audio or camera access");
              if (mode === "denied")
                throw new DOMException("Denied", "NotAllowedError");
              if (mode === "webcam") {
                // Keep Chromium's own constraints and OverconstrainedError.
                const stream = await simulatedWebcam(options);
                probe.tracks.push(...stream.getVideoTracks());
                return stream;
              }
              const canvas = document.createElement("canvas");
              canvas.width =
                mode === "small"
                  ? 960
                  : mode === "far" && innerWidth >= 640
                    ? 640
                    : 320;
              canvas.height = (canvas.width * 3) / 4;
              const ctx = canvas.getContext("2d");
              let image;
              if (portrait) {
                image = new Image();
                image.src = "data:image/png;base64," + portrait;
                await image.decode();
                probe.scene =
                  mode === "small" ? "small" : mode === "far" ? "far" : "cut";
              }
              const paint = () => {
                ctx.fillStyle = "#aaa";
                ctx.fillRect(0, 0, canvas.width, canvas.height);
                if (!image || probe.scene === "empty") return;
                ctx.save();
                ctx.scale(canvas.width / 320, canvas.width / 320);
                const cut = probe.scene === "cut" || probe.scene === "cutTilt";
                const close = probe.scene === "near";
                // Give the static test photo a small, repeatable movement
                // so this is a live stream, not the frozen-frame scenario.
                ctx.translate(
                  mode === "frozen" ? 160 : 160 + (probe.frameCount % 3) - 1,
                  cut ? 165 : 112,
                );
                const scale = cut
                  ? 2.25
                  : close
                    ? 2.03
                    : probe.scene === "small"
                      ? 320 / 1475
                      : probe.scene === "far"
                        ? 0.6
                        : 1.33;
                ctx.rotate(
                  ["tilt", "cutTilt"].includes(probe.scene) ? Math.PI / 9 : 0,
                );
                ctx.scale(scale, scale);
                ctx.drawImage(image, -224, -113);
                ctx.restore();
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
          if (args[0] instanceof HTMLVideoElement) {
            probe.frameCount++;
            probe.previewAt ??= performance.now();
            if (args[1]?.resizeWidth === 960) probe.usedDetails = true;
          }
          return makeBitmap(...args);
        };
      },
      {
        mode,
        constrained: mode === "far" && width === 360,
        portrait: ["live", "far", "small", "frozen"].includes(mode)
          ? portrait
          : null,
      },
    );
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
    await start.evaluate((el) =>
      el.addEventListener(
        "click",
        () => {
          window.__comfortTest.startAt = performance.now();
        },
        { once: true },
      ),
    );
    await start.click();
    if (mode === "blocked") {
      await panel.getByText(/đã từ chối quyền camera/).waitFor();
      assert(await start.isDisabled());
      assert.equal(assets.size, 0);
    } else if (mode === "slow") {
      await panel.getByText(/xử lý chậm/).waitFor();
      assert.equal(assets.size, 0);
    } else {
      if (mode === "denied") {
        await panel.getByText(/đã từ chối quyền camera/).waitFor();
        assert(await start.isDisabled());
      } else if (mode === "frozen") {
        await panel
          .getByText(/Hình camera không cập nhật/)
          .waitFor({ timeout: 14_000 });
        assert(await start.isDisabled());
        assert(
          await page.evaluate(() => {
            const { frameCount, tracks } = window.__comfortTest;
            return (
              frameCount > 3 &&
              tracks.length === 1 &&
              tracks[0].readyState === "ended"
            );
          }),
        );
      } else {
        if (mode === "live" || mode === "far" || mode === "small") {
          const cameraPanel = panel.locator("#comfort-camera-panel");
          const feed = cameraPanel.getByTestId("live-comfort");
          const showCameraScene = (name) =>
            page.evaluate((scene) => {
              window.__comfortTest.scene = scene;
            }, name);
          const see = async (label) => {
            await cameraPanel
              .getByText(label)
              .first()
              .waitFor({ timeout: 20_000 });
            assert(
              await cameraPanel.evaluate(
                (el) => el.scrollWidth <= el.clientWidth + 1,
              ),
            );
            if (process.env.VIREAD_TEST_SHOTS)
              await cameraPanel.screenshot({
                path:
                  process.env.VIREAD_TEST_SHOTS +
                  "/" +
                  width +
                  "-" +
                  (await page.evaluate(() => window.__comfortTest.scene)) +
                  ".png",
              });
          };
          if (mode === "far" || mode === "small") {
            await see(/Đã thấy mặt|Đang lấy mốc/);
            await see(
              width < 640 || mode === "small"
                ? /Đã lấy mốc từ mắt và mũi/
                : /Đã lấy mốc\. Góc đọc/,
            );
            await page.evaluate(() => {
              window.__comfortTest.anchorAt = performance.now();
            });
            if (width < 640 || mode === "small")
              await feed.getByText("Không đo ở xa").waitFor();
            if (mode === "small")
              assert.equal(
                await page.evaluate(() => window.__comfortTest.usedDetails),
                true,
              );
            await showCameraScene("center");
            await see(/Gần hơn rõ/);
            await feed
              .getByRole("progressbar", { name: "Mặt gần hơn" })
              .waitFor();
            assert.equal(
              await cameraPanel.getByText(/Con muốn lùi ra/).count(),
              0,
            );
            await byName("Lấy lại mốc ngồi").click();
            await see(/Đang lấy mốc/);
            await see(/Đã lấy mốc\. Góc đọc/);
            assert.equal(
              await page.evaluate(() => window.__comfortTest.requests),
              1,
            );
            await showCameraScene("tilt");
            await see(/Nghiêng rõ/);
          } else {
            await see(/Đã thấy mắt và mũi/);
            await see(/Đã lấy mốc từ mắt và mũi/);
            await page.evaluate(() => {
              window.__comfortTest.anchorAt = performance.now();
            });
            await showCameraScene("cutTilt");
            await see(/Nghiêng rõ/);
            assert.equal(await feed.getByText("Chờ trọn mặt").count(), 1);
            await showCameraScene("center");
            await see(/Đang lấy mốc/);
            await see(/Đã lấy mốc\. Góc đọc/);
            await showCameraScene("near");
            await see(/Gần hơn rõ/);
            await feed
              .getByRole("progressbar", { name: "Mặt gần hơn" })
              .waitFor();
            await see(/Con muốn lùi ra/);
            await showCameraScene("center");
            await see(/Đã lấy mốc\. Góc đọc/);
            await showCameraScene("tilt");
            await see(/Nghiêng rõ/);
            await see(/nghỉ giữa hai lời nhắc/);
            await showCameraScene("empty");
            await see(/Chưa thấy rõ một khuôn mặt/);
            await showCameraScene("cut");
            await see(/Đã thấy mắt và mũi/);
            assert.equal(await feed.getByText("Gần hơn rõ").count(), 0);
          }
        } else if (mode !== "webcam") {
          await panel.getByText(/Chưa thấy rõ một khuôn mặt/).waitFor();
        }
        await page.waitForFunction(() => window.__comfortTest.frameCount >= 2);
        const stopped = () =>
          page.evaluate(() =>
            window.__comfortTest.tracks.every(
              (track) => track.readyState === "ended",
            ),
          );
        assert.equal(await stopped(), false);
        if (mode === "live" || mode === "far" || mode === "small") {
          await byName("Tắt camera").click();
          await panel.getByText(/Đã dừng bản thử/).waitFor();
          assert(await start.isDisabled());
        } else if (mode === "hide") {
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
        "face_landmarker_reader.task",
        "vision_bundle.mjs",
        "vision_wasm_module_internal.js",
        "vision_wasm_module_internal.wasm",
      ]);
    }
    assert.deepEqual(external, []);
    const result = await page.evaluate(() => ({
      requests: window.__comfortTest.requests,
      frames: window.__comfortTest.frameCount,
      ...((p) =>
        p.anchorAt
          ? {
              loadMs: Math.round(p.requestAt - p.startAt),
              previewMs: Math.round(p.previewAt - p.requestAt),
              anchorMs: Math.round(p.anchorAt - p.previewAt),
            }
          : {})(window.__comfortTest),
    }));
    if (mode === "webcam") assert([1, 2].includes(result.requests));
    else
      assert.equal(
        result.requests,
        mode === "slow" || mode === "blocked" ? 0 : 1,
      );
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
    ["blocked", 390],
    ["denied", 390],
    ["hide", 390],
    ["leave", 1366],
    ["webcam", 1366],
    ...(portrait
      ? [
          ["live", 320],
          ["live", 1100],
          ["far", 320],
          ["far", 360],
          ["far", 1100],
          ["small", 1100],
          ["frozen", 360],
        ]
      : []),
  ])
    await scenario(mode, width);
} finally {
  await browser.close();
}
