import { expect, test, type Page } from "@playwright/test";
import {
  book,
  ids,
  installApiFixture,
  PLAYWRIGHT_ORIGIN,
} from "./real-data-fixture";

const history = `/reading/history/${ids.session}`;
const reports = `/reading/sessions/${ids.session}/reports`;
const pagePath = `${history}/pages/${ids.page}`;
// Older catalog revisions use canonical database IDs without RFC version bits.
const archivedRevision = "60000000-0000-0000-0000-000000000007";
const words = ["Bé", "nhìn", "mèo", "con"].map((text, index) => ({
  word_id: `90000000-0000-4000-8000-00000000000${index + 1}`,
  word_index: index,
  text,
  bbox: [0.1 + index * 0.18, 0.12, 0.16, 0.05],
  line_index: 0,
}));
const report = {
  report_id: "a0000000-0000-4000-8000-000000000001",
  session_id: ids.session,
  page_id: ids.page,
  page_revision_id: archivedRevision,
  created_at: "2026-10-08T00:01:00Z",
  transcript: "Bé nhìn méo",
  distance: 2,
  alignment: [],
  self_corrected_word_ids: [words[1].word_id],
  summary: {
    assessment_version: 1,
    initial_assessment: words.map(({ word_id, word_index, text }, index) => ({
      word_id,
      word_index,
      text,
      status: ["CORRECT", "MISPRONUNCIATION", "MISPRONUNCIATION", "OMISSION"][
        index
      ],
      repeated: index === 0,
      hesitated: index === 2,
    })),
    missing_words: ["con"],
    extra_words: [],
    substitutions: [],
    repeated_count: 0,
    repeated_words: [],
    hesitations: [],
    hesitation_seconds: null,
  },
};

async function readColors(page: Page) {
  const tokens = page.locator(
    '[data-reading-report="true"] [data-reading-state]',
  );
  await expect(tokens).toHaveCount(words.length);
  await expect(tokens.first()).toBeVisible();
  // Only compare the spoken text. Self-correction and uncertainty icons are decorative.
  expect(
    await tokens.evaluateAll((elements) =>
      elements.map((el) => {
        const copy = el.cloneNode(true) as HTMLElement;
        copy
          .querySelectorAll('[aria-hidden="true"]')
          .forEach((icon) => icon.remove());
        return {
          id: el.getAttribute("data-word-id"),
          text: copy.textContent?.trim(),
        };
      }),
    ),
  ).toEqual(words.map((word) => ({ id: word.word_id, text: word.text })));
  await expect(tokens.first()).toHaveAttribute(
    "data-report-fluency",
    "repeated",
  );
  await expect(tokens.nth(2)).toHaveAttribute(
    "data-report-fluency",
    "hesitation",
  );
  const result = await tokens.evaluateAll((elements) =>
    elements.map((el) => ({
      state: el.getAttribute("data-reading-state"),
      color: getComputedStyle(el).backgroundColor,
      border: getComputedStyle(el).borderBottomStyle,
      decoration: getComputedStyle(el).textDecorationStyle,
    })),
  );
  expect(result.map((item) => item.state)).toEqual([
    "correct",
    "self-corrected",
    "incorrect",
    "omission",
  ]);
  expect(result[0].color).not.toBe(result[2].color);
  expect(result[1].color).not.toBe(result[2].color);
  expect(result[2].color).toBe(result[3].color);
  expect(result[0].border).toBe("double");
  expect(result[2].decoration).toBe("wavy");
  expect(
    await page.evaluate(() => document.documentElement.scrollWidth),
  ).toBeLessThanOrEqual(page.viewportSize()!.width);
  return result;
}

