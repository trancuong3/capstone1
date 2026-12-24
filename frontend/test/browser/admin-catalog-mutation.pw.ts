import { expect, test } from "@playwright/test";
import {
  book,
  installApiFixture,
  PLAYWRIGHT_ORIGIN,
  setRole,
} from "./real-data-fixture";

test("admin filtered soft delete retains the whole-catalog KPI and avoids an extra catalog GET", async ({
  page,
}) => {
  const api = await installApiFixture(page);
  await setRole(page, "admin");
  const first = {
    ...book,
    name: "Sách kiểm thử một",
    title: "Sách kiểm thử một",
  };
  const others = [
    {
      ...book,
      id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      name: "Sách khác A",
      title: "Sách khác A",
    },
    {
      ...book,
      id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
      name: "Sách khác B",
      title: "Sách khác B",
    },
  ];
  let catalog = [first, ...others];
  let catalogGets = 0;
  const removed: string[] = [];
  const headers = {
    "access-control-allow-origin": PLAYWRIGHT_ORIGIN,
    "access-control-allow-headers": "authorization,content-type,accept",
    "access-control-allow-methods": "GET,DELETE,OPTIONS",
  };
  await page
    .context()
    .route("http://127.0.0.1:8000/books/admin/catalog**", async (route) => {
      const request = route.request();
      const url = new URL(request.url());
      if (request.method() === "OPTIONS")
        return route.fulfill({ status: 204, headers });
      expect(request.headers().authorization).toMatch(/^Bearer /);
      if (
        url.pathname === "/books/admin/catalog" &&
        request.method() === "GET"
      ) {
        catalogGets += 1;
        const search = url.searchParams.get("search")?.trim();
        const result = search
          ? catalog.filter((item) => item.title.includes(search))
          : catalog;
        return route.fulfill({
          headers,
          contentType: "application/json",
          json: result.map((item) => ({
            book: item,
            page_count: 2,
            processing_count: 0,
            needs_review_count: 1,
            verified_count: 1,
            parent_catalog_eligible: true,
          })),
        });
      }
      if (
        url.pathname === `/books/admin/catalog/${first.id}` &&
        request.method() === "DELETE"
      ) {
        removed.push(first.id);
        catalog = catalog.filter((item) => item.id !== first.id);
        return route.fulfill({
          headers,
          contentType: "application/json",
          json: { book_id: first.id, is_deleted: true },
        });
      }
      return route.fallback();
    });

  await page.goto("/admin/books");
  const total = page.getByTestId("books-kpi-total");
  await expect(total.getByText("3", { exact: true })).toBeVisible();
  await page
    .getByRole("searchbox", { name: "Tìm theo tên sách, tiêu đề hoặc tác giả" })
    .fill(first.title);
  await expect(page.getByRole("heading", { name: first.title })).toBeVisible();
  await expect(
    page.getByRole("heading", { name: others[0].title }),
  ).toHaveCount(0);
  await expect(total.getByText("3", { exact: true })).toBeVisible();
  const beforeDelete = catalogGets;
  await page.getByRole("button", { name: "Xóa sách" }).click();
  await page
    .getByRole("dialog", { name: "Xác nhận xóa sách" })
    .getByRole("button", { name: "Xóa sách" })
    .click();
  await expect(page.getByText("Đã xóa sách", { exact: true })).toBeVisible();
  await expect(page.getByRole("heading", { name: first.title })).toHaveCount(0);
  await expect(total.getByText("2", { exact: true })).toBeVisible();
  expect(removed).toEqual([first.id]);
  expect(catalogGets).toBe(beforeDelete);
  expect(api.unexpected).toEqual([]);
});
