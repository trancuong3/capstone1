import { expect, test } from "@playwright/test";
import {
  assertChoiceStateAndColor,
  assertInsideViewport,
  assertMinTouchTarget,
  assertNoHorizontalOverflow,
  assertNoOverlap,
  assertReadableContrast,
  assertToolbarRowAligned,
  choiceButtonByLabel,
  choiceButtonByLetter,
  DEFAULT_COMPREHENSION_QUESTIONS,
  installComprehensionHarness,
  saveEvidenceScreenshot,
  type QuizQuestionFixture,
} from "./comprehension-upgrade-fixtures";

const PAUSE_OR_ENABLE_MIC_REGEX =
  /Tạm dừng nghe|Bật nghe giọng nói|Tiếp tục nghe/i;
const RESUME_MIC_REGEX = /Bật nghe giọng nói|Tiếp tục nghe/i;

test.describe("Tier 1 — Comprehension Feature Coverage (Touch, Voice, Highlight & Anti-Spoiler)", () => {
  test("T1.1: GET /next never leaks expected answers and touch selection transitions default -> yellow checking -> green correct", async ({
    page,
  }) => {
    const harness = await installComprehensionHarness(page, {
      holdAnswers: true,
      holdTts: true,
    });

    await test.step("Render Image 1 comprehension screen and verify GET /next anti-spoiler contract", async () => {
      await expect(
        page.getByRole("heading", { name: "Mình cùng trả lời nhé" }),
      ).toBeVisible();
      await expect(page.getByText("Câu 1/3")).toBeVisible();
      await expect(
        page.getByText("Khi vừa thức dậy, bé Thỏ nhìn thấy gì ở ngoài cửa sổ?"),
      ).toBeVisible();
      await expect(choiceButtonByLetter(page, "A")).toContainText(
        "Một chú chim nhỏ",
      );
      await expect(choiceButtonByLetter(page, "B")).toContainText(
        "Ông mặt trời to tròn",
      );
      await expect(choiceButtonByLetter(page, "C")).toContainText(
        "Những bông hoa hồng",
      );

      expect(harness.nextPayloads.length).toBeGreaterThanOrEqual(1);
      for (const payload of harness.nextPayloads) {
        expect(payload).not.toHaveProperty("expected_answer");
        expect(payload).not.toHaveProperty("correct_answer");
        const q = payload.question as Record<string, unknown> | null;
        if (q) {
          expect(q).not.toHaveProperty("expected_answer");
          expect(q).not.toHaveProperty("correct_answer");
        }
      }
    });

    const choiceA = choiceButtonByLetter(page, "A");
    const choiceB = choiceButtonByLetter(page, "B");
    const choiceC = choiceButtonByLetter(page, "C");

    await test.step("Initial choices expose default state with readable contrast", async () => {
      await expect(choiceA).toHaveAttribute("data-choice-state", "default");
      await expect(choiceB).toHaveAttribute("data-choice-state", "default");
      await expect(choiceC).toHaveAttribute("data-choice-state", "default");
      await assertReadableContrast(choiceB);
    });

    await test.step("Tapping choice B enters yellow checking state while POST /answer is in flight", async () => {
      await choiceB.click();
      const pending = await harness.waitForPendingAnswer();
      expect(pending.answer).toBe("Ông mặt trời to tròn");

      await assertChoiceStateAndColor(choiceB, "checking");
      await assertReadableContrast(choiceB);
      await expect(
        page.getByTestId("comprehension-answer-evaluating-progress"),
      ).toBeVisible();
    });

    await test.step("Releasing correct response transitions choice B to green correct state", async () => {
      harness.releasePendingAnswer();
      await assertChoiceStateAndColor(choiceB, "correct");
      await assertReadableContrast(choiceB);
      await expect(choiceB).toBeDisabled();
      harness.setHoldTts(false);
      harness.releasePendingTts();
      await expect(page.getByText("Câu 2/3")).toBeVisible();
      expect(harness.answerRequests).toHaveLength(1);
    });
  });

  test("T1.2: Touch wrong answer turns chosen option yellow -> red and highlights correct_answer green", async ({
    page,
  }) => {
    const harness = await installComprehensionHarness(page, {
      holdAnswers: true,
    });

    const choiceA = choiceButtonByLetter(page, "A");
    const choiceB = choiceButtonByLetter(page, "B");
    const choiceC = choiceButtonByLetter(page, "C");

    await expect(choiceA).toHaveAttribute("data-choice-state", "default");
    await choiceA.click();

    const pending = await harness.waitForPendingAnswer();
    expect(pending.answer).toBe("Một chú chim nhỏ");

    await assertChoiceStateAndColor(choiceA, "checking");
    harness.releasePendingAnswer();

    await assertChoiceStateAndColor(choiceA, "wrong");
    await assertReadableContrast(choiceA);
    await assertChoiceStateAndColor(choiceB, "correct");
    await assertReadableContrast(choiceB);
    await expect(choiceC).toHaveAttribute("data-choice-state", "default");
  });

  test("T1.3: voice answers reveal exactly once before advancing, including a missed last question", async ({
    page,
  }) => {
    const harness = await installComprehensionHarness(page, {
      holdAnswers: true,
    });
    const turns = [
      { say: "đáp án á", letter: "A", answer: "Một chú chim nhỏ", right: "B" },
      { say: "cờ", letter: "C", answer: "Bác gấu nâu", right: "A" },
      { say: "B", letter: "B", answer: "Chiếc lá vàng", right: "C" },
    ] as const;
    for (const [index, turn] of turns.entries()) {
      await expect(page.getByText(`Câu ${index + 1}/3`)).toBeVisible();
      await harness.waitForListening({ minInstances: index + 1 });
      expect(await harness.speech.activeMaxAlternatives()).toBe(3);
      await harness.speech.say(turn.say);
      expect((await harness.waitForPendingAnswer()).answer).toBe(turn.answer);
      const chosen = choiceButtonByLetter(page, turn.letter);
      const right = choiceButtonByLetter(page, turn.right);
      await assertChoiceStateAndColor(chosen, "checking");
      harness.releasePendingAnswer();
      await assertChoiceStateAndColor(chosen, "wrong");
      await assertChoiceStateAndColor(right, "correct");
      await expect(right).toBeDisabled();
    }
    await expect(
      page.getByRole("heading", {
        name: /Buổi đọc đã hoàn thành|Đã lưu tiến độ đọc/i,
      }),
    ).toBeVisible();
    expect(harness.answerRequests).toHaveLength(3);
  });

  test("T1.5: the skip button and spoken skip each advance one question without grading", async ({
    page,
  }) => {
    const harness = await installComprehensionHarness(page);
    const skip = page.getByRole("button", {
      name: "Bỏ qua câu này",
      exact: true,
    });
    await expect(skip).toBeVisible();
    await assertMinTouchTarget(skip, 44, "skip-question");
    await skip.click();
    await expect(page.getByText("Câu 2/3")).toBeVisible();
    await harness.waitForListening();
    await harness.speech.say("bỏ qua câu này");
    await expect(page.getByText("Câu 3/3")).toBeVisible();
    await skip.click();
    await expect(
      page.getByRole("heading", {
        name: /Buổi đọc đã hoàn thành|Đã lưu tiến độ đọc/i,
      }),
    ).toBeVisible();
    expect(harness.answerRequests).toHaveLength(0);
    expect(harness.apiState.unexpected).toEqual([]);
  });

  test("T1.6: a spoken request for a clue stays ungraded and returns to the same question", async ({
    page,
  }) => {
    const harness = await installComprehensionHarness(page, {
      holdAnswers: true,
    });
    await harness.waitForListening({ minInstances: 1 });
    const clue = "Bé Thỏ thấy … đang tỏa nắng ấm.";
    const start = await harness.speech.count();
    await harness.speech.say("Cô ơi, con chưa biết ạ");
    await expect(page.getByText(clue, { exact: true })).toBeVisible();
    await expect(page.getByText(harness.questions[0]!.prompt)).toBeVisible();
    expect(harness.pendingAnswerCount()).toBe(0);
    expect(harness.answerRequests).toHaveLength(0);
    await harness.waitForListening({ minInstances: start + 1 });
    await harness.speech.say("mặt trời");
    const pending = await harness.waitForPendingAnswer();
    expect(pending.questionId).toBe(harness.questions[0]!.id);
    expect(pending.answer).toBe("Ông mặt trời to tròn");
    expect(harness.pendingAnswerCount()).toBe(1);
    harness.releasePendingAnswer();
    await expect.poll(() => harness.answerRequests.length).toBe(1);
    await assertNoHorizontalOverflow(page);
  });

  test("T1.4: Spoken full option text & natural partial phrases ('chim nhỏ', 'mặt trời', 'hoa hồng') select matching options", async ({
    page,
  }) => {
    const fourQuestions: readonly QuizQuestionFixture[] = [
      ...DEFAULT_COMPREHENSION_QUESTIONS,
      {
        id: "81000000-0000-4000-8000-000000000004",
        type: "FACTUAL",
        prompt: "Bé Thỏ thích nhất điều gì vào buổi sáng?",
        correct: "Ông mặt trời to tròn",
        story_hint: "Buổi sáng bé Thỏ ngắm ông mặt trời to tròn rực rỡ.",
        choices: DEFAULT_COMPREHENSION_QUESTIONS[0]!.choices,
      },
    ];
    const harness = await installComprehensionHarness(page, {
      questions: fourQuestions,
      holdAnswers: true,
    });

    let listeningCount = 1;
    await harness.waitForListening({ minInstances: listeningCount });

    // Q1: partial "chim nhỏ" -> A (wrong), B is revealed automatically.
    await harness.speech.say("chim nhỏ");
    expect((await harness.waitForPendingAnswer()).answer).toBe(
      "Một chú chim nhỏ",
    );
    await assertChoiceStateAndColor(
      choiceButtonByLabel(page, "Một chú chim nhỏ"),
      "checking",
    );
    harness.releasePendingAnswer();
    await assertChoiceStateAndColor(
      choiceButtonByLabel(page, "Một chú chim nhỏ"),
      "wrong",
    );

    await assertChoiceStateAndColor(
      choiceButtonByLabel(page, "Ông mặt trời to tròn"),
      "correct",
    );
    await expect(page.getByText("Câu 2/4")).toBeVisible();

    // Q2: full text "Một chú chim nhỏ" -> A (correct)
    listeningCount += 1;
    await harness.waitForListening({ minInstances: listeningCount });
    await harness.speech.say("Một chú chim nhỏ");
    expect((await harness.waitForPendingAnswer()).answer).toBe(
      "Một chú chim nhỏ",
    );
    harness.releasePendingAnswer();
    await expect(page.getByText("Câu 3/4")).toBeVisible();

    // Q3: partial "hoa hồng" -> C (correct)
    listeningCount += 1;
    await harness.waitForListening({ minInstances: listeningCount });
    await harness.speech.say("hoa hồng");
    expect((await harness.waitForPendingAnswer()).answer).toBe(
      "Những bông hoa hồng",
    );
    harness.releasePendingAnswer();
    await expect(page.getByText("Câu 4/4")).toBeVisible();

    // Q4: partial "mặt trời" -> B (correct)
    listeningCount += 1;
    await harness.waitForListening({ minInstances: listeningCount });
    await harness.speech.say("mặt trời");
    expect((await harness.waitForPendingAnswer()).answer).toBe(
      "Ông mặt trời to tròn",
    );
    harness.setHoldTts(true);
    harness.releasePendingAnswer();
    await assertChoiceStateAndColor(
      choiceButtonByLabel(page, "Ông mặt trời to tròn"),
      "correct",
    );
    harness.releasePendingTts();
  });
});