test("finished session keeps the same word colors in history and the full report after catalog removal", async ({
  page,
}, info) => {
  const api = await installApiFixture(page);
  const headers = {
    "access-control-allow-origin": PLAYWRIGHT_ORIGIN,
    "access-control-allow-headers": "authorization,content-type,accept",
    "access-control-allow-methods": "GET,OPTIONS",
  };
  const finished = {
    id: ids.session,
    child_id: ids.child,
    book_id: ids.book,
    state: "FINISHED",
    started_at: "2026-10-08T00:00:00Z",
    ended_at: report.created_at,
    duration_ms: 60000,
    book: { ...book },
  };
  const requests: string[] = [];
  let pageAvailable = true;
  let metadataAvailable = true;
  await page.route("http://127.0.0.1:8000/reading/**", async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (request.method() === "OPTIONS")
      return route.fulfill({ status: 204, headers });
    requests.push(url.pathname);
    const session = metadataAvailable ? finished : { ...finished, book: null };
    switch (url.pathname) {
      case "/reading/history":
        return route.fulfill({
          headers,
          json: { sessions: [session], next_cursor: null },
        });
      case `${history}/book`:
        return metadataAvailable
          ? route.fulfill({ headers, json: finished.book })
          : route.fulfill({ headers, status: 404, json: {} });
      case history:
        return route.fulfill({
          headers,
          json: {
            ...session,
            selected_page_revision_ids: [archivedRevision],
            reference_page_revision_ids: [archivedRevision],
            events: [],
            fluency_assessment: null,
            comprehension: [],
            report_id: report.report_id,
            availability: {
              events: "absent",
              fluency: "absent",
              comprehension: "absent",
            },
          },
        });
      case reports:
        return route.fulfill({
          headers,
          json: { session_id: ids.session, total: 1, reports: [report] },
        });
      case pagePath:
        expect(url.searchParams.get("revision_id")).toBe(archivedRevision);
        if (!pageAvailable)
          return route.fulfill({ headers, status: 404, json: {} });
        return route.fulfill({
          headers,
          json: {
            page_id: ids.page,
            page_revision_id: archivedRevision,
            page_number: 7,
            words,
            width: 600,
            height: 800,
            confidence: null,
            image_url: null,
          },
        });
      default:
        return route.fallback();
    }
  });

  await page.goto(`/sessions/${ids.session}`);
  const originalColors = await readColors(page);
  finished.book.lifecycle_status = "RETIRED";
  await page.goto(`/sessions?childId=${ids.child}`);
  await expect(page.getByText(book.title).first()).toBeVisible();
  await page.getByRole("link", { name: "Xem chi tiết", exact: true }).click();
  const historyColors = await readColors(page);
  expect(historyColors).toEqual(originalColors);
  await expect(page.locator("[data-word-id]").first()).toHaveAttribute(
    "data-page-revision-id",
    archivedRevision,
  );
  await page
    .locator('[data-reading-report="true"]')
    .screenshot({ path: info.outputPath("history-passage.png") });
  await page.goto(`/sessions/${ids.session}/report`);
  expect(await readColors(page)).toEqual(historyColors);
  pageAvailable = false;
  await page.reload();
  expect(await readColors(page)).toEqual(historyColors);
  await page
    .locator('[data-reading-report="true"]')
    .screenshot({ path: info.outputPath("saved-passage.png") });
  metadataAvailable = false;
  await page.goto(`/sessions?childId=${ids.child}`);
  await expect(
    page.getByRole("heading", { name: "Buổi đọc đã lưu" }),
  ).toBeVisible();
  await page.getByRole("link", { name: "Xem chi tiết", exact: true }).click();
  await expect(
    page.getByText("Buổi đọc đã lưu", { exact: true }),
  ).toBeVisible();
  expect(await readColors(page)).toEqual(historyColors);
  expect(requests).toContain(`${history}/book`);
  expect(
    requests.filter((path) => path === pagePath).length,
  ).toBeGreaterThanOrEqual(4);
  expect(requests.filter((path) => path.startsWith("/reading/pages/"))).toEqual(
    [],
  );
  expect(api.unexpected).toEqual([]);
});
