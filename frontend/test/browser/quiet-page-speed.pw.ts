import { expect, test, type Page, type Locator } from "@playwright/test";
import {
  book,
  ids,
  installApiFixture,
  PLAYWRIGHT_ORIGIN,
} from "./real-data-fixture";

async function openTwoPages(page: Page, firstText = "Bé mở sách. Chim hót.") {
  const api = await installApiFixture(page);
  const delayMs = 450;
  const headers = { "access-control-allow-origin": PLAYWRIGHT_ORIGIN };
  const previews = [ids.page, "55555555-5555-4555-8555-555555555556"].map(
    (id, i) => ({
      page_id: id,
      current_verified_revision_id: i
        ? "66666666-6666-4666-8666-666666666667"
        : ids.revision,
      page_number: i + 1,
      lifecycle_status: "ACTIVE",
      preview_url: "http://127.0.0.1:8000/test-page.svg",
    }),
  );
  await page.addInitScript(({ parent, child }) => {
    sessionStorage.setItem(`viread:selected-child:${parent}`, child);
  }, ids);
  await page.route(`**/books/catalog/${ids.book}`, (route) =>
    route.request().method() === "GET"
      ? route.fulfill({
          headers,
          json: { ...book, visibility_scope: "CATALOG" },
        })
      : route.fallback(),
  );
  await page.route(`**/books/catalog/${ids.book}/preview`, (route) =>
    route.request().method() === "GET"
      ? route.fulfill({ headers, json: previews })
      : route.fallback(),
  );
  const requests = [0, 0];
  await page.route(
    `**/reading/books/${ids.book}/offline-pack?*`,
    async (route) => {
      const request = route.request();
      if (request.method() === "OPTIONS")
        return route.fulfill({
          status: 204,
          headers: {
            ...headers,
            "access-control-allow-methods": "GET,OPTIONS",
            "access-control-allow-headers":
              request.headers()["access-control-request-headers"] ??
              "authorization",
          },
        });
      const params = new URL(request.url()).searchParams;
      const i = previews.findIndex((p) => p.page_id === params.get("page_id"));
      expect(i).toBeGreaterThanOrEqual(0);
      expect(params.get("text_only")).toBe("true");
      expect(params.get("page_revision_id")).toBe(
        previews[i].current_verified_revision_id,
      );
      requests[i]++;
      if (i) await new Promise((resolve) => setTimeout(resolve, delayMs));
      const text = i ? "Nắng lên." : firstText;
      return route.fulfill({
        headers,
        json: {
          pack_version: 2,
          generated_at: "2026-12-01T00:00:00Z",
          book: {
            book_id: ids.book,
            title: book.title,
            visibility_scope: "CATALOG",
            min_grade: 1,
            max_grade: 3,
            page_count: 2,
          },
          pages: [
            {
              page_id: previews[i].page_id,
              page_revision_id: previews[i].current_verified_revision_id,
              page_number: i + 1,
              text,
              width: 800,
              height: 1100,
              confidence: null,
              words: text.split(" ").map((word, index) => ({
                word_id: `16000000-0000-4000-8000-${String(index + 1).padStart(12, "0")}`,
                word_index: index,
                line_index: 0,
                text: word,
                bbox: [index * 0.12, 0.1, 0.1, 0.06],
              })),
            },
          ],
        },
      });
    },
  );
  await page.goto(
    `/reading-preparation?bookId=${ids.book}&pageId=${ids.page}&endPageId=${previews[1].page_id}`,
    { waitUntil: "domcontentloaded" },
  );
  return { requests, api, delayMs };
}

// Compare the same two-page passage under identical delays and reading times.
// Save-Data disables speculation without a test-only switch in the reader.
for (const short of [false, true]) {
  test(
    short
      ? "a word tap on one short phrase prepares exactly one next page"
      : "prepares only the next verified catalog page, then turns it with one tap",
    async ({ page }, testInfo) => {
      const { requests, api, delayMs } = await openTwoPages(
        page,
        short ? "Bé mở sách." : undefined,
      );
      const readingMs = 750;
      const results: { ahead: boolean; ms: number }[] = [];
      // Reverse the order inside every other pair to limit warm-up bias.
      for (const ahead of [
        false,
        true,
        true,
        false,
        false,
        true,
        true,
        false,
      ]) {
        await page.evaluate((enabled) => {
          Object.defineProperty(navigator, "connection", {
            configurable: true,
            value: { effectiveType: "4g", saveData: !enabled },
          });
        }, ahead);
        const previous = requests[1];
        await page
          .getByRole("button", { name: "Đọc thử không cần micro" })
          .click();
        if (short) {
          await expect(
            page.getByRole("button", { name: "Bé", exact: true }),
          ).toBeVisible();
          expect(requests[1]).toBe(previous);
          await page.getByRole("button", { name: "Bé", exact: true }).click();
          await expect(
            page.getByRole("button", { name: "Đóng hướng dẫn đánh vần" }),
          ).toBeVisible();
        } else {
          const last = page.getByRole("button", { name: "Cụm tiếp theo" });
          await expect(last).toBeVisible();
          expect(requests[1]).toBe(previous);
          await last.click();
        }
        const turn = page.getByRole("button", { name: "Trang tiếp theo" });
        await expect(turn).toBeVisible();
        await page.evaluate(
          (ms) => new Promise((resolve) => window.setTimeout(resolve, ms)),
          readingMs,
        );
        expect(requests[1]).toBe(previous + Number(ahead));
        const ms = await turn.evaluate(
          (button) =>
            new Promise<number>((resolve, reject) => {
              const target = document.querySelector(
                "[data-quiet-reader] article",
              )!;
              const started = performance.now();
              const observer = new MutationObserver(() => {
                if (!target.textContent?.includes("Nắng")) return;
                observer.disconnect();
                window.clearTimeout(timeout);
                resolve(Math.round(performance.now() - started));
              });
              const timeout = window.setTimeout(() => {
                observer.disconnect();
                reject(new Error("The next page did not render"));
              }, 6000);
              observer.observe(target, {
                childList: true,
                characterData: true,
                subtree: true,
              });
              (button as HTMLButtonElement).click();
            }),
        );
        results.push({ ahead, ms });
        await expect(
          page.getByRole("button", { name: "Nắng", exact: true }),
        ).toBeVisible();
        expect(requests[1]).toBe(previous + 1);
        await page
          .getByRole("button", { name: "Quay lại", exact: true })
          .click();
      }
      expect(requests).toEqual([8, 8]);
      expect(api.unexpected).toEqual([]);
      console.log(
        short ? "ViRead short page word help" : "ViRead quiet turns",
        JSON.stringify({
          project: testInfo.project.name,
          delayMs,
          readingMs,
          requests,
          results,
        }),
      );
    },
  );
}

