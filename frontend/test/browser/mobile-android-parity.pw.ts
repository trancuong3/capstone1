import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  errors,
  expect,
  test,
  type Locator,
  type Page,
} from "@playwright/test";

// Automatic microphone verification or session start can remove the CTA
// between observation and click. Accept that race only when its exact
// successful state is visible, and still require the state after every click.
async function finishAutomaticStep(action: Locator, completed: Locator) {
  await expect(action.or(completed).first()).toBeVisible({ timeout: 20_000 });
  if (!(await completed.isVisible())) {
    try {
      await action.click({ timeout: 5_000 });
    } catch (error) {
      if (
        !(error instanceof errors.TimeoutError) ||
        !(await completed.isVisible())
      ) {
        throw error;
      }
    }
  }
  await expect(completed).toBeVisible({ timeout: 20_000 });
}

interface StackInfo {
  auth_url: string;
  api_url: string;
  web_origin: string;
  db_name: string;
  legacy_catalog_book_id: string;
  users: {
    parent_a: {
      id: string;
      email: string;
      password: string;
      child_id: string;
      child_alias: string;
    };
  };
  assets: {
    clean_png: string;
  };
}

const STACK_INFO_PATH =
  process.env.VIREAD_E2E_STACK_INFO ??
  path.join(os.tmpdir(), "viread_ppb_e2e_stack_info.json");

const SCREENSHOT_DIR =
  process.env.VIREAD_MOBILE_E2E_SCREENSHOT_DIR ??
  path.join(os.tmpdir(), "viread_mobile_android_e2e_screenshots");

// Each disposable stack has a different database. Never reuse a pointer
// to another run's private book, even if that older test was interrupted.
function sharedBookCache(info: StackInfo) {
  if (!/^viread_ppb_test_[0-9a-f]{12}$/.test(info.db_name)) {
    throw new Error("Expected the disposable private-book test stack.");
  }
  return path.join(os.tmpdir(), `${info.db_name}_mobile_book.txt`);
}

function readStackInfo(): StackInfo {
  if (!fs.existsSync(STACK_INFO_PATH)) {
    throw new Error(
      `Missing E2E stack info at ${STACK_INFO_PATH}. Start run_parent_private_books_e2e_stack.py first.`,
    );
  }
  return JSON.parse(fs.readFileSync(STACK_INFO_PATH, "utf-8")) as StackInfo;
}

async function assertMobileScreenHealth(
  page: Page,
  projectName: string,
  screenSlug: string,
  interactiveLocators: Locator[] = [],
) {
  await page.waitForLoadState("domcontentloaded");

  // 1. Assert zero horizontal overflow (scrollWidth <= innerWidth) & zero broken images
  const metrics = await page.evaluate(() => {
    const doc = document.documentElement;
    const brokenImages = Array.from(document.querySelectorAll("img"))
      .filter((img) => {
        const style = window.getComputedStyle(img);
        if (style.display === "none" || style.visibility === "hidden") {
          return false;
        }
        const src = img.getAttribute("src") || "";
        return src.length > 0 && img.complete && img.naturalWidth === 0;
      })
      .map(
        (img) => img.getAttribute("alt") || img.getAttribute("src") || "img",
      );

    return {
      scrollWidth: doc.scrollWidth,
      innerWidth: window.innerWidth,
      brokenImages,
    };
  });

  expect(
    metrics.scrollWidth,
    `[${projectName}:${screenSlug}] Horizontal overflow detected (${metrics.scrollWidth} > ${metrics.innerWidth})`,
  ).toBeLessThanOrEqual(metrics.innerWidth + 1);

  expect(
    metrics.brokenImages,
    `[${projectName}:${screenSlug}] Broken images detected`,
  ).toEqual([]);

  // 2. Assert primary interactive controls meet >= 44px mobile touch target minimum
  for (const locator of interactiveLocators) {
    await expect(locator).toBeVisible();
    const box = await locator.boundingBox();
    expect(
      box,
      `[${projectName}:${screenSlug}] Missing bounding box`,
    ).not.toBeNull();
    expect(
      Math.round(box!.height),
      `[${projectName}:${screenSlug}] Touch target height < 44px (${box?.height}px)`,
    ).toBeGreaterThanOrEqual(44);
  }

  // 3. Persist acceptance screenshot
  fs.mkdirSync(SCREENSHOT_DIR, { recursive: true });
  const shotPath = path.join(
    SCREENSHOT_DIR,
    `${projectName}_${screenSlug}.png`,
  );
  await page.screenshot({ path: shotPath, fullPage: false });
}

