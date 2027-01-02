import { expect, test, type Page } from "@playwright/test";
import { ids, installApiFixture, PLAYWRIGHT_ORIGIN } from "./real-data-fixture";
import { scanWords } from "../fixtures/scan-words";

const matchedText = "Bé đọc sách.";
const matchedPage = {
  page_id: ids.page,
  page_revision_id: ids.revision,
  page_number: 1,
  width: 600,
  height: 800,
  confidence: 1,
  text: matchedText,
  words: scanWords(matchedText),
};

interface ScannerProbe {
  stream?: MediaStream;
  readyAt: number;
  opens: number;
  audioRequests: number;
  paint: "text" | "blank" | "dark";
}

async function prepare(
  page: Page,
  paint: ScannerProbe["paint"],
  match = false,
) {
  const api = await installApiFixture(page);
  api.previewStatus = 200;
  await page.addInitScript(
    ({ parent, child, paint }) => {
      sessionStorage.setItem(`viread:selected-child:${parent}`, child);
      const probe: ScannerProbe = {
        opens: 0,
        audioRequests: 0,
        readyAt: 0,
        paint,
      };
      Object.assign(window, { __scanTest: probe });
      Object.defineProperty(navigator.mediaDevices, "getUserMedia", {
        configurable: true,
        value: async (constraints: MediaStreamConstraints) => {
          if (constraints.audio) probe.audioRequests++;
          if (!constraints.video || constraints.audio)
            throw new Error("This test allows only a synthetic video source");
          probe.opens++;
          const paper = document.createElement("canvas");
          paper.width = 960;
          paper.height = 720;
          const ctx = paper.getContext("2d")!;
          const paintPage = () => {
            ctx.fillStyle = probe.paint === "dark" ? "#171717" : "#faf9f2";
            ctx.fillRect(0, 0, paper.width, paper.height);
            if (probe.paint === "text") {
              ctx.fillStyle = "#212121";
              ctx.font = "36px sans-serif";
              const lines = [
                "Buổi sớm, nắng đậu trên cành.",
                "Chú mèo mở mắt đón bình minh.",
                "Bé nhặt một chiếc lá vàng.",
                "Gió nhẹ đưa lá về bên suối.",
                "Tiếng chim hót trên đỉnh núi.",
                "Đàn bướm bay về vườn hoa.",
              ];
              lines.forEach((line, i) => ctx.fillText(line, 142, 145 + i * 82));
            }
          };
          paintPage();
          const stream = paper.captureStream(20);
          const timer = window.setInterval(() => {
            if (!stream.active) {
              window.clearInterval(timer);
              return;
            }
            paintPage();
          }, 50);
          probe.stream = stream;
          probe.readyAt = performance.now();
          return stream;
        },
      });
    },
    { parent: ids.parent, child: ids.child, paint },
  );
  const times: number[] = [];
  let release!: () => void;
  const delay = new Promise<void>((resolve) => {
    release = resolve;
  });
  let resumeAt = 0;
  await page.route("**/reading/match-page", async (route) => {
    const headers = {
      "access-control-allow-origin": PLAYWRIGHT_ORIGIN,
      "access-control-allow-headers": "authorization,content-type,accept",
      "access-control-allow-methods": "POST,OPTIONS",
    };
    if (route.request().method() === "OPTIONS")
      return route.fulfill({ status: 204, headers });
    expect(route.request().method()).toBe("POST");
    expect(route.request().headers()["content-type"]).toContain(
      "multipart/form-data",
    );
    const submitted = route.request().postDataBuffer()!;
    expect(submitted.includes(Buffer.from(ids.child))).toBe(true);
    expect(submitted.includes(Buffer.from('name="idempotency_key"'))).toBe(
      true,
    );
    times.push(await elapsed(page));
    if (times.length === 1) {
      await delay;
      resumeAt = await elapsed(page);
    }
    await route.fulfill({
      headers,
      json: match
        ? {
            framing_valid: true,
            matched: true,
            status_code: "MATCHED",
            exact_image: true,
            review_status: "VERIFIED_LIBRARY_PAGE",
            book_id: ids.book,
            confidence: matchedPage.confidence,
            matched_page: matchedPage,
            message: "Đã tìm thấy trang 1.",
          }
        : {
            // Only a rejected frame can be retried automatically. A usable
            // unmatched photo must instead return an owned scan job.
            framing_valid: false,
            matched: false,
            status_code: "TOO_BLURRY",
            message: "Unreviewed scanner message",
            confidence: 0,
            matched_page: null,
          },
    });
  });
  await page.goto(`/book-scanner?childId=${ids.child}`);
  const open = page.getByRole("button", { name: "Bật camera để quét" });
  await expect(open).toBeVisible();
  expect(await cameraState(page)).toMatchObject({ opens: 0, audioRequests: 0 });
  await open.click();
  const toggle = page.getByRole("button", { name: /Tự động quét/ });
  await expect(toggle).toHaveAttribute("aria-pressed", "true");
  await expect(toggle).toBeEnabled();
  return { times, release, toggle, resumeAt: () => resumeAt };
}

