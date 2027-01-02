import { expect, test, type Page } from "@playwright/test";
import {
  book,
  child,
  ids,
  installApiFixture,
  PLAYWRIGHT_ORIGIN,
} from "./real-data-fixture";

const secondPage = "56565656-5656-4565-8565-565656565656";
const titles = [
  ["Chú Mèo Mun Đi Học", "school-cat"],
  ["Khu Vườn Nhỏ Của Bé Na", "garden"],
  ["Chiếc Đèn Lồng Ánh Sao", "lantern"],
  ["Hành Trình Của Giọt Sương Mai", "dew"],
  ["Người Gác Hải Đăng Đảo Xa", "lighthouse"],
  ["Dế Mèn Phiêu Lưu Ký", "cricket"],
];

const longTitle =
  "Hành trình của giọt sương mai qua những cánh đồng xanh và những khu vườn đầy nắng của quê hương em";

async function mockCatalog(page: Page, privateDraft = false) {
  const api = await installApiFixture(page);
  api.previewStatus = 200;
  const books = titles.map(([title], i) => ({
    ...book,
    title: privateDraft && !i ? longTitle : title,
    author:
      i === 5
        ? "Tô Hoài"
        : i === 3
          ? "ViRead Sư phạm Tiếng Việt (CC0)"
          : "ViRead",
    visibility_scope: privateDraft ? "PARENT_PRIVATE" : "CATALOG",
    id: i === 0 ? ids.book : ids.book.slice(0, -2) + String(10 + i),
  }));
  const pages = [ids.page, secondPage].map((page_id, i) => ({
    page_id,
    page_number: i + 1,
    lifecycle_status: "ACTIVE",
    current_verified_revision_id: ids.revision,
    preview_url: "http://127.0.0.1:8000/test-page.svg",
  }));
  await page.route(
    "http://127.0.0.1:8000/**/books/catalog**",
    async (route) => {
      if (route.request().method() !== "GET") return route.fallback();
      const path = new URL(route.request().url()).pathname;
      const json = path.endsWith("/books/catalog")
        ? books
        : path.endsWith(`/books/catalog/${ids.book}/preview`)
          ? privateDraft
            ? []
            : pages
          : path.endsWith(`/books/catalog/${ids.book}`)
            ? books[0]
            : null;
      if (!json) return route.fallback();
      return route.fulfill({
        json,
        headers: { "access-control-allow-origin": PLAYWRIGHT_ORIGIN },
      });
    },
  );
}

test("catalog uses topic illustrations on wide cards and mobile thumbnails", async ({
  page,
}, testInfo) => {
  await mockCatalog(page);
  await page.goto(`/books?childId=${ids.child}`);
  for (const [title, scene] of titles) {
    const cover = page.locator(`[data-cover-scene="${scene}"]`).first();
    await expect(cover, title).toBeVisible();
    await expect(cover.locator('[data-cover-part="art"]')).toHaveCSS(
      "background-image",
      new RegExp(`/${scene}.webp`),
    );
    await cover.evaluate(async (element) => {
      const art = element.querySelector('[data-cover-part="art"]')!;
      const image = new Image();
      image.src = getComputedStyle(art).backgroundImage.slice(5, -2);
      await image.decode();
    });
  }
  await page.evaluate(() => document.fonts.ready);
  await page.screenshot({
    path: testInfo.outputPath("covers.png"),
    fullPage: true,
  });
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= window.innerWidth,
    ),
  ).toBe(true);
});

test("opening the library on a fresh device resumes after choosing a reader", async ({
  page,
}) => {
  await mockCatalog(page);
  await page.goto("/books", { waitUntil: "domcontentloaded" });
  await expect(page).toHaveURL(
    /\/dashboard\?focus=child-selection&reason=missing/,
  );
  await page
    .getByRole("button", { name: child.alias + ", lớp " + child.grade })
    .click();
  await expect(page).toHaveURL(/\/books$/);
  await expect(
    page.locator('[data-cover-scene="school-cat"]').first(),
  ).toBeVisible();
});

test("a scanned page survives profile selection and prints without the surrounding dashboard", async ({
  page,
}, testInfo) => {
  await mockCatalog(page);
  const target = `/books/${ids.book}?qr=1&pageId=${secondPage}`;
  await page.goto(target, { waitUntil: "domcontentloaded" });
  await expect(page).toHaveURL(
    /\/dashboard\?focus=child-selection&reason=missing&qrBook=/,
  );
  await page
    .getByRole("button", { name: `${child.alias}, lớp ${child.grade}` })
    .click();
  await expect(page).toHaveURL(target);
  await expect(
    page.locator('[data-cover-scene="school-cat"]').first(),
  ).toBeVisible();
  const open = page.getByTestId("open-printable-qr-card-btn");
  await expect(open).toBeVisible();
  await page.evaluate(() => document.fonts.ready);
  await page.screenshot({
    path: testInfo.outputPath("detail.png"),
    fullPage: true,
  });
  await open.click();
  const dialog = page.getByRole("dialog");
  const ticket = page.getByTestId("printable-qr-ticket");
  const link = dialog.getByRole("link", { name: "Mở thử liên kết" });
  await expect(dialog.getByRole("radio", { name: "Trang 2" })).toBeChecked();
  const startPage = dialog.getByRole("combobox", { name: "Trang bắt đầu" });
  await startPage.selectOption(ids.page);
  await expect(link).toHaveAttribute(
    "href",
    new RegExp(`/books/${ids.book}\\?qr=1&pageId=${ids.page}$`),
  );
  await expect(ticket).toContainText("Trang 1");
  await startPage.selectOption(secondPage);
  await expect(link).toHaveAttribute(
    "href",
    new RegExp(`/books/${ids.book}\\?qr=1&pageId=${secondPage}$`),
  );
  await expect(ticket).toContainText("Trang 2");
  await expect(ticket).not.toContainText(child.alias);
  await expect(ticket.locator("svg[viewBox]").last()).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath("dialog.png") });
  await page.emulateMedia({ media: "print" });
  await expect(ticket).toBeVisible();
  await expect(open).toBeHidden();
  await expect(page.getByTestId("print-qr-card-btn")).toBeHidden();
  await expect(dialog.getByRole("radio", { name: "Trang 2" })).toBeHidden();
  await page.pdf({
    path: testInfo.outputPath("ticket.pdf"),
    preferCSSPageSize: true,
  });
  await page.emulateMedia({ media: null });
  await dialog.getByRole("radio", { name: "Cả cuốn sách" }).check();
  await expect(link).toHaveAttribute(
    "href",
    new RegExp(`/books/${ids.book}\\?qr=1$`),
  );
  await expect(ticket).toContainText("Cả cuốn sách");
  await page.pdf({
    path: testInfo.outputPath("book.pdf"),
    preferCSSPageSize: true,
  });
  await expect(
    dialog.getByRole("radio", { name: "Cả cuốn sách" }),
  ).toBeChecked();
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await expect(open).toBeFocused();
  await expect(
    page.getByRole("button", { name: "Chọn trang 2" }),
  ).toHaveAttribute("aria-pressed", "true");
});

