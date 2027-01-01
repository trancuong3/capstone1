import { expect, test, type Page } from "@playwright/test";
import { installComfortFeed } from "./real-comfort-feed";
import {
  book as fixtureBook,
  ids,
  installApiFixture,
  PLAYWRIGHT_ORIGIN,
} from "./real-data-fixture";

// The default headless shell may never emit text presentation timestamps.
// Opt in with the full Chromium engine. No timing tags ship to the reader.
const slowShelf = process.env.VIREAD_MEASURE_SLOW_SHELF === "1";
const measureFrames =
  slowShelf || process.env.VIREAD_MEASURE_TEXT_FRAMES === "1";
if (measureFrames) test.use({ channel: "chromium" });

const headers = { "access-control-allow-origin": PLAYWRIGHT_ORIGIN };
const book = {
  ...fixtureBook,
  title: "Khu vườn nhỏ của bé Na",
  author: "ViRead",
};
const books = [
  book,
  { ...book, id: book.id.slice(0, -1) + "4", title: "Chú Mèo Mun đi học" },
  {
    ...book,
    id: book.id.slice(0, -1) + "5",
    title: "Hành trình của giọt sương mai",
  },
];
const refs = [ids.page, "55555555-5555-4555-8555-555555555556"].map(
  (page_id, index) => ({
    page_id,
    page_number: index + 1,
    current_verified_revision_id: index
      ? "66666666-6666-4666-8666-666666666667"
      : ids.revision,
  }),
);

function pack(index: number) {
  const text = index ? "Nắng lên." : "Bé mở sách. Chim hót.";
  return {
    pack_version: 3,
    generated_at: "2026-12-01T00:00:00Z",
    book: {
      ...book,
      book_id: book.id,
      visibility_scope: "CATALOG",
      page_count: 1,
    },
    pages: [
      {
        page_id: refs[index].page_id,
        page_revision_id: refs[index].current_verified_revision_id,
        page_number: index + 1,
        width: 800,
        height: 1100,
        text,
        confidence: null,
        words: text.split(" ").map((word, i) => ({
          word_id: `16000000-0000-4000-8000-${String(i + 1).padStart(12, "0")}`,
          word_index: i,
          line_index: 0,
          text: word,
          bbox: [i * 0.12, 0.1, 0.1, 0.06],
        })),
      },
    ],
  };
}

async function shelf(page: Page, catalog = books) {
  await installApiFixture(page, { childAlias: "Bé Mây" });
  await page.route("**/books/catalog?*", (route) =>
    route.request().method() === "GET"
      ? route.fulfill({ headers, json: catalog })
      : route.fallback(),
  );
  const calls: string[] = [];
  await page.addInitScript(({ parent, child }) => {
    sessionStorage.setItem(`viread:selected-child:${parent}`, child);
    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: {
        getUserMedia: () => {
          sessionStorage.setItem("unexpected-mic", "yes");
          return Promise.reject(new Error("No microphone expected"));
        },
      },
    });
  }, ids);
  page.on("request", (request) => {
    const path = new URL(request.url()).pathname;
    if (
      request.method() !== "OPTIONS" &&
      (path.includes("/reading/books/") ||
        path.includes("/reading/sessions") ||
        path.endsWith("/preview") ||
        path.endsWith(`/books/catalog/${ids.book}`))
    )
      calls.push(path);
  });
  await page.goto(`/books?childId=${ids.child}`, {
    waitUntil: "domcontentloaded",
  });
  const cover = page.getByRole("button", {
    name: `Đọc thử không cần micro · ${book.title}`,
  });
  await expect(cover).toBeVisible();
  expect(calls).toEqual([]);
  return { cover, calls };
}

