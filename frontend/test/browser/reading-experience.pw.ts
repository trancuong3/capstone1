import { expect, test } from "@playwright/test";
import {
  completeReadingReview,
  installReadingExperience,
  readingWords,
} from "./reading-experience-fixture";

test("Image overlay fits the source and large controls at every required viewport", async ({
  page,
}, testInfo) => {
  const fixture = await installReadingExperience(page);
  const viewer = page.locator("[data-render-mode]");
  await expect(viewer).toHaveAttribute("data-render-mode", "image-overlay");
  await expect(viewer).toHaveAttribute("data-image-status", "loaded");
  expect(fixture.imageRequests()).toBeGreaterThan(0);
  await expect(viewer.locator("[data-word-id]")).toHaveCount(
    readingWords.length,
  );
  await expect(page.getByRole("main")).toHaveCount(1);
  await expect(
    page.getByRole("navigation", { name: "Điều hướng dành cho ba mẹ" }),
  ).toHaveCount(0);
  await expect(
    page.getByText("Mình đang chờ bé", { exact: true }),
  ).toBeVisible();
  const viewport = page.viewportSize()!;
  expect(
    await page.evaluate(() => document.documentElement.scrollWidth),
  ).toBeLessThanOrEqual(viewport.width);
  const controls = page.getByRole("navigation", {
    name: "Điều khiển buổi đọc",
  });
  for (const button of await controls.getByRole("button").all()) {
    const box = await button.boundingBox();
    expect(box?.width).toBeGreaterThanOrEqual(44);
    expect(box?.height).toBeGreaterThanOrEqual(44);
    const label = button.locator("span").last();
    const dimensions = await label.evaluate((element) => ({
      text: element.textContent,
      scrollHeight: element.scrollHeight,
      clientHeight: element.clientHeight,
      scrollWidth: element.scrollWidth,
      clientWidth: element.clientWidth,
    }));
    expect(
      dimensions.scrollHeight,
      `${dimensions.text} height`,
    ).toBeLessThanOrEqual(dimensions.clientHeight);
    expect(
      dimensions.scrollWidth,
      `${dimensions.text} width`,
    ).toBeLessThanOrEqual(dimensions.clientWidth);
  }
  for (const word of await viewer.locator("[data-word-id]").all()) {
    expect(
      await word.evaluate((element) => {
        const rect = element.getBoundingClientRect();
        const hit = document.elementFromPoint(
          rect.left + rect.width / 2,
          rect.top + rect.height / 2,
        );
        return hit !== null && element.contains(hit);
      }),
    ).toBe(true);
  }
  await page.screenshot({
    path: testInfo.outputPath("reading-image.png"),
    fullPage: true,
  });
  await page.getByRole("button", { name: "Giọng đọc", exact: true }).click();
  await expect(page.getByRole("dialog")).toBeVisible();
  await page.screenshot({
    path: testInfo.outputPath("voice-and-speed.png"),
    fullPage: true,
  });
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog")).not.toBeVisible();
  expect(fixture.unexpected).toEqual([]);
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
});

