import { expect, test, type Page } from "@playwright/test";
import {
  installReadingExperience,
  readingWords,
} from "./reading-experience-fixture";
import { ids, PLAYWRIGHT_ORIGIN } from "./real-data-fixture";

// Native MediaRecorder receives the fixture's oscillator, never a microphone.
// These tests check the application's submitted evidence. Report aggregation
// is tested against the real backend functions in test_reading_assessment.py.
async function capture(page: Page) {
  await page
    .getByRole("button", { name: "Bé đọc với nhận diện giọng nói" })
    .click();
  await expect(
    page.getByRole("button", { name: "Dừng nhận diện giọng nói" }),
  ).toBeVisible();
  await page.waitForTimeout(3300);
  await page.getByRole("button", { name: "Dừng nhận diện giọng nói" }).click();
  await expect(
    page.getByRole("button", { name: "Bé đọc với nhận diện giọng nói" }),
  ).toBeEnabled();
}

async function save(page: Page) {
  await page.getByRole("button", { name: "Kết thúc buổi đọc" }).click();
  await page.getByRole("button", { name: "Lưu và dừng", exact: true }).click();
}

async function installSecondPage(page: Page) {
  const secondPage = "55555555-5555-4555-8555-555555555556";
  const secondRevision = "66666666-6666-4666-8666-666666666667";
  let index = 0;
  const headers = {
    "access-control-allow-origin": PLAYWRIGHT_ORIGIN,
    "access-control-allow-headers": "authorization,content-type,accept",
    "access-control-allow-methods": "GET,POST,OPTIONS",
  };
  const pages = [ids.page, secondPage].map((id, position) => ({
    page_id: id,
    page_revision_id: position ? secondRevision : ids.revision,
    page_number: position + 1,
    page_order: position,
    status: position ? "PENDING" : "IN_PROGRESS",
    started_at: null,
    completed_at: null,
  }));
  await page.route("http://127.0.0.1:8000/reading/**", async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const path = url.pathname;
    const base = `/reading/sessions/${ids.session}`;
    const isNextPagePrefetch =
      request.method() === "GET" &&
      path === `/reading/pages/${secondPage}` &&
      url.searchParams.get("session_id") === ids.session &&
      url.searchParams.get("revision_id") === secondRevision;
    const servesPage = path === base + "/page" || isNextPagePrefetch;
    if (!servesPage && ![`${base}/progress`, `${base}/navigate`].includes(path))
      return route.fallback();
    if (request.method() === "OPTIONS")
      return route.fulfill({ status: 204, headers });
    if (path.endsWith("/navigate")) {
      const body = request.postDataJSON() as { target_page_id: string };
      expect([ids.page, secondPage]).toContain(body.target_page_id);
      index = body.target_page_id === ids.page ? 0 : 1;
    }
    const current = pages[index];
    const requestedPage = isNextPagePrefetch ? pages[1] : current;
    const body = servesPage
      ? {
          ...requestedPage,
          confidence: null,
          width: 600,
          height: 800,
          image_url: null,
          text: "Bé mèo đọc",
          words: readingWords.map((word, position) => ({
            ...word,
            word_id:
              requestedPage.page_id === secondPage
                ? `90000000-0000-4000-8000-${String(position + 11).padStart(12, "0")}`
                : word.word_id,
          })),
        }
      : {
          session_id: ids.session,
          persisted: true,
          start_page_id: ids.page,
          end_page_id: secondPage,
          current_page_id: current.page_id,
          start_page_number: 1,
          end_page_number: 2,
          current_page_number: index + 1,
          current_index: index,
          total_pages: 2,
          completed_pages: 0,
          pages,
        };
    await route.fulfill({
      status: 200,
      headers,
      contentType: "application/json",
      body: JSON.stringify(body),
    });
  });
  await page.reload();
  await expect(
    page.getByRole("button", { name: "Trang tiếp theo" }),
  ).toBeEnabled();
}

for (const restored of [false, true]) {
  test(`A session losing connectivity after ${restored ? "saving" : "reading"} queues the finish until reconnect`, async ({
    page,
  }) => {
    const fixture = await installReadingExperience(page, {
      restored,
      sttTexts: ["Bé chó đọc"],
    });
    if (!restored) await capture(page);
    const delivered: Record<string, unknown>[] = [];
    await page.route(
      `http://127.0.0.1:8000/offline/children/${ids.child}/sync-outbox`,
      async (route) => {
        const request = route.request();
        const headers = {
          "access-control-allow-origin": PLAYWRIGHT_ORIGIN,
          "access-control-allow-headers":
            "authorization,content-type,accept,idempotency-key",
          "access-control-allow-methods": "POST,OPTIONS",
        };
        if (request.method() === "OPTIONS")
          return route.fulfill({ status: 204, headers });
        const { events } = request.postDataJSON() as {
          events: Record<string, unknown>[];
        };
        delivered.push(...events);
        await route.fulfill({
          headers,
          json: {
            child_id: ids.child,
            total_received: events.length,
            applied_count: events.length,
            deduplicated_count: 0,
            reconciled_stale_count: 0,
            session_ids: [ids.session],
            results: events.map((event) => ({
              client_event_id: event.client_event_id,
              client_session_id: event.client_session_id,
              server_session_id: ids.session,
              applied: true,
              deduplicated: false,
              stale_revision_reconciled: false,
            })),
          },
        });
      },
    );
    await page.context().setOffline(true);
    if (!restored) await save(page);
    const retry = page.getByRole("dialog", {
      name: "Mình đọc lại những từ này nhé?",
    });
    await retry.getByRole("button", { name: "Bỏ qua", exact: true }).click();
    await expect(
      page.getByText(/Đã lưu phiên đọc trên thiết bị/),
    ).toBeVisible();
    expect(fixture.comparisons).toHaveLength(0);
    expect(delivered).toHaveLength(0);
    await page.context().setOffline(false);
    await expect
      .poll(() => delivered.map((event) => event.event_kind))
      .toEqual(restored ? ["SESSION_FINISH"] : ["PAGE_READ", "SESSION_FINISH"]);
    expect(
      delivered.every((event) => event.client_session_id === ids.session),
    ).toBe(true);
    await expect(
      page.getByRole("link", { name: "Lịch sử đọc", exact: true }),
    ).toHaveAttribute("href", `/sessions?childId=${ids.child}`);
    if (!restored) {
      expect(delivered[0]).toMatchObject({
        page_id: ids.page,
        page_revision_id: ids.revision,
        transcript: "Bé chó đọc",
        initial_assessment: readingWords.map((word) => ({
          word_id: word.word_id,
        })),
      });
    }
    await expect(page.getByText(/Chưa lưu được bài đọc/)).toHaveCount(0);
  });
}

