import { expect, test, type Page } from "@playwright/test";
import { installReadingExperience } from "./reading-experience-fixture";

const source =
  "Mỗi ngày Mây đi qua đồi để đến lớp cùng bạn Na. Dưới tán cây, các bạn nghe chú chim sâu hót líu lo.";
async function choose(page: Page, name: string) {
  if (page.viewportSize()!.width < 640) {
    await page
      .getByRole("button", { name: "Tùy chọn trang", exact: true })
      .click();
  }
  await page.getByRole("tab", { name, exact: true }).click();
}

test("A new single page offers help without suggesting the reader finish", async ({
  page,
}, testInfo) => {
  const fixture = await installReadingExperience(page, {
    image: "missing",
    displayText: source,
  });
  const options = page.getByRole("button", {
    name: "Tùy chọn trang",
    exact: true,
  });
  await expect(options).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath("reading-start.png") });
  await expect(page.locator("[data-reading-end-hint]")).toHaveCount(0);
  await expect(page.locator("[data-reading-range-label]")).toHaveCount(0);
  await expect(page.locator("[data-reading-page-summary]")).toHaveCount(0);
  await options.focus();
  await page.keyboard.press("Enter");
  const panel =
    testInfo.project.name === "mobile"
      ? page.getByRole("dialog", { name: "Tùy chọn trang" })
      : page.getByTestId("reading-tools-popover");
  await expect(panel).toBeVisible();
  await expect(panel.locator("[data-reading-page-summary]")).toContainText(
    "Trang 1",
  );
  await expect(panel.locator("[data-reading-end-hint]")).toHaveCount(0);
  await expect(panel.locator("[data-reading-range-label]")).toHaveCount(0);
  await panel.getByRole("button").first().focus();
  await page.keyboard.press("Escape");
  await expect(panel).toBeHidden();
  await expect(options).toBeFocused();
  await expect(page.locator("[data-word-id]").first()).toBeInViewport();
  expect(fixture.unexpected).toEqual([]);
});

test("The assistant never covers a word and can still be opened from page options", async ({
  page,
}, testInfo) => {
  const small = testInfo.project.name === "mobile";
  if (small) await page.setViewportSize({ width: 330, height: 640 });
  const fixture = await installReadingExperience(page, {
    image: "missing",
    displayText: (source + " ").repeat(20).trim(),
  });
  const leaf = page.locator("[data-reading-scroll-container]").first();
  await expect(leaf.locator("[data-word-id]").first()).toBeInViewport();
  await leaf.evaluate((scroll) => {
    scroll.scrollTop = 500;
  });
  const position = await leaf.evaluate((scroll) => scroll.scrollTop);
  expect(position).toBeGreaterThan(0);
  await page.screenshot({ path: testInfo.outputPath("reading-word-edge.png") });
  await expect(page.getByTestId("viread-assistant-launcher-wrap")).toBeHidden();
  await page
    .getByRole("button", { name: "Tùy chọn trang", exact: true })
    .click();
  await page.getByRole("button", { name: "Mở Trợ lý ViRead" }).click();
  await expect(page.getByTestId("viread-assistant-panel")).toBeVisible();
  await expect(page.getByTestId("reading-tools-popover")).toBeHidden();
  await expect(
    page.getByRole("dialog", { name: "Tùy chọn trang" }),
  ).toBeHidden();
  expect(await leaf.evaluate((scroll) => scroll.scrollTop)).toBe(position);
  expect(fixture.unexpected).toEqual([]);
});

test("One phrase at a time preserves a readable target and leaves the microphone off", async ({
  page,
}, testInfo) => {
  const fixture = await installReadingExperience(page, {
    image: "missing",
    displayText: source,
  });
  await choose(page, "Đọc từng cụm");
  const viewer = page.locator('[data-reading-mode="FOCUS"]');
  await expect(viewer).toBeVisible();
  await expect(viewer.locator("[data-word-id]")).toHaveCount(12);
  await expect(viewer.getByText("Cụm 1/2")).toBeVisible();
  const toolbar = page.locator("[data-reading-controls]");
  await expect(toolbar.getByRole("button")).toHaveCount(4);
  await expect(toolbar.getByText("Nghe cả trang")).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Giọng đọc", exact: true }),
  ).toBeVisible();
  const first = viewer.locator("[data-word-id]").first();
  const size = () =>
    first.evaluate((el) => parseFloat(getComputedStyle(el).fontSize));
  const initial = await size();
  await viewer.getByRole("button", { name: "Tăng cỡ chữ" }).click();
  expect(await size()).toBeGreaterThan(initial);
  await expect(first).toBeInViewport();
  await page.screenshot({ path: testInfo.outputPath("reading-focus.png") });
  await viewer.getByRole("button", { name: "Cụm tiếp theo" }).click();
  await expect(viewer.getByText("Cụm 2/2")).toBeVisible();
  await expect(first).toHaveAttribute("aria-label", "Dưới");
  await expect(first).toBeInViewport();
  await viewer.getByRole("button", { name: "Cụm trước" }).click();
  await expect(first).toHaveAttribute("aria-label", "Mỗi");
  await choose(page, "Đọc chữ");
  await expect(page.locator("[data-render-mode] [data-word-id]")).toHaveCount(
    24,
  );
  expect(
    await page.evaluate(() => document.documentElement.scrollWidth),
  ).toBeLessThanOrEqual(page.viewportSize()!.width);
  expect(
    await page.evaluate(
      () =>
        (
          window as unknown as {
            __readingProbe: { microphoneRequests: number };
          }
        ).__readingProbe.microphoneRequests,
    ),
  ).toBe(0);
  expect(fixture.comparisons).toHaveLength(0);
  expect(fixture.unexpected).toEqual([]);
});

