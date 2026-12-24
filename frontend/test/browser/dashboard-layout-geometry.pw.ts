import { mkdir } from "node:fs/promises";
import path from "node:path";
import { expect, test, type Page, type Route } from "@playwright/test";
import {
  child,
  ids,
  installApiFixture,
  PLAYWRIGHT_ORIGIN,
} from "./real-data-fixture";

const SCREENSHOT_DIR = process.env.DASHBOARD_SCREENSHOT_DIR?.trim() || "";

function respondJson(route: Route, data: unknown, status = 200) {
  const origin = route.request().headers()["origin"] ?? PLAYWRIGHT_ORIGIN;
  return route.fulfill({
    status,
    headers: {
      "access-control-allow-origin": origin,
      "access-control-allow-headers": "authorization,content-type,accept",
      "access-control-allow-methods": "GET,POST,PUT,PATCH,DELETE,OPTIONS",
    },
    contentType: "application/json",
    body: JSON.stringify(data),
  });
}

async function setupDashboardRoutes(page: Page) {
  await installApiFixture(page);

  await page
    .context()
    .route(
      "http://127.0.0.1:8000/profiles/children/*/reading-passport",
      async (route) => {
        if (route.request().method() === "OPTIONS") {
          return respondJson(route, null, 204);
        }
        return respondJson(route, {
          child_id: child.id,
          child_alias: child.alias,
          unlocked_stamps_count: 2,
          total_stamps_count: 4,
          streak_days: 3,
          gentle_message_vi:
            "Bé đã giữ nhịp đọc đều đặn 3 ngày liên tiếp — tiếp tục thật nhẹ nhàng nhé!",
          stamps: [
            {
              stamp_key: "first_read",
              title_vi: "Chuyến đọc đầu tiên",
              description_vi: "Hoàn thành buổi đọc đầu tiên cùng ViRead.",
              unlocked: true,
              progress_current: 1,
              progress_target: 1,
            },
            {
              stamp_key: "three_day_rhythm",
              title_vi: "Nhịp đọc 3 ngày",
              description_vi: "Duy trì đọc sách 3 ngày liên tiếp.",
              unlocked: true,
              progress_current: 3,
              progress_target: 3,
            },
            {
              stamp_key: "word_explorer",
              title_vi: "Nhà thám hiểm từ vựng",
              description_vi: "Ôn luyện 10 từ khó trên chuyến tàu 5 phút.",
              unlocked: false,
              progress_current: 6,
              progress_target: 10,
            },
            {
              stamp_key: "story_keeper",
              title_vi: "Người giữ truyện",
              description_vi: "Đọc trọn vẹn 5 cuốn sách yêu thích.",
              unlocked: false,
              progress_current: 2,
              progress_target: 5,
            },
          ],
        });
      },
    );

  await page
    .context()
    .route(
      "http://127.0.0.1:8000/profiles/children/*/encouragement-note",
      async (route) => {
        if (route.request().method() === "OPTIONS") {
          return respondJson(route, null, 204);
        }
        return respondJson(route, null);
      },
    );
}

async function maybeCapture(page: Page, filename: string) {
  if (!SCREENSHOT_DIR) return;
  await mkdir(SCREENSHOT_DIR, { recursive: true });
  await page.screenshot({
    path: path.join(SCREENSHOT_DIR, filename),
    fullPage: false,
  });
}

