import { afterEach, describe, expect, it, vi } from "vitest";

import type { SavedReadingReport } from "@/lib/api/comparison-service";
import { downloadMilestoneCertificatePng } from "@/lib/reports/milestone-certificate-canvas";
import {
  loadSessionCertificateReader,
  sessionCertificateStats,
} from "@/lib/reports/session-certificate";
import { groupSessionReportsByPageRevision } from "@/lib/utils/session-report-grouping";
import {
  childFixture,
  sessionDetailFixture,
  TEST_SESSION_ID,
} from "@/test/fixtures/report-data-fixture";

afterEach(() => vi.restoreAllMocks());

describe("session certificate", () => {
  it.each([
    ["FINISHED", 1, "printCertificate.sessionAchievement"],
    ["FINISHED", 0, "sessions.detail.partialCompleteBadge"],
    ["IN_PROGRESS", 1, "sessions.detail.savedSessionTitle"],
    ["ABORTED", 0, "sessions.detail.savedSessionTitle"],
  ] as const)(
    "uses the historical reader and correct wording for %s with %i completed pages",
    async (state, pages, achievementKey) => {
      const signal = new AbortController().signal;
      const get = vi.fn().mockResolvedValue(childFixture);
      const result = await loadSessionCertificateReader(
        TEST_SESSION_ID,
        childFixture.parent_id,
        {
          get: async () => ({
            ...sessionDetailFixture,
            state,
            selected_range_pages: 1,
            pages_completed: pages,
          }),
        },
        { get },
        signal,
      );
      expect(get).toHaveBeenCalledWith(sessionDetailFixture.child_id, signal);
      expect(result).toEqual({
        alias: childFixture.alias,
        grade: childFixture.grade,
        achievementKey,
      });
    },
  );

  it("never attributes a report to a different child or household", async () => {
    for (const child of [
      { ...childFixture, id: "other" },
      { ...childFixture, parent_id: "other" },
    ]) {
      expect(
        await loadSessionCertificateReader(
          TEST_SESSION_ID,
          childFixture.parent_id,
          { get: async () => sessionDetailFixture },
          { get: async () => child },
          new AbortController().signal,
        ),
      ).toBeNull();
    }
  });

  it("stops a pending request if the account or page changes", async () => {
    const get = vi.fn();
    const controller = new AbortController();
    const pending = loadSessionCertificateReader(
      TEST_SESSION_ID,
      childFixture.parent_id,
      { get: async () => sessionDetailFixture },
      { get },
      controller.signal,
    );
    controller.abort();
    expect(await pending).toBeNull();
    expect(get).not.toHaveBeenCalled();
  });

  it("counts the same page once while retaining the best retry", () => {
    const first: SavedReadingReport = {
      report_id: "first",
      created_at: "2026-12-01T10:00:00Z",
      page_id: "page",
      page_revision_id: "rev",
      transcript: "bé",
      distance: 1,
      alignment: [
        {
          book_index: 0,
          book_word: "bé",
          spoken_word: "bé",
          spoken_index: 0,
          status: "MATCH",
        },
        {
          book_index: 1,
          book_word: "Na",
          spoken_word: null,
          spoken_index: null,
          status: "DELETE",
        },
      ],
      summary: {
        missing_words: ["Na"],
        extra_words: [],
        substitutions: [],
        repeated_count: 0,
        repeated_words: [],
        hesitations: [],
        hesitation_seconds: null,
      },
    };
    const second: SavedReadingReport = {
      ...first,
      report_id: "second",
      created_at: "2026-12-01T10:01:00Z",
      alignment: first.alignment.map((row) => ({
        ...row,
        status: "MATCH",
        spoken_word: row.book_word,
        spoken_index: row.book_index,
      })),
    };
    expect(
      sessionCertificateStats(
        groupSessionReportsByPageRevision([first, second]),
      ),
    ).toEqual({ pages: 1, words: 2, accuracy: "100%" });
    const uncertain: SavedReadingReport = {
      ...first,
      summary: {
        ...first.summary,
        assessment_version: 1,
        initial_assessment: [
          { word_id: "one", word_index: 0, text: "bé", status: "CORRECT" },
          { word_id: "two", word_index: 1, text: "Na", status: "UNCERTAIN" },
        ],
      },
    };
    expect(
      sessionCertificateStats(groupSessionReportsByPageRevision([uncertain])),
    ).toEqual({ pages: 1, words: 1, accuracy: "100%" });
    expect(
      sessionCertificateStats(
        groupSessionReportsByPageRevision([{ ...first, alignment: [] }]),
      ).accuracy,
    ).toBe("—");
  });

  it("normalizes Vietnamese text and fits the brand inside its measured frame", async () => {
    const ctx = {
      fillRect: vi.fn(),
      strokeRect: vi.fn(),
      fillText: vi.fn(),
      beginPath: vi.fn(),
      moveTo: vi.fn(),
      lineTo: vi.fn(),
      stroke: vi.fn(),
      measureText: (s: string) => ({ width: s.length * 18 }),
    };
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(
      ctx as unknown as CanvasRenderingContext2D,
    );
    vi.spyOn(HTMLCanvasElement.prototype, "toBlob").mockImplementation((cb) =>
      cb(null),
    );
    vi.spyOn(HTMLCanvasElement.prototype, "toDataURL").mockReturnValue(
      "data:image/png;base64,AA==",
    );
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
    const brandLabel = "VIREAD · CHỨNG NHẬN PHIÊN ĐỌC";
    const heading = "CHỨNG NHẬN CỘT MỐC ĐỌC SÁCH";
    expect(
      await downloadMilestoneCertificatePng({
        brandLabel,
        heading: heading.normalize("NFD"),
        subtitle: "Đọc sách",
        awardedToLabel: "Trao tặng",
        childName: "Bé Mây",
        gradeLabel: "Lớp 2",
        achievementLine: "Hoàn thành",
        statsLine: "98%",
        issuedDateLabel: "14/12/2026",
        encouragementFooter: "Mỗi trang sách là một hạt mầm.",
      }),
    ).toBe(true);
    const seal = ctx.strokeRect.mock.calls.find(([, y]) => y === 108)!;
    expect(seal[2]).toBeGreaterThan(ctx.measureText(brandLabel).width);
    expect(ctx.fillText).toHaveBeenCalledWith(
      brandLabel,
      800,
      144,
      seal[2] - 56,
    );
    expect(ctx.fillText).toHaveBeenCalledWith(
      heading,
      800,
      250,
      expect.any(Number),
    );
  });
});
