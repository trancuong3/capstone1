import { expect, test, type Page } from "@playwright/test";
import {
  assertCleanHarness,
  attachPageErrorCollector,
  ids,
  installE2eSuiteFixture,
} from "./fixtures";
import {
  assert200PercentZoomReachable,
  assertTopBarZoomReachable,
  assertTouchTargetsAndNoOverlap,
  assertZeroHorizontalOverflow,
  waitForRouteSettled,
} from "./geometry-audit";

async function openParentTasks(page: Page, stacked = false) {
  const avatar = page.locator("[data-ai-task-return]");
  const action = page.getByTestId("menu-ai-tasks-trigger");
  if (stacked) {
    // Exercise stacking in isolation while a modal intentionally blocks pointer input.
    await avatar.dispatchEvent("click");
    await action.dispatchEvent("click");
  } else {
    await page.getByRole("button", { name: "Mở menu tài khoản" }).click();
    await expect(action).toBeVisible();
    await auditMinTouchHeight(
      page,
      '[data-testid="menu-ai-tasks-trigger"]',
      "Parent tasks",
      44,
    );
    await action.click();
  }
  await expect(page.getByTestId("global-task-center-panel")).toBeVisible();
  await expect(page.locator("#parent-account-menu")).toHaveCount(0);
  return avatar;
}

async function auditMinTouchHeight(
  page: Page,
  selector: string,
  label: string,
  minHeight = 44,
) {
  const boxes = await page.locator(selector).evaluateAll((els) =>
    els
      .filter((el) => {
        const style = window.getComputedStyle(el);
        return style.display !== "none" && style.visibility !== "hidden";
      })
      .map((el) => {
        const r = el.getBoundingClientRect();
        return {
          width: r.width,
          height: r.height,
          text:
            el.getAttribute("aria-label") ??
            el.textContent?.trim() ??
            el.tagName,
        };
      }),
  );
  expect(boxes.length, `[${label}] Expected visible controls`).toBeGreaterThan(
    0,
  );
  for (const box of boxes) {
    expect(
      Math.round(box.height),
      `[${label}] "${box.text}" height ${box.height}px < ${minHeight}px`,
    ).toBeGreaterThanOrEqual(minHeight);
  }
}

