import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AuthRuntimeContext } from "@/components/auth/auth-service-provider";
import { AppServicesProvider } from "@/components/providers/app-services-provider";
import { AppStoreContext } from "@/components/providers/app-store-provider";
import { ProgressReportScreen } from "@/components/reports/progress-report-screen";
import {
  childFixture as child,
  progressReportFixture as report,
  TEST_CHILD_ID,
  TEST_FOREIGN_CHILD_ID,
} from "@/test/fixtures/report-data-fixture";
import type { ProgressReportDTO } from "@/types/reports";

const navigation = vi.hoisted(() => ({ push: vi.fn() }));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: navigation.push }),
}));
vi.mock("@/lib/supabase/client", () => ({
  createBrowserSupabaseClient: () => ({
    auth: {
      initialize: async () => ({ error: null }),
      getSession: async () => ({
        data: { session: { access_token: "isolated-test-token" } },
        error: null,
      }),
    },
  }),
}));
vi.mock("@/lib/supabase/config", () => ({
  getApiBaseUrl: () => "http://127.0.0.1:8000",
}));
const second = { ...child, id: TEST_FOREIGN_CHILD_ID, alias: "Bé thứ hai" };
let current: ProgressReportDTO;
const fetchMock = vi.fn();
const option = {
  id: report.id,
  child_id: TEST_CHILD_ID,
  period_start: report.period_start,
  period_end: report.period_end,
  generated_at: report.generated_at,
};
const older = {
  ...option,
  period_start: "2026-08-01",
  period_end: "2026-08-31",
};
function respond(input: string) {
  const url = new URL(input);
  if (url.pathname === "/profiles/children")
    return Response.json([child, second]);
  if (url.pathname === `/profiles/children/${TEST_CHILD_ID}`)
    return Response.json(child);
  if (url.pathname === `/profiles/children/${TEST_FOREIGN_CHILD_ID}`)
    return Response.json(second);
  if (url.pathname.endsWith("/periods"))
    return Response.json({ items: [option], next_cursor: "page-2" });
  return Response.json({
    ...current,
    child_id: url.pathname.split("/").at(-1),
  });
}
beforeEach(() => {
  current = report;
  navigation.push.mockReset();
  fetchMock.mockReset();
  fetchMock.mockImplementation(async (url: string) => respond(url));
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => vi.unstubAllGlobals());
function renderReport(
  props: React.ComponentProps<typeof ProgressReportScreen> = {},
) {
  return render(
    <AppServicesProvider>
      <ProgressReportScreen {...props} />
    </AppServicesProvider>,
  );
}

describe("Saved reading progress UI", () => {
  it.each(["verified", "switched", "unowned"] as const)(
    "syncs a linked report to the header only after confirming the active family (%s)",
    async (scenario) => {
      const pending = Promise.withResolvers<Response>();
      const store = {
        selectedChildId: second.id,
        validatedSelectedChild: second,
        selectChild: vi.fn(),
        clearSelectedChild: vi.fn(),
        setValidatedSelectedChild: vi.fn(),
      };
      fetchMock.mockImplementation(async (input: string) =>
        input.endsWith("/profiles/children") ? pending.promise : respond(input),
      );
      const reportView = (selectedChildId: string | null) => (
        <AuthRuntimeContext.Provider
          value={{
            hasProvider: true,
            initialUserId: child.parent_id,
            initializationFailure: null,
            isPasswordRecovery: false,
            lastEvent: null,
            mode: "supabase",
            session: null,
            status: "ready",
          }}
        >
          <AppStoreContext.Provider value={{ ...store, selectedChildId }}>
            <AppServicesProvider>
              <ProgressReportScreen requestedChildId={child.id} />
            </AppServicesProvider>
          </AppStoreContext.Provider>
        </AuthRuntimeContext.Provider>
      );
      const view = render(reportView(second.id));
      await waitFor(() =>
        expect(
          fetchMock.mock.calls.some(([url]) =>
            url.endsWith("/profiles/children"),
          ),
        ).toBe(true),
      );
      expect(store.selectChild).not.toHaveBeenCalled();
      if (scenario === "switched") view.rerender(reportView(null));
      await act(async () => {
        pending.resolve(
          Response.json(scenario === "unowned" ? [second] : [second, child]),
        );
      });
      if (scenario !== "unowned") {
        await screen.findByRole("heading", {
          name: `Tiến bộ của ${child.alias}`,
        });
      } else {
        expect(screen.queryByText("4 buổi")).not.toBeInTheDocument();
      }
      if (scenario === "verified") {
        expect(store.selectChild).toHaveBeenCalledExactlyOnceWith(child.id);
        expect(store.setValidatedSelectedChild).toHaveBeenCalledWith(child);
      } else {
        expect(store.selectChild).not.toHaveBeenCalled();
        expect(store.setValidatedSelectedChild).not.toHaveBeenCalled();
      }
    },
  );

  it("opens an older saved latest report, labels its actual period and never promises live aggregation", async () => {
    renderReport();
    expect(
      screen.getByLabelText("Đang tải báo cáo tiến bộ"),
    ).toBeInTheDocument();
    await screen.findByText("4 buổi");
    expect(screen.getByText(/Kỳ: 2026-09-02 → 2026-10-01/)).toBeInTheDocument();
    expect(screen.getByLabelText("Kỳ báo cáo đã lưu")).toHaveValue("latest");
    expect(
      screen.getByText(/Báo cáo không đổi sau từng buổi/),
    ).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Lịch sử đọc" })).toHaveAttribute(
      "href",
      `/sessions?childId=${TEST_CHILD_ID}`,
    );
  });
  it("selects an exact period and resets it when switching child", async () => {
    const user = userEvent.setup();
    renderReport({
      requestedPeriodStart: report.period_start,
      requestedPeriodEnd: report.period_end,
    });
    await screen.findByText("4 buổi");
    await user.selectOptions(
      screen.getByLabelText("Kỳ báo cáo đã lưu"),
      "latest",
    );
    expect(navigation.push).toHaveBeenLastCalledWith(
      `/reports?childId=${TEST_CHILD_ID}`,
    );
    await user.selectOptions(
      screen.getByLabelText("Chọn hồ sơ bé để xem dữ liệu"),
      TEST_FOREIGN_CHILD_ID,
    );
    expect(navigation.push).toHaveBeenLastCalledWith(
      `/reports?childId=${TEST_FOREIGN_CHILD_ID}`,
    );
  });
  it("paginates saved periods without repeating an existing option", async () => {
    const user = userEvent.setup();
    fetchMock.mockImplementation(async (url: string) =>
      url.includes("cursor=page-2")
        ? Response.json({ items: [older], next_cursor: null })
        : respond(url),
    );
    renderReport();
    await screen.findByText("4 buổi");
    await user.click(screen.getByRole("button", { name: "Tải thêm kỳ" }));
    await screen.findByRole("option", { name: "2026-08-01 → 2026-08-31" });
    await user.selectOptions(
      screen.getByLabelText("Kỳ báo cáo đã lưu"),
      "2026-08-01/2026-08-31",
    );
    expect(navigation.push).toHaveBeenLastCalledWith(
      `/reports?childId=${TEST_CHILD_ID}&period_start=2026-08-01&period_end=2026-08-31`,
    );
  });
  it.each([200, 400])(
    "isolates pending pages after the active profile changes outside the URL (old page %i)",
    async (status) => {
      const user = userEvent.setup();
      const pending = Promise.withResolvers<Response>();
      fetchMock.mockImplementation(async (url: string) => {
        if (url.includes("cursor=page-2")) return pending.promise;
        if (url.endsWith(`/${second.id}/periods`))
          return Response.json({
            items: [{ ...option, child_id: second.id }],
            next_cursor: "page-3",
          });
        return respond(url);
      });
      const withSelection = (selectedChildId: string) => (
        <AppStoreContext.Provider
          value={{
            selectedChildId,
            validatedSelectedChild: null,
            selectChild: vi.fn(),
            clearSelectedChild: vi.fn(),
            setValidatedSelectedChild: vi.fn(),
          }}
        >
          <AppServicesProvider>
            <ProgressReportScreen />
          </AppServicesProvider>
        </AppStoreContext.Provider>
      );
      const view = render(withSelection(child.id));
      await user.click(
        await screen.findByRole("button", { name: "Tải thêm kỳ" }),
      );
      await waitFor(() =>
        expect(
          fetchMock.mock.calls.some(([url]) => url.includes("cursor=page-2")),
        ).toBe(true),
      );
      view.rerender(withSelection(second.id));
      await screen.findByRole("heading", {
        name: `Tiến bộ của ${second.alias}`,
      });
      const canLoadNext = screen.queryByRole("button", { name: "Tải thêm kỳ" });
      await act(async () =>
        pending.resolve(
          Response.json({ items: [older], next_cursor: null }, { status }),
        ),
      );
      expect(
        screen.queryByRole("option", { name: "2026-08-01 → 2026-08-31" }),
      ).not.toBeInTheDocument();
      expect(
        screen.queryByText("Chưa tải được danh sách kỳ"),
      ).not.toBeInTheDocument();
      expect(canLoadNext).toBeEnabled();
    },
  );
  it("preserves missing metrics, real zeros and explicit legacy values", async () => {
    current = {
      ...report,
      completed_sessions: null,
      reading_duration_ms: null,
      omission_count: null,
      repetition_count: 0,
      difficult_words: null,
      legacy: { avg_fluency: 80, total_books: 2 },
      data_status: "partial",
      availability: {
        metrics: "partial",
        difficult_words: "absent",
        comparison: "absent",
      },
    };
    renderReport();
    await screen.findByText("Báo cáo có dữ liệu chưa đầy đủ");
    expect(screen.queryByText("0 buổi")).not.toBeInTheDocument();
    const table = screen.getByRole("table");
    expect(
      within(table).getByRole("row", { name: "Bỏ sót Chưa có dữ liệu" }),
    ).toBeInTheDocument();
    expect(
      within(table).getByRole("row", { name: "Lặp từ 0" }),
    ).toBeInTheDocument();
    expect(screen.getByText("Điểm trôi chảy trung bình")).toBeInTheDocument();
    expect(
      screen.queryByText("Báo cáo này chưa ghi nhận từ cần luyện."),
    ).not.toBeInTheDocument();
    expect(screen.getByText("Chưa đủ kỳ so sánh")).toBeInTheDocument();
  });
  it("keeps filters usable and explains the first reading for a genuinely empty history", async () => {
    fetchMock.mockImplementation(async (url: string) => {
      if (url.endsWith("/periods"))
        return Response.json({
          items: [],
          next_cursor: null,
          needs_sync: false,
        });
      if (url.includes("/system/progress/"))
        return Response.json({}, { status: 404 });
      return respond(url);
    });
    renderReport();
    await screen.findByText("Cùng bé đọc buổi đầu tiên");
    expect(
      fetchMock.mock.calls.some(([url]) => String(url).endsWith("/sync")),
    ).toBe(false);
    expect(screen.getByLabelText("Kỳ báo cáo đã lưu")).toBeEnabled();
    expect(screen.queryByText("0 buổi")).not.toBeInTheDocument();
  });

  it("recovers a saved period if the simultaneous latest lookup was too early", async () => {
    fetchMock.mockImplementation(async (url: string) => {
      if (url.endsWith(`/system/progress/${TEST_CHILD_ID}`))
        return Response.json({}, { status: 404 });
      if (url.includes("period_start=")) return Response.json(report);
      return respond(url);
    });
    renderReport();
    expect(await screen.findByText("4 buổi")).toBeVisible();
    expect(
      screen.queryByText("Cùng bé đọc buổi đầu tiên"),
    ).not.toBeInTheDocument();
    expect(
      fetchMock.mock.calls.some(([url]) => String(url).endsWith("/sync")),
    ).toBe(false);
  });

  it.each([
    { ...older, generated_at: "2026-10-02T00:00:00Z" },
    { ...option, generated_at: "2026-10-01T07:05:00+07:00" },
  ])("refreshes a successful but older latest snapshot (%s)", async (stale) => {
    fetchMock.mockImplementation(async (url: string) =>
      url.endsWith(`/system/progress/${TEST_CHILD_ID}`)
        ? Response.json({ ...report, ...stale, completed_sessions: 2 })
        : respond(url),
    );
    renderReport();
    expect(await screen.findByText("4 buổi")).toBeVisible();
    expect(
      fetchMock.mock.calls.filter(([url]) => url.includes("period_start=")),
    ).toHaveLength(1);
  });

  it("does not replace a newer latest snapshot with an older period list", async () => {
    current = { ...report, generated_at: "2026-10-01T01:00:00Z" };
    renderReport();
    expect(await screen.findByText("4 buổi")).toBeVisible();
    expect(
      fetchMock.mock.calls.some(([url]) => url.includes("period_start=")),
    ).toBe(false);
  });

  it("preserves the older report with a retry if the confirmed newer period cannot be read", async () => {
    fetchMock.mockImplementation(async (url: string) => {
      if (url.endsWith(`/system/progress/${TEST_CHILD_ID}`))
        return Response.json({ ...report, ...older, completed_sessions: 2 });
      if (url.includes("period_start="))
        return Response.json({}, { status: 404 });
      return respond(url);
    });
    renderReport();
    expect(await screen.findByText("2 buổi")).toBeVisible();
    expect(screen.getByRole("button", { name: "Thử lại" })).toBeEnabled();
  });

  it("offers retry when a requested repair returns no snapshot and the read failed", async () => {
    fetchMock.mockImplementation(async (url: string) => {
      if (url.endsWith("/periods"))
        return Response.json({
          items: [],
          next_cursor: null,
          needs_sync: true,
        });
      if (url.endsWith("/sync")) return Response.json(null);
      if (url.endsWith(`/system/progress/${TEST_CHILD_ID}`))
        return Response.json({}, { status: 404 });
      return respond(url);
    });
    renderReport();
    expect(
      await screen.findByRole("button", { name: "Thử lại" }),
    ).toBeEnabled();
    expect(
      screen.queryByText("Cùng bé đọc buổi đầu tiên"),
    ).not.toBeInTheDocument();
  });

  it("does not claim the child has never read when the period list failed", async () => {
    fetchMock.mockImplementation(async (url: string) => {
      if (url.endsWith("/periods")) return Response.json({}, { status: 503 });
      if (url.endsWith(`/system/progress/${TEST_CHILD_ID}`))
        return Response.json({}, { status: 404 });
      return respond(url);
    });
    renderReport();
    expect(
      await screen.findByRole("button", { name: "Thử lại" }),
    ).toBeEnabled();
    expect(
      screen.queryByText("Chưa có báo cáo đã lưu"),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByText("Cùng bé đọc buổi đầu tiên"),
    ).not.toBeInTheDocument();
  });
  it("shows a period-list failure without discarding the valid report", async () => {
    fetchMock.mockImplementation(async (url: string) =>
      url.includes("/periods")
        ? Response.json({}, { status: 503 })
        : respond(url),
    );
    renderReport();
    await screen.findByText("4 buổi");
    expect(screen.getByText("Chưa tải được danh sách kỳ")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Thử lại" })).toBeInTheDocument();
  });
  it("rejects invalid dates without requesting data or silently showing latest", async () => {
    renderReport({
      requestedPeriodStart: "2026-02-30",
      requestedPeriodEnd: "2026-03-01",
    });
    expect(screen.getByText("Kỳ báo cáo không hợp lệ")).toBeInTheDocument();
    expect(fetchMock).not.toHaveBeenCalled();
  });
  it("does not show old-child data while navigation is loading or after its request resolves late", async () => {
    let resolve: (response: Response) => void = () => {};
    const pending = new Promise<Response>((done) => {
      resolve = done;
    });
    fetchMock.mockImplementation(async (url: string) =>
      url.endsWith(`/system/progress/${TEST_CHILD_ID}`)
        ? pending
        : respond(url),
    );
    const view = renderReport({ requestedChildId: TEST_CHILD_ID });
    await waitFor(() =>
      expect(
        fetchMock.mock.calls.some(([url]) =>
          String(url).endsWith(`/system/progress/${TEST_CHILD_ID}`),
        ),
      ).toBe(true),
    );
    view.rerender(
      <AppServicesProvider>
        <ProgressReportScreen requestedChildId={TEST_FOREIGN_CHILD_ID} />
      </AppServicesProvider>,
    );
    expect(screen.queryByText("4 buổi")).not.toBeInTheDocument();
    await screen.findByRole("heading", {
      name: `Tiến bộ của ${second.alias}`,
    });
    await act(async () =>
      resolve(Response.json({ ...report, completed_sessions: 999 })),
    );
    expect(screen.queryByText("999 buổi")).not.toBeInTheDocument();
    expect(
      screen.getByRole("heading", {
        name: `Tiến bộ của ${second.alias}`,
      }),
    ).toBeInTheDocument();
  });

  it("renders at most one ReadingAssessmentSummary when both saved report and rolling AI assessment include reading_assessment", async () => {
    const assessmentBlock = {
      first_pass_correct: 40,
      first_pass_incorrect: 5,
      self_corrected_words: 3,
      unresolved_words: 2,
      retry_attempts: 6,
      skipped_after_retry_limit: 0,
      recognition_uncertain: 1,
    };
    current = {
      ...report,
      assessment: assessmentBlock,
    };
    fetchMock.mockImplementation(async (url: string) => {
      if (
        url.includes("/tutor/children/") &&
        url.includes("progress-assessment")
      ) {
        return Response.json({
          child_id: TEST_CHILD_ID,
          period_start: "2026-09-02",
          period_end: "2026-10-01",
          days: 30,
          generated_at: "2026-10-01T10:00:00+07:00",
          data_status: "OK",
          score: {
            overall: 82,
            previous_overall: 76,
            delta: 6,
            grade: "GOOD",
            grade_label: "Tốt",
            components: [
              {
                key: "ACCURACY",
                label: "Đọc đúng",
                score: 88,
                previous_score: 82,
                detail: "Đọc tốt",
              },
            ],
          },
          metrics: {
            reading_assessment: assessmentBlock,
            sessions: 4,
            active_days: 3,
            reading_minutes: 30,
            books: 2,
            pages_compared: 6,
            words_read: 45,
            coverage_pct: 90,
            accuracy_pct: 88.9,
            skipped_rate_pct: 4,
            substitution_rate_pct: 6,
            hesitations: 2,
            repeated_words: 1,
            hesitations_per_100_words: 4.4,
            words_per_minute: 55,
            comprehension_answered: 4,
            comprehension_first_try_pct: 75,
            comprehension_by_type: [],
            retry_confirmed: 3,
            retry_failed: 2,
          },
          weekly: [],
          difficult_words: [],
          assessment: {
            source: "AI",
            model: "gemini-test",
            headline: "Bé đọc ổn định",
            summary: "Nhận xét tổng hợp 30 ngày.",
            strengths: ["Đều đặn"],
            weaknesses: [],
            actions: [],
            practice_words: [],
            encouragement: "Tiếp tục phát huy!",
          },
          ai_cached: true,
        });
      }
      return respond(url);
    });

    render(
      <AppServicesProvider scenario="default">
        <ProgressReportScreen />
      </AppServicesProvider>,
    );
    await screen.findByText("Bé đọc ổn định");
    expect(
      screen.getAllByRole("region", { name: "Kết quả lượt đầu và luyện lại" }),
    ).toHaveLength(1);
  });

  it.each([true, false])(
    "uses the latest report even when the period list arrived empty (explicit child %s)",
    async (explicit) => {
      let resolveReport!: (response: Response) => void;
      const pending = new Promise<Response>((resolve) => {
        resolveReport = resolve;
      });
      fetchMock.mockImplementation(async (url: string) => {
        if (url.endsWith("/periods"))
          return Response.json({ items: [], next_cursor: null });
        if (url.endsWith(`/system/progress/${TEST_CHILD_ID}`)) return pending;
        return respond(url);
      });
      renderReport(explicit ? { requestedChildId: TEST_CHILD_ID } : {});
      await waitFor(() =>
        expect(
          fetchMock.mock.calls.some(([url]) =>
            String(url).endsWith("/periods"),
          ),
        ).toBe(true),
      );
      expect(
        screen.queryByText("Chưa có báo cáo đã lưu"),
      ).not.toBeInTheDocument();
      await act(async () => resolveReport(Response.json(report)));
      expect(await screen.findByText("4 buổi")).toBeVisible();
    },
  );

  it("repairs missing progress from completed sessions and makes the new period selectable", async () => {
    fetchMock.mockImplementation(async (url: string, options: RequestInit) => {
      if (url.endsWith("/periods"))
        return Response.json({
          items: [],
          next_cursor: null,
          needs_sync: true,
        });
      if (url.endsWith(`/system/progress/${TEST_CHILD_ID}`))
        return Response.json({}, { status: 404 });
      if (
        url.endsWith(`/system/progress/${TEST_CHILD_ID}/sync`) &&
        options.method === "POST"
      )
        return Response.json({
          ...report,
          automatic: true,
          data_status: "partial",
          difficult_words: null,
          comprehension_accuracy: null,
          omission_rate: null,
        });
      return respond(url);
    });
    renderReport();
    expect(await screen.findByText("4 buổi")).toBeVisible();
    expect(
      screen.queryByText("Chưa có báo cáo đã lưu"),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByText("Báo cáo có dữ liệu chưa đầy đủ"),
    ).not.toBeInTheDocument();
    expect(screen.getByLabelText("Kỳ báo cáo đã lưu")).toHaveTextContent(
      report.period_end,
    );
  });

  it("offers retry if restoring progress fails and never reports a false empty history", async () => {
    fetchMock.mockImplementation(async (url: string) => {
      if (url.endsWith("/periods"))
        return Response.json({
          items: [],
          next_cursor: null,
          needs_sync: true,
        });
      if (url.endsWith("/sync")) return Response.json({}, { status: 500 });
      if (url.endsWith(`/system/progress/${TEST_CHILD_ID}`))
        return Response.json({}, { status: 404 });
      return respond(url);
    });
    renderReport();
    expect(await screen.findByText("Chưa tải được báo cáo")).toBeVisible();
    expect(screen.getByRole("button", { name: "Thử lại" })).toBeEnabled();
    expect(
      screen.queryByText("Chưa có báo cáo đã lưu"),
    ).not.toBeInTheDocument();
  });

  it.each([
    { request: "periods", status: 403 },
    { request: "sync", status: 404 },
    { request: "sync", status: 403 },
    { request: "next page", status: 404 },
    { request: "report", status: 403 },
    { request: "saved fallback", status: 403 },
  ])(
    "retires the previous report when access is lost during $request ($status)",
    async ({ request, status }) => {
      fetchMock.mockImplementation(async (url: string) => {
        if (url.endsWith("/periods")) {
          if (request === "periods") return Response.json({}, { status });
          return Response.json({
            items: [option],
            next_cursor: "page-2",
            needs_sync: request === "sync" || request === "saved fallback",
          });
        }
        if (url.endsWith("/sync") && request === "saved fallback")
          return Response.json({}, { status: 500 });
        if (
          url.endsWith(`/system/progress/${TEST_CHILD_ID}`) &&
          (request === "report" || request === "saved fallback")
        )
          return Response.json({}, { status });
        if (url.endsWith("/sync") || url.includes("cursor=page-2"))
          return Response.json({}, { status });
        return respond(url);
      });
      renderReport();
      if (request === "next page") {
        await userEvent
          .setup()
          .click(await screen.findByRole("button", { name: "Tải thêm kỳ" }));
      }
      expect(
        await screen.findByText(
          status === 404 ? "Không tìm thấy báo cáo" : "Chưa tải được báo cáo",
        ),
      ).toBeVisible();
      expect(screen.queryByText("4 buổi")).not.toBeInTheDocument();
      expect(
        screen.queryByLabelText("Kỳ báo cáo đã lưu"),
      ).not.toBeInTheDocument();
      expect(
        screen.queryByRole("heading", { name: `Tiến bộ của ${child.alias}` }),
      ).not.toBeInTheDocument();
    },
  );

  it("keeps a saved report readable if synchronization fails temporarily", async () => {
    fetchMock.mockImplementation(async (url: string) => {
      if (url.endsWith("/periods"))
        return Response.json({
          items: [option],
          next_cursor: null,
          needs_sync: true,
        });
      if (url.endsWith("/sync")) return Response.json({}, { status: 500 });
      return respond(url);
    });
    renderReport();
    expect(await screen.findByText("4 buổi")).toBeVisible();
    expect(screen.getByRole("button", { name: "Thử lại" })).toBeEnabled();
  });

  it("keeps an explicit historical period read-only even when the latest period needs repair", async () => {
    fetchMock.mockImplementation(async (url: string) =>
      url.endsWith("/periods")
        ? Response.json({
            items: [option],
            next_cursor: null,
            needs_sync: true,
          })
        : respond(url),
    );
    renderReport({
      requestedPeriodStart: report.period_start,
      requestedPeriodEnd: report.period_end,
    });
    expect(await screen.findByText("4 buổi")).toBeVisible();
    expect(
      fetchMock.mock.calls.some(([url]) => String(url).endsWith("/sync")),
    ).toBe(false);
  });

  it("dispatches periods and progress requests concurrently when an explicit period is selected", async () => {
    let resolvePeriods!: (response: Response) => void;
    let resolveReport!: (response: Response) => void;
    const periodsPending = new Promise<Response>((done) => {
      resolvePeriods = done;
    });
    const reportPending = new Promise<Response>((done) => {
      resolveReport = done;
    });

    fetchMock.mockImplementation(async (url: string) => {
      const parsed = new URL(url);
      if (parsed.pathname.endsWith("/periods")) return periodsPending;
      if (parsed.pathname === `/system/progress/${TEST_CHILD_ID}`) {
        return reportPending;
      }
      return respond(url);
    });

    renderReport({
      requestedPeriodStart: report.period_start,
      requestedPeriodEnd: report.period_end,
    });

    await waitFor(() => {
      expect(
        fetchMock.mock.calls.some(([url]) => String(url).includes("/periods")),
      ).toBe(true);
      expect(
        fetchMock.mock.calls.some(([url]) =>
          String(url).includes(
            `/system/progress/${TEST_CHILD_ID}?period_start=${report.period_start}&period_end=${report.period_end}`,
          ),
        ),
      ).toBe(true);
    });

    await act(async () => {
      resolvePeriods(Response.json({}, { status: 503 }));
      resolveReport(Response.json(report));
    });

    await screen.findByText("4 buổi");
    expect(screen.getByText("Chưa tải được danh sách kỳ")).toBeInTheDocument();
  });

  it("ignores stale parallel explicit-period responses after switching filters", async () => {
    let resolveStalePeriods!: (response: Response) => void;
    let resolveStaleReport!: (response: Response) => void;
    const stalePeriodsPending = new Promise<Response>((done) => {
      resolveStalePeriods = done;
    });
    const staleReportPending = new Promise<Response>((done) => {
      resolveStaleReport = done;
    });

    fetchMock.mockImplementation(async (url: string) => {
      const parsed = new URL(url);
      if (parsed.pathname === `/system/progress/${TEST_CHILD_ID}/periods`) {
        return stalePeriodsPending;
      }
      if (parsed.pathname === `/system/progress/${TEST_CHILD_ID}`) {
        return staleReportPending;
      }
      return respond(url);
    });

    const view = renderReport({
      requestedChildId: TEST_CHILD_ID,
      requestedPeriodStart: report.period_start,
      requestedPeriodEnd: report.period_end,
    });

    await waitFor(() => {
      expect(
        fetchMock.mock.calls.some(([url]) =>
          String(url).includes(`/system/progress/${TEST_CHILD_ID}/periods`),
        ),
      ).toBe(true);
      expect(
        fetchMock.mock.calls.some(([url]) =>
          String(url).includes(
            `/system/progress/${TEST_CHILD_ID}?period_start=${report.period_start}&period_end=${report.period_end}`,
          ),
        ),
      ).toBe(true);
    });

    view.rerender(
      <AppServicesProvider>
        <ProgressReportScreen
          requestedChildId={TEST_FOREIGN_CHILD_ID}
          requestedPeriodStart={older.period_start}
          requestedPeriodEnd={older.period_end}
        />
      </AppServicesProvider>,
    );

    await screen.findByRole("heading", {
      name: `Tiến bộ của ${second.alias}`,
    });

    await act(async () => {
      resolveStalePeriods(
        Response.json({ items: [option], next_cursor: null }),
      );
      resolveStaleReport(Response.json({ ...report, completed_sessions: 777 }));
    });

    expect(screen.queryByText("777 buổi")).not.toBeInTheDocument();
    expect(
      screen.getByRole("heading", {
        name: `Tiến bộ của ${second.alias}`,
      }),
    ).toBeInTheDocument();
  });

  it("handles listPeriods 503 paired with reportService.get 404 (empty + periodsError) and 503 (unavailable + periodsError) when an explicit period is selected", async () => {
    fetchMock.mockImplementation(async (url: string) => {
      const parsed = new URL(url);
      if (parsed.pathname.endsWith("/periods")) {
        return Response.json({}, { status: 503 });
      }
      if (parsed.pathname === `/system/progress/${TEST_CHILD_ID}`) {
        return Response.json({}, { status: 404 });
      }
      return respond(url);
    });

    const firstView = renderReport({
      requestedPeriodStart: report.period_start,
      requestedPeriodEnd: report.period_end,
    });

    await screen.findByText("Chưa tải được danh sách kỳ");
    expect(
      screen.getByText("Chưa có báo cáo cho kỳ đã chọn"),
    ).toBeInTheDocument();
    firstView.unmount();

    fetchMock.mockImplementation(async (url: string) => {
      const parsed = new URL(url);
      if (parsed.pathname.endsWith("/periods")) {
        return Response.json({}, { status: 503 });
      }
      if (parsed.pathname === `/system/progress/${TEST_CHILD_ID}`) {
        return Response.json({}, { status: 503 });
      }
      return respond(url);
    });

    renderReport({
      requestedPeriodStart: report.period_start,
      requestedPeriodEnd: report.period_end,
    });

    await screen.findByText("Chưa tải được danh sách kỳ");
    expect(screen.getByText("Dữ liệu đang chờ bổ sung")).toBeInTheDocument();
  });

  it("paginates large difficult words lists (6 per page) instead of expanding all at once", async () => {
    const user = userEvent.setup();
    const manyWords = Array.from({ length: 15 }, (_, idx) => ({
      normalized_word: `tu-${idx + 1}`,
      display_text: `Từ khó ${idx + 1}`,
      difficulty_score: 15 - idx,
      omission_count: 1,
      repetition_count: 0,
      long_pause_count: 0,
      read_example_count: 0,
      session_count: 2,
      last_seen_at: "2026-10-01T01:00:00Z",
      evidence_word_ids: [
        `50000000-0000-4000-8000-0000000000${String(idx + 1).padStart(2, "0")}`,
      ],
    }));
    current = {
      ...report,
      difficult_words: manyWords,
    };

    renderReport();
    await screen.findByText("Từ khó 1");

    expect(screen.getByText("Từ khó 6")).toBeInTheDocument();
    expect(screen.queryByText("Từ khó 7")).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: /Xem tất cả/ }),
    ).not.toBeInTheDocument();

    const pagination = screen.getByRole("navigation", {
      name: "Từ cần luyện nổi bật",
    });
    expect(within(pagination).getByText("Trang 1 / 3")).toBeInTheDocument();

    await user.click(within(pagination).getByRole("button", { name: /Tiếp/ }));
    expect(screen.getByText("Từ khó 7")).toBeInTheDocument();
    expect(screen.getByText("Từ khó 12")).toBeInTheDocument();
    expect(screen.queryByText("Từ khó 1")).not.toBeInTheDocument();
    expect(screen.queryByText("Từ khó 13")).not.toBeInTheDocument();

    await user.click(within(pagination).getByRole("button", { name: /Tiếp/ }));
    expect(screen.getByText("Từ khó 13")).toBeInTheDocument();
    expect(screen.getByText("Từ khó 15")).toBeInTheDocument();
    expect(within(pagination).getByText("Trang 3 / 3")).toBeInTheDocument();
  });

  it("parallelizes child list, saved periods, and exact-window report when requestedChildId and period are provided", async () => {
    let resolveChildren!: (res: Response) => void;
    let resolvePeriods!: (res: Response) => void;
    let resolveReport!: (res: Response) => void;

    fetchMock.mockImplementation((url: string) => {
      if (url.endsWith("/profiles/children")) {
        return new Promise<Response>((resolve) => {
          resolveChildren = resolve;
        });
      }
      if (url.includes("/periods")) {
        return new Promise<Response>((resolve) => {
          resolvePeriods = resolve;
        });
      }
      if (url.includes(`/system/progress/${TEST_CHILD_ID}`)) {
        return new Promise<Response>((resolve) => {
          resolveReport = resolve;
        });
      }
      return Promise.resolve(respond(url));
    });

    renderReport({
      requestedChildId: TEST_CHILD_ID,
      requestedPeriodStart: report.period_start,
      requestedPeriodEnd: report.period_end,
    });

    await waitFor(() => {
      const urls = fetchMock.mock.calls.map(([url]) => String(url));
      expect(urls.some((u) => u.endsWith("/profiles/children"))).toBe(true);
      expect(
        urls.some((u) =>
          u.includes(`/system/progress/${TEST_CHILD_ID}/periods`),
        ),
      ).toBe(true);
      expect(
        urls.some((u) =>
          u.includes(
            `/system/progress/${TEST_CHILD_ID}?period_start=${report.period_start}`,
          ),
        ),
      ).toBe(true);
    });

    await act(async () => {
      resolveChildren(Response.json([child, second]));
      resolvePeriods(Response.json({ items: [option], next_cursor: null }));
      resolveReport(Response.json(report));
    });

    await screen.findByText("4 buổi");
  });
});