async function tapMobileNav(page: Page, label: RegExp, expectedUrl: RegExp) {
  const nav = page.getByTestId("mobile-bottom-nav");
  await expect(nav).toBeVisible();
  const direct = nav.getByRole("link", { name: label });
  if (await direct.count()) {
    await direct.click();
  } else {
    await nav.getByRole("button", { name: "Thêm" }).click();
    await page
      .getByRole("dialog", { name: "Tính năng khác" })
      .getByRole("link", { name: label })
      .click();
  }
  await page.waitForURL(expectedUrl, { timeout: 25_000 });
}

test.describe("Mobile & Android WebView Full UI + OCR Parity E2E", () => {
  test.beforeEach(() => {
    test.skip(
      Boolean(process.env.PLAYWRIGHT_AUTH_FIXTURE_TOKEN) ||
        !fs.existsSync(STACK_INFO_PATH),
      `Requires live full-stack E2E harness (${STACK_INFO_PATH})`,
    );
  });

  test("completes full Parent & Child flow across Login -> Dashboard -> My Books -> Books -> Reading (TTS + Mic) -> Book Scanner OCR -> Management -> Sessions -> Reports -> Logout with 0 overflow & 0 runtime errors", async ({
    page,
  }, testInfo) => {
    const stack = readStackInfo();
    const projectName = testInfo.project.name;

    const pageErrors: string[] = [];
    const consoleErrors: string[] = [];
    let isSigningOut = false;
    // This child has not completed a session. A missing saved report is
    // distinct from a missing child; assert the matching empty screen below.
    const noReportUrl = `${stack.api_url}/system/progress/${stack.users.parent_a.child_id}`;
    const isChildReport = (url: string) => url.split("?")[0] === noReportUrl;

    page.on("pageerror", (err) => {
      pageErrors.push(err.message);
    });
    page.on("console", (msg) => {
      if (msg.type() === "error") {
        const text = msg.text();
        if (text.includes("favicon.ico")) return;
        if (isChildReport(msg.location().url) && text.includes("status of 404"))
          return;
        if (isSigningOut && text.includes("status of 401")) return;
        consoleErrors.push(text);
      }
    });

    // 1. Login Screen
    await page.goto("/login");
    const loginSubmit = page.getByRole("button", { name: /^Đăng nhập$/ });
    await expect(loginSubmit).toBeVisible();
    await assertMobileScreenHealth(page, projectName, "01_login", [
      loginSubmit,
    ]);

    await page.getByLabel("Email của ba mẹ").fill(stack.users.parent_a.email);
    await page
      .getByLabel("Mật khẩu", { exact: true })
      .fill(stack.users.parent_a.password);
    await loginSubmit.click();
    await page.waitForURL((url) => url.pathname.startsWith("/dashboard"), {
      timeout: 30_000,
    });

    // The dashboard automatically selects this family's single active profile.
    const selectedProfile = page.getByTestId("header-child-switcher");
    await expect(selectedProfile).toHaveAccessibleName(
      new RegExp(stack.users.parent_a.child_alias, "i"),
    );
    const chooseBookBtn = page.getByRole("button", { name: /^Chọn sách$/i });
    await assertMobileScreenHealth(page, projectName, "02_dashboard", [
      selectedProfile,
      chooseBookBtn,
    ]);

    // 3. My Books (/my-books) — Create Private Book + Real OCR + Tool Check + Add Page
    await tapMobileNav(page, /^Sách của tôi$/i, /\/my-books$/);
    const createPrivateBtn = page.getByRole("button", {
      name: "Tạo sách riêng",
      exact: true,
    });
    await expect(createPrivateBtn).toBeVisible();
    await assertMobileScreenHealth(page, projectName, "03_my_books", [
      createPrivateBtn,
    ]);

    const cachePath = sharedBookCache(stack);
    let readableBookId = fs.existsSync(cachePath)
      ? fs.readFileSync(cachePath, "utf-8").trim()
      : "";

    if (!/^[0-9a-f-]{36}$/i.test(readableBookId)) {
      await createPrivateBtn.click();
      const bookTitle = `Sách Gia Đình Mobile ${Date.now()}`;
      await page.getByLabel(/Tên sách/i).fill(bookTitle);
      const saveBookBtn = page.getByRole("button", {
        name: /Lưu và thêm trang/i,
      });
      await assertMobileScreenHealth(page, projectName, "03b_my_books_create", [
        saveBookBtn,
      ]);
      await saveBookBtn.click();
      await page.waitForURL(/\/my-books\/([0-9a-f-]+)/i, { timeout: 25_000 });
      const match = page.url().match(/\/my-books\/([0-9a-f-]+)/i);
      expect(match).not.toBeNull();
      readableBookId = match![1];

      const privateFileInput = page.getByLabel(
        /Chọn tệp trang sách hoặc tài liệu/i,
      );
      await privateFileInput.setInputFiles(stack.assets.clean_png);
      const uploadCheckBtn = page.getByRole("button", {
        name: /Tải lên & kiểm tra/i,
      });
      await assertMobileScreenHealth(
        page,
        projectName,
        "03c_my_book_detail_upload",
        [uploadCheckBtn],
      );
      await uploadCheckBtn.click();

      const addPageBtn = page.getByRole("button", {
        name: /Thêm trang vào sách/i,
      });
      const completedPage = page.locator(
        'article[data-workflow-status]:not([data-workflow-status="CHECKING"])',
      );
      await expect(completedPage).toBeVisible({ timeout: 90_000 });
      expect(await completedPage.getAttribute("data-workflow-status")).toBe(
        "PASSED_READY_TO_ADD",
      );
      await expect(addPageBtn).toBeEnabled();
      await addPageBtn.click();
      await expect(
        page.getByText(/Đã thêm vào sách đọc|Đã thêm trang/i).first(),
      ).toBeVisible({ timeout: 25_000 });
      fs.writeFileSync(cachePath, readableBookId, "utf-8");
    } else {
      const detailLink = page
        .locator(`a[href="/my-books/${readableBookId}"]`)
        .first();
      await expect(detailLink).toBeVisible();
      await detailLink.click();
      await page.waitForURL(new RegExp(`/my-books/${readableBookId}`), {
        timeout: 25_000,
      });
      await assertMobileScreenHealth(page, projectName, "03c_my_book_detail");
    }

    // 4. Open Book Library (/books) & Ready Book Detail (/books/[bookId]) keeping Bé An selected
    await tapMobileNav(page, /^Tổng quan$/i, /\/dashboard/);
    await expect(selectedProfile).toHaveAccessibleName(
      new RegExp(stack.users.parent_a.child_alias, "i"),
    );
    await page.getByRole("button", { name: /^Chọn sách$/i }).click();
    await page.waitForURL(/\/books$/, { timeout: 25_000 });
    await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
    await assertMobileScreenHealth(page, projectName, "04_books_library");

    const openReadyBook = page
      .locator(`a[href*="/books/${readableBookId}"]`)
      .first();
    await expect(openReadyBook).toBeVisible();
    await openReadyBook.click();
    await page.waitForURL(new RegExp(`/books/${readableBookId}`), {
      timeout: 25_000,
    });

    const prepReadingBtn = page.getByRole("button", { name: "Chuẩn bị đọc" });
    if (!(await prepReadingBtn.isEnabled())) {
      const thumb = page
        .getByLabel("Các trang sách có thể xem trước")
        .locator("button")
        .first();
      await thumb.click();
    }
    await expect(prepReadingBtn).toBeEnabled();
    await assertMobileScreenHealth(page, projectName, "05_book_detail", [
      prepReadingBtn,
    ]);

    // 5. Reading Preparation -> Microphone Check -> Live Reading Session (TTS + Mic)
    await prepReadingBtn.click();
    await page.waitForURL(/\/reading-preparation/, { timeout: 25_000 });
    await expect(page.getByRole("heading", { level: 1 })).toBeVisible();

    const checkMicBtn = page.getByRole("button", {
      name: /Kiểm tra và cấp quyền microphone/i,
    });
    // The browser can finish the device check before the first render
    // when this context has already granted permission.
    const micReady = page.getByText("Microphone đã sẵn sàng", { exact: true });
    await finishAutomaticStep(checkMicBtn, micReady);

    const startSessionBtn = page.getByRole("button", {
      name: /^Bắt đầu đọc$/i,
    });
    await expect(startSessionBtn).toBeEnabled({ timeout: 20_000 });
    await assertMobileScreenHealth(
      page,
      projectName,
      "06_reading_preparation",
      [startSessionBtn],
    );

    // A floating launcher used to intercept the start button in landscape.
    // Verify real pointer hit-testing before capturing the reachable action.
    await expect(
      page.getByRole("banner").getByTestId("viread-assistant-launcher"),
    ).toBeVisible();
    await startSessionBtn.click({ trial: true });
    await page.screenshot({
      path: path.join(SCREENSHOT_DIR, projectName + "_06b_start_ready.png"),
    });
    await startSessionBtn.click();
    await page.waitForURL(/\/reading\/[0-9a-f-]+/i, { timeout: 25_000 });

    // A fresh explicit start can reach the page directly. Slow or interrupted
    // navigation falls back to a separate ready screen before opening the mic.
    const inRoomStartBtn = page.getByRole("button", { name: /^Bắt đầu đọc$/i });
    const inRoomPause = page.getByRole("button", {
      name: /Tạm dừng buổi đọc/i,
    });
    await finishAutomaticStep(inRoomStartBtn, inRoomPause);

    await expect(page.getByText(/Mèo/i).first()).toBeVisible({
      timeout: 25_000,
    });
    const pauseSessionBtn = inRoomPause;
    const ttsModelBtn = page.getByRole("button", {
      name: /Nghe đọc mẫu cả trang/i,
    });
    await assertMobileScreenHealth(page, projectName, "07_reading_session", [
      pauseSessionBtn,
      ttsModelBtn,
    ]);

    // Return to Dashboard and verify the same family profile before scanning.
    await page.goto("/dashboard");
    await expect(
      page.getByRole("heading", { name: /Góc đọc gia đình/i }),
    ).toBeVisible({ timeout: 25_000 });
    await expect(selectedProfile).toHaveAccessibleName(
      new RegExp(stack.users.parent_a.child_alias, "i"),
    );

    // 6. Book Scanner (/book-scanner) — Portrait Camera + Real Local OCR Upload
    await page.getByRole("button", { name: /Quét sách/i }).click();
    await page.waitForURL(/\/book-scanner/, { timeout: 25_000 });

    const startCamBtn = page.getByRole("button", {
      name: /Bật camera để quét/i,
    });
    const nativeCamBtn = page.getByRole("button", {
      name: /Chụp bằng Camera máy/i,
    });
    const pickOcrBtn = page.getByRole("button", {
      name: /^Chọn ảnh trang sách$/i,
    });
    await expect(startCamBtn).toBeVisible();
    await assertMobileScreenHealth(page, projectName, "08_book_scanner_idle", [
      startCamBtn,
      nativeCamBtn,
      pickOcrBtn,
    ]);

    await startCamBtn.click();
    const manualShutterBtn = page.getByRole("button", {
      name: /Chụp & Quét ngay/i,
    });
    await expect(manualShutterBtn).toBeVisible();
    await assertMobileScreenHealth(page, projectName, "08b_book_scanner_live", [
      manualShutterBtn,
    ]);

    if (projectName === "android-390x844") {
      // Rescan the authenticated family's own page through the real job API.
      // The service may reuse exact, current reviewed bytes instead of re-running OCR.
      const scannerFileInput = page.getByTestId("local-ocr-file-input");
      const scanRequest = page.waitForResponse(
        (response) =>
          response.request().method() === "POST" &&
          new URL(response.url()).pathname.endsWith(
            "/reading/scan-page-ocr/jobs",
          ),
        { timeout: 140_000 },
      );
      await scannerFileInput.setInputFiles(stack.assets.clean_png);
      const ocrResultText = page.getByTestId("local-ocr-text");
      // Both checks share the original bounded wait instead of adding
      // another full timeout for the network response.
      const [scanResponse] = await Promise.all([
        scanRequest,
        expect(ocrResultText).toBeVisible({ timeout: 150_000 }),
      ]);
      expect(
        scanResponse.ok(),
        `Scanner upload returned ${scanResponse.status()}`,
      ).toBe(true);
      await expect(ocrResultText).toHaveText(
        "Mèo con đi học buổi sáng cùng bạn bè vui vẻ.",
      );
      await expect(
        page.getByRole("button", { name: /^Đọc ngay cùng AI$/i }),
      ).toBeEnabled();
      await assertMobileScreenHealth(
        page,
        projectName,
        "08c_book_scanner_ocr_result",
      );
      await page.getByRole("button", { name: /^Đọc ngay cùng AI$/i }).click();
      const panel = page.getByTestId("reviewed-reading-dialog");
      await expect(panel).toBeVisible();
      await expect(panel.locator("[data-scan-index]")).toHaveText(
        "Mèo con đi học buổi sáng cùng bạn bè vui vẻ.".split(" "),
      );
      const closePanel = panel.getByRole("button", {
        name: "Thu gọn",
        exact: true,
      });
      await assertMobileScreenHealth(
        page,
        projectName,
        "08d_reviewed_scan_reading",
      );
      await closePanel.click();
      await expect(panel).toHaveCount(0);
    }

    // 7. Reading Management, Sessions, Reports, Difficult Words, Entertainment via mobile navigation
    await tapMobileNav(page, /^Quản lý đọc/i, /\/reading-management/);
    await expect(page.locator("h1, h2").first()).toBeVisible();
    await assertMobileScreenHealth(page, projectName, "09_reading_management");

    await tapMobileNav(page, /^Lịch sử$/i, /\/sessions/);
    await expect(page.locator("h1, h2").first()).toBeVisible();
    await assertMobileScreenHealth(page, projectName, "10_sessions_history");

    const reportResponse = page.waitForResponse(
      (response) =>
        response.request().method() === "GET" && isChildReport(response.url()),
    );
    await tapMobileNav(page, /^Tiến bộ$/i, /\/reports$/);
    const report = await reportResponse;
    expect(report.status()).toBe(404);
    expect(await report.json()).toMatchObject({
      detail: "Saved report not found",
    });
    await expect(
      page.getByText("Cùng bé đọc buổi đầu tiên", { exact: true }),
    ).toBeVisible();
    await assertMobileScreenHealth(page, projectName, "11_reports_progress");

    await tapMobileNav(page, /^Từ cần luyện$/i, /\/reports\/difficult-words/);
    await expect(page.locator("h1, h2").first()).toBeVisible();
    await assertMobileScreenHealth(page, projectName, "12_difficult_words");

    await tapMobileNav(page, /^Chơi$/i, /\/entertainment/);
    // This profile has no completed reading or due words. Wait for the
    // actual offer and artwork, not the heading above the loading state.
    const sample = page.getByRole("button", {
      name: "Chơi 5 cụm mẫu",
      exact: true,
    });
    await expect(sample).toBeEnabled();
    const activityArt = page.locator(
      "article[data-activity] img[data-activity-art]",
    );
    await expect(activityArt).toHaveCount(4);
    await expect
      .poll(() =>
        activityArt.evaluateAll((images) =>
          images.every(
            (image) =>
              image instanceof HTMLImageElement &&
              image.complete &&
              image.naturalWidth > 0,
          ),
        ),
      )
      .toBe(true);
    await assertMobileScreenHealth(page, projectName, "13_entertainment", [
      sample,
    ]);

    await sample.click();
    const round = page.getByTestId("word-practice");
    await expect(round.getByText("Cụm 1/5", { exact: true })).toBeVisible();
    const choices = round.getByTestId("practice-choices");
    await expect(choices.getByRole("button")).toHaveCount(3);
    const picture = round
      .getByTestId("practice-cue")
      .locator("svg[data-art-ready]");
    await expect(picture.locator('[data-subject="🐇"]')).toBeVisible();
    await expect(picture).toHaveAttribute("data-art-ready", "true");
    await expect(picture.locator("use, text")).toHaveCount(2);
    await assertMobileScreenHealth(page, projectName, "13b_sample_game");
    await round.getByRole("button", { name: "Xem từ", exact: true }).click();
    const revealed = (
      await round
        .getByTestId("practice-cue")
        .locator(":scope > span")
        .last()
        .innerText()
    ).trim();
    expect(revealed.length).toBeGreaterThan(0);
    await round
      .getByRole("button", { name: "Con nhớ rồi", exact: true })
      .click();
    await choices.getByRole("button", { name: revealed, exact: true }).click();
    await expect(round.getByText("Cụm 2/5", { exact: true })).toBeVisible();
    await round
      .getByRole("button", { name: "Chọn trò khác", exact: true })
      .click();
    await expect(sample).toBeEnabled();

    // 8. Clean Logout from Mobile Header Account Menu
    const accountBtn = page.getByRole("button", {
      name: /Mở menu tài khoản/i,
    });
    await expect(accountBtn).toBeVisible();
    await accountBtn.click();
    const signOutItem = page.getByRole("menuitem", { name: /Đăng xuất/i });
    await expect(signOutItem).toBeVisible();
    isSigningOut = true;
    await signOutItem.click();
    await page.waitForURL((url) => url.pathname.startsWith("/login"), {
      timeout: 25_000,
    });

    expect(pageErrors, `[${projectName}] Uncaught pageerror(s)`).toEqual([]);
    expect(
      consoleErrors,
      `[${projectName}] Unexpected console.error(s)`,
    ).toEqual([]);
  });
});