test("one cover tap opens verified text, keeps position and never asks for media", async ({
  page,
}, testInfo) => {
  if (testInfo.project.name === "mobile")
    await page.setViewportSize({ width: 320, height: 640 });
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const { cover, calls } = await shelf(page);
  await page.route("**/quiet-start", async (route) => {
    if (route.request().method() !== "GET") return route.fallback();
    await gate;
    return route.fulfill({ headers, json: { pack: pack(0), page_refs: refs } });
  });
  await page.route("**/offline-pack?*", (route) => {
    if (route.request().method() !== "GET") return route.fallback();
    const params = new URL(route.request().url()).searchParams;
    expect(params.get("page_id")).toBe(refs[1].page_id);
    expect(params.get("page_revision_id")).toBe(
      refs[1].current_verified_revision_id,
    );
    expect(params.get("text_only")).toBe("true");
    return route.fulfill({ headers, json: pack(1) });
  });
  await cover.scrollIntoViewIfNeeded();
  if (testInfo.project.name === "mobile") {
    await expect(
      page.getByTestId("viread-assistant-launcher-wrap"),
    ).toBeHidden();
    await expect(
      page.getByRole("button", { name: "Mở Trợ lý ViRead" }),
    ).toBeVisible();
  }
  await page.evaluate(() => document.fonts.ready);
  await expect(
    page.getByRole("heading", { name: "Tủ sách của Bé Mây" }),
  ).toBeVisible();
  if (testInfo.project.name === "mobile") {
    const actions = page
      .getByRole("article")
      .first()
      .getByRole("link", { name: `Đọc sách ${book.title}` });
    expect(
      await actions.evaluate((element) => {
        const rect = element.getBoundingClientRect();
        return element.contains(
          document.elementFromPoint(rect.x + rect.width / 2, rect.bottom - 2),
        );
      }),
    ).toBe(true);
  }
  await page.screenshot({ path: testInfo.outputPath("shelf.png") });
  const top = await page.evaluate(() => window.scrollY);
  await cover.evaluate((button) => {
    (button as HTMLButtonElement).click();
    (button as HTMLButtonElement).click();
  });
  await expect(page.getByTestId("cover-quiet-loading")).toBeVisible();
  await expect.poll(() => calls.length).toBe(1);
  release();
  const reader = page.getByTestId("quiet-reading");
  await expect(
    reader.getByRole("button", { name: "Bé", exact: true }),
  ).toBeVisible();
  expect(calls).toHaveLength(1);
  expect(calls[0]).toMatch(/\/quiet-start$/);
  await page.screenshot({ path: testInfo.outputPath("reader.png") });
  expect(
    await page
      .getByRole("dialog")
      .evaluate((d) => d.scrollWidth <= d.clientWidth),
  ).toBe(true);
  await reader.getByRole("button", { name: "Cụm tiếp theo" }).click();
  await reader.getByRole("button", { name: "Trang tiếp theo" }).click();
  await expect(
    reader.getByRole("button", { name: "Nắng", exact: true }),
  ).toBeVisible();
  expect(calls).toHaveLength(2);
  expect(
    await page.evaluate(() => sessionStorage.getItem("unexpected-mic")),
  ).toBeNull();
  await page.keyboard.press("Escape");
  await expect(reader).toHaveCount(0);
  await expect(cover).toBeFocused();
  expect(await page.evaluate(() => window.scrollY)).toBe(top);
  if (testInfo.project.name === "mobile") {
    await page.getByRole("button", { name: "Mở Trợ lý ViRead" }).click();
    await expect(page.getByTestId("viread-assistant-panel")).toBeVisible();
  }
});

test("keyboard movement also works in the shelf dialog, leaving child controls alone", async ({
  page,
}) => {
  const { cover } = await shelf(page);
  await page.route("**/quiet-start", (route) =>
    route.request().method() === "GET"
      ? route.fulfill({ headers, json: { pack: pack(0), page_refs: refs } })
      : route.fallback(),
  );
  await page.route("**/offline-pack?*", (route) =>
    route.request().method() === "GET"
      ? route.fulfill({ headers, json: pack(1) })
      : route.fallback(),
  );
  await cover.click();
  const reader = page.getByTestId("quiet-reading");
  const first = reader.getByRole("button", { name: "Bé", exact: true });
  const second = reader.getByRole("button", { name: "Chim", exact: true });
  await expect(first).toBeVisible();
  await reader.getByRole("button", { name: "Đọc dễ hơn", exact: true }).click();
  await page.keyboard.press("ArrowRight");
  await page.keyboard.press("Escape");
  await expect(first).toBeVisible();
  await reader.getByRole("heading").first().focus();
  await page.keyboard.press("ArrowRight");
  await expect(second).toBeVisible();
  await page.keyboard.press("ArrowLeft");
  await expect(first).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(cover).toBeFocused();
});