test.describe("Tier 5: Adversarial Geometry, State, Persona & Modal Hardening", () => {
  test("Gap 1: 200% zoom & narrow mobile (195x422 / 320x568) keep [data-reading-topbar] controls unclipped and >= 44px", async ({
    page,
  }, testInfo) => {
    const isMobile = testInfo.project.name === "mobile";
    const state = await installE2eSuiteFixture(page, {
      seedChildId: ids.child1,
      readingImageMode: "valid",
      readingLineCount: 16,
    });
    const errors = attachPageErrorCollector(page);

    await page.goto(`/reading/${ids.session1}?state=reading`);
    await expect(
      page.getByRole("button", { name: "Nghe đọc mẫu cả trang" }),
    ).toBeVisible();

    // 1. Standard 200% CSS zoom check on project viewport (390x844 or 1440x1000)
    await assert200PercentZoomReachable(
      page,
      `${testInfo.project.name}:zoom200`,
    );

    // 2. Narrow CSS viewport check (195x422 mobile / 720x500 desktop) without zoom scaling
    await page.evaluate(() => {
      document.documentElement.style.zoom = "";
    });
    if (isMobile) {
      await page.setViewportSize({ width: 195, height: 422 });
      await assertTopBarZoomReachable(page, "mobile:195x422");

      const pagePill = page.locator('[data-reading-page-pill="true"]');
      const pillBox = await pagePill.boundingBox();
      expect(pillBox).not.toBeNull();
      expect(Math.round(pillBox!.width)).toBeGreaterThanOrEqual(44);
      expect(Math.round(pillBox!.height)).toBeGreaterThanOrEqual(44);

      await page.setViewportSize({ width: 320, height: 568 });
      await assertTopBarZoomReachable(page, "mobile:320x568");
      await assertZeroHorizontalOverflow(page, "mobile:320x568");

      // Gap A: 360x800 and 375x667 wrap cleanly instead of clipping PageOptions under .reading-shell
      for (const dims of [
        { width: 360, height: 800 },
        { width: 375, height: 667 },
      ]) {
        const tag = `mobile:${dims.width}x${dims.height}`;
        await page.setViewportSize(dims);
        await assertTopBarZoomReachable(page, tag);
        await assertZeroHorizontalOverflow(page, tag);
        const topBarBox = await page
          .locator('[data-reading-topbar="true"]')
          .boundingBox();
        expect(topBarBox).not.toBeNull();
        expect(topBarBox!.height).toBeLessThan(110);
      }

      // Gap A: wide-pill locale (es "Página 1 de 2") at 390x844 wraps without clipping
      await page.setViewportSize({ width: 390, height: 844 });
      await page.evaluate(() => {
        document.cookie = "viread_locale=es; Path=/; SameSite=Lax";
        window.localStorage.setItem("viread:locale:guest", "es");
      });
      await page.reload();
      await expect(
        page.locator('[data-reading-page-pill="true"]'),
      ).toContainText("Página");
      await assertTopBarZoomReachable(page, "mobile:es:390x844");
      await assertZeroHorizontalOverflow(page, "mobile:es:390x844");
      const esTopBarBox = await page
        .locator('[data-reading-topbar="true"]')
        .boundingBox();
      expect(esTopBarBox).not.toBeNull();
      expect(esTopBarBox!.height).toBeLessThan(110);
      await page.evaluate(() => {
        document.cookie = "viread_locale=vi; Path=/; SameSite=Lax";
        window.localStorage.setItem("viread:locale:guest", "vi");
      });
    } else {
      await page.setViewportSize({ width: 720, height: 500 });
      await assertTopBarZoomReachable(page, "desktop:720x500");

      // Gap C: BookPageViewer desktop h1.book-title does not truncate with ellipsis
      await page.setViewportSize({ width: 1440, height: 1000 });
      const titleOverflow = await page
        .locator("h1.book-title")
        .evaluate((el) => getComputedStyle(el).textOverflow);
      expect(titleOverflow).not.toBe("ellipsis");
    }

    assertCleanHarness(state, errors);
  });

  test("Gap 2: Retry-mode pause/resume does not end session prematurely, and mid-TTS page turn advances cleanly", async ({
    page,
  }) => {
    // 1. Retry-mode pause/resume with restoredPracticeState
    const retryState = await installE2eSuiteFixture(page, {
      seedChildId: ids.child1,
      restoredPracticeState: true,
    });
    const retryErrors = attachPageErrorCollector(page);

    await page.goto(`/reading/${ids.session1}?state=reading`);
    const retryDialog = page.getByRole("dialog", {
      name: "Mình đọc lại những từ này nhé?",
    });
    await expect(retryDialog).toBeVisible();
    await retryDialog.getByRole("button", { name: "Đồng ý, đọc lại" }).click();
    await expect(retryDialog).toHaveCount(0);
    await expect(
      page.getByRole("button", { name: "Hoàn thành đọc lại" }),
    ).toBeVisible();

    await page.getByRole("button", { name: "Tạm dừng buổi đọc" }).click();
    const pauseDialog = page.getByRole("dialog", {
      name: "Bé đang nghỉ một chút",
    });
    await expect(pauseDialog).toBeVisible();
    await pauseDialog.getByRole("button", { name: "Đọc tiếp" }).click();
    await expect(pauseDialog).toHaveCount(0);

    expect(retryState.readingFinished).toBe(false);
    await expect(
      page.getByRole("button", { name: "Hoàn thành đọc lại" }),
    ).toBeVisible();
    expect(
      retryState.requests.some((req) =>
        req.startsWith(`POST /reading/sessions/${ids.session1}/finish`),
      ),
    ).toBe(false);

    assertCleanHarness(retryState, retryErrors);

    // 2. Mid-TTS page turn: start sample audio, immediately turn to page 2
    const turnState = await installE2eSuiteFixture(page, {
      seedChildId: ids.child1,
    });
    const turnErrors = attachPageErrorCollector(page);

    await page.goto(`/reading/${ids.session1}?state=reading`);
    await expect(
      page.getByRole("button", { name: "Nghe đọc mẫu cả trang" }),
    ).toBeVisible();
    await page.getByRole("button", { name: "Nghe đọc mẫu cả trang" }).click();
    await expect.poll(() => turnState.ttsRequests).toBeGreaterThanOrEqual(1);
    await page.getByRole("button", { name: "Trang tiếp theo" }).click();

    await expect
      .poll(() =>
        turnState.requests.some((req) =>
          req.startsWith(`POST /reading/sessions/${ids.session1}/navigate`),
        ),
      )
      .toBe(true);
    await expect(page.getByText(/Trang 2 · Đã đọc/)).toBeVisible();

    assertCleanHarness(turnState, turnErrors);
  });

  test("Gap 3: Male teacher persona keeps correct answer characters ('Cô Tấm', 'cô tiên') verbatim on comprehension mistake", async ({
    page,
  }) => {
    const verbatimAnswer = "Cô Tấm và cô tiên";
    const state = await installE2eSuiteFixture(page, {
      seedChildId: ids.child1,
      comprehensionCorrectAnswer: verbatimAnswer,
    });
    const errors = attachPageErrorCollector(page);

    await page.goto(`/reading/${ids.session1}?state=reading`);
    await page.getByRole("button", { name: "Giọng đọc", exact: true }).click();
    const voiceDialog = page.getByRole("dialog", { name: "Giọng đọc mẫu" });
    await expect(voiceDialog).toBeVisible();
    await voiceDialog.getByRole("radio", { name: /Thầy Nam/ }).check();
    await voiceDialog.getByRole("button", { name: "Đóng hộp thoại" }).click();
    await expect(voiceDialog).toHaveCount(0);

    await page.getByRole("button", { name: "Kết thúc buổi đọc" }).click();
    await page
      .getByRole("dialog", { name: "Bé muốn nghỉ hôm nay?" })
      .getByRole("button", { name: "Lưu và dừng" })
      .click();

    await expect(
      page.getByRole("heading", { name: "Mình cùng trả lời nhé" }),
    ).toBeVisible();
    await page.getByRole("button", { name: /Chú voi/ }).click();

    await expect(
      page.getByText(`Đáp án đúng là ${verbatimAnswer}.`),
    ).toBeVisible();
    await expect(
      page.getByRole("button", { name: /Cô Tấm và cô tiên/ }),
    ).toBeDisabled();
    await expect(page.getByText(/Thầy Tấm|thầy tiên/)).toHaveCount(0);

    assertCleanHarness(state, errors);
  });

  test("Gap 4 & 8: Touch target >= 44px audit on secondary routes, VoiceSettings switches & secondary overlays", async ({
    page,
  }, testInfo) => {
    const isMobile = testInfo.project.name === "mobile";
    const touchMin = isMobile ? 44 : 36;
    const longTitle =
      "Truyện cổ tích Việt Nam về cô Tấm dịu hiền và những bài học nhân ái dành cho thiếu nhi";

    const state = await installE2eSuiteFixture(page, {
      seedChildId: ids.child1,
      longBookTitle: longTitle,
      privateBookSubmissions: true,
    });
    const errors = attachPageErrorCollector(page);

    // 1. /books with long Vietnamese title: zero overflow + desktop book-card not single-line truncated
    await page.goto("/books");
    await waitForRouteSettled(page);
    await assertZeroHorizontalOverflow(
      page,
      `${testInfo.project.name}:long-title:/books`,
    );
    if (!isMobile) {
      const titleOverflow = await page
        .locator("h2.book-title")
        .first()
        .evaluate((el) => getComputedStyle(el).textOverflow);
      expect(titleOverflow).not.toBe("ellipsis");
    }

    // 2. /books/[bookId]: #reading-end-page select + BookContentReportDialog overlay
    await page.goto(`/books/${ids.book1}`);
    await waitForRouteSettled(page);
    await auditMinTouchHeight(
      page,
      "#reading-end-page",
      "book-detail end-page",
      touchMin,
    );
    await page.getByRole("button", { name: "Báo lỗi sách" }).click();
    await expect(page.getByRole("dialog")).toBeVisible();
    await assertZeroHorizontalOverflow(
      page,
      `${testInfo.project.name}:report-dialog`,
    );
    await page.keyboard.press("Escape");

    // 3. /my-books/[bookId]: overview chips >= 44px on desktop/tablet (or inside <details> on mobile)
    await page.goto(`/my-books/${ids.privateBook1}`);
    await waitForRouteSettled(page);
    if (isMobile) {
      await page.locator("details summary").first().click();
    }
    await auditMinTouchHeight(
      page,
      '[aria-label="Tổng quan nhanh trạng thái các trang"] button',
      "private-book overview chips",
      44,
    );

    // 4. /entertainment/picture-description: back link >= 44px
    await page.goto("/entertainment/picture-description");
    await waitForRouteSettled(page);
    await auditMinTouchHeight(
      page,
      'main a[href="/entertainment"]',
      "picture-description back link",
      44,
    );

    // 5. /reading/[sessionId]: ReadingAutomationSettings switch labels >= 44px + LanguageSelector on /settings
    await page.goto(`/reading/${ids.session1}?state=reading`);
    await page.getByRole("button", { name: "Giọng đọc", exact: true }).click();
    const voiceDialog = page.getByRole("dialog", { name: "Giọng đọc mẫu" });
    await expect(voiceDialog).toBeVisible();
    await auditMinTouchHeight(
      page,
      'label:has(input[role="switch"])',
      "ReadingAutomationSettings switch label",
      44,
    );
    await page.keyboard.press("Escape");
    await expect(voiceDialog).toHaveCount(0);

    await page.goto("/settings");
    await waitForRouteSettled(page);
    const langTrigger = page
      .locator("#main-content")
      .getByRole("button", { name: /Chọn ngôn ngữ giao diện/i });
    await langTrigger.click();
    await assertZeroHorizontalOverflow(
      page,
      `${testInfo.project.name}:language-selector-open`,
    );
    if (isMobile) {
      // Gap B: LanguageSelector mobile bottom sheet locks scroll, traps Tab/Shift+Tab, and restores focus on Escape
      const langSheet = page.locator('[data-language-sheet="true"]');
      await expect(langSheet).toBeVisible();
      expect(await page.evaluate(() => document.body.style.overflow)).toBe(
        "hidden",
      );
      await page.keyboard.press("Tab");
      const inSheetAfterTab = await page.evaluate(() =>
        Boolean(
          document.activeElement?.closest('[data-language-sheet="true"]'),
        ),
      );
      expect(inSheetAfterTab).toBe(true);
      await page.keyboard.press("Shift+Tab");
      await page.keyboard.press("Shift+Tab");
      const inSheetAfterShiftTab = await page.evaluate(() =>
        Boolean(
          document.activeElement?.closest('[data-language-sheet="true"]'),
        ),
      );
      expect(inSheetAfterShiftTab).toBe(true);
      await page.keyboard.press("Escape");
      await expect(langSheet).toHaveCount(0);
      expect(await page.evaluate(() => document.body.style.overflow)).toBe("");
      await expect(langTrigger).toBeFocused();
    } else {
      // Iteration 6 Gap 1: /settings desktop <Card overflow="visible"> must NOT clip [data-language-popover="true"] or block [role="option"] clicks
      const langPopover = page.locator('[data-language-popover="true"]');
      await expect(langPopover).toBeVisible();
      const popoverOptions = langPopover.getByRole("option");
      expect(await popoverOptions.count()).toBeGreaterThan(2);

      const englishOption = popoverOptions
        .filter({ hasText: "English" })
        .first();
      await expect(englishOption).toBeVisible();

      const hitTest = await page.evaluate(() => {
        const popover = document.querySelector<HTMLElement>(
          '[data-language-popover="true"]',
        );
        if (!popover) return null;
        const pRect = popover.getBoundingClientRect();
        const options = Array.from(
          popover.querySelectorAll<HTMLElement>('[role="option"]'),
        );
        const english = options.find((el) =>
          el.textContent?.includes("English"),
        );
        const eRect = english?.getBoundingClientRect();
        let clippedByAncestor: string | null = null;
        let cur: HTMLElement | null = popover.parentElement;
        while (cur && cur !== document.body) {
          const style = window.getComputedStyle(cur);
          if (
            style.overflowX === "hidden" ||
            style.overflowY === "hidden" ||
            style.overflowX === "clip" ||
            style.overflowY === "clip"
          ) {
            const aRect = cur.getBoundingClientRect();
            if (
              pRect.bottom > aRect.bottom + 0.5 ||
              pRect.top < aRect.top - 0.5 ||
              pRect.right > aRect.right + 0.5 ||
              pRect.left < aRect.left - 0.5
            ) {
              clippedByAncestor = cur.className || cur.tagName;
              break;
            }
          }
          cur = cur.parentElement;
        }
        const hitEl =
          eRect && eRect.width > 0 && eRect.height > 0
            ? document.elementFromPoint(
                eRect.left + eRect.width / 2,
                eRect.top + eRect.height / 2,
              )
            : null;
        return {
          popoverHeight: pRect.height,
          popoverTop: pRect.top,
          popoverBottom: pRect.bottom,
          popoverLeft: pRect.left,
          popoverRight: pRect.right,
          viewportWidth: window.innerWidth,
          viewportHeight: window.innerHeight,
          clippedByAncestor,
          englishInsideViewport: Boolean(
            eRect &&
            eRect.top >= 0 &&
            eRect.left >= 0 &&
            eRect.bottom <= window.innerHeight &&
            eRect.right <= window.innerWidth,
          ),
          englishHitMatchesOption: Boolean(
            hitEl && english && (hitEl === english || english.contains(hitEl)),
          ),
        };
      });

      expect(hitTest).not.toBeNull();
      expect(hitTest!.clippedByAncestor).toBeNull();
      expect(hitTest!.popoverHeight).toBeGreaterThan(200);
      expect(hitTest!.popoverLeft).toBeGreaterThanOrEqual(0);
      expect(hitTest!.popoverRight).toBeLessThanOrEqual(hitTest!.viewportWidth);
      expect(hitTest!.popoverTop).toBeGreaterThanOrEqual(0);
      expect(hitTest!.popoverBottom).toBeLessThanOrEqual(
        hitTest!.viewportHeight,
      );
      expect(hitTest!.englishInsideViewport).toBe(true);
      expect(hitTest!.englishHitMatchesOption).toBe(true);

      // Real Playwright pointer click switches locale to English, then restore 'vi'
      await englishOption.click();
      await expect(langPopover).toHaveCount(0);
      await expect
        .poll(() => page.evaluate(() => document.documentElement.lang))
        .toBe("en");

      const enTrigger = page
        .locator("#main-content")
        .getByRole("button", { name: /Select interface language/i });
      await expect(enTrigger).toBeFocused();
      await enTrigger.click();
      const restoredPopover = page.locator('[data-language-popover="true"]');
      await expect(restoredPopover).toBeVisible();
      await restoredPopover
        .getByRole("option")
        .filter({ hasText: "Tiếng Việt" })
        .first()
        .click();
      await expect(restoredPopover).toHaveCount(0);
      await expect
        .poll(() => page.evaluate(() => document.documentElement.lang))
        .toBe("vi");

      // Re-open and verify Escape closes cleanly and restores focus
      await langTrigger.click();
      await expect(langPopover).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(langPopover).toHaveCount(0);
      await expect(langTrigger).toBeFocused();
    }

    // Gap C: /reading-management filter/link/checkbox heights & non-colliding text-muted buttons
    await page.goto("/reading-management");
    await waitForRouteSettled(page);
    await auditMinTouchHeight(
      page,
      '[aria-label="Lọc sách đã lưu"] button, [data-collection-id] a, label:has(input[type="checkbox"])',
      "reading-management filters, openBook, and reminder toggle",
      touchMin,
    );
    const endButtons = page.getByRole("button", { name: "Kết thúc" });
    const endButtonCount = await endButtons.count();
    for (let idx = 0; idx < endButtonCount; idx += 1) {
      const classes = (await endButtons.nth(idx).getAttribute("class")) ?? "";
      const tokens = classes.split(/\s+/);
      expect(tokens).toContain("text-muted");
      expect(tokens).not.toContain("text-ink");
    }

    assertCleanHarness(state, errors);
  });

  test("Gap 5: MobileMoreSheet focus trap/scroll-lock/restore, pageOptionsOpen interrupt guard & non-escapable modal", async ({
    page,
  }, testInfo) => {
    const isMobile = testInfo.project.name === "mobile";
    const state = await installE2eSuiteFixture(page, {
      seedChildId: ids.child1,
    });
    const errors = attachPageErrorCollector(page);

    if (isMobile) {
      // 1. MobileMoreSheet scroll-lock, Tab trap, Escape close & focus restore
      await page.goto("/dashboard");
      await waitForRouteSettled(page);
      const moreButton = page
        .getByTestId("mobile-bottom-nav")
        .getByRole("button", { name: /Thêm/ });
      await moreButton.click();
      const sheet = page.getByRole("dialog", { name: "Tính năng khác" });
      await expect(sheet).toBeVisible();
      expect(await page.evaluate(() => document.body.style.overflow)).toBe(
        "hidden",
      );

      await page.keyboard.press("Tab");
      const activeSheetId = await page.evaluate(
        () =>
          document.activeElement
            ?.closest('[role="dialog"]')
            ?.getAttribute("id") ?? "",
      );
      expect(activeSheetId).toBe("parent-mobile-more-sheet");

      await page.keyboard.press("Escape");
      await expect(sheet).toHaveCount(0);
      expect(await page.evaluate(() => document.body.style.overflow)).toBe("");

      // 2. pageOptionsOpen stays closed after exclusive pause interrupt
      await page.goto(`/reading/${ids.session1}?state=reading`);
      await page.getByRole("button", { name: "Tùy chọn trang" }).click();
      const optionsDialog = page.getByRole("dialog", {
        name: "Tùy chọn trang",
      });
      await expect(optionsDialog).toBeVisible();

      // Simulate an async interrupt triggering pause while the Page Options sheet is open
      await page.evaluate(() => {
        document
          .querySelector<HTMLButtonElement>(
            'button[aria-label="Tạm dừng buổi đọc"]',
          )
          ?.click();
      });
      const pauseDialog = page.getByRole("dialog", {
        name: "Bé đang nghỉ một chút",
      });
      await expect(pauseDialog).toBeVisible();
      await pauseDialog.getByRole("button", { name: "Đọc tiếp" }).click();
      await expect(pauseDialog).toHaveCount(0);
      await expect(optionsDialog).toHaveCount(0);
    }

    // 3. Non-escapable ReadingStatusDialog (microphone-denied) ignores Escape + page picker modal works
    await page.goto(`/reading/${ids.session1}?state=microphone-denied`);
    const micDialog = page.getByRole("dialog", {
      name: "Mình chưa nghe thấy giọng bé",
    });
    await expect(micDialog).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(micDialog).toBeVisible();

    // 4. Error boundary states: stt-error, reconnecting, page-confidence-low
    for (const errState of [
      { query: "stt-error", title: "Mình chưa nghe rõ" },
      { query: "reconnecting", title: "Đợi mình một chút nhé…" },
      { query: "page-confidence-low", title: "Mình chưa nhìn rõ trang sách" },
    ]) {
      await page.goto(`/reading/${ids.session1}?state=${errState.query}`);
      await expect(
        page.getByRole("dialog", { name: errState.title }),
      ).toBeVisible();
      await assertZeroHorizontalOverflow(
        page,
        `${testInfo.project.name}:${errState.query}`,
      );
    }

    // Open Chọn trang (pickerIndex) from page-confidence-low
    await page
      .getByRole("dialog")
      .getByRole("button", { name: "Chọn trang" })
      .click();
    await expect(
      page.getByRole("dialog", { name: "Bé đang đọc trang nào?" }),
    ).toBeVisible();
    await page.keyboard.press("Escape");

    assertCleanHarness(state, errors);
  });

  test("Gap 7: Tablet (1024x768) /books bottom-nav clearance & /settings email draft preservation across viewport swap", async ({
    page,
  }) => {
    const state = await installE2eSuiteFixture(page, {
      seedChildId: ids.child1,
    });
    const errors = attachPageErrorCollector(page);

    // 1. Tablet 1024x768: MobileBottomNav (xl:hidden) must not overlap bottom of /books
    await page.setViewportSize({ width: 1024, height: 768 });
    await page.goto("/books");
    await waitForRouteSettled(page);
    const bottomNav = page.getByTestId("mobile-bottom-nav");
    await expect(bottomNav).toBeVisible();
    const navBox = await bottomNav.boundingBox();
    const mainPaddingBottom = await page
      .locator("main")
      .evaluate((el) => parseFloat(getComputedStyle(el).paddingBottom));
    expect(navBox).not.toBeNull();
    expect(mainPaddingBottom).toBeGreaterThanOrEqual(navBox!.height);

    // Also verify touch targets on /books and /reading-management at tablet 1024x768 (>= 44px)
    await assertTouchTargetsAndNoOverlap(
      page,
      [
        page.getByRole("button", { name: "Tất cả", exact: true }),
        page.getByRole("button", { name: "Lớp 1", exact: true }),
      ],
      "tablet-1024:/books",
      44,
    );
    await page.goto("/reading-management");
    await waitForRouteSettled(page);
    await auditMinTouchHeight(
      page,
      '[aria-label="Lọc sách đã lưu"] button, [data-collection-id] a, label:has(input[type="checkbox"])',
      "tablet-1024:/reading-management",
      44,
    );

    // 2. /settings email preferences draft survives desktop -> mobile viewport swap
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto("/settings");
    const weeklySwitch = page.getByRole("switch", {
      name: /Báo cáo tiến độ học hàng tuần/,
    });
    await expect(weeklySwitch).toBeChecked();
    await weeklySwitch.click();
    await expect(weeklySwitch).not.toBeChecked();

    await page.setViewportSize({ width: 390, height: 844 });
    await expect(
      page.getByRole("switch", { name: /Báo cáo tiến độ học hàng tuần/ }),
    ).not.toBeChecked();

    // Finding 1: /help-support at 390x844 handles immediate consecutive clicks without SSR hydration-swap loss
    await page.goto("/help-support");
    await page
      .getByRole("button", { name: "Gửi phản hồi", exact: true })
      .click();
    await page
      .getByRole("button", { name: "Gửi phản hồi", exact: true })
      .click();
    await expect(page.locator("main").getByRole("alert")).toContainText(
      "điền tiêu đề",
    );

    assertCleanHarness(state, errors);
  });

  test("Iteration 3 Gaps 1-3: GlobalTaskCenter sheet lock/trap/LIFO Escape, AppShell nested LanguageSelector Escape, and /book-reports single fetch & >= 44px touch targets", async ({
    page,
  }, testInfo) => {
    const isMobile = testInfo.project.name === "mobile";
    const touchMin = isMobile ? 44 : 36;
    const state = await installE2eSuiteFixture(page, {
      seedChildId: ids.child1,
    });
    const errors = attachPageErrorCollector(page);

    // 1. GlobalTaskCenter trigger >= 44px, scroll-lock, Tab trap, Escape focus restore & LIFO stacking with Modal
    await page.goto(`/children/${ids.child1}`);
    await waitForRouteSettled(page);
    const gtcTrigger = await openParentTasks(page);
    const gtcPanel = page.getByTestId("global-task-center-panel");
    await expect(gtcPanel).toBeVisible();
    expect(await page.evaluate(() => document.body.style.overflow)).toBe(
      "hidden",
    );

    await page.keyboard.press("Tab");
    const inPanelAfterTab = await page.evaluate(() =>
      Boolean(
        document.activeElement?.closest(
          '[data-testid="global-task-center-panel"]',
        ),
      ),
    );
    expect(inPanelAfterTab).toBe(true);
    await page.keyboard.press("Shift+Tab");
    await page.keyboard.press("Shift+Tab");
    const inPanelAfterShiftTab = await page.evaluate(() =>
      Boolean(
        document.activeElement?.closest(
          '[data-testid="global-task-center-panel"]',
        ),
      ),
    );
    expect(inPanelAfterShiftTab).toBe(true);

    await page.keyboard.press("Escape");
    await expect(gtcPanel).toHaveCount(0);
    expect(await page.evaluate(() => document.body.style.overflow)).toBe("");
    await expect(gtcTrigger).toBeFocused();

    // Stack GlobalTaskCenter over Child delete confirmation Modal: single Escape closes ONLY GlobalTaskCenter
    await page.getByRole("button", { name: "Xóa hồ sơ bé" }).click();
    const confirmModal = page.getByRole("alertdialog", {
      name: "Xóa hồ sơ bé?",
    });
    await expect(confirmModal).toBeVisible();

    await openParentTasks(page, true);
    await expect(gtcPanel).toBeVisible();

    await page.keyboard.press("Escape");
    await expect(gtcPanel).toHaveCount(0);
    await expect(confirmModal).toBeVisible();
    expect(await page.evaluate(() => document.body.style.overflow)).toBe(
      "hidden",
    );

    await page.keyboard.press("Escape");
    await expect(confirmModal).toHaveCount(0);
    expect(await page.evaluate(() => document.body.style.overflow)).toBe("");

    // 2. AppShell #parent-account-menu + InlineLanguagePanel nested Escape returns to menu then closes
    await page.goto("/dashboard");
    await waitForRouteSettled(page);
    const avatarBtn = page.getByRole("button", { name: "Mở menu tài khoản" });
    await avatarBtn.click();
    const accountMenu = page.locator("#parent-account-menu");
    await expect(accountMenu).toBeVisible();
    await expect(accountMenu).toHaveAttribute("role", "menu");

    const menuLangTrigger = accountMenu.getByRole("button", {
      name: /Chọn ngôn ngữ giao diện/i,
    });
    await menuLangTrigger.click();
    const inlinePanel = accountMenu.locator('[data-language-inline="true"]');
    await expect(inlinePanel).toBeVisible();
    await expect(accountMenu).toHaveAttribute("role", "dialog");
    const backBtn = inlinePanel.getByRole("button", { name: "Quay lại" });
    await backBtn.focus();
    await page.keyboard.press("Escape");
    await expect(inlinePanel).toHaveCount(0);
    await expect(accountMenu).toBeVisible();
    await expect(accountMenu).toHaveAttribute("role", "menu");
    await expect(menuLangTrigger).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(accountMenu).toHaveCount(0);
    await expect(avatarBtn).toBeFocused();

    // 3. /book-reports calls GET /books/reports/mine only once, passes zero overflow & >= 44px touch targets
    let mineFetchCount = 0;
    await page.route("**/books/reports/mine*", async (route) => {
      const req = route.request();
      const origin = req.headers()["origin"] ?? "http://127.0.0.1:3108";
      const cors = {
        "access-control-allow-origin": origin,
        "access-control-allow-headers":
          "authorization,content-type,accept,x-request-id",
        "access-control-allow-methods": "GET,POST,PUT,PATCH,DELETE,OPTIONS",
      };
      if (req.method() === "OPTIONS") {
        return route.fulfill({ status: 204, headers: cors });
      }
      if (req.method() === "GET") {
        mineFetchCount += 1;
        return route.fulfill({
          status: 200,
          headers: cors,
          contentType: "application/json",
          body: JSON.stringify({
            items: [
              {
                id: ids.bookReport1,
                book_id: ids.book1,
                book_title: "Truyện Thiếu Nhi",
                reporter_name: "Phụ huynh Tier 5",
                page_id: ids.page1,
                page_number: 1,
                page_revision_id: ids.revision1,
                issue_type: "SPELLING_ERROR",
                description: "Kiểm tra chính tả trang 1.",
                reported_text: "Bé mèo",
                suggested_correction: "Bé mèo",
                status: "OPEN",
                scan_run_id: null,
                created_at: "2026-11-15T08:00:00Z",
                updated_at: "2026-11-15T08:00:00Z",
              },
            ],
            total: 1,
            limit: 20,
            offset: 0,
          }),
        });
      }
      return route.continue();
    });

    await page.goto("/book-reports");
    await expect(
      page.getByRole("button", { name: /Xem chi tiết & phản hồi Admin/i }),
    ).toBeVisible();
    await page.waitForTimeout(150);
    expect(mineFetchCount).toBe(1);
    await assertZeroHorizontalOverflow(
      page,
      `${testInfo.project.name}:/book-reports`,
    );
    await auditMinTouchHeight(
      page,
      "#main-content button, #main-content a",
      `${testInfo.project.name}:/book-reports controls`,
      touchMin,
    );

    assertCleanHarness(state, errors);
  });

  test("Iteration 4 Gaps 1-2: GlobalTaskCenter & LanguageSelector sheet viewport bounds, elementFromPoint hit-testing over Modal/MobileBottomNav, #parent-account-menu retention, and /reading route-transition reset", async ({
    page,
  }, testInfo) => {
    const isMobile = testInfo.project.name === "mobile";
    const state = await installE2eSuiteFixture(page, {
      seedChildId: ids.child1,
    });
    const errors = attachPageErrorCollector(page);

    // 1. GlobalTaskCenter in AppShell <header backdrop-blur-sm> on /dashboard:
    // backdrop covers full viewport height (not 56px), panel stays inside [0, innerHeight], and elementFromPoint hits panel/Close
    await page.goto("/dashboard");
    await waitForRouteSettled(page);
    await openParentTasks(page);

    const gtcBackdrop = page.getByTestId("global-task-center-backdrop");
    const gtcPanel = page.getByTestId("global-task-center-panel");
    await expect(gtcPanel).toBeVisible();

    const viewport = await page.evaluate(() => ({
      width: window.innerWidth,
      height: window.innerHeight,
    }));
    const backdropBox = await gtcBackdrop.boundingBox();
    expect(backdropBox).not.toBeNull();
    expect(Math.round(backdropBox!.width)).toBe(viewport.width);
    expect(Math.round(backdropBox!.height)).toBe(viewport.height);

    const panelBox = await gtcPanel.boundingBox();
    expect(panelBox).not.toBeNull();
    expect(panelBox!.y).toBeGreaterThanOrEqual(0);
    expect(panelBox!.y + panelBox!.height).toBeLessThanOrEqual(
      viewport.height + 1,
    );

    const gtcCloseBtn = gtcPanel.getByRole("button", {
      name: "Đóng trung tâm tác vụ AI",
    });
    const gtcCloseBox = await gtcCloseBtn.boundingBox();
    expect(gtcCloseBox).not.toBeNull();
    expect(gtcCloseBox!.y).toBeGreaterThanOrEqual(0);
    expect(gtcCloseBox!.y + gtcCloseBox!.height).toBeLessThanOrEqual(
      viewport.height + 1,
    );

    const gtcHitCheck = await page.evaluate(() => {
      const panel = document.querySelector<HTMLElement>(
        '[data-testid="global-task-center-panel"]',
      );
      const close = panel?.querySelector<HTMLButtonElement>(
        'button[aria-label="Đóng trung tâm tác vụ AI"]',
      );
      const backdrop = document.querySelector<HTMLElement>(
        '[data-testid="global-task-center-backdrop"]',
      );
      if (!panel || !close || !backdrop) return null;
      const pr = panel.getBoundingClientRect();
      const cr = close.getBoundingClientRect();
      const panelHit = document.elementFromPoint(
        pr.left + pr.width / 2,
        pr.top + pr.height / 2,
      );
      const closeHit = document.elementFromPoint(
        cr.left + cr.width / 2,
        cr.top + cr.height / 2,
      );
      return {
        backdropParentIsBody: backdrop.parentElement === document.body,
        panelHitInsidePanel: Boolean(panelHit && panel.contains(panelHit)),
        closeHitIsCloseBtn: Boolean(closeHit && close.contains(closeHit)),
      };
    });
    expect(gtcHitCheck).toEqual({
      backdropParentIsBody: true,
      panelHitInsidePanel: true,
      closeHitIsCloseBtn: true,
    });
    await gtcCloseBtn.click();
    await expect(gtcPanel).toHaveCount(0);

    // 2. GlobalTaskCenter stacked over an active Modal: elementFromPoint hits GlobalTaskCenter (NOT Modal)
    await page.goto(`/children/${ids.child1}`);
    await waitForRouteSettled(page);
    await page.getByRole("button", { name: "Xóa hồ sơ bé" }).click();
    const confirmModal = page.getByRole("alertdialog", {
      name: "Xóa hồ sơ bé?",
    });
    await expect(confirmModal).toBeVisible();
    await openParentTasks(page, true);
    await expect(gtcPanel).toBeVisible();
    const stackedHit = await page.evaluate(() => {
      const panel = document.querySelector<HTMLElement>(
        '[data-testid="global-task-center-panel"]',
      );
      const close = panel?.querySelector<HTMLButtonElement>(
        'button[aria-label="Đóng trung tâm tác vụ AI"]',
      );
      if (!panel || !close) return null;
      const pr = panel.getBoundingClientRect();
      const cr = close.getBoundingClientRect();
      const panelHit = document.elementFromPoint(
        pr.left + pr.width / 2,
        pr.top + pr.height / 2,
      );
      const closeHit = document.elementFromPoint(
        cr.left + cr.width / 2,
        cr.top + cr.height / 2,
      );
      return {
        panelHitInsidePanel: Boolean(panelHit && panel.contains(panelHit)),
        closeHitIsCloseBtn: Boolean(closeHit && close.contains(closeHit)),
      };
    });
    expect(stackedHit).toEqual({
      panelHitInsidePanel: true,
      closeHitIsCloseBtn: true,
    });
    await gtcCloseBtn.click();
    await expect(gtcPanel).toHaveCount(0);
    await expect(confirmModal).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(confirmModal).toHaveCount(0);

    // 3. Mobile 390x844: InlineLanguagePanel in #parent-account-menu + /settings portaled [data-language-sheet="true"] are unclipped
    if (isMobile) {
      await page.goto("/dashboard");
      await waitForRouteSettled(page);
      await page.getByRole("button", { name: "Mở menu tài khoản" }).click();
      const accountMenu = page.locator("#parent-account-menu");
      await expect(accountMenu).toBeVisible();
      await accountMenu
        .getByRole("button", { name: /Chọn ngôn ngữ giao diện/i })
        .click();

      const inlinePanel = accountMenu.locator('[data-language-inline="true"]');
      await expect(inlinePanel).toBeVisible();
      const inlineSearch = inlinePanel.getByRole("searchbox", {
        name: "Tìm ngôn ngữ",
      });
      await inlineSearch.click();
      await inlineSearch.fill("English");
      await expect(accountMenu).toBeVisible();
      await expect(inlinePanel).toBeVisible();
      await inlinePanel.getByRole("button", { name: "Quay lại" }).click();
      await expect(inlinePanel).toHaveCount(0);
      await expect(accountMenu).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(accountMenu).toHaveCount(0);

      await page.goto("/settings");
      await waitForRouteSettled(page);
      await page
        .locator("#main-content")
        .getByRole("button", { name: /Chọn ngôn ngữ giao diện/i })
        .click();

      const langSheet = page.locator('[data-language-sheet="true"]');
      await expect(langSheet).toBeVisible();
      const sheetDialog = langSheet.getByRole("dialog", {
        name: "Chọn ngôn ngữ",
      });
      const sheetClose = sheetDialog.getByRole("button", {
        name: "Đóng danh sách ngôn ngữ",
      });

      const dialogBox = await sheetDialog.boundingBox();
      const closeBox = await sheetClose.boundingBox();
      expect(dialogBox).not.toBeNull();
      expect(closeBox).not.toBeNull();
      expect(dialogBox!.y).toBeGreaterThanOrEqual(0);
      expect(dialogBox!.y + dialogBox!.height).toBeLessThanOrEqual(
        viewport.height + 1,
      );
      expect(closeBox!.y).toBeGreaterThanOrEqual(0);
      expect(closeBox!.y + closeBox!.height).toBeLessThanOrEqual(
        viewport.height + 1,
      );

      const sheetHit = await page.evaluate(() => {
        const sheet = document.querySelector<HTMLElement>(
          '[data-language-sheet="true"]',
        );
        const dialog = sheet?.querySelector<HTMLElement>('[role="dialog"]');
        const close = dialog?.querySelector<HTMLButtonElement>(
          'button[aria-label="Đóng danh sách ngôn ngữ"]',
        );
        if (!sheet || !dialog || !close) return null;
        const dr = dialog.getBoundingClientRect();
        const cr = close.getBoundingClientRect();
        const dialogHit = document.elementFromPoint(
          dr.left + dr.width / 2,
          dr.top + dr.height / 2,
        );
        const closeHit = document.elementFromPoint(
          cr.left + cr.width / 2,
          cr.top + cr.height / 2,
        );
        return {
          sheetParentIsBody: sheet.parentElement === document.body,
          dialogHitInsideSheet: Boolean(dialogHit && sheet.contains(dialogHit)),
          closeHitIsCloseBtn: Boolean(closeHit && close.contains(closeHit)),
        };
      });
      expect(sheetHit).toEqual({
        sheetParentIsBody: true,
        dialogHitInsideSheet: true,
        closeHitIsCloseBtn: true,
      });

      const searchInput = sheetDialog.getByRole("searchbox", {
        name: "Tìm ngôn ngữ",
      });
      await searchInput.click();
      await searchInput.fill("English");
      await expect(langSheet).toBeVisible();

      await sheetClose.click();
      await expect(langSheet).toHaveCount(0);
    }

    // 4. Client-side route-transition test: open GlobalTaskCenter, enter /reading/[sessionId], return to /dashboard
    // -> GlobalTaskCenter stays closed & document.body.style.overflow === ""
    await page.goto("/books");
    await waitForRouteSettled(page);
    await page
      .getByRole("link", { name: new RegExp(`Đọc sách `) })
      .first()
      .click();
    await expect(page).toHaveURL(new RegExp(`/books/${ids.book1}`));
    await page
      .getByRole("button", { name: /Chuẩn bị đọc|Bắt đầu đọc/ })
      .click();
    await expect(page).toHaveURL(/\/reading-preparation\?/);
    await page
      .getByRole("button", { name: /Kiểm tra và cấp quyền microphone/ })
      .click();
    await expect(page.getByText("Microphone đã sẵn sàng")).toBeVisible();
    await page.getByRole("button", { name: "Bắt đầu đọc" }).click();
    await expect(page).toHaveURL(new RegExp(`/reading/${ids.session1}`));

    // Back to /reading-preparation (client-side Next.js router preserves AiTaskCenterProvider)
    await page.goBack();
    await expect(page).toHaveURL(/\/reading-preparation\?/);
    await openParentTasks(page);
    await expect(gtcPanel).toBeVisible();
    expect(await page.evaluate(() => document.body.style.overflow)).toBe(
      "hidden",
    );

    // Forward into /reading/[sessionId] -> enabled=false closes drawer & resets panelState.open
    await page.goForward();
    await expect(page).toHaveURL(new RegExp(`/reading/${ids.session1}`));
    await expect(gtcPanel).toHaveCount(0);
    expect(await page.evaluate(() => document.body.style.overflow)).toBe("");

    // Navigate back out of /reading/[sessionId] and to /dashboard -> panel stays closed & overflow unlocked
    await page.goBack();
    await expect(page).toHaveURL(/\/reading-preparation\?/);
    await expect(gtcPanel).toHaveCount(0);
    expect(await page.evaluate(() => document.body.style.overflow)).toBe("");

    await page.locator('header a[href="/dashboard"]').first().click();
    await expect(page).toHaveURL(/\/dashboard$/);
    await expect(gtcPanel).toHaveCount(0);
    expect(await page.evaluate(() => document.body.style.overflow)).toBe("");

    assertCleanHarness(state, errors);
  });

  test("Iteration 5 Gap 1: ArrowDown/ArrowUp/Home/End inside InlineLanguagePanel in #parent-account-menu stays inside language dialog on desktop & mobile", async ({
    page,
  }) => {
    const state = await installE2eSuiteFixture(page, {
      seedChildId: ids.child1,
    });
    const errors = attachPageErrorCollector(page);

    await page.goto("/dashboard");
    await waitForRouteSettled(page);

    const avatarBtn = page.getByRole("button", { name: "Mở menu tài khoản" });
    await avatarBtn.click();
    const accountMenu = page.locator("#parent-account-menu");
    await expect(accountMenu).toBeVisible();

    const langTrigger = accountMenu.getByRole("button", {
      name: /Chọn ngôn ngữ giao diện/i,
    });
    await langTrigger.press("Enter");

    const dialogSelector = '#parent-account-menu [data-language-inline="true"]';
    const langContainer = page.locator(dialogSelector);
    await expect(langContainer).toBeVisible();

    const searchbox = langContainer.getByRole("searchbox", {
      name: "Tìm ngôn ngữ",
    });
    await expect(searchbox).toBeFocused();

    // Home/End inside searchbox must keep cursor/focus inside searchbox without bubbling to #parent-account-menu
    await searchbox.fill("Ti");
    await page.keyboard.press("Home");
    await expect(searchbox).toBeFocused();
    await page.keyboard.press("End");
    await expect(searchbox).toBeFocused();
    await searchbox.fill("");

    const options = langContainer.getByRole("option");
    expect(await options.count()).toBeGreaterThan(2);

    const assertFocusInsideDialog = async (
      expectedRole: "option" | "searchbox",
    ) => {
      const activeInfo = await page.evaluate((sel) => {
        const active = document.activeElement;
        const container = document.querySelector(sel);
        return {
          inDialog: Boolean(active && container?.contains(active)),
          inAccountMenuItem: Boolean(
            active?.closest('#parent-account-menu [role="menuitem"]'),
          ),
          role: active?.getAttribute("role"),
          tagName: active?.tagName,
          type: active?.getAttribute("type"),
          href: active?.getAttribute("href"),
        };
      }, dialogSelector);
      expect(activeInfo.inDialog).toBe(true);
      expect(activeInfo.inAccountMenuItem).toBe(false);
      expect(activeInfo.href).not.toBe("/profile");
      if (expectedRole === "searchbox") {
        expect(activeInfo.tagName).toBe("INPUT");
        expect(activeInfo.type).toBe("search");
      } else {
        expect(activeInfo.role).toBe(expectedRole);
      }
    };

    await page.keyboard.press("ArrowDown");
    await assertFocusInsideDialog("option");
    await expect(options.first()).toBeFocused();

    await page.keyboard.press("ArrowDown");
    await assertFocusInsideDialog("option");
    await expect(options.nth(1)).toBeFocused();

    await page.keyboard.press("End");
    await assertFocusInsideDialog("option");
    await expect(options.last()).toBeFocused();

    await page.keyboard.press("Home");
    await assertFocusInsideDialog("option");
    await expect(options.first()).toBeFocused();

    await page.keyboard.press("ArrowUp");
    await assertFocusInsideDialog("searchbox");
    await expect(searchbox).toBeFocused();

    await page.keyboard.press("ArrowUp");
    await assertFocusInsideDialog("option");
    await expect(options.last()).toBeFocused();

    // Escape closes ONLY InlineLanguagePanel, keeping #parent-account-menu open and restoring focus to langTrigger
    await page.keyboard.press("Escape");
    await expect(langContainer).toHaveCount(0);
    await expect(accountMenu).toBeVisible();
    await expect(langTrigger).toBeFocused();

    // Second Escape closes #parent-account-menu and restores focus to avatarBtn
    await page.keyboard.press("Escape");
    await expect(accountMenu).toHaveCount(0);
    await expect(avatarBtn).toBeFocused();

    assertCleanHarness(state, errors);
  });
});
