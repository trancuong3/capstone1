import { expect, test, type Page, type Route } from "@playwright/test";
import {
  book,
  ids,
  installApiFixture,
  PLAYWRIGHT_ORIGIN,
} from "./real-data-fixture";

const started = "2026-12-09T02:00:00Z";
const ended = "2026-12-09T02:05:00Z";
const session = {
  id: ids.session,
  child_id: ids.child,
  book_id: ids.book,
  state: "FINISHED",
  started_at: started,
  ended_at: ended,
  duration_ms: 300000,
  book: { ...book, title: "Chú mèo bên cửa sổ", lifecycle_status: "RETIRED" },
};
const period = {
  id: ids.revision,
  child_id: ids.child,
  period_start: "2026-11-10",
  period_end: "2026-12-09",
  generated_at: ended,
};
const assessment = {
  first_pass_correct: 8,
  first_pass_incorrect: 2,
  self_corrected_words: 1,
  unresolved_words: 1,
  retry_attempts: 1,
  skipped_after_retry_limit: 0,
  recognition_uncertain: 0,
};
const progress = {
  ...period,
  automatic: true,
  assessment,
  assessment_coverage: { assessed_sessions: 1, total_sessions: 1 },
  completed_sessions: 1,
  reading_duration_ms: 300000,
  data_status: "partial",
  omission_count: null,
  repetition_count: null,
  long_pause_count: null,
  omission_rate: null,
  repetition_rate: null,
  long_pause_rate: null,
  comprehension_accuracy: null,
  difficult_words: null,
  previous_period: null,
  trend_deltas: null,
  legacy: null,
  availability: {
    metrics: "partial",
    difficult_words: "absent",
    comparison: "absent",
  },
};
const words = "Bé thấy chú mèo nhỏ đang ngủ bên cửa sổ."
  .split(" ")
  .map((text, index) => ({
    text,
    word_id: `50000000-0000-4000-8000-${String(index + 1).padStart(12, "0")}`,
    word_index: index,
    status: index === 3 || index === 8 ? "MISPRONUNCIATION" : "CORRECT",
    self_corrected: false,
  }));
const transcript = "Bé thấy chú méo nhỏ đang ngủ bên của sổ.";

async function loadReports(page: Page) {
  const fixture = await installApiFixture(page);
  const state = { saved: false, writes: 0 };
  async function respond(route: Route, json: unknown, status = 200) {
    await route.fulfill({
      status,
      headers: {
        "access-control-allow-origin": PLAYWRIGHT_ORIGIN,
        "access-control-allow-headers": "authorization,content-type,accept",
        "access-control-allow-methods": "GET,POST,OPTIONS",
      },
      contentType: "application/json",
      body: status === 204 ? undefined : JSON.stringify(json),
    });
  }
  await page.route("http://127.0.0.1:8000/**", async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    if (request.method() === "OPTIONS") return respond(route, null, 204);
    const api = `/system/progress/${ids.child}`;
    if (path === `${api}/periods`)
      return respond(route, {
        items: state.saved ? [period] : [],
        next_cursor: null,
        needs_sync: !state.saved,
      });
    if (path === `${api}/sync`) {
      expect(request.method()).toBe("POST");
      state.writes++;
      state.saved = true;
      return respond(route, progress);
    }
    if (path === api)
      return state.saved ? respond(route, progress) : respond(route, {}, 404);
    if (path === "/reading/history")
      return respond(route, { sessions: [session], next_cursor: null });
    if (path === `/reading/history/${ids.session}`)
      return respond(route, {
        ...session,
        selected_page_revision_ids: [ids.oldRevision],
        reference_page_revision_ids: [ids.oldRevision],
        assessment,
        selected_range_pages: 1,
        pages_completed: 1,
        report_id: ids.revision,
        events: [],
        fluency_assessment: null,
        comprehension: [],
        availability: {
          events: "absent",
          fluency: "absent",
          comprehension: "absent",
        },
      });
    if (path === `/reading/history/${ids.session}/book`)
      return respond(route, session.book);
    if (path === `/reading/sessions/${ids.session}/reports`)
      return respond(route, {
        session_id: ids.session,
        total: 1,
        assessment,
        reports: [
          {
            report_id: ids.revision,
            page_id: ids.page,
            page_revision_id: ids.oldRevision,
            transcript,
            created_at: ended,
            distance: 2,
            alignment: [],
            self_corrected_word_ids: [words[3].word_id],
            summary: {
              assessment_version: 1,
              initial_assessment: words,
              missing_words: [],
              extra_words: [],
              substitutions: [],
              repeated_count: 0,
              repeated_words: [],
              hesitations: [],
              hesitation_seconds: null,
            },
          },
        ],
      });
    if (path === `/reading/pages/${ids.page}`) {
      expect(new URL(request.url()).searchParams.get("session_id")).toBe(
        ids.session,
      );
      expect(new URL(request.url()).searchParams.get("revision_id")).toBe(
        ids.oldRevision,
      );
      return respond(route, {}, 404);
    }
    return route.fallback();
  });
  return { state, fixture };
}