test("reconnecting retires an open book if even its next page was replaced", async ({
  page,
}) => {
  const { cover, calls } = await shelf(page);
  await page.route("**/quiet-start", (route) =>
    route.request().method() !== "GET"
      ? route.fallback()
      : route.fulfill({ headers, json: { pack: pack(0), page_refs: refs } }),
  );
  let checks = 0;
  await page.route(`**/books/catalog/${ids.book}/preview`, (route) => {
    if (route.request().method() !== "GET") return route.fallback();
    checks++;
    return route.fulfill({
      headers,
      json: refs.map((ref, index) => ({
        ...ref,
        lifecycle_status: "ACTIVE",
        current_verified_revision_id:
          index === 1 && checks > 1
            ? "66666666-6666-4666-8666-666666666668"
            : ref.current_verified_revision_id,
        preview_url: PLAYWRIGHT_ORIGIN + "/unused-preview",
      })),
    });
  });
  await cover.click();
  const reader = page.getByTestId("quiet-reading");
  await expect(reader).toBeVisible();
  expect(calls).toHaveLength(1);
  async function reconnect() {
    await page.evaluate(() => {
      window.dispatchEvent(new Event("offline"));
      window.dispatchEvent(new Event("online"));
    });
  }
  await reconnect();
  await expect.poll(() => checks).toBe(1);
  await expect(reader).toBeVisible();
  await reconnect();
  await expect(page.getByRole("dialog").getByRole("alert")).toBeVisible();
  await expect(reader).toHaveCount(0);
  await expect(cover).toHaveCount(0);
  await expect(page.getByText(book.title, { exact: true })).toHaveCount(0);
  expect(checks).toBe(2);
  expect(calls.filter((path) => !path.endsWith("/preview"))).toHaveLength(1);
});

test("a blocked book offers a way back, and leaving during a retry discards late text", async ({
  page,
}) => {
  const { cover, calls } = await shelf(page);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let sent = 0;
  await page.route("**/quiet-start", async (route) => {
    if (route.request().method() !== "GET") return route.fallback();
    if (++sent === 1)
      return route.fulfill({
        headers,
        status: 409,
        json: { detail: "Unpublished" },
      });
    await gate;
    await route
      .fulfill({ headers, json: { pack: pack(0), page_refs: refs } })
      .catch(() => {});
  });
  await cover.click();
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByRole("alert")).toContainText(
    "Chưa mở được trang này",
  );
  await expect(page.getByText(book.title, { exact: true })).toHaveCount(0);
  await expect(dialog).not.toHaveAccessibleName(new RegExp(book.title));
  await expect(cover).toHaveCount(0);
  await expect(dialog.getByRole("link", { name: "Xem sách" })).toHaveAttribute(
    "href",
    `/books/${ids.book}`,
  );
  await page.evaluate(() => window.dispatchEvent(new Event("online")));
  await expect(dialog.getByRole("alert")).toBeVisible();
  expect(sent).toBe(1);
  await dialog.getByRole("button", { name: /Thử lại/i }).click();
  await expect.poll(() => sent).toBe(2);
  await expect(page.getByText(book.title, { exact: true })).toHaveCount(0);
  await page.evaluate(() =>
    document.dispatchEvent(new Event("viread:android-background")),
  );
  await expect(dialog).toHaveCount(0);
  release();
  await expect(
    page.getByRole("searchbox", { name: "Tìm theo tên sách hoặc tác giả" }),
  ).toBeFocused();
  await expect(page.getByTestId("quiet-reading")).toHaveCount(0);
  expect(calls).toHaveLength(2);
});

test("a cover tap survives lost connectivity once but never reopens a dismissed book", async ({
  page,
}) => {
  const { cover, calls } = await shelf(page);
  await page.route("**/quiet-start", (route) =>
    route.request().method() !== "GET"
      ? route.fallback()
      : route.fulfill({ headers, json: { pack: pack(0), page_refs: refs } }),
  );
  async function connected(online: boolean) {
    await page.evaluate((value) => {
      Object.defineProperty(navigator, "onLine", { configurable: true, value });
      window.dispatchEvent(new Event(value ? "online" : "offline"));
    }, online);
  }
  const waiting = page.getByRole("dialog").getByRole("status");
  await connected(false);
  await cover.click();
  await expect(waiting).toContainText("Khi có mạng");
  await page.keyboard.press("Escape");
  await expect(cover).toBeFocused();
  // Reconnecting refreshes the shelf. Let that request finish before
  // simulating the next outage so it cannot interrupt the access check.
  const refreshed = page.waitForResponse(
    (response) =>
      response.request().method() === "GET" &&
      new URL(response.url()).pathname === "/books/catalog",
  );
  await connected(true);
  expect((await refreshed).ok()).toBe(true);
  await expect(cover).toBeVisible();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await connected(false);
  await cover.click();
  await expect(waiting).toContainText("Khi có mạng");
  expect(calls).toEqual([]);
  await connected(true);
  await connected(true);
  await expect(
    page
      .getByTestId("quiet-reading")
      .getByRole("button", { name: "Bé", exact: true }),
  ).toBeVisible();
  expect(calls).toHaveLength(1);
  expect(calls[0]).toMatch(/\/quiet-start$/);
  expect(
    await page.evaluate(() => sessionStorage.getItem("unexpected-mic")),
  ).toBeNull();
});

