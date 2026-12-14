"use client";

import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import ReadingReportPage from "@/app/(app)/sessions/[sessionId]/report/page";
import { AppServicesProvider } from "@/components/providers/app-services-provider";

const api = vi.hoisted(() => ({
  getSessionReports: vi.fn(),
  deleteReadingReport: vi.fn(),
}));

vi.mock("next/navigation", () => ({
  useParams: () => ({
    sessionId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
  }),
}));

vi.mock("@/lib/api/comparison-service", () => ({
  getSessionReports: api.getSessionReports,
  deleteReadingReport: api.deleteReadingReport,
}));

vi.mock("@/components/reading/ReadingReport", () => ({
  ReadingReport: ({
    result,
  }: {
    result: { report_id: string; transcript: string };
  }) => (
    <article data-testid={`saved-report-${result.report_id}`}>
      {result.transcript}
    </article>
  ),
}));

const sessionId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";

function renderReportPage() {
  return render(<ReadingReportPage />, { wrapper: AppServicesProvider });
}

function savedReport(reportId: string, transcript: string) {
  return {
    report_id: reportId,
    page_id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
    page_revision_id: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
    transcript,
    distance: 0,
    alignment: [],
    summary: {
      missing_words: [],
      extra_words: [],
      substitutions: [],
      repeated_count: 0,
      repeated_words: [],
      hesitations: [],
      hesitation_seconds: null,
    },
    created_at: "2026-11-02T10:00:00Z",
  };
}

function reportsResponse(reports: ReturnType<typeof savedReport>[]) {
  return {
    session_id: sessionId,
    total: reports.length,
    reports,
  };
}

beforeEach(() => {
  api.getSessionReports.mockReset();
  api.deleteReadingReport.mockReset().mockResolvedValue(undefined);
});

