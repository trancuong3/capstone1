import { createHash, randomUUID } from "node:crypto";
import { expect, test, type Page, type Locator } from "@playwright/test";
import { ids, installApiFixture, PLAYWRIGHT_ORIGIN } from "./real-data-fixture";
import { scanWords } from "../fixtures/scan-words";

const lines = [
  "Mùa hè, cả nhà về quê ngoại.",
  "Ngoài sân, cây bưởi trĩu quả.",
  "Những chiếc lá đung đưa trong gió.",
  "Mẹ rủ bé ra thăm vườn.",
  "Mùi hoa bưởi thơm dịu.",
  "Đàn ong bay về tổ.",
  "Bé lắng nghe chim hót.",
  "Nắng đã lên cao rồi.",
];
const reviewPath = "/reading/scan-page-ocr/jobs";
const headers = {
  "access-control-allow-origin": PLAYWRIGHT_ORIGIN,
  "access-control-allow-headers":
    "authorization,content-type,accept,idempotency-key,x-idempotency-key",
  "access-control-allow-methods": "GET,POST,OPTIONS",
};

// Only the isolated mock server can return a synthetic library match. No
// browser flag, filename or client-side assertion can enable the reader.
function reviewedJob(text: string, held = false) {
  const id = randomUUID();
  const date = "2026-12-01T01:12:30Z";
  const words = held ? [] : scanWords(text);
  return {
    job_id: id,
    child_id: ids.child,
    worker_online: true,
    status: "SUCCEEDED",
    created_at: date,
    updated_at: date,
    file_name: "trang-thu.jpg",
    result: {
      scan_job_id: id,
      request_id: "paper-replay",
      status: "SUCCEEDED",
      review_status: held ? "REVIEW_REQUIRED" : "VERIFIED_IMAGE",
      ocr_text: held ? "" : text,
      word_count: words.length,
      words,
      matched: !held,
      matched_book_id: held ? null : ids.book,
      match_confidence: held ? 0 : 1,
      matched_page: held
        ? null
        : {
            page_id: ids.page,
            page_revision_id: ids.revision,
            page_number: 1,
            width: 840,
            height: 900,
            confidence: 1,
            words,
          },
      message: "Kết quả kiểm tra trang mẫu.",
      provenance: {
        engine: "mock",
        device: "cpu",
        engine_statuses: {},
        cloud_ocr_used: false,
        elapsed_ms: 45,
      },
    },
  };
}

async function mockReviewedPage(page: Page, text = lines.join("\n")) {
  await page.route("**" + reviewPath, async (route) => {
    const request = route.request();
    if (request.method() === "OPTIONS")
      return route.fulfill({ status: 204, headers });
    if (request.method() !== "POST") return route.fallback();
    const body = request.postDataBuffer();
    const bad = !body?.includes(Buffer.from([255, 216, 255]));
    await route.fulfill({ status: 202, headers, json: reviewedJob(text, bad) });
  });
}

// Draw the inputs in the test browser. No device permission or family images.
async function pageFile(
  page: Page,
  columns = false,
  angle = 3.5,
  scale = 1,
  colorRows = false,
  mimeType = "image/jpeg",
) {
  const encoded = await page.evaluate(
    ({ columns, angle, scale, colorRows, lines, mimeType }) => {
      const paper = document.createElement("canvas");
      paper.width = 840 * scale;
      paper.height = 900 * scale;
      const c = paper.getContext("2d")!;
      c.scale(scale, scale);
      c.fillStyle = "#fffdf3";
      c.fillRect(0, 0, 840, 900);
      c.translate(420, 450);
      c.rotate((angle * Math.PI) / 180);
      c.translate(-420, -450);
      c.font = "38px Arial, sans-serif";
      c.fillStyle = "#163932";
      lines.forEach((line, i) => {
        if (colorRows) c.fillStyle = ["#b00912", "#02721b", "#0917b8"][i % 3];
        if (columns) {
          c.fillStyle = "#214d4c";
          c.fillText("Gió qua đồi.", 56, 120 + i * 94, 275);
          c.fillStyle = "#a93125";
          c.fillText("Mây bay xa.", 499, 120 + i * 94, 271);
        } else c.fillText(line, 64, 120 + i * 94, 710);
      });
      const url = paper.toDataURL(mimeType, 0.91);
      if (!url.startsWith("data:" + mimeType + ";"))
        throw new Error("Requested image encoder unavailable");
      return url.split(",")[1];
    },
    { columns, angle, scale, colorRows, lines, mimeType },
  );
  return {
    name:
      "trang-thu." + (mimeType === "image/jpeg" ? "jpg" : mimeType.slice(6)),
    mimeType,
    buffer: Buffer.from(encoded, "base64"),
  };
}

async function prepare(
  page: Page,
  restoredJob?: ReturnType<typeof reviewedJob>,
) {
  const api = await installApiFixture(page);
  api.previewStatus = 200;
  if (restoredJob) {
    await page.addInitScript(({ key, id }) => sessionStorage.setItem(key, id), {
      key: `viread:book-scanner:last-job-id:${ids.parent}:${ids.child}:`,
      id: restoredJob.job_id,
    });
    await page.route(`**${reviewPath}/${restoredJob.job_id}`, (route) => {
      if (route.request().method() === "OPTIONS")
        return route.fulfill({ status: 204, headers });
      if (route.request().method() !== "GET") return route.fallback();
      return route.fulfill({ headers, json: restoredJob });
    });
  }
  await page.addInitScript(
    ({ parent, child }) => {
      sessionStorage.setItem(`viread:selected-child:${parent}`, child);
      Object.assign(window, { __mediaAttempts: 0 });
      Object.defineProperty(navigator.mediaDevices, "getUserMedia", {
        configurable: true,
        value: async () => {
          (window as unknown as { __mediaAttempts: number }).__mediaAttempts++;
          throw Error("Real sensors are disabled in this test");
        },
      });
    },
    { parent: ids.parent, child: ids.child },
  );
  const uploads: string[] = [];
  page.on("request", (r) => {
    if (
      ["POST", "PUT", "PATCH"].includes(r.method()) &&
      (r.url().includes("scan-page-ocr") ||
        r.url().includes("match-page") ||
        /multipart|image\/|octet-stream/i.test(
          r.headers()["content-type"] ?? "",
        ))
    )
      uploads.push(new URL(r.url()).pathname);
  });
  await page.goto(`/book-scanner?childId=${ids.child}`);
  await expect(page.getByTestId("local-ocr-file-input")).toBeAttached();
  await expect(page.getByTestId("paper-local-photo")).toHaveCount(0);
  await expect(page.getByTestId("paper-scan-open")).toHaveCount(0);
  return { api, uploads };
}

