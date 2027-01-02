import { createHash } from "node:crypto";
import { expect, test, type Page } from "@playwright/test";

import { ids, installApiFixture, PLAYWRIGHT_ORIGIN } from "./real-data-fixture";

function gate() {
  let release!: () => void;
  const wait = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { wait, release };
}

for (const fromBook of [false, true]) {
  test(`quiet reading from ${fromBook ? "book detail" : "preparation"} requests only verified text and keeps word help local`, async ({
    page,
  }, testInfo) => {
    const api = await installApiFixture(page);
    api.previewStatus = 200;
    const loading = gate();
    const turning = gate();
    const nextPageId = "55555555-5555-4555-8555-555555555556";
    const nextRevision = "66666666-6666-4666-8666-666666666667";
    const cors = { "access-control-allow-origin": PLAYWRIGHT_ORIGIN };
    await page.route(`**/books/catalog/${ids.book}/preview`, async (route) => {
      if (route.request().method() !== "GET") return route.fallback();
      return route.fulfill({
        headers: cors,
        json: [ids.page, nextPageId].map((id, i) => ({
          page_id: id,
          page_number: i + 1,
          lifecycle_status: "ACTIVE",
          current_verified_revision_id: i ? nextRevision : ids.revision,
          preview_url: "http://127.0.0.1:8000/test-page.svg",
        })),
      });
    });
    let requested = 0;
    const sensitive: string[] = [];
    page.on("request", (request) => {
      const url = new URL(request.url());
      if (
        /media\.invalid|\/reading\/sessions|\/speech\/(tts|stt)|\/offline-sync|\/synthesize|\/transcribe|\.(onnx|mp3|wasm)$/.test(
          url.host + url.pathname,
        )
      )
        sensitive.push(url.pathname);
    });
    await page.addInitScript(({ parent, child }) => {
      sessionStorage.setItem(`viread:selected-child:${parent}`, child);
      Object.assign(window, { __quietMicRequests: 0 });
      Object.defineProperty(window, "SpeechSynthesisUtterance", {
        value: class {
          constructor(public text: string) {}
        },
      });
      const local = { lang: "vi-VN", localService: true };
      Object.defineProperty(window, "speechSynthesis", {
        value: {
          getVoices: () => [{ lang: "vi-VN", localService: false }, local],
          speak: (utterance: SpeechSynthesisUtterance) => {
            if (utterance.voice !== local || !utterance.text)
              throw new Error("Unexpected voice");
            document.documentElement.dataset.phonics = "playing";
            document.documentElement.dataset.sampleText = utterance.text;
            utterance.onboundary?.({
              name: "word",
              charIndex: 6,
            } as SpeechSynthesisEvent);
          },
          cancel: () => {
            document.documentElement.dataset.phonics = "stopped";
          },
        },
      });
      Object.defineProperty(navigator.mediaDevices, "getUserMedia", {
        configurable: true,
        value: async () => {
          (window as unknown as { __quietMicRequests: number })
            .__quietMicRequests++;
          throw new Error("Quiet reading cannot request hardware");
        },
      });
    }, ids);
    await page.route(
      `**/reading/books/${ids.book}/offline-pack?*`,
      async (route) => {
        const req = route.request();
        if (req.method() === "OPTIONS")
          return route.fulfill({
            status: 204,
            headers: {
              "access-control-allow-origin": PLAYWRIGHT_ORIGIN,
              "access-control-allow-methods": "GET,OPTIONS",
              "access-control-allow-headers":
                req.headers()["access-control-request-headers"] ??
                "authorization",
            },
          });
        requested++;
        const second =
          new URL(req.url()).searchParams.get("page_id") === nextPageId;
        expect(req.method()).toBe("GET");
        expect(req.headers()["authorization"]).toMatch(/^Bearer /);
        expect(Object.fromEntries(new URL(req.url()).searchParams)).toEqual({
          page_id: second ? nextPageId : ids.page,
          page_revision_id: second ? nextRevision : ids.revision,
          text_only: "true",
        });
        await (second ? turning : loading).wait;
        const text = second ? "Nắng lên." : "Bé mở sách. Chim hót ngoài vườn.";
        return route.fulfill({
          headers: { "access-control-allow-origin": PLAYWRIGHT_ORIGIN },
          json: {
            pack_version: 3,
            generated_at: "2026-12-01T00:00:00Z",
            book: {
              book_id: ids.book,
              title: "Vườn nhà",
              visibility_scope: "CATALOG",
              min_grade: 1,
              max_grade: 3,
              page_count: 1,
            },
            pages: [
              {
                page_id: second ? nextPageId : ids.page,
                page_revision_id: second ? nextRevision : ids.revision,
                page_number: second ? 2 : 1,
                width: 800,
                height: 1100,
                confidence: null,
                text,
                tts_audio_url: "https://media.invalid/voice.mp3",
                image_url: "https://media.invalid/page.png",
                words: text.split(" ").map((word, i) => ({
                  word_id: `16000000-0000-4000-8000-${String(i + 1).padStart(12, "0")}`,
                  word_index: i,
                  text: word,
                  line_index: 0,
                  bbox: [i * 0.11, 0.1, 0.1, 0.06],
                })),
              },
            ],
          },
        });
      },
    );
    try {
      await page.goto(
        fromBook
          ? `/books/${ids.book}`
          : `/reading-preparation?bookId=${ids.book}&pageId=${ids.page}&endPageId=${nextPageId}`,
        { waitUntil: "domcontentloaded" },
      );
      const entry = page.getByRole("button", {
        name: "Đọc thử không cần micro",
      });
      await expect(entry).toBeVisible();
      expect(requested).toBe(0);
      if (fromBook && testInfo.project.name === "mobile") {
        const prepare = page.getByRole("button", { name: "Chuẩn bị đọc" });
        for (const width of [320, 360, 390, 640, 767]) {
          await page.setViewportSize({ width, height: 740 });
          await expect(entry).toBeInViewport();
          await expect(prepare).toBeInViewport();
          for (const action of [entry, prepare]) {
            const inside = await action.evaluate((el) => {
              const b = el.getBoundingClientRect();
              return (
                b.height >= 44 &&
                b.width >= 44 &&
                el.scrollWidth <= el.clientWidth &&
                [b.left + 10, b.left + b.width / 2, b.right - 10].every((x) =>
                  el.contains(
                    document.elementFromPoint(x, b.top + b.height / 2),
                  ),
                )
              );
            });
            expect(inside, "Book action obscured at " + width + "px").toBe(
              true,
            );
          }
          expect(
            await page.evaluate(() => document.documentElement.scrollWidth),
          ).toBeLessThanOrEqual(width);
        }
        await page.setViewportSize({ width: 360, height: 740 });
      }
      const originalURL = page.url();
      await page.screenshot({
        path: testInfo.outputPath("quiet-entry.png"),
        fullPage: true,
      });
      await entry.click();
      await expect(page.getByTestId("quiet-reading-loading")).toBeVisible();
      const launcher = page.getByTestId("viread-assistant-launcher-wrap");
      await expect(launcher).toBeHidden();
      await expect.poll(() => requested).toBe(1);
      loading.release();
      const word = page.getByRole("button", { name: "sách.", exact: true });
      await expect(word).toBeVisible();
      const chooser = page.getByRole("combobox", { name: "Chọn trang" });
      await expect(chooser).toHaveValue("0");
      await expect(
        page.getByRole("heading", { name: "Câu chuyện từ API" }),
      ).toBeVisible();
      await expect(
        page.getByRole("button", { name: "Trang tiếp theo" }),
      ).toHaveCount(0);
      if (testInfo.project.name === "mobile") {
        for (const [width, height] of [
          [320, 568],
          [390, 844],
        ]) {
          await page.setViewportSize({ width, height });
          const owl = page
            .getByTestId("quiet-reading")
            .locator('img[src="/images/reading-owl.webp"]');
          await expect(owl).toBeInViewport();
          await expect(page.getByText("Cụm 1/2")).toBeInViewport();
          const through = page.getByRole("button", {
            name: "Nghe đến hết trang",
          });
          for (const audio of [
            through,
            page.getByRole("button", { name: "Nghe cả cụm" }),
          ]) {
            await expect(audio).toBeInViewport({ ratio: 1 });
            expect(
              await audio.evaluate((button) => {
                const box = button.getBoundingClientRect();
                return (
                  box.height >= 44 &&
                  box.width >= 44 &&
                  button.scrollWidth <= button.clientWidth &&
                  [box.left + 6, box.right - 6].every((x) =>
                    [box.top + 8, box.bottom - 8].every((y) =>
                      button.contains(document.elementFromPoint(x, y)),
                    ),
                  )
                );
              }),
              "Audio button obscured at " + width + "px",
            ).toBe(true);
          }
          const initial = await through.elementHandle();
          const original = await through.boundingBox();
          await through.click();
          const stop = page.getByRole("button", { name: "Dừng đọc mẫu" });
          expect(
            await stop.evaluate((button, before) => button === before, initial),
          ).toBe(true);
          const stopped = await stop.boundingBox();
          expect(stopped!.x).toBeCloseTo(original!.x, 0);
          expect(stopped!.y).toBeCloseTo(original!.y, 0);
          await stop.click();
          await expect(through).toBeEnabled();
          const forward = page.getByRole("button", { name: "Cụm tiếp theo" });
          const exit = page.getByRole("button", {
            name: "Quay lại",
            exact: true,
          });
          for (const button of [exit, chooser, forward]) {
            await expect(button).toBeInViewport();
            const box = await button.boundingBox();
            expect(box!.width).toBeGreaterThanOrEqual(44);
            expect(box!.height).toBeGreaterThanOrEqual(44);
          }
          const arrowContrast = await forward.evaluate((button) => {
            const style = getComputedStyle(button);
            const canvas = document.createElement("canvas");
            const paint = canvas.getContext("2d")!;
            function luminance(color: string) {
              paint.fillStyle = color;
              paint.fillRect(0, 0, 1, 1);
              const [r, g, b] = [...paint.getImageData(0, 0, 1, 1).data]
                .map((value) => value / 255)
                .map((value) =>
                  value <= 0.04045
                    ? value / 12.92
                    : Math.pow((value + 0.055) / 1.055, 2.4),
                );
              return 0.2126 * r + 0.7152 * g + 0.0722 * b;
            }
            const icon = luminance(
              getComputedStyle(button.querySelector("svg")!).color,
            );
            const background = luminance(style.backgroundColor);
            return (
              (Math.max(icon, background) + 0.05) /
              (Math.min(icon, background) + 0.05)
            );
          });
          expect(arrowContrast).toBeGreaterThanOrEqual(3);
          await expect(word).toBeInViewport();
          expect(
            await page.evaluate(
              () =>
                document.documentElement.scrollWidth <=
                document.documentElement.clientWidth,
            ),
          ).toBe(true);
          await page.screenshot({
            path: testInfo.outputPath(`quiet-reader-${width}.png`),
          });
        }
      }
      const listen = page.getByRole("button", {
        name: "Nghe cả cụm",
        exact: true,
      });
      await expect(listen).toBeVisible();
      await listen.click();
      await expect(page.locator("html")).toHaveAttribute(
        "data-sample-text",
        "Bé mở sách.",
      );
      await expect(word).toHaveAttribute("aria-current", "true");
      await expect(word).toHaveAttribute("data-reading-state", "unread");
      await word.click();
      await expect(listen).toBeVisible();
      await expect(page.locator("html")).toHaveAttribute(
        "data-phonics",
        "stopped",
      );
      await expect(
        page.getByRole("list", { name: "Các bước đánh vần" }),
      ).toBeVisible();
      await expect(page.locator("html")).not.toHaveAttribute(
        "data-phonics",
        "playing",
      );
      await page
        .getByRole("button", { name: "Nghe đánh vần", exact: true })
        .click();
      await expect(page.locator("html")).toHaveAttribute(
        "data-phonics",
        "playing",
      );
      await expect(
        page.getByRole("listitem").and(page.locator('[aria-current="step"]')),
      ).toHaveCount(1);
      await page.getByRole("button", { name: "Tăng cỡ chữ" }).click();
      await expect(word).toHaveCSS(
        "font-size",
        testInfo.project.name === "mobile" ? "36px" : "46px",
      );
      await page.screenshot({
        path: testInfo.outputPath("quiet-phonics.png"),
        fullPage: true,
      });
      await page.getByRole("button", { name: "Cụm tiếp theo" }).click();
      await expect(page.locator("html")).toHaveAttribute(
        "data-phonics",
        "stopped",
      );
      await expect(
        page.getByRole("button", { name: "vườn.", exact: true }),
      ).toBeVisible();
      await expect(
        page.getByRole("list", { name: "Các bước đánh vần" }),
      ).toHaveCount(0);
      const turn = page.getByRole("button", { name: "Trang tiếp theo" });
      await expect(turn).toBeVisible();
      if (testInfo.project.name === "mobile") {
        for (const width of [320, 360, 390]) {
          await page.setViewportSize({
            width,
            height: width === 320 ? 568 : 844,
          });
          expect(
            await page.evaluate(
              () =>
                document.documentElement.scrollWidth <=
                document.documentElement.clientWidth,
            ),
          ).toBe(true);
        }
      }
      await listen.click();
      await expect(page.locator("html")).toHaveAttribute(
        "data-phonics",
        "playing",
      );
      if (testInfo.project.name === "desktop") {
        await turn.press("Enter");
        await expect(
          page.getByTestId("quiet-reading").getByRole("article"),
        ).toBeFocused();
      } else {
        await turn.dblclick();
      }
      await expect(page.getByTestId("quiet-reading-loading")).toBeVisible();
      await expect(page.locator("html")).toHaveAttribute(
        "data-phonics",
        "stopped",
      );
      await expect(
        page.getByRole("button", { name: "Quay lại", exact: true }),
      ).toBeInViewport();
      await expect(chooser).toHaveValue("1");
      await expect.poll(() => requested).toBe(2);
      turning.release();
      await expect(
        page.getByRole("button", { name: "Nắng", exact: true }),
      ).toBeVisible();
      await expect(
        page.getByRole("button", { name: "Trang tiếp theo" }),
      ).toHaveCount(0);
      await page.getByRole("button", { name: "Trang trước" }).click();
      await expect(page.getByText("Cụm 2/2")).toBeVisible();
      await expect(chooser).toHaveValue("0");
      await page.getByRole("button", { name: "Quay lại", exact: true }).click();
      await expect(entry).toBeFocused();
      await expect(launcher).toBeVisible();
      expect(page.url()).toBe(originalURL);
      expect(
        await page.evaluate(
          () =>
            (window as unknown as { __quietMicRequests: number })
              .__quietMicRequests,
        ),
      ).toBe(0);
      expect(requested).toBe(2);
      expect(sensitive).toEqual([]);
      expect(api.unexpected).toEqual([]);
    } finally {
      loading.release();
      turning.release();
    }
  });
}