test("a pending shelf search cannot close the book or steal focus from the reader", async ({
  page,
}) => {
  const { cover, calls } = await shelf(page);
  await page.route("**/quiet-start", (route) =>
    route.request().method() !== "GET"
      ? route.fallback()
      : route.fulfill({ headers, json: { pack: pack(0), page_refs: refs } }),
  );
  const search = page.getByRole("searchbox", {
    name: "Tìm theo tên sách hoặc tác giả",
  });
  await page.route("**/books/catalog?*", (route) => {
    if (route.request().method() !== "GET") return route.fallback();
    return route.fulfill({ headers, json: books.slice(1, 2) });
  });
  // Select the visible cover within the search debounce, before the filtered
  // results replace it. Keep both operations in a single browser task.
  await cover.evaluate((button) => {
    const field = document.querySelector<HTMLInputElement>(
      'input[type="search"]',
    )!;
    const value = Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      "value",
    )!;
    value.set!.call(field, "Mèo");
    field.dispatchEvent(new Event("input", { bubbles: true }));
    (button as HTMLButtonElement).click();
  });
  const reader = page.getByTestId("quiet-reading");
  await expect(
    page.locator("article h2").filter({ hasText: book.title }),
  ).toHaveCount(0);
  await expect(
    page.locator("article h2").filter({ hasText: books[1].title }),
  ).toHaveCount(1);
  await expect(
    reader.getByRole("button", { name: "Bé", exact: true }),
  ).toBeVisible();
  expect(calls).toHaveLength(1);
  await page.keyboard.press("Escape");
  await expect(reader).toHaveCount(0);
  await expect(search).toHaveValue("Mèo");
  await expect(search).toBeFocused();
});