function elapsed(page: Page) {
  return page.evaluate(
    () =>
      performance.now() -
      (window as unknown as { __scanTest: ScannerProbe }).__scanTest.readyAt,
  );
}

function cameraState(page: Page) {
  return page.evaluate(() => {
    const probe = (window as unknown as { __scanTest: ScannerProbe })
      .__scanTest;
    return {
      opens: probe.opens,
      audioRequests: probe.audioRequests,
      state: probe.stream?.getVideoTracks()[0]?.readyState,
    };
  });
}

test("one camera tap releases the stream and opens only the newly verified page", async ({
  page,
}, info) => {
  if (info.project.name === "mobile")
    await page.setViewportSize({ width: 320, height: 640 });
  const scan = await prepare(page, "text", true);
  const lookups: URL[] = [];
  const ended = { opens: 1, audioRequests: 0, state: "ended" };
  try {
    await page.route(
      `**/reading/books/${ids.book}/offline-pack?*`,
      async (route) => {
        const headers = {
          "access-control-allow-origin": PLAYWRIGHT_ORIGIN,
          "access-control-allow-headers": "authorization,content-type,accept",
          "access-control-allow-methods": "GET,OPTIONS",
        };
        if (route.request().method() === "OPTIONS")
          return route.fulfill({ status: 204, headers });
        expect(route.request().method()).toBe("GET");
        lookups.push(new URL(route.request().url()));
        expect(await cameraState(page)).toEqual(ended);
        return route.fulfill({
          headers,
          json: {
            pack_version: 2,
            generated_at: "2026-12-20",
            book: {
              book_id: ids.book,
              title: "Trang sách của bé",
              min_grade: 1,
              max_grade: 3,
              visibility_scope: "CATALOG",
              page_count: 1,
            },
            pages: [matchedPage],
          },
        });
      },
    );
    await expect.poll(() => scan.times.length).toBe(1);
    expect(lookups).toHaveLength(0);
  } finally {
    scan.release();
  }
  const reader = page.getByTestId("quiet-reading");
  await expect(
    reader.getByRole("button", { name: "đọc", exact: true }),
  ).toBeVisible();
  expect(lookups).toHaveLength(1);
  expect(Object.fromEntries(lookups[0].searchParams)).toEqual({
    text_only: "true",
    page_id: ids.page,
    page_revision_id: ids.revision,
  });
  await expect(page).toHaveURL(/\/book-scanner/);
  await page.keyboard.press("Escape");
  await expect(reader).toHaveCount(0);
  await expect(
    page.getByRole("button", { name: "Bật camera để quét" }),
  ).toBeVisible();
  expect(scan.times).toHaveLength(1);
  expect(await cameraState(page)).toEqual(ended);
});

test("stable book text starts the first scan early, then respects backpressure and the normal cooldown", async ({
  page,
}, testInfo) => {
  const scan = await prepare(page, "text");
  try {
    await expect.poll(() => scan.times.length).toBe(1);
    expect(scan.times[0]).toBeGreaterThanOrEqual(840);
    expect(scan.times[0]).toBeLessThan(3500);
    await expect(page.getByTestId("scan-review-wait")).toBeVisible();
    await expect(page.getByTestId("camera-scan-progress")).toHaveCount(0);
    await expect.poll(() => elapsed(page)).toBeGreaterThan(4200);
    expect(scan.times).toHaveLength(1);
  } finally {
    scan.release();
  }
  await expect(
    page.getByText("Giữ yên trang sách nhé.", { exact: true }),
  ).toBeVisible();
  await expect.poll(() => scan.times.length).toBe(2);
  expect(scan.times[1] - scan.resumeAt()).toBeGreaterThanOrEqual(3490);
  await scan.toggle.click();
  await expect(scan.toggle).toHaveAttribute("aria-pressed", "false");
  expect(await cameraState(page)).toEqual({
    opens: 1,
    audioRequests: 0,
    state: "live",
  });
  await page.evaluate(() =>
    document.dispatchEvent(new Event("viread:android-background")),
  );
  await expect(
    page.getByRole("button", { name: "Bật lại camera" }),
  ).toBeVisible();
  expect(await cameraState(page)).toEqual({
    opens: 1,
    audioRequests: 0,
    state: "ended",
  });
  console.log(
    JSON.stringify({
      project: testInfo.project.name,
      firstPostMs: Math.round(scan.times[0]),
      retryAfterReleaseMs: Math.round(scan.times[1] - scan.resumeAt()),
    }),
  );
});