async function prepareQuietDownload(page: Page, changedImage = false) {
  const api = await installApiFixture(page);
  api.previewStatus = 200;
  await page.addInitScript(({ parent, child }) => {
    sessionStorage.setItem(`viread:selected-child:${parent}`, child);
  }, ids);
  await page.goto(
    `/reading-preparation?bookId=${ids.book}&pageId=${ids.page}&endPageId=${ids.page}`,
    { waitUntil: "domcontentloaded" },
  );
  const entry = page.getByRole("button", { name: "Đọc thử không cần micro" });
  await expect(entry).toBeVisible();
  // Seed only this isolated browser context, using the application pack format.
  const hash = (s: string) => createHash("sha256").update(s).digest("hex");
  const contextHash = hash("Sách đã tải");
  const textHash = hash("Nắng.");
  const imageHash = hash("reviewed source page");
  const editionHash = hash(
    JSON.stringify([
      3,
      contextHash,
      "CATALOG",
      [[1, ids.page, ids.revision, textHash, imageHash]],
    ]),
  );
  await page.evaluate(
    ({
      parent,
      book,
      page,
      revision,
      contextHash,
      textHash,
      imageHash,
      editionHash,
    }) =>
      new Promise<void>((resolve, reject) => {
        const edition = "checked:" + crypto.randomUUID() + ":" + editionHash;
        localStorage.setItem(
          `viread:offline-edition:${parent}:${book}`,
          edition,
        );
        const open = indexedDB.open("viread-offline-packs-v1", 1);
        open.onupgradeneeded = () => {
          open.result.createObjectStore("packs", { keyPath: "key" });
          open.result.createObjectStore("outbox", {
            keyPath: "client_sync_id",
          });
        };
        open.onerror = () => reject(open.error);
        open.onsuccess = () => {
          const db = open.result;
          const tx = db.transaction("packs", "readwrite");
          tx.objectStore("packs").put({
            key: `${parent}:${book}`,
            edition,
            userId: parent,
            bookId: book,
            savedAt: "2026-12-01",
            cachedAudioByPageId: {},
            pack: {
              pack_version: 3,
              parent_account_id: parent,
              context_sha256: contextHash,
              reviewed_text_sha256: { [revision]: textHash },
              reviewed_image_sha256: { [revision]: imageHash },
              generated_at: "2026-12-01",
              book: {
                book_id: book,
                title: "Sách đã tải",
                min_grade: 1,
                max_grade: 3,
                page_count: 1,
                visibility_scope: "CATALOG",
              },
              pages: [
                {
                  page_id: page,
                  page_revision_id: revision,
                  page_number: 1,
                  width: 800,
                  height: 1100,
                  confidence: null,
                  text: "Nắng.",
                  words: [
                    {
                      word_id: "16000000-0000-4000-8000-000000000001",
                      word_index: 0,
                      text: "Nắng.",
                      line_index: 0,
                      bbox: [0.1, 0.1, 0.15, 0.05],
                    },
                  ],
                },
              ],
            },
          });
          tx.oncomplete = () => {
            db.close();
            resolve();
          };
          tx.onerror = () => {
            db.close();
            reject(tx.error);
          };
        };
      }),
    {
      ...ids,
      contextHash,
      textHash,
      imageHash: changedImage ? hash("different page, same text") : imageHash,
      editionHash,
    },
  );
  const requests: string[] = [];
  page.on("request", (req) => {
    if (
      /offline-pack|\/reading\/sessions|\/speech\/|\.onnx|\.mp3|\.wasm/.test(
        req.url(),
      )
    )
      requests.push(new URL(req.url()).pathname);
  });
  return { api, entry, requests };
}

