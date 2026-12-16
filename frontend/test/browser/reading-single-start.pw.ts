import { expect, test, type Page } from "@playwright/test";
import { installReadingExperience } from "./reading-experience-fixture";
import { ids, PLAYWRIGHT_ORIGIN } from "./real-data-fixture";

const probe = (page: Page) =>
  page.evaluate(() => {
    const { microphoneRequests, recordingStarts } = (
      window as unknown as {
        __readingProbe: { microphoneRequests: number; recordingStarts: number };
      }
    ).__readingProbe;
    return { microphoneRequests, recordingStarts };
  });

for (const interrupted of [false, true]) {
  test(`one deliberate start ${interrupted ? "returns to ready after an interruption" : "enters the passage once without a second start screen"}`, async ({
    page,
  }, testInfo) => {
    const { unexpected } = await installReadingExperience(page, {
      prepareFirst: true,
      silentMicrophone: true,
      image: "missing",
    });
    let created = 0;
    await page.route("**/reading/sessions", async (route) => {
      if (route.request().method() !== "POST") return route.fallback();
      created++;
      if (interrupted)
        await page.evaluate(() =>
          document.dispatchEvent(new Event("viread:android-background")),
        );
      return route.fulfill({
        headers: { "access-control-allow-origin": PLAYWRIGHT_ORIGIN },
        json: {
          Id: ids.session,
          State: "IN_PROGRESS",
          SelectedPageId: ids.page,
          SelectedPageRevisionId: ids.revision,
          StartedAt: "2026-12-01T00:00:00Z",
        },
      });
    });
    const check = page.getByRole("button", {
      name: "Kiểm tra và cấp quyền microphone",
    });
    const start = page.getByRole("button", {
      name: "Bắt đầu đọc",
      exact: true,
    });
    await expect(check).toBeVisible();
    expect(await probe(page)).toEqual({
      microphoneRequests: 0,
      recordingStarts: 0,
    });
    await check.click();
    await expect(start).toBeEnabled();
    expect(await probe(page)).toEqual({
      microphoneRequests: 1,
      recordingStarts: 0,
    });
    expect(created).toBe(0);
    await page.screenshot({
      path: testInfo.outputPath("ready-for-reading.png"),
      fullPage: true,
    });
    await start.click();
    await page.waitForURL(`**/reading/${ids.session}?*`);
    const sample = page.getByRole("button", { name: "Nghe đọc mẫu cả trang" });
    if (interrupted) {
      await expect(start).toBeEnabled();
      await expect(sample).toHaveCount(0);
      expect(await probe(page)).toEqual({
        microphoneRequests: 1,
        recordingStarts: 0,
      });
    } else {
      await expect(sample).toBeVisible();
      await expect(start).toHaveCount(0);
      for (const label of ["Trang trước", "Trang tiếp theo", "Chọn trang"]) {
        await expect(
          page.getByRole("button", { name: label, exact: true }),
        ).toHaveCount(0);
      }
      await expect(page.locator("[data-reading-page-pill]")).toHaveCount(0);
      await expect
        .poll(async () => (await probe(page)).microphoneRequests)
        .toBeGreaterThan(1);
      await page.screenshot({
        path: testInfo.outputPath("single-start.png"),
        fullPage: true,
      });
    }
    expect(created).toBe(1);
    expect(unexpected).toEqual([]);
    const reloadAt = Date.now();
    const times: Record<string, number> = {};
    page.on("response", (response) => {
      if (response.request().method() !== "GET" || !response.ok()) return;
      const path = new URL(response.url()).pathname;
      if (path === "/reading/sessions/" + ids.session) {
        times.session = Date.now() - reloadAt;
      } else if (
        path === "/reading/sessions/" + ids.session + "/page" ||
        path === "/reading/pages/" + ids.page
      ) {
        times.page = Date.now() - reloadAt;
      }
    });
    await page.reload({ waitUntil: "domcontentloaded" });
    times.dom = Date.now() - reloadAt;
    await expect(start).toBeEnabled();
    times.ready = Date.now() - reloadAt;
    console.log("ViRead reload (ms)", testInfo.project.name, times);
    await expect(sample).toHaveCount(0);
    expect(await probe(page)).toEqual({
      microphoneRequests: 0,
      recordingStarts: 0,
    });
    expect(created).toBe(1);
  });
}
