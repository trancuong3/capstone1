import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";

import { SessionComplete } from "@/components/reading/session-complete";
import * as comparisonService from "@/lib/api/comparison-service";
import {
  childFixture,
  TEST_SESSION_ID,
} from "@/test/fixtures/report-data-fixture";

describe("SessionComplete component", () => {
  const baseSummary = {
    duration_minutes: 5,
    pages_explored: 2,
    practiced_words: 3,
    spoken_words: ["mèo", "nhỏ", "đang"],
    transcripts: ["mèo nhỏ đang chạy"],
  };

  it("renders summary cards and toggles the spoken-words list", async () => {
    const user = userEvent.setup();
    render(
      <SessionComplete
        booksHref="/books"
        bookId={TEST_SESSION_ID}
        child={childFixture}
        sessionId={TEST_SESSION_ID}
        summary={baseSummary}
      />,
    );

    expect(screen.getByText("5 phút")).toBeInTheDocument();
    expect(screen.getByText("2 trang")).toBeInTheDocument();
    expect(screen.getByText("3 từ")).toBeInTheDocument();
    expect(screen.queryByText(/\d+%/)).not.toBeInTheDocument();
    expect(screen.queryByText(/đọc thành công/)).not.toBeInTheDocument();

    // Spoken words list is collapsed initially
    expect(
      screen.queryByTestId("spoken-words-container"),
    ).not.toBeInTheDocument();

    // Click on the result box ("ô kết quả")
    const resultBox = screen.getByRole("button", { name: /3 từ/i });
    await user.click(resultBox);

    // Now words container is visible
    expect(screen.getByTestId("spoken-words-container")).toBeInTheDocument();
    expect(screen.getByText("nhỏ")).toBeVisible();
    expect(
      screen.getByRole("heading", {
        name: "Từ bé đã đọc",
      }),
    ).toBeInTheDocument();
    expect(screen.getByText("3 từ nhận diện")).toBeInTheDocument();
    expect(screen.getByText("mèo")).toBeInTheDocument();
    expect(screen.getByText("nhỏ")).toBeInTheDocument();
    expect(screen.getByText("đang")).toBeInTheDocument();
    expect(screen.getByText(/mèo nhỏ đang chạy/)).toBeInTheDocument();

    // Click again to collapse
    await user.click(resultBox);
    expect(
      screen.queryByTestId("spoken-words-container"),
    ).not.toBeInTheDocument();
  });

  it("keeps the word-practice link above the report while the report loads or fails", async () => {
    const report = vi
      .spyOn(comparisonService, "getSessionReports")
      .mockRejectedValueOnce(new Error("report unavailable"));
    try {
      render(
        <SessionComplete
          booksHref="/books"
          bookId={TEST_SESSION_ID}
          child={childFixture}
          sessionId={TEST_SESSION_ID}
          summary={{ ...baseSummary, mispronounced_words: ["mèo"] }}
        />,
      );
      const link = screen.getByTestId("practice-difficult-words-cta");
      const reportFollowsLink = () =>
        link.compareDocumentPosition(
          screen.getByTestId("session-primary-reading-report"),
        ) & Node.DOCUMENT_POSITION_FOLLOWING;
      expect(reportFollowsLink()).toBeTruthy();
      expect(
        await screen.findByRole("button", { name: "Thử tải lại báo cáo" }),
      ).toBeVisible();
      expect(reportFollowsLink()).toBeTruthy();
      expect(link).toHaveAttribute(
        "href",
        `/reports/difficult-words?childId=${childFixture.id}`,
      );
    } finally {
      report.mockRestore();
    }
  });

  it("renders helpful message when no words were captured by STT", async () => {
    const user = userEvent.setup();
    render(
      <SessionComplete
        booksHref="/books"
        bookId={TEST_SESSION_ID}
        child={childFixture}
        sessionId={TEST_SESSION_ID}
        summary={{
          duration_minutes: 1,
          pages_explored: 1,
          practiced_words: 0,
          spoken_words: [],
          transcripts: [],
        }}
      />,
    );

    const resultBox = screen.getByRole("button", { name: /0 từ/i });
    await user.click(resultBox);

    expect(screen.getByTestId("spoken-words-container")).toBeInTheDocument();
    expect(
      screen.getByText(/Chưa ghi nhận từ nào trong lượt đọc này/i),
    ).toBeInTheDocument();
  });

  it("does not display missing completion metrics as invented zeroes", () => {
    render(
      <SessionComplete
        booksHref="/books"
        bookId={TEST_SESSION_ID}
        child={childFixture}
        sessionId={TEST_SESSION_ID}
        summary={{
          duration_minutes: null,
          pages_explored: null,
          practiced_words: null,
          spoken_words: null,
          transcripts: null,
        }}
      />,
    );

    expect(screen.getAllByText("Chưa ghi nhận")).toHaveLength(3);
    expect(
      screen.getByRole("button", { name: /Chưa ghi nhận/i }),
    ).toBeInTheDocument();
  });

  it("presents self-correction separately from the immutable first-pass score", async () => {
    render(
      <SessionComplete
        booksHref="/books"
        bookId={TEST_SESSION_ID}
        child={childFixture}
        sessionId={TEST_SESSION_ID}
        summary={{
          ...baseSummary,
          correct_words: ["đỏ"],
          mispronounced_words: ["đỏ"],
          skipped_words: [],
          score: 50,
          assessment: {
            first_pass_correct: 1,
            first_pass_incorrect: 1,
            self_corrected_words: 1,
            unresolved_words: 0,
            retry_attempts: 3,
            skipped_after_retry_limit: 0,
            recognition_uncertain: 0,
          },
        }}
      />,
    );
    expect(screen.getByText("50%")).toBeVisible();
    await userEvent.setup().click(screen.getByText("Lượt đầu và luyện lại"));
    expect(screen.getByText("Bé đã tự sửa đúng")).toBeVisible();
    expect(
      screen.getByText(/không thay đổi kết quả lượt đầu/),
    ).toBeInTheDocument();
    expect(screen.getByText(/Đúng 1\/2 từ/)).toBeInTheDocument();
  });

  it("links a completed reading session to Sentence Shooter with its book", () => {
    render(
      <SessionComplete
        booksHref="/books"
        bookId="book-id-with-special-chars"
        startPageId="first"
        endPageId="last"
        child={childFixture}
        sessionId={TEST_SESSION_ID}
        summary={baseSummary}
      />,
    );

    const practice = screen.getByRole("link", { name: "Ôn từ nhanh" });
    expect(practice).toHaveAttribute(
      "href",
      `/entertainment?practice=1&childId=${childFixture.id}`,
    );
    expect(
      practice.compareDocumentPosition(screen.getByText("5 phút")) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    const gameLink = screen.getByRole("link", { name: /Chơi game/i });
    expect(
      screen.getByRole("link", { name: "Đọc lại phần này" }),
    ).toHaveAttribute(
      "href",
      "/reading-preparation?bookId=book-id-with-special-chars&pageId=first&endPageId=last",
    );
    const href = new URL(
      gameLink.getAttribute("href") ?? "",
      "https://viread.test",
    );
    expect(href.pathname).toBe("/entertainment/sentence-shooter");
    expect(href.searchParams.get("book_id")).toBe("book-id-with-special-chars");
    expect(href.searchParams.get("source")).toBe("reading-completion");
    expect(href.searchParams.get("reading_session_id")).toBe(TEST_SESSION_ID);
  });

  it("does not offer the game for an incomplete selected reading range", () => {
    render(
      <SessionComplete
        booksHref="/books"
        bookId={TEST_SESSION_ID}
        child={childFixture}
        sessionId={TEST_SESSION_ID}
        summary={{
          ...baseSummary,
          selected_range_pages: 3,
          pages_explored: 2,
        }}
      />,
    );

    expect(
      screen.queryByRole("link", { name: "Ôn từ nhanh" }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole("link", { name: /Chơi game/i }),
    ).not.toBeInTheDocument();
  });

  it("keeps a session with no speech separate from an unsaved report", () => {
    render(
      <SessionComplete
        booksHref="/books"
        bookId={TEST_SESSION_ID}
        child={childFixture}
        sessionId={TEST_SESSION_ID}
        summary={baseSummary}
        reportState="no-speech"
      />,
    );
    expect(
      screen.getByText(/Đã lưu buổi đọc. Chưa ghi nhận lời bé đọc/),
    ).toBeVisible();
    expect(
      screen.queryByRole("link", { name: "Xem báo cáo" }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByTestId("session-primary-reading-report"),
    ).not.toBeInTheDocument();
    expect(
      screen.getByRole("link", { name: "Đọc lại phần này" }),
    ).toBeVisible();
  });

  it("renders at most one ReadingAssessmentSummary when both completion summary and saved session reports include assessment", async () => {
    const assessment = {
      first_pass_correct: 12,
      first_pass_incorrect: 2,
      self_corrected_words: 1,
      unresolved_words: 1,
      retry_attempts: 2,
      skipped_after_retry_limit: 0,
      recognition_uncertain: 0,
    };
    const spy = vi
      .spyOn(comparisonService, "getSessionReports")
      .mockResolvedValueOnce({
        session_id: TEST_SESSION_ID,
        total: 0,
        assessment,
        reports: [],
      });

    try {
      render(
        <SessionComplete
          booksHref="/books"
          bookId={TEST_SESSION_ID}
          child={childFixture}
          sessionId={TEST_SESSION_ID}
          summary={{
            ...baseSummary,
            correct_words: ["mèo", "nhỏ"],
            mispronounced_words: ["đang"],
            skipped_words: [],
            score: 67,
            assessment,
          }}
        />,
      );

      await waitFor(() => expect(spy).toHaveBeenCalledWith(TEST_SESSION_ID));
      await waitFor(() =>
        expect(
          screen.queryByTestId("session-primary-reading-report"),
        ).not.toBeInTheDocument(),
      );
      expect(
        screen.queryByText("Buổi này chưa có kết quả từng từ."),
      ).not.toBeInTheDocument();
      expect(screen.getByText("Lượt đầu và luyện lại")).toBeVisible();
      expect(screen.getByText("Bé đã tự sửa đúng")).not.toBeVisible();
      await userEvent.setup().click(screen.getByText("Lượt đầu và luyện lại"));
      expect(screen.getByText("Bé đã tự sửa đúng")).toBeVisible();
      expect(screen.getByText("86% (12/14 từ)")).toBeVisible();
      expect(
        screen.getAllByRole("region", {
          name: "Kết quả lượt đầu và luyện lại",
        }),
      ).toHaveLength(1);
    } finally {
      spy.mockRestore();
    }
  });

  it("paginates long spoken word lists and transcripts inside spoken-words-container", async () => {
    const user = userEvent.setup();
    const spokenWords = Array.from({ length: 30 }, (_, idx) => `từ-${idx + 1}`);
    const transcripts = Array.from(
      { length: 7 },
      (_, idx) => `Câu bé đọc số ${idx + 1}`,
    );

    render(
      <SessionComplete
        booksHref="/books"
        bookId={TEST_SESSION_ID}
        child={childFixture}
        sessionId={TEST_SESSION_ID}
        summary={{
          duration_minutes: 8,
          pages_explored: 4,
          practiced_words: 30,
          spoken_words: spokenWords,
          transcripts,
        }}
      />,
    );

    await user.click(screen.getByRole("button", { name: /30 từ/i }));

    expect(screen.getByText("từ-1")).toBeInTheDocument();
    expect(screen.getByText("từ-24")).toBeInTheDocument();
    expect(screen.queryByText("từ-25")).not.toBeInTheDocument();

    const wordsNav = screen.getByRole("navigation", {
      name: "Từ bé đã đọc",
    });
    await user.click(
      Array.from(wordsNav.querySelectorAll("button")).find((b) =>
        b.textContent?.includes("Tiếp"),
      )!,
    );
    expect(screen.getByText("từ-25")).toBeInTheDocument();
    expect(screen.getByText("từ-30")).toBeInTheDocument();
    expect(screen.queryByText("từ-1")).not.toBeInTheDocument();

    expect(screen.getByText(/Câu bé đọc số 5/)).toBeInTheDocument();
    expect(screen.queryByText(/Câu bé đọc số 6/)).not.toBeInTheDocument();
    const transcriptsNav = screen.getByRole("navigation", {
      name: "Câu đã nghe",
    });
    await user.click(
      Array.from(transcriptsNav.querySelectorAll("button")).find((b) =>
        b.textContent?.includes("Tiếp"),
      )!,
    );
    expect(screen.getByText(/Câu bé đọc số 6/)).toBeInTheDocument();
    expect(screen.getByText(/Câu bé đọc số 7/)).toBeInTheDocument();
  });
});
