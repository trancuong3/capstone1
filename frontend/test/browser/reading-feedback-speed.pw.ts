import { expect, test } from "@playwright/test";
import {
  DEFAULT_COMPREHENSION_QUESTIONS,
  choiceButtonByLetter,
  installComprehensionHarness,
} from "./comprehension-upgrade-fixtures";

const shortQuestion = {
  ...DEFAULT_COMPREHENSION_QUESTIONS[0],
  type: "CLOZE" as const,
  prompt:
    "Điền từ còn thiếu: Giờ ra chơi, sân trường ___ ràng tiếng cười dưới bóng cây bàng xanh.",
  correct: "rộn",
  choices: [
    { id: "A", label: "cửa", value: "cửa" },
    { id: "B", label: "cao", value: "cao" },
    { id: "C", label: "nắng", value: "nắng" },
    { id: "D", label: "rộn", value: "rộn" },
  ] as const,
};

test("short answers appear before settings and a child can tap D without waiting for speech", async ({
  page,
}, testInfo) => {
  const question = shortQuestion;
  const harness = await installComprehensionHarness(page, {
    holdTts: true,
    holdAnswers: true,
    questions: [question, DEFAULT_COMPREHENSION_QUESTIONS[1]],
  });
  const last = choiceButtonByLetter(page, "D");
  await expect(last).toBeEnabled();
  const mobile = testInfo.project.name === "mobile";
  for (const [width, height] of mobile
    ? [
        [390, 844],
        [360, 740],
        [320, 568],
      ]
    : [[1440, 1000]]) {
    await page.setViewportSize({ width, height });
    await page.evaluate(async () => {
      await document.fonts.ready;
      window.scrollTo(0, 0);
    });
    const boxes = await page
      .locator("button[data-choice-state]")
      .evaluateAll((elements) =>
        elements.map((button) => {
          const box = button.getBoundingClientRect();
          return {
            top: box.top,
            bottom: box.bottom,
            height: box.height,
            width: box.width,
            right: box.right,
          };
        }),
      );
    await page.screenshot({
      path: testInfo.outputPath(`answers-${width}.png`),
    });
    expect(boxes).toHaveLength(4);
    for (const box of boxes) {
      expect(Math.min(box.width, box.height)).toBeGreaterThanOrEqual(44);
      expect(box.right).toBeLessThanOrEqual(width + 1);
    }
    const shown = boxes.filter(
      (box) => box.top >= 0 && box.bottom <= height + 1,
    );
    expect(shown.length, `complete answers on ${width} × ${height}`).toBe(4);
    for (const name of ["Nghe lại", "Tạm dừng nghe", "Gợi ý"]) {
      const control = page.getByRole("button", { name, exact: true });
      await expect(control).toBeInViewport({ ratio: 1 });
      expect((await control.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    }
    for (const control of [
      page.getByRole("button", { name: /Giọng đọc/ }),
      page.getByRole("checkbox", { name: "Tự chuyển câu" }),
      page.getByRole("button", { name: "Bỏ qua và xem kết quả" }),
    ]) {
      await expect(control).toBeVisible();
      expect((await control.boundingBox())!.y).toBeGreaterThanOrEqual(
        boxes[3].bottom,
      );
    }
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth),
    ).toBeLessThanOrEqual(width);
  }
  await last.click();
  expect(await harness.waitForPendingAnswer()).toEqual({
    questionId: question.id,
    answer: "rộn",
  });
  harness.releasePendingAnswer();
  await expect(last).toHaveAttribute("data-choice-state", "correct");
  expect(harness.answerRequests).toEqual([
    { questionId: question.id, answer: "rộn", isCorrect: true },
  ]);
  expect(harness.pageErrors).toEqual([]);
});

