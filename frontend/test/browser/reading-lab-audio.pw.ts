import { test, expect } from "@playwright/test";
import { existsSync } from "node:fs";

test("local noise examples run on demand and stop without device access", async ({
  page,
}, testInfo) => {
  test.skip(
    !existsSync("../.cache/reading-research/lab-assets/noise/audio-worker.mjs"),
    "Prepare lab assets with scripts/viread_noise/prepare_web.py --prepare",
  );
  test.setTimeout(225000);
  const bad: string[] = [];
  const media: string[] = [];
  const pageErrors: string[] = [];
  page.on("pageerror", (e) => pageErrors.push(e.message));
  await page.route("**/*", async (route) => {
    const req = route.request(),
      url = new URL(req.url());
    if (
      url.hostname !== "127.0.0.1" ||
      url.pathname.includes("/api/") ||
      (url.pathname.startsWith("/reading-lab-assets/") &&
        req.method() !== "GET")
    ) {
      bad.push(url.hostname + url.pathname);
      await route.abort();
      return;
    }
    if (
      url.pathname.includes("/reading-lab-assets/noise/") ||
      url.pathname.includes("/wasm/earshot/")
    )
      media.push(url.pathname);
    await route.continue();
  });
  await page.addInitScript(() => {
    Object.defineProperty(navigator.mediaDevices, "getUserMedia", {
      value: async () => {
        document.documentElement.dataset.mic = "requested";
        throw new Error("No device input");
      },
    });
  });
  await page.goto("/reading-lab");
  await page.getByRole("button", { name: "Máy nghe gì?" }).click();
  const run = page.getByRole("button", { name: "Lọc thử trên máy" });
  await expect(run).toBeVisible();
  expect(media).toHaveLength(0);
  const selector = page.getByLabel("Chọn bộ lọc");
  for (const engine of ["wiener", "gtcrn", "rnnoise", "dpdfnet2"]) {
    await selector.selectOption(engine);
    await run.click();
    await expect(page.getByText(/Mở bộ lọc mất/)).toBeVisible({
      timeout: 47000,
    });
    if (engine === "wiener")
      expect(
        media.some((p) => p.endsWith(".wasm") || p.endsWith(".onnx")),
      ).toBe(false);
    await page.getByRole("button", { name: "Nghe Chưa lọc" }).click();
    await expect(
      page.getByRole("button", { name: "Dừng nghe Chưa lọc" }),
    ).toBeVisible();
    await page.getByRole("button", { name: "Nghe Đã lọc" }).click();
    await expect(
      page.getByRole("button", { name: "Dừng nghe Đã lọc" }),
    ).toBeVisible();
    if (engine !== "wiener") {
      await page.getByRole("button", { name: "Nghe Pha lại âm gốc" }).click();
      await page
        .getByRole("button", { name: "Dừng nghe Pha lại âm gốc" })
        .click();
    } else await page.getByRole("button", { name: "Dừng nghe Đã lọc" }).click();
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth),
    ).toBeLessThanOrEqual(page.viewportSize()!.width);
  }
  expect(media.some((p) => p.endsWith("encoder.int8.onnx"))).toBe(false);
  await page.getByRole("button", { name: "So sánh bản chép" }).click();
  await expect(page.getByText(/lỗi \/ 17 tiếng/)).toHaveCount(3, {
    timeout: 95000,
  });
  await expect(page.getByText(/Câu mẫu ·/)).toBeVisible();
  expect(media.filter((p) => p.endsWith("encoder.int8.onnx"))).toHaveLength(1);
  expect(media.some((p) => p.includes("silero"))).toBe(false);
  expect(media.some((p) => p.includes("earshot"))).toBe(false);
  await page.getByRole("button", { name: "Thử dò giọng với Earshot" }).click();
  const earshot = page.getByRole("region", { name: "Earshot" });
  await expect(earshot.getByText(/Earshot báo có lời nói ở/)).toBeVisible();
  await expect(earshot.getByText(/Mỗi cột dài 16 ms/)).toBeVisible();
  await expect(earshot.getByText(/Máy đạt 90 ms tín hiệu/)).toBeVisible();
  expect(media.filter((p) => p.includes("earshot"))).toHaveLength(1);
  expect(media.some((p) => p.includes("silero"))).toBe(false);
  await page.getByRole("button", { name: "Thử dò giọng với Silero" }).click();
  await expect(page.getByText(/Silero báo có lời nói ở/)).toBeVisible({
    timeout: 47000,
  });
  await expect(
    page
      .getByRole("region", { name: "Silero" })
      .getByText(/Máy đạt 90 ms tín hiệu/),
  ).toBeVisible();
  expect(
    media.filter((p) => p.endsWith("silero_vad_16k_op15.onnx")),
  ).toHaveLength(1);
  await page.screenshot({
    path: testInfo.outputPath("audio-comparison.png"),
    fullPage: true,
  });
  await page.getByLabel("Thêm tiếng xì").uncheck();
  await expect(page.getByText(/Silero báo có lời nói ở/)).toHaveCount(0);
  await expect(page.getByText(/Mở bộ lọc mất/)).toHaveCount(0);
  await run.click();
  await page.getByRole("button", { name: "Hủy lọc" }).click();
  await expect(run).toBeVisible();
  await expect(page.getByText(/Máy chưa chạy được bộ lọc này/)).toHaveCount(0);
  await run.click();
  await page.getByRole("button", { name: "Cùng đọc" }).click();
  await expect(
    page.getByText("Cuốn sách trên đồi", { exact: true }),
  ).toBeVisible();
  expect(await page.locator("html").getAttribute("data-mic")).toBeNull();
  expect(bad).toEqual([]);
  expect(pageErrors).toEqual([]);
});