test("a downloaded page with a mismatched image review stays hidden offline", async ({
  page,
  context,
}) => {
  const { api, entry, requests } = await prepareQuietDownload(page, true);
  try {
    await context.setOffline(true);
    await expect.poll(() => page.evaluate(() => navigator.onLine)).toBe(false);
    await entry.click();
    await expect(
      page.getByRole("alert").filter({ hasText: "Chưa mở được trang này" }),
    ).toBeVisible();
    await expect(
      page.getByRole("button", { name: "Nắng.", exact: true }),
    ).toHaveCount(0);
    expect(requests).toEqual([]);
    expect(api.unexpected).toEqual([]);
  } finally {
    await context.setOffline(false);
  }
});

test("a downloaded page opens on the first quiet tap after connectivity drops", async ({
  page,
  context,
}) => {
  const { api, entry, requests } = await prepareQuietDownload(page);
  try {
    await context.setOffline(true);
    await expect.poll(() => page.evaluate(() => navigator.onLine)).toBe(false);
    await entry.click();
    const word = page.getByRole("button", { name: "Nắng.", exact: true });
    await expect(word).toBeVisible();
    await word.click();
    await expect(
      page.getByRole("list", { name: "Các bước đánh vần" }),
    ).toBeVisible();
    expect(requests).toEqual([]);
    expect(api.unexpected).toEqual([]);
    // The device can receive an edition change from a connected tab while
    // quiet reading still holds the page and its spelling card in memory.
    await page.evaluate(({ parent, book }) => {
      const key = `viread:offline-edition:${parent}:${book}`;
      const oldValue = localStorage.getItem(key);
      const newValue = "held:" + crypto.randomUUID();
      localStorage.setItem(key, newValue);
      window.dispatchEvent(
        new StorageEvent("storage", { key, oldValue, newValue }),
      );
    }, ids);
    await expect(word).toHaveCount(0);
    await expect(
      page.getByRole("list", { name: "Các bước đánh vần" }),
    ).toHaveCount(0);
    // Retire the entire preparation screen, not only its nested page.
    await expect(page.getByRole("main").getByRole("alert")).toContainText(
      "Sách hiện chưa sẵn sàng",
    );
    await expect(entry).toHaveCount(0);
    await expect(
      page.getByRole("link", { name: "Về thư viện sách" }),
    ).toHaveAttribute("href", "/books");
    await expect(page.getByText("Sách đã tải", { exact: true })).toHaveCount(0);
    expect(requests).toEqual([]);
  } finally {
    await context.setOffline(false);
  }
});