describe("per-session reading report page", () => {
  it("renders every report returned by the API", async () => {
    const first = savedReport("report-1", "Con mèo đang ngủ.");
    const second = savedReport("report-2", "Con chó đang chạy.");
    api.getSessionReports.mockResolvedValue(reportsResponse([first, second]));

    renderReportPage();

    const header = (await screen.findByText("2 báo cáo")).closest("header");
    expect(header).toContainElement(
      screen.getByTestId("print-session-report-btn"),
    );
    expect(header).toContainElement(
      screen.getByTestId("download-session-certificate-btn"),
    );
    expect(screen.getByTestId("saved-report-report-1")).toHaveTextContent(
      "Con mèo đang ngủ.",
    );
    expect(screen.getByTestId("saved-report-report-2")).toHaveTextContent(
      "Con chó đang chạy.",
    );
    expect(api.getSessionReports).toHaveBeenCalledWith(sessionId);
  });

  it("shows the saved assessment when no individual page reports are available", async () => {
    api.getSessionReports.mockResolvedValueOnce({
      ...reportsResponse([]),
      assessment: {
        first_pass_correct: 4,
        first_pass_incorrect: 1,
        self_corrected_words: 1,
        unresolved_words: 0,
        retry_attempts: 1,
        skipped_after_retry_limit: 0,
        recognition_uncertain: 0,
      },
    });

    renderReportPage();

    expect(await screen.findByText("80% (4/5 từ)")).toBeVisible();
    expect(screen.queryByText(/Đã lưu buổi đọc/)).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Kiểm tra lại" })).toBeVisible();
  });

  it("distinguishes a real empty report list and retries it", async () => {
    const user = userEvent.setup();
    api.getSessionReports
      .mockResolvedValueOnce(reportsResponse([]))
      .mockResolvedValueOnce(
        reportsResponse([savedReport("report-after-retry", "Bé đọc thật.")]),
      );

    renderReportPage();

    expect(await screen.findByText(/Đã lưu buổi đọc/)).toBeInTheDocument();
    expect(
      screen.queryByText("Không thể tải báo cáo đọc."),
    ).not.toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Kiểm tra lại" }));

    expect(
      await screen.findByTestId("saved-report-report-after-retry"),
    ).toHaveTextContent("Bé đọc thật.");
    expect(api.getSessionReports).toHaveBeenCalledTimes(2);
  });

  it("shows an API failure separately from empty data and supports retry", async () => {
    const user = userEvent.setup();
    api.getSessionReports
      .mockRejectedValueOnce(new Error("Không thể tải báo cáo đọc."))
      .mockResolvedValueOnce(
        reportsResponse([
          savedReport("report-recovered", "Transcript đã lưu."),
        ]),
      );

    renderReportPage();

    expect(
      await screen.findByText("Không thể tải báo cáo đọc."),
    ).toBeInTheDocument();
    expect(screen.queryByText(/Đã lưu buổi đọc/)).not.toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Thử tải lại" }));

    expect(
      await screen.findByTestId("saved-report-report-recovered"),
    ).toHaveTextContent("Transcript đã lưu.");
    expect(api.getSessionReports).toHaveBeenCalledTimes(2);
  });

  it("removes only the selected report after successful deletion", async () => {
    const user = userEvent.setup();
    const first = savedReport("report-to-delete", "Bài đọc cần xóa.");
    const second = savedReport("report-to-keep", "Bài đọc được giữ.");
    api.getSessionReports.mockResolvedValue(reportsResponse([first, second]));

    renderReportPage();

    await screen.findByTestId("saved-report-report-to-delete");
    await user.click(screen.getAllByRole("button", { name: "Xóa báo cáo" })[0]);
    await user.click(
      await screen.findByRole("button", { name: "Xác nhận xóa" }),
    );

    await waitFor(() => {
      expect(api.deleteReadingReport).toHaveBeenCalledWith("report-to-delete");
      expect(
        screen.queryByTestId("saved-report-report-to-delete"),
      ).not.toBeInTheDocument();
    });
    expect(screen.getByTestId("saved-report-report-to-keep")).toHaveTextContent(
      "Bài đọc được giữ.",
    );
  });

  it("renders a single Báo cáo đọc heading, groups multi-page sessions by page switcher, and protects immutable v1 first-pass reports", async () => {
    const user = userEvent.setup();
    const page1FirstPass = {
      ...savedReport("rep-p1-v1", "Trang 1 lượt đầu"),
      page_id: "11111111-1111-4111-8111-111111111111",
      page_revision_id: "11111111-1111-4111-8111-111111111112",
      created_at: "2026-11-02T10:00:00Z",
      summary: {
        ...savedReport("rep-p1-v1", "").summary,
        assessment_version: 1,
      },
    };
    const page1Retry = {
      ...savedReport("rep-p1-retry", "Trang 1 đối chiếu bổ sung"),
      page_id: "11111111-1111-4111-8111-111111111111",
      page_revision_id: "11111111-1111-4111-8111-111111111112",
      created_at: "2026-11-02T10:01:00Z",
    };
    const page2Report = {
      ...savedReport("rep-p2-v1", "Trang 2 lượt đầu"),
      page_id: "22222222-2222-4222-8222-222222222221",
      page_revision_id: "22222222-2222-4222-8222-222222222222",
      created_at: "2026-11-02T10:03:00Z",
      summary: {
        ...savedReport("rep-p2-v1", "").summary,
        assessment_version: 1,
      },
    };
    api.getSessionReports.mockResolvedValue(
      reportsResponse([page1Retry, page1FirstPass, page2Report]),
    );

    renderReportPage();

    expect(
      await screen.findByTestId("saved-report-rep-p1-v1"),
    ).toBeInTheDocument();
    expect(
      screen.getAllByRole("heading", { name: "Báo cáo đọc" }),
    ).toHaveLength(1);
    expect(
      screen.getByText("Kết quả lượt đầu được giữ nguyên"),
    ).toBeInTheDocument();
    expect(screen.getByText("Lượt đọc khác (1)")).toBeInTheDocument();
    // Page 2 is not stacked vertically below Page 1; user switches cleanly.
    expect(
      screen.queryByTestId("saved-report-rep-p2-v1"),
    ).not.toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Trang 2" }));
    expect(
      await screen.findByTestId("saved-report-rep-p2-v1"),
    ).toHaveTextContent("Trang 2 lượt đầu");
    expect(
      screen.queryByTestId("saved-report-rep-p1-v1"),
    ).not.toBeInTheDocument();
  });

  it("windows page switcher buttons cleanly when a session has 20+ pages", async () => {
    const user = userEvent.setup();
    const twentyPageReports = Array.from({ length: 20 }, (_, idx) => ({
      ...savedReport(`rep-p-${idx + 1}`, `Nội dung trang ${idx + 1}`),
      page_id: `11111111-1111-4111-8111-0000000000${String(idx + 1).padStart(2, "0")}`,
      page_revision_id: `22222222-2222-4222-8222-0000000000${String(idx + 1).padStart(2, "0")}`,
      created_at: `2026-11-02T10:${String(idx).padStart(2, "0")}:00Z`,
    }));
    api.getSessionReports.mockResolvedValue(reportsResponse(twentyPageReports));

    renderReportPage();
    expect(
      await screen.findByTestId("saved-report-rep-p-1"),
    ).toBeInTheDocument();

    const pageNav = screen.getByRole("navigation", {
      name: "Chọn trang có báo cáo",
    });
    // Prev + Next + at most 7 numbered page buttons = <= 9 buttons total
    expect(pageNav.querySelectorAll("button").length).toBeLessThanOrEqual(9);
    expect(pageNav).toHaveTextContent("…");

    await user.click(screen.getByRole("button", { name: "Trang 20" }));
    expect(
      await screen.findByTestId("saved-report-rep-p-20"),
    ).toHaveTextContent("Nội dung trang 20");
  });
});
