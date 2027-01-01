import { mkdir } from "node:fs/promises";
import path from "node:path";
import { expect, test } from "@playwright/test";
import {
  completeReadingReview,
  installReadingExperience,
} from "./reading-experience-fixture";
import { child, ids, PLAYWRIGHT_ORIGIN } from "./real-data-fixture";

test("one tap after the reading review opens the selected child's word game without restarting the mic", async ({
  page,
}, testInfo) => {
  if (testInfo.project.name === "mobile")
    await page.setViewportSize({ width: 375, height: 812 });
  await page.addInitScript(({ parent, child }) => {
    sessionStorage.setItem("viread:selected-child:" + parent, child);
  }, ids);
  const fixture = await installReadingExperience(page, {
    restored: true,
    incorrectCount: 2,
    stt: "mèo",
  });
  await page.getByRole("button", { name: "Đồng ý, đọc lại" }).click();
  await expect.poll(() => fixture.events.length, { timeout: 25_000 }).toBe(1);
  await completeReadingReview(page);
  const next = page.getByTestId("reading-next-actions");
  const practice = next.getByRole("link", { name: "Ôn từ nhanh" });
  await expect(practice).toHaveAttribute(
    "href",
    `/entertainment?practice=1&childId=${ids.child}`,
  );
  await expect(
    next.getByRole("link", { name: "Đọc lại phần này" }),
  ).toBeVisible();
  await expect(
    next.getByRole("link", { name: "Đọc cuốn khác" }),
  ).toHaveAttribute("href", /\/books/);
  await expect(page.getByText("67%", { exact: true })).toBeVisible();
  await expect(practice).toBeInViewport();
  if (testInfo.project.name === "mobile") {
    const helper = page.getByTestId("viread-assistant-launcher");
    await expect(helper).toBeVisible();
    const launchBox = await helper.boundingBox();
    const practiceBox = await practice.boundingBox();
    expect(launchBox!.y + launchBox!.height).toBeLessThanOrEqual(
      practiceBox!.y,
    );
  }
  const dir = process.env.DASHBOARD_SCREENSHOT_DIR?.trim();
  if (dir) {
    await mkdir(dir, { recursive: true });
    await page.screenshot({
      path: path.join(dir, "reading-choices-" + testInfo.project.name + ".png"),
    });
  }
  const callsBefore = fixture.sttCalls();
  await page.route(
    "http://127.0.0.1:8000/learning/children/" +
      child.id +
      "/recommendations**",
    async (route) => {
      const headers = {
        "access-control-allow-origin": PLAYWRIGHT_ORIGIN,
        "access-control-allow-headers": "authorization,content-type,accept",
        "access-control-allow-methods": "GET,OPTIONS",
      };
      if (route.request().method() === "OPTIONS")
        return route.fulfill({ status: 204, headers });
      return route.fulfill({
        headers,
        json: {
          child_id: child.id,
          child_alias: child.alias,
          child_grade: child.grade,
          mascot_greeting_vi: "Mình cùng chơi nhé!",
          natural_break_reminder_vi: "",
          focus_difficult_words: ["mèo", "hai con voi"],
          practice_pictures: [
            {
              word: "mèo",
              count: 1,
              sprite_key: "art_1f408",
              color_hex: "#1F8A4C",
              color_stroke_hex: "#11522C",
              color_light_hex: "#73DC9D",
              illustration: { subject: "🐈", companion: null, effect: "still" },
            },
            {
              word: "hai con voi",
              count: 2,
              sprite_key: "art_1f418",
              color_hex: "#1F8A4C",
              color_stroke_hex: "#11522C",
              color_light_hex: "#73DC9D",
              illustration: { subject: "🐘", companion: null, effect: "still" },
            },
          ],
          primary_recommendation: {
            game_key: "MEMORY_GAME",
            zone_title_vi: "Trí nhớ",
            game_title_vi: "Nhớ tranh",
            reason_vi: "Cùng ôn từ.",
            suggested_mode: "GUIDED_RECALL",
            suggested_difficulty: 2,
            href: "/entertainment/memory-game",
            priority: 1,
          },
          recommendations: [],
        },
      });
    },
  );
  await practice.click();
  await expect(page).toHaveURL(
    `/entertainment?practice=1&childId=${ids.child}`,
  );
  await expect(
    page
      .getByTestId("practice-choices")
      .getByRole("button", { name: "mèo", exact: true }),
  ).toBeVisible();
  const cue = page.getByTestId("practice-cue");
  await expect(cue.locator('[data-subject="🐈"]')).toHaveCount(1);
  await expect(cue).not.toContainText("mèo");
  await expect(cue.locator("defs image")).toHaveAttribute(
    "href",
    /^\/images\/play-learn\/words-\w+\.webp$/,
  );
  await page
    .getByTestId("practice-choices")
    .getByRole("button", { name: "mèo", exact: true })
    .click();
  await expect(cue.locator('[data-subject="🐘"]')).toHaveCount(2);
  await expect(cue.locator('[data-subject="🐈"]')).toHaveCount(0);
  await expect(cue).not.toContainText("hai con voi");
  await expect(page.getByRole("link", { name: "Về tủ sách" })).toHaveAttribute(
    "href",
    "/books",
  );
  expect(
    await page.evaluate(
      () =>
        (window as unknown as { __readingProbe: { activeTracks: number } })
          .__readingProbe.activeTracks,
    ),
  ).toBe(0);
  expect(fixture.sttCalls()).toBe(callsBefore);
  expect(fixture.unexpected).toEqual([]);
});
