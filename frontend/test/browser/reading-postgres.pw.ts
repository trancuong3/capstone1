import { expect, test, type Page } from "@playwright/test";
import {
  completeReadingReview,
  installReadingExperience,
} from "./reading-experience-fixture";

test.describe.configure({ mode: "serial" });

async function openScenario(page: Page, scenario = "single") {
  test.skip(
    process.env.VIREAD_PHASE7_POSTGRES_E2E !== "1",
    "Requires the disposable Phase 7 backend/PostgreSQL harness",
  );
  expect(
    (
      await page.request.post("http://127.0.0.1:8000/phase7/reset", {
        data: { scenario },
      })
    ).ok(),
  ).toBe(true);
  await installReadingExperience(page, { persistedReading: true });
  await page.route("http://127.0.0.1:8000/reading/**", (route) =>
    route.continue(),
  );
  await page.route("http://127.0.0.1:8000/voice/speech-to-text", (route) =>
    route.continue(),
  );
  await page.reload();
}
async function capture(page: Page) {
  await page
    .getByRole("button", { name: "Bé đọc với nhận diện giọng nói" })
    .click();
  await expect(
    page.getByRole("button", { name: "Dừng nhận diện giọng nói" }),
  ).toBeVisible();
  await page.waitForTimeout(3300);
  await page.getByRole("button", { name: "Dừng nhận diện giọng nói" }).click();
}
async function save(page: Page) {
  await page.getByRole("button", { name: "Kết thúc buổi đọc" }).click();
  await page.getByRole("button", { name: "Lưu và dừng", exact: true }).click();
  await expect(
    page.getByRole("dialog", { name: "Mình đọc lại những từ này nhé?" }),
  ).toBeVisible();
}
async function evidence(page: Page) {
  return (
    await page.request.get("http://127.0.0.1:8000/phase7/evidence")
  ).json();
}