for (const image of [
  "missing",
  "broken",
  "bad-boxes",
  "untrusted-boxes",
  "wrong-shape",
] as const) {
  test(`OCR remains readable with ${image} image evidence`, async ({
    page,
  }, testInfo) => {
    const fixture = await installReadingExperience(page, { image });
    await expect(page.locator("[data-render-mode]")).toHaveAttribute(
      "data-image-status",
      image === "broken" ? "failed" : image === "missing" ? "none" : "loaded",
    );
    expect(fixture.imageRequests() > 0).toBe(image !== "missing");
    await expect(page.locator("[data-render-mode]")).toHaveAttribute(
      "data-render-mode",
      image === "bad-boxes" ||
        image === "untrusted-boxes" ||
        image === "wrong-shape"
        ? "image-reference"
        : "text",
    );
    await expect(
      page.getByRole("button", { name: "mèo", exact: true }),
    ).toBeVisible();
    await page.screenshot({
      path: testInfo.outputPath(`reading-${image}.png`),
      fullPage: true,
    });
    if (image === "wrong-shape" && testInfo.project.name === "desktop") {
      const rail = page.locator(".reader-bookplate");
      await expect(rail).toBeVisible();
      const modes = rail.getByRole("tab");
      await expect(modes).toHaveCount(3);
      for (const width of [1440, 1024, 768]) {
        await page.setViewportSize({ width, height: 810 });
        await expect
          .poll(() =>
            rail.evaluate((column) => {
              const frame = column.getBoundingClientRect();
              return (
                column.scrollWidth <= column.clientWidth + 1 &&
                Array.from(column.querySelectorAll('[role="tab"]')).every(
                  (tab) => {
                    const box = tab.getBoundingClientRect();
                    return (
                      box.left >= frame.left - 1 &&
                      box.right <= frame.right + 1 &&
                      box.height >= 44 &&
                      tab.scrollWidth <= tab.clientWidth + 1
                    );
                  },
                )
              );
            }),
          )
          .toBe(true);
      }
      await modes.first().focus();
      await page.keyboard.press("Enter");
      await expect(modes.first()).toHaveAttribute("aria-selected", "true");
      await modes.last().focus();
      await page.keyboard.press("Enter");
      await expect(modes.last()).toHaveAttribute("aria-selected", "true");
      await expect(page.locator("[data-render-mode]")).toHaveAttribute(
        "data-render-mode",
        "image-reference",
      );
      await rail.screenshot({
        path: testInfo.outputPath("reference-rail.png"),
      });
    }
    expect(fixture.unexpected).toEqual([]);
  });
}

test("a refused original withdraws the image and the text together", async ({
  page,
}) => {
  await installReadingExperience(page);
  const viewer = page.locator("[data-render-mode]");
  await expect(viewer).toHaveAttribute("data-render-mode", "image-overlay");
  let refused = false;
  await page.route(
    "**/books/catalog/*/pages/*/image?revision_id=*",
    (route) => {
      if (route.request().method() !== "GET") return route.fallback();
      refused = true;
      return route.fulfill({
        status: 403,
        headers: { "access-control-allow-origin": new URL(page.url()).origin },
      });
    },
  );
  await page.reload({ waitUntil: "domcontentloaded" });
  await expect.poll(() => refused).toBe(true);
  await expect(
    page.getByRole("alert").filter({ hasText: "Chưa mở được trang này" }),
  ).toBeVisible();
  await expect(viewer).toHaveCount(0);
  await expect(
    page.getByRole("button", { name: "mèo", exact: true }),
  ).toHaveCount(0);
});

test("Refresh preserves the original error and two failed attempts without starting a microphone", async ({
  page,
}) => {
  const fixture = await installReadingExperience(page, {
    restored: true,
    incorrectCount: 2,
    denyMicrophone: true,
  });
  await expect(
    page.getByRole("dialog", { name: "Mình đọc lại những từ này nhé?" }),
  ).toBeVisible();
  await page.reload();
  await expect(
    page.getByRole("dialog", { name: "Mình đọc lại những từ này nhé?" }),
  ).toBeVisible();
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
  await page.getByRole("button", { name: "Đồng ý, đọc lại" }).click();
  await expect(
    page.getByText("Microphone chưa sẵn sàng.", { exact: true }),
  ).toBeVisible();
  expect(fixture.events).toEqual([]);
  expect(fixture.sttCalls()).toBe(0);
  expect(fixture.unexpected).toEqual([]);
});

