import { expect, test, type Locator, type Page } from "@playwright/test";
import { book, child, ids, PLAYWRIGHT_ORIGIN } from "./real-data-fixture";
import { installReadingExperience } from "./reading-experience-fixture";

// Measure only the click-to-usable interval. The optional delays model a slow
// API and the time spent choosing a book, outside the measured interval.
const delayMs = Number(process.env.READING_API_DELAY_MS ?? 0);
const thinkMs = Number(process.env.READING_THINK_MS ?? 0);
// Benchmark the same scenario against a build predating the POST handoff.
const expectedSummaryGets =
  process.env.READING_EXPECT_SUMMARY_GET === "1" ? 1 : 0;
const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const catalog = "/books/catalog";
const metadata = `${catalog}/${ids.book}`;
const preview = `${metadata}/preview`;
const session = `/reading/sessions/${ids.session}`;

async function measure(
  page: Page,
  action: Locator,
  target: Locator,
  selector: string,
  text = "",
) {
  await action.evaluate((element) => {
    element.addEventListener("click", () => performance.mark("reader-click"), {
      capture: true,
      once: true,
    });
  });
  await action.click();
  // Timestamp in the page on the first usable frame, rather than when the
  // test runner's locator polling eventually notices the new route.
  const elapsed = await page.waitForFunction(
    ({ selector, text }) => {
      const visible = Array.from(document.querySelectorAll(selector)).some(
        (element) =>
          !element.matches(":disabled") &&
          element.getClientRects().length > 0 &&
          (!text || element.textContent?.trim() === text),
      );
      if (visible) {
        return Math.max(
          1,
          Math.round(
            performance.measure("reader-ready", "reader-click").duration,
          ),
        );
      }
    },
    { selector, text },
    { polling: "raf", timeout: 15000 },
  );
  await expect(target).toBeVisible();
  await expect(target).toBeEnabled();
  return elapsed.jsonValue();
}

test("dashboard to reader keeps the selected child, page and one session", async ({
  page,
}, testInfo) => {
  const { api } = await installReadingExperience(page, { openReader: false });
  api.previewStatus = 200;
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  const requests: string[] = [];
  const creates: unknown[] = [];
  await page.route("http://127.0.0.1:8000/**", async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    if (request.method() === "OPTIONS") return route.fallback();
    if (path === "/reading/sessions" && request.method() === "POST") {
      creates.push(request.postDataJSON());
      if (delayMs) await delay(delayMs);
      return route.fulfill({
        headers: { "access-control-allow-origin": PLAYWRIGHT_ORIGIN },
        json: {
          Id: ids.session,
          ChildId: ids.child,
          BookId: ids.book,
          State: "IN_PROGRESS",
          SelectedPageId: ids.page,
          SelectedPageRevisionId: ids.revision,
          StartPageId: ids.page,
          CurrentPageId: ids.page,
          EndPageId: ids.page,
          StartedAt: "2026-11-11T00:00:00Z",
          EndedAt: null,
        },
      });
    }
    if (
      request.method() === "GET" &&
      (path.startsWith(catalog) ||
        path.startsWith(session) ||
        path === `/profiles/children/${ids.child}`)
    ) {
      requests.push(path);
      if (delayMs) await delay(delayMs);
    }
    return route.fallback();
  });

  const button = (name: string) =>
    page.getByRole("button", { name, exact: true });
  await page.goto("/dashboard");
  const profile = button(`${child.alias}, lớp ${child.grade}`);
  await profile.click();
  await expect(profile).toHaveAttribute("aria-pressed", "true");
  if (thinkMs) await delay(thinkMs);
  const link = page.getByRole("link", { name: `Đọc sách ${book.title}` });
  const libraryMs = await measure(
    page,
    button("Chọn sách"),
    link,
    `a[href="/books/${ids.book}"]`,
  );
  if (thinkMs) {
    await link.focus();
    await delay(thinkMs);
  }
  const prepare = button("Chuẩn bị đọc");
  const detailMs = await measure(page, link, prepare, "#start-reading-button");
  await expect(button("Chọn trang 1")).toHaveAttribute("aria-pressed", "true");
  const verify = button("Kiểm tra và cấp quyền microphone");
  const preparationMs = await measure(
    page,
    prepare,
    verify,
    "main button",
    "Kiểm tra và cấp quyền microphone",
  );
  const start = button("Bắt đầu đọc");
  await expect(start).toBeDisabled();
  await verify.click();
  await expect(start).toBeEnabled();
  if (thinkMs) await delay(thinkMs);
  expect(creates).toHaveLength(0);
  const readerMs = await measure(
    page,
    start,
    page.getByRole("article").getByRole("button", {
      name: "Bắt đầu đọc",
      exact: true,
    }),
    "article button",
    "Bắt đầu đọc",
  );
  await expect(page).toHaveURL(new RegExp(`/reading/${ids.session}\\?`));
  expect(creates).toEqual([
    expect.objectContaining({
      child_id: ids.child,
      book_id: ids.book,
      selected_page_id: ids.page,
      selected_page_revision_id: ids.revision,
      end_page_id: ids.page,
    }),
  ]);
  const counts = [
    catalog,
    metadata,
    preview,
    session,
    session + "/page",
    session + "/progress",
    session + "/practice-state",
  ].map((path) => requests.filter((request) => request === path).length);
  const sample = {
    viewport: testInfo.project.name,
    delayMs,
    thinkMs,
    libraryMs,
    detailMs,
    preparationMs,
    readerMs,
    counts,
  };
  console.log("READING_TIMING " + JSON.stringify(sample));
  await testInfo.attach("reading-startup.json", {
    body: JSON.stringify(sample),
    contentType: "application/json",
  });
  expect(counts).toEqual([1, 1, 1, expectedSummaryGets, 1, 1, 1]);
  expect(errors).toEqual([]);
});
