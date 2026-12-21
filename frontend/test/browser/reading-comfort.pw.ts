import { expect, test } from "@playwright/test";
import { installReadingExperience } from "./reading-experience-fixture";
import { ids } from "./real-data-fixture";

test("a late online page cannot reopen a session withdrawn while loading", async ({
  page,
}) => {
  await installReadingExperience(page, {
    silentMicrophone: true,
    image: "missing",
  });
  const path = `/reading/sessions/${ids.session}/page`;
  const resume = Promise.withResolvers<void>();
  let paused = false;
  await page.route(`**${path}`, async (route) => {
    if (route.request().method() === "GET") {
      paused = true;
      await resume.promise;
    }
    return route.fallback();
  });
  const notice = page
    .getByRole("alert")
    .filter({ hasText: "Chưa mở được trang này" });
  const article = page.locator("article[data-page-id]");
  try {
    await page.reload({ waitUntil: "domcontentloaded" });
    await expect.poll(() => paused).toBe(true);
    await page.evaluate(({ parent, book }) => {
      const key = `viread:offline-edition:${parent}:${book}`;
      const newValue = "held:" + crypto.randomUUID();
      localStorage.setItem(key, newValue);
      window.dispatchEvent(new StorageEvent("storage", { key, newValue }));
    }, ids);
    await expect(notice).toBeVisible();
    await expect(article).toHaveCount(0);
    const finished = page.waitForResponse(
      (response) =>
        response.request().method() === "GET" &&
        new URL(response.url()).pathname === path,
    );
    resume.resolve();
    expect((await finished).status()).toBe(200);
    await expect(notice).toBeVisible();
    await expect(article).toHaveCount(0);
  } finally {
    resume.resolve();
  }
});

test("reading aids in a live session keep the book in place and work without a camera", async ({
  page,
}, testInfo) => {
  const { unexpected } = await installReadingExperience(page, {
    silentMicrophone: true,
    image: "missing",
  });
  const open = page.getByRole("button", { name: "Đọc dễ hơn", exact: true });
  const book = page.locator("article[data-page-id]");
  const pageId = await book.getAttribute("data-page-id");
  const camera: string[] = [];
  page.on("request", (r) => {
    if (r.url().includes("/reading-comfort/")) camera.push(r.url());
  });
  await expect(open).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath("passage.png") });
  await open.click();
  const menu = page.getByRole("dialog", { name: "Đọc dễ hơn", exact: true });
  await expect(menu).toBeVisible();
  const check = menu.getByRole("checkbox", { name: /Lọc tiếng ù điện/ });
  await expect(check).not.toBeChecked();
  await check.check();
  await expect(check).toBeChecked();
  await page.screenshot({ path: testInfo.outputPath("passage-settings.png") });
  await menu.getByRole("button", { name: "Phóng to từng cụm" }).click();
  await expect(menu).toHaveCount(0);
  await expect(book).toHaveAttribute("data-page-id", pageId!);
  await expect(book).toHaveAttribute("data-reading-mode", "FOCUS");
  const font = await book
    .locator("[data-focus-group] p.viread-learning-content")
    .evaluate((el) => parseFloat(getComputedStyle(el).fontSize));
  expect(font).toBeGreaterThanOrEqual(36);
  await page.screenshot({ path: testInfo.outputPath("passage-large.png") });
  await open.click();
  await expect(check).toBeChecked();
  await expect(
    menu.getByRole("checkbox", { name: "Ba mẹ đồng ý" }),
  ).not.toBeChecked();
  await page.keyboard.press("Escape");
  await expect(menu).toHaveCount(0);
  await expect(open).toBeFocused();
  await expect(book).toBeVisible();
  // An unavailable camera should never push the line below the child's
  // gaze. Remove the entire device API before opting in on this test page.
  await page.evaluate(() => {
    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: undefined,
    });
  });
  const first = book.locator("[data-word-id]").first();
  const lineTop = () =>
    first.evaluate((word) => word.getBoundingClientRect().top);
  const before = await lineTop();
  await open.click();
  await menu.getByRole("checkbox", { name: "Ba mẹ đồng ý" }).check();
  await menu.getByRole("checkbox", { name: "Con cũng muốn thử" }).check();
  await menu.getByRole("button", { name: "Bật cho lượt này" }).click();
  const status = page.getByTestId("comfort-status");
  await expect(status).toContainText("Camera đã tắt");
  await expect(status).toBeInViewport({ ratio: 0.98 });
  await expect(first).toBeInViewport({ ratio: 0.98 });
  expect(Math.abs((await lineTop()) - before)).toBeLessThanOrEqual(1);
  await status.getByRole("button", { name: "Đóng" }).click();
  await expect(status).toHaveCount(0);
  await expect(open).toBeFocused();
  expect(Math.abs((await lineTop()) - before)).toBeLessThanOrEqual(1);
  expect(camera).toEqual([]);
  expect(unexpected).toEqual([]);
});