test("A decoded retry after the spoken example preserves the first-pass assessment and assistance", async ({
  page,
}, testInfo) => {
  const fixture = await installReadingExperience(page, {
    restored: true,
    incorrectCount: 2,
    stt: "mèo",
  });
  await page.getByRole("button", { name: "Đồng ý, đọc lại" }).click();
  await expect.poll(() => fixture.events.length, { timeout: 25000 }).toBe(1);
  expect(fixture.sttCalls()).toBe(1);
  const event = fixture.events[0];
  expect(event).toMatchObject({
    Status: "CONFIRMED",
    Metadata: {
      retry_attempt: 3,
      incorrect_retry_count: 2,
      resolution_status: "ASSISTED",
      assisted: true,
    },
  });
  expect(fixture.assessment()).toMatchObject({
    first_pass_incorrect: 1,
    self_corrected_words: 0,
    unresolved_words: 1,
  });
  await completeReadingReview(page);
  await expect(
    page.getByRole("region", { name: "Kết quả lượt đầu và luyện lại" }),
  ).toBeVisible({ timeout: 20000 });
  await expect(page.getByText("67%", { exact: true })).toBeVisible();
  await page.screenshot({
    path: testInfo.outputPath("assisted-completion.png"),
    fullPage: true,
  });
  expect(fixture.unexpected).toEqual([]);
  expect(
    await page.evaluate(
      () =>
        (window as unknown as { __readingProbe: { activeTracks: number } })
          .__readingProbe.activeTracks,
    ),
  ).toBe(0);
});

test("A confirmed retry hands off to the first question without reopening the mic or losing the book", async ({
  page,
}, testInfo) => {
  const fixture = await installReadingExperience(page, {
    restored: true,
    stt: "mèo",
  });
  const generation = Promise.withResolvers<void>();
  const question = Promise.withResolvers<void>();
  await page.route("**/tutor/sessions/*/questions/generate", async (route) => {
    if (route.request().method() === "POST") await generation.promise;
    await route.fallback();
  });
  await page.route("**/tutor/sessions/*/questions/next", async (route) => {
    if (route.request().method() === "GET") await question.promise;
    await route.fallback();
  });

  const review = page.getByTestId("reading-review-transition");
  try {
    await page.getByRole("button", { name: "Đồng ý, đọc lại" }).click();
    await expect(review.getByRole("status")).toContainText("tạo câu hỏi", {
      timeout: 25_000,
    });
    await expect(review).toContainText("Luyện từ");
    await expect(review).not.toContainText("Đọc lại đúng 1 từ");
    await expect(page.getByTestId("reading-companion-bubble")).toHaveCount(0);
    expect(
      await page.evaluate(
        () =>
          (window as unknown as { __readingProbe: { activeTracks: number } })
            .__readingProbe.activeTracks,
      ),
    ).toBe(0);
    await expect(review).toBeInViewport({ ratio: 0.99 });
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth),
    ).toBeLessThanOrEqual(page.viewportSize()!.width);
    await review
      .locator("img")
      .evaluate((img: HTMLImageElement) => img.decode());
    await page.screenshot({
      path: testInfo.outputPath("reading-review-transition.png"),
      animations: "disabled",
    });
    const viewport = page.viewportSize()!;
    if (viewport.width === 390) {
      await page.emulateMedia({ reducedMotion: "reduce" });
      await page.setViewportSize({ width: 568, height: 320 });
      await expect(review).toBeInViewport({ ratio: 0.99 });
      expect(
        await review.evaluate(
          (el) => el.getAnimations({ subtree: true }).length,
        ),
      ).toBe(0);
      await page.setViewportSize(viewport);
    }
    generation.resolve();
    await expect(review.getByRole("status")).toContainText("Đang tải câu hỏi");
    await expect(review).toContainText("Luyện từ");
    await expect(review).not.toContainText("Đọc lại đúng 1 từ");
  } finally {
    generation.resolve();
    question.resolve();
  }
  await completeReadingReview(page);
  await expect(review).toHaveCount(0);
  await expect(page.getByText("67%", { exact: true })).toBeVisible();
  expect(fixture.events).toHaveLength(1);
  expect(fixture.unexpected).toEqual([]);
});

