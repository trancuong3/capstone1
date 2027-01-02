import { test, expect } from "@playwright/test";

test("the story offers a native way back when startup scripts never arrive", async ({
  page,
}) => {
  let dropped = 0;
  let documents = 0;
  page.on("request", (request) => {
    if (request.isNavigationRequest() && request.frame() === page.mainFrame())
      documents++;
  });
  await page.route("**/_next/static/**", (route) => {
    if (route.request().resourceType() !== "script") return route.continue();
    dropped++;
    return route.abort("connectionreset");
  });

  const response = await page.goto("/reading-lab");
  expect(response?.status()).toBe(200);
  expect(dropped).toBeGreaterThan(0);
  const retry = page.getByRole("link", { name: "Mở lại trang đọc" });
  const next = page.getByRole("button", { name: "Đọc tiếp", exact: true });
  const word = page.getByRole("button", { name: "Mây", exact: true });
  await expect(retry).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Máy nghe gì?" }),
  ).toBeDisabled();
  await expect(next).toBeDisabled();
  await expect(word).toBeDisabled();
  expect(documents).toBe(1);

  await page.unroute("**/_next/static/**");
  await retry.click();
  await expect(
    page.getByRole("button", { name: "Máy nghe gì?" }),
  ).toBeEnabled();
  await expect(retry).toBeHidden();
  await expect(next).toBeEnabled();
  await expect(word).toBeEnabled();
  expect(documents).toBe(2);
  await next.click();
  await expect(page.getByText("Cụm 2/4", { exact: true })).toBeVisible();
});

test("small screens keep the story and its next action in view without horizontal scrolling", async ({
  page,
}) => {
  // A 320px browser window with a traditional scrollbar can leave 305px
  // available for the document. Never require a swipe to find the action.
  await page.setViewportSize({ width: 305, height: 625 });
  await page.goto("/reading-lab");
  const navigation = page.getByRole("navigation", {
    name: "Các phần thử nghiệm",
  });
  const next = page.getByRole("button", { name: "Đọc tiếp", exact: true });
  const story = page.getByRole("region", { name: "Cuốn sách trên đồi" });
  await expect(next).toBeEnabled();
  await page.evaluate(() => document.fonts.ready.then(() => true));
  const fits = async () => {
    expect(
      await page.evaluate(
        () =>
          document.documentElement.scrollWidth -
          document.documentElement.clientWidth,
      ),
    ).toBeLessThanOrEqual(1);
  };
  for (const [width, height] of [
    [305, 625],
    [320, 640],
    [360, 720],
    [390, 844],
  ]) {
    await page.setViewportSize({ width, height });
    await fits();
    await expect(next).toBeInViewport({ ratio: 1 });
    await expect(
      story.getByRole("button", { name: "Mây", exact: true }),
    ).toBeInViewport({ ratio: 1 });
    const tabs = await navigation.getByRole("button").evaluateAll((elements) =>
      elements.map((el) => {
        const rect = el.getBoundingClientRect();
        return Math.min(rect.width, rect.height);
      }),
    );
    expect(tabs).toHaveLength(5);
    expect(Math.min(...tabs)).toBeGreaterThanOrEqual(44);
    expect(await page.evaluate(() => window.scrollY)).toBe(0);
  }
  await page.setViewportSize({ width: 320, height: 640 });
  await next.click();
  await expect(story.getByText("Cụm 2/4")).toBeVisible();
  await expect(next).toBeInViewport({ ratio: 1 });
  await expect(
    story.getByRole("button", { name: "Bên", exact: true }),
  ).toBeInViewport({ ratio: 1 });
  await navigation.getByRole("button", { name: "Tư thế đọc" }).click();
  await page.getByRole("button", { name: /Thử với camera trước/ }).click();
  await expect(
    page.getByRole("button", { name: "Bật camera trước" }),
  ).toBeDisabled();
  await fits();
  await navigation.getByRole("button", { name: "Cùng đọc" }).click();
  await expect(story.getByText("Cụm 2/4")).toBeVisible();
  await next.click();
  await expect(story.getByText("Cụm 3/4")).toBeVisible();
  await next.click();
  await expect(story.getByText("Cụm 4/4")).toBeVisible();
  const repeat = story.getByRole("button", { name: "Đọc lại", exact: true });
  await expect(repeat).toBeInViewport({ ratio: 1, timeout: 1500 });
  await fits();
  await repeat.click();
  await expect(story.getByText("Cụm 1/4")).toBeVisible();
  await story.getByRole("button", { name: "sách", exact: true }).click();
  await expect(story.getByText("sắc", { exact: true })).toBeInViewport({
    ratio: 1,
  });
  await expect(next).toBeInViewport({ ratio: 1 });
});