test("reading aids keep the same phrase, require consent and release camera on Android background", async ({
  page,
}, testInfo) => {
  if (testInfo.project.name === "mobile")
    await page.setViewportSize({ width: 320, height: 640 });
  const { cover, calls } = await shelf(page);
  await page.route("**/quiet-start", (route) =>
    route.request().method() === "GET"
      ? route.fulfill({
          headers,
          json: { pack: pack(0), page_refs: [refs[0]] },
        })
      : route.fallback(),
  );
  await cover.click();
  const reader = page.getByTestId("quiet-reading");
  const opener = reader.getByRole("button", {
    name: "Đọc dễ hơn",
    exact: true,
  });
  await expect(opener).toBeVisible();
  await expect(reader.locator("[data-focus-group]")).toHaveAttribute(
    "data-focus-group",
    "0",
  );
  await page
    .getByRole("button", { name: "Cụm tiếp theo", exact: true })
    .click();
  await expect(reader.locator("[data-focus-group]")).toHaveAttribute(
    "data-focus-group",
    "1",
  );
  const size = () =>
    reader
      .locator("[data-focus-group] p.viread-learning-content")
      .evaluate((el) => parseFloat(getComputedStyle(el).fontSize));
  const small = await size();
  await opener.click();
  const options = page.getByRole("dialog", { name: "Đọc dễ hơn", exact: true });
  await expect(options).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(options).toHaveCount(0);
  await expect(opener).toBeFocused();
  await opener.click();
  const start = options.getByRole("button", { name: "Bật cho lượt này" });
  await expect(start).toBeDisabled();
  await options.getByRole("checkbox", { name: "Ba mẹ đồng ý" }).check();
  await expect(start).toBeDisabled();
  await options.getByRole("checkbox", { name: "Con cũng muốn thử" }).check();
  await options.getByRole("checkbox", { name: /Tự phóng chữ/ }).check();
  await page.screenshot({ path: testInfo.outputPath("comfort-consent.png") });
  expect(
    await page.evaluate(() => sessionStorage.getItem("unexpected-mic")),
  ).toBeNull();
  // A local extended run exercises all three real-time hold and rest periods.
  const extended = process.env.VIREAD_COMFORT_EPISODES === "1";
  test.setTimeout(extended ? 300_000 : 75_000);
  // For an opt-in end-to-end check, use the actual detector with a pinned
  // public fixture. Neither mode calls the laptop's or phone's own camera.
  const portrait = process.env.VIREAD_COMFORT_PORTRAIT;
  const feed =
    portrait && !extended ? await installComfortFeed(page, portrait) : null;
  await page.evaluate(
    ({ extended, real }) => {
      if (real) return;
      const canvas = document.createElement("canvas");
      canvas.width = 320;
      canvas.height = 240;
      const ctx = canvas.getContext("2d")!;
      const stream = canvas.captureStream(12);
      const track = stream.getVideoTracks()[0];
      let paints = 0;
      const draw = () => {
        if (track.readyState === "ended") {
          document.body.dataset.comfortEnded = "yes";
          return;
        }
        ctx.fillStyle = ++paints % 2 ? "#a0a0a0" : "#aaa";
        ctx.fillRect(0, 0, 320, 240);
        requestAnimationFrame(draw);
      };
      draw();
      Object.defineProperty(navigator, "hardwareConcurrency", {
        configurable: true,
        value: 8,
      });
      Object.defineProperty(navigator, "deviceMemory", {
        configurable: true,
        value: 8,
      });
      Object.defineProperty(navigator, "mediaDevices", {
        configurable: true,
        value: {
          async getUserMedia(opts: MediaStreamConstraints) {
            if (opts.audio !== false || !opts.video)
              throw new Error("Unexpected microphone");
            document.body.dataset.comfortStarts = String(
              Number(document.body.dataset.comfortStarts ?? 0) + 1,
            );
            return stream;
          },
        },
      });
      const BrowserWorker = window.Worker;
      const fake = class {
        onmessage?: (event: unknown) => void;
        firstAt: number | undefined;
        constructor() {
          queueMicrotask(() => this.onmessage?.({ data: { type: "ready" } }));
        }
        postMessage({ frame, time }: { frame: ImageBitmap; time: number }) {
          frame.close();
          this.firstAt ??= time;
          const elapsed = time - this.firstAt;
          const cycle = elapsed % 100_000;
          const near = cycle >= 3_200 && (!extended || cycle <= 22_000);
          if (elapsed >= 6_400) document.body.dataset.comfortBrief = "yes";
          const sample = {
            kind: "face",
            pitch: 0.46,
            scale: near ? 0.38 : 0.25,
            tilt: 1,
            left: 0.19,
            right: 0.21,
            aspect: 4 / 3,
          };
          queueMicrotask(() =>
            this.onmessage?.({ data: { type: "sample", sample } }),
          );
        }
        terminate() {
          document.body.dataset.comfortWorkerStopped = "yes";
        }
      };
      window.Worker = new Proxy(BrowserWorker, {
        construct(target, args) {
          if (
            String(args[0]).endsWith(
              "/reading-comfort/v1/comfort-vision-worker.mjs?v=18",
            )
          )
            return new fake();
          return Reflect.construct(target, args);
        },
      });
    },
    { extended, real: !!feed },
  );
  await start.click();
  const status = page.getByTestId("comfort-status");
  await expect(page.locator("body")).toHaveAttribute(
    "data-comfort-brief",
    "yes",
    {
      timeout: 15_000,
    },
  );
  await expect(status).toHaveCount(0);
  await expect(
    reader.getByRole("button", { name: "Tắt camera" }),
  ).toBeVisible();
  expect(await size()).toBe(small);
  // The hint may enlarge the type, but it must not move the phrase
  // controls out from under a finger already reaching for the next group.
  const phraseTop = () =>
    reader
      .locator("[data-focus-group]")
      .evaluate((group) => group.getBoundingClientRect().top);
  const steadyTop = await phraseTop();
  await expect(status).toContainText("Chữ đã to hơn.", { timeout: 20_000 });
  await feed?.checkHint();
  expect(await size()).toBeGreaterThan(small);
  expect(Math.abs((await phraseTop()) - steadyTop)).toBeLessThanOrEqual(1);
  await expect(reader.locator("[data-focus-group]")).toHaveAttribute(
    "data-focus-group",
    "1",
  );
  await expect(page.locator("body")).toHaveAttribute(
    "data-comfort-starts",
    "1",
  );
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth - innerWidth,
    ),
  ).toBeLessThanOrEqual(1);
  await page.screenshot({ path: testInfo.outputPath("comfort-reading.png") });
  if (!extended) {
    await reader.getByRole("button", { name: "Cỡ cũ" }).click();
    await expect.poll(size).toBe(small);
    await expect(reader.locator("[data-focus-group]")).toHaveAttribute(
      "data-focus-group",
      "1",
    );
    await expect(
      reader.getByRole("button", { name: "Tắt camera" }),
    ).toBeFocused();
    await expect(reader.getByRole("button", { name: "Cỡ cũ" })).toHaveCount(0);
    await status.getByRole("button", { name: "Chữ to" }).click();
    await expect.poll(size).toBeGreaterThan(small);
    await expect(status).toHaveCount(0, { timeout: 8_000 });
    await expect(reader.getByRole("button", { name: "Cỡ cũ" })).toBeVisible();
    await reader.getByRole("button", { name: "Cỡ cũ" }).click();
    await expect.poll(size).toBe(small);
    await expect(reader.locator("[data-focus-group]")).toHaveAttribute(
      "data-focus-group",
      "1",
    );
    await expect(page.locator("body")).toHaveAttribute(
      "data-comfort-starts",
      "1",
    );
  }
  if (extended) {
    await expect(status).toContainText("Có lời nhắn cho ba mẹ.", {
      timeout: 235_000,
    });
    await page.screenshot({ path: testInfo.outputPath("third-episode.png") });
  }
  await page.evaluate(() =>
    document.dispatchEvent(new Event("viread:android-background")),
  );
  await expect(reader).toHaveCount(0);
  await expect(page.locator("body")).toHaveAttribute(
    "data-comfort-ended",
    "yes",
  );
  if (feed) await feed.checkClosed();
  else
    await expect(page.locator("body")).toHaveAttribute(
      "data-comfort-worker-stopped",
      "yes",
    );
  await expect(cover).toBeFocused();
  expect(calls).toHaveLength(1);
  if (extended) {
    await page.locator('a[href="/dashboard"]:visible').first().click();
    const note = page.getByRole("complementary", {
      name: "Ba mẹ cùng xem góc đọc nhé",
    });
    await expect(note).toContainText("tiến gần màn hình", { timeout: 25_000 });
    if (testInfo.project.name === "mobile") {
      // On the narrow dashboard the note must use the row below the icon
      // and close button, not squeeze the advice between those controls.
      const layout = await note.evaluate((element) => {
        const body = element.querySelector("p")!.getBoundingClientRect();
        const button = element.querySelector("button")!.getBoundingClientRect();
        return {
          width: body.width / element.getBoundingClientRect().width,
          belowClose: body.top >= button.bottom,
          overflow: element.scrollWidth - element.clientWidth,
        };
      });
      expect(layout.width).toBeGreaterThan(0.85);
      expect(layout.belowClose).toBe(true);
      expect(layout.overflow).toBeLessThanOrEqual(1);
    }
    await page.screenshot({ path: testInfo.outputPath("dashboard-note.png") });
    await note.getByRole("button").click();
    await expect(note).toHaveCount(0);
  }
});

