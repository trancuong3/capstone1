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
  expect(camera).toEqual([]);
  expect(unexpected).toEqual([]);
});