// Opt-in: the dedicated backend-e2e harness owns its own PostgreSQL schema and
// never connects to a configured application database or paid voice provider.
test("Phase 7: native capture, real reading API and PostgreSQL preserve the first pass across retry and reload", async ({
  page,
}) => {
  test.skip(
    process.env.VIREAD_PHASE7_POSTGRES_E2E !== "1",
    "Requires the disposable Phase 7 backend/PostgreSQL harness",
  );
  const reset = await page.request.post("http://127.0.0.1:8000/phase7/reset");
  expect(reset.ok()).toBe(true);
  await installReadingExperience(page, { persistedReading: true });
  await page.route("http://127.0.0.1:8000/reading/**", (route) =>
    route.continue(),
  );
  await page.route("http://127.0.0.1:8000/voice/speech-to-text", (route) =>
    route.continue(),
  );
  await page.reload();
  await page
    .getByRole("button", { name: "Bé đọc với nhận diện giọng nói" })
    .click();
  await expect(
    page.getByRole("button", { name: "Dừng nhận diện giọng nói" }),
  ).toBeVisible();
  await page.waitForTimeout(3300);
  await page.getByRole("button", { name: "Dừng nhận diện giọng nói" }).click();
  await page.getByRole("button", { name: "Kết thúc buổi đọc" }).click();
  await page.getByRole("button", { name: "Lưu và dừng", exact: true }).click();
  await expect(
    page.getByRole("dialog", { name: "Mình đọc lại những từ này nhé?" }),
  ).toBeVisible();
  const before = await (
    await page.request.get("http://127.0.0.1:8000/phase7/evidence")
  ).json();
  expect(before.reports).toHaveLength(1);
  expect(before.reports[0].transcript).toBe("Bé chó đọc");
  expect(before.reports[0].summary.initial_assessment[1].status).toBe(
    "MISPRONUNCIATION",
  );
  expect(before.events).toEqual([]);
  await page.getByRole("button", { name: "Đồng ý, đọc lại" }).click();
  // The score can render before the report resolves its page. Do not let
  // reload cancel that request and silently skip checking the revision.
  const [history] = await Promise.all([
    page.waitForResponse(
      (response) =>
        response.request().method() === "GET" &&
        /^\/reading\/history\/[^/]+\/pages\/[^/]+$/.test(
          new URL(response.url()).pathname,
        ),
      { timeout: 45_000 },
    ),
    completeReadingReview(page),
  ]);
  expect(history.ok()).toBe(true);
  const requestedPage = new URL(history.url());
  expect(await history.json()).toMatchObject({
    page_id: requestedPage.pathname.split("/").at(-1),
    page_revision_id: requestedPage.searchParams.get("revision_id"),
  });
  await expect(page.getByText("67%", { exact: true })).toBeVisible({
    timeout: 30_000,
  });
  const after = await (
    await page.request.get("http://127.0.0.1:8000/phase7/evidence")
  ).json();
  expect(after.reports).toEqual(before.reports);
  expect(after.events).toHaveLength(1);
  expect(after.events[0]).toMatchObject({
    word_id: "90000000-0000-4000-8000-000000000002",
    status: "CONFIRMED",
    metadata: {
      retry_attempt: 1,
      incorrect_retry_count: 0,
      resolution_status: "ASSISTED",
      assisted: true,
    },
  });
  expect(after.score).toBe(67);
  // This retry plays the target first. A correct repetition after that
  // prompt cannot count as an independent correction of the initial error.
  expect(after.assessment).toMatchObject({
    first_pass_correct: 2,
    first_pass_incorrect: 1,
    self_corrected_words: 0,
    unresolved_words: 1,
    retry_attempts: 1,
  });
  expect(after.stt_calls).toBe(2);
  await page.reload();
  await expect(page.getByText("67%", { exact: true })).toBeVisible();
  const reloaded = await (
    await page.request.get("http://127.0.0.1:8000/phase7/evidence")
  ).json();
  expect(reloaded).toEqual(after);
  expect(
    await page.evaluate(() => {
      const probe = (
        window as unknown as {
          __readingProbe: { microphoneRequests: number; activeTracks: number };
        }
      ).__readingProbe;
      return {
        microphoneRequests: probe.microphoneRequests,
        activeTracks: probe.activeTracks,
      };
    }),
  ).toEqual({ microphoneRequests: 0, activeTracks: 0 });
});

test("Phase 7: unrelated speech does not become three wrong words", async ({
  page,
}) => {
  await openScenario(page, "unrelated");
  await capture(page);
  await page.getByRole("button", { name: "Kết thúc buổi đọc" }).click();
  await page.getByRole("button", { name: "Lưu và dừng", exact: true }).click();
  await completeReadingReview(page);
  const saved = await evidence(page);
  expect(saved.stt_calls).toBe(1);
  expect(saved.reports).toEqual([]);
  expect(saved.events).toEqual([]);
  expect(saved.score).toBeNull();
  expect(saved.assessment).toBeNull();
});

test("Phase 7: three original errors keep separate ordered retry identities in PostgreSQL", async ({
  page,
}) => {
  // Three matched words anchor the reading. A segment with no context
  // is discarded by the off-topic speech guard before it reaches scoring.
  await openScenario(page, "anchored-multi");
  await capture(page);
  await save(page);
  const before = await evidence(page);
  expect(
    before.reports[0].summary.initial_assessment.map(
      (word: { status: string }) => word.status,
    ),
  ).toEqual([
    "CORRECT",
    "MISPRONUNCIATION",
    "CORRECT",
    "MISPRONUNCIATION",
    "CORRECT",
    "MISPRONUNCIATION",
  ]);
  await page.getByRole("button", { name: "Đồng ý, đọc lại" }).click();
  await completeReadingReview(page);
  await expect(page.getByText("50%", { exact: true })).toBeVisible({
    timeout: 60_000,
  });
  const after = await evidence(page);
  expect(after.reports).toEqual(before.reports);
  expect(
    after.events.map((event: { word_id: string }) => event.word_id),
  ).toEqual(
    [2, 4, 6].map(
      (index) => `90000000-0000-4000-8000-${String(index).padStart(12, "0")}`,
    ),
  );
  for (const event of after.events)
    expect(event).toMatchObject({
      status: "CONFIRMED",
      metadata: {
        retry_attempt: 1,
        incorrect_retry_count: 0,
        resolution_status: "ASSISTED",
        assisted: true,
      },
    });
  expect(after.assessment).toMatchObject({
    first_pass_correct: 3,
    first_pass_incorrect: 3,
    self_corrected_words: 0,
    unresolved_words: 3,
    retry_attempts: 3,
  });
  expect(after.stt_calls).toBe(4);
});