test("dashboard reading desk, 5-minute train CTA, and passport tab stay cleanly proportioned without text squishing", async ({
  page,
}, testInfo) => {
  await setupDashboardRoutes(page);

  const isDesktopProject = testInfo.project.name === "desktop";
  if (isDesktopProject) {
    // Match common 1280x720 Windows laptop viewport where the cramped layout broke hardest
    await page.setViewportSize({ width: 1280, height: 720 });
  }

  await page.goto("/dashboard", { waitUntil: "domcontentloaded" });
  await expect(
    page.getByRole("heading", { name: "Góc đọc gia đình" }),
  ).toBeVisible();

  // Only one profile is available. A family can start reading without clicking a picker.
  const childButton = page.getByTestId("header-child-switcher");
  await expect(childButton).toHaveAccessibleName(
    `Bé đang chọn: ${child.alias}, bấm để đổi`,
  );
  await expect(childButton).toHaveAttribute("aria-expanded", "false");

  await expect(page.getByRole("region", { name: "Chọn bé" })).toHaveCount(0);
  await expect(
    page.getByRole("link", { name: "Quản lý hồ sơ", exact: true }),
  ).toHaveAttribute("href", "/children");
  await expect(
    page.getByRole("link", { name: "Tạo hồ sơ bé", exact: true }),
  ).toHaveAttribute("href", "/children/new");
  const desk = page.getByTestId("family-reading-desk");
  const deskIllustration = page.locator(".desk-illustration");
  const trainCard = page.getByTestId("five-minute-train-cta-card");
  const trainLaunchBtn = page.getByTestId("five-minute-train-launch-btn");

  await expect(desk).toBeVisible();
  await expect(desk.getByRole("button", { name: /Cú/ })).toHaveCount(1);
  const practice = desk.getByRole("link", { name: "Ôn từ nhanh" });
  await expect(practice).toHaveAttribute(
    "href",
    `/entertainment?practice=1&childId=${ids.child}`,
  );
  await expect(practice).toBeVisible();
  expect((await practice.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  await expect(page.getByTestId("header-child-switcher")).toBeVisible();
  if (isDesktopProject) {
    await expect(deskIllustration).toBeVisible();
  } else {
    await expect(deskIllustration).toHaveCount(0);
  }
  await expect(trainCard).toBeVisible();
  await expect(
    page.getByRole("banner").getByTestId("viread-assistant-launcher"),
  ).toBeVisible();
  await expect(trainLaunchBtn).toHaveAttribute(
    "href",
    `/learning-train?childId=${ids.child}&from=dashboard`,
  );

  // Verify zero horizontal overflow
  const overflow = await page.evaluate(() => ({
    clientWidth: document.documentElement.clientWidth,
    scrollWidth: document.documentElement.scrollWidth,
  }));
  expect(overflow.scrollWidth).toBeLessThanOrEqual(overflow.clientWidth + 1);

  // Verify train card is outside the narrow reading desk
  const nestedInDesk = await page.evaluate(() => {
    const deskEl = document.querySelector(
      '[data-testid="family-reading-desk"]',
    );
    const trainEl = document.querySelector(
      '[data-testid="five-minute-train-cta-card"]',
    );
    return Boolean(deskEl && trainEl && deskEl.contains(trainEl));
  });
  expect(nestedInDesk).toBe(false);

  const deskBox = await desk.boundingBox();
  const illustrationBox = isDesktopProject
    ? await deskIllustration.boundingBox()
    : null;
  const trainBox = await trainCard.boundingBox();
  const trainHeadingBox = await trainCard.locator("h3").boundingBox();
  const trainBtnBox = await trainLaunchBtn.boundingBox();

  expect(deskBox).not.toBeNull();
  if (isDesktopProject) {
    expect(illustrationBox).not.toBeNull();
  }
  expect(trainBox).not.toBeNull();
  expect(trainHeadingBox).not.toBeNull();
  expect(trainBtnBox).not.toBeNull();

  if (isDesktopProject) {
    // Desk hero must stay compact & balanced (never stretched to 1000px+)
    expect(deskBox!.height).toBeLessThanOrEqual(460);
    expect(illustrationBox!.height).toBeLessThanOrEqual(460);
    // Train CTA must span full dashboard width and render horizontally with readable heading
    expect(trainBox!.width).toBeGreaterThanOrEqual(900);
    expect(trainHeadingBox!.width).toBeGreaterThanOrEqual(400);
    expect(trainHeadingBox!.height).toBeLessThanOrEqual(48);
    // Button sits on the right side of the heading rather than crushing it
    expect(trainBtnBox!.x).toBeGreaterThan(trainHeadingBox!.x + 300);
  } else {
    // On 390px mobile, container query stacks cleanly with full-width button
    expect(trainBox!.width).toBeGreaterThanOrEqual(320);
    expect(trainHeadingBox!.height).toBeLessThanOrEqual(56);
    expect(trainBtnBox!.width).toBeGreaterThanOrEqual(280);
  }

  const tiles = page.locator(
    '[data-testid="family-reading-desk"] img[data-activity-art]',
  );
  await expect(tiles).toHaveCount(3);
  const sheets = await tiles.evaluateAll(async (nodes) => {
    const images = nodes as HTMLImageElement[];
    await Promise.all(images.map((img) => img.decode()));
    return images.map((img) => img.currentSrc);
  });
  expect(new Set(sheets).size).toBe(1);
  expect(Number(new URL(sheets[0]).searchParams.get("w"))).toBeLessThanOrEqual(
    384,
  );
  await maybeCapture(page, `dashboard-bookshelf-${testInfo.project.name}.png`);

  // Switch to Reading Passport tab and verify full-width expansion
  await page.getByTestId("desk-tab-passport").click();
  const passportPanel = page.getByTestId("reading-passport-panel");
  await expect(passportPanel).toBeVisible();
  if (isDesktopProject) {
    await expect(deskIllustration).toBeHidden();
  }

  const passportBox = await passportPanel.boundingBox();
  expect(passportBox).not.toBeNull();
  if (isDesktopProject) {
    expect(passportBox!.width).toBeGreaterThanOrEqual(560);
  }

  const passportOverflow = await page.evaluate(() => ({
    clientWidth: document.documentElement.clientWidth,
    scrollWidth: document.documentElement.scrollWidth,
  }));
  expect(passportOverflow.scrollWidth).toBeLessThanOrEqual(
    passportOverflow.clientWidth + 1,
  );

  await maybeCapture(page, `dashboard-passport-${testInfo.project.name}.png`);

  // Switch back to Bookshelf tab and confirm illustration restores cleanly
  await page.getByTestId("desk-tab-bookshelf").click();
  if (isDesktopProject) {
    await expect(deskIllustration).toBeVisible();
  }
});

test("keeps the child switcher, reading and play usable on small phones, tablets and desktop with enlarged text", async ({
  page,
}, testInfo) => {
  test.skip(
    testInfo.project.name !== "desktop",
    "Uses explicit viewport sizes",
  );
  await installApiFixture(page, { childAlias: "Bé Minh Anh" });
  await page.setViewportSize({ width: 375, height: 667 });
  await page.goto("/dashboard");
  const picker = page.getByTestId("header-child-switcher");
  await picker.focus();
  await page.keyboard.press("ArrowDown");
  await expect(page.getByRole("option", { name: /Bé Minh Anh/ })).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(picker).toBeFocused();
  const practice = page.getByTestId("quick-practice-link");
  await expect(practice).toHaveAttribute(
    "href",
    `/entertainment?practice=1&childId=${ids.child}`,
  );

  for (const [width, height, scale] of [
    [320, 568, 100],
    [375, 667, 100],
    [768, 1024, 100],
    [1440, 900, 100],
    [375, 667, 150],
  ]) {
    await page.setViewportSize({ width, height });
    await page.evaluate((value) => {
      document.documentElement.style.fontSize = value + "%";
    }, scale);
    await expect(picker).toBeVisible();
    await expect(practice).toBeVisible();
    if (width === 320 && scale === 100) {
      await page.evaluate(() =>
        window.scrollTo({ top: 0, behavior: "instant" }),
      );
      const choose = page
        .getByTestId("family-reading-desk")
        .getByRole("button", { name: "Chọn sách" });
      const cta = await choose.boundingBox();
      const nav = await page.getByTestId("mobile-bottom-nav").boundingBox();
      expect(cta).not.toBeNull();
      expect(nav).not.toBeNull();
      expect(cta!.y + cta!.height).toBeLessThanOrEqual(nav!.y);
    }
    await practice.scrollIntoViewIfNeeded();
    await practice.click({ trial: true });
    const pageWidth = await page.evaluate(() => ({
      layout: document.documentElement.clientWidth,
      content: document.documentElement.scrollWidth,
    }));
    expect(
      pageWidth.content,
      String(width) + "px at " + String(scale) + "%",
    ).toBeLessThanOrEqual(pageWidth.layout + 1);
    if (width < 1280) {
      const launcher = page
        .getByRole("banner")
        .getByTestId("viread-assistant-launcher");
      await expect(launcher).toBeVisible({ timeout: 4000 });
      const headerControls = await page
        .getByRole("banner")
        .locator("button:visible, a:visible")
        .evaluateAll((items) =>
          items.map((item) => {
            const rect = item.getBoundingClientRect();
            return {
              label: item.getAttribute("aria-label"),
              width: rect.width,
              height: rect.height,
              start: rect.left,
              end: rect.right,
            };
          }),
        );
      for (const area of headerControls) {
        expect(
          Math.min(area.width, area.height),
          area.label ?? "header control",
        ).toBeGreaterThanOrEqual(44);
        expect(area.start).toBeGreaterThanOrEqual(0);
        expect(area.end).toBeLessThanOrEqual(width + 1);
      }
      const sorted = headerControls.sort(
        (left, right) => left.start - right.start,
      );
      for (let index = 1; index < sorted.length; index++) {
        expect(sorted[index].start).toBeGreaterThanOrEqual(
          sorted[index - 1].end - 1,
        );
      }
      const mobile = page.getByTestId("mobile-bottom-nav");
      await expect(
        mobile.getByRole("link", { name: "Chơi", exact: true }),
      ).toHaveAttribute("href", "/entertainment");
      await mobile.getByRole("button", { name: "Thêm" }).click();
      await expect(
        page.getByRole("dialog").getByRole("link", { name: "Tiến bộ" }),
      ).toHaveAttribute("href", "/reports");
      await page.keyboard.press("Escape");
      await expect(mobile.getByRole("button", { name: "Thêm" })).toBeFocused();
    } else {
      for (const href of ["/books", "/book-scanner", "/entertainment"]) {
        await expect(
          page.locator('.parent-nav-links a[href="' + href + '"]'),
        ).toBeVisible();
      }
    }
    await page.evaluate(() => window.scrollTo({ top: 0, behavior: "instant" }));
    await maybeCapture(page, "dashboard-" + width + "-" + scale + ".png");
  }
});

test("Arabic mobile navigation preserves the direction and keeps all five controls accessible", async ({
  page,
}, testInfo) => {
  test.skip(testInfo.project.name !== "mobile", "Uses a mobile browser");
  await installApiFixture(page);
  await page
    .context()
    .addCookies([
      { name: "viread_locale", value: "ar", url: PLAYWRIGHT_ORIGIN },
    ]);
  await page.addInitScript((id) => {
    localStorage.setItem("viread:locale:guest", "ar");
    localStorage.setItem("viread:locale:user:" + id, "ar");
  }, ids.parent);
  await page.setViewportSize({ width: 375, height: 812 });
  await page.goto("/dashboard");
  await expect(page.locator("html")).toHaveAttribute("dir", "rtl");
  await page.getByTestId("header-child-switcher").click();
  await page.getByRole("option", { name: /Bé API/ }).click();
  await expect(
    page.getByRole("link", { name: "مراجعة سريعة للكلمات" }),
  ).toHaveAttribute("href", `/entertainment?practice=1&childId=${ids.child}`);
  const nav = page.getByTestId("mobile-bottom-nav");
  await expect(nav.getByRole("link", { name: "العب" })).toHaveAttribute(
    "href",
    "/entertainment",
  );
  const touchSizes = await nav.locator("button, a").evaluateAll((items) =>
    items.map((item) => {
      const box = item.getBoundingClientRect();
      return Math.min(box.width, box.height);
    }),
  );
  expect(touchSizes).toHaveLength(5);
  expect(Math.min(...touchSizes)).toBeGreaterThanOrEqual(44);
  expect(
    await page.evaluate(
      () =>
        document.documentElement.scrollWidth -
        document.documentElement.clientWidth,
    ),
  ).toBeLessThanOrEqual(1);
  const launcher = page
    .getByRole("banner")
    .getByTestId("viread-assistant-launcher");
  await expect(launcher).toBeVisible();
  await maybeCapture(page, "dashboard-ar-375.png");
  await launcher.click();
  await expect(page.getByTestId("viread-assistant-panel")).toBeVisible();
  await page.getByTestId("viread-assistant-hide").click();
  const restore = page
    .getByRole("banner")
    .getByTestId("viread-assistant-hidden-tab")
    .getByRole("button");
  await expect(restore).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(launcher).toBeFocused();
});

test("multi-child family requires an explicit choice and preserves the selected child's practice route", async ({
  page,
}) => {
  const second = {
    id: "22222222-2222-4222-8222-222222222229",
    alias: "Bé thứ hai",
    grade: 3,
  };
  const api = await installApiFixture(page, { additionalChildren: [second] });
  await page.goto("/dashboard");
  const chooser = page.getByRole("region", { name: "Chọn bé" });
  const first = chooser.getByRole("button", {
    name: `${child.alias}, lớp ${child.grade}`,
  });
  const other = chooser.getByRole("button", {
    name: `${second.alias}, lớp ${second.grade}`,
  });
  await expect(first).toHaveAttribute("aria-pressed", "false");
  await expect(other).toHaveAttribute("aria-pressed", "false");
  await expect(page.getByTestId("quick-practice-link")).toHaveCount(0);
  await first.click();
  await expect(first).toHaveAttribute("aria-pressed", "true");
  await expect(other).toHaveAttribute("aria-pressed", "false");
  await expect(page.getByTestId("header-child-switcher")).toHaveAccessibleName(
    new RegExp(child.alias),
  );
  await expect(page.getByTestId("quick-practice-link")).toHaveAttribute(
    "href",
    `/entertainment?practice=1&childId=${ids.child}`,
  );
  expect(api.unexpected).toEqual([]);
});

for (const reason of ["invalid", "change", "missing"]) {
  test(`single-child explicit ${reason} chooser does not silently select a child`, async ({
    page,
  }) => {
    await installApiFixture(page);
    await page.goto(`/dashboard?focus=child-selection&reason=${reason}`);
    const choice = page
      .getByRole("region", { name: "Chọn bé" })
      .getByRole("button", { name: `${child.alias}, lớp ${child.grade}` });
    await expect(choice).toHaveAttribute("aria-pressed", "false");
    await expect(page.getByTestId("quick-practice-link")).toHaveCount(0);
    await choice.click();
    await expect(page).toHaveURL(/\/dashboard$/);
    await expect(
      page.getByTestId("header-child-switcher"),
    ).toHaveAccessibleName(new RegExp(child.alias));
    await expect(page.getByTestId("quick-practice-link")).toHaveAttribute(
      "href",
      `/entertainment?practice=1&childId=${ids.child}`,
    );
  });
}