async function drag(
  page: Page,
  target: Locator,
  vertical = false,
  back = false,
) {
  const rect = (await target.boundingBox())!;
  const x = Math.round(rect.x + rect.width * (back ? 0.22 : 0.78));
  const y = Math.round(rect.y + Math.min(rect.height * 0.65, 120));
  const cdp = await page.context().newCDPSession(page);
  try {
    await cdp.send("Input.dispatchTouchEvent", {
      type: "touchStart",
      touchPoints: [{ x, y }],
    });
    for (let i = 1; i <= 6; i++)
      await cdp.send("Input.dispatchTouchEvent", {
        type: "touchMove",
        touchPoints: [
          {
            x: x + (back ? 1 : -1) * (vertical ? 1 : 16) * i,
            y: y - (vertical ? 12 : 1) * i,
          },
        ],
      });
    await cdp.send("Input.dispatchTouchEvent", {
      type: "touchEnd",
      touchPoints: [],
    });
  } finally {
    await cdp.detach();
  }
}

test("quiet text supports deliberate horizontal movement, not scroll, playback or accidental restarts", async ({
  page,
}, info) => {
  await page.addInitScript(() => {
    const local = { lang: "vi-VN", localService: true };
    Object.defineProperty(window, "SpeechSynthesisUtterance", {
      value: class {
        constructor(public text: string) {}
      },
    });
    Object.defineProperty(window, "speechSynthesis", {
      value: { getVoices: () => [local], speak: () => {}, cancel: () => {} },
    });
  });
  const { requests, api } = await openTwoPages(page);
  await page.getByRole("button", { name: "Đọc thử không cần micro" }).click();
  const reader = page.getByTestId("quiet-reading");
  const area = reader
    .locator("[data-quiet-gesture] .viread-learning-content")
    .first();
  const initial = reader.getByRole("button", { name: "Bé", exact: true });
  const following = reader.getByRole("button", { name: "Chim", exact: true });
  const nextPage = reader.getByRole("button", { name: "Nắng", exact: true });
  await expect(initial).toBeVisible();
  const touch = info.project.name === "mobile";
  async function move(back = false) {
    if (touch) await drag(page, area, false, back);
    else await page.keyboard.press(back ? "ArrowLeft" : "ArrowRight");
  }
  if (touch) {
    await drag(page, area, true);
    await expect(initial).toBeVisible();
  } else {
    await page.keyboard.press("Shift+ArrowRight");
    await expect(initial).toBeVisible();
  }
  await reader
    .getByRole("button", { name: "Nghe cả cụm", exact: true })
    .click();
  await expect(
    reader.getByRole("button", { name: "Dừng đọc mẫu" }),
  ).toBeVisible();
  await initial.focus();
  await move();
  await expect(initial).toBeVisible();
  expect(requests[1]).toBe(0);
  await initial.click();
  await expect(
    reader.getByRole("button", { name: "Đóng hướng dẫn đánh vần" }),
  ).toBeVisible();
  await move();
  await expect(initial).toBeVisible();
  await reader.getByRole("button", { name: "Đóng hướng dẫn đánh vần" }).click();
  await expect(initial).toBeFocused();
  await move();
  await expect(following).toBeVisible();
  await expect(
    reader.getByRole("button", { name: "Đóng hướng dẫn đánh vần" }),
  ).toHaveCount(0);
  await move();
  await expect(nextPage).toBeVisible();
  await move();
  await expect(nextPage).toBeVisible();
  await move(true);
  await expect(following).toBeVisible();
  await move(true);
  await expect(initial).toBeVisible();
  expect(requests).toEqual([1, 1]);
  expect(api.unexpected).toEqual([]);
});
