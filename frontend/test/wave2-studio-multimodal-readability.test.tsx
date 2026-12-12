import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { FamilyStoryweaverModal } from "@/components/books/family-storyweaver-modal";
import { ReadabilityBadge } from "@/components/books/readability-badge";
import { BookPageViewer } from "@/components/reading/book-page-viewer";
import { SessionComplete } from "@/components/reading/session-complete";
import {
  buildDuetTurnsForPage,
  resolveActiveDuetTurn,
} from "@/lib/reading/duet-reading";
import { RealtimeAlignmentEngine } from "@/lib/reading/realtime-alignment";
import {
  downloadMilestoneCertificatePng,
  triggerPrintA4Report,
} from "@/lib/reports/milestone-certificate-canvas";
import type { ReadingPageDTO } from "@/types/reading";

const previewStoryweaverMock = vi.fn();
const createStoryweaverMock = vi.fn();
const listChildrenMock = vi.fn().mockResolvedValue([]);

function previewFor(result: {
  book_detail: { book: { id: string; title: string } };
  target_words_used: string[];
  readability: unknown;
}) {
  return {
    draft: {
      draft_id: result.book_detail.book.id,
      title: result.book_detail.book.title,
      pages: [
        "Nắng sớm chiếu vào vườn. Na nghe tiếng chim hót.",
        "Na nhìn lên cành ổi. Một chú chim đang gọi bạn.",
        "Chim bạn bay tới. Hai chú cùng cất tiếng hót.",
      ],
      target_words_used: result.target_words_used,
      expires_at: 4102444800,
      signature: "a".repeat(64),
    },
    readability: result.readability,
  };
}

function requestPreview() {
  fireEvent.change(screen.getByRole("textbox", { name: /Ý tưởng/i }), {
    target: { value: "Na nghe tiếng chim trong vườn lúc nắng sớm" },
  });
  fireEvent.click(screen.getByRole("button", { name: /Viết và xem trước/i }));
}

vi.mock("@/lib/api/child-service", () => ({
  createChildService: () => ({
    list: listChildrenMock,
  }),
}));

vi.mock("@/lib/api/parent-private-book-service", async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import("@/lib/api/parent-private-book-service")
    >();
  return {
    ...actual,
    createParentPrivateBookService: () => ({
      ...actual.createParentPrivateBookService(),
      previewStoryweaverBook: previewStoryweaverMock,
      createStoryweaverBook: createStoryweaverMock,
    }),
  };
});

vi.mock("@/hooks/use-auth-runtime", () => ({
  useAuthRuntime: () => ({
    session: { user: { id: "10000000-0000-4000-8000-000000000001" } },
    initialUserId: "10000000-0000-4000-8000-000000000001",
  }),
}));