test("long private titles fit the book and ticket when no page is available", async ({
  page,
}, testInfo) => {
  await mockCatalog(page, true);
  await page.goto(`/books/${ids.book}?childId=${ids.child}`);
  await expect(page.locator('[data-cover-scene="dew"]').first()).toBeVisible();
  await expect(
    page.getByRole("heading", { name: longTitle, level: 1 }),
  ).toBeVisible();
  await page.evaluate(() => document.fonts.ready);
  if (testInfo.project.name === "desktop") {
    const lettering = page
      .locator('[data-cover-part="title-block"]')
      .getByText(longTitle);
    await expect(lettering).toBeVisible();
    expect(
      await lettering.evaluate((el) => el.scrollHeight <= el.clientHeight + 1),
    ).toBe(true);
  }
  await page.screenshot({
    path: testInfo.outputPath("long-title.png"),
    fullPage: true,
  });
  await page.getByTestId("open-printable-qr-card-btn").click();
  const dialog = page.getByRole("dialog");
  const ticket = dialog.getByTestId("printable-qr-ticket");
  await expect(dialog.getByRole("radio")).toHaveCount(0);
  await expect(ticket).toContainText(longTitle);
  await expect(ticket).toContainText("Chỉ phụ huynh sở hữu");
  await expect(ticket).not.toContainText("Chuẩn bị đọc");
  await expect(
    dialog.getByRole("link", { name: "Mở thử liên kết" }),
  ).toHaveAttribute("href", new RegExp(`/books/${ids.book}\\?qr=1$`));
  await expect(dialog.getByTestId("print-qr-card-btn")).toBeInViewport();
  for (const element of [ticket, dialog]) {
    expect(
      await element.evaluate((el) => el.scrollWidth <= el.clientWidth + 1),
    ).toBe(true);
  }
  await page.emulateMedia({ media: "print" });
  await expect(ticket).toBeVisible();
  await expect(dialog.getByTestId("print-qr-card-btn")).toBeHidden();
  await page.screenshot({
    path: testInfo.outputPath("private-ticket.png"),
    fullPage: true,
  });
});

test("a parent's cover preview follows the draft title before saving", async ({
  page,
}, testInfo) => {
  await installApiFixture(page);
  await page.route(
    "http://127.0.0.1:8000/**/books/my-books**",
    async (route) => {
      if (route.request().method() !== "GET") return route.fallback();
      const paged = new URL(route.request().url()).pathname.endsWith("/paged");
      return route.fulfill({
        json: paged ? { items: [], total: 0, offset: 0, limit: 9 } : [],
        headers: { "access-control-allow-origin": PLAYWRIGHT_ORIGIN },
      });
    },
  );
  // Let the server markup paint before the page code, as on a slow phone.
  // A visible, enabled button must already be able to open the form.
  let resume!: () => void;
  const gate = new Promise<void>((resolve) => {
    resume = resolve;
  });
  await page.route("**/_next/static/**/*.js*", async (route) => {
    await gate;
    return route.fallback();
  });
  const open = page
    .getByRole("button", { name: "Tạo sách riêng", exact: true })
    .first();
  try {
    await page.goto("/my-books", { waitUntil: "commit" });
    await expect(open).toBeVisible();
    await expect(open).toBeDisabled({ timeout: 3000 });
  } finally {
    resume();
  }
  await expect(open).toBeEnabled({ timeout: 30000 });
  await open.click();
  const title = page.getByLabel(/Tên sách/).first();
  await title.fill("Thánh Gióng");
  const preview = page.getByTestId("new-private-cover-preview");
  await expect(preview.locator('[data-cover-scene="giong"]')).toBeVisible();
  await title.fill("Chú Cuội ngồi gốc cây đa");
  await expect(preview.locator('[data-cover-scene="cuoi"]')).toBeVisible();
  await preview.scrollIntoViewIfNeeded();
  await page.evaluate(() => document.fonts.ready);
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= window.innerWidth,
    ),
  ).toBe(true);
  await page.screenshot({ path: testInfo.outputPath("draft.png") });
});
