import { expect, test } from "@playwright/test";
import {
  choiceButtonByLetter,
  installComprehensionHarness,
} from "./comprehension-upgrade-fixtures";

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
    const hint = page.getByText("Chạm đáp án hoặc nói", { exact: false });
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