async function drag(page: Page, target: Locator, vertical = false) {
  const rect = (await target.boundingBox())!;
  const x = Math.round(rect.x + rect.width * 0.78);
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
          { x: x - (vertical ? 1 : 16) * i, y: y - (vertical ? 12 : 1) * i },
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

async function chooseArea(page: Page, x: number, y: number) {
  const button = page.getByRole("button", { name: "Chọn vị trí trên trang" });
  const rect = (await button.boundingBox())!;
  await button.click({ position: { x: rect.width * x, y: rect.height * y } });
}

for (const change of ["same", "accent", "revision", "withdrawn"] as const) {
  test(`one tap rechecks only the scanned page before opening the book · ${change}`, async ({
    page,
  }, info) => {
    if (info.project.name === "mobile")
      await page.setViewportSize({ width: 320, height: 640 });
    const { uploads } = await prepare(page);
    const original = ["Bé đọc sách.", ...lines].join("\n");
    await mockReviewedPage(page, original);
    let lookups = 0;
    await page.route(
      `**/reading/books/${ids.book}/offline-pack?*`,
      async (route) => {
        if (route.request().method() === "OPTIONS")
          return route.fulfill({ status: 204, headers });
        expect(route.request().method()).toBe("GET");
        expect(
          Object.fromEntries(new URL(route.request().url()).searchParams),
        ).toEqual({
          page_id: ids.page,
          page_revision_id: ids.revision,
          text_only: "true",
        });
        lookups++;
        if (change === "withdrawn")
          return route.fulfill({
            status: 409,
            headers,
            json: { detail: "No longer available" },
          });
        const text =
          change === "accent" ? original.replace("đọc", "dọc") : original;
        return route.fulfill({
          headers,
          json: {
            pack_version: 3,
            generated_at: "2026-12-20",
            book: {
              book_id: ids.book,
              title: "Trang của bé",
              min_grade: 1,
              max_grade: 3,
              visibility_scope: "PARENT_PRIVATE",
              page_count: 1,
            },
            pages: [
              {
                page_id: ids.page,
                page_number: 1,
                page_revision_id:
                  change === "revision" ? randomUUID() : ids.revision,
                text,
                words: scanWords(text),
                width: 600,
                height: 800,
                confidence: null,
              },
            ],
          },
        });
      },
    );
    await page
      .getByTestId("local-ocr-file-input")
      .setInputFiles(await pageFile(page));
    const open = page.getByRole("button", {
      name: "Đọc trang 1",
      exact: true,
    });
    await expect(open).toBeVisible();
    await expect(open).toBeInViewport({ ratio: 1 });
    expect((await open.boundingBox())!.height).toBeGreaterThanOrEqual(48);
    expect((await open.boundingBox())!.y).toBeLessThan(
      (await page.getByTestId("local-ocr-text").boundingBox())!.y,
    );
    if (change === "same")
      await page.screenshot({ path: info.outputPath("matched-page.png") });
    expect(lookups).toBe(0);
    await open.click();
    const reader = page.getByTestId("quiet-reading");
    if (change === "same") {
      await expect(
        reader.getByRole("button", { name: "đọc", exact: true }),
      ).toBeVisible();
      await expect(reader.getByText("Trang của bé")).toBeVisible();
      await expect(reader.getByText("Trang 1", { exact: true })).toBeVisible();
      await expect(
        reader.getByRole("button", { name: "Đọc dễ hơn" }),
      ).toBeVisible();
      await page.screenshot({ path: info.outputPath("matched-reader.png") });
      await page.keyboard.press("Escape");
      await expect(open).toBeFocused();
    } else {
      await expect(page.getByRole("dialog").getByRole("alert")).toBeVisible();
      await expect(reader).toHaveCount(0);
      await expect(
        page.getByText("Bé dọc sách.", { exact: false }),
      ).toHaveCount(0);
      await page.keyboard.press("Escape");
      await expect(page.getByTestId("scan-held")).toBeVisible();
      await expect(page.getByTestId("local-ocr-text")).toHaveCount(0);
    }
    expect(lookups).toBe(1);
    expect(uploads).toEqual([reviewPath]);
    expect(
      await page.evaluate(() => Reflect.get(window, "__mediaAttempts")),
    ).toBe(0);
    await expect(page).toHaveURL(/\/book-scanner/);
  });
}

for (const trigger of ["reconnect", "Android focus"] as const) {
  test(`a withdrawn scan match removes the paper guide and transcript on ${trigger}`, async ({
    page,
  }) => {
    const { api, uploads } = await prepare(page);
    await mockReviewedPage(page);
    await page
      .getByTestId("local-ocr-file-input")
      .setInputFiles(await pageFile(page));
    await page.getByTestId("paper-scan-open").click();
    await expect(page.getByTestId("paper-view")).toHaveAttribute(
      "data-lines",
      "8",
    );
    api.previewStatus = 404;
    const checked = page.waitForResponse(
      (r) =>
        new URL(r.url()).pathname === `/books/catalog/${ids.book}/preview` &&
        r.request().method() === "GET" &&
        r.status() === 404,
    );
    await page.evaluate((source) => {
      if (source === "reconnect") {
        window.dispatchEvent(new Event("online"));
      } else {
        // Installed WebViews may only send background, then regain focus.
        document.dispatchEvent(new Event("viread:android-background"));
        window.dispatchEvent(new Event("focus"));
      }
    }, trigger);
    await checked;
    await expect(page.getByTestId("scan-held")).toBeVisible();
    for (const id of [
      "paper-strip",
      "paper-dialog",
      "paper-scan-open",
      "local-ocr-text",
    ])
      await expect(page.getByTestId(id)).toHaveCount(0);
    await expect(page.getByText(lines[0], { exact: false })).toHaveCount(0);
    await expect(page.getByTestId("continue-reviewed-reading")).toBeVisible();
    expect(uploads).toEqual([reviewPath]);
  });
}

test("paper guide opens only an exact reviewed match, keeps the line and releases pixels", async ({
  page,
}, info) => {
  const { uploads } = await prepare(page);
  const mobile = info.project.name === "mobile";
  if (mobile) await page.setViewportSize({ width: 320, height: 660 });
  await expect(
    page.getByRole("button", { name: "Mở Trợ lý ViRead", exact: true }),
  ).toBeVisible();
  await expect(page.getByTestId("viread-assistant-launcher-wrap")).toBeHidden();
  const scan = page.getByRole("button", {
    name: "Bật camera để quét",
    exact: true,
  });
  await expect(scan).toBeVisible();
  await expect
    .poll(() =>
      scan.evaluate((node) => {
        const r = node.getBoundingClientRect();
        const bottom = document.elementFromPoint(
          r.x + r.width / 2,
          r.bottom - 3,
        );
        return r.height >= 56 && !!bottom && node.contains(bottom);
      }),
    )
    .toBe(true);
  await page.screenshot({ path: info.outputPath("paper-entry.png") });
  await mockReviewedPage(page);
  const select = page.getByRole("button", {
    name: "Chọn ảnh trang sách",
    exact: true,
  });
  const view = page.getByTestId("paper-view");
  const strip = page.getByTestId("paper-strip");
  const source = await pageFile(page);
  const picker = page.waitForEvent("filechooser");
  await select.click();
  await (await picker).setFiles(source);
  const open = page.getByTestId("paper-scan-open");
  await open.click();
  await expect(view).toHaveAttribute("data-lines", "8");
  await expect(view).toHaveAttribute("data-mode", "lines");
  await expect(view).toHaveAttribute("data-index", "0");
  await expect(page.getByRole("button", { name: "Dòng trước" })).toBeDisabled();
  await expect
    .poll(() => strip.evaluate((e) => (e as HTMLCanvasElement).width))
    .toBeGreaterThan(90);
  await page.screenshot({ path: info.outputPath("paper-first.png") });
  await page.keyboard.press("ArrowDown");
  await expect(view).toHaveAttribute("data-index", "1");
  await page.getByRole("button", { name: "Phóng to", exact: true }).click();
  await expect(view).toHaveAttribute("data-index", "1");
  if (mobile) {
    await drag(page, page.getByTestId("paper-window"));
    await expect(view).toHaveAttribute("data-index", "2");
    await drag(page, page.getByTestId("paper-window"), true);
    await expect(view).toHaveAttribute("data-index", "2");
  }
  await chooseArea(page, 0.48, 0.74);
  await expect(view).toHaveAttribute("data-index", "6");
  await page.getByRole("button", { name: "Dòng tiếp", exact: true }).click();
  await expect(page.getByRole("button", { name: "Hết trang" })).toBeDisabled();
  await expect
    .poll(() =>
      page
        .getByTestId("paper-dialog")
        .evaluate((el) => el.scrollWidth - el.clientWidth),
    )
    .toBeLessThanOrEqual(1);
  await page.getByRole("button", { name: "Tự chọn chỗ" }).click();
  await expect(view).toHaveAttribute("data-mode", "manual");
  await page.getByRole("button", { name: "Bám theo dòng" }).click();
  await expect(view).toHaveAttribute("data-index", "7");
  const oldSurface = await strip.elementHandle();
  await page.keyboard.press("Escape");
  await expect(view).toHaveCount(0);
  await expect(open).toBeFocused();
  expect(
    await oldSurface?.evaluate((el) => (el as HTMLCanvasElement).width),
  ).toBe(0);
  await oldSurface?.dispose();
  expect(uploads).toEqual([reviewPath]);
  expect(
    await page.evaluate(() => Reflect.get(window, "__mediaAttempts")),
  ).toBe(0);
});

test("a two-column page follows the chosen column and closes on background", async ({
  page,
}, info) => {
  const { uploads } = await prepare(page);
  await mockReviewedPage(
    page,
    Array(8).fill("Gió qua đồi. Mây bay xa.").join("\n"),
  );
  const picker = page.waitForEvent("filechooser");
  await page
    .getByRole("button", { name: "Chụp bằng Camera máy", exact: true })
    .click();
  const chooser = await picker;
  expect(await chooser.element().getAttribute("capture")).toBe("environment");
  await chooser.setFiles(await pageFile(page, true, 0));
  await page.getByTestId("paper-scan-open").click();
  const view = page.getByTestId("paper-view");
  await expect(view).toHaveAttribute("data-mode", "manual");
  const strip = page.getByTestId("paper-window");
  await chooseArea(page, 0.88, 0.32);
  await expect
    .poll(() => strip.evaluate((e) => e.scrollLeft))
    .toBeGreaterThan(20);
  await page.getByRole("button", { name: "Phóng to", exact: true }).click();
  await expect
    .poll(() => strip.evaluate((e) => e.scrollLeft / e.clientWidth))
    .toBeGreaterThan(0.6);
  await page.getByRole("button", { name: "Dòng tiếp", exact: true }).click();
  await expect
    .poll(() => strip.evaluate((e) => e.scrollLeft / e.clientWidth))
    .toBeGreaterThan(0.6);
  // A fixed-height strip cut the last accents and descenders in the second column.
  await expect
    .poll(() =>
      page.getByTestId("paper-strip").evaluate((node) => {
        const canvas = node as HTMLCanvasElement;
        const ctx = canvas.getContext("2d", { willReadFrequently: true })!;
        return [0, 1, canvas.height - 2, canvas.height - 1].every((y) => {
          const row = ctx.getImageData(0, y, canvas.width, 1).data;
          for (let i = 0; i < row.length; i += 4)
            if (row[i + 1] < 160) return false;
          return true;
        });
      }),
    )
    .toBe(true);
  await page.screenshot({ path: info.outputPath("paper-column.png") });
  await chooseArea(page, 0.08, 0.32);
  await expect.poll(() => strip.evaluate((e) => e.scrollLeft)).toBeLessThan(5);
  await page.evaluate(() =>
    document.dispatchEvent(new Event("viread:android-background")),
  );
  await expect(view).toHaveCount(0);
  await expect(page.getByTestId("native-camera-ocr-input")).toHaveValue("");
  expect(uploads).toEqual([reviewPath]);
});

for (const [hint, message] of [
  ["RETAKE_WITH_MARGIN", "Chữ sát mép ảnh"],
  ["RETAKE_CLEAR_PRINT", "chạm vào chữ để lấy nét"],
] as const) {
  test(`a held page stays hidden and a single retake sends a new page for review (${hint})`, async ({
    page,
  }) => {
    const { uploads } = await prepare(page);
    let attempt = 0;
    await page.route("**" + reviewPath, async (route) => {
      if (route.request().method() === "OPTIONS")
        return route.fulfill({ status: 204, headers });
      if (route.request().method() !== "POST") return route.fallback();
      const held = ++attempt === 1;
      const job = reviewedJob(lines.join("\n"), held);
      return route.fulfill({
        status: 202,
        headers,
        json: held
          ? {
              ...job,
              result: { ...job.result, review_hint: hint },
            }
          : job,
      });
    });

    await page
      .getByTestId("local-ocr-file-input")
      .setInputFiles(await pageFile(page));
    const hold = page.getByTestId("scan-held");
    await expect(hold).toContainText(message);
    await expect(page.getByTestId("paper-scan-open")).toHaveCount(0);
    await expect(page.getByText(lines[0], { exact: false })).toHaveCount(0);
    await expect(page.getByTestId("scanner-inline-ocr-textarea")).toHaveCount(
      0,
    );
    await expect(page.getByTestId("continue-reviewed-reading")).toBeVisible();
    const chooser = page.waitForEvent("filechooser");
    await page
      .getByRole("button", { name: "Chụp lại cả trang", exact: true })
      .click();
    const picker = await chooser;
    expect(await picker.element().getAttribute("capture")).toBe("environment");
    await expect(hold).toBeVisible();
    await picker.setFiles(await pageFile(page, false, 0));
    await expect(page.getByTestId("paper-scan-open")).toBeVisible();
    await expect(hold).toHaveCount(0);
    expect(uploads).toEqual([reviewPath, reviewPath]);
    expect(
      await page.evaluate(() => Reflect.get(window, "__mediaAttempts")),
    ).toBe(0);
  });
}

test("an interrupted edit retries the same text and file without restarting OCR", async ({
  page,
}, testInfo) => {
  const { uploads } = await prepare(page);
  const job = reviewedJob(lines.join("\n"));
  const editPath = `${reviewPath}/${job.job_id}/review`;
  const correction = "Nắng đã lên cao rồi!";
  const photo = await pageFile(page);
  const source = {
    ...job.result,
    review_status: "APPROVED",
    matched: false,
    matched_book_id: null,
    match_confidence: 0,
    matched_page: null,
  };
  const attempts: boolean[] = [];
  await page.route("**" + reviewPath, async (route) => {
    if (route.request().method() === "OPTIONS")
      return route.fulfill({ status: 204, headers });
    if (route.request().method() !== "POST") return route.fallback();
    return route.fulfill({
      status: 202,
      headers,
      json: { ...job, result: source },
    });
  });
  await page.route("**" + editPath, async (route) => {
    if (route.request().method() === "OPTIONS")
      return route.fulfill({ status: 204, headers });
    if (route.request().method() !== "POST") return route.fallback();
    const body = route.request().postDataBuffer();
    attempts.push(
      Boolean(
        body?.includes(photo.buffer) && body.includes(Buffer.from(correction)),
      ),
    );
    const retry = attempts.length === 2;
    const words = retry ? scanWords(correction) : [];
    return route.fulfill({
      headers,
      json: {
        ...source,
        review_status: retry ? "APPROVED" : "UNAVAILABLE",
        ocr_text: retry ? correction : "",
        word_count: words.length,
        words,
      },
    });
  });
  await page.getByTestId("local-ocr-file-input").setInputFiles(photo);
  await page.getByTestId("scanner-quick-edit-ocr-btn").click();
  const editor = page.getByTestId("scanner-inline-ocr-textarea");
  const overLimit = "bé ".repeat(1249) + "bé.!";
  await editor.fill(overLimit);
  await expect(editor).toHaveValue(overLimit);
  await expect(editor).toHaveAccessibleDescription(/Bản sửa quá dài/);
  await expect(page.getByTestId("scanner-recheck")).toBeDisabled();
  expect(attempts).toEqual([]);
  await editor.fill(correction);
  await expect(page.getByText(/Bản sửa quá dài/)).toHaveCount(0);
  await page.getByTestId("scanner-recheck").click();
  const retry = page.getByRole("button", {
    name: "Kiểm tra lại với AI",
    exact: true,
  });
  await expect(retry).toBeVisible();
  await expect(page.getByTestId("local-ocr-result")).toContainText(
    "Bản sửa vẫn ở tab này",
  );
  await expect(page.getByTestId("local-ocr-text")).toHaveCount(0);
  await expect(page.getByTestId("instant-scan-readalong-cta")).toHaveCount(0);
  await expect(page.getByTestId("save-scan-to-my-books-cta")).toHaveCount(0);
  await expect(page.getByTestId("continue-reviewed-reading")).toBeVisible();
  await page
    .getByTestId("local-ocr-result")
    .screenshot({ path: testInfo.outputPath("retry.png") });
  await retry.click();
  await expect(page.getByTestId("local-ocr-text")).toHaveText(correction);
  await expect(page.getByTestId("instant-scan-readalong-cta")).toBeVisible();
  expect(uploads).toEqual([reviewPath, editPath, editPath]);
  expect(attempts).toEqual([true, true]);
});

test("a conflicting parent edit links to the current job without repeating OCR", async ({
  page,
}) => {
  const { uploads } = await prepare(page);
  const job = reviewedJob(lines.join("\n"));
  const statusPath = `${reviewPath}/${job.job_id}`;
  const editPath = `${statusPath}/review`;
  const held = reviewedJob("", true).result;
  Object.assign(job.result, {
    review_status: "APPROVED",
    matched: false,
    matched_book_id: null,
    match_confidence: 0,
    matched_page: null,
  });
  await page.route("**" + reviewPath, (route) => {
    if (route.request().method() === "OPTIONS")
      return route.fulfill({ status: 204, headers });
    if (route.request().method() !== "POST") return route.fallback();
    return route.fulfill({ status: 202, headers, json: job });
  });
  await page.route("**" + editPath, (route) =>
    route.request().method() === "OPTIONS"
      ? route.fulfill({ status: 204, headers })
      : route.fulfill({
          status: 409,
          headers,
          json: { detail: "test conflict" },
        }),
  );
  await page.route("**" + statusPath, (route) =>
    route.request().method() === "OPTIONS"
      ? route.fulfill({ status: 204, headers })
      : route.fulfill({
          headers,
          json: {
            ...job,
            result: {
              ...held,
              scan_job_id: job.job_id,
              review_hint: "RETAKE_WITH_MARGIN",
            },
          },
        }),
  );
  await page
    .getByTestId("local-ocr-file-input")
    .setInputFiles(await pageFile(page));
  await page.getByTestId("scanner-quick-edit-ocr-btn").click();
  await page
    .getByTestId("scanner-inline-ocr-textarea")
    .fill("Bé đang đọc sách.");
  await page.getByTestId("scanner-recheck").click();
  const current = page.getByRole("link", { name: "Xem kết quả quét" });
  await expect(current).toHaveAttribute(
    "href",
    `/studio/tasks?scanId=${job.job_id}`,
  );
  await expect(page.getByTestId("instant-scan-readalong-cta")).toHaveCount(0);
  await expect(page.getByTestId("local-ocr-text")).toHaveCount(0);
  await expect(
    page.getByText("Kiểm tra lại với AI", { exact: true }),
  ).toHaveCount(0);
  const refreshedJob = page.waitForResponse(
    (response) =>
      response.request().method() === "GET" &&
      new URL(response.url()).pathname === statusPath,
  );
  await current.click();
  await page.waitForURL(`**/studio/tasks?scanId=${job.job_id}`);
  expect((await refreshedJob).ok()).toBe(true);
  await expect(page.getByText(/Chữ sát mép ảnh/)).toBeVisible();
  await expect(page.getByTestId("scan-task-text")).toHaveCount(0);
  await expect(page.getByText("Bé đang đọc sách.")).toHaveCount(0);
  expect(uploads).toEqual([reviewPath, editPath]);
});

test("stopping a parent edit keeps both versions hidden even when the AI finishes late", async ({
  page,
}) => {
  const { uploads } = await prepare(page);
  const job = reviewedJob(lines.join("\n"));
  const editPath = `${reviewPath}/${job.job_id}/review`;
  const changed = "Bé ngắm hoa trong vườn.";
  const stop = page.getByRole("button", { name: "Dừng chờ" });
  Object.assign(job.result, {
    review_status: "APPROVED",
    matched: false,
    matched_book_id: null,
    match_confidence: 0,
    matched_page: null,
  });
  const late = Promise.withResolvers<void>();
  const submitted = Promise.withResolvers<void>();
  await page.route("**" + reviewPath, async (route) => {
    if (route.request().method() === "OPTIONS")
      return route.fulfill({ status: 204, headers });
    if (route.request().method() !== "POST") return route.fallback();
    await route.fulfill({ status: 202, headers, json: job });
  });
  await page.route("**" + editPath, async (route) => {
    if (route.request().method() === "OPTIONS")
      return route.fulfill({ status: 204, headers });
    if (route.request().method() !== "POST") return route.fallback();
    submitted.resolve();
    await late.promise;
    await route.fulfill({
      headers,
      json: {
        ...job.result,
        ocr_text: changed,
        words: scanWords(changed),
        word_count: scanWords(changed).length,
      },
    });
  });
  await page
    .getByTestId("local-ocr-file-input")
    .setInputFiles(await pageFile(page));
  const read = page.getByTestId("instant-scan-readalong-cta");
  await expect(read).toBeVisible();
  const reader = await page.context().newPage();
  const sibling = await prepare(reader, job);
  const resume = reader.getByTestId("instant-scan-readalong-cta");
  await expect(resume).toBeVisible();
  await resume.click();
  await expect(reader.getByTestId("reviewed-reading-dialog")).toBeVisible();
  await page.getByTestId("scanner-quick-edit-ocr-btn").click();
  await page.getByTestId("scanner-inline-ocr-textarea").fill(changed);
  try {
    await page.getByTestId("scanner-recheck").click();
    await submitted.promise;
    await expect(read).toHaveCount(0);
    await expect(stop).toBeVisible();
    await expect(reader.getByTestId("reviewed-reading-dialog")).toHaveCount(0);
    await expect(reader.getByTestId("scan-held")).toBeVisible();
    await expect(reader.getByTestId("local-ocr-text")).toHaveCount(0);
    expect(sibling.uploads).toEqual([]);
    await stop.click();
    await expect(page.getByTestId("scan-held")).toBeVisible();
  } finally {
    late.resolve();
    await reader.close();
  }
  await expect(page.getByTestId("continue-reviewed-reading")).toBeVisible();
  for (const name of [
    "instant-scan-readalong-cta",
    "scanner-inline-ocr-textarea",
    "save-scan-to-my-books-cta",
    "paper-scan-open",
  ])
    await expect(page.getByTestId(name)).toHaveCount(0);
  await expect(page.getByText(lines[0], { exact: false })).toHaveCount(0);
  await expect(page.getByText(changed, { exact: false })).toHaveCount(0);
  expect(uploads).toEqual([reviewPath, editPath]);
});

test("unreadable files can be replaced and absence of a worker still permits reading", async ({
  page,
}) => {
  const { uploads } = await prepare(page);
  await mockReviewedPage(page);
  const input = page.getByTestId("local-ocr-file-input");
  await input.setInputFiles({
    name: "bad.jpg",
    mimeType: "image/jpeg",
    buffer: Buffer.from("<svg xmlns='http://www.w3.org/2000/svg'/>"),
  });
  await expect(
    page.getByRole("alert").filter({ hasText: "Chưa quét được trang sách" }),
  ).toBeVisible();
  // A mislabeled SVG is rejected before a scan job or decoder can use it.
  expect(uploads).toEqual([]);
  await expect(page.getByTestId("paper-dialog")).toHaveCount(0);
  await expect(page.getByTestId("paper-scan-open")).toHaveCount(0);
  await page.evaluate(() =>
    Object.defineProperty(window, "Worker", {
      configurable: true,
      value: undefined,
    }),
  );
  await input.setInputFiles(await pageFile(page, false, 0, 3));
  await page.getByTestId("paper-scan-open").click();
  await expect(page.getByTestId("paper-view")).toHaveAttribute(
    "data-mode",
    "manual",
  );
  await page.evaluate(() => window.dispatchEvent(new Event("pagehide")));
  await expect(page.getByTestId("paper-view")).toHaveCount(0);
  expect(uploads).toEqual([reviewPath]);
});

test("a large compressed page is rotated in a local worker and sent once without private metadata", async ({
  page,
}) => {
  await checkLargeScanUpload(page, "image/jpeg");
});

for (const mime of ["image/png", "image/webp"]) {
  test(`a transparent ${mime} cannot be flattened into a reviewed JPEG or uploaded twice`, async ({
    page,
  }) => {
    const { uploads } = await prepare(page);
    const encoded = await page.evaluate((type) => {
      const canvas = document.createElement("canvas");
      canvas.width = 2501;
      canvas.height = 1001;
      const ctx = canvas.getContext("2d")!;
      ctx.fillStyle = "#fff";
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.fillStyle = "#202020";
      ctx.font = "48px sans-serif";
      ctx.fillText("Bé vẽ một bông hoa.", 100, 120);
      // The last source pixel is lost if the image is resized first.
      ctx.clearRect(2500, 1000, 1, 1);
      const data = canvas.toDataURL(type, 0.9);
      if (!data.startsWith("data:" + type + ";"))
        throw Error("Encoder unavailable");
      return data.split(",")[1];
    }, mime);
    await page.getByTestId("local-ocr-file-input").setInputFiles({
      name: "test." + mime.slice(6),
      mimeType: mime,
      buffer: Buffer.from(encoded, "base64"),
    });
    await expect(
      page.getByText(/một ảnh tĩnh.*không trong suốt/i),
    ).toBeVisible();
    await expect(page.getByTestId("local-ocr-text")).toHaveCount(0);
    await expect(page.getByTestId("continue-reviewed-reading")).toBeVisible();
    await expect(
      page.getByRole("button", { name: /Thử lại với ảnh này/ }),
    ).toHaveCount(0);
    expect(uploads).toEqual([]);
    expect(
      await page.evaluate(() => Reflect.get(window, "__mediaAttempts")),
    ).toBe(0);
  });

  test(`a large compressed ${mime} screenshot is prepared in a local worker and submitted once`, async ({
    page,
  }) => {
    await checkLargeScanUpload(page, mime);
  });
}

async function checkLargeScanUpload(page: Page, mime: string) {
  const { uploads } = await prepare(page);
  await page.evaluate(() => {
    const NativeWorker = window.Worker;
    window.Worker = class extends NativeWorker {
      constructor(url: URL | string, options?: WorkerOptions) {
        super(url, options);
        if (options?.name !== "prepare-book-photo") return;
        this.addEventListener("message", async ({ data }) => {
          if (!(data?.file instanceof File)) return;
          const hash = await crypto.subtle.digest(
            "SHA-256",
            await data.file.arrayBuffer(),
          );
          Object.assign(window, {
            __scanResult: {
              sameOrigin:
                new URL(String(url), location.href).origin === location.origin,
              orientation: data.exifOrientation,
              width: data.width,
              height: data.height,
              sha: Array.from(new Uint8Array(hash), (n) =>
                n.toString(16).padStart(2, "0"),
              ).join(""),
            },
          });
        });
      }
    };
  });
  const file = await pageFile(page, false, 0, 3, false, mime);
  const exif = Buffer.from([
    255, 225, 0, 34, 69, 120, 105, 102, 0, 0, 73, 73, 42, 0, 8, 0, 0, 0, 1, 0,
    18, 1, 3, 0, 1, 0, 0, 0, 6, 0, 0, 0, 0, 0, 0, 0,
  ]);
  const note = Buffer.from("ViRead simulated private comment");
  if (mime === "image/jpeg")
    file.buffer = Buffer.concat([
      file.buffer.subarray(0, 2),
      exif,
      Buffer.from([255, 254, 0, note.length + 2]),
      note,
      file.buffer.subarray(2),
    ]);
  // A lightly compressed synthetic document can be under 1 MB.
  expect(file.buffer.byteLength).toBeLessThan(1024 * 1024);
  const received = page.waitForRequest(
    (r) =>
      r.method() === "POST" && r.url().includes("/reading/scan-page-ocr/jobs"),
  );
  await page.route("**/reading/scan-page-ocr/jobs", async (route) => {
    const method = route.request().method();
    if (method !== "OPTIONS" && method !== "POST") return route.fallback();
    await route.fulfill({
      status: method === "OPTIONS" ? 204 : 422,
      headers: {
        "access-control-allow-origin": PLAYWRIGHT_ORIGIN,
        "access-control-allow-headers":
          "authorization,content-type,accept,idempotency-key,x-idempotency-key",
        "access-control-allow-methods": "GET,POST,OPTIONS",
      },
    });
  });
  await page.getByTestId("local-ocr-file-input").setInputFiles(file);
  const body = (await received).postDataBuffer()!;
  expect(body.includes(note)).toBe(false);
  const first = body.indexOf(Buffer.from([255, 216]));
  const end = body.lastIndexOf(Buffer.from([255, 217]));
  expect(first).toBeGreaterThanOrEqual(0);
  expect(end).toBeGreaterThan(first);
  const sha = createHash("sha256")
    .update(body.subarray(first, end + 2))
    .digest("hex");
  await expect
    .poll(() => page.evaluate(() => Reflect.get(window, "__scanResult")))
    .toEqual({
      sameOrigin: true,
      orientation: mime === "image/jpeg" ? 6 : 1,
      width: mime === "image/jpeg" ? 2048 : 1911,
      height: mime === "image/jpeg" ? 1911 : 2048,
      sha,
    });
  expect(uploads).toEqual(["/reading/scan-page-ocr/jobs"]);
  expect(
    await page.evaluate(() => Reflect.get(window, "__mediaAttempts")),
  ).toBe(0);
}

test("dark book preview waits locally, then takes one clear shot without another tap", async ({
  page,
}) => {
  const { uploads } = await prepare(page);
  await page.route("**/reading/match-page", (route) =>
    route.fulfill({
      status: route.request().method() === "OPTIONS" ? 204 : 409,
      headers,
    }),
  );
  await page.evaluate(() => {
    const sheet = document.createElement("canvas");
    sheet.width = 640;
    sheet.height = 480;
    const ctx = sheet.getContext("2d")!;
    let bright = false;
    Reflect.set(window, "__switchOnLamp", () => {
      bright = true;
    });
    Object.defineProperty(navigator.mediaDevices, "getUserMedia", {
      configurable: true,
      value: async () => {
        const stream = sheet.captureStream(10);
        const track = stream.getVideoTracks()[0];
        Reflect.set(window, "__bookTrack", track);
        const draw = () => {
          if (track.readyState !== "live") return;
          ctx.fillStyle = bright ? "#fffdf7" : "#1e1e1e";
          ctx.fillRect(0, 0, 640, 480);
          if (bright) {
            ctx.fillStyle = "#172522";
            ctx.font = "bold 22px Arial";
            for (let n = 0; n < 6; n++)
              ctx.fillText(
                "Bé nghe bà kể chuyện bên hiên nhà.",
                84,
                100 + n * 54,
              );
          }
          requestAnimationFrame(draw);
        };
        draw();
        return stream;
      },
    });
  });
  await page
    .getByRole("button", { name: "Bật camera để quét", exact: true })
    .click();
  const guide = page.getByTestId("camera-page-guidance");
  await expect(guide).toContainText("chỗ sáng");
  await expect(
    page.getByRole("button", { name: "Chụp & Quét ngay" }),
  ).toBeEnabled();
  // Keep the book dark beyond the normal 3.5 s automatic shutter deadline.
  await expect
    .poll(() =>
      page
        .getByTestId("scanner-camera-viewport")
        .locator("video")
        .evaluate((element) => (element as HTMLVideoElement).currentTime),
    )
    .toBeGreaterThan(4);
  expect(uploads).toEqual([]);
  await page.evaluate(() => Reflect.get(window, "__switchOnLamp")());
  await expect.poll(() => uploads.length).toBe(1);
  await expect
    .poll(() =>
      page.evaluate(() => Reflect.get(window, "__bookTrack").readyState),
    )
    .toBe("ended");
  await expect(guide).toHaveCount(0);
  expect(uploads).toEqual(["/reading/match-page"]);
});

test("camera line guide shows only the verified library text and clears captured pixels", async ({
  page,
}, info) => {
  const { uploads } = await prepare(page);
  if (info.project.name === "mobile")
    await page.setViewportSize({ width: 320, height: 660 });
  const text = "Cánh đồng lúa chín vàng rực dưới nắng thu.";
  await page.route("**/reading/match-page", async (route) => {
    if (route.request().method() === "OPTIONS")
      return route.fulfill({ status: 204, headers });
    await route.fulfill({
      headers,
      json: {
        framing_valid: true,
        matched: true,
        status_code: "MATCHED",
        exact_image: true,
        review_status: "VERIFIED_LIBRARY_PAGE",
        book_id: ids.book,
        confidence: 0.96,
        message: "ViRead đã tìm thấy trang 3 trong thư viện.",
        matched_page: {
          page_id: ids.page,
          page_revision_id: ids.revision,
          page_number: 3,
          width: 600,
          height: 800,
          confidence: 0.96,
          text,
          words: scanWords(text),
        },
        spotlight_lines: [0, 1].map((line_index) => {
          const y = 0.15 + 0.18 * line_index;
          return {
            line_index,
            word_count: 1,
            text: "Dòng chưa duyệt",
            points: [
              [0.12, y],
              [0.88, y],
              [0.88, y + 0.08],
              [0.12, y + 0.08],
            ],
          };
        }),
      },
    });
  });
  await page.evaluate(() => {
    const sample = document.createElement("canvas");
    sample.width = 640;
    sample.height = 480;
    const ctx = sample.getContext("2d")!;
    Object.defineProperty(navigator.mediaDevices, "getUserMedia", {
      configurable: true,
      value: async () => {
        const stream = sample.captureStream(6);
        const track = stream.getVideoTracks()[0];
        Reflect.set(window, "__fakeBookTrack", track);
        const draw = () => {
          if (track.readyState !== "live") return;
          ctx.fillStyle = "#cb197b";
          ctx.fillRect(0, 0, 640, 480);
          requestAnimationFrame(draw);
        };
        draw();
        return stream;
      },
    });
  });
  await page
    .getByRole("button", { name: "Bật camera để quét", exact: true })
    .click();
  await page.getByTestId("toggle-spotlight-hold-btn").click();
  const viewport = page.getByTestId("scanner-camera-viewport");
  await expect
    .poll(() =>
      viewport
        .locator("video")
        .evaluate((v) => (v as HTMLVideoElement).readyState),
    )
    .toBeGreaterThanOrEqual(2);
  await page.getByRole("button", { name: "Chụp & Quét ngay" }).click();
  const lines = page.getByTestId("camera-line-spotlight-overlay");
  await expect(lines.getByText("Cánh đồng lúa chín vàng rực")).toBeVisible();
  await expect(lines.getByText("Dòng chưa duyệt")).toHaveCount(0);
  await expect(viewport.locator("img, video")).toHaveCount(0);
  expect(
    await viewport
      .locator("canvas")
      .evaluate(
        (c) => (c as HTMLCanvasElement).width * (c as HTMLCanvasElement).height,
      ),
  ).toBe(0);
  expect(
    await page.evaluate(
      () => Reflect.get(window, "__fakeBookTrack").readyState,
    ),
  ).toBe("ended");
  await expect(lines).toBeInViewport();
  expect(await lines.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(
    true,
  );
  await lines.screenshot({ path: info.outputPath("verified-line.png") });
  const prev = lines.getByRole("button", { name: "Dòng trước" });
  expect(
    await prev.evaluate((el) => {
      const label = Array.from(el.childNodes).find(
        (n) => n.nodeType === Node.TEXT_NODE,
      );
      if (!label) return 0;
      const range = document.createRange();
      range.selectNodeContents(label);
      return range.getClientRects().length;
    }),
  ).toBe(1);
  if (info.project.name === "mobile") {
    await drag(page, lines, true);
    await expect(lines.getByText("Cánh đồng lúa chín vàng rực")).toBeVisible();
    await lines.scrollIntoViewIfNeeded();
    await drag(page, lines);
  } else {
    await lines.focus();
    await page.keyboard.press("ArrowRight");
  }
  await expect(lines.getByText("dưới nắng thu.")).toBeVisible();
  await lines.press("ArrowRight");
  await expect(lines.getByText("dưới nắng thu.")).toBeVisible();
  await lines.press("ArrowLeft");
  await expect(lines.getByText("Cánh đồng lúa chín vàng rực")).toBeVisible();
  await lines.getByRole("button", { name: "Dòng tiếp" }).click();
  await expect(lines.getByText("dưới nắng thu.")).toBeVisible();
  expect(uploads).toEqual(["/reading/match-page"]);
});

for (const scenario of [
  "held",
  "camera",
  "lostReceipt",
  "secondReconnect",
  "duringReconnect",
  "replacedWhileOffline",
  "moved",
  "failed",
  "adult",
  "approved",
  "matched",
] as const) {
  const moved = scenario === "moved";
  const failed = scenario === "failed" || scenario === "adult";
  const approved = scenario === "approved" || scenario === "matched";
  const duringReconnect = scenario === "duringReconnect";
  const secondReconnect = scenario === "secondReconnect" || duringReconnect;
  const recovering =
    scenario === "lostReceipt" ||
    secondReconnect ||
    scenario === "replacedWhileOffline";
  const camera = scenario === "camera" || recovering;
  const childMode = scenario === "failed" || camera || approved;
  test(
    {
      camera:
        "one camera upload goes through full review without interrupting the last approved word",
      lostReceipt:
        "one lost camera receipt recovers after reconnect while the child keeps reading",
      secondReconnect:
        "a second reconnect recovers one camera receipt after a failed lookup without moving the reader",
      duringReconnect:
        "a network change during a pending receipt lookup keeps the approved word and retries only the lookup",
      replacedWhileOffline:
        "a lost camera receipt cannot keep a replaced reading page open on reconnect",
      approved:
        "a newly approved scan leaves the old word in focus until the child exits",
      matched:
        "a newly matched scan leaves the old word in focus until the child exits",
      failed:
        "a failed scan leaves the child on the same approved word without an extra upload",
      adult:
        "a failed scan still lets the parent return to the same reviewed page",
      moved:
        "a superseded scan position resolves one other approved page without a second tap",
      held: "pending and unreviewed scans stay closed, with a direct return to the last reviewed page",
    }[scenario],
    async ({ page }) => {
      const { uploads } = await prepare(page);
      if (childMode) {
        await page.evaluate((parent) => {
          sessionStorage.setItem("viread:child-mode-lock:" + parent, "1");
        }, ids.parent);
        await page.reload();
        await page.evaluate(() => {
          Object.assign(window, { __automaticSpeech: 0 });
          Object.defineProperty(window.speechSynthesis, "speak", {
            configurable: true,
            value: () => {
              const target = window as unknown as { __automaticSpeech: number };
              target.__automaticSpeech++;
            },
          });
        });
      }
      let resume!: () => void;
      const wait = new Promise<void>((resolve) => {
        resume = resolve;
      });
      const blocked = "Một dòng chưa được duyệt";
      const oldText = "Bé mở sách.";
      let submissionId = "";
      let receiptReads = 0;
      let reviewChecks = 0;
      const pendingLookup = Promise.withResolvers<void>();
      if (camera) {
        const held = reviewedJob(blocked, true);
        const waiting = {
          ...held,
          file_name: "private-camera.jpg",
          status: "RUNNING",
          worker_phase: "PAGE_REVIEW",
          result: null,
        };
        if (recovering) {
          // The selected page is page 4. Only change its revision for the
          // withdrawal case. Exercise the real reconnect access check.
          await page.route(
            `**/books/catalog/${ids.book}/preview`,
            async (route) => {
              if (route.request().method() === "OPTIONS")
                return route.fulfill({ status: 204, headers });
              reviewChecks++;
              return route.fulfill({
                headers,
                json: [
                  {
                    page_id: ids.page,
                    page_number: 4,
                    lifecycle_status: "ACTIVE",
                    current_verified_revision_id:
                      scenario === "replacedWhileOffline"
                        ? "66000000-0000-4000-8000-000000004321"
                        : ids.revision,
                  },
                ],
              });
            },
          );
          await page.route(
            "**/reading/scan-page-ocr/submissions/**",
            async (route) => {
              const request = route.request();
              if (request.method() === "OPTIONS")
                return route.fulfill({ status: 204, headers });
              const lookup = new URL(request.url());
              expect(request.method()).toBe("GET");
              expect(lookup.pathname).toBe(
                "/reading/scan-page-ocr/submissions/" + submissionId,
              );
              expect(lookup.searchParams.get("child_id")).toBe(ids.child);
              if (++receiptReads === 1)
                return route.abort("internetdisconnected");
              if (secondReconnect && receiptReads === 2) {
                if (duringReconnect) await pendingLookup.promise;
                return route.fulfill({ headers, status: 503, json: {} });
              }
              return route.fulfill({ headers, json: waiting });
            },
          );
        }
        await page.route("**/reading/match-page", async (route) => {
          if (route.request().method() === "OPTIONS")
            return route.fulfill({ status: 204, headers });
          const body = route.request().postDataBuffer()!;
          expect(body.includes(Buffer.from(ids.child))).toBe(true);
          expect(body.includes(Buffer.from('name="idempotency_key"'))).toBe(
            true,
          );
          submissionId =
            /name="idempotency_key"\r?\n\r?\n([a-f0-9-]{36})/i.exec(
              body.toString("latin1"),
            )?.[1] ?? "";
          expect(submissionId).toHaveLength(36);
          // Let the child start reading before the server has issued a job ID.
          await wait;
          if (recovering) return route.abort("internetdisconnected");
          return route.fulfill({
            headers,
            json: {
              framing_valid: true,
              matched: false,
              confidence: 0,
              matched_page: null,
              status_code: "SCAN_SUBMITTED",
              message: blocked,
              scan_job: waiting,
            },
          });
        });
        await page.route(
          "**" + reviewPath + "/" + held.job_id,
          async (route) => {
            if (route.request().method() === "OPTIONS")
              return route.fulfill({ status: 204, headers });
            await wait;
            held.result.ocr_text = blocked;
            await route.fulfill({ headers, json: held });
          },
        );
        await page.evaluate(() => {
          const sheet = document.createElement("canvas");
          sheet.width = 640;
          sheet.height = 480;
          const ctx = sheet.getContext("2d")!;
          Object.defineProperty(navigator.mediaDevices, "getUserMedia", {
            configurable: true,
            value: async () => {
              const stream = sheet.captureStream(10);
              const track = stream.getVideoTracks()[0];
              Reflect.set(window, "__scanTrack", track);
              const draw = () => {
                if (track.readyState !== "live") return;
                ctx.fillStyle = "#fffdf7";
                ctx.fillRect(0, 0, 640, 480);
                ctx.fillStyle = "#172522";
                ctx.font = "bold 22px Arial";
                for (let i = 0; i < 6; i++)
                  ctx.fillText(
                    "Bé nghe bà kể chuyện bên hiên nhà.",
                    84,
                    100 + i * 54,
                  );
                requestAnimationFrame(draw);
              };
              draw();
              return stream;
            },
          });
        });
      }
      const pageRequests: string[] = [];
      let releasePosition!: () => void;
      const positionReady = new Promise<void>((resolve) => {
        releasePosition = resolve;
      });
      const retiredPage = "55000000-0000-4000-8000-000000001234";
      const retiredRevision = "66000000-0000-4000-8000-000000001234";
      await page.route(
        `**/reading/books/${ids.book}/offline-pack?*`,
        async (route) => {
          const request = route.request();
          if (request.method() === "OPTIONS")
            return route.fulfill({ status: 204, headers });
          const params = new URL(request.url()).searchParams;
          expect(params.get("text_only")).toBe("true");
          if (moved && !pageRequests.length) {
            expect(params.get("page_id")).toBe(retiredPage);
            expect(params.get("page_revision_id")).toBe(retiredRevision);
            pageRequests.push(request.url());
            return route.fulfill({
              status: 409,
              headers,
              json: { detail: "No longer reviewed" },
            });
          }
          expect(params.get("page_id")).toBe(ids.page);
          expect(params.get("page_revision_id")).toBe(ids.revision);
          pageRequests.push(request.url());
          await route.fulfill({
            headers,
            json: {
              pack_version: 3,
              generated_at: "2026-12-01T00:00:00Z",
              book: {
                book_id: ids.book,
                title: "Khu vườn nhỏ",
                min_grade: 1,
                max_grade: 3,
                visibility_scope: "PARENT_PRIVATE",
                page_count: 1,
              },
              pages: [
                {
                  page_id: ids.page,
                  page_revision_id: ids.revision,
                  page_number: 4,
                  confidence: null,
                  width: 600,
                  height: 800,
                  text: oldText,
                  words: scanWords(oldText),
                },
              ],
            },
          });
        },
      );
      await page.route(
        "**/reading/scan-page-ocr/last-reviewed?*",
        async (route) => {
          if (route.request().method() === "OPTIONS")
            return route.fulfill({ status: 204, headers });
          if (scenario === "held" && pageRequests.length) await positionReady;
          await route.fulfill({
            headers,
            json: {
              child_id: ids.child,
              book_id: ids.book,
              page_id: moved && !pageRequests.length ? retiredPage : ids.page,
              page_revision_id:
                moved && !pageRequests.length ? retiredRevision : ids.revision,
              page_number: 4,
              visibility_scope: "PARENT_PRIVATE",
            },
          });
        },
      );
      await page.route("**" + reviewPath, async (route) => {
        if (route.request().method() === "OPTIONS")
          return route.fulfill({ status: 204, headers });
        if (route.request().method() !== "POST") return route.fallback();
        await wait;
        if (approved) {
          const job = reviewedJob("Trang mới có một chú mèo.");
          if (scenario === "approved")
            Object.assign(job.result, {
              review_status: "APPROVED",
              matched: false,
              matched_book_id: null,
              match_confidence: 0,
              matched_page: null,
            });
          else if (job.result.matched_page)
            Object.assign(job.result.matched_page, {
              page_id: randomUUID(),
              page_revision_id: randomUUID(),
            });
          return route.fulfill({ headers, json: job });
        }
        const report = reviewedJob(blocked, true);
        if (failed)
          return route.fulfill({
            headers,
            json: {
              ...report,
              file_name: "unreviewed-filename.jpg",
              status: "DEAD_LETTER",
              error_message: blocked,
              result: null,
            },
          });
        // Simulate a stale server that returns draft text alongside a hold.
        report.result.ocr_text = blocked;
        await route.fulfill({ headers, json: report });
      });
      const withheld = async (stillLookingUp = false) => {
        for (const id of [
          "paper-scan-open",
          "paper-view",
          "paper-dialog",
          "local-ocr-text",
          "instant-scan-readalong-cta",
          "save-scan-to-my-books-cta",
        ])
          await expect(page.getByTestId(id)).toHaveCount(0);
        await expect(page.getByText(blocked)).toHaveCount(0);
        const action = page.getByTestId("continue-reviewed-reading");
        if (stillLookingUp)
          await expect(action).toHaveAttribute("href", "/books");
        else await expect(action).toHaveAttribute("aria-haspopup", "dialog");
      };
      try {
        if (camera) {
          await page
            .getByRole("button", { name: "Bật camera để quét", exact: true })
            .click();
          await expect(page.getByTestId("scan-review-wait")).toBeVisible({
            timeout: 15000,
          });
          await expect(page.getByText("private-camera.jpg")).toHaveCount(0);
        } else {
          await page
            .getByTestId("local-ocr-file-input")
            .setInputFiles(await pageFile(page));
        }
        await expect(
          page.getByTestId(
            childMode ? "scan-review-wait" : "scanner-processing-progress",
          ),
        ).toBeVisible();
        await withheld();
        expect(pageRequests).toHaveLength(0);
        await page.getByTestId("continue-reviewed-reading").click();
        const reader = page.getByTestId("quiet-reading");
        const word = reader.getByRole("button", { name: "Bé", exact: true });
        await expect(word).toBeVisible();
        await expect(reader.getByText("Khu vườn nhỏ")).toBeVisible();
        expect(pageRequests).toHaveLength(moved ? 2 : 1);
        if (camera)
          expect(
            await page.evaluate(
              () => Reflect.get(window, "__scanTrack").readyState,
            ),
          ).toBe("ended");
        await word.focus();
        resume();
        if (recovering) {
          await expect(page.getByTestId("scan-unavailable")).toBeVisible();
          await expect(word).toBeFocused();
          expect(receiptReads).toBe(1);
          if (secondReconnect) {
            const lookupFinished = page.waitForEvent(
              "requestfinished",
              (request) =>
                request.method() === "GET" &&
                new URL(request.url()).pathname ===
                  "/reading/scan-page-ocr/submissions/" + submissionId,
            );
            const accessChecked = page.waitForEvent(
              "requestfinished",
              (request) =>
                request.method() === "GET" &&
                new URL(request.url()).pathname ===
                  `/books/catalog/${ids.book}/preview`,
            );
            await page.evaluate(() =>
              window.dispatchEvent(new Event("online")),
            );
            await accessChecked;
            if (duringReconnect) {
              await expect.poll(() => receiptReads).toBe(2);
              // Simulate a new network before the old one responds.
              await page.evaluate(() => {
                window.dispatchEvent(new Event("offline"));
                window.dispatchEvent(new Event("online"));
                window.dispatchEvent(new Event("online"));
              });
              await expect.poll(() => reviewChecks).toBe(2);
              await expect(word).toBeFocused();
              expect(receiptReads).toBe(2);
              pendingLookup.resolve();
            }
            await lookupFinished;
            await expect(word).toBeFocused();
            expect(uploads).toEqual(["/reading/match-page"]);
            if (!duringReconnect) {
              await expect(page.getByTestId("scan-unavailable")).toBeVisible();
              expect(receiptReads).toBe(2);
              await page.evaluate(() =>
                window.dispatchEvent(new Event("offline")),
              );
            }
          }
          if (!duringReconnect) {
            await page.evaluate(() => {
              window.dispatchEvent(new Event("online"));
              window.dispatchEvent(new Event("online"));
            });
          }
        }
        const outcome = approved
          ? page
              .getByTestId("local-ocr-result")
              .locator('button[aria-haspopup="dialog"]')
              .first()
          : scenario === "adult"
            ? page.getByRole("button", { name: /Thử lại với ảnh này/ })
            : page.getByTestId(failed ? "scan-unavailable" : "scan-held");
        await expect(outcome).toBeVisible();
        if (approved) {
          await expect(page.getByTestId("reviewed-reading-dialog")).toHaveCount(
            0,
          );
          await expect(reader).not.toContainText("Trang mới");
        } else await withheld(scenario === "held");
        expect(uploads).toEqual([camera ? "/reading/match-page" : reviewPath]);
        if (recovering) {
          expect(receiptReads).toBe(secondReconnect ? 3 : 2);
          expect(reviewChecks).toBe(secondReconnect ? 2 : 1);
        }
        if (scenario === "replacedWhileOffline") {
          await expect(reader).toHaveCount(0);
          await expect(
            page.getByRole("dialog").getByRole("alert"),
          ).toBeVisible();
          await expect(page.getByText(oldText)).toHaveCount(0);
          expect(
            await page.evaluate(() => Reflect.get(window, "__automaticSpeech")),
          ).toBe(0);
          expect(
            await page.evaluate(() => Reflect.get(window, "__mediaAttempts")),
          ).toBe(0);
          return;
        }
        await expect(word).toBeFocused();
        await expect(page).toHaveURL(/\/book-scanner/);
        await page.keyboard.press("Escape");
        await expect(reader).toHaveCount(0);
        await expect(outcome).toBeVisible();
        const nextReading = approved
          ? outcome
          : page.getByTestId("continue-reviewed-reading");
        await expect(nextReading).toBeFocused();
        await expect(nextReading).toBeInViewport();
        if (scenario === "held") {
          releasePosition();
          await withheld();
          await expect(nextReading).toBeFocused();
        }
        if (approved) {
          await expect(page.getByTestId("local-ocr-text")).toContainText(
            "Trang mới",
          );
        }
        if (childMode)
          expect(
            await page.evaluate(() => Reflect.get(window, "__automaticSpeech")),
          ).toBe(0);
        if (failed && childMode) {
          await expect(page.getByText("unreviewed-filename.jpg")).toHaveCount(
            0,
          );
          await expect(page.locator("[data-scanner-assistant]")).toHaveCount(0);
          await expect(page.getByTestId("local-ocr-file-input")).toBeDisabled();
          await expect(
            page.getByTestId("native-camera-ocr-input"),
          ).toBeDisabled();
        }
        expect(pageRequests).toHaveLength(moved ? 2 : 1);
        expect(
          await page.evaluate(() => Reflect.get(window, "__mediaAttempts")),
        ).toBe(0);
      } finally {
        releasePosition();
        resume();
      }
    },
  );
}
test("review in child mode offers a single approved route and never displays filenames or worker controls", async ({
  page,
}) => {
  await prepare(page);
  await page.evaluate((parent) => {
    sessionStorage.setItem("viread:child-mode-lock:" + parent, "1");
  }, ids.parent);
  await page.reload();
  const waiting = {
    ...reviewedJob("Secret", true),
    file_name: "private-filename.jpg",
    worker_online: false,
    status: "RUNNING",
    worker_phase: "PAGE_REVIEW",
    result: null,
  };
  let checks = 0;
  await page.route("**" + reviewPath + "/" + waiting.job_id, (route) => {
    if (route.request().method() === "OPTIONS")
      return route.fulfill({ status: 204, headers });
    checks++;
    return route.fulfill({
      headers,
      json: { ...waiting, status: "SUCCEEDED", result: null },
    });
  });
  await page.route("**" + reviewPath, (route) =>
    route.request().method() === "OPTIONS"
      ? route.fulfill({ status: 204, headers })
      : route.request().method() === "POST"
        ? route.fulfill({ status: 202, headers, json: waiting })
        : route.fallback(),
  );
  await page
    .getByTestId("local-ocr-file-input")
    .setInputFiles(await pageFile(page));
  await expect(page.getByTestId("scan-review-wait")).toContainText(
    "ViRead đang kiểm tra chính tả và nội dung",
  );
  await expect(page.getByTestId("scan-review-wait")).not.toContainText(
    "private-filename.jpg",
  );
  await expect(page.getByTestId("scan-review-wait")).not.toContainText(
    "hình ảnh",
  );
  await expect(page.getByTestId("continue-reviewed-reading")).toHaveAttribute(
    "href",
    "/books",
  );
  await expect(page.getByText("private-filename.jpg")).toHaveCount(0);
  await expect(page.locator("[data-scanner-assistant]")).toHaveCount(0);
  for (const id of [
    "check-queued-ocr-now",
    "cancel-queued-ocr-job",
    "scanner-queued-progress",
    "ocr-worker-online-badge",
    "local-ocr-text",
    "instant-scan-readalong-cta",
  ]) {
    await expect(page.getByTestId(id)).toHaveCount(0);
  }
  await expect(page.getByTestId("scan-unavailable")).toBeVisible({
    timeout: 12000,
  });
  await expect(page.getByTestId("scan-review-wait")).toHaveCount(0);
  await expect(page.getByTestId("continue-reviewed-reading")).toHaveAttribute(
    "href",
    "/books",
  );
  await expect(page.getByText("private-filename.jpg")).toHaveCount(0);
  await expect(page.locator("[data-scanner-assistant]")).toHaveCount(0);
  expect(checks).toBe(1);
  expect(
    await page.evaluate(() => Reflect.get(window, "__mediaAttempts")),
  ).toBe(0);
});

test("the approved read-along keeps the same line when print grows, with no automatic camera or mic", async ({
  page,
}, info) => {
  const { uploads } = await prepare(page);
  const text = ["— Bé đọc nhé!", ...lines, ...lines, ...lines].join("\n");
  await page.route("**" + reviewPath, async (route) => {
    if (route.request().method() === "OPTIONS")
      return route.fulfill({ status: 204, headers });
    if (route.request().method() !== "POST") return route.fallback();
    const job = reviewedJob(text);
    Object.assign(job.result, {
      review_status: "APPROVED",
      matched: false,
      matched_book_id: null,
      match_confidence: 0,
      matched_page: null,
    });
    await route.fulfill({ status: 202, headers, json: job });
  });
  await page
    .getByTestId("local-ocr-file-input")
    .setInputFiles(await pageFile(page));
  const open = page.getByTestId("instant-scan-readalong-cta");
  await expect(open).toBeVisible();
  await open.click();
  const dialog = page.getByTestId("reviewed-reading-dialog");
  const words = dialog.getByTestId("instant-scan-words-surface");
  await expect(dialog).toBeVisible();
  await expect(dialog.getByTestId("instant-scan-word-0")).toHaveText("Bé");
  await expect(words).toContainText("—");
  await expect(dialog.getByRole("textbox")).toHaveCount(0);
  await expect(
    dialog.getByTestId("instant-scan-mic-start-btn"),
  ).toBeInViewport();
  await expect(dialog.getByTestId("instant-scan-word-0")).toBeInViewport();
  expect(
    await dialog.evaluate((el) => el.scrollWidth <= el.clientWidth + 1),
  ).toBe(true);
  await page.screenshot({ path: info.outputPath("approved-reader.png") });
  const firstVisible = await words.evaluate((el) => {
    el.scrollTop = el.scrollHeight * 0.44;
    const top = el.getBoundingClientRect().top;
    return [...el.querySelectorAll<HTMLElement>("[data-scan-index]")].find(
      (node) => node.getBoundingClientRect().top >= top,
    )?.dataset.scanIndex;
  });
  expect(firstVisible).toBeTruthy();
  const anchor = dialog.getByTestId("instant-scan-word-" + firstVisible);
  const before = await anchor.evaluate((node) =>
    parseFloat(getComputedStyle(node).fontSize),
  );
  await dialog.getByRole("button", { name: "Đọc dễ hơn" }).click();
  await expect(
    page.getByRole("button", { name: "Bật cho lượt này" }),
  ).toBeDisabled();
  await page.getByRole("button", { name: "Phóng to từng cụm" }).click();
  await expect(anchor).toBeInViewport();
  expect(
    await anchor.evaluate((node) =>
      parseFloat(getComputedStyle(node).fontSize),
    ),
  ).toBeGreaterThan(before);
  await dialog.getByRole("button", { name: "Cỡ cũ" }).click();
  await expect(anchor).toBeInViewport();
  await anchor.click();
  await expect(dialog.getByTestId("phonics-lesson-card")).toBeInViewport();
  const listen = dialog.getByRole("button", { name: "Nghe đánh vần" });
  await expect(listen).toBeInViewport();
  await expect(listen).toHaveCSS("color", "rgb(255, 255, 255)");
  expect((await listen.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  await page.screenshot({ path: info.outputPath("approved-word.png") });
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect(open).toBeFocused();
  expect(
    await page.evaluate(() => Reflect.get(window, "__mediaAttempts")),
  ).toBe(0);
  expect(uploads).toEqual([reviewPath]);
});

test("the public lab can demonstrate an inclined page and a two-column page without a camera", async ({
  page,
}, info) => {
  const attempts: string[] = [];
  await page.addInitScript(() => {
    Object.defineProperty(navigator.mediaDevices, "getUserMedia", {
      configurable: true,
      value: async () => {
        throw Error("Do not open any sensor");
      },
    });
  });
  page.on("request", (request) => {
    if (
      request.url().includes("scan-page-ocr") ||
      request.url().includes("/reading-comfort/") ||
      request.url().includes("/match-page")
    )
      attempts.push(new URL(request.url()).pathname);
  });
  await page.goto("/reading-lab");
  await page.getByRole("button", { name: "Sách giấy", exact: true }).click();
  const run = page.getByRole("button", { name: "Thử trang mẫu" });
  await expect(run).toBeVisible();
  await page.screenshot({ path: info.outputPath("lab-samples.png") });
  await run.click();
  const view = page.getByTestId("paper-view");
  await expect(view).toHaveAttribute("data-lines", "8");
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: /Trang hai cột/ }).click();
  await run.click();
  await expect(view).toHaveAttribute("data-mode", "manual");
  await page.keyboard.press("Escape");
  expect(attempts).toEqual([]);
});

// Measure only opening an already approved photo. The review time and
// image selection are deliberately excluded from the layout measurement.
if (process.env.VIREAD_PAPER_TIME === "1") {
  test("time the first magnified line after an exact review", async ({
    page,
  }, info) => {
    test.setTimeout(180000);
    const { uploads } = await prepare(page);
    const file = await pageFile(page, false, 3.5, 3);
    await mockReviewedPage(page);
    const timings: { cold: boolean; feedback: number; visible: number }[] = [];
    const cdp = await page.context().newCDPSession(page);
    const rate = Number(process.env.VIREAD_PAPER_CPU === "4" ? 4 : 1);
    const input = page.getByTestId("paper-scan-open");
    try {
      for (let visit = 0; visit < 5; visit++) {
        if (visit) {
          await page.reload({ waitUntil: "domcontentloaded" });
        }
        await page.getByTestId("local-ocr-file-input").setInputFiles(file);
        await expect(input).toBeVisible();
        await page.evaluate(() => document.fonts.ready);
        if (rate !== 1)
          await cdp.send("Emulation.setCPUThrottlingRate", { rate });
        for (let run = 0; run < 3; run++) {
          await input.evaluate((node) => {
            const settle = new Promise<{ feedback: number; visible: number }>(
              (done, reject) => {
                node.addEventListener(
                  "click",
                  () => {
                    const start = performance.now();
                    let feedback = 0;
                    function frame() {
                      const elapsed = performance.now() - start;
                      if (elapsed >= 15000)
                        return reject(Error("The local line did not render"));
                      const modal = document.querySelector<HTMLDialogElement>(
                        '[data-testid="paper-dialog"]',
                      );
                      if (!feedback && modal?.open) feedback = elapsed;
                      const strip = modal?.querySelector<HTMLCanvasElement>(
                        '[data-testid="paper-strip"]',
                      );
                      if (
                        strip?.isConnected &&
                        strip.width > 70 &&
                        strip.getBoundingClientRect().height > 10
                      ) {
                        requestAnimationFrame(() =>
                          done({
                            feedback: Math.round(feedback),
                            visible: Math.round(performance.now() - start),
                          }),
                        );
                        return;
                      }
                      requestAnimationFrame(frame);
                    }
                    requestAnimationFrame(frame);
                  },
                  { capture: true, once: true },
                );
              },
            );
            Reflect.set(node, "timing", settle);
          });
          await input.click();
          const time = await input.evaluate(
            (node) =>
              Reflect.get(node, "timing") as Promise<{
                feedback: number;
                visible: number;
              }>,
          );
          await expect(page.getByTestId("paper-view")).toHaveAttribute(
            "data-lines",
            "8",
          );
          timings.push({ cold: run === 0, ...time });
          await page.keyboard.press("Escape");
          await expect(page.getByTestId("paper-dialog")).toHaveCount(0);
        }
        if (rate !== 1)
          await cdp.send("Emulation.setCPUThrottlingRate", { rate: 1 });
      }
      expect(uploads).toEqual(Array(5).fill(reviewPath));
      console.log(
        "ViRead paper timings",
        JSON.stringify({
          project: info.project.name,
          rate,
          bytes: file.buffer.length,
          width: 2520,
          height: 2700,
          timings,
        }),
      );
    } finally {
      await cdp.detach();
    }
  });
}

test("the local reader preserves the four corners across all eight JPEG orientations", async ({
  page,
}) => {
  const { uploads } = await prepare(page);
  await mockReviewedPage(page);
  const input = page.getByTestId("local-ocr-file-input");
  const expected = [
    "1234",
    "2143",
    "4321", // 180 degrees
    "3412", // vertical flip
    "1324",
    "3142",
    "4231",
    "2413",
  ];
  for (let orientation = 1; orientation <= 8; orientation++) {
    await input.evaluate(async (node, orientation) => {
      const c = document.createElement("canvas");
      c.width = 2800;
      c.height = 1200;
      const ctx = c.getContext("2d")!;
      for (let i = 0; i < 4; i++) {
        ctx.fillStyle = ["#f00", "#0f0", "#00f", "#ff0"][i];
        ctx.fillRect((i % 2) * 1400, (i >> 1) * 600, 1400, 600);
      }
      const blob = await new Promise<Blob>((resolve) =>
        c.toBlob((b) => resolve(b!), "image/jpeg", 0.94),
      );
      c.width = c.height = 0;
      const marker = Uint8Array.from([
        255,
        225,
        0,
        34,
        69,
        120,
        105,
        102,
        0,
        0,
        73,
        73,
        42,
        0,
        8,
        0,
        0,
        0,
        1,
        0,
        18,
        1,
        3,
        0,
        1,
        0,
        0,
        0,
        orientation,
        0,
        0,
        0,
        0,
        0,
        0,
        0,
      ]);
      const pick = new DataTransfer();
      pick.items.add(
        new File([blob.slice(0, 2), marker, blob.slice(2)], "phone.jpg", {
          type: "image/jpeg",
        }),
      );
      (node as HTMLInputElement).files = pick.files;
      node.dispatchEvent(new Event("change", { bubbles: true }));
    }, orientation);
    await page.getByTestId("paper-scan-open").click();
    const overview = page
      .getByTestId("paper-view")
      .locator('canvas[aria-hidden="true"]');
    await expect(overview).toBeVisible();
    expect(
      await overview.evaluate((node) => {
        const canvas = node as HTMLCanvasElement,
          ctx = canvas.getContext("2d")!;
        const color = (x: number, y: number) => {
          const [r, g, b] = ctx.getImageData(
            canvas.width * x,
            canvas.height * y,
            1,
            1,
          ).data;
          return b > 200 ? 3 : r > 200 ? (g > 200 ? 4 : 1) : 2;
        };
        return {
          portrait: canvas.height > canvas.width,
          corners: [
            color(0.1, 0.1),
            color(0.9, 0.1),
            color(0.1, 0.9),
            color(0.9, 0.9),
          ].join(""),
        };
      }),
    ).toEqual({
      portrait: orientation > 4,
      corners: expected[orientation - 1],
    });
    await page.keyboard.press("Escape");
    await expect(overview).toHaveCount(0);
  }
  expect(uploads).toEqual(Array(8).fill(reviewPath));
});

test("a stalled worker yields a manual view, and a closed reader releases pending work", async ({
  page,
}) => {
  const { uploads } = await prepare(page);
  await mockReviewedPage(page);
  const input = page.getByTestId("local-ocr-file-input");
  const source = await pageFile(page);
  await page.evaluate(() => {
    const jobs = { started: 0, stopped: 0 };
    Reflect.set(window, "paperJobs", jobs);
    const standard = window.Worker;
    Object.defineProperty(window, "Worker", {
      configurable: true,
      value: class {
        constructor(url: URL, options: WorkerOptions) {
          if (options?.name !== "paper-lines")
            return new standard(url, options) as unknown as this;
        }
        postMessage() {
          jobs.started++;
        }
        terminate() {
          jobs.stopped++;
        }
      },
    });
  });
  const totals = () => page.evaluate(() => Reflect.get(window, "paperJobs"));
  await input.setInputFiles(source);
  await page.getByTestId("paper-scan-open").click();
  await expect.poll(totals).toEqual({ started: 1, stopped: 0 });
  await page.keyboard.press("Escape");
  await expect.poll(totals).toEqual({ started: 1, stopped: 1 });
  await expect(page.getByTestId("paper-dialog")).toHaveCount(0);
  await page.getByTestId("paper-scan-open").click();
  await expect(page.getByTestId("paper-view")).toHaveAttribute(
    "data-mode",
    "manual",
  );
  await expect.poll(totals).toEqual({ started: 2, stopped: 2 });
  expect(uploads).toEqual([reviewPath]);
});

test("cancelled photos never start a line worker and only checked images retain an offline guide", async ({
  page,
}) => {
  const { uploads } = await prepare(page);
  const file = await pageFile(page);
  await mockReviewedPage(page);
  const choose = page.getByRole("button", {
    name: "Chọn ảnh trang sách",
    exact: true,
  });
  const input = page.getByTestId("local-ocr-file-input");
  await page.evaluate(() => {
    const jobs = { created: 0, stopped: 0, posted: 0 };
    Reflect.set(window, "paperChooserJobs", jobs);
    const Native = window.Worker;
    Object.defineProperty(window, "Worker", {
      configurable: true,
      value: class {
        constructor(url: URL, options: WorkerOptions) {
          if (options?.name !== "paper-lines")
            return new Native(url, options) as unknown as this;
          jobs.created++;
        }
        postMessage() {
          jobs.posted++;
        }
        terminate() {
          jobs.stopped++;
        }
      },
    });
  });
  const count = () =>
    page.evaluate(() => Reflect.get(window, "paperChooserJobs"));
  const open = async () => {
    const picked = page.waitForEvent("filechooser");
    await choose.click();
    return picked;
  };
  const before = await open();
  expect(await count()).toEqual({ created: 0, stopped: 0, posted: 0 });
  await input.dispatchEvent("cancel");
  await before.setFiles([]);
  expect(await count()).toEqual({ created: 0, stopped: 0, posted: 0 });
  await expect(page.getByTestId("paper-dialog")).toHaveCount(0);
  expect(uploads).toEqual([]);
  await (await open()).setFiles(file);
  const approved = page.getByTestId("paper-scan-open");
  await expect(approved).toBeVisible();
  await page.context().setOffline(true);
  try {
    await expect.poll(() => page.evaluate(() => navigator.onLine)).toBe(false);
    await approved.click();
    await expect(page.getByTestId("paper-view")).toHaveAttribute(
      "data-mode",
      "manual",
    );
    await chooseArea(page, 0.5, 0.73);
    await expect(page.getByTestId("paper-strip")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(approved).toBeFocused();
    expect(await count()).toEqual({ created: 0, stopped: 0, posted: 0 });
    expect(uploads).toEqual([reviewPath]);
  } finally {
    await page.context().setOffline(false);
  }
});

test("scanner help opens from the header and never floats over camera controls", async ({
  page,
}) => {
  const { uploads } = await prepare(page);
  const help = page.getByRole("button", {
    name: "Mở Trợ lý ViRead",
    exact: true,
  });
  await help.click();
  await expect(page.getByTestId("viread-assistant-panel")).toBeVisible();
  await page.getByTestId("viread-assistant-minimize").click();
  await expect(page.getByTestId("viread-assistant-panel")).toHaveCount(0);
  await expect(page.getByTestId("viread-assistant-launcher-wrap")).toBeHidden();
  await expect(help).toBeVisible();
  expect(uploads).toEqual([]);
  expect(
    await page.evaluate(() => Reflect.get(window, "__mediaAttempts")),
  ).toBe(0);
});

test("lab sections wait for their handlers on a delayed first load", async ({
  page,
}) => {
  let resume!: () => void;
  const wait = new Promise<void>((resolve) => {
    resume = resolve;
  });
  let pending = 0;
  await page.route("**/_next/static/**", async (route) => {
    if (route.request().resourceType() === "script") {
      pending++;
      await wait;
    }
    await route.fallback();
  });
  const tab = page.getByRole("button", { name: "Sách giấy", exact: true });
  try {
    await page.goto("/reading-lab", { waitUntil: "commit" });
    await expect(tab).toBeVisible();
    await expect.poll(() => pending).toBeGreaterThan(0);
    await expect(tab).toBeDisabled();
    await expect(
      page.getByRole("navigation", { name: "Các phần thử nghiệm" }),
    ).toHaveAttribute("aria-busy", "true");
  } finally {
    resume();
  }
  await expect(tab).toBeEnabled();
  await tab.click();
  await expect(tab).toHaveAttribute("aria-pressed", "true");
  await expect(
    page.getByRole("button", { name: "Thử trang mẫu" }),
  ).toBeVisible();
});

test("every magnified strip uses only the requested row and releases a decoder that ignores resizing", async ({
  page,
}) => {
  const { uploads } = await prepare(page);
  await mockReviewedPage(page);
  await page.evaluate(() => {
    const decode = window.createImageBitmap.bind(window);
    Object.defineProperty(window, "createImageBitmap", {
      configurable: true,
      value: async (file: Blob, options: ImageBitmapOptions) => {
        const source = await decode(
          file,
          Reflect.get(window, "skipResize") ? { resizeWidth: 2520 } : options,
        );
        Reflect.set(window, "decodedPhoto", source);
        return source;
      },
    });
  });
  const sourceWidth = () =>
    page.evaluate(
      () => (Reflect.get(window, "decodedPhoto") as ImageBitmap).width,
    );
  const view = page.getByTestId("paper-view");
  const strip = page.getByTestId("paper-strip");
  for (const skipResize of [false, true]) {
    await page.evaluate((skip) => {
      Reflect.set(window, "skipResize", skip);
    }, skipResize);
    await page
      .getByTestId("local-ocr-file-input")
      .setInputFiles(
        await pageFile(page, false, skipResize ? -4.5 : 3.5, 3, true),
      );
    await page.getByTestId("paper-scan-open").click();
    await expect(view).toHaveAttribute("data-lines", "8");
    if (skipResize) expect(await sourceWidth()).toBe(0);
    else expect(await sourceWidth()).toBeGreaterThan(1000);
    for (let row = 0; row < 8; row++) {
      await expect(view).toHaveAttribute("data-index", String(row));
      if (row === 3)
        await page
          .getByRole("button", { name: "Phóng to", exact: true })
          .click();
      const pixels = await strip.evaluate((node) => {
        const c = node as HTMLCanvasElement;
        const data = c
          .getContext("2d", { willReadFrequently: true })!
          .getImageData(0, 0, c.width, c.height).data;
        const counts = [0, 0, 0];
        let clipped = false;
        for (let i = 0; i < data.length; i += 4) {
          for (let ch = 0; ch < 3; ch++) {
            if (
              data[i + ch] -
                Math.max(data[i + ((ch + 1) % 3)], data[i + ((ch + 2) % 3)]) >
              72
            ) {
              counts[ch]++;
              if (i < 4 * c.width || i >= data.length - 4 * c.width)
                clipped = true;
            }
          }
        }
        return { counts, clipped };
      });
      expect(pixels.counts[row % 3]).toBeGreaterThan(200);
      expect(pixels.counts[(row + 1) % 3] + pixels.counts[(row + 2) % 3]).toBe(
        0,
      );
      expect(pixels.clipped).toBe(false);
      if (row < 7) await page.keyboard.press("ArrowDown");
    }
    await page.keyboard.press("Escape");
    await expect(view).toHaveCount(0);
    await expect.poll(sourceWidth).toBe(0);
  }
  expect(uploads).toEqual([reviewPath, reviewPath]);
});
