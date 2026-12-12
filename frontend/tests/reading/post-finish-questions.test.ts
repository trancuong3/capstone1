import { afterEach, describe, expect, it, vi } from "vitest";

import { resolvePostFinishUiState } from "@/lib/reading/post-finish-questions";

afterEach(() => vi.useRealTimers());

describe("resolvePostFinishUiState", () => {
  it("shows the questions when the tutor produced at least one", async () => {
    const prepareQuestions = vi.fn().mockResolvedValue({ total: 3 });
    await expect(
      resolvePostFinishUiState({ prepareQuestions }, "session-1"),
    ).resolves.toBe("question");
    expect(prepareQuestions).toHaveBeenCalledWith("session-1", undefined);
  });

  it("keeps a retryable empty state when the verified text is insufficient", async () => {
    await expect(
      resolvePostFinishUiState(
        {
          prepareQuestions: vi.fn().mockResolvedValue({
            total: 0,
            unavailableReason: "INSUFFICIENT_SOURCE",
          }),
        },
        "session-1",
      ),
    ).resolves.toBe("question-empty");
  });

  it("supports reading integrations that do not enable the review service", async () => {
    await expect(resolvePostFinishUiState(undefined, "s")).resolves.toBe(
      "complete",
    );
    await expect(resolvePostFinishUiState({}, "s")).resolves.toBe("complete");
  });

  it("reports preparation failures and an explicitly disabled service", async () => {
    await expect(
      resolvePostFinishUiState(
        {
          prepareQuestions: () => {
            throw new Error("not implemented");
          },
        },
        "s",
      ),
    ).resolves.toBe("question-error");
    await expect(
      resolvePostFinishUiState(
        { prepareQuestions: vi.fn().mockRejectedValue(new Error("boom")) },
        "s",
      ),
    ).resolves.toBe("question-error");
    await expect(
      resolvePostFinishUiState(
        {
          prepareQuestions: vi
            .fn()
            .mockResolvedValue({ total: 0, unavailableReason: "DISABLED" }),
        },
        "s",
      ),
    ).resolves.toBe("question-error");
  });

  it("still presents questions when generation takes longer than 12 seconds", async () => {
    vi.useFakeTimers();
    const resolved = vi.fn();
    const pending = resolvePostFinishUiState(
      {
        prepareQuestions: () =>
          new Promise((resolve) => {
            setTimeout(() => resolve({ total: 1 }), 13_000);
          }),
      },
      "s",
    );
    void pending.then(resolved);
    await vi.advanceTimersByTimeAsync(12_000);
    expect(resolved).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1_000);
    await expect(pending).resolves.toBe("question");
  });
});
