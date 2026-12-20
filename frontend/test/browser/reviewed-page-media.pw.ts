import { expect, test, type Page } from "@playwright/test";
import {
  book,
  ids,
  installApiFixture,
  PLAYWRIGHT_ORIGIN,
  fulfillReviewedImage,
} from "./real-data-fixture";

const pages = Array.from({ length: 12 }, (_, index) => ({
  page_id: "51000000-0000-4000-8000-" + String(index + 1).padStart(12, "0"),
  current_verified_revision_id:
    "61000000-0000-4000-8000-" + String(index + 1).padStart(12, "0"),
  page_number: index + 1,
  lifecycle_status: "ACTIVE",
  preview_url: "https://storage.invalid/old-page-" + (index + 1) + ".png",
}));
const asset = "77777777-0000-4000-8000-777777777777";

async function openGallery(page: Page, denyLast: boolean) {
  const calls: number[] = [];
  const external: string[] = [];
  const catalog = "/books/catalog/" + ids.book;
  const headers = { "access-control-allow-origin": PLAYWRIGHT_ORIGIN };
  await installApiFixture(page);
  await page.addInitScript(({ parent, child }) => {
    sessionStorage.setItem("viread:selected-child:" + parent, child);
  }, ids);
  page.on("request", (request) => {
    if (new URL(request.url()).hostname === "storage.invalid")
      external.push("external");
  });
  await page.route("**" + catalog + "**", async (route) => {
    const request = route.request();
    if (request.method() !== "GET") return route.fallback();
    const { pathname, search } = new URL(request.url());
    if (pathname === catalog)
      return route.fulfill({
        headers,
        json: {
          ...book,
          cover_url: "/studio/assets/" + asset + "/media",
          cover_source_type: "USER_UPLOAD",
        },
      });
    if (pathname === catalog + "/preview")
      return route.fulfill({ headers, json: pages });
    if (pathname === catalog + "/artwork/" + asset)
      return fulfillReviewedImage(route, null);
    const entry = pages.find(
      (row) => pathname === catalog + "/pages/" + row.page_id + "/image",
    );
    if (!entry) return route.fallback();
    expect(search).toBe("?revision_id=" + entry.current_verified_revision_id);
    calls.push(entry.page_number);
    return fulfillReviewedImage(
      route,
      entry.current_verified_revision_id,
      denyLast && entry.page_number === 12,
    );
  });
  await page.goto("/books/" + ids.book, { waitUntil: "domcontentloaded" });
  const first = page.getByRole("button", { name: "Chọn trang 1", exact: true });
  await expect(first).toBeAttached();
  await expect(
    page.locator('img[src^="blob:"][alt^="Ảnh bìa sách"]').first(),
  ).toBeVisible();
  await first.scrollIntoViewIfNeeded();
  await expect(first.getByText("Trang sách đã sẵn sàng")).toBeVisible();
  await expect(first.locator("img")).toHaveAttribute("src", /^blob:/u);
  expect(calls).toContain(1);
  expect(calls).not.toContain(12);
  const initial = new Set(calls).size;
  expect(initial).toBeLessThan(12);
  return { calls, external, first, initial };
}

test("only visible verified originals load, with revocation when they leave the viewport", async ({
  page,
}, info) => {
  const { calls, external, first, initial } = await openGallery(page, false);
  if (info.project.name === "mobile") expect(initial).toBeLessThanOrEqual(4);
  const last = page.getByRole("button", { name: "Chọn trang 12", exact: true });
  await last.scrollIntoViewIfNeeded();
  await expect(last.getByText("Trang sách đã sẵn sàng")).toBeVisible();
  await expect(first.locator("img")).toHaveCount(0);
  await last.click();
  await expect(last).toHaveAttribute("aria-pressed", "true");
  expect(calls).toContain(12);
  expect(external).toEqual([]);
  console.log(
    JSON.stringify({
      viewport: info.project.name,
      initialImages: initial,
      pages: pages.length,
    }),
  );
});

test("a mismatched original retires the gallery and prevents reading the old book", async ({
  page,
}) => {
  const { calls, external } = await openGallery(page, true);
  await page
    .getByRole("button", { name: "Chọn trang 12", exact: true })
    .scrollIntoViewIfNeeded();
  await expect(page.getByRole("main").getByRole("alert")).toContainText(
    "Sách hiện chưa sẵn sàng",
  );
  await expect(page.getByRole("button", { name: "Chuẩn bị đọc" })).toHaveCount(
    0,
  );
  await expect(
    page.getByRole("button", { name: /^Chọn trang \d+$/u }),
  ).toHaveCount(0);
  await expect(page.locator('img[src^="blob:"]')).toHaveCount(0);
  expect(calls.filter((n) => n === 12)).toHaveLength(1);
  expect(external).toEqual([]);
});