test.describe("Tier 2 — Boundary & Corner Cases (Guards, Double-Tap, Recovery & Responsive Geometry)", () => {
  test("A paused answer C replays on demand from zero, with no D, answer submission or microphone", async ({
    page,
  }) => {
    const source = DEFAULT_COMPREHENSION_QUESTIONS[0]!;
    const question = {
      ...source,
      choices: [
        ...source.choices,
        { id: "D" as const, label: "Một đám mây", value: "Một đám mây" },
      ],
    };
    const lengths = [140, 180, 220, 1200, 260];
    const labels = [
      source.prompt,
      ...question.choices.map(({ id, label }) => "Đáp án " + id + ": " + label),
    ];
    // Preloads include D, so HTTP calls alone cannot tell us which clips played.
    const played: Array<{ start: number; length: number }> = [];
    await page.exposeFunction(
      "trackQuizClip",
      (clip: { start: number; length: number }) => {
        played.push(clip);
      },
    );
    await page.addInitScript(() => {
      const play = HTMLMediaElement.prototype.play;
      let interrupted = false;
      HTMLMediaElement.prototype.play = function () {
        if (this.src.startsWith("blob:")) {
          const start = this.currentTime;
          this.addEventListener(
            "playing",
            () => {
              const length = Math.round(this.duration * 1000);
              if (length < 100) return;
              void (
                window as unknown as {
                  trackQuizClip: (data: {
                    start: number;
                    length: number;
                  }) => Promise<void>;
                }
              ).trackQuizClip({ start, length });
              if (length === 1200 && !interrupted) {
                interrupted = true;
                const interrupt = () => {
                  if (this.paused || this.ended) return;
                  if (this.currentTime >= 0.1) this.pause();
                  else requestAnimationFrame(interrupt);
                };
                requestAnimationFrame(interrupt);
              }
            },
            { once: true },
          );
        }
        return play.call(this);
      };
    });
    const harness = await installComprehensionHarness(page, {
      questions: [question],
      ttsDurationMs: (text) => lengths[labels.indexOf(text)] ?? 300,
    });
    const toolbar = page.getByTestId("comprehension-audio-toolbar");
    const interrupted = page.getByText(/Âm thanh bị gián đoạn/);
    await expect(interrupted).toBeVisible();
    await expect(interrupted).toContainText("Nghe lại riêng đáp án C");
    const replay = toolbar.getByRole("button", {
      name: "Nghe lại",
      exact: true,
    });
    await expect(replay).toHaveAccessibleDescription("Chỉ đọc đáp án C");
    await expect(
      toolbar.getByRole("button", { name: RESUME_MIC_REGEX }),
    ).toBeEnabled();
    expect(played.map((item) => item.length)).toEqual(lengths.slice(0, 4));
    // A short trip to another app cancels audio, but the next explicit tap
    // still belongs to the unfinished choice on this question.
    await page.evaluate(() => {
      document.dispatchEvent(new Event("viread:android-background"));
      window.dispatchEvent(new Event("pagehide"));
    });
    await page.evaluate(() => {
      window.dispatchEvent(new Event("pageshow"));
      document.dispatchEvent(new Event("viread:android-resume"));
    });
    await expect(replay).toHaveAccessibleDescription("Chỉ đọc đáp án C");
    expect(await harness.speech.totalStartCount()).toBe(0);
    // This short question and its four choices should fit together, even
    // while the invitation to replay C takes up two lines on a small phone.
    const prompt = page.getByText(source.prompt, { exact: true });
    await expect(prompt).toBeInViewport({ ratio: 1 });
    await expect(toolbar).toBeInViewport({ ratio: 1 });
    await assertNoHorizontalOverflow(page);
    for (const { id } of question.choices) {
      const answer = choiceButtonByLetter(page, id);
      await expect(answer).toBeInViewport({ ratio: 1 });
      await assertMinTouchTarget(answer, 44, "choice " + id);
    }
    await replay.click();
    await expect(
      toolbar.getByRole("button", { name: "Dừng phát" }),
    ).toBeEnabled();
    await expect(interrupted).toHaveCount(0);
    await expect(
      page.getByText("Chỉ đọc đáp án C", { exact: true }),
    ).toBeVisible();
    await expect(page.getByText(/đang đọc câu hỏi/i)).toHaveCount(0);
    await expect(
      toolbar.getByRole("button", { name: RESUME_MIC_REGEX }),
    ).toBeEnabled();
    await expect(replay).toHaveAccessibleDescription("Chỉ đọc đáp án C");
    await expect(page.getByText(source.prompt, { exact: true })).toBeVisible();
    expect(played.map((item) => item.length)).toEqual([
      140, 180, 220, 1200, 1200,
    ]);
    expect(played.at(-1)?.start).toBe(0);
    expect(await harness.speech.totalStartCount()).toBe(0);
    expect(harness.answerRequests).toHaveLength(0);
    expect(harness.pageErrors).toEqual([]);
  });

  test("Larger text scales both the question and the answers without clipping the controls", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 320, height: 568 });
    const source = DEFAULT_COMPREHENSION_QUESTIONS[0]!;
    await installComprehensionHarness(page, {
      questions: [source],
      holdTts: true,
    });
    const prompt = page.getByText(source.prompt, { exact: true });
    const choice = choiceButtonByLetter(page, "C").getByText(
      source.choices[2]!.label,
      { exact: true },
    );
    const toolbar = page.getByTestId("comprehension-audio-toolbar");
    await toolbar.getByRole("button", { name: /Tạm dừng nghe/ }).click();
    const badge = page.getByText("Đã tạm dừng mic", { exact: true });
    await expect(badge).toBeVisible();
    const measure = (el: Element) => parseFloat(getComputedStyle(el).fontSize);
    const promptFont = await prompt.evaluate(measure);
    const choiceFont = await choice.evaluate(measure);
    await page.addStyleTag({ content: "html { font-size: 200% !important }" });
    await page.evaluate(async () => {
      await document.fonts.ready;
    });
    expect.soft(await prompt.evaluate(measure)).toBeCloseTo(2 * promptFont, 0);
    expect.soft(await choice.evaluate(measure)).toBeCloseTo(2 * choiceFont, 0);
    await assertNoHorizontalOverflow(page);
    const skip = page.getByRole("button", { name: "Bỏ qua và xem kết quả" });
    for (const node of [badge, skip, prompt, choice]) {
      const fits = await node.evaluate((el) => {
        const bounds = el.getBoundingClientRect();
        return (
          bounds.x >= -1 &&
          bounds.right <= window.innerWidth + 1 &&
          el.scrollWidth <= el.clientWidth + 1 &&
          el.scrollHeight <= el.clientHeight + 1
        );
      });
      expect.soft(fits).toBe(true);
    }
    const lineSpacing = await skip.evaluate((el) => {
      const style = getComputedStyle(el);
      return parseFloat(style.lineHeight) / parseFloat(style.fontSize);
    });
    expect.soft(lineSpacing).toBeGreaterThanOrEqual(1.1);
    await skip.click({ trial: true });
    await choiceButtonByLetter(page, "C").click({ trial: true });
  });

  test("After one reminder and a 12-second break, replay keeps the microphone off until enabled", async ({
    page,
  }) => {
    await page.clock.install();
    let submitted = 0;
    page.on("request", (request) => {
      if (
        request.method() === "POST" &&
        new URL(request.url()).pathname.endsWith("/answer")
      ) {
        submitted++;
      }
    });
    const harness = await installComprehensionHarness(page, {
      holdAnswers: true,
    });
    const question = page.getByText(
      DEFAULT_COMPREHENSION_QUESTIONS[0]!.prompt,
      { exact: true },
    );
    await harness.waitForListening({ waitAfterTtsMs: 0 });
    const first = await harness.speech.totalStartCount();
    await page.clock.fastForward(10_050);
    await harness.waitForListening({
      minTotalStarts: first + 1,
      waitAfterTtsMs: 0,
    });
    await page.clock.fastForward(12_050);
    const paused = page.getByText("Đã tạm dừng mic", { exact: true });
    const enable = page.getByRole("button", { name: RESUME_MIC_REGEX });
    await expect(paused).toBeVisible();
    await expect(question).toBeVisible();
    await expect(enable).toHaveAttribute("aria-pressed", "true");
    expect(await harness.speech.activeHasListener()).toBe(false);
    await page.getByRole("button", { name: "Nghe lại", exact: true }).click();
    await expect(
      page.getByText("Đang đọc câu hỏi", { exact: true }),
    ).toBeVisible();
    await expect(paused).toBeVisible();
    await page.clock.fastForward(30_000);
    await expect(question).toBeVisible();
    expect(await harness.speech.totalStartCount()).toBe(first + 1);
    expect(await harness.speech.activeHasListener()).toBe(false);
    expect(submitted).toBe(0);
    expect(harness.answerRequests).toHaveLength(0);
    await enable.click();
    await harness.waitForListening({ minTotalStarts: first + 2 });
    await harness.speech.say("con chọn B");
    expect((await harness.waitForPendingAnswer()).answer).toBe(
      "Ông mặt trời to tròn",
    );
    harness.releasePendingAnswer();
    await expect(page.getByText("Câu 2/3")).toBeVisible();
    expect(submitted).toBe(1);
    expect(harness.answerRequests).toHaveLength(1);
  });

  test("T2.1: Immediate post-TTS echo (<500ms), bare fillers ('à', 'ơ', 'ạ'), and negations ('không chọn A') do not submit", async ({
    page,
  }) => {
    const harness = await installComprehensionHarness(page);

    // Wait only for recognition instance creation (0ms post-TTS wait -> inside EchoGuard window)
    await harness.waitForListening({ minInstances: 1, waitAfterTtsMs: 0 });

    await test.step("Immediate post-TTS echo overlapping prompt/options is blocked", async () => {
      await harness.speech.say("Đáp án B: Ông mặt trời to tròn");
      await page.waitForTimeout(300);
      expect(harness.answerRequests).toHaveLength(0);
    });

    await test.step("Bare fillers after EchoGuard window do not trigger submission", async () => {
      await page.waitForTimeout(1_450);
      for (const filler of ["à", "ơ", "ạ"]) {
        await harness.speech.say(filler);
        await page.waitForTimeout(150);
      }
      expect(harness.answerRequests).toHaveLength(0);
    });

    await test.step("Negation ('không chọn A') does not submit and surfaces clarification feedback", async () => {
      await harness.speech.say("không chọn A");
      await page.waitForTimeout(250);
      expect(harness.answerRequests).toHaveLength(0);
      await expect(
        page
          .locator('[role="status"]')
          .filter({ hasText: /không chọn|chọn đáp án|lựa chọn/i })
          .first(),
      ).toBeVisible();
    });
  });

  test("T2.2: rapid taps and late speech cannot change the first answer during checking or reveal", async ({
    page,
  }) => {
    const harness = await installComprehensionHarness(page, {
      holdAnswers: true,
    });
    await harness.waitForListening({ minInstances: 1, waitAfterTtsMs: 0 });
    const choiceA = choiceButtonByLetter(page, "A");
    const choiceB = choiceButtonByLetter(page, "B");
    await choiceA.click();
    await harness.waitForPendingAnswer();
    await assertChoiceStateAndColor(choiceA, "checking");
    await expect(choiceB).toBeDisabled();
    await choiceB.click({ force: true });
    await harness.speech.say("B");
    expect(harness.pendingAnswerCount()).toBe(1);
    harness.releasePendingAnswer();
    await assertChoiceStateAndColor(choiceA, "wrong");
    await assertChoiceStateAndColor(choiceB, "correct");
    await expect(choiceB).toBeDisabled();
    await choiceB.click({ force: true });
    await harness.speech.say("đáp án B");
    await expect(page.getByText("Câu 2/3")).toBeVisible();
    expect(harness.pendingAnswerCount()).toBe(0);
    expect(harness.answerRequests).toHaveLength(1);
    expect(harness.answerRequests[0]).toMatchObject({
      answer: "Một chú chim nhỏ",
      isCorrect: false,
    });
  });

  test("T2.3: Mic lifecycle recovers across pause/resume, onerror('no-speech'), >=6 onend() cycles, visibilitychange, and stops after a wrong touch", async ({
    page,
  }) => {
    const harness = await installComprehensionHarness(page);

    await harness.waitForListening({ minInstances: 1 });
    const pauseBtn = page.getByRole("button", {
      name: PAUSE_OR_ENABLE_MIC_REGEX,
    });
    await expect(pauseBtn).toHaveAttribute("aria-pressed", "false");

    await test.step("Pause mic blocks spoken input; resume restores active listening", async () => {
      await pauseBtn.click();
      await expect(pauseBtn).toHaveAttribute("aria-pressed", "true");
      await expect(pauseBtn).toHaveText(RESUME_MIC_REGEX);

      await harness.speech.say("Ông mặt trời to tròn");
      await page.waitForTimeout(200);
      expect(harness.answerRequests).toHaveLength(0);

      const countBeforeResume = await harness.speech.count();
      await pauseBtn.click();
      await expect(pauseBtn).toHaveAttribute("aria-pressed", "false");
      await harness.waitForListening({ minInstances: countBeforeResume + 1 });
    });

    let countBeforeQ2 = 0;
    await test.step("Transient onerror('no-speech') and >=6 consecutive onend() cycles recover without silent collapse", async () => {
      const startsBefore = await harness.speech.totalStartCount();
      await harness.speech.emitErrorAndEnd("no-speech");
      await expect
        .poll(() => harness.speech.totalStartCount(), { timeout: 5_000 })
        .toBeGreaterThan(startsBefore);
      await harness.waitForListening({
        minTotalStarts: startsBefore + 1,
        waitAfterTtsMs: 0,
      });
      await expect(pauseBtn).toHaveAttribute("aria-pressed", "false");

      for (let cycle = 0; cycle < 6; cycle += 1) {
        const prevTotalStarts = await harness.speech.totalStartCount();
        if (cycle % 2 === 0) {
          await harness.speech.emitErrorAndEnd("no-speech");
        } else {
          await harness.speech.triggerEnd();
        }
        await harness.waitForListening({
          minTotalStarts: prevTotalStarts + 1,
          waitAfterTtsMs: 0,
          timeoutMs: 5_000,
        });
      }
      await expect(pauseBtn).toHaveAttribute("aria-pressed", "false");

      countBeforeQ2 = await harness.speech.count();
      await harness.speech.say("Ông mặt trời to tròn");
      await expect(page.getByText("Câu 2/3")).toBeVisible();
    });

    let countBeforeQ3 = 0;
    await test.step("Q2: visibilitychange (hidden -> visible) pauses cleanly then recovers listening", async () => {
      await harness.waitForListening({ minInstances: countBeforeQ2 + 1 });

      await page.evaluate(() => {
        Object.defineProperty(document, "hidden", {
          configurable: true,
          get: () => true,
        });
        Object.defineProperty(document, "visibilityState", {
          configurable: true,
          get: () => "hidden",
        });
        document.dispatchEvent(new Event("visibilitychange"));
      });
      await page.waitForTimeout(150);

      const countBeforeRestore = await harness.speech.count();
      const startsBeforeRestore = await harness.speech.totalStartCount();

      await page.evaluate(() => {
        Object.defineProperty(document, "hidden", {
          configurable: true,
          get: () => false,
        });
        Object.defineProperty(document, "visibilityState", {
          configurable: true,
          get: () => "visible",
        });
        document.dispatchEvent(new Event("visibilitychange"));
      });

      await harness.waitForListening({
        minInstances: countBeforeRestore + 1,
        minTotalStarts: startsBeforeRestore + 1,
      });
      countBeforeQ3 = await harness.speech.count();
      await harness.speech.say("Một chú chim nhỏ");
      await expect(page.getByText("Câu 3/3")).toBeVisible();
    });

    await test.step("Q3: a wrong tap reveals the answer and completes the quiz", async () => {
      await harness.waitForListening({ minInstances: countBeforeQ3 + 1 });

      const countBeforeTouchWrong = await harness.speech.count();
      await choiceButtonByLetter(page, "A").click();
      await assertChoiceStateAndColor(choiceButtonByLetter(page, "A"), "wrong");
      await assertChoiceStateAndColor(
        choiceButtonByLetter(page, "C"),
        "correct",
      );

      expect(await harness.speech.count()).toBe(countBeforeTouchWrong);
      await expect(choiceButtonByLetter(page, "C")).toBeDisabled();
      await expect(
        page.getByRole("heading", {
          name: /Buổi đọc đã hoàn thành|Đã lưu tiến độ đọc/i,
        }),
      ).toBeVisible({ timeout: 15_000 });
    });
  });

  test("T2.4: Desktop (1440x1000) & Mobile (390x844) layout geometry, toolbar alignment, touch targets, hierarchy & state contrast", async ({
    page,
  }, testInfo) => {
    const isDesktop = testInfo.project.name === "desktop";
    const harness = await installComprehensionHarness(page, {
      holdAnswers: true,
      holdTts: true,
    });

    const heading = page.getByRole("heading", {
      name: "Mình cùng trả lời nhé",
    });
    const prompt = page.getByText(
      "Khi vừa thức dậy, bé Thỏ nhìn thấy gì ở ngoài cửa sổ?",
    );
    const progressLabel = page.getByText("Câu 1/3");
    const voiceSettingsBtn = page.getByRole("button", { name: /Giọng đọc/i });
    const replayBtn = page.getByRole("button", { name: /Nghe lại/i });
    const pauseMicBtn = page.getByRole("button", {
      name: PAUSE_OR_ENABLE_MIC_REGEX,
    });
    const choiceA = choiceButtonByLetter(page, "A");
    const choiceB = choiceButtonByLetter(page, "B");
    const choiceC = choiceButtonByLetter(page, "C");

    await expect(heading).toBeVisible();
    await expect(prompt).toBeVisible();
    await expect(progressLabel).toBeVisible();
    await expect(voiceSettingsBtn).toBeVisible();
    await expect(replayBtn).toBeVisible();
    await expect(pauseMicBtn).toBeVisible();

    await test.step("Zero horizontal overflow and all primary elements inside viewport without clipping", async () => {
      await assertNoHorizontalOverflow(page);
      await assertInsideViewport(heading, page, "heading");
      await assertInsideViewport(prompt, page, "prompt");
      await assertInsideViewport(choiceA, page, "choice-A");
      await assertInsideViewport(choiceB, page, "choice-B");
      await assertInsideViewport(choiceC, page, "choice-C");
    });

    await test.step("Audio toolbar controls aligned cleanly without overlap or awkward orphan height", async () => {
      const clue = page.getByRole("button", { name: "Gợi ý", exact: true });
      await assertToolbarRowAligned([replayBtn, pauseMicBtn, clue], isDesktop);
      await assertMinTouchTarget(voiceSettingsBtn, 44, "voice settings");
      expect((await voiceSettingsBtn.boundingBox())!.y).toBeGreaterThan(
        (await choiceC.boundingBox())!.y,
      );
    });

    if (!isDesktop) {
      await test.step("Audio toolbar preserves touch targets on 320–390px screens", async () => {
        const originalViewport = page.viewportSize()!;
        const clue = page.getByRole("button", { name: "Gợi ý", exact: true });
        const controls = [replayBtn, pauseMicBtn, clue];
        try {
          for (const width of [320, 360, 390]) {
            await page.setViewportSize({
              width,
              height: width < 390 ? 640 : originalViewport.height,
            });
            await assertNoHorizontalOverflow(page);
            await assertToolbarRowAligned(controls, false);
            await testInfo.attach(`toolbar-${width}px`, {
              body: JSON.stringify(
                await Promise.all(
                  controls.map((control) => control.boundingBox()),
                ),
              ),
              contentType: "application/json",
            });
            for (const control of controls) {
              await assertInsideViewport(
                control,
                page,
                `toolbar at ${width}px`,
              );
              await assertMinTouchTarget(control, 44, `toolbar at ${width}px`);
            }
          }
        } finally {
          await page.setViewportSize(originalViewport);
        }
      });
    }

    await test.step("Visual vertical hierarchy & >=44px touch targets on choice cards", async () => {
      await assertMinTouchTarget(choiceA, 44, "choice-A");
      await assertMinTouchTarget(choiceB, 44, "choice-B");
      await assertMinTouchTarget(choiceC, 44, "choice-C");
      await assertNoOverlap([prompt, choiceA, choiceB, choiceC], "quiz-stack");

      const promptBox = await prompt.boundingBox();
      const boxA = await choiceA.boundingBox();
      const boxB = await choiceB.boundingBox();
      const boxC = await choiceC.boundingBox();
      expect(promptBox!.y).toBeLessThan(boxA!.y);
      expect(boxA!.y).toBeLessThan(boxB!.y);
      expect(boxB!.y).toBeLessThan(boxC!.y);
    });

    await test.step("Readable contrast across default, yellow checking, red wrong, and green correct states", async () => {
      await assertReadableContrast(choiceA);
      await choiceA.click();
      await harness.waitForPendingAnswer();
      await assertChoiceStateAndColor(choiceA, "checking");
      await assertReadableContrast(choiceA);

      harness.releasePendingAnswer();
      await assertChoiceStateAndColor(choiceA, "wrong");
      await assertReadableContrast(choiceA);
      await assertChoiceStateAndColor(choiceB, "correct");
      await assertReadableContrast(choiceB);

      harness.releasePendingTts();
    });
  });
});

