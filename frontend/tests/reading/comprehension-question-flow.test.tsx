import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { ComprehensionQuestion } from "@/components/reading/comprehension-question";
import type { ReadingServices } from "@/hooks/use-reading-services";
import {
  childFixture,
  TEST_SESSION_ID,
} from "@/test/fixtures/report-data-fixture";
import type { ComprehensionQuestionViewModelUI } from "@/types/reading";

const { servicesHook } = vi.hoisted(() => ({
  servicesHook: vi.fn<() => ReadingServices>(),
}));
vi.mock("@/hooks/use-reading-services", () => ({
  useReadingServices: servicesHook,
}));

function view(
  position: number,
  total: number,
  prompt: string,
): ComprehensionQuestionViewModelUI {
  return {
    question: {
      id: `80000000-0000-4000-8000-00000000000${position}`,
      type: "FACTUAL",
      prompt,
      page_revision_id: "70000000-0000-4000-8000-000000000001",
      source_span: {
        start_word_index: 0,
        end_word_index_exclusive: 3,
        sentence_index: null,
      },
      difficulty: 1,
      answered: false,
    },
    progress_label: `Câu ${position}/${total}`,
    choices: [
      { id: "A", label: "Đúng", value: "Đúng" },
      { id: "B", label: "Sai", value: "Sai" },
    ],
    position,
    total,
  };
}

function setup(questions: ComprehensionQuestionViewModelUI[]) {
  const getQuestion = vi.fn();
  questions.forEach((question) => getQuestion.mockResolvedValueOnce(question));
  const submitAnswer = vi
    .fn()
    .mockImplementation(
      async (_session: string, questionId: string, answer: string) => ({
        answer_id: "90000000-0000-4000-8000-000000000001",
        question_id: questionId,
        submitted_answer: answer,
        is_correct: answer === "Đúng",
        score: answer === "Đúng" ? 1 : 0,
        feedback_code: answer === "Đúng" ? "CORRECT" : "TRY_AGAIN",
        correct_answer: "Đúng",
        story_hint: answer === "Đúng" ? null : "Mình chọn lại nhé!",
      }),
    );
  const skipQuestion = vi.fn().mockResolvedValue(undefined);
  const skipRemaining = vi.fn().mockResolvedValue(undefined);
  servicesHook.mockReturnValue({
    comprehensionService: {
      getQuestion,
      submitAnswer,
      skipQuestion,
      skipRemaining,
    },
  } as unknown as ReadingServices);
  const onComplete = vi.fn();
  const { unmount } = render(
    <ComprehensionQuestion
      child={childFixture}
      onComplete={onComplete}
      sessionId={TEST_SESSION_ID}
    />,
  );
  return {
    getQuestion,
    submitAnswer,
    skipQuestion,
    skipRemaining,
    onComplete,
    unmount,
  };
}

