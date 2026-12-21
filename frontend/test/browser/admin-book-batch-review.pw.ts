import { expect, test, type Page, type Route } from "@playwright/test";
import {
  ids,
  installApiFixture,
  PLAYWRIGHT_ORIGIN,
  setRole,
} from "./real-data-fixture";

const stamp = "2026-12-01T10:20:30.123456Z";
const catalog = `/books/admin/catalog/${ids.book}`;
const rows = [
  {
    number: 1,
    page: ids.page,
    revision: ids.revision,
    text: "Bé An đi chơi.",
    draft: "Be An đi chơi.",
  },
  {
    number: 2,
    page: "55555555-5555-4555-8555-555555555556",
    revision: ids.draftRevision,
    text: "Nắng vàng trên đồi.",
    draft: "Nắng vàng trên đồi.",
  },
];
const headers = {
  "access-control-allow-origin": PLAYWRIGHT_ORIGIN,
  "access-control-allow-headers": "authorization,content-type,accept",
  "access-control-allow-methods": "GET,POST,OPTIONS",
};

function snapshot(row: (typeof rows)[number]) {
  return {
    page_id: row.page,
    page_revision_id: row.revision,
    workflow_id: "99999999-9999-4999-8999-99999999999" + row.number,
    expected_candidate_hash: String(row.number).repeat(64),
    expected_candidate_version: 1,
    expected_image_sha256: (row.number === 1 ? "a" : "b").repeat(64),
    expected_workflow_updated_at: stamp,
  };
}

async function installReview(page: Page, issue?: "finding" | "missing-review") {
  const api = await installApiFixture(page);
  await setRole(page, "admin");
  const scans: number[] = [];
  const decisions: unknown[] = [];
  const respond = (route: Route, json: unknown) =>
    route.fulfill({ headers, json });
  const processing = (row: (typeof rows)[number]) => ({
    page_id: row.page,
    page_revision_id: row.revision,
    revision_no: 1,
    verification_status: decisions.length ? "VERIFIED" : "NEEDS_REVIEW",
    lifecycle_status: "ACTIVE",
    ocr_preview_metadata: {},
    verified_at: decisions.length ? stamp : null,
    current_verified_revision_id: decisions.length ? row.revision : null,
  });

  await page.route("http://127.0.0.1:8000/books/admin/**", async (route) => {
    const request = route.request();
    if (request.method() === "OPTIONS")
      return route.fulfill({ status: 204, headers });
    const url = new URL(request.url());
    if (url.pathname === catalog + "/pages") {
      return respond(
        route,
        rows.map((row) => ({
          book_id: ids.book,
          page_number: row.number,
          processing: processing(row),
          text_preview: decisions.length ? row.text : row.draft,
        })),
      );
    }
    if (url.pathname === catalog + "/verify-batch") {
      expect(request.method()).toBe("POST");
      expect(request.headers().authorization).toMatch(/^Bearer /);
      decisions.push(request.postDataJSON());
      return respond(route, {
        book_id: ids.book,
        verified_count: rows.length,
        parent_catalog_eligible: true,
      });
    }
    const row = rows.find((item) => url.pathname.includes(item.page));
    if (!row) return route.fallback();
    const expected = snapshot(row);
    const base = "/books/admin/pages/" + row.page;
    if (url.pathname === base + "/revisions/" + row.revision) {
      return respond(route, {
        ...processing(row),
        draft_text: row.draft,
        words: row.draft.split(" ").map((text, index) => ({
          word_index: index,
          line_index: 0,
          text,
          normalized_text: text.toLocaleLowerCase("vi").replace(/\.$/u, ""),
          bbox: [0.1 + index * 0.18, 0.2, 0.15, 0.05],
          ocr_confidence: 0.91,
        })),
        ocr_metadata: {},
        created_at: stamp,
        verified_by: null,
      });
    }
    if (url.pathname === base + "/ai-workflows") {
      expect(request.postDataJSON()).toMatchObject({
        page_revision_id: row.revision,
        draft_text: row.draft,
      });
      scans.push(row.number);
      const hash = expected.expected_candidate_hash;
      return respond(route, {
        workflow_id: expected.workflow_id,
        page_id: row.page,
        book_id: ids.book,
        page_revision_id: row.revision,
        status: "READY_FOR_ADMIN_REVIEW",
        stage: "READY_FOR_ADMIN_REVIEW",
        progress: { completed_chunks: 1, total_chunks: 1 },
        attempts: 1,
        error_code: null,
        original_ocr_hash: "e".repeat(64),
        admin_input_hash: "e".repeat(64),
        proofread_text: row.text,
        proofread_output_hash: hash,
        corrections: [],
        uncertain_word_indices: [],
        proofread_metadata: {},
        safety_metadata: {
          all_chunks_completed: true,
          chunks_total: 1,
          chunks_completed: 1,
          content_hash: hash,
        },
        candidate_history: [],
        safety_history: [],
        review_history: [],
        candidate_text: row.text,
        candidate_hash: hash,
        candidate_version: 1,
        safety_input_hash: hash,
        hash_match: true,
        suitability: "SUITABLE",
        safety_status: "PROVISIONAL",
        all_chunks_completed: true,
        ...(issue === "missing-review" && row.number === 2
          ? {}
          : { page_review_complete: true }),
        image_safety_status: "UNASSESSED_NO_VISION_MODEL",
        source_image_sha256: expected.expected_image_sha256,
        findings:
          issue === "finding" && row.number === 2 ? [{ severity: "HIGH" }] : [],
        provider_events: [],
        ocr_approved_at: null,
        final_approved_text_hash: null,
        created_at: stamp,
        updated_at: stamp,
      });
    }
    if (url.pathname === base + "/image") {
      expect(url.searchParams.get("revision_id")).toBe(row.revision);
      return respond(route, {
        page_id: row.page,
        page_revision_id: row.revision,
        page_number: row.number,
        preview_url: `http://127.0.0.1:8000/review-${row.number}.svg`,
        width: 480,
        height: 320,
      });
    }
    return route.fallback();
  });
  await page.route("http://127.0.0.1:8000/review-*.svg", async (route) => {
    const row = rows[route.request().url().endsWith("1.svg") ? 0 : 1];
    await route.fulfill({
      headers,
      contentType: "image/svg+xml",
      body: `<svg xmlns="http://www.w3.org/2000/svg" width="480" height="320">
        <rect width="480" height="320" fill="${row.number === 1 ? "#dff1fb" : "#fff1d1"}"/>
        <circle cx="${row.number === 1 ? 100 : 365}" cy="90" r="46" fill="#ffc44e"/>
        <path d="M0 192Q150 50 480 200V260H0Z" fill="#76bc9b"/>
        <path d="M0 210Q290 105 480 188V260H0Z" fill="#369889"/>
        <rect y="246" width="480" height="74" fill="#fffdf3"/>
        <text x="240" y="294" text-anchor="middle" font-family="Arial" font-size="30" fill="#24344b">${row.text}</text>
      </svg>`,
    });
  });
  await page.goto("/admin/books/" + ids.book);
  const start = page.getByRole("button", { name: /Chạy AI duyệt hàng loạt/ });
  await start.click();
  return { api, scans, decisions, start };
}