test.describe("Tier 3 — Cross-Feature Combinations (Voice Settings, Replay, Multi-Alternative & Self-Correction)", () => {
  test("T3.1: Voice settings dialog + audio replay + yellow checking + red/green feedback + automatic advance", async ({
    page,
  }) => {
    const harness = await installComprehensionHarness(page, {
      holdAnswers: true,
    });

    // Pause voice first so Giọng đọc button is guaranteed enabled regardless of listening phase
    const pauseBtn = page.getByRole("button", {
      name: PAUSE_OR_ENABLE_MIC_REGEX,
    });
    await expect(pauseBtn).toBeVisible();
    if ((await pauseBtn.getAttribute("aria-pressed")) !== "true") {
      await pauseBtn.click();
    }

    await test.step("Open and close Giọng đọc voice settings dialog cleanly", async () => {
      const voiceBtn = page.getByRole("button", { name: /Giọng đọc/i });
      await expect(voiceBtn).toBeEnabled();
      await voiceBtn.click();
      const dialog = page.getByRole("dialog");
      await expect(dialog).toBeVisible();
      await expect(dialog).toContainText("Cô Trúc Ly");

      const closeBtn = dialog.getByRole("button", { name: /Đóng/i }).first();
      await closeBtn.click();
      await expect(dialog).toBeHidden();
    });

    await test.step("Click Nghe lại to replay question audio and enter active listening", async () => {
      const countBeforeReplay = await harness.speech.count();
      const q1Prompt = DEFAULT_COMPREHENSION_QUESTIONS[0]!.prompt;
      await page.getByRole("button", { name: /Nghe lại/i }).click();
      await expect(pauseBtn).toHaveAttribute("aria-pressed", "false");
      await expect
        .poll(
          () => harness.ttsRequests.some((text) => text.includes(q1Prompt)),
          { timeout: 10_000 },
        )
        .toBe(true);
      await harness.waitForListening({ minInstances: countBeforeReplay + 1 });
    });

    await test.step("Spoken wrong letter -> yellow -> red/green -> Q2", async () => {
      const countBeforeWrong = await harness.speech.count();
      await harness.speech.say("đáp án A");
      await assertChoiceStateAndColor(
        choiceButtonByLetter(page, "A"),
        "checking",
      );
      await harness.waitForPendingAnswer();
      harness.releasePendingAnswer();
      await assertChoiceStateAndColor(choiceButtonByLetter(page, "A"), "wrong");
      await assertChoiceStateAndColor(
        choiceButtonByLetter(page, "B"),
        "correct",
      );

      expect(await harness.speech.count()).toBe(countBeforeWrong);
      await expect(choiceButtonByLetter(page, "B")).toBeDisabled();
      await expect(page.getByText("Câu 2/3")).toBeVisible();
    });
  });

  test("T3.2: Multi-alternative hypothesis rescue (maxAlternatives=3) + 850ms bare-letter settle self-correction", async ({
    page,
  }) => {
    const harness = await installComprehensionHarness(page, {
      holdAnswers: true,
    });

    await harness.waitForListening({ minInstances: 1 });
    expect(await harness.speech.activeMaxAlternatives()).toBe(3);

    let countBeforeQ2 = 0;
    await test.step("Q1: Noisy alt[0] rescued by alt[1] ('đáp án B')", async () => {
      await harness.speech.sayAlternatives([
        { transcript: "tiếng gió thổi ngoài vườn", confidence: 0.91 },
        { transcript: "đáp án B", confidence: 0.86 },
        { transcript: "tờ rơi", confidence: 0.41 },
      ]);
      const pending = await harness.waitForPendingAnswer();
      expect(pending.answer).toBe("Ông mặt trời to tròn");
      await assertChoiceStateAndColor(
        choiceButtonByLetter(page, "B"),
        "checking",
      );
      countBeforeQ2 = await harness.speech.count();
      harness.releasePendingAnswer();
      await expect(page.getByText("Câu 2/3")).toBeVisible();
    });

    await test.step("Q2: Bare 'B' settles in 850ms and retracts cleanly on 'à không, con chọn A'", async () => {
      await harness.waitForListening({ minInstances: countBeforeQ2 + 1 });
      await harness.speech.say("B");

      // Immediate lightweight yellow checking preview before 850ms settle fires
      await expect(choiceButtonByLetter(page, "B")).toHaveAttribute(
        "data-choice-state",
        "checking",
      );
      expect(harness.answerRequests).toHaveLength(1);
      expect(harness.pendingAnswerCount()).toBe(0);

      await page.waitForTimeout(40);
      await harness.speech.say("à không, con chọn A");

      const pendingQ2 = await harness.waitForPendingAnswer();
      expect(pendingQ2.answer).toBe("Một chú chim nhỏ");
      await assertChoiceStateAndColor(
        choiceButtonByLetter(page, "A"),
        "checking",
      );
      await expect(choiceButtonByLetter(page, "B")).toHaveAttribute(
        "data-choice-state",
        "default",
      );
      harness.setHoldTts(true);
      harness.releasePendingAnswer();
      await assertChoiceStateAndColor(
        choiceButtonByLetter(page, "A"),
        "correct",
      );
      harness.setHoldTts(false);
      harness.releasePendingTts();

      await expect(page.getByText("Câu 3/3")).toBeVisible();
      expect(harness.answerRequests).toHaveLength(2);
      expect(harness.answerRequests[1]!.answer).toBe("Một chú chim nhỏ");
    });

    await test.step("Q3: two final segments arrive together, only the corrected choice is saved", async () => {
      await harness.waitForListening({ minInstances: countBeforeQ2 + 2 });
      await harness.speech.sayFinalBatch(["A", "à không, con chọn C"]);
      expect((await harness.waitForPendingAnswer()).answer).toBe(
        "Những bông hoa hồng",
      );
      expect(harness.pendingAnswerCount()).toBe(1);
      harness.releasePendingAnswer();
      await expect(
        page.getByRole("heading", {
          name: /Buổi đọc đã hoàn thành|Đã lưu tiến độ đọc/i,
        }),
      ).toBeVisible();
      expect(harness.answerRequests).toHaveLength(3);
      expect(harness.answerRequests[2]!.isCorrect).toBe(true);
    });
  });
});