test("a slow preparation shows the next step and starts only one session", async ({
  page,
}, testInfo) => {
  const api = await installApiFixture(page);
  api.previewStatus = 200;
  const preview = gate();
  const session = gate();
  const navigation = gate();
  let starts = 0;
  let previews = 0;
  let navigationRequests = 0;
  await page.addInitScript(({ parent, child }) => {
    sessionStorage.setItem(`viread:selected-child:${parent}`, child);
    const probe = { requests: 0, stopped: 0 };
    Object.assign(window, { __preparationProbe: probe });
    Object.defineProperty(navigator.mediaDevices, "getUserMedia", {
      configurable: true,
      value: async (options: MediaStreamConstraints) => {
        probe.requests++;
        if (options.video || !options.audio)
          throw new Error("Expected microphone only");
        const track = {
          readyState: "live",
          stop() {
            probe.stopped++;
          },
        };
        return { getTracks: () => [track], getAudioTracks: () => [track] };
      },
    });
  }, ids);
  const probe = () =>
    page.evaluate(
      () =>
        (
          window as unknown as {
            __preparationProbe: { requests: number; stopped: number };
          }
        ).__preparationProbe,
    );
  await page.route(`**/books/catalog/${ids.book}/preview`, async (route) => {
    if (route.request().method() === "GET") {
      previews++;
      await preview.wait;
    }
    return route.fallback();
  });
  await page.route("**/reading/sessions", async (route) => {
    if (route.request().method() !== "POST") return route.fallback();
    starts++;
    expect(route.request().postDataJSON()).toMatchObject({
      child_id: ids.child,
      selected_page_id: ids.page,
      selected_page_revision_id: ids.revision,
    });
    await session.wait;
    await route.fulfill({
      headers: { "access-control-allow-origin": PLAYWRIGHT_ORIGIN },
      json: {
        Id: ids.session,
        State: "IN_PROGRESS",
        SelectedPageId: ids.page,
        SelectedPageRevisionId: ids.revision,
        StartedAt: "2026-12-01T00:00:00Z",
      },
    });
  });
  await page.route(`**/reading/${ids.session}?*`, async (route) => {
    navigationRequests++;
    await navigation.wait;
    await route.fallback();
  });

  try {
    await page.goto(
      `/reading-preparation?bookId=${ids.book}&pageId=${ids.page}&endPageId=${ids.page}`,
      {
        waitUntil: "domcontentloaded",
      },
    );
    const bookStatus = page.getByTestId("preparation-loading-book");
    await expect(bookStatus).toBeVisible();
    await expect(bookStatus).toHaveText("Đang tải thông tin sách…");
    await expect.poll(() => previews).toBe(1);
    expect(await probe()).toEqual({ requests: 0, stopped: 0 });
    preview.release();
    const check = page.getByRole("button", {
      name: "Kiểm tra và cấp quyền microphone",
    });
    const start = page.getByRole("button", {
      name: "Bắt đầu đọc",
      exact: true,
    });
    await expect(start).toHaveCount(0);
    await expect(check).toBeInViewport();
    const beforeCheck = await check.elementHandle();
    await check.dblclick();
    await expect(start).toBeEnabled();
    expect(
      await start.evaluate(
        (button, original) => button === original,
        beforeCheck,
      ),
    ).toBe(true);
    expect(starts).toBe(0);
    expect(await probe()).toEqual({ requests: 1, stopped: 1 });
    // Measure UI feedback only. The fake session response stays pending.
    const elapsed = await start.evaluate((button) => {
      const t = performance.now();
      if (!(button instanceof HTMLButtonElement))
        throw new Error("Expected a button");
      return new Promise<number>((resolve, reject) => {
        const timeout = window.setTimeout(() => {
          observer.disconnect();
          reject(new Error("Missing immediate feedback"));
        }, 4000);
        const observer = new MutationObserver(() => {
          if (
            !button.disabled ||
            !button.textContent?.includes("Đang tạo buổi đọc")
          )
            return;
          observer.disconnect();
          window.clearTimeout(timeout);
          resolve(performance.now() - t);
        });
        observer.observe(button, {
          attributes: true,
          childList: true,
          subtree: true,
          characterData: true,
        });
        button.click();
        button.click();
      });
    });
    console.log(
      "ViRead preparation feedback",
      testInfo.project.name,
      Math.round(elapsed),
      "ms",
    );
    expect(elapsed).toBeLessThan(1000);
    await expect.poll(() => starts).toBe(1);
    session.release();
    await expect.poll(() => navigationRequests).toBeGreaterThan(0);
    const opening = page.getByRole("button", {
      name: /Đang chuẩn bị buổi đọc/,
    });
    await expect(opening).toBeDisabled();
    await opening.evaluate((button) => (button as HTMLButtonElement).click());
    const back = page.getByRole("link", { name: "Quay lại chi tiết sách" });
    await expect(back).toBeVisible();
    if (testInfo.project.name === "mobile") {
      for (const width of [320, 360, 390]) {
        await page.setViewportSize({ width, height: 844 });
        const dock = page.getByTestId("viread-assistant-launcher-wrap");
        await expect(dock).toBeVisible();
        const [assistantBox, startBox, backBox] = await Promise.all([
          dock.boundingBox(),
          opening.boundingBox(),
          back.boundingBox(),
        ]);
        // The assistant can be in the header or docked beside the actions.
        // A shared x-coordinate alone does not mean that one covers another.
        for (const action of [startBox!, backBox!]) {
          expect(action.width).toBeGreaterThanOrEqual(44);
          expect(action.height).toBeGreaterThanOrEqual(44);
          expect(action.x).toBeGreaterThanOrEqual(0);
          expect(action.x + action.width).toBeLessThanOrEqual(width);
          expect(action.y).toBeGreaterThanOrEqual(0);
          expect(action.y + action.height).toBeLessThanOrEqual(844);
          expect(
            action.x + action.width <= assistantBox!.x ||
              assistantBox!.x + assistantBox!.width <= action.x ||
              action.y + action.height <= assistantBox!.y ||
              assistantBox!.y + assistantBox!.height <= action.y,
            `Assistant obscures a reading action at ${width}px`,
          ).toBe(true);
        }
        expect(
          await opening.evaluate(
            (button) => button.scrollWidth <= button.clientWidth,
          ),
        ).toBe(true);
      }
    }
    expect(
      await page.evaluate(
        () =>
          document.documentElement.scrollWidth <=
          document.documentElement.clientWidth,
      ),
    ).toBe(true);
    await page.screenshot({
      path: testInfo.outputPath("preparation-open.png"),
      fullPage: true,
    });
    expect(starts).toBe(1);
    expect(previews).toBe(1);
    expect(api.unexpected).toEqual([]);
  } finally {
    preview.release();
    session.release();
    navigation.release();
  }
});