test("The third incorrect retry stays unresolved and stops without a fourth attempt", async ({
  page,
}, testInfo) => {
  const fixture = await installReadingExperience(page, {
    restored: true,
    incorrectCount: 2,
    stt: "chó",
  });
  await page.getByRole("button", { name: "Đồng ý, đọc lại" }).click();
  await expect.poll(() => fixture.events.length, { timeout: 25000 }).toBe(1);
  expect(fixture.events[0]).toMatchObject({
    Status: "FAILED",
    Metadata: {
      retry_attempt: 3,
      incorrect_retry_count: 3,
      resolution_status: "UNRESOLVED",
    },
  });
  const next = page.getByRole("button", { name: "Đọc tiếp", exact: true });
  await expect(next).toBeVisible();
  expect(fixture.sttCalls()).toBe(1);
  await next.click();
  await completeReadingReview(page);
  await expect(page.getByText("67%", { exact: true })).toBeVisible({
    timeout: 20000,
  });
  expect(fixture.sttCalls()).toBe(1);
  await page.screenshot({
    path: testInfo.outputPath("unresolved-completion.png"),
    fullPage: true,
  });
  expect(fixture.unexpected).toEqual([]);
});

test("A committed retry with a lost response is resubmitted identically and only counted once", async ({
  page,
}, testInfo) => {
  const fixture = await installReadingExperience(page, {
    restored: true,
    loseEventResponse: true,
    stt: "mèo",
  });
  await page.getByRole("button", { name: "Đồng ý, đọc lại" }).click();
  await expect(
    page.getByRole("button", { name: "Thử lưu lại", exact: true }),
  ).toBeVisible({ timeout: 25000 });
  expect(fixture.events).toHaveLength(1);
  await page.screenshot({
    path: testInfo.outputPath("retry-save-recovery.png"),
    fullPage: true,
  });
  await page.getByRole("button", { name: "Thử lưu lại", exact: true }).click();
  await completeReadingReview(page);
  await expect(page.getByText("67%", { exact: true })).toBeVisible({
    timeout: 20000,
  });
  expect(fixture.receivedEvents).toHaveLength(2);
  expect(fixture.receivedEvents[1]).toEqual(fixture.receivedEvents[0]);
  expect(fixture.events).toHaveLength(1);
  expect(fixture.sttCalls()).toBe(1);
  expect(fixture.unexpected).toEqual([]);
});

test("STT 503 never consumes an incorrect attempt", async ({ page }) => {
  const fixture = await installReadingExperience(page, {
    restored: true,
    incorrectCount: 2,
    sttUnavailable: true,
  });
  await page.getByRole("button", { name: "Đồng ý, đọc lại" }).click();
  await expect(
    page.getByText("Dịch vụ nhận diện đang tạm dừng.", { exact: true }),
  ).toBeVisible({ timeout: 25000 });
  expect(fixture.events).toEqual([]);
  expect(fixture.sttCalls()).toBe(1);
  expect(fixture.unexpected).toEqual([]);
});

for (const terminal of ["correct", "unresolved"] as const) {
  test(`Persisted ${terminal} words keep a separate presentation and original assessment`, async ({
    page,
  }, testInfo) => {
    const fixture = await installReadingExperience(page, {
      restored: true,
      terminal,
      incorrectCount: terminal === "unresolved" ? 3 : 1,
    });
    await page.getByRole("button", { name: "Đọc tiếp", exact: true }).click();
    const word = page.locator(`[data-word-id="${readingWords[1].word_id}"]`);
    await expect(word).toHaveAttribute(
      "data-reading-state",
      terminal === "correct" ? "self-corrected" : "unresolved",
    );
    await expect(
      page.locator(`[data-word-id="${readingWords[0].word_id}"]`),
    ).toHaveAttribute("data-reading-state", "correct");
    await page.screenshot({
      path: testInfo.outputPath(`${terminal}-word.png`),
      fullPage: true,
    });
    expect(fixture.events).toEqual([]);
    expect(fixture.unexpected).toEqual([]);
  });
}
