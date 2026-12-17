import { expect, test, type Page, type Locator } from "@playwright/test";
import { ids, installApiFixture, PLAYWRIGHT_ORIGIN } from "./real-data-fixture";

// Draw the inputs in the test browser. No device permission or family images.
async function pageFile(
  page: Page,
  columns = false,
  angle = 3.5,
  scale = 1,
  colorRows = false,
) {
  const encoded = await page.evaluate(
    ({ columns, angle, scale, colorRows }) => {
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
      lines.forEach((line, i) => {
        if (colorRows) c.fillStyle = ["#b00912", "#02721b", "#0917b8"][i % 3];
        if (columns) {
          c.fillStyle = "#214d4c";
          c.fillText("Gió qua đồi.", 56, 120 + i * 94, 275);
          c.fillStyle = "#a93125";
          c.fillText("Mây bay xa.", 499, 120 + i * 94, 271);
        } else c.fillText(line, 64, 120 + i * 94, 710);
      });
      return paper.toDataURL("image/jpeg", 0.91).split(",")[1];
    },
    { columns, angle, scale, colorRows },
  );
  return {
    name: "trang-thu.jpg",
    mimeType: "image/jpeg",
    buffer: Buffer.from(encoded, "base64"),
  };
}

async function prepare(page: Page) {
  const api = await installApiFixture(page);
  api.previewStatus = 200;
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
  await expect(page.getByTestId("paper-local-photo")).toBeAttached();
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

test("paper guide reads the original without sending it, keeps the line and releases pixels", async ({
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
  const select = page.getByRole("button", { name: "Chọn ảnh", exact: true });
  const view = page.getByTestId("paper-view");
  const strip = page.getByTestId("paper-strip");
  const source = await pageFile(page);
  const picker = page.waitForEvent("filechooser");
  await select.click();
  await (await picker).setFiles(source);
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
  await expect(select).toBeFocused();
  expect(
    await oldSurface?.evaluate((el) => (el as HTMLCanvasElement).width),
  ).toBe(0);
  await oldSurface?.dispose();
  expect(uploads).toEqual([]);
  expect(
    await page.evaluate(() => Reflect.get(window, "__mediaAttempts")),
  ).toBe(0);
});

test("a two-column page follows the chosen column and closes on background", async ({
  page,
}, info) => {
  const { uploads } = await prepare(page);
  const picker = page.waitForEvent("filechooser");
  await page.getByRole("button", { name: "Chụp trang", exact: true }).click();
  const chooser = await picker;
  expect(await chooser.element().getAttribute("capture")).toBe("environment");
  await chooser.setFiles(await pageFile(page, true, 0));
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
  await expect(page.getByTestId("paper-local-camera")).toHaveValue("");
  expect(uploads).toEqual([]);
});

test("unreadable files can be replaced and absence of a worker still permits reading", async ({
  page,
}) => {
  const { uploads } = await prepare(page);
  const input = page.getByTestId("paper-local-photo");
  await input.setInputFiles({
    name: "bad.jpg",
    mimeType: "image/jpeg",
    buffer: Buffer.from("<svg xmlns='http://www.w3.org/2000/svg'/>"),
  });
  await expect(
    page.getByTestId("paper-dialog").getByRole("alert"),
  ).toContainText("Chưa mở được ảnh");
  await page.keyboard.press("Escape");
  await page.evaluate(() =>
    Object.defineProperty(window, "Worker", {
      configurable: true,
      value: undefined,
    }),
  );
  await input.setInputFiles(await pageFile(page, false, 0, 3));
  await expect(page.getByTestId("paper-view")).toHaveAttribute(
    "data-mode",
    "manual",
  );
  await page.evaluate(() => window.dispatchEvent(new Event("pagehide")));
  await expect(page.getByTestId("paper-view")).toHaveCount(0);
  expect(uploads).toEqual([]);
});

test("a late OCR response neither reopens the image nor loses the selected line", async ({
  page,
}, info) => {
  const { uploads } = await prepare(page);
  const headers = {
    "access-control-allow-origin": PLAYWRIGHT_ORIGIN,
    "access-control-allow-headers":
      "authorization,content-type,accept,idempotency-key,x-idempotency-key",
    "access-control-allow-methods": "GET,POST,OPTIONS",
  };
  let resume!: () => void;
  const response = new Promise<void>((resolve) => {
    resume = resolve;
  });
  const id = "a321891a-8806-4083-9a99-949be294aad1";
  const date = "2026-12-01T01:12:30Z";
  await page.route("**/reading/scan-page-ocr/jobs", async (route) => {
    if (route.request().method() === "OPTIONS")
      return route.fulfill({ status: 204, headers });
    if (route.request().method() !== "POST") return route.fallback();
    await response;
    await route.fulfill({
      headers,
      json: {
        job_id: id,
        worker_online: true,
        status: "SUCCEEDED",
        created_at: date,
        updated_at: date,
        file_name: "trang-thu.jpg",
        queue_position: null,
        result: {
          scan_job_id: id,
          request_id: "paper-replay",
          status: "SUCCEEDED",
          ocr_text: "Nắng đã lên cao rồi.",
          word_count: 5,
          words: [],
          matched: false,
          match_confidence: 0,
          matched_page: null,
          message: "Đã nhận diện văn bản tiếng Việt.",
          provenance: {
            engine: "mock",
            device: "cpu",
            engine_statuses: {},
            cloud_ocr_used: false,
            elapsed_ms: 45,
          },
        },
      },
    });
  });
  const upload = page.getByTestId("local-ocr-file-input");
  try {
    await upload.setInputFiles(await pageFile(page));
    const open = page.getByTestId("paper-scan-open");
    await expect(open).toBeVisible();
    await open.click();
    const view = page.getByTestId("paper-view");
    await expect(view).toHaveAttribute("data-mode", "lines");
    await view.getByRole("button", { name: "Dòng tiếp" }).click();
    await expect(view).toHaveAttribute("data-index", "1");
    await expect(page.getByTestId("paper-dialog")).not.toContainText(
      "Ảnh không gửi đi",
    );
    resume();
    const ready = page
      .getByTestId("paper-dialog")
      .getByRole("button", { name: "Xem kết quả", exact: true });
    await expect(ready).toBeVisible();
    await expect(view).toHaveAttribute("data-index", "1");
    await page.screenshot({ path: info.outputPath("paper-complete.png") });
    await ready.click();
    await expect(view).toHaveCount(0);
    await expect(open).toBeFocused();
    expect(uploads).toEqual(["/reading/scan-page-ocr/jobs"]);
  } finally {
    resume();
  }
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

// Opt-in measurements use only the fixture above. Local routing disables
// the HTTP cache. The picker interval happens before the change event and
// is excluded from both measurements. Two frames approximate presentation.
if (process.env.VIREAD_PAPER_TIME === "1") {
  test("time the first magnified line from a local photo", async ({
    page,
  }, info) => {
    test.setTimeout(180000);
    const { uploads } = await prepare(page);
    const file = await pageFile(page, false, 3.5, 3);
    const pickerMs = process.env.VIREAD_PAPER_PICKER === "1" ? 550 : 0;
    const timings: { cold: boolean; feedback: number; visible: number }[] = [];
    const cdp = await page.context().newCDPSession(page);
    const rate = Number(process.env.VIREAD_PAPER_CPU === "4" ? 4 : 1);
    const input = page.getByTestId("paper-local-photo");
    try {
      for (let visit = 0; visit < 5; visit++) {
        if (visit) {
          await page.reload({ waitUntil: "domcontentloaded" });
          await expect(input).toBeAttached();
        }
        await page.evaluate(() => document.fonts.ready);
        if (rate !== 1)
          await cdp.send("Emulation.setCPUThrottlingRate", { rate });
        for (let run = 0; run < 3; run++) {
          await input.evaluate((node) => {
            const settle = new Promise<{ feedback: number; visible: number }>(
              (done, reject) => {
                node.addEventListener(
                  "change",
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
          if (pickerMs) {
            const picking = page.waitForEvent("filechooser");
            await page
              .getByRole("button", { name: "Chọn ảnh", exact: true })
              .click();
            const choice = await picking;
            // Simulated time spent in the native picker, only for this measurement.
            await new Promise((resolve) => setTimeout(resolve, pickerMs));
            await choice.setFiles(file);
          } else await input.setInputFiles(file);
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
      expect(uploads).toEqual([]);
      console.log(
        "ViRead paper timings",
        JSON.stringify({
          project: info.project.name,
          rate,
          pickerMs,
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
  const input = page.getByTestId("paper-local-photo");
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
  expect(uploads).toEqual([]);
});

test("a stalled worker yields a manual view, and a closed reader releases pending work", async ({
  page,
}) => {
  const { uploads } = await prepare(page);
  const input = page.getByTestId("paper-local-photo");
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
  await expect.poll(totals).toEqual({ started: 1, stopped: 0 });
  await page.keyboard.press("Escape");
  await expect.poll(totals).toEqual({ started: 1, stopped: 1 });
  await expect(page.getByTestId("paper-dialog")).toHaveCount(0);
  await input.setInputFiles(source);
  await expect(page.getByTestId("paper-view")).toHaveAttribute(
    "data-mode",
    "manual",
  );
  await expect.poll(totals).toEqual({ started: 2, stopped: 2 });
  expect(uploads).toEqual([]);
});

test("a cancelled picker releases the unused worker and losing the connection keeps the free guide", async ({
  page,
}) => {
  const { uploads } = await prepare(page);
  const file = await pageFile(page);
  const choose = page.getByRole("button", { name: "Chọn ảnh", exact: true });
  const input = page.getByTestId("paper-local-photo");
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
  expect(await count()).toEqual({ created: 1, stopped: 0, posted: 0 });
  await input.dispatchEvent("cancel");
  await before.setFiles([]);
  expect(await count()).toEqual({ created: 1, stopped: 1, posted: 0 });
  await expect(page.getByTestId("paper-dialog")).toHaveCount(0);
  await page.context().setOffline(true);
  try {
    await expect.poll(() => page.evaluate(() => navigator.onLine)).toBe(false);
    await (await open()).setFiles(file);
    await expect(page.getByTestId("paper-view")).toHaveAttribute(
      "data-mode",
      "manual",
    );
    await chooseArea(page, 0.5, 0.73);
    await expect(page.getByTestId("paper-strip")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(choose).toBeFocused();
    expect(await count()).toEqual({ created: 1, stopped: 1, posted: 0 });
    expect(uploads).toEqual([]);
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
  await page.evaluate(() => {
    const decode = window.createImageBitmap.bind(window);
    Object.defineProperty(window, "createImageBitmap", {
      configurable: true,
      value: async (file: Blob, options: ImageBitmapOptions) => {
        const source = await decode(
          file,
          Reflect.get(window, "skipResize") ? {} : options,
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
      .getByTestId("paper-local-photo")
      .setInputFiles(
        await pageFile(page, false, skipResize ? -4.5 : 3.5, 3, true),
      );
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
  expect(uploads).toEqual([]);
});