test("compares first text from the shelf and from book details with the same server delay", async ({
  page,
}, testInfo) => {
  test.setTimeout(slowShelf ? 360_000 : 180_000);
  const delayMs = 350;
  const catalog = [...books];
  if (slowShelf) {
    const cdp = await page.context().newCDPSession(page);
    await cdp.send("Emulation.setCPUThrottlingRate", { rate: 4 });
    catalog.push(
      ...Array.from({ length: 6 }, (_, i) => ({
        ...book,
        id: book.id.slice(0, -2) + String(20 + i),
        title: "Chuyện trong vườn " + i,
      })),
    );
  }
  const { cover, calls } = await shelf(page, catalog);
  const covers = page.getByRole("button", {
    name: /Đọc thử không cần micro ·/,
  });
  await expect(covers).toHaveCount(catalog.length);
  const previews = refs.map((ref) => ({
    ...ref,
    lifecycle_status: "ACTIVE",
    preview_url: "http://127.0.0.1:8000/test-page.svg",
  }));
  for (const [pattern, json] of [
    [`**/books/catalog/${book.id}`, book],
    [`**/books/catalog/${book.id}/preview`, previews],
    ["**/quiet-start", { pack: pack(0), page_refs: refs }],
    ["**/offline-pack?*", pack(0)],
  ] as const) {
    await page.route(pattern, async (route) => {
      if (route.request().method() !== "GET") return route.fallback();
      await new Promise((resolve) => setTimeout(resolve, delayMs));
      return route.fulfill({ headers, json });
    });
  }
  const results = [];
  // Warm both routes once. Start each measured attempt from a freshly loaded
  // shelf to avoid reusing an earlier detail response or a previous selection.
  for (const direct of [
    false,
    true,
    false,
    true,
    true,
    false,
    true,
    false,
    false,
    true,
  ]) {
    if (results.length) {
      await page.goto(`/books?childId=${ids.child}`, {
        waitUntil: "domcontentloaded",
      });
      await expect(cover).toBeVisible();
      await expect(covers).toHaveCount(catalog.length);
    }
    calls.length = 0;
    const target = direct
      ? cover
      : page.locator(`a[href="/books/${book.id}"]`).first();
    const timing = await target.evaluate(
      (element, { fromShelf, frames }) =>
        new Promise<{ ms: number; wordFrameMs?: number; waitFrameMs?: number }>(
          (resolve, reject) => {
            let opened = fromShelf;
            let ms = 0;
            let waitFrameMs: number | undefined;
            const observer = frames
              ? new PerformanceObserver((list) => {
                  for (const entry of list.getEntries()) {
                    if (entry.name !== "text-paint") continue;
                    const { identifier, presentationTime, intersectionRect } =
                      entry as PerformanceEntry & {
                        identifier: string;
                        presentationTime?: number;
                        intersectionRect: DOMRectReadOnly;
                      };
                    if (
                      !presentationTime ||
                      !intersectionRect.width ||
                      !intersectionRect.height
                    )
                      continue;
                    const elapsed = Math.round(presentationTime - start);
                    if (identifier === "cover-wait") waitFrameMs ??= elapsed;
                    if (identifier === "first-word") {
                      observer?.disconnect();
                      window.clearTimeout(timeout);
                      resolve({ ms, waitFrameMs, wordFrameMs: elapsed });
                    }
                  }
                })
              : null;
            observer?.observe({ type: "element" });
            const watch = new MutationObserver(() => {
              if (frames && fromShelf) {
                document
                  .querySelector('[data-testid="cover-quiet-loading"]')
                  ?.setAttribute("elementtiming", "cover-wait");
              }
              if (!opened) {
                const open = document.querySelector<HTMLButtonElement>(
                  'button[aria-label="Đọc thử không cần micro"]',
                );
                if (open && !open.disabled) {
                  opened = true;
                  open.click();
                }
              }
              const word = document.querySelector(
                '[data-quiet-reader] article [data-word-id][aria-label="Bé"]',
              );
              if (!word) return;
              ms = Math.round(performance.now() - start);
              watch.disconnect();
              if (frames) {
                word.setAttribute("elementtiming", "first-word");
                return;
              }
              window.clearTimeout(timeout);
              resolve({ ms });
            });
            const timeout = window.setTimeout(() => {
              watch.disconnect();
              observer?.disconnect();
              reject(
                new Error(
                  ms
                    ? "No presentation timestamp for visible text"
                    : "No verified text after opening the book",
                ),
              );
            }, 20_000);
            watch.observe(document.body, {
              childList: true,
              subtree: true,
              characterData: true,
            });
            const start = performance.now();
            (element as HTMLElement).click();
          },
        ),
      { fromShelf: direct, frames: measureFrames },
    );
    await expect(page.getByTestId("quiet-reading")).toBeVisible();
    expect(
      calls.filter((url) =>
        url.endsWith(direct ? "/quiet-start" : "/offline-pack"),
      ),
    ).toHaveLength(1);
    if (direct) expect(calls).toHaveLength(1);
    results.push({ direct, ...timing, requests: calls.length });
  }
  console.log(
    "quiet-cover-ms",
    JSON.stringify({
      project: testInfo.project.name,
      delayMs,
      covers: catalog.length,
      cpuRate: slowShelf ? 4 : 1,
      warmup: results.slice(0, 2),
      results: results.slice(2),
    }),
  );
});