test("voice answers include D without a scroll and a long answer keeps its whole text", async ({
  page,
}, testInfo) => {
  const mobile = testInfo.project.name === "mobile";
  if (mobile) await page.setViewportSize({ width: 320, height: 568 });
  const longChoice =
    "Chiếc thuyền nhỏ lướt qua dưới những tán cây rợp bóng bên bờ suối.";
  const longQuestion = {
    ...DEFAULT_COMPREHENSION_QUESTIONS[1],
    choices: [
      ...DEFAULT_COMPREHENSION_QUESTIONS[1].choices,
      { id: "D" as const, label: longChoice, value: longChoice },
    ],
  };
  const harness = await installComprehensionHarness(page, {
    questions: [shortQuestion, longQuestion],
  });
  await harness.waitForListening();
  await expect(
    page.getByText("Chạm đáp án hoặc nói A, B, C, D", { exact: true }),
  ).toBeVisible();
  expect(await page.evaluate(() => window.scrollY)).toBe(0);
  for (const letter of ["A", "B", "C", "D"] as const) {
    await expect(choiceButtonByLetter(page, letter)).toBeInViewport({
      ratio: 1,
    });
  }
  await page.screenshot({ path: testInfo.outputPath("listening-four.png") });
  await harness.speech.say("con chọn D");
  await expect
    .poll(() => harness.answerRequests)
    .toEqual([
      { questionId: shortQuestion.id, answer: "rộn", isCorrect: true },
    ]);
  await harness.waitForListening({ minInstances: 2, waitAfterTtsMs: 0 });
  const long = choiceButtonByLetter(page, "D");
  await expect(long).toContainText(longChoice);
  await expect(long).toBeInViewport({ ratio: 1 });
  const label = long.getByText(longChoice, { exact: true });
  expect(
    await label.evaluate(
      (node) =>
        node.scrollWidth <= node.clientWidth + 1 &&
        node.scrollHeight <= node.clientHeight + 1,
    ),
  ).toBe(true);
  const controls = page.locator("button[data-choice-state]");
  const tops = await controls.evaluateAll((items) =>
    items.map((node) => node.getBoundingClientRect().top),
  );
  expect(tops[1]).toBeGreaterThan(tops[0]);
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= innerWidth,
    ),
  ).toBe(true);
  await page.screenshot({ path: testInfo.outputPath("listening-long.png") });
  expect(harness.answerRequests).toHaveLength(1);
  expect(harness.pageErrors).toEqual([]);
});

// Observe the DOM, not Playwright's polling or the time the child takes to choose.
test("A quick answer shows feedback without waiting for a fixed countdown", async ({
  page,
}, testInfo) => {
  const harness = await installComprehensionHarness(page, {
    answerDelayMs: 100,
    holdTts: true,
  });
  const choice = choiceButtonByLetter(page, "B");
  await expect(choice).toBeEnabled();
  const elapsed = await choice.evaluate((node) => {
    if (!(node instanceof HTMLButtonElement))
      throw new Error("Expected a button");
    return new Promise<number>((resolve, reject) => {
      const started = performance.now();
      const timer = window.setTimeout(() => {
        observer.disconnect();
        reject(new Error("Missing graded feedback"));
      }, 6000);
      const observer = new MutationObserver(() => {
        if (node.getAttribute("data-choice-state") !== "correct") return;
        observer.disconnect();
        window.clearTimeout(timer);
        resolve(performance.now() - started);
      });
      observer.observe(node, {
        attributes: true,
        attributeFilter: ["data-choice-state"],
      });
      node.click();
      node.click();
    });
  });
  console.log(
    "ViRead feedback",
    testInfo.project.name,
    Math.round(elapsed),
    "ms",
  );
  expect(harness.answerRequests).toHaveLength(1);
  expect(elapsed).toBeLessThan(1500);
  await expect(choice).toBeDisabled();
});

test("a reader can hold the explanation and continue without recording another answer", async ({
  page,
}, testInfo) => {
  const harness = await installComprehensionHarness(page, {
    answerDelayMs: 100,
    holdTts: true,
  });
  const pace = page.getByRole("checkbox", { name: "Tự chuyển câu" });
  await expect(pace).toBeChecked();
  if (testInfo.project.name === "mobile") {
    // During the question narration the microphone is not accepting answers.
    const hint = page.getByText("Chạm vào đáp án con chọn.", { exact: true });
    await expect(hint).toBeVisible();
    await expect(
      page.getByRole("button", { name: "Gợi ý", exact: true }),
    ).toBeVisible();
    for (const width of [390, 360, 320]) {
      await page.setViewportSize({ width, height: width === 320 ? 568 : 844 });
      const lines = await hint.evaluate(async (element) => {
        await document.fonts.ready;
        return Math.round(
          element.getBoundingClientRect().height /
            parseFloat(getComputedStyle(element).lineHeight),
        );
      });
      expect(lines, `answer hint at ${width}px`).toBeLessThanOrEqual(3);
    }
  }
  await pace.uncheck();
  await page.screenshot({
    path: testInfo.outputPath("question.png"),
    fullPage: true,
  });
  await choiceButtonByLetter(page, "B").click();
  const next = page.getByRole("button", { name: "Câu tiếp theo", exact: true });
  await expect(next).toBeEnabled();
  await page.screenshot({
    path: testInfo.outputPath("hold-feedback.png"),
    fullPage: true,
  });
  expect(
    await page.evaluate(
      () =>
        document.documentElement.scrollWidth <=
        document.documentElement.clientWidth,
    ),
  ).toBe(true);
  await next.click();
  await expect(
    page.getByText(harness.questions[1].prompt, { exact: true }),
  ).toBeVisible();
  await expect(pace).not.toBeChecked();
  expect(harness.answerRequests).toHaveLength(1);
  expect(harness.pageErrors).toEqual([]);
});