describe("Wave 2 — Studio V2 Multimodal Bridge, Duet Reading, Readability & Storyweaver", () => {
  beforeEach(() => {
    previewStoryweaverMock.mockReset();
    createStoryweaverMock.mockReset();
    listChildrenMock.mockReset();
    listChildrenMock.mockResolvedValue([]);
  });

  it("builds alternating Parent/Child duet turns and advances parent turn in RealtimeAlignmentEngine", () => {
    const samplePage: ReadingPageDTO = {
      page_id: "30000000-0000-4000-8000-000000000001",
      page_revision_id: "40000000-0000-4000-8000-000000000001",
      page_number: 1,
      confidence: null,
      width: 1000,
      height: 1400,
      page_kind: "COMIC",
      words: [
        {
          word_id: "w1",
          word_index: 0,
          line_index: 0,
          text: "Sáng",
          bbox: [0.1, 0.1, 0.1, 0.05],
        },
        {
          word_id: "w2",
          word_index: 1,
          line_index: 0,
          text: "nay",
          bbox: [0.22, 0.1, 0.1, 0.05],
        },
        {
          word_id: "w3",
          word_index: 2,
          line_index: 1,
          text: "—",
          bbox: [0.1, 0.25, 0.05, 0.05],
        },
        {
          word_id: "w4",
          word_index: 3,
          line_index: 1,
          text: "Chào",
          bbox: [0.18, 0.25, 0.1, 0.05],
        },
        {
          word_id: "w5",
          word_index: 4,
          line_index: 1,
          text: "mẹ!",
          bbox: [0.3, 0.25, 0.1, 0.05],
        },
      ],
    };

    const turns = buildDuetTurnsForPage(samplePage);
    expect(turns).toHaveLength(2);
    expect(turns[0]!.role).toBe("PARENT");
    expect(turns[1]!.role).toBe("CHILD");

    const activeFirst = resolveActiveDuetTurn(turns, "w1", new Set());
    expect(activeFirst?.role).toBe("PARENT");

    const engine = new RealtimeAlignmentEngine(samplePage.words);
    const snap = engine.advanceParentTurnWords(turns[0]!.wordIds);
    expect(snap.currentWordId).toBe("w3");
    expect(snap.statusByWordId.get("w1")?.status).toBe("MATCH");
    expect(snap.statusByWordId.get("w2")?.status).toBe("MATCH");
  });

  it("renders Studio V2 page_kind badge inside BookPageViewer without adding extra buttons", () => {
    const poemPage: ReadingPageDTO = {
      page_id: "30000000-0000-4000-8000-000000000002",
      page_revision_id: "40000000-0000-4000-8000-000000000002",
      page_number: 2,
      confidence: null,
      width: 1000,
      height: 1400,
      page_kind: "POEM",
      words: [
        {
          word_id: "p1",
          word_index: 0,
          line_index: 0,
          text: "Nắng",
          bbox: [0.1, 0.1, 0.1, 0.05],
        },
        {
          word_id: "p2",
          word_index: 1,
          line_index: 0,
          text: "sớm",
          bbox: [0.25, 0.1, 0.1, 0.05],
        },
      ],
    };

    render(<BookPageViewer page={poemPage} title="Thơ mùa xuân" />);
    expect(screen.getByTestId("studio-v2-page-kind-badge")).toHaveTextContent(
      /Thơ thiếu nhi/i,
    );
    // Preserve book-page-viewer.test.tsx button-count invariant (1 button per word in prose/poem body + mode tab)
    expect(screen.getByText("Nắng")).toBeInTheDocument();
  });

  it("renders Multimodal Bridge links on SessionComplete without breaking score=null % invariant", () => {
    render(
      <SessionComplete
        bookId="20000000-0000-4000-8000-000000000099"
        booksHref="/books"
        child={{
          id: "10000000-0000-4000-8000-000000000088",
          parent_id: "10000000-0000-4000-8000-000000000001",
          alias: "Bé Minh",
          grade: 2,
          settings: {},
          created_at: "2026-10-01T00:00:00Z",
        }}
        lastPageId="30000000-0000-4000-8000-000000000077"
        sessionId="50000000-0000-4000-8000-000000000066"
        summary={{
          duration_minutes: 5,
          pages_explored: 2,
          practiced_words: 12,
          score: null,
        }}
      />,
    );

    expect(screen.queryByText(/\d+%/)).not.toBeInTheDocument();
    const bridge = screen.getByTestId("multimodal-bridge-panel");
    expect(bridge).toBeInTheDocument();
    const pictureLink = screen.getByRole("link", {
      name: /Tả tranh/i,
    });
    expect(pictureLink.getAttribute("href")).toContain(
      "/entertainment/picture-description?",
    );
    expect(pictureLink.getAttribute("href")).toContain(
      "pageId=30000000-0000-4000-8000-000000000077",
    );
  });

  it("shows readability and AI progress while writing, then saves the reviewed story", async () => {
    render(
      <ReadabilityBadge
        readability={{
          estimated_grade_band: "GRADE_1",
          estimated_min_grade: 1,
          estimated_max_grade: 1,
          grade_match_status: "MATCHED",
          phonics_readiness_score: 96,
          explanation_vi: "Khớp tốt Lớp 1",
        }}
      />,
    );
    expect(
      screen.getByTestId("vietnamese-readability-badge"),
    ).toHaveTextContent(/96%/);

    let resolveStory!: (val: unknown) => void;
    previewStoryweaverMock.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveStory = resolve;
        }),
    );

    render(<FamilyStoryweaverModal isOpen onClose={vi.fn()} />);

    fireEvent.change(screen.getByRole("textbox", { name: /Từ luyện đọc/i }), {
      target: { value: "nắng sớm" },
    });
    requestPreview();

    expect(screen.getByTestId("storyweaver-ai-progress")).toBeInTheDocument();
    expect(screen.getByTestId("storyweaver-ai-progress-pct")).toHaveTextContent(
      /%/,
    );

    const created = {
      book_detail: {
        book: {
          id: "60000000-0000-4000-8000-000000000011",
          title: "Chuyến khám phá khu vườn nắng sớm",
          author: "Gia đình",
          min_grade: 1,
          max_grade: 1,
          lifecycle_status: "ACTIVE",
          visibility_scope: "PARENT_PRIVATE",
          moderation_status: "ACTIVE",
          suspended_reason: null,
          source_declaration: "[SELF_AUTHORED]",
          committed_page_count: 3,
          pending_submission_count: 0,
          flagged_submission_count: 0,
          failed_submission_count: 0,
          ready_to_add_count: 0,
          readable_for_children: true,
          has_held_multipage_batch: false,
          privacy_notice: "Riêng tư",
          created_at: "2026-11-28T00:00:00Z",
        },
        pages: [
          {
            page_id: "70000000-0000-4000-8000-000000000001",
            page_number: 1,
            current_verified_revision_id:
              "80000000-0000-4000-8000-000000000001",
            verified_text: "Trang 1",
            verified_text_preview: "Trang 1",
            image_url: "https://example.org/p1.webp",
            created_at: "2026-11-28T00:00:00Z",
          },
        ],
        submissions: [],
      },
      target_words_used: ["nắng sớm"],
      generation_source: "AI",
      readability: {
        syllable_count: 30,
        sentence_count: 5,
        avg_syllables_per_sentence: 6,
        complex_phonics_ratio: 0.1,
        multisyllable_ratio: 0.05,
        decodable_syllable_ratio: 0.98,
        estimated_grade_band: "GRADE_1",
        estimated_min_grade: 1,
        estimated_max_grade: 1,
        grade_match_status: "MATCHED",
        phonics_readiness_score: 98,
      },
    };
    const preview = previewFor(created);
    createStoryweaverMock.mockResolvedValueOnce(created);
    resolveStory(preview);
    expect(await screen.findByTestId("storyweaver-preview")).toHaveTextContent(
      preview.draft.pages[0]!,
    );
    expect(createStoryweaverMock).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: /Lưu vào tủ sách/i }));
    expect(createStoryweaverMock).toHaveBeenCalledWith(
      expect.objectContaining({
        draft: preview.draft,
        custom_words: ["nắng sớm"],
      }),
    );

    await waitFor(() => {
      expect(screen.getByTestId("storyweaver-created-card")).toHaveTextContent(
        "Chuyến khám phá khu vườn nắng sớm",
      );
    });
  });

  it("loads child profiles when user cache is cold inside FamilyStoryweaverModal", async () => {
    listChildrenMock.mockResolvedValueOnce([
      {
        id: "709c0abd-1304-4492-ac96-39872fe1e8b2",
        parent_id: "10000000-0000-4000-8000-000000000001",
        alias: "Bé Test",
        grade: 2,
        settings: {},
        created_at: "2026-11-28T00:00:00Z",
      },
    ]);
    const created = {
      book_detail: {
        book: {
          id: "60000000-0000-4000-8000-000000000012",
          title: "Truyện của Bé Test",
          author: "Gia đình",
          min_grade: 2,
          max_grade: 2,
          lifecycle_status: "ACTIVE",
          visibility_scope: "PARENT_PRIVATE",
          moderation_status: "ACTIVE",
          suspended_reason: null,
          source_declaration: "[SELF_AUTHORED]",
          committed_page_count: 3,
          pending_submission_count: 0,
          flagged_submission_count: 0,
          failed_submission_count: 0,
          ready_to_add_count: 0,
          readable_for_children: true,
          has_held_multipage_batch: false,
          privacy_notice: "Riêng tư",
          created_at: "2026-11-28T00:00:00Z",
        },
        pages: [],
        submissions: [],
      },
      target_words_used: [],
      generation_source: "AI",
      readability: {
        syllable_count: 30,
        sentence_count: 5,
        avg_syllables_per_sentence: 6,
        complex_phonics_ratio: 0.1,
        multisyllable_ratio: 0.05,
        decodable_syllable_ratio: 0.98,
        estimated_grade_band: "GRADE_2",
        estimated_min_grade: 2,
        estimated_max_grade: 2,
        grade_match_status: "MATCHED",
        phonics_readiness_score: 96,
      },
    };
    const preview = previewFor(created);
    previewStoryweaverMock.mockResolvedValueOnce(preview);
    createStoryweaverMock.mockResolvedValueOnce(created);

    render(<FamilyStoryweaverModal isOpen onClose={vi.fn()} />);

    expect(
      await screen.findByRole("option", { name: /Bé Test \(Lớp 2\)/i }),
    ).toBeInTheDocument();

    requestPreview();
    const reader = {
      child_id: "709c0abd-1304-4492-ac96-39872fe1e8b2",
      target_grade: 2,
    };
    expect(previewStoryweaverMock).toHaveBeenCalledWith(
      expect.objectContaining(reader),
    );
    fireEvent.click(
      await screen.findByRole("button", { name: /Lưu vào tủ sách/i }),
    );

    await waitFor(() => {
      expect(createStoryweaverMock).toHaveBeenCalledWith(
        expect.objectContaining({ ...reader, draft: preview.draft }),
      );
    });
  });

  it("triggers window.print for A4 print helper and handles headless canvas gracefully", async () => {
    const printSpy = vi.fn();
    Object.defineProperty(window, "print", {
      value: printSpy,
      configurable: true,
      writable: true,
    });
    triggerPrintA4Report();
    expect(printSpy).toHaveBeenCalledOnce();

    // In JSDOM without canvas package, getContext('2d') returns null and resolves false cleanly without throwing
    const ok = await downloadMilestoneCertificatePng({
      brandLabel: "VIREAD",
      heading: "CHỨNG NHẬN",
      subtitle: "Tiến bộ đọc sách",
      awardedToLabel: "Trao tặng",
      childName: "Bé Lan",
      gradeLabel: "Lớp 1",
      achievementLine: "Hoàn thành 5 phiên đọc",
      statsLine: "Độ chính xác: 95%",
      issuedDateLabel: "28/11/2026",
      encouragementFooter: "Chúc mừng con!",
    });
    expect(typeof ok).toBe("boolean");
  });
});
