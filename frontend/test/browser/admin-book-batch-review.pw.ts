import { expect, test, type Page, type Route } from "@playwright/test";
import {
  book,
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

type ReviewCase =
  | "finding"
  | "missing-review"
  | "invalid-words"
  | "conflict"
  | "spelling"
  | "changed-meaning"
  | "timeout"
  | "legacy-verified"
  | "legacy-correction"
  | "rights-pending";

async function installReview(
  page: Page,
  issue?: ReviewCase,
  waitForPageRefresh?: Promise<void>,
) {
  const api = await installApiFixture(page);
  await setRole(page, "admin");
  const scans: number[] = [];
  const decisions: unknown[] = [];
  // Old catalog responses can mark every text VERIFIED without telling the
  // UI which pages have passed all three checks for this exact revision.
  const legacy = issue === "legacy-verified" || issue === "legacy-correction";
  const verified = new Set<number>(legacy ? [1, 2] : []);
  const receipts = new Set<number>(legacy ? [1] : []);
  const detailReads: number[] = [];
  let latestFinding: Record<string, unknown> =
    issue === "invalid-words" ? { ai_review_recheck: true } : {};
  let rightsReady = issue !== "rights-pending";
  const respond = (route: Route, json: unknown) =>
    route.fulfill({ headers, json });
  const processing = (row: (typeof rows)[number]) => ({
    page_id: row.page,
    page_revision_id: row.revision,
    revision_no: 1,
    verification_status: verified.has(row.number) ? "VERIFIED" : "NEEDS_REVIEW",
    lifecycle_status: "ACTIVE",
    ocr_preview_metadata: legacy
      ? row.number === 1
        ? { ai_review_required: true, ai_review_mode: "AI_AUTO_VERIFIED" }
        : {}
      : {
          ai_review_missing: false,
          ai_review_warning:
            issue === "finding" &&
            scans.includes(row.number) &&
            row.number === 2,
          ...(row.number === 2 ? latestFinding : {}),
        },
    verified_at: verified.has(row.number) ? stamp : null,
    current_verified_revision_id: verified.has(row.number)
      ? row.revision
      : null,
  });

  await page.route("http://127.0.0.1:8000/books/admin/**", async (route) => {
    const request = route.request();
    if (request.method() === "OPTIONS")
      return route.fulfill({ status: 204, headers });
    const url = new URL(request.url());
    if (url.pathname === "/books/admin/catalog") {
      return respond(route, [
        {
          book,
          processing_count: 0,
          page_count: rows.length,
          verified_count: verified.size,
          needs_review_count: rows.length - verified.size,
          parent_catalog_eligible: rightsReady && receipts.size === rows.length,
        },
      ]);
    }
    if (url.pathname === catalog + "/pages") {
      if (scans.length === rows.length) await waitForPageRefresh;
      return respond(
        route,
        rows.map((row) => ({
          book_id: ids.book,
          page_number: row.number,
          processing: processing(row),
          text_preview: verified.has(row.number) ? row.text : row.draft,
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
    if (
      url.pathname ===
      base + "/revisions/" + row.revision + "/ai-workflows/latest"
    ) {
      return respond(route, null);
    }
    if (request.method() !== "GET" && url.pathname !== base + "/ai-workflows") {
      decisions.push(url.pathname);
      return route.fulfill({
        headers,
        status: 409,
        json: { detail: "No manual review expected" },
      });
    }
    if (url.pathname === base + "/revisions/" + row.revision) {
      detailReads.push(row.number);
      const approved = receipts.has(row.number);
      const corrected = issue === "legacy-correction" && row.number === 2;
      const text = verified.has(row.number) ? row.text : row.draft;
      return respond(route, {
        ...processing(row),
        draft_text: text,
        words: text.split(" ").map((text, index) => ({
          word_index: index,
          line_index: 0,
          text,
          normalized_text: text.toLocaleLowerCase("vi").replace(/\.$/u, ""),
          bbox: [0.1 + index * 0.18, 0.2, 0.15, 0.05],
          ocr_confidence: 0.91,
          ...(issue === "invalid-words" && row.number === 2 && index === 0
            ? { geometry_quality: "invalid" }
            : {}),
        })),
        ocr_metadata:
          approved || corrected
            ? {
                page_review: {
                  ...(corrected
                    ? {
                        policy: approved
                          ? "viread-catalog-proofreading-2"
                          : "viread-catalog-proofreading-1",
                        transcription_matches: false,
                        source_safety: "SAFE",
                        correction: "ORTHOGRAPHY_ONLY",
                      }
                    : {}),
                  status: "APPROVED",
                  spelling: "CORRECT",
                  text_safety: "SUITABLE",
                  image_safety: "SAFE",
                  text_sha256: expected.expected_candidate_hash,
                  image_sha256: expected.expected_image_sha256,
                },
                admin_ai_workflow: {
                  workflow_id: expected.workflow_id,
                  candidate_hash: expected.expected_candidate_hash,
                  source_image_sha256: expected.expected_image_sha256,
                  safety_input_hash: expected.expected_candidate_hash,
                  safety_status: "AUTO_CONFIRMED",
                  image_safety_status: "AI_CONFIRMED_SAFE",
                },
              }
            : {},
        created_at: stamp,
        verified_by: null,
      });
    }
    if (url.pathname === base + "/ai-workflows") {
      expect(request.method()).toBe("POST");
      expect(request.headers().authorization).toMatch(/^Bearer /);
      expect(request.postDataJSON()).toMatchObject({
        page_revision_id: row.revision,
        draft_text: legacy ? row.text : row.draft,
      });
      scans.push(row.number);
      const hash = expected.expected_candidate_hash;
      const flagged = issue === "finding" && row.number === 2;
      const reviewReason =
        row.number === 2 && issue === "changed-meaning"
          ? "CONTENT_CONFLICT"
          : row.number === 2 && issue === "conflict"
            ? "PRINT_DIFFERS"
            : row.number === 2 && issue === "spelling"
              ? "CHECK_SPELLING"
              : null;
      const timeout = issue === "timeout" && row.number === 2;
      const approved =
        !issue || legacy || issue === "rights-pending" || row.number === 1;
      if (approved) {
        verified.add(row.number);
        receipts.add(row.number);
      }
      return respond(route, {
        workflow_id: expected.workflow_id,
        page_id: row.page,
        book_id: ids.book,
        page_revision_id: row.revision,
        status: timeout ? "FAILED" : "READY_FOR_ADMIN_REVIEW",
        stage: timeout ? "FAILED" : "READY_FOR_ADMIN_REVIEW",
        progress: { completed_chunks: 1, total_chunks: 1 },
        attempts: 1,
        error_code: timeout ? "PAGE_IMAGE_UNAVAILABLE" : null,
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
          ...(approved
            ? {
                page_review_status: "APPROVED",
                image_safety_status: "AI_CONFIRMED_SAFE",
              }
            : flagged || reviewReason
              ? {
                  page_review_status: "REVIEW_REQUIRED",
                  page_review_reason: flagged ? "CHECK_CONTENT" : reviewReason,
                }
              : {}),
        },
        candidate_history: [],
        safety_history: [],
        review_history: [],
        candidate_text: row.text,
        candidate_hash: hash,
        candidate_version: 1,
        safety_input_hash: hash,
        hash_match: true,
        suitability: flagged ? "NOT_RECOMMENDED" : "SUITABLE",
        safety_status: approved
          ? "AUTO_CONFIRMED"
          : timeout
            ? "FAILED"
            : "PROVISIONAL",
        all_chunks_completed: true,
        page_review_complete: approved,
        image_safety_status: "UNASSESSED_NO_VISION_MODEL",
        source_image_sha256: expected.expected_image_sha256,
        findings:
          issue === "finding" && row.number === 2 ? [{ severity: "HIGH" }] : [],
        provider_events: [],
        ocr_approved_at: approved ? stamp : null,
        final_approved_text_hash: approved ? hash : null,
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
  const start = page.getByRole("button", { name: /AI rà soát hàng loạt/ });
  await expect(start).toBeEnabled();
  expect(scans).toEqual([]);
  if (legacy) {
    await page.getByText("Nếu sách chưa được duyệt", { exact: true }).click();
    await expect(
      page.getByText(/kiểm tra tiếp bằng ảnh đã lưu/i),
    ).toBeVisible();
    await expect(page.getByText(/xem quyết định duyệt sách/i)).toBeVisible();
    await expect(
      page.getByRole("link", { name: "Kiểm tra riêng" }),
    ).toHaveCount(0);
    await page.getByText("Nếu sách chưa được duyệt", { exact: true }).click();
  }
  await start.click();
  return {
    api,
    scans,
    decisions,
    start,
    detailReads,
    updateFinding: (metadata: Record<string, unknown>) => {
      latestFinding = metadata;
    },
    allowPublication: () => {
      rightsReady = true;
    },
  };
}

test("One click opens the held book and its decision without another scan or approval", async ({
  page,
}, testInfo) => {
  const { api, scans, decisions } = await installReview(page, "rights-pending");
  const reason = "Tạm ẩn sách trong khi kiểm tra bản phát hành.";
  const requests: string[] = [];
  await page.route(
    "http://127.0.0.1:8000/books/admin/quality/books/" + ids.book,
    async (route) => {
      if (route.request().method() === "OPTIONS")
        return route.fulfill({ status: 204, headers });
      requests.push(route.request().method());
      await route.fulfill({
        headers,
        json: {
          book_id: ids.book,
          book_title: book.title,
          reports: [],
          scans: [],
          latest_scan_detail: null,
          decision_history: [],
          assessment: {
            status: "REJECTED_FOR_CHILDREN",
            page_count: 2,
            ocr_completed_pages: 2,
            ocr_approval_valid_pages: 2,
            proofreading_status: "COMPLETED",
            proofreading_completed_pages: 2,
            proofreading_suggestion_count: 0,
            child_safety_status: "COMPLETED",
            child_safety_completed_pages: 2,
            processing_pages: 0,
            failed_pages: 0,
            stale_pages: 0,
            copyright_status: "UNASSESSED",
            copyright_finding_count: 0,
            finding_count: 0,
            high_finding_count: 0,
            medium_finding_count: 0,
            warning_page_count: 0,
            failed_or_unscanned_page_count: 0,
            finding_groups: [],
            assessment_hash: "a".repeat(64),
            assessed_at: stamp,
            admin_approved_at: null,
            admin_approved_by: null,
            admin_approved_by_name: null,
            admin_reason: reason,
            rights_confirmed: false,
            blockers: [],
          },
        },
      });
    },
  );
  await page
    .getByRole("dialog")
    .getByRole("link", { name: "Xem lý do" })
    .click();
  await expect(page).toHaveURL(
    new RegExp("/admin/metadata-quality\\?tab=approval&bookId=" + ids.book),
  );
  const assessment = page.getByRole("dialog", { name: book.title });
  await expect(assessment).toBeVisible();
  await expect(
    assessment
      .getByText("Không được phép cho trẻ đọc", { exact: true })
      .first(),
  ).toBeVisible();
  await expect(assessment.getByText(reason)).toBeInViewport();
  await expect(
    assessment.getByRole("button", { name: "Từ chối sách" }),
  ).toHaveCount(0);
  await expect(
    assessment.getByRole("button", { name: "Quét lại sách" }),
  ).toHaveCount(0);
  await page.screenshot({
    path: testInfo.outputPath("library-assessment.png"),
    animations: "disabled",
  });
  await expect(assessment.getByTestId("book-rights-panel")).not.toHaveAttribute(
    "open",
  );
  await assessment.getByRole("button", { name: "Xem xét lại" }).click();
  await expect(
    assessment.getByLabel("Lý do / ghi chú quyết định"),
  ).toBeFocused();
  await expect(
    assessment.getByLabel("Lý do / ghi chú quyết định"),
  ).toBeInViewport();
  await expect(
    assessment.getByRole("button", { name: "Phê duyệt toàn bộ sách" }),
  ).toBeDisabled();
  await assessment.getByText("Công cụ nâng cao", { exact: true }).click();
  await expect(
    assessment.getByRole("button", { name: "Từ chối sách" }),
  ).toBeVisible();
  await expect(
    assessment.getByRole("button", { name: "Quét lại sách" }),
  ).toBeVisible();
  expect(requests).toEqual(["GET"]);
  expect(scans).toEqual([1, 2]);
  expect(decisions).toEqual([]);
  expect(api.unexpected).toEqual([]);
});

test("One click can check a later library grant after closing the results without resubmitting AI", async ({
  page,
}, testInfo) => {
  const { api, scans, decisions, allowPublication } = await installReview(
    page,
    "rights-pending",
  );
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByText(/Sách chưa hiển thị cho trẻ/)).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect(page.getByText(/Sách chưa hiển thị cho trẻ/)).toBeVisible();
  await expect(page.getByRole("link", { name: "Xem lý do" })).toHaveAttribute(
    "href",
    `/admin/metadata-quality?tab=approval&bookId=${ids.book}`,
  );
  const refresh = page.getByRole("button", { name: "Tải lại kết quả" });
  await expect(refresh).toBeEnabled();
  await expect(
    page.getByRole("button", { name: "Tải lại", exact: true }),
  ).toHaveCount(0);
  await page.screenshot({
    path: testInfo.outputPath("library-waiting.png"),
    animations: "disabled",
  });
  allowPublication();
  await refresh.click();
  await expect(
    page.getByText("Sách đã có trong thư viện phụ huynh."),
  ).toBeVisible();
  await expect(refresh).toHaveCount(0);
  await expect(page.getByRole("link", { name: "Xem lý do" })).toHaveCount(0);
  expect(scans).toEqual([1, 2]);
  expect(decisions).toEqual([]);
  expect(api.unexpected).toEqual([]);
});

test("One click checks all pages and shows publication only after the worker approves each page", async ({
  page,
}, testInfo) => {
  const { api, scans, decisions, start } = await installReview(page);
  const dialog = page.getByRole("dialog", {
    name: "Duyệt sách hàng loạt",
  });
  await expect(
    dialog.getByText("Sách đã có trong thư viện phụ huynh."),
  ).toBeVisible();
  await expect(dialog.getByText("Đã duyệt 2/2 trang")).toBeVisible();
  expect(scans).toEqual([1, 2]);
  expect(decisions).toEqual([]);
  await expect(dialog.getByRole("checkbox")).toHaveCount(0);
  await expect
    .poll(() => dialog.evaluate((node) => node.scrollWidth - node.clientWidth))
    .toBeLessThanOrEqual(1);
  await page.screenshot({
    path: testInfo.outputPath("batch-review.png"),
    animations: "disabled",
  });
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect(start).toBeDisabled();
  await expect(page.getByText("Bé An đi chơi.", { exact: true })).toBeVisible();
  expect(api.unexpected).toEqual([]);
});

test("One click handles an all-VERIFIED old catalog and only submits the page missing its full review", async ({
  page,
}, testInfo) => {
  const { api, scans, decisions, detailReads } = await installReview(
    page,
    "legacy-verified",
  );
  const dialog = page.getByRole("dialog");
  await expect(
    dialog.getByText("Sách đã có trong thư viện phụ huynh."),
  ).toBeVisible();
  expect(detailReads).toContain(1);
  expect(
    detailReads.filter((number) => number === 2).length,
  ).toBeGreaterThanOrEqual(2);
  expect(scans).toEqual([2]);
  expect(decisions).toEqual([]);
  await expect(dialog.getByRole("checkbox")).toHaveCount(0);
  await expect(
    dialog.getByRole("link", { name: "Kiểm tra riêng" }),
  ).toHaveCount(0);
  await expect(page).toHaveURL(new RegExp("/admin/books/" + ids.book + "$"));
  await expect(
    page.getByText("Đã duyệt trang", { exact: true }).locator(".."),
  ).toHaveText(/Đã duyệt trang\s*2/);
  await expect(
    page.getByText("Chờ AI rà soát", { exact: true }).locator(".."),
  ).toHaveText(/Chờ AI rà soát\s*0/);
  await page.screenshot({
    path: testInfo.outputPath("legacy-reviewed.png"),
    animations: "disabled",
  });
  expect(api.unexpected).toEqual([]);
});

test("Batch renews only the expired correction without asking for a manual approval", async ({
  page,
}) => {
  const { api, scans, decisions } = await installReview(
    page,
    "legacy-correction",
  );
  const dialog = page.getByRole("dialog");
  await expect(
    dialog.getByText("Sách đã có trong thư viện phụ huynh."),
  ).toBeVisible();
  expect(scans).toEqual([2]);
  expect(decisions).toEqual([]);
  await expect(
    dialog.getByRole("link", { name: "Kiểm tra riêng" }),
  ).toHaveCount(0);
  expect(api.unexpected).toEqual([]);
});

for (const issue of [
  "finding",
  "conflict",
  "spelling",
  "changed-meaning",
  "missing-review",
  "timeout",
] as const) {
  test(`Admin cannot approve a book with a page safety issue (${issue})`, async ({
    page,
  }, testInfo) => {
    const { api, scans, decisions } = await installReview(page, issue);
    const dialog = page.getByRole("dialog");
    await expect(dialog.getByText("Đã duyệt 1/2 trang")).toBeVisible();
    const manual = dialog.getByRole("link", { name: "Kiểm tra riêng" });
    if (
      issue === "finding" ||
      issue === "spelling" ||
      issue === "conflict" ||
      issue === "changed-meaning"
    ) {
      if (issue === "changed-meaning") {
        await expect(
          dialog.getByText(/tên riêng, số và các từ như “không”/),
        ).toBeVisible();
        await page.screenshot({
          path: testInfo.outputPath("review-meaning.png"),
          animations: "disabled",
        });
      }
      const labels = {
        finding: "Cảnh báo nội dung hoặc hình ảnh",
        conflict: "Đối chiếu ảnh và chữ",
        spelling: "Chính tả · Cần xem",
        "changed-meaning": "Xung đột nội dung",
      };
      for (const [key, label] of Object.entries(labels)) {
        const badge = dialog.getByText(label, { exact: true });
        if (key === issue) await expect(badge).toBeVisible();
        else await expect(badge).toHaveCount(0);
      }
      if (issue === "conflict") {
        await expect(
          dialog.getByText(/Chữ nhận dạng khác bản in.*ảnh đã lưu/),
        ).toBeVisible();
      } else if (issue === "spelling") {
        await expect(
          dialog.getByText(
            /Kiểm tra chính tả trên trang.*Kiểm tra lại và duyệt/,
          ),
        ).toBeVisible();
      }
      await expect(manual).toHaveAttribute(
        "href",
        `/admin/books/${ids.book}/pages/${rows[1].page}`,
      );
    } else {
      await expect(
        dialog.getByText(
          /Cảnh báo nội dung hoặc hình ảnh|Xung đột nội dung|Đối chiếu ảnh và chữ|Chính tả · Cần xem/,
        ),
      ).toHaveCount(0);
      await expect(manual).toHaveCount(0);
      await expect(
        dialog.getByRole("button", { name: /Rà soát lại/ }),
      ).toBeEnabled();
    }
    await expect(
      dialog.getByText("Sách đã có trong thư viện phụ huynh."),
    ).toHaveCount(0);
    await expect(dialog.getByRole("checkbox")).toHaveCount(0);
    await expect(dialog.getByRole("button", { name: /Duyệt cả/ })).toHaveCount(
      0,
    );
    if (issue === "timeout" || issue === "missing-review") {
      await expect(
        dialog.getByRole("link", { name: "Xem trang" }),
      ).toHaveAttribute(
        "href",
        `/admin/books/${ids.book}/pages/${rows[1].page}`,
      );
      if (issue === "timeout")
        await expect(dialog.getByText(/không tải được ảnh/i)).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(dialog).toHaveCount(0);
      await page
        .getByRole("button", { name: "Chưa đủ kết quả", exact: true })
        .click();
      await expect(
        dialog.getByRole("button", { name: /Rà soát lại/ }),
      ).toBeEnabled();
    }
    expect(scans).toEqual([1, 2]);
    expect(decisions).toEqual([]);
    expect(api.unexpected).toEqual([]);
  });
}

test("A delayed list never shows old page totals beside a new batch decision", async ({
  page,
}) => {
  const refresh = Promise.withResolvers<void>();
  const approved = page
    .getByText("Đã duyệt trang", { exact: true })
    .locator("..");
  try {
    const { scans } = await installReview(page, "spelling", refresh.promise);
    const dialog = page.getByRole("dialog");
    await expect(dialog.getByText("Đã duyệt 1/2 trang")).toBeVisible();
    await expect(dialog.getByText("Chính tả · Cần xem")).toBeVisible();
    expect(scans).toEqual([1, 2]);
    await expect(approved).toHaveText(/Đã duyệt trang\s*—/, { timeout: 5_000 });
  } finally {
    refresh.resolve();
  }
  await expect(approved).toHaveText(/Đã duyệt trang\s*1/);
});

test("The page correction link survives a list refresh when word positions block the batch", async ({
  page,
}, testInfo) => {
  const { api, scans, decisions, updateFinding } = await installReview(
    page,
    "invalid-words",
  );
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByText(/Có vùng OCR không hợp lệ/)).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  const card = page.getByRole("article").filter({
    has: page.getByRole("heading", { name: "Trang 2", exact: true }),
  });
  await expect(card.getByText("Kiểm tra từ và vị trí")).toBeVisible();
  updateFinding({
    ai_review_conflict: true,
    ai_review_reason: "CHECK_SPELLING",
  });
  const loaded = page.waitForResponse(
    (response) =>
      response.request().method() === "GET" &&
      new URL(response.url()).pathname === catalog + "/pages" &&
      response.ok(),
  );
  await page.getByRole("button", { name: "Tải lại", exact: true }).click();
  await loaded;
  await page
    .getByRole("button", { name: "Kiểm tra từ và vị trí", exact: true })
    .click();
  await expect(dialog.getByText(/Có vùng OCR không hợp lệ/)).toBeVisible();
  await expect(dialog.getByText(/Chính tả · Cần xem/)).toHaveCount(0);
  await expect(
    dialog.getByRole("link", { name: "Kiểm tra riêng" }),
  ).toHaveAttribute(
    "href",
    "/admin/books/" + ids.book + "/pages/" + rows[1].page,
  );
  await page.screenshot({
    path: testInfo.outputPath("word-position-guidance.png"),
    animations: "disabled",
  });
  expect(scans).toEqual([1]);
  expect(decisions).toEqual([]);
  expect(api.unexpected).toEqual([]);
});

test("A refreshed draft on the same revision replaces the previous batch instructions", async ({
  page,
}, testInfo) => {
  const { api, scans, decisions, updateFinding } = await installReview(
    page,
    "spelling",
  );
  const dialog = page.getByRole("dialog");
  const card = page.getByRole("article").filter({
    has: page.getByRole("heading", { name: "Trang 2", exact: true }),
  });
  await expect(dialog.getByText("Chính tả · Cần xem")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect(card.getByText("Chính tả · Cần xem")).toBeVisible();
  const refresh = page.getByRole("button", { name: "Tải lại", exact: true });
  updateFinding({
    ai_review_conflict: true,
    ai_review_reason: "CONTENT_CONFLICT",
  });
  await refresh.click();
  await expect(card.getByText("Xung đột nội dung")).toBeVisible();
  await expect(page.getByText("Chính tả · Cần xem")).toHaveCount(0);
  await page
    .getByRole("button", { name: "Xung đột nội dung", exact: true })
    .click();
  await expect(dialog.getByText(/Đối chiếu tên riêng/)).toBeVisible();
  await expect(
    dialog.getByRole("link", { name: "Kiểm tra riêng" }),
  ).toHaveAttribute("href", `/admin/books/${ids.book}/pages/${rows[1].page}`);
  await page.screenshot({
    path: testInfo.outputPath("refreshed-batch.png"),
    animations: "disabled",
  });
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  updateFinding({ ai_review_recheck: true });
  await refresh.click();
  await expect(card.getByRole("link", { name: "Xem trang" })).toBeVisible();
  await expect(
    page.getByText(/Xung đột nội dung|Chính tả · Cần xem/),
  ).toHaveCount(0);
  await expect(
    page.getByRole("button", { name: /AI rà soát hàng loạt/ }),
  ).toBeEnabled();
  await expect(
    page.getByText(/Sách đã có trong thư viện phụ huynh/),
  ).toHaveCount(0);
  expect(scans).toEqual([1, 2]);
  expect(decisions).toEqual([]);
  expect(api.unexpected).toEqual([]);
});
