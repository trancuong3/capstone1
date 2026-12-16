import { render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ReadingReport } from "@/components/reading/ReadingReport";
import { SessionReadingReports } from "@/components/reports/session-reading-reports";
import {
  getSessionReports,
  type SavedReadingReport,
} from "@/lib/api/comparison-service";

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

const sessionId = "10000000-0000-4000-8000-000000000001";
const pageId = "20000000-0000-4000-8000-000000000001";
const revisionId = "30000000-0000-4000-8000-000000000001";
const words = ["Bé", "nhìn", "mèo", "con"].map((text, index) => ({
  word_id: `50000000-0000-4000-8000-00000000000${index + 1}`,
  word_index: index,
  text,
  bbox: [0.1 + 0.18 * index, 0.12, 0.16, 0.05],
}));
const report: SavedReadingReport = {
  report_id: "40000000-0000-4000-8000-000000000001",
  page_id: pageId,
  page_revision_id: revisionId,
  transcript: "Bé nhìn méo",
  created_at: "2026-11-12T05:30:00Z",
  distance: 2,
  alignment: [],
  self_corrected_word_ids: [words[1].word_id],
  summary: {
    assessment_version: 1,
    initial_assessment: words.map(({ word_id, word_index, text }, i) => ({
      word_id,
      word_index,
      text,
      status: (
        ["CORRECT", "MISPRONUNCIATION", "MISPRONUNCIATION", "OMISSION"] as const
      )[i],
      repeated: i === 0,
      hesitated: i === 2,
    })),
    missing_words: ["con"],
    extra_words: [],
    substitutions: [],
    repeated_count: 0,
    repeated_words: [],
    hesitations: [],
    hesitation_seconds: null,
  },
};
const requests: string[] = [];
let historicalWords = words;
let savedReport = report;
const snapshotPath = `/reading/history/${sessionId}/pages/${pageId}?revision_id=${revisionId}`;

beforeEach(() => {
  requests.length = 0;
  historicalWords = words;
  savedReport = report;
  vi.stubGlobal("fetch", async (input: string | URL) => {
    const url = new URL(input);
    const path = url.pathname + url.search;
    requests.push(path);
    if (path === `/reading/sessions/${sessionId}/reports`) {
      return Response.json({
        session_id: sessionId,
        total: 1,
        reports: [savedReport],
      });
    }
    if (path === snapshotPath) {
      return Response.json({
        page_id: pageId,
        page_revision_id: revisionId,
        page_number: 7,
        words: historicalWords,
        width: 600,
        height: 800,
        confidence: null,
        image_url: null,
      });
    }
    return Response.json(
      { detail: "Book no longer available" },
      { status: 404 },
    );
  });
});

afterEach(() => vi.unstubAllGlobals());

describe("parent pronunciation notes", () => {
  it.each([
    "history",
    "standalone",
    "child",
    "uncertain",
    "no marker",
    "corrected",
    "changed word",
    "different word id",
    "different revision",
  ])("keeps the original result and checks the source for %s", async (view) => {
    historicalWords = [words[0], { ...words[1], text: "nghỉ." }];
    const id = historicalWords[1].word_id;
    savedReport = {
      ...report,
      session_id: sessionId,
      transcript: "Bé nghĩ.",
      distance: 1,
      self_corrected_word_ids: view === "corrected" ? [id] : [],
      alignment: [
        {
          book_index: 0,
          spoken_index: 0,
          book_word: "bé",
          spoken_word: "bé",
          status: "MATCH",
        },
        {
          book_index: 1,
          spoken_index: 1,
          book_word: "nghỉ".normalize("NFD"),
          spoken_word: "nghĩ".normalize("NFD"),
          status: "SUBSTITUTE",
          regional_variant_word_id:
            view === "no marker"
              ? undefined
              : view === "different word id"
                ? words[0].word_id
                : id,
        },
      ],
      summary: {
        ...report.summary,
        missing_words: [],
        initial_assessment: historicalWords.map(
          ({ word_id, word_index, text }, index) => ({
            word_id,
            word_index,
            text,
            status:
              index === 0
                ? "CORRECT"
                : view === "uncertain"
                  ? "UNCERTAIN"
                  : "MISPRONUNCIATION",
          }),
        ),
      },
    };
    if (view === "changed word")
      historicalWords = [words[0], { ...words[1], text: "ngủ." }];
    if (view === "different revision") savedReport.page_revision_id = pageId;
    if (view === "standalone") {
      const data = await getSessionReports(sessionId);
      render(<ReadingReport result={data.reports[0]} sessionId={sessionId} />);
    } else {
      render(
        <SessionReadingReports
          sessionId={sessionId}
          showRegionalNotes={view !== "child"}
        />,
      );
    }
    const original = await screen.findByText("nghỉ.", {
      selector: "[data-reading-state]",
    });
    if (view === "history" || view === "standalone") {
      expect(
        await screen.findByText("Sách viết “nghỉ”. Máy ghi lại “nghĩ”."),
      ).toBeVisible();
      expect(screen.getByText(/Máy cũng có thể nghe nhầm/)).toBeVisible();
      expect(original).toHaveAttribute("data-reading-state", "incorrect");
    } else {
      expect(
        screen.queryByText(/Máy cũng có thể nghe nhầm/),
      ).not.toBeInTheDocument();
    }
    expect(requests).toHaveLength(2);
    expect(requests.some((path) => path.includes("/dialect/"))).toBe(false);
  });
});