test("Phase 7: offline recovery replays a committed retry without duplicating the PostgreSQL event", async ({
  page,
}) => {
  await openScenario(page);
  await capture(page);
  await save(page);
  const received: string[] = [];
  let lost = false;
  await page.route("http://127.0.0.1:8000/reading/events", async (route) => {
    if (route.request().method() === "OPTIONS") return route.continue();
    received.push(route.request().postData()!);
    const response = await route.fetch();
    expect(response.status()).toBe(200);
    if (!lost) {
      lost = true;
      await page.context().setOffline(true);
      return route.abort("failed");
    }
    return route.fulfill({ response });
  });
  await page.getByRole("button", { name: "Đồng ý, đọc lại" }).click();
  await expect(
    page.getByRole("button", { name: "Thử lưu lại", exact: true }),
  ).toBeVisible({ timeout: 30_000 });
  expect((await evidence(page)).events).toHaveLength(1);
  // The online listener replays this pending event on its own. Clicking
  // again races with the button disappearing after a successful save.
  await page.context().setOffline(false);
  await expect.poll(() => received.length).toBe(2);
  await completeReadingReview(page);
  await expect(page.getByText("67%", { exact: true })).toBeVisible({
    timeout: 30_000,
  });
  expect(received).toHaveLength(2);
  expect(received[1]).toBe(received[0]);
  const after = await evidence(page);
  expect(after.events).toHaveLength(1);
  expect(after.events[0]).toMatchObject({
    status: "CONFIRMED",
    metadata: { assisted: true, resolution_status: "ASSISTED" },
  });
  expect(after.assessment).toMatchObject({
    first_pass_incorrect: 1,
    self_corrected_words: 0,
    unresolved_words: 1,
    retry_attempts: 1,
  });
  expect(after.stt_calls).toBe(2);
});

test("Phase 7: page transition during native capture binds its saved evidence to the original revision", async ({
  page,
}) => {
  await openScenario(page, "pages");
  await page
    .getByRole("button", { name: "Bé đọc với nhận diện giọng nói" })
    .click();
  await expect(
    page.getByRole("button", { name: "Dừng nhận diện giọng nói" }),
  ).toBeVisible();
  await page.waitForTimeout(3300);
  await page
    .getByRole("button", { name: "Trang tiếp theo", exact: true })
    .click();
  await expect(page.getByLabel("Trang sách 2", { exact: true })).toBeVisible();
  await save(page);
  const after = await evidence(page);
  expect(after.reports).toHaveLength(1);
  expect(after.reports[0]).toMatchObject({
    page_id: "55555555-5555-4555-8555-555555555555",
    page_revision_id: "66666666-6666-4666-8666-666666666666",
    transcript: "Bé chó đọc",
  });
  expect(after.reports[0].summary.initial_assessment[1]).toMatchObject({
    word_id: "90000000-0000-4000-8000-000000000002",
    status: "MISPRONUNCIATION",
  });
  expect(after.events).toEqual([]);
  expect(after.stt_calls).toBe(1);
});