test.describe("Tier 4 — Real-World End-to-End Session & Visual Evidence Capture", () => {
  test("T4.1: Complete 3-question Image 1 comprehension session (touch + spoken letter + spoken partial text + recovery -> SessionComplete) with screenshots", async ({
    page,
  }, testInfo) => {
    const harness = await installComprehensionHarness(page, {
      holdAnswers: true,
    });

    await test.step("Q1 initial-listening state & screenshot", async () => {
      await harness.waitForListening({ minInstances: 1 });
      await assertNoHorizontalOverflow(page);
      await saveEvidenceScreenshot(page, testInfo, "01-initial-listening");
    });

    let countBeforeQ2 = 0;
    await test.step("Q1 wrong tap -> yellow checking -> red+green wrong screenshots -> auto-advance", async () => {
      const choiceA = choiceButtonByLetter(page, "A");
      const choiceB = choiceButtonByLetter(page, "B");

      await choiceA.click();
      await harness.waitForPendingAnswer();
      await assertChoiceStateAndColor(choiceA, "checking");
      await saveEvidenceScreenshot(page, testInfo, "02-yellow-checking");

      harness.releasePendingAnswer();
      await assertChoiceStateAndColor(choiceA, "wrong");
      await assertChoiceStateAndColor(choiceB, "correct");
      await assertNoHorizontalOverflow(page);
      await saveEvidenceScreenshot(page, testInfo, "03-red-green-wrong");

      await expect(choiceB).toBeDisabled();
      countBeforeQ2 = await harness.speech.count();
      await expect(page.getByText("Câu 2/3")).toBeVisible();
    });

    let countBeforeQ3 = 0;
    await test.step("Q2 spoken letter 'đáp án A' completes Q2 cleanly", async () => {
      await harness.waitForListening({ minInstances: countBeforeQ2 + 1 });
      await harness.speech.say("đáp án A");
      await harness.waitForPendingAnswer();
      countBeforeQ3 = await harness.speech.count();
      harness.releasePendingAnswer();
      await assertChoiceStateAndColor(
        choiceButtonByLetter(page, "A"),
        "correct",
      );
      await saveEvidenceScreenshot(page, testInfo, "04-green-correct");
      await expect(page.getByText("Câu 3/3")).toBeVisible();
    });

    await test.step("Q3 spoken partial text 'hoa hồng' completes session and lands on SessionComplete", async () => {
      await harness.waitForListening({ minInstances: countBeforeQ3 + 1 });
      harness.setHoldTts(true);
      await harness.speech.say("hoa hồng");
      await harness.waitForPendingAnswer();
      harness.releasePendingAnswer();

      await assertChoiceStateAndColor(
        choiceButtonByLetter(page, "C"),
        "correct",
      );

      harness.setHoldTts(false);
      harness.releasePendingTts();

      await expect(
        page.getByRole("heading", {
          name: /Buổi đọc đã hoàn thành|Đã lưu tiến độ đọc/i,
        }),
      ).toBeVisible({ timeout: 15_000 });
      await assertNoHorizontalOverflow(page);
      await saveEvidenceScreenshot(page, testInfo, "05-completed");
      expect(
        harness.answerRequests.map((request) => request.isCorrect),
      ).toEqual([false, true, true]);

      expect(harness.apiState.unexpected).toEqual([]);
      expect(harness.pageErrors).toEqual([]);
    });
  });
});