async function tick(ms: number) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("AI tutor question flow", () => {
  it("lets a reader keep every explanation without submitting or skipping twice", async () => {
    const {
      getQuestion,
      submitAnswer,
      skipQuestion,
      skipRemaining,
      onComplete,
    } = setup([view(1, 2, "Câu đầu?"), view(2, 2, "Câu cuối?")]);
    const pace = await screen.findByRole("checkbox", { name: "Tự chuyển câu" });
    expect(pace).toBeChecked();
    fireEvent.click(pace);
    vi.useFakeTimers();
    fireEvent.click(screen.getByRole("button", { name: /Sai/ }));
    await tick(30_000);
    expect(screen.getByText("Câu đầu?")).toBeVisible();
    expect(screen.getByText(/Đáp án đúng là/)).toBeVisible();
    expect(getQuestion).toHaveBeenCalledOnce();
    const next = screen.getByRole("button", { name: "Câu tiếp theo" });
    fireEvent.click(next);
    fireEvent.click(next);
    await tick(0);
    expect(screen.getByText("Câu cuối?")).toBeVisible();
    expect(
      screen.getByRole("checkbox", { name: "Tự chuyển câu" }),
    ).not.toBeChecked();
    fireEvent.click(screen.getByRole("button", { name: /Đúng/ }));
    await tick(0);
    act(() => window.dispatchEvent(new Event("pagehide")));
    await tick(8_000);
    act(() => window.dispatchEvent(new Event("pageshow")));
    await tick(30_000);
    expect(onComplete).not.toHaveBeenCalled();
    const done = screen.getByRole("button", { name: "Hoàn thành" });
    fireEvent.click(done);
    fireEvent.click(done);
    await tick(15_000);
    expect(onComplete).toHaveBeenCalledOnce();
    expect(submitAnswer).toHaveBeenCalledTimes(2);
    expect(getQuestion).toHaveBeenCalledTimes(2);
    expect(skipQuestion).not.toHaveBeenCalled();
    expect(skipRemaining).not.toHaveBeenCalled();
  });

  it("can stop an active reveal and grants a fresh interval when auto advance is restored", async () => {
    const { onComplete, submitAnswer } = setup([view(1, 1, "Câu hỏi?")]);
    const pace = await screen.findByRole("checkbox", { name: "Tự chuyển câu" });
    vi.useFakeTimers();
    fireEvent.click(screen.getByRole("button", { name: /Đúng/ }));
    await tick(1_900);
    fireEvent.click(pace);
    await tick(30_000);
    expect(onComplete).not.toHaveBeenCalled();
    fireEvent.click(pace);
    await tick(1_999);
    expect(onComplete).not.toHaveBeenCalled();
    await tick(1);
    expect(onComplete).toHaveBeenCalledOnce();
    expect(submitAnswer).toHaveBeenCalledOnce();
  });

  it("allows a quick reader to go on without waiting and cancels the old timer", async () => {
    const { onComplete, submitAnswer } = setup([view(1, 1, "Câu hỏi?")]);
    const right = await screen.findByRole("button", { name: /Đúng/ });
    vi.useFakeTimers();
    fireEvent.click(right);
    await tick(0);
    fireEvent.click(screen.getByRole("button", { name: "Hoàn thành" }));
    expect(onComplete).toHaveBeenCalledOnce();
    await tick(8_000);
    expect(onComplete).toHaveBeenCalledOnce();
    expect(submitAnswer).toHaveBeenCalledOnce();
  });

  it.each(["Sai", "Đúng"])(
    "locks %s in yellow, reveals the answer and auto-advances exactly once",
    async (answer) => {
      const { getQuestion, submitAnswer, onComplete } = setup([
        view(1, 2, "Câu hỏi thứ nhất?"),
        view(2, 2, "Câu hỏi thứ hai?"),
      ]);
      await screen.findByText("Câu hỏi thứ nhất?");
      const correct = screen.getByRole("button", { name: /Đúng/ });
      const wrong = screen.getByRole("button", { name: /Sai/ });
      const chosen = answer === "Sai" ? wrong : correct;
      expect(chosen.className).toContain("enabled:hover:border-primary");
      expect(chosen).toHaveAttribute("data-choice-state", "default");
      vi.useFakeTimers();
      fireEvent.click(chosen);
      expect(chosen).toHaveAttribute("data-choice-state", "checking");
      expect(chosen).toHaveClass("bg-warning-surface");
      expect(
        screen.getByTestId("comprehension-answer-evaluating-progress"),
      ).toBeInTheDocument();
      expect(
        document.querySelector('[data-choice-state="correct"]'),
      ).toBeNull();
      expect(correct).toBeDisabled();
      expect(wrong).toBeDisabled();
      expect(
        screen.getByRole("button", { name: "Bỏ qua câu này" }),
      ).toBeDisabled();
      // Resolve the service promise without advancing a single timer.
      await tick(0);
      expect(correct).toHaveAttribute("data-choice-state", "correct");
      expect(correct).toHaveClass("bg-success-surface");
      expect(wrong).toHaveAttribute(
        "data-choice-state",
        answer === "Sai" ? "wrong" : "default",
      );
      if (answer === "Sai") expect(wrong).toHaveClass("bg-danger-surface");
      expect(
        screen.queryByText(/chọn lại|thử lại|chạm hoặc nói đáp án đúng/i),
      ).toBeNull();
      expect(screen.queryByTestId("fireworks-burst")).toBeNull();
      expect(correct).toBeDisabled();
      expect(wrong).toBeDisabled();
      fireEvent.click(correct);
      fireEvent.click(wrong);
      await tick(1_999);
      expect(screen.getByText("Câu 1/2")).toBeInTheDocument();
      expect(submitAnswer).toHaveBeenCalledTimes(1);
      expect(submitAnswer).toHaveBeenCalledWith(
        TEST_SESSION_ID,
        view(1, 2, "").question.id,
        answer,
      );
      await tick(1);
      expect(screen.getByText("Câu hỏi thứ hai?")).toBeInTheDocument();
      expect(screen.getByText("Câu 2/2")).toBeInTheDocument();
      expect(screen.getByRole("button", { name: /Đúng/ })).toBeEnabled();
      expect(
        document.querySelector('[data-choice-state="correct"]'),
      ).toBeNull();
      expect(getQuestion).toHaveBeenCalledTimes(2);
      expect(onComplete).not.toHaveBeenCalled();
      fireEvent.click(screen.getByRole("button", { name: /Sai/ }));
      await tick(0);
      expect(screen.getByRole("button", { name: /Đúng/ })).toHaveAttribute(
        "data-choice-state",
        "correct",
      );
      await tick(2_000);
      expect(onComplete).toHaveBeenCalledOnce();
      expect(getQuestion).toHaveBeenCalledTimes(2);
      expect(submitAnswer).toHaveBeenCalledTimes(2);
    },
  );

  it("waits for slow grading and still gives the child time to see green on the last question", async () => {
    const single = view(1, 1, "Chỉ một câu?");
    const { submitAnswer, onComplete, getQuestion } = setup([
      {
        question: single.question,
        progress_label: "Câu 1",
        choices: single.choices,
      },
    ]);
    const right = await screen.findByRole("button", { name: /Đúng/ });
    let resolve!: (value: unknown) => void;
    submitAnswer.mockImplementationOnce(
      () =>
        new Promise((done) => {
          resolve = done;
        }),
    );
    vi.useFakeTimers();
    fireEvent.click(right);
    await tick(5_000);
    expect(right).toHaveAttribute("data-choice-state", "checking");
    await act(async () =>
      resolve({
        answer_id: "answer",
        question_id: single.question.id,
        submitted_answer: "Đúng",
        is_correct: true,
        score: 1,
        feedback_code: "CORRECT",
        correct_answer: "Đúng",
      }),
    );
    expect(right).toHaveAttribute("data-choice-state", "correct");
    await tick(1_999);
    expect(onComplete).not.toHaveBeenCalled();
    await tick(1);
    expect(onComplete).toHaveBeenCalledOnce();
    expect(getQuestion).toHaveBeenCalledTimes(1);
  });

  it("reveals the saved choice if a retry returns the first answer after a lost response", async () => {
    const question = view(1, 1, "Câu hỏi?");
    const { submitAnswer, onComplete } = setup([question]);
    submitAnswer
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValueOnce({
        answer_id: "first",
        question_id: question.question.id,
        submitted_answer: "Sai",
        is_correct: false,
        score: 0,
        feedback_code: "TRY_AGAIN",
        correct_answer: "Đúng",
      });
    const wrong = await screen.findByRole("button", { name: /Sai/ });
    const right = screen.getByRole("button", { name: /Đúng/ });
    vi.useFakeTimers();
    await act(async () => {
      fireEvent.click(wrong);
    });
    expect(right).toBeEnabled();
    fireEvent.click(right);
    await tick(0);
    expect(wrong).toHaveAttribute("data-choice-state", "wrong");
    expect(right).toHaveAttribute("data-choice-state", "correct");
    expect(right).toBeDisabled();
    await tick(2_000);
    expect(onComplete).toHaveBeenCalledOnce();
  });

  it("skips the remaining review in one tap without submitting an answer", async () => {
    const {
      skipQuestion,
      skipRemaining,
      submitAnswer,
      getQuestion,
      onComplete,
    } = setup([view(1, 3, "Câu đầu?")]);
    const skipAll = await screen.findByRole("button", {
      name: "Bỏ qua và xem kết quả",
    });
    await act(async () => {
      fireEvent.click(skipAll);
      fireEvent.click(skipAll);
    });
    expect(skipRemaining).toHaveBeenCalledExactlyOnceWith(TEST_SESSION_ID);
    expect(skipQuestion).not.toHaveBeenCalled();
    expect(submitAnswer).not.toHaveBeenCalled();
    expect(getQuestion).toHaveBeenCalledOnce();
    expect(onComplete).toHaveBeenCalledOnce();
  });

  it("skips just one question, then skips the last without submitting answers", async () => {
    const first = view(1, 2, "Câu đầu?");
    const last = view(2, 2, "Câu cuối?");
    const { skipQuestion, skipRemaining, submitAnswer, onComplete } = setup([
      first,
      last,
    ]);
    const skip = await screen.findByRole("button", { name: "Bỏ qua câu này" });
    fireEvent.click(skip);
    fireEvent.click(skip);
    expect(await screen.findByText("Câu cuối?")).toBeInTheDocument();
    expect(skipQuestion).toHaveBeenCalledExactlyOnceWith(
      TEST_SESSION_ID,
      first.question.id,
    );
    expect(onComplete).not.toHaveBeenCalled();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Bỏ qua câu này" }));
    });
    expect(skipQuestion).toHaveBeenLastCalledWith(
      TEST_SESSION_ID,
      last.question.id,
    );
    expect(onComplete).toHaveBeenCalledOnce();
    expect(skipRemaining).not.toHaveBeenCalled();
    expect(submitAnswer).not.toHaveBeenCalled();
  });

  it("keeps the current question available if skipping fails", async () => {
    const { skipQuestion, onComplete } = setup([view(1, 1, "Câu hỏi?")]);
    skipQuestion.mockRejectedValueOnce(new Error("offline"));
    await screen.findByText("Câu hỏi?");
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Bỏ qua câu này" }));
    });
    expect(screen.getByRole("alert")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Đúng/ })).toBeEnabled();
    expect(onComplete).not.toHaveBeenCalled();
  });

  it("lets the child leave a question loading error for the results", async () => {
    const onComplete = vi.fn();
    servicesHook.mockReturnValue({
      comprehensionService: {
        getQuestion: vi.fn().mockRejectedValue(new Error("offline")),
      },
    } as unknown as ReadingServices);
    render(
      <ComprehensionQuestion
        child={childFixture}
        onComplete={onComplete}
        sessionId={TEST_SESSION_ID}
      />,
    );
    await screen.findByText("Chưa tải được câu hỏi");
    expect(screen.getByRole("button", { name: "Thử lại" })).toBeEnabled();
    await act(async () => {
      fireEvent.click(
        screen.getByRole("button", { name: "Bỏ qua và xem kết quả" }),
      );
    });
    expect(onComplete).toHaveBeenCalledOnce();
  });

  it("gives the child the whole reveal after returning, even when grading finished in a hidden tab", async () => {
    const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(false);
    const { getQuestion, submitAnswer, onComplete } = setup([
      view(1, 2, "Câu đầu?"),
      view(2, 2, "Câu tiếp?"),
    ]);
    const wrong = await screen.findByRole("button", { name: /Sai/ });
    vi.useFakeTimers();
    fireEvent.click(wrong);
    hidden.mockReturnValue(true);
    fireEvent(document, new Event("visibilitychange"));
    await tick(8_000);
    expect(wrong).toHaveAttribute("data-choice-state", "wrong");
    expect(getQuestion).toHaveBeenCalledOnce();

    hidden.mockReturnValue(false);
    fireEvent(document, new Event("visibilitychange"));
    await tick(1_900);
    // A second interruption must also stop the old clock, even if the
    // browser still reports a visible document when it sends pagehide.
    fireEvent(window, new Event("pagehide"));
    await tick(8_000);
    expect(getQuestion).toHaveBeenCalledOnce();
    fireEvent(window, new Event("pageshow"));
    await tick(1_999);
    expect(wrong).toHaveAttribute("data-choice-state", "wrong");
    expect(getQuestion).toHaveBeenCalledOnce();
    await tick(1);
    expect(screen.getByText("Câu tiếp?")).toBeInTheDocument();
    expect(getQuestion).toHaveBeenCalledTimes(2);
    expect(submitAnswer).toHaveBeenCalledOnce();
    expect(onComplete).not.toHaveBeenCalled();
  });

  it("cancels pending auto-advance if the child leaves during the reveal", async () => {
    const { onComplete, unmount } = setup([view(1, 1, "Câu hỏi?")]);
    const right = await screen.findByRole("button", { name: /Đúng/ });
    vi.useFakeTimers();
    fireEvent.click(right);
    await tick(0);
    expect(right).toHaveAttribute("data-choice-state", "correct");
    unmount();
    await tick(10_000);
    expect(onComplete).not.toHaveBeenCalled();
  });
});