test("Admin reviews text and images, then confirms the whole book once", async ({
  page,
}, testInfo) => {
  const { api, scans, decisions, start } = await installReview(page);
  const dialog = page.getByRole("dialog", {
    name: "Xác nhận nội dung an toàn",
  });
  await expect(dialog.getByText("Đã tải 2/2 ảnh")).toBeVisible();
  expect(scans).toEqual([1, 2]);
  for (const row of rows) {
    await expect(dialog.getByText(row.text, { exact: true })).toBeVisible();
    await expect(
      dialog.getByRole("img", { name: "Ảnh trang " + row.number }),
    ).toBeVisible();
  }
  const approve = dialog.getByRole("button", { name: "Duyệt cả 2 trang" });
  await expect(approve).toBeDisabled();
  expect(decisions).toEqual([]);
  await expect
    .poll(() => dialog.evaluate((node) => node.scrollWidth - node.clientWidth))
    .toBeLessThanOrEqual(1);
  await page.screenshot({
    path: testInfo.outputPath("batch-review.png"),
    animations: "disabled",
  });
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect(
    start.or(page.getByRole("button", { name: /Xác nhận nội dung an toàn/ })),
  ).toBeFocused();
  await page.keyboard.press("Enter");
  const checkbox = dialog.getByRole("checkbox");
  await expect(checkbox).toBeEnabled();
  await expect(checkbox).not.toBeChecked();
  await checkbox.focus();
  await page.keyboard.press("Space");
  await expect(approve).toBeEnabled();
  expect(decisions).toEqual([]);
  await approve.scrollIntoViewIfNeeded();
  await page.screenshot({
    path: testInfo.outputPath("batch-confirm.png"),
    animations: "disabled",
  });
  await approve.click();
  await expect(
    page.getByText("Sách đã có trong thư viện phụ huynh."),
  ).toBeVisible();
  expect(decisions).toEqual([
    { safety_confirmed: true, pages: rows.map(snapshot) },
  ]);
  await page.keyboard.press("Escape");
  await expect(start).toBeDisabled();
  await expect(page.getByText("Bé An đi chơi.", { exact: true })).toBeVisible();
  expect(api.unexpected).toEqual([]);
});

for (const issue of ["finding", "missing-review"] as const) {
  test(`Admin cannot approve a book with a page safety issue (${issue})`, async ({
    page,
  }) => {
    const { scans, decisions } = await installReview(page, issue);
    const dialog = page.getByRole("dialog");
    await expect(dialog.getByText("Chưa thể duyệt hàng loạt")).toBeVisible();
    await expect(
      dialog.getByRole("link", { name: "Kiểm tra riêng" }),
    ).toHaveAttribute("href", `/admin/books/${ids.book}/pages/${rows[1].page}`);
    await expect(dialog.getByRole("checkbox")).toHaveCount(0);
    await expect(dialog.getByRole("button", { name: /Duyệt cả/ })).toHaveCount(
      0,
    );
    expect(scans).toEqual([1, 2]);
    expect(decisions).toEqual([]);
  });
}