test("The reading lab uses a fictional story, local phonics and measured activity with no permission prompts", async ({
  page,
}, testInfo) => {
  const errors: string[] = [];
  const external: string[] = [];
  const media: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.route("**/*", async (route) => {
    const url = new URL(route.request().url());
    if (url.hostname !== "127.0.0.1") {
      external.push(url.hostname);
      await route.abort();
      return;
    }
    if (
      url.pathname.includes("/audio/voice-previews/") ||
      url.pathname.includes("/reading-lab-assets/")
    )
      media.push(url.pathname);
    await route.continue();
  });
  await page.addInitScript(() => {
    Object.defineProperty(navigator.mediaDevices, "getUserMedia", {
      value: async () => {
        document.documentElement.setAttribute(
          "data-permission-attempt",
          "true",
        );
        throw new Error("No external devices in this test");
      },
    });
  });
  await page.goto("/reading-lab");
  const story = page.getByRole("heading", { name: "Cuốn sách trên đồi" });
  await expect(story).toBeVisible();
  await expect(page.getByText("Cụm 1/4")).toBeVisible();
  await expect(page.getByText("Hỏi ViRead")).toHaveCount(0);
  const source = page.locator("main section");
  await expect(
    source.getByRole("button", { name: "sách", exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole("navigation", { name: "Các phần thử nghiệm" }),
  ).toHaveAttribute("aria-busy", "false");
  await page.evaluate(() => document.fonts.ready.then(() => true));
  await page.screenshot({
    path: testInfo.outputPath("viread-story.png"),
    fullPage: true,
  });
  await source.getByRole("button", { name: "sách", exact: true }).click();
  await expect(page.getByText("sắc", { exact: true })).toBeVisible();
  await source.getByRole("button", { name: "Đọc tiếp" }).dblclick();
  await expect(page.getByText("Cụm 2/4")).toBeVisible();
  await page.getByRole("button", { name: "Kết quả thử" }).click();
  await expect(story).toHaveCount(0);
  await page.getByRole("button", { name: "Cùng đọc" }).click();
  await expect(page.getByText("Cụm 2/4")).toBeVisible();
  await expect(
    source.getByRole("button", { name: "suối,", exact: true }),
  ).toBeVisible();
  for (let i = 0; i < 2; i++)
    await source.getByRole("button", { name: "Đọc tiếp" }).click();
  await expect(page.getByText("Cụm 4/4")).toBeVisible();
  await source.getByRole("button", { name: "Đọc lại" }).click();
  await expect(page.getByText("Cụm 1/4")).toBeVisible();
  expect(media).toHaveLength(0);
  await page.getByRole("button", { name: "Máy nghe gì?" }).click();
  await expect(
    page.getByText("Kiểm tra bản quét", { exact: true }),
  ).toBeVisible();
  await page.getByRole("button", { name: "Lớp học ồn" }).click();
  await expect(page.getByText("Chưa nghe rõ", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Dấu hoặc âm gần nhau" }).click();
  await expect(
    page.getByText("Cần nghe trong câu", { exact: true }),
  ).toBeVisible();
  await page.getByRole("button", { name: "Mây … chân." }).click();
  await expect(page.getByText(/Chưa chấm và không tự điền/)).toBeVisible();
  await page.getByRole("button", { name: "Mây nghĩ chân." }).click();
  await expect(
    page.getByText(/Bé đi tiếp, không bị tính thêm lỗi/),
  ).toBeVisible();
  await page.getByRole("button", { name: "Mây nghỉ chân." }).click();
  await expect(page.getByText(/Bé đã luyện theo cụm/)).toBeVisible();
  const example = page.getByLabel("Câu thử đọc lại");
  for (const [value, sentence] of [
    ["1", "Làn sương mỏng."],
    ["2", "Chú trâu nhỏ."],
    ["3", "Trời nắng đẹp."],
  ]) {
    await example.selectOption(value);
    await expect(page.getByText(/Chọn một bản chép để thử/)).toBeVisible();
    await page.getByRole("button", { name: sentence }).click();
    await expect(page.getByText(/Bé đã luyện theo cụm/)).toBeVisible();
    await expect(
      page.getByText(`Con thử đọc cả cụm “${sentence.slice(0, -1)}” nhé.`, {
        exact: true,
      }),
    ).toBeVisible();
  }
  await page
    .getByRole("button", { name: "Thử lại khi chữ và âm đã rõ" })
    .click();
  await expect(page.getByText("Tiếp tục đọc", { exact: true })).toBeVisible();
  const clear = page.getByText("0/40 khung báo có tiếng khi chỉ có ù", {
    exact: true,
  });
  await expect(clear).toHaveCount(1);
  await expect(
    page.getByText("40/40 khung báo có tiếng khi chỉ có ù", { exact: true }),
  ).toHaveCount(1);
  await page.getByLabel("Tần số tiếng ù").selectOption("60");
  await page.getByRole("slider").press("Home");
  await expect(clear).toHaveCount(2);
  for (const index of ["1", "2"]) {
    const url = page.waitForResponse(
      (res) => res.url().includes("/audio/voice-previews/") && res.ok(),
    );
    await page.getByLabel("Mẫu giọng giáo viên").selectOption(index);
    await url;
    await expect(clear).toHaveCount(2);
  }
  await page.getByRole("slider").press("End");
  await page.getByLabel("Thêm âm bội").check();
  await page.getByRole("button", { name: "Nghe mẫu có tiếng ù" }).click();
  await expect(page.getByRole("button", { name: "Dừng nghe" })).toBeVisible();
  await page.getByRole("button", { name: "Dừng nghe" }).click();
  // The page must stay usable even if optional lab models are not provisioned.
  expect(media.filter((path) => path.includes("/reading-lab-assets/"))).toEqual(
    [],
  );
  await page.route("**/reading-lab-assets/noise/audio-worker.mjs", (route) =>
    route.abort(),
  );
  await page.getByRole("button", { name: "Lọc thử trên máy" }).click();
  await expect(page.getByText(/Máy chưa chạy được bộ lọc này/)).toBeVisible();
  await page.getByRole("button", { name: "Nghe Chưa lọc" }).click();
  await page.getByRole("button", { name: "Dừng nghe Chưa lọc" }).click();
  await page.screenshot({
    path: testInfo.outputPath("viread-noise.png"),
    fullPage: true,
  });
  await page.getByRole("button", { name: "Tư thế đọc" }).click();
  await expect(
    page.getByRole("heading", { name: "Nhắc bé đọc thoải mái" }),
  ).toBeVisible();
  await page.getByRole("button", { name: "Chớp mắt" }).click();
  await expect(
    page.getByText("Chớp mắt thoáng qua không tạo lời nhắc."),
  ).toBeVisible();
  await page.getByRole("button", { name: "Cúi đọc" }).click();
  await expect(page.getByText(/Góc đầu đã thay đổi/)).toBeVisible();
  await page.getByRole("button", { name: "Gần sát khung" }).click();
  await expect(page.getByText(/Trán hoặc cằm đã ra ngoài khung/)).toBeVisible();
  await page.getByRole("button", { name: "Kết quả thử" }).click();
  await expect(
    page.getByRole("heading", { name: "Trước và sau khi chỉnh ViRead" }),
  ).toBeVisible();
  const limits = page.getByRole("region", { name: "ViRead còn nhầm ở đâu?" });
  await expect(limits.getByText("7 ảnh nhiều lỗi hơn")).toBeVisible();
  await limits.getByLabel("Điều kiện chụp").selectOption("fold");
  await expect(limits.getByText("22 ảnh ít lỗi chữ hơn")).toBeVisible();
  await limits.getByLabel("Bộ đọc ảnh").selectOption("fallback");
  await expect(limits.getByText("1 ảnh nhiều lỗi hơn")).toBeVisible();
  await limits.getByRole("button", { name: "Ảnh sách thật" }).click();
  await expect(limits.getByText(/1\.051\s*\/\s*3\.090/)).toBeVisible();
  await expect(limits.getByText("187,1 xuống 18,1 ms")).toBeVisible();
  await limits.getByLabel("Nhóm ảnh sách thật").selectOption("odd");
  await expect(limits.getByText("1 ảnh tìm được ít hơn")).toBeVisible();
  await expect(limits.getByText(/1\.100\s*\/\s*2\.316/)).toBeVisible();
  await limits.getByRole("button", { name: "Đọc theo cụm" }).click();
  await expect(limits.getByText(/106\s*\/\s*128/)).toBeVisible();
  await limits.getByLabel("Vị trí tiếng cần đọc").selectOption("edges");
  await expect(limits.getByText(/62\s*\/\s*128/)).toBeVisible();
  await limits.getByLabel("Nền khi đọc cụm").selectOption("cafeteria0");
  await expect(limits.getByText(/19\s*\/\s*32/)).toBeVisible();
  await limits.getByRole("button", { name: "Khung camera" }).click();
  await expect(limits.getByText(/24\s*\/\s*24/)).toBeVisible();
  await expect(limits.getByText(/Chưa thử trên trẻ/)).toBeVisible();
  await limits.getByLabel("Nguồn thử camera").selectOption("video");
  await expect(limits.getByText(/3\.299\s*\/\s*3\.456/)).toBeVisible();
  await expect(limits.getByText(/2\.450\s*\/\s*2\.474/)).toBeVisible();
  await expect(
    limits.getByText("Không có lời nhắc về mí mắt trong cả tám video."),
  ).toBeVisible();
  await expect(limits.getByText(/ở 4 khung/)).toBeVisible();
  await expect(limits.getByText("14/16 lần", { exact: true })).toBeVisible();
  await expect(limits.getByText(/0\/64 lần nhắc nhầm/)).toBeVisible();
  await expect(page.locator("html")).toHaveJSProperty(
    "scrollWidth",
    await page.evaluate(() => document.documentElement.clientWidth),
  );
  await limits.getByRole("button", { name: "Ảnh có nhiễu" }).click();
  await page.screenshot({
    path: testInfo.outputPath("viread-results.png"),
    fullPage: true,
  });
  expect(media.filter((path) => path.includes("/ocr/"))).toEqual([]);
  const openExamples = page.getByRole("button", { name: /Đối chiếu 63 ảnh/ });
  // A cold Next development server compiles this local-only route on demand.
  const report = page.waitForResponse(
    (response) =>
      response.url().endsWith("/reading-lab-assets/ocr/examples.json") &&
      response.ok(),
  );
  await openExamples.click();
  await report;
  await expect(page.getByText(/Tên An và tiếng/)).toBeVisible();
  const regions = page.getByRole("region", {
    name: "Giọng vùng miền có được nghe rõ hơn?",
  });
  await expect(regions.getByText("Từ 183 xuống 170 lỗi")).toBeVisible();
  await expect(regions.getByText(/96 đoạn vẫn có lỗi/)).toBeVisible();
  await expect(
    page.getByText(/Ảnh vốn đúng chiều giữ nguyên kết quả/),
  ).toBeVisible();
  const samples = page.getByRole("combobox", { name: "Ảnh mẫu" });
  await expect(samples.locator("option")).toHaveCount(63);
  await page.getByRole("button", { name: "Phát sinh lỗi" }).click();
  const examples = page.locator("#ocr-examples-view");
  await expect(examples.getByText(/Chữ “gốc” thành “góc”/)).toBeVisible();
  await expect(examples.locator("mark")).toHaveText("ó");
  await expect(examples.getByRole("img")).toHaveJSProperty(
    "naturalHeight",
    301,
  );
  await examples.scrollIntoViewIfNeeded();
  await page.screenshot({
    path: testInfo.outputPath("viread-ocr.png"),
    fullPage: true,
  });
  await samples.selectOption("vi_childrens_font_03");
  await expect(examples.getByRole("status")).toHaveText(
    "Số lỗi ký tự trên ảnh này từ 23 thành 24. ViRead chỉ mở trang sau khi kiểm tra chính tả và nội dung.",
  );
  await samples.selectOption("vi_small_text_01");
  await expect(examples.getByText(/đổi “cành” thành “cảnh”/)).toBeVisible();
  await expect(examples.getByRole("img")).toHaveJSProperty(
    "naturalHeight",
    165,
  );
  expect(
    await page.evaluate(() => document.documentElement.scrollWidth),
  ).toBeLessThanOrEqual(page.viewportSize()!.width);
  await openExamples.click();
  await expect(examples).toBeHidden();
  await page.getByRole("button", { name: "Sách giấy" }).click();
  await expect(
    page.getByText(
      /ViRead kiểm tra chính tả và xem nội dung có phù hợp với trẻ không/,
    ),
  ).toBeVisible();
  expect(
    await page.evaluate(() => document.documentElement.scrollWidth),
  ).toBeLessThanOrEqual(page.viewportSize()!.width);
  expect(
    await page.locator("html").getAttribute("data-permission-attempt"),
  ).toBeNull();
  expect(
    media.filter((path) => path.includes("/audio/voice-previews/")),
  ).toHaveLength(3);
  expect(external).toEqual([]);
  expect(errors).toEqual([]);
});

test("The story still works if an installed voice stops responding", async ({
  page,
}) => {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.addInitScript(() => {
    Object.defineProperty(window, "speechSynthesis", {
      value: {
        getVoices: () => [{ lang: "vi-VN", localService: true }],
        speak: () => {
          throw new Error("Device lost");
        },
        cancel: () => undefined,
      },
    });
    Object.defineProperty(window, "SpeechSynthesisUtterance", {
      value: class {},
    });
  });
  await page.goto("/reading-lab");
  await page.getByRole("button", { name: "Nghe truyện", exact: true }).click();
  await expect(page.getByText(/Máy chưa đọc mẫu được/)).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Dừng", exact: true }),
  ).toHaveCount(0);
  await page.getByRole("button", { name: "Đọc tiếp" }).click();
  await expect(page.getByText("Cụm 2/4")).toBeVisible();
  expect(errors).toEqual([]);
});

test("one tap narrates four phrases locally and a panel switch silences the story", async ({
  page,
}) => {
  await page.addInitScript(() => {
    let current: SpeechSynthesisUtterance | null = null;
    const narrator = {
      lang: "vi-VN",
      localService: true,
      name: "Vietnamese fixture",
      voiceURI: "fixture:vi-VN",
    };
    Object.defineProperty(window, "speechSynthesis", {
      value: {
        getVoices: () => [narrator],
        speak: (value: SpeechSynthesisUtterance) => {
          current = value;
          document.documentElement.dataset.spokenPhrase = value.text;
        },
        cancel: () => {
          current = null;
          document.documentElement.dataset.spokenPhrase = "stopped";
        },
      },
    });
    Object.defineProperty(window, "SpeechSynthesisUtterance", {
      value: class {
        constructor(public text: string) {}
      },
    });
    document.addEventListener("test-end-phrase", () => {
      current?.onend?.(new Event("end") as SpeechSynthesisEvent);
    });
  });
  await page.goto("/reading-lab");
  const html = page.locator("html");
  await page.getByRole("button", { name: "Nghe truyện", exact: true }).click();
  const phrases = [
    "Mây mang sách lên đồi.",
    "Bên suối, Mây gặp Na.",
    "Hai bạn ngồi dưới gốc cây.",
    "Từng trang sách mở ra một khu rừng.",
  ];
  for (const [index, text] of phrases.entries()) {
    await expect(html).toHaveAttribute("data-spoken-phrase", text);
    await expect(page.getByText(`Cụm ${index + 1}/4`)).toBeVisible();
    if (index < phrases.length - 1)
      await page.evaluate(() =>
        document.dispatchEvent(new Event("test-end-phrase")),
      );
  }
  await page.getByRole("button", { name: "Kết quả thử" }).click();
  await expect(html).toHaveAttribute("data-spoken-phrase", "stopped");
  await page.getByRole("button", { name: "Cùng đọc" }).click();
  await expect(page.getByText("Cụm 4/4")).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Đọc lại", exact: true }),
  ).toBeVisible();
  await expect(html).toHaveAttribute("data-spoken-phrase", "stopped");
});
