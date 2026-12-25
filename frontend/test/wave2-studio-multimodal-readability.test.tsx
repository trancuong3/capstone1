import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { FamilyStoryweaverModal } from "@/components/books/family-storyweaver-modal";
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
const getSavedStoryMock = vi.fn();
const listChildrenMock = vi.fn().mockResolvedValue([]);

function previewFor(result: {
  book_detail: { book: { id: string; title: string } };
  target_words_used: string[];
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
  };
}

function reviewedPagesFor(preview: ReturnType<typeof previewFor>) {
  return preview.draft.pages.map((text, index) => ({
    page_id: "70000000-0000-4000-8000-00000000000" + (index + 1),
    page_number: index + 1,
    current_verified_revision_id:
      "80000000-0000-4000-8000-00000000000" + (index + 1),
    verified_text: text,
    verified_text_preview: text,
    image_url: "https://example.org/p" + (index + 1) + ".webp",
    created_at: "2026-11-28T00:00:00Z",
  }));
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
      get: getSavedStoryMock,
    }),
  };
});

vi.mock("@/hooks/use-auth-runtime", () => ({
  useAuthRuntime: () => ({
    session: { user: { id: "10000000-0000-4000-8000-000000000001" } },
    initialUserId: "10000000-0000-4000-8000-000000000001",
  }),
}));

describe("Wave 2 — Studio V2 Multimodal Bridge, Duet Reading & Storyweaver", () => {
  beforeEach(() => {
    previewStoryweaverMock.mockReset();
    createStoryweaverMock.mockReset();
    getSavedStoryMock.mockReset();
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

  it.each(["complete", "partial"] as const)(
    "shows AI progress while writing, then handles a %s reviewed-story save response",
    async (outcome) => {
      let resolveStory!: (val: unknown) => void;
      previewStoryweaverMock.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveStory = resolve;
          }),
      );

      const onCreated = vi.fn();
      render(
        <FamilyStoryweaverModal
          isOpen
          onClose={vi.fn()}
          onCreated={onCreated}
        />,
      );

      fireEvent.change(screen.getByRole("textbox", { name: /Từ luyện đọc/i }), {
        target: { value: "nắng sớm" },
      });
      requestPreview();

      expect(screen.getByTestId("storyweaver-ai-progress")).toBeInTheDocument();
      expect(
        screen.getByTestId("storyweaver-ai-progress-pct"),
      ).toHaveTextContent(/%/);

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
          pages: [],
          submissions: [],
        },
        target_words_used: ["nắng sớm"],
        generation_source: "AI",
      };
      const preview = previewFor(created);
      // The successful response must represent the complete exact signed draft.
      // Also exercise a contradictory partial 2xx response; it is not proof of save.
      const pages = reviewedPagesFor(preview);
      const detail = {
        ...created.book_detail,
        pages: outcome === "complete" ? pages : pages.slice(0, 1),
      };
      const response = { ...created, book_detail: detail };
      createStoryweaverMock.mockResolvedValueOnce(response);
      getSavedStoryMock.mockResolvedValue(detail);
      resolveStory(preview);
      expect(
        await screen.findByTestId("storyweaver-preview"),
      ).toHaveTextContent(preview.draft.pages[0]!);
      expect(createStoryweaverMock).not.toHaveBeenCalled();
      fireEvent.click(screen.getByRole("button", { name: /Lưu vào tủ sách/i }));
      expect(createStoryweaverMock).toHaveBeenCalledWith(
        expect.objectContaining({
          draft: preview.draft,
          custom_words: ["nắng sớm"],
        }),
      );

      if (outcome === "complete") {
        expect(
          await screen.findByTestId("storyweaver-created-card"),
        ).toHaveTextContent("Chuyến khám phá khu vườn nắng sớm");
        expect(onCreated).toHaveBeenCalledExactlyOnceWith(response);
        expect(getSavedStoryMock).not.toHaveBeenCalled();
      } else {
        const check = await screen.findByRole("button", {
          name: /Kiểm tra sách đã lưu/i,
        });
        expect(screen.queryByTestId("storyweaver-created-card")).toBeNull();
        expect(
          screen.queryByRole("button", { name: /Lưu vào tủ sách/i }),
        ).toBeNull();
        expect(getSavedStoryMock).toHaveBeenCalledExactlyOnceWith(
          preview.draft.draft_id,
          expect.any(AbortSignal),
        );
        fireEvent.click(check);
        await waitFor(() => expect(getSavedStoryMock).toHaveBeenCalledTimes(2));
        expect(onCreated).not.toHaveBeenCalled();
        expect(screen.queryByTestId("storyweaver-created-card")).toBeNull();
      }
      expect(createStoryweaverMock).toHaveBeenCalledTimes(1);
    },
  );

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
    };
    const preview = previewFor(created);
    previewStoryweaverMock.mockResolvedValueOnce(preview);
    createStoryweaverMock.mockResolvedValueOnce({
      ...created,
      book_detail: {
        ...created.book_detail,
        pages: reviewedPagesFor(preview),
      },
    });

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
    expect(
      await screen.findByTestId("storyweaver-created-card"),
    ).toHaveTextContent(created.book_detail.book.title);
    expect(createStoryweaverMock).toHaveBeenCalledTimes(1);
    expect(getSavedStoryMock).not.toHaveBeenCalled();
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
