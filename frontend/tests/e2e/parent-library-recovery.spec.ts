import { expect, test } from "@playwright/test";
import {
  book,
  ids,
  installApiFixture,
} from "../../test/browser/real-data-fixture";

test("a parent can refresh an empty shelf, find an approved title without accents and open it", async ({
  page,
}, testInfo) => {
  test.setTimeout(120_000);
  const api = await installApiFixture(page);
  api.emptyCatalog = true;
  await page.addInitScript(({ parent, child }) => {
    sessionStorage.setItem("viread:selected-child:" + parent, child);
  }, ids);
  await page.goto("/dashboard");
  const chooseBook = page.getByRole("button", { name: "Chọn sách" });
  await expect(chooseBook).toBeVisible({ timeout: 60_000 });
  await chooseBook.click();
  await expect(page).toHaveURL(/\/books$/);
  await expect(page.getByText(/sách đã được duyệt/i)).toBeVisible({
    timeout: 45_000,
  });
  const open = page.getByRole("link", { name: "Đọc sách " + book.title });
  await expect(open).toHaveCount(0);
  await expect(
    page.getByRole("link", { name: "Sách của tôi" }),
  ).toHaveAttribute("href", "/my-books");
  await page.screenshot({
    path: testInfo.outputPath("shelf-empty.png"),
    fullPage: true,
  });
  api.emptyCatalog = false;
  await page.getByRole("button", { name: "Thử lại", exact: true }).click();
  await expect(open).toBeVisible();
  const search = page.getByRole("searchbox");
  await search.fill("cau chuyen tu api");
  await expect(search).toHaveValue("cau chuyen tu api");
  await expect
    .poll(
      () =>
        api.requests.filter((entry) => entry.includes("/books/catalog")).length,
    )
    .toBeGreaterThanOrEqual(3);
  await expect(open).toBeVisible();
  await search.fill("không có");
  await expect(
    page.getByRole("heading", { name: "Không tìm thấy cuốn sách phù hợp" }),
  ).toBeVisible();
  await page.getByRole("button", { name: "Xóa bộ lọc" }).click();
  await expect(open).toBeVisible();
  await page.screenshot({
    path: testInfo.outputPath("shelf-approved.png"),
    fullPage: true,
  });
  expect(
    await page.evaluate(
      () =>
        document.documentElement.scrollWidth <=
        document.documentElement.clientWidth + 1,
    ),
  ).toBe(true);
  await open.click();
  await expect(page).toHaveURL(new RegExp("/books/" + ids.book));
  await expect(
    page.getByRole("heading", { name: book.title, exact: true }).first(),
  ).toBeVisible({ timeout: 45_000 });
  await expect(
    page.getByRole("button", { name: "Chuẩn bị đọc" }),
  ).toBeDisabled();
});