test("a blank preview cannot accelerate the first scan", async ({
  page,
}, testInfo) => {
  const scan = await prepare(page, "blank");
  scan.release();
  await expect.poll(() => scan.times.length).toBe(1);
  expect(scan.times[0]).toBeGreaterThanOrEqual(3490);
  console.log(
    JSON.stringify({
      project: testInfo.project.name,
      blankPostMs: Math.round(scan.times[0]),
    }),
  );
});

test("a dark page after the first miss stays on the device until the light returns", async ({
  page,
}) => {
  const scan = await prepare(page, "text");
  try {
    await expect.poll(() => scan.times.length).toBe(1);
    await page.evaluate(() => {
      (window as unknown as { __scanTest: ScannerProbe }).__scanTest.paint =
        "dark";
    });
  } finally {
    scan.release();
  }
  const guide = page.getByTestId("camera-page-guidance");
  await expect(guide).toHaveText("Đưa sách ra chỗ sáng hơn nhé.");
  await expect(
    page.getByText(/Đang tìm trang|Giữ yên trang sách nhé/),
  ).toHaveCount(0);
  await expect
    .poll(async () => (await elapsed(page)) - scan.resumeAt())
    .toBeGreaterThan(4100);
  expect(scan.times).toHaveLength(1);
  await expect(page.getByText("Unreviewed scanner message")).toHaveCount(0);
  await page.evaluate(() => {
    (window as unknown as { __scanTest: ScannerProbe }).__scanTest.paint =
      "text";
  });
  await expect.poll(() => scan.times.length).toBe(2);
  await scan.toggle.click();
  expect(await cameraState(page)).toEqual({
    opens: 1,
    audioRequests: 0,
    state: "live",
  });
});

test("a blocked scan offers a manual shutter if its local frame checks stop working", async ({
  page,
}) => {
  const scan = await prepare(page, "dark");
  scan.release();
  const guide = page.getByTestId("camera-page-guidance");
  await expect(guide).toHaveText("Đưa sách ra chỗ sáng hơn nhé.");
  await page.evaluate(() => {
    const original = CanvasRenderingContext2D.prototype.getImageData;
    CanvasRenderingContext2D.prototype.getImageData = function (...params) {
      if (this.canvas.width === 192 && this.canvas.height === 144)
        throw new DOMException(
          "Synthetic readback failure",
          "InvalidStateError",
        );
      return original.apply(this, params);
    };
  });
  await expect(guide).toHaveText("Khi trang rõ, con bấm Chụp nhé.");
  await expect(scan.toggle).toHaveAttribute("aria-pressed", "false");
  expect(scan.times).toHaveLength(0);
  await page.evaluate(() => {
    (window as unknown as { __scanTest: ScannerProbe }).__scanTest.paint =
      "text";
  });
  await page.getByRole("button", { name: "Chụp & Quét ngay" }).click();
  await expect.poll(() => scan.times.length).toBe(1);
  await expect(scan.toggle).toHaveAttribute("aria-pressed", "false");
});

test("turning auto-scan off cancels early and ordinary shots but leaves the shutter usable", async ({
  page,
}) => {
  const scan = await prepare(page, "text");
  scan.release();
  await scan.toggle.click();
  await expect(scan.toggle).toHaveAttribute("aria-pressed", "false");
  await expect.poll(() => elapsed(page)).toBeGreaterThan(3800);
  expect(scan.times).toHaveLength(0);
  await page.getByRole("button", { name: "Chụp & Quét ngay" }).click();
  await expect.poll(() => scan.times.length).toBe(1);
  await expect(
    page.getByText("Giữ yên trang sách nhé.", { exact: true }),
  ).toBeVisible();
  expect(await cameraState(page)).toMatchObject({ opens: 1, audioRequests: 0 });
});

test("choosing a file releases the live camera until the user resumes it", async ({
  page,
}) => {
  const scan = await prepare(page, "blank");
  scan.release();
  const picker = page.waitForEvent("filechooser");
  await page.getByRole("button", { name: /Chọn ảnh nét/i }).click();
  const chooser = await picker;
  expect(await cameraState(page)).toEqual({
    opens: 1,
    audioRequests: 0,
    state: "ended",
  });
  await chooser.setFiles([]);
  const resume = page.getByRole("button", { name: "Bật lại camera" });
  await expect(resume).toBeVisible();
  await expect.poll(() => elapsed(page)).toBeGreaterThan(3800);
  expect(scan.times).toHaveLength(0);
  await resume.click();
  await expect(scan.toggle).toBeEnabled();
  expect(await cameraState(page)).toEqual({
    opens: 2,
    audioRequests: 0,
    state: "live",
  });
});
