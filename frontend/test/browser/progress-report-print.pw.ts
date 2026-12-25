import { expect, test } from "@playwright/test";

import { ids, installApiFixture } from "./real-data-fixture";

test("Parent progress print keeps report evidence but removes interactive controls", async ({
  page,
}, testInfo) => {
  const api = await installApiFixture(page);
  await page.goto(`/reports?childId=${ids.child}`);
  const report = page.locator('[data-print-report="progress"]');
  await expect(report).toBeVisible();
  await expect(
    report.getByRole("heading", { name: /Tiến bộ của Bé API/ }),
  ).toBeVisible();
  await expect(report.getByTestId("five-minute-train-cta-card")).toBeVisible();
  await expect(report.locator("select").first()).toBeVisible();
  await expect(
    report.getByRole("heading", { name: "Các dấu hiệu khi đọc" }),
  ).toBeVisible();
  await expect(
    report.getByRole("heading", { name: "Bé API đang đọc thế nào?" }),
  ).toBeVisible();
  await expect(
    report.getByRole("radiogroup", { name: "Khoảng thời gian đánh giá" }),
  ).toBeVisible();
  await expect(
    report.getByRole("heading", { name: "Chưa đủ dữ liệu để đánh giá" }),
  ).toBeVisible();

  await page.emulateMedia({ media: "print" });
  await expect(
    report.getByText(/ViRead · Báo cáo tiến bộ đọc sách gia đình/),
  ).toBeVisible();
  await expect(
    report.getByRole("heading", { name: /Tiến bộ của Bé API/ }),
  ).toBeHidden();
  await expect(report.getByTestId("five-minute-train-cta-card")).toBeHidden();
  await expect(report.locator("select").first()).toBeHidden();
  await expect(page.getByTestId("viread-assistant-launcher-wrap")).toBeHidden();
  await expect(report).toHaveCSS("break-inside", "auto");
  await expect(
    report.getByRole("heading", { name: "Các dấu hiệu khi đọc" }),
  ).toBeVisible();
  await expect(
    report.getByRole("heading", { name: "Bé API đang đọc thế nào?" }),
  ).toBeVisible();
  await expect(
    report.getByRole("radiogroup", { name: "Khoảng thời gian đánh giá" }),
  ).toBeHidden();
  await expect(
    report.getByText("Kỳ: 2026-09-09 → 2026-10-08", { exact: true }),
  ).toBeVisible();
  expect(await report.locator("button:visible, select:visible").count()).toBe(
    0,
  );

  // PDF uses only synthetic intercepted report data, not a real account or printer.
  await page.pdf({
    path: testInfo.outputPath("synthetic-progress-report-a4.pdf"),
    format: "A4",
    printBackground: true,
  });
  await page.emulateMedia({ media: "screen" });
  await expect(report.getByTestId("five-minute-train-cta-card")).toBeVisible();
  await expect(report.locator("select").first()).toBeVisible();
  expect(api.unexpected).toEqual([]);
});
