import { expect, test, type Page } from "@playwright/test";

import {
  createCluster2ApiHandler,
  createCluster2ApiState,
} from "./opaque-box/fixtures/cluster1-2-data";
import {
  createRoleContext,
  installApiMock,
} from "./opaque-box/fixtures/session";
import {
  makeChildProfile,
  makeMinimalPngBuffer,
  OPAQUE_BOOK_ID,
  OPAQUE_CHILD_ID,
} from "./opaque-box/fixtures/test-data";

async function checkReadingBar(page: Page, width: number, buttonName: string) {
  await page.setViewportSize({ width, height: 760 });
  const action = page.getByRole("button", { name: buttonName, exact: true });
  await expect(action).toBeVisible();
  const launcher = page.getByTestId("viread-assistant-launcher-wrap");
  await expect(launcher).toBeVisible();
  await expect
    .poll(
      () =>
        action.evaluate((button) => {
          const root = document.documentElement;
          const wrap = document.querySelector(
            '[data-testid="viread-assistant-launcher-wrap"]',
          );
          const bar = button.closest("[data-fixed-reading-actions]");
          if (!wrap || !bar || root.scrollWidth > root.clientWidth + 1)
            return false;
          const assistant = wrap.getBoundingClientRect();
          return Array.from(bar.querySelectorAll("button, a")).every(
            (control) => {
              const box = control.getBoundingClientRect();
              return (
                box.width >= 44 &&
                box.height >= 44 &&
                box.left >= 0 &&
                box.right <= innerWidth &&
                (box.right <= assistant.left ||
                  box.left >= assistant.right ||
                  box.bottom <= assistant.top ||
                  box.top >= assistant.bottom)
              );
            },
          );
        }),
      { message: `${buttonName} at ${width}px` },
    )
    .toBe(true);
}

test("books, reading actions and assistant remain usable across mobile breakpoints", async ({
  browser,
  baseURL,
}) => {
  test.skip(
    !!process.env.VIREAD_OPAQUE_LIVE_API_URL,
    "Uses isolated API fixtures",
  );
  const parent = await createRoleContext(browser, "parent", {
    baseURL,
    selectedChildId: OPAQUE_CHILD_ID,
    viewport: { width: 320, height: 760 },
    locale: "vi",
  });
  const { page } = parent;
  const state = createCluster2ApiState({ role: "parent" });
  const collections = "GET /reading-management/collections";
  state.faults[collections] = {
    status: 503,
    body: { detail: "Temporary outage" },
  };
  state.faults[`GET /profiles/children/${OPAQUE_CHILD_ID}`] = {
    status: 200,
    body: makeChildProfile(),
  };
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  try {
    await installApiMock(page, createCluster2ApiHandler(state), {
      unmatchedMode: "default-mock",
    });
    await page.route("https://*.supabase.co/storage/**", (route) =>
      route.fulfill({ contentType: "image/png", body: makeMinimalPngBuffer() }),
    );
    await page.goto("/books");
    const favorite = page.getByRole("button", { name: /yêu thích/i });
    const retry = page
      .getByRole("alert")
      .getByRole("button", { name: "Thử lại" });
    // The favorite button is also disabled during the initial request.
    // Keep the fault in place until the failed request has reached the UI.
    await expect(retry).toBeVisible();
    await expect(favorite).toBeDisabled();
    delete state.faults[collections];
    await retry.click();
    await expect(favorite).toBeEnabled();
    const grades = page.getByRole("group", { name: "Lọc sách theo lớp" });
    const buttons = grades.getByRole("button");
    await expect(buttons).toHaveCount(6);
    for (const grade of await buttons.all()) {
      await expect(grade).toBeInViewport({ ratio: 1 });
    }
    await grades.getByRole("button", { name: "Lớp 5" }).click();
    await expect(
      page.getByRole("heading", { name: "Không tìm thấy cuốn sách phù hợp" }),
    ).toBeVisible();
    await grades.getByRole("button", { name: "Tất cả" }).click();
    const search = page.getByRole("searchbox");
    await search.fill("Mèo");
    await page.getByRole("button", { name: "Xóa từ khóa tìm kiếm" }).click();
    await expect(search).toHaveValue("");
    await expect(search).toBeFocused();
    await page.getByRole("link", { name: /Đọc sách Chú Mèo Đi Hia/i }).click();
    await expect(page).toHaveURL(new RegExp(`/books/${OPAQUE_BOOK_ID}$`));
    for (const width of [320, 390, 640]) {
      await checkReadingBar(page, width, "Chuẩn bị đọc");
    }
    await page.setViewportSize({ width: 820, height: 900 });
    await expect(page.locator("[data-fixed-reading-actions]")).toHaveCount(0);
    await checkReadingBar(page, 320, "Chuẩn bị đọc");
    const second = page.getByRole("button", { name: "Chọn trang 2" });
    await second.click();
    await expect(second).toHaveAttribute("aria-pressed", "true");
    const selected = state.previewsByBook[OPAQUE_BOOK_ID][1].page_id;
    await expect(page.locator("#reading-end-page")).toHaveValue(selected);
    await page
      .getByRole("button", { name: "Chuẩn bị đọc", exact: true })
      .click();
    await expect(
      page.getByRole("heading", { name: "Chuẩn bị đọc sách" }),
    ).toBeVisible();
    const params = new URL(page.url()).searchParams;
    expect(params.get("pageId")).toBe(selected);
    expect(params.get("endPageId")).toBe(selected);
    for (const width of [390, 320]) {
      await checkReadingBar(page, width, "Bắt đầu đọc");
    }
    await page.getByTestId("viread-assistant-quick-hide").click();
    await page
      .getByTestId("viread-assistant-hidden-tab")
      .getByRole("button")
      .click();
    await page.getByTestId("viread-assistant-launcher").click();
    const panel = page.getByTestId("viread-assistant-panel");
    await expect(panel).toBeVisible();
    await expect
      .poll(() =>
        panel.evaluate((element) => {
          const bar = document.querySelector("[data-fixed-reading-actions]");
          return (
            !!bar &&
            element.getBoundingClientRect().bottom <=
              bar.getBoundingClientRect().top
          );
        }),
      )
      .toBe(true);
    await page.keyboard.press("Escape");
    await expect(panel).toBeHidden();
    await page.getByRole("link", { name: "Quay lại chi tiết sách" }).click();
    await expect(second).toHaveAttribute("aria-pressed", "true");
    await expect(page.locator("#reading-end-page")).toHaveValue(selected);
    await page.getByRole("button", { name: "Chọn trang 1" }).click();
    const first = state.previewsByBook[OPAQUE_BOOK_ID][0].page_id;
    await page.locator("#reading-end-page").selectOption(first);
    await page
      .getByRole("button", { name: "Chuẩn bị đọc", exact: true })
      .click();
    await page.getByRole("link", { name: "Quay lại chi tiết sách" }).click();
    await expect(page.locator("#reading-end-page")).toHaveValue(first);
    expect(errors).toEqual([]);
  } finally {
    await parent.dispose();
  }
});
