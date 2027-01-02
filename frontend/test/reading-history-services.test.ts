import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createSessionService } from "@/lib/api/session-service";
import { createReadingService } from "@/lib/api/reading-service";
import {
  compareTranscript,
  getSessionReports,
} from "@/lib/api/comparison-service";
import {
  formatDuration,
  formatHistoryDuration,
  historyPageFromCursor,
  mapSessionHistoryItem,
} from "@/lib/utils/report-mappers";
import {
  bookFixture,
  childFixture,
  sessionDetailFixture,
  sessionSummaryFixture,
  TEST_SESSION_ID,
  TEST_CHILD_ID,
} from "@/test/fixtures/report-data-fixture";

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

const fetchMock = vi.fn();
beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => vi.unstubAllGlobals());

describe("History-only read contract", () => {
  it("keeps the child's session when the embedded book is incomplete", async () => {
    const oldBook = { id: sessionSummaryFixture.book_id, title: null };
    fetchMock.mockResolvedValueOnce(
      Response.json({
        sessions: [{ ...sessionSummaryFixture, book: oldBook }],
        next_cursor: null,
      }),
    );
    fetchMock.mockResolvedValueOnce(
      Response.json({ ...sessionDetailFixture, book: oldBook }),
    );
    const service = createSessionService();
    expect((await service.list(TEST_CHILD_ID)).sessions[0]).toMatchObject({
      id: TEST_SESSION_ID,
      book: null,
    });
    expect((await service.get(TEST_SESSION_ID)).book).toBeNull();
  });

  it("accepts canonical database IDs from older books across history and detail", async () => {
    const bookId = "13000000-0000-0000-0000-000000000001";
    const revisionId = "14000000-0000-0000-0000-000000000001";
    const summary = {
      ...sessionSummaryFixture,
      book_id: bookId,
      book: { ...bookFixture, id: bookId, lifecycle_status: "RETIRED" },
    };
    fetchMock.mockResolvedValueOnce(
      Response.json({ sessions: [summary], next_cursor: null }),
    );
    fetchMock.mockResolvedValueOnce(
      Response.json({
        ...sessionDetailFixture,
        ...summary,
        selected_page_revision_ids: [revisionId],
        reference_page_revision_ids: [revisionId],
      }),
    );
    const sessions = createSessionService();
    expect((await sessions.list(TEST_CHILD_ID)).sessions).toEqual([summary]);
    expect(
      (await sessions.get(TEST_SESSION_ID)).selected_page_revision_ids,
    ).toEqual([revisionId]);
  });

  it("reads back a saved first pass using legacy word IDs and explicit false flags", async () => {
    const wordId = "16000000-0000-0000-0000-000000000001";
    const report = {
      report_id: TEST_SESSION_ID,
      session_id: TEST_SESSION_ID,
      page_id: sessionDetailFixture.events[0].page_id,
      page_revision_id: sessionDetailFixture.events[0].page_revision_id,
      created_at: "2026-10-01T00:08:00Z",
      transcript: "Bé",
      alignment: [
        {
          book_word: "Bé",
          spoken_word: "Bé",
          book_index: 0,
          spoken_index: 0,
          status: "MATCH",
        },
      ],
      distance: 0,
      summary: {
        assessment_version: 1,
        initial_assessment: [
          {
            word_id: wordId,
            word_index: 0,
            text: "Bé",
            status: "CORRECT",
            self_corrected: false,
          },
        ],
        missing_words: [],
        extra_words: [],
        substitutions: [],
        repeated_count: 0,
        repeated_words: [],
        hesitations: [],
        hesitation_seconds: null,
      },
    };
    fetchMock.mockResolvedValueOnce(Response.json(report));
    fetchMock.mockResolvedValueOnce(
      Response.json({
        session_id: TEST_SESSION_ID,
        total: 1,
        reports: [report],
      }),
    );
    const saved = await compareTranscript(TEST_SESSION_ID, "Bé", [], {
      page_id: report.page_id,
      page_revision_id: report.page_revision_id,
      initial_assessment: [{ word_id: wordId, status: "CORRECT" }],
    });
    expect(saved.summary.initial_assessment?.[0].word_id).toBe(wordId);
    const reopened = await getSessionReports(TEST_SESSION_ID);
    expect(reopened.reports[0].summary.initial_assessment).toEqual(
      saved.summary.initial_assessment,
    );
    expect(
      reopened.reports[0].summary.initial_assessment?.[0].self_corrected,
    ).toBeFalsy();
  });

  it("reopens assisted outcomes without promoting them to independent retries", async () => {
    const first = "16000000-0000-4000-8000-000000000001";
    const other = "16000000-0000-4000-8000-000000000002";
    const page = {
      page_id: sessionDetailFixture.events[0].page_id,
      page_revision_id: sessionDetailFixture.events[0].page_revision_id,
    };
    const snapshot = [
      {
        word_id: first,
        word_index: 0,
        text: "Bé",
        status: "UNCERTAIN",
        assisted: true,
      },
      { word_id: other, word_index: 1, text: "đọc", status: "OMISSION" },
    ];
    const state = {
      session_id: TEST_SESSION_ID,
      legacy_evidence_present: false,
      pages: [
        {
          ...page,
          page_number: 1,
          transcript: "Bé",
          initial_assessment: snapshot,
        },
      ],
      words: [
        {
          ...page,
          word_id: other,
          retry_attempt_count: 1,
          incorrect_retry_count: 0,
          resolution_status: "ASSISTED",
        },
      ],
    };
    const service = createReadingService();
    fetchMock.mockResolvedValueOnce(Response.json(state));
    await expect(
      service.getPracticeState!(TEST_SESSION_ID),
    ).resolves.toMatchObject(state);
    fetchMock.mockResolvedValueOnce(
      Response.json({
        ...state,
        words: [{ ...state.words[0], retry_attempt_count: 0 }],
      }),
    );
    await expect(
      service.getPracticeState!(TEST_SESSION_ID),
    ).rejects.toBeDefined();
    fetchMock.mockResolvedValueOnce(
      Response.json({
        ...state,
        pages: [
          {
            ...state.pages[0],
            initial_assessment: [
              { ...snapshot[0], status: "CORRECT" },
              snapshot[1],
            ],
          },
        ],
      }),
    );
    await expect(
      service.getPracticeState!(TEST_SESSION_ID),
    ).rejects.toBeDefined();
  });

  it("does not accept a successful comparison for another page revision", async () => {
    const page = sessionDetailFixture.events[0];
    fetchMock.mockResolvedValueOnce(
      Response.json({
        session_id: TEST_SESSION_ID,
        page_id: page.page_id,
        page_revision_id: TEST_CHILD_ID,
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
      }),
    );
    await expect(
      compareTranscript(TEST_SESSION_ID, "Bé", [], {
        page_id: page.page_id,
        page_revision_id: page.page_revision_id,
      }),
    ).rejects.toMatchObject({ code: "NETWORK_ERROR" });
  });

  it("requires the correct finished session before confirming the save", async () => {
    for (const invalid of [
      { ...sessionSummaryFixture, id: TEST_CHILD_ID, state: "FINISHED" },
      { ...sessionSummaryFixture, state: "PAUSED" },
    ]) {
      fetchMock.mockResolvedValueOnce(Response.json(invalid));
      await expect(
        createReadingService().finish(TEST_SESSION_ID),
      ).rejects.toMatchObject({ code: "NETWORK_ERROR" });
    }
  });

  it("rejects a report response for a different session", async () => {
    fetchMock.mockResolvedValueOnce(
      Response.json({ session_id: TEST_CHILD_ID, total: 0, reports: [] }),
    );
    await expect(getSessionReports(TEST_SESSION_ID)).rejects.toMatchObject({
      code: "NETWORK_ERROR",
    });
  });

  it.each([
    "IN_PROGRESS",
    "PAUSED",
    "ABORTED",
    "FINISHED",
    "PAGE_READY",
    "LISTENING",
  ])("accepts %s without changing live reading types", async (state) => {
    fetchMock.mockResolvedValue(
      Response.json({
        sessions: [{ ...sessionSummaryFixture, state }],
        next_cursor: null,
      }),
    );
    expect(
      (await createSessionService().list(TEST_CHILD_ID)).sessions[0].state,
    ).toBe(state);
  });
  it.each(["UNKNOWN", "COMPLETED"])(
    "rejects unmapped public state %s",
    async (state) => {
      fetchMock.mockResolvedValue(
        Response.json({
          sessions: [{ ...sessionSummaryFixture, state }],
          next_cursor: null,
        }),
      );
      await expect(
        createSessionService().list(TEST_CHILD_ID),
      ).rejects.toMatchObject({ code: "NETWORK_ERROR" });
    },
  );
  it.each([
    "page-0",
    "page-100001",
    "page-2x",
    "https://external.test",
    "page-01",
  ])("rejects an invalid next cursor %s", async (next_cursor) => {
    fetchMock.mockResolvedValue(Response.json({ sessions: [], next_cursor }));
    await expect(
      createSessionService().list(TEST_CHILD_ID),
    ).rejects.toMatchObject({ code: "NETWORK_ERROR" });
  });
  it.each(["DETECTED", "FEEDBACK_GIVEN", "IGNORED_BY_GATE"])(
    "preserves event status %s without treating it as confirmed",
    async (status) => {
      fetchMock.mockResolvedValue(
        Response.json({
          ...sessionDetailFixture,
          events: [
            {
              ...sessionDetailFixture.events[0],
              type: "MISPRONUNCIATION",
              status,
            },
          ],
        }),
      );
      const detail = await createSessionService().get(TEST_SESSION_ID);
      expect(detail.events[0]).toMatchObject({
        type: "MISPRONUNCIATION",
        status,
      });
    },
  );
  it("preserves text difficulty, null source and partial availability", async () => {
    const payload = {
      ...sessionDetailFixture,
      comprehension: [
        {
          question: {
            id: TEST_SESSION_ID,
            type: "FACTUAL",
            prompt: "Câu hỏi đã lưu",
            page_revision_id: bookFixture.id,
            source_span: null,
            difficulty: "EASY",
            answered: false,
          },
          answer: null,
        },
      ],
      availability: {
        events: "available",
        fluency: "unsupported",
        comprehension: "partial",
      },
    };
    fetchMock.mockResolvedValue(Response.json(payload));
    expect(await createSessionService().get(TEST_SESSION_ID)).toEqual(payload);
  });
  it("rejects mismatched event ownership or inverted event times", async () => {
    for (const event of [
      { ...sessionDetailFixture.events[0], session_id: TEST_CHILD_ID },
      { ...sessionDetailFixture.events[0], end_ms: 0 },
    ]) {
      fetchMock.mockResolvedValue(
        Response.json({ ...sessionDetailFixture, events: [event] }),
      );
      await expect(
        createSessionService().get(TEST_SESSION_ID),
      ).rejects.toMatchObject({ code: "NETWORK_ERROR" });
    }
  });
  it("does not hide malformed availability behind an empty section", async () => {
    fetchMock.mockResolvedValue(
      Response.json({
        ...sessionDetailFixture,
        availability: { events: "unknown" },
      }),
    );
    await expect(
      createSessionService().get(TEST_SESSION_ID),
    ).rejects.toMatchObject({ code: "NETWORK_ERROR" });
  });
  it("labels completed-without-end honestly and leaves Progress formatting unchanged", () => {
    const item = mapSessionHistoryItem(
      { ...sessionSummaryFixture, ended_at: null, duration_ms: null },
      childFixture,
      bookFixture,
    );
    expect(item.state_label).toBe("Đã hoàn thành");
    expect(item.duration_label).toBe("Chưa có dữ liệu thời lượng");
    expect(formatDuration(null)).toBe("Chưa hoàn tất");
    expect(formatHistoryDuration(0)).toBe("0 giây");
    expect(formatHistoryDuration(90500)).toBe("1 phút 30 giây");
    expect(
      mapSessionHistoryItem(
        { ...sessionSummaryFixture, state: "IN_PROGRESS" },
        childFixture,
        bookFixture,
      ).state_label,
    ).toBe("Đang thực hiện");
  });
  it("uses Vietnam time even across a UTC date boundary", () => {
    const item = mapSessionHistoryItem(
      { ...sessionSummaryFixture, started_at: "2026-10-07T18:30:00Z" },
      childFixture,
      bookFixture,
    );
    expect(item.started_label).toContain("8/10/26");
    expect(item.started_label).toContain("01:30");
  });
  it("accepts only bounded ASCII cursors", () => {
    expect(historyPageFromCursor("page-100000")).toBe(100000);
    expect(historyPageFromCursor("page-1")).toBe(1);
    expect(historyPageFromCursor("page-²")).toBeNull();
  });
});