async function fits(page: Page) {
  expect(
    await page.evaluate(
      () =>
        document.documentElement.scrollWidth <=
        document.documentElement.clientWidth,
    ),
  ).toBe(true);
}

test("Progress recovers once and history shows a readable saved passage even without the original page", async ({
  page,
}, info) => {
  const { state, fixture } = await loadReports(page);
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto(`/reports?childId=${ids.child}`);
  await expect(page.getByText("1 buổi", { exact: true })).toBeVisible();
  await expect(page.getByText("80%", { exact: true }).first()).toBeVisible();
  await expect(page.getByText("Báo cáo có dữ liệu chưa đầy đủ")).toHaveCount(0);
  await fits(page);
  await page.screenshot({
    path: info.outputPath("progress.png"),
    fullPage: true,
  });
  await page.reload();
  await expect(page.getByText("1 buổi", { exact: true })).toBeVisible();
  expect(state.writes).toBe(1);
  await page
    .locator(`a[href="/sessions?childId=${ids.child}"]:visible`)
    .first()
    .click();
  await expect(
    page.getByRole("heading", { name: session.book.title }),
  ).toBeVisible();
  await fits(page);
  await page.screenshot({
    path: info.outputPath("history.png"),
    fullPage: true,
  });
  await page.getByRole("link", { name: "Xem chi tiết", exact: true }).click();
  const passage = page.locator("[data-reading-report=true]");
  await expect(passage.getByText("mèo", { exact: true })).toHaveAttribute(
    "data-reading-state",
    "self-corrected",
  );
  await expect(passage.getByText("mèo", { exact: true })).toBeInViewport();
  await expect(page.getByText("Chưa đánh giá", { exact: true })).toBeHidden();
  await expect(passage.getByText("cửa", { exact: true })).toHaveAttribute(
    "data-reading-state",
    "incorrect",
  );
  expect(
    await passage
      .getByText("mèo", { exact: true })
      .evaluate((el) => parseFloat(getComputedStyle(el).fontSize)),
  ).toBeGreaterThanOrEqual(24);
  await expect(page.getByText("Báo cáo chỉ tải được một phần")).toHaveCount(0);
  await expect(page.getByText(transcript, { exact: true })).toBeHidden();
  await fits(page);
  await page.screenshot({
    path: info.outputPath("passage.png"),
    fullPage: true,
  });
  await page.getByText("Lời bé đọc", { exact: true }).click();
  await expect(page.getByText(transcript, { exact: true })).toBeVisible();
  await page.goto(`/sessions/${ids.session}/report`);
  await expect(passage.getByText("cửa", { exact: true })).toBeVisible();
  await expect(passage.getByText("mèo", { exact: true })).toBeInViewport();
  await expect(page.getByText(transcript, { exact: true })).toBeHidden();
  await fits(page);
  await page.screenshot({
    path: info.outputPath("full-report.png"),
    fullPage: true,
  });
  expect(errors).toEqual([]);
  expect(fixture.unexpected).toEqual([]);
});