describe("reports for a retired or soft-deleted catalog book", () => {
  it("rejects an individual report belonging to a different session", async () => {
    vi.stubGlobal("fetch", async () =>
      Response.json({
        session_id: sessionId,
        total: 1,
        reports: [{ ...report, session_id: pageId }],
      }),
    );
    await expect(getSessionReports(sessionId)).rejects.toMatchObject({
      code: "NETWORK_ERROR",
    });
  });

  it("accepts saved word IDs without RFC version bits and explicit false corrections", async () => {
    const wordId = "50000000-0000-0000-0000-000000000001";
    const saved = {
      ...report,
      summary: {
        ...report.summary,
        initial_assessment: [
          {
            word_id: wordId,
            word_index: 0,
            text: "Bé",
            status: "CORRECT",
            self_corrected: false,
          },
        ],
      },
    };
    vi.stubGlobal("fetch", async () =>
      Response.json({
        session_id: sessionId,
        total: 1,
        reports: [saved],
      }),
    );
    const result = await getSessionReports(sessionId);
    const word = result.reports[0].summary.initial_assessment?.[0];
    expect(word?.word_id).toBe(wordId);
    expect(word?.self_corrected).toBeFalsy();
  });

  it("clears the old words immediately when opening a different revision", async () => {
    const view = render(
      <ReadingReport result={report} sessionId={sessionId} />,
    );
    const token = { selector: "[data-reading-state]", exact: true };
    expect(await screen.findByText("Bé", token)).toBeVisible();
    vi.stubGlobal("fetch", () => new Promise<Response>(() => {}));
    view.rerender(
      <ReadingReport
        result={{
          ...report,
          page_revision_id: "30000000-0000-4000-8000-000000000002",
        }}
        sessionId={sessionId}
      />,
    );
    expect(screen.queryByText("Bé", token)).not.toBeInTheDocument();
  });

  it("keeps the original marks when the layout is missing entirely", async () => {
    vi.stubGlobal("fetch", async () => Response.json({}, { status: 404 }));
    const saved = {
      ...report,
      summary: {
        ...report.summary,
        repeated_book_indices: [0],
        initial_assessment: report.summary.initial_assessment?.map((word) => ({
          ...word,
          repeated: false,
        })),
      },
    };
    render(<ReadingReport result={saved} sessionId={sessionId} />);
    const token = { selector: "[data-reading-state]", exact: true };
    expect(await screen.findByText("Bé", token)).toHaveAttribute(
      "data-report-fluency",
      "repeated",
    );
    expect(screen.getByText("mèo", token)).toHaveAttribute(
      "data-report-fluency",
      "hesitation",
    );
    expect(screen.getByText("nhìn", token)).toHaveAttribute(
      "data-reading-state",
      "self-corrected",
    );
  });

  it.each(["history", "full report"])(
    "uses the saved text and marks in the %s if the original word layout is incomplete",
    async (view) => {
      historicalWords = [
        { ...words[0], text: "Đã thay đổi" },
        ...words.slice(1, 3),
      ];
      render(
        view === "history" ? (
          <SessionReadingReports sessionId={sessionId} />
        ) : (
          <ReadingReport result={report} sessionId={sessionId} />
        ),
      );
      const tokens = { selector: "[data-reading-state]", exact: true };
      const first = await screen.findByText("Bé", tokens);
      expect(first).toHaveAttribute("data-report-fluency", "repeated");
      expect(first).toHaveAttribute("data-page-revision-id", revisionId);
      expect(screen.getByText("nhìn", tokens)).toHaveAttribute(
        "data-reading-state",
        "self-corrected",
      );
      expect(screen.getByText("mèo", tokens)).toHaveAttribute(
        "data-reading-state",
        "incorrect",
      );
      expect(screen.getByText("con", tokens)).toHaveAttribute(
        "data-reading-state",
        "omission",
      );
      expect(screen.queryByText("Đã thay đổi", tokens)).not.toBeInTheDocument();
    },
  );
  it.each(["history", "full report"])(
    "shows the original word colors in the %s without opening the book",
    async (view) => {
      render(
        view === "history" ? (
          <SessionReadingReports sessionId={sessionId} />
        ) : (
          <ReadingReport result={report} sessionId={sessionId} />
        ),
      );
      const wordSelector = { selector: "[data-reading-state]", exact: true };
      const first = await screen.findByText("Bé", wordSelector);
      expect(first).toHaveAttribute("data-reading-state", "correct");
      expect(first).toHaveAttribute("data-report-fluency", "repeated");
      expect(screen.getByText("nhìn", wordSelector)).toHaveAttribute(
        "data-reading-state",
        "self-corrected",
      );
      expect(screen.getByText("mèo", wordSelector)).toHaveAttribute(
        "data-reading-state",
        "incorrect",
      );
      expect(screen.getByText("mèo", wordSelector)).toHaveAttribute(
        "data-report-fluency",
        "hesitation",
      );
      expect(screen.getByText("con", wordSelector)).toHaveAttribute(
        "data-reading-state",
        "omission",
      );
      expect(first).toHaveAttribute("data-page-revision-id", revisionId);
      expect(screen.getAllByText(/Trang 7/).length).toBeGreaterThan(0);
      expect(requests).toContain(snapshotPath);
      expect(requests.some((path) => path.startsWith("/reading/pages/"))).toBe(
        false,
      );
    },
  );
});