test("Revisiting a completed page preserves its first error and transcript", async ({
  page,
}) => {
  const fixture = await installReadingExperience(page, {
    sttTexts: ["Bé chó đọc", "Bé mèo đọc"],
  });
  await installSecondPage(page);
  await capture(page);
  await page.getByRole("button", { name: "Trang tiếp theo" }).click();
  await expect(page.getByLabel("Trang sách 2", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Trang trước" }).click();
  await expect(page.getByLabel("Trang sách 1", { exact: true })).toBeVisible();
  await capture(page);
  await save(page);
  await expect(
    page.getByRole("dialog", { name: "Mình đọc lại những từ này nhé?" }),
  ).toBeVisible();
  expect(fixture.sttCalls()).toBe(2);
  expect(fixture.comparisons).toHaveLength(1);
  expect(fixture.comparisons[0]).toMatchObject({
    page_id: ids.page,
    page_revision_id: ids.revision,
    transcript: "Bé chó đọc",
    finalize: true,
    initial_assessment: readingWords.map((word, index) => ({
      word_id: word.word_id,
      status: index === 1 ? "MISPRONUNCIATION" : "CORRECT",
    })),
  });
  expect(fixture.events).toEqual([]);
  expect(fixture.unexpected).toEqual([]);
});

test("An unclear later segment retains known words and persists uncertainty", async ({
  page,
}) => {
  const fixture = await installReadingExperience(page, {
    sttTexts: ["Bé", ""],
  });
  await capture(page);
  await capture(page);
  await save(page);
  await expect.poll(() => fixture.comparisons.length).toBe(1);
  expect(fixture.comparisons[0]).toMatchObject({
    transcript: "Bé",
    finalize: true,
    initial_assessment: readingWords.map((word, index) => ({
      word_id: word.word_id,
      status: index === 0 ? "CORRECT" : "UNCERTAIN",
    })),
  });
  expect(fixture.events).toEqual([]);
  expect(fixture.unexpected).toEqual([]);
});

test("A repeated correct word remains correct in the saved first pass", async ({
  page,
}) => {
  const fixture = await installReadingExperience(page, {
    pauseBeforeToken: 3,
    sttTexts: ["Bé mèo mèo đọc"],
  });
  await capture(page);
  const pausedWord = page.getByRole("button", { name: "đọc", exact: true });
  await expect(pausedWord).toHaveAttribute("data-reading-state", "correct");
  await expect(pausedWord).toHaveAttribute("data-reading-tier", "confirmed");
  const mode = await page.getByRole("article").getAttribute("data-render-mode");
  await expect(pausedWord).toHaveClass(
    mode === "image-overlay" ? /bg-green-300\/25/ : /bg-success-surface/,
  );
  await save(page);
  await expect.poll(() => fixture.comparisons.length).toBe(1);
  expect(fixture.comparisons[0]).toMatchObject({
    transcript: "Bé mèo mèo đọc",
    finalize: true,
    initial_assessment: readingWords.map((word) => ({
      word_id: word.word_id,
      status: "CORRECT",
      ...(word.text === "mèo" && { repeated: true }),
      ...(word.text === "đọc" && { hesitated: true }),
    })),
  });
  await page.getByRole("button", { name: "Bỏ qua và xem kết quả" }).click();
  const endPanel = page.locator("[data-reading-report=true]").first();
  await expect(
    endPanel.locator('[data-report-fluency~="hesitation"]'),
  ).toHaveText("đọc");
  await endPanel.screenshot({
    path: test.info().outputPath("end-of-session.png"),
  });
  await page.getByRole("link", { name: "Xem báo cáo", exact: true }).click();
  const primary = page.getByTestId("standalone-primary-report");
  const repeated = primary.locator('[data-report-fluency="repeated"]');
  await expect(repeated).toHaveText("mèo");
  await page.reload();
  await expect(repeated).toHaveText("mèo");
  await expect(
    primary.locator('[data-report-fluency~="hesitation"]'),
  ).toHaveText("đọc");
  const passage = primary.locator("[data-reading-report=true]");
  await passage.screenshot({ path: test.info().outputPath("history.png") });
  await page.pdf({
    path: test.info().outputPath("report.pdf"),
    format: "A4",
    printBackground: true,
  });

  await expect(repeated).toHaveAttribute("data-reading-state", "correct");
  await expect(repeated).toHaveCSS("background-color", "rgb(226, 244, 216)");
  await expect(primary.locator('[data-reading-state="correct"]')).toHaveCount(
    3,
  );
  expect(fixture.events).toEqual([]);
  expect(fixture.unexpected).toEqual([]);
});