test("Narrow phone allows large text and group navigation without window scrolling", async ({
  page,
}, testInfo) => {
  test.skip(testInfo.project.name !== "mobile", "Small touch viewport");
  await page.setViewportSize({ width: 320, height: 568 });
  await installReadingExperience(page, {
    image: "missing",
    displayText: source,
  });
  const dock = page.locator("[data-reading-controls]");
  const actions = dock.getByRole("button");
  await expect(actions).toHaveCount(5);
  await expect(dock.getByRole("button", { name: "Giọng đọc" })).toBeEnabled();
  const positions = await actions.evaluateAll((buttons) =>
    buttons.map((b) => {
      const { y, width, height } = b.getBoundingClientRect();
      return { y, width, height };
    }),
  );
  expect(new Set(positions.map((p) => p.y)).size).toBe(1);
  expect(positions.every((p) => p.width >= 44 && p.height >= 44)).toBeTruthy();
  await page.screenshot({
    path: testInfo.outputPath("reading-narrow-dock.png"),
  });
  await choose(page, "Đọc từng cụm");
  const panel = page.locator("[data-reading-scroll-container]").first();
  await page.getByRole("button", { name: "Tăng cỡ chữ" }).click();
  const initialY = await page.evaluate(() => window.scrollY);
  await page.evaluate(() => document.fonts.ready);
  // A visible first word is not enough. These two common twelve-word
  // phrases should fit at the chosen size without a scroll to read the tail.
  const wholePhrase = () =>
    panel.evaluate((el) => {
      const frame = el.getBoundingClientRect();
      const words = Array.from(
        el.querySelectorAll<HTMLElement>("[data-word-id]"),
      );
      const buttons = Array.from(
        el.querySelectorAll("[data-focus-group] button"),
      );
      return {
        visible: words.filter((word) => {
          const box = word.getBoundingClientRect();
          return (
            box.top >= frame.top - 1 &&
            box.bottom <= frame.bottom + 1 &&
            box.left >= frame.left - 1 &&
            box.right <= frame.right + 1
          );
        }).length,
        large: words.every(
          (word) => parseFloat(getComputedStyle(word).fontSize) >= 36,
        ),
        touch:
          buttons.length >= 5 &&
          buttons.every((button) => {
            const { width, height } = button.getBoundingClientRect();
            return width >= 44 && height >= 44;
          }),
      };
    });
  const fits = { visible: 12, large: true, touch: true };
  await page.screenshot({
    path: testInfo.outputPath("reading-focus-narrow.png"),
  });
  await expect.poll(wholePhrase).toEqual(fits);
  await expect(panel.locator("[data-word-id]").first()).toBeInViewport();
  expect(
    await panel.evaluate((el) => el.scrollWidth - el.clientWidth),
  ).toBeLessThanOrEqual(1);
  await panel.evaluate((el) => {
    el.scrollTop = el.scrollHeight;
  });
  await panel.getByRole("button", { name: "Cụm tiếp theo" }).click();
  await expect(panel.locator("[data-word-id]").first()).toHaveAttribute(
    "aria-label",
    "Dưới",
  );
  await expect.poll(wholePhrase).toEqual(fits);
  await expect(panel.locator("[data-word-id]").first()).toBeInViewport();
  expect(await page.evaluate(() => window.scrollY)).toBe(initialY);
  expect(
    await page.evaluate(() => document.documentElement.scrollWidth),
  ).toBeLessThanOrEqual(320);
  for (const button of await page
    .locator("[data-reading-controls]")
    .getByRole("button")
    .all()) {
    await expect(button).toBeInViewport({ ratio: 0.98 });
    const box = await button.boundingBox();
    expect(box?.width).toBeGreaterThanOrEqual(44);
    expect(box?.height).toBeGreaterThanOrEqual(44);
  }
});
