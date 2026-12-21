import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BookPageViewer } from "@/components/reading/book-page-viewer";
import { BookPageThumbnail } from "@/components/books/book-page-thumbnail";
import { BookCover } from "@/components/books/book-cover";
import { AuthenticatedImage } from "@/components/common/authenticated-image";
import { bookFixture } from "@/test/fixtures/report-data-fixture";
import * as apiClient from "@/lib/api/api-client";
import { ServiceError } from "@/lib/api/service-error";
import { currentEdition } from "@/lib/offline/reviewed-edition";
import { RealtimeAlignmentEngine } from "@/lib/reading/realtime-alignment";
import type { ComparisonResult } from "@/lib/api/comparison-service";
import type { ReadingPageDTO } from "@/types/reading";

const page: ReadingPageDTO = {
  page_id: "33333333-3333-4333-8333-333333333333",
  page_revision_id: "44444444-4444-4444-8444-444444444444",
  page_number: 2,
  confidence: 0.99,
  width: 800,
  height: 1000,
  image_url: "https://example.test/scanned-page.png",
  text: "Mẹ đưa bé đến trường.",
  words: [],
};

describe("BookPageViewer", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  const bookId = "11111111-1111-4111-8111-111111111111";
  const ownerId = "22222222-2222-4222-8222-222222222222";
  const original = `/books/catalog/${bookId}/pages/${page.page_id}/image?revision_id=${page.page_revision_id}`;

  it("shows a real reader only artwork bound to its book, page and reviewed revision", async () => {
    const asset = "55555555-5555-4555-8555-555555555555";
    const fetchImage = vi
      .spyOn(apiClient, "fetchAuthenticatedBlobUrl")
      .mockResolvedValue("blob:art");
    const view = (url: string) => (
      <BookPageViewer
        bookId={bookId}
        ownerId={ownerId}
        currentWordId={null}
        readingMode="ILLUSTRATED"
        illustrationTextFree
        illustrationUrl={url}
        page={page}
      />
    );
    const { container, rerender } = render(
      view("https://storage.example.test/stale.webp"),
    );
    expect(screen.getByRole("article")).toHaveAttribute(
      "data-reading-mode",
      "TEXT",
    );
    expect(container.querySelector("img")).toBeNull();
    for (const other of [
      "blob:stale",
      `/studio/assets/${asset}/media?download=1`,
      `https://example.test/studio/assets/${asset}/media`,
    ]) {
      rerender(view(other));
      expect(container.querySelector("img")).toBeNull();
    }
    expect(fetchImage).not.toHaveBeenCalled();
    rerender(view(`/studio/assets/${asset}/media`));
    await waitFor(() =>
      expect(
        container.querySelector('img[src="blob:art"]'),
      ).toBeInTheDocument(),
    );
    expect(fetchImage).toHaveBeenCalledExactlyOnceWith(
      `/books/catalog/${bookId}/artwork/${asset}?page_id=${page.page_id}&revision_id=${page.page_revision_id}`,
      expect.any(AbortSignal),
    );
  });

  it("uses the checked page route instead of rendering a legacy Storage link in a family session", async () => {
    const load = vi
      .spyOn(apiClient, "fetchAuthenticatedBlobUrl")
      .mockResolvedValue("blob:approved-1");
    const oldLink = "https://storage.example.test/books/p1.png?token=old";
    const { container } = render(
      <BookPageViewer
        bookId={bookId}
        ownerId={ownerId}
        currentWordId={null}
        readingMode="ORIGINAL"
        page={{ ...page, image_url: oldLink }}
      />,
    );
    await waitFor(() =>
      expect(load).toHaveBeenCalledWith(original, expect.any(AbortSignal)),
    );
    await waitFor(() =>
      expect(
        container.querySelector("[data-page-image-probe]"),
      ).toHaveAttribute("src", "blob:approved-1"),
    );
    expect(container.innerHTML).not.toContain(oldLink);
  });

  it("keeps offscreen thumbnails selectable without downloading them and releases the image when scrolled away", async () => {
    let move!: (visible: boolean) => void;
    const disconnect = vi.fn();
    vi.stubGlobal(
      "IntersectionObserver",
      class {
        constructor(
          callback: (entries: { isIntersecting: boolean }[]) => void,
        ) {
          move = (visible) => callback([{ isIntersecting: visible }]);
        }
        observe() {}
        disconnect = disconnect;
      },
    );
    const fetchImage = vi
      .spyOn(apiClient, "fetchAuthenticatedBlobUrl")
      .mockResolvedValue("blob:in-view");
    const release = vi
      .spyOn(apiClient, "revokePrivateBlobUrl")
      .mockImplementation(() => {});
    const select = vi.fn();
    const { container, unmount } = render(
      <BookPageThumbnail
        bookId={bookId}
        ownerId={ownerId}
        isSelected={false}
        onSelect={select}
        page={{
          page_id: page.page_id,
          page_number: 2,
          lifecycle_status: "ACTIVE",
          current_verified_revision_id: page.page_revision_id,
          preview_url: original,
        }}
      />,
    );
    expect(fetchImage).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Chọn trang 2" }));
    expect(select).toHaveBeenCalledOnce();
    act(() => move(true));
    await waitFor(() =>
      expect(container.querySelector("img")).toHaveAttribute(
        "src",
        "blob:in-view",
      ),
    );
    expect(fetchImage).toHaveBeenCalledExactlyOnceWith(
      original,
      expect.any(AbortSignal),
    );
    fireEvent.load(container.querySelector("img")!);
    act(() => move(false));
    expect(container.querySelector("img")).toBeNull();
    expect(release).toHaveBeenCalledWith("blob:in-view");
    expect(fetchImage.mock.calls[0]?.[1]?.aborted).toBe(true);
    unmount();
    expect(disconnect).toHaveBeenCalled();
  });

  it("withdraws a denied thumbnail without refreshing the session or rendering a signed fallback", async () => {
    const before = currentEdition(ownerId, bookId);
    const load = vi
      .spyOn(apiClient, "fetchAuthenticatedBlobUrl")
      .mockRejectedValue(
        new ServiceError({
          code: "RESOURCE_NOT_FOUND",
          message: "withdrawn",
          status: 404,
          request_id: "",
          retryable: false,
        }),
      );
    const { container } = render(
      <BookPageThumbnail
        bookId={bookId}
        ownerId={ownerId}
        isSelected={false}
        onSelect={vi.fn()}
        page={{
          page_id: page.page_id,
          page_number: 2,
          lifecycle_status: "ACTIVE",
          current_verified_revision_id: page.page_revision_id,
          preview_url: "https://storage.example.test/page-2.jpg",
        }}
      />,
    );
    await waitFor(() =>
      expect(currentEdition(ownerId, bookId)).not.toBe(before),
    );
    expect(load).toHaveBeenCalledExactlyOnceWith(
      original,
      expect.any(AbortSignal),
    );
    expect(container.querySelector("img")).toBeNull();
  });

  it("does not start another renewal for a reviewed cover or thumbnail after a final 401", async () => {
    const asset = "55555555-5555-4555-8555-555555555555";
    const load = vi
      .spyOn(apiClient, "fetchAuthenticatedBlobUrl")
      .mockRejectedValue(
        new ServiceError({
          code: "AUTH_REQUIRED",
          message: "Unavailable",
          status: 401,
          request_id: "",
          retryable: false,
        }),
      );
    const refused = vi.fn();
    const { container } = render(
      <>
        <BookCover
          book={{
            ...bookFixture,
            id: bookId,
            cover_url: `/studio/assets/${asset}/media`,
          }}
        />
        <AuthenticatedImage
          src={original}
          alt="Trang 2"
          onImageError={refused}
        />
      </>,
    );
    await waitFor(() => expect(refused).toHaveBeenCalledOnce());
    expect(load).toHaveBeenCalledTimes(2);
    expect(container.querySelector('img[src^="blob:"]')).toBeNull();
  });

  it.each([401, 403, 404, 409, 410])(
    "retires a denied original (%i) without a token retry or a fallback to an old image",
    async (status) => {
      const before = currentEdition(ownerId, bookId);
      const load = vi
        .spyOn(apiClient, "fetchAuthenticatedBlobUrl")
        .mockRejectedValue(
          new ServiceError({
            code: "CONTENT_INACTIVE",
            message: "Unavailable",
            status,
            request_id: "",
            retryable: false,
          }),
        );
      const { container } = render(
        <BookPageViewer
          readingMode="ORIGINAL"
          ownerId={ownerId}
          bookId={bookId}
          currentWordId={null}
          page={{ ...page, image_url: original }}
        />,
      );
      await waitFor(() =>
        expect(currentEdition(ownerId, bookId)).not.toBe(before),
      );
      expect(currentEdition(ownerId, bookId)).toMatch(/^held:/);
      expect(load).toHaveBeenCalledOnce();
      expect(container.querySelector("img")).toBeNull();
    },
  );

  it("does not request an original pointing to a different page or revision", () => {
    const load = vi
      .spyOn(apiClient, "fetchAuthenticatedBlobUrl")
      .mockResolvedValue("blob:wrong");
    const other = "77777777-7777-4777-8777-777777777777";
    for (const id of [bookId, page.page_id, page.page_revision_id]) {
      const { unmount, container } = render(
        <BookPageViewer
          ownerId={ownerId}
          bookId={bookId}
          currentWordId={null}
          readingMode="ORIGINAL"
          page={{ ...page, image_url: original.replace(id, other) }}
        />,
      );
      expect(container.querySelector("img")).toBeNull();
      unmount();
    }
    expect(load).not.toHaveBeenCalled();
  });

  const imagePage: ReadingPageDTO = {
    ...page,
    image_overlay_safe: true,
    width: 600,
    height: 800,
    words: ["Bé", "đọc"].map((text, index) => ({
      word_id: `word-${index}`,
      word_index: index,
      text,
      bbox: [0.1 + index * 0.35, 0.2, 0.3, 0.1] as const,
    })),
  };

  function loadImage(container: HTMLElement, width = 600, height = 800) {
    const probe = container.querySelector<HTMLImageElement>(
      "[data-page-image-probe]",
    )!;
    Object.defineProperties(probe, {
      naturalWidth: { value: width },
      naturalHeight: { value: height },
    });
    fireEvent.load(probe);
  }

  const feedbackPage: ReadingPageDTO = {
    page_id: "first",
    page_revision_id: "revision",
    page_number: 1,
    confidence: 1,
    width: 600,
    height: 600,
    image_overlay_safe: true,
    words: ["Bé", "mèo", "Bé", "đọc", "sách"].map((text, index) => ({
      word_id: String(index),
      text,
      word_index: index + 10,
      bbox: [index * 0.18, 0.2, 0.15, 0.08] as const,
    })),
  };
  const result: ComparisonResult = {
    session_id: "session",
    page_id: feedbackPage.page_id,
    page_revision_id: feedbackPage.page_revision_id,
    distance: 1,
    alignment: [
      {
        book_word: "sách",
        book_index: 4,
        spoken_word: null,
        spoken_index: null,
        status: "DELETE",
      },
    ],
    summary: {
      initial_assessment: feedbackPage.words.map((word, index) => ({
        ...word,
        status:
          index === 0
            ? "MISPRONUNCIATION"
            : index === 4
              ? "UNCERTAIN"
              : "CORRECT",
      })),
      repeated_count: 1,
      repeated_words: ["bé"],
      repeated_book_indices: [2],
      hesitations: [
        {
          after_word: "bé",
          before_word: "mèo",
          before_book_index: 1,
          pause: 2,
        },
      ],
      hesitation_seconds: 2,
      missing_words: [],
      extra_words: [],
      substitutions: [],
    },
  };

  it("keeps a confirmed word green even when the child pauses and repeats it, without forgiving mistakes", () => {
    render(
      <BookPageViewer
        currentWordId={null}
        page={feedbackPage}
        correctWordIds={new Set(["1", "2"])}
        hesitationWordIds={new Set(["0", "1", "2", "3", "4"])}
        repeatedWordIds={new Set(["1"])}
        mispronouncedWordIds={new Set(["0"])}
        skippedWordIds={new Set(["3"])}
      />,
    );
    expect(
      screen.getAllByRole("button").map((word) => word.dataset.readingState),
    ).toEqual(["incorrect", "correct", "correct", "omission", "hesitation"]);
  });

  it.each(["text", "image-overlay"])(
    "shows saved word colors at their positions in %s",
    async (mode) => {
      vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(
        DOMRect.fromRect({ width: 600, height: 600 }),
      );
      const { container, rerender } = render(
        <BookPageViewer
          currentWordId={null}
          page={{
            ...feedbackPage,
            image_url: mode === "text" ? null : "https://example.test/page.png",
          }}
          comparisonResult={result}
        />,
      );
      if (mode === "image-overlay") loadImage(container, 600, 600);
      await waitFor(() =>
        expect(screen.getByRole("article")).toHaveAttribute(
          "data-render-mode",
          mode,
        ),
      );
      const words = screen.getAllByRole("button");
      expect(words.map((word) => word.dataset.readingState)).toEqual([
        "incorrect",
        "correct",
        "repeated",
        "correct",
        "unread",
      ]);
      expect(words[0].className).toContain("bg-red-");
      expect(words[1].className).toContain(
        mode === "text" ? "bg-success-surface" : "bg-green-",
      );
      expect(words[2].className).toContain("bg-purple-");
      rerender(
        <BookPageViewer
          currentWordId={null}
          page={{ ...feedbackPage, page_revision_id: "next" }}
          comparisonResult={result}
        />,
      );
      expect(
        screen
          .getAllByRole("button")
          .every((word) => word.dataset.readingState === "unread"),
      ).toBe(true);
    },
  );

  it("renders a real word overlay with letterboxing and keeps a single reading surface", async () => {
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({
      width: 900,
      height: 600,
    } as DOMRect);
    const { container } = render(
      <BookPageViewer page={imagePage} currentWordId="word-1" />,
    );
    loadImage(container);
    await waitFor(() =>
      expect(screen.getByLabelText("Trang sách 2")).toHaveAttribute(
        "data-render-mode",
        "image-overlay",
      ),
    );
    const overlay = container.querySelector("[data-image-overlay]");
    const frameHeight = Math.min(window.innerHeight * 0.6, 680);
    expect(overlay).toHaveStyle({
      left: `${(900 - frameHeight * 0.75) / 2}px`,
      top: "0px",
      width: `${frameHeight * 0.75}px`,
      height: `${frameHeight}px`,
    });
    expect(
      parseFloat(screen.getByRole("button", { name: "đọc" }).style.left),
    ).toBeCloseTo(45, 5);
    expect(screen.getByRole("button", { name: "đọc" })).toHaveStyle({
      top: "20%",
    });
    expect(screen.getByRole("button", { name: "đọc" })).toHaveAttribute(
      "aria-current",
      "true",
    );
    expect(container.querySelector('[data-reading-panel="text"]')).toBeNull();
  });

  it.each(["broken", "ratio-mismatch", "bad-bbox"])(
    "keeps readable text and removes unsafe overlays for %s",
    async (scenario) => {
      vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({
        width: 900,
        height: 600,
      } as DOMRect);
      const selected =
        scenario === "bad-bbox"
          ? {
              ...imagePage,
              words: [{ ...imagePage.words[0], bbox: [0, 0, 0, 0] as const }],
            }
          : imagePage;
      const { container } = render(
        <BookPageViewer page={selected} currentWordId="word-0" />,
      );
      if (scenario === "broken")
        fireEvent.error(container.querySelector("[data-page-image-probe]")!);
      else
        loadImage(container, scenario === "ratio-mismatch" ? 1200 : 600, 800);
      await waitFor(() =>
        expect(screen.getByLabelText("Trang sách 2")).toHaveAttribute(
          "data-image-status",
          scenario === "broken" ? "failed" : "loaded",
        ),
      );
      expect(container.querySelector("[data-image-overlay]")).toBeNull();
      expect(screen.getByRole("button", { name: "Bé" })).toBeInTheDocument();
      expect(
        container.querySelector('[data-reading-panel="text"]'),
      ).not.toBeNull();
    },
  );

  it.each([undefined, false])(
    "keeps word identities, current word and initial errors in text fallback for geometry proof %s",
    async (image_overlay_safe) => {
      vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({
        width: 900,
        height: 600,
      } as DOMRect);
      const initialErrors = new Set(["word-1"]);
      const selected = { ...imagePage, image_overlay_safe };
      const { container } = render(
        <BookPageViewer
          page={selected}
          currentWordId="word-1"
          mispronouncedWordIds={initialErrors}
        />,
      );
      loadImage(container);
      await waitFor(() =>
        expect(screen.getByLabelText("Trang sách 2")).toHaveAttribute(
          "data-render-mode",
          "image-reference",
        ),
      );
      expect(container.querySelector("[data-image-overlay]")).toBeNull();
      const word = screen.getByRole("button", { name: "đọc" });
      expect(word).toHaveAttribute("data-word-id", "word-1");
      expect(word).toHaveAttribute("aria-current", "true");
      expect(word).toHaveAttribute("data-reading-state", "incorrect");
      expect(initialErrors).toEqual(new Set(["word-1"]));
      expect(selected.words).toEqual(imagePage.words);
    },
  );

  it("previews matching interim words and removes the preview when they are revised", () => {
    const textPage = { ...imagePage, image_url: null };
    const engine = new RealtimeAlignmentEngine(textPage.words);
    const { rerender } = render(
      <BookPageViewer
        page={textPage}
        currentWordId={null}
        previewSnapshot={engine.previewAlignment("Bé đọc")}
      />,
    );
    const first = screen.getByRole("button", { name: "Bé" });
    expect(first).toHaveAttribute("data-reading-state", "preview-correct");
    expect(engine.getSnapshot().statusByWordId.size).toBe(0);
    rerender(
      <BookPageViewer
        page={textPage}
        currentWordId={null}
        previewSnapshot={engine.previewAlignment("Mẹ")}
      />,
    );
    expect(first).not.toHaveAttribute("data-reading-state", "preview-correct");
  });

  it("shows self-corrected and unresolved words distinctly without changing first-pass sets", () => {
    const initialErrors = new Set(["word-0", "word-1"]);
    render(
      <BookPageViewer
        page={{ ...imagePage, image_url: null }}
        currentWordId={null}
        mispronouncedWordIds={initialErrors}
        selfCorrectedWordIds={new Set(["word-0"])}
        unresolvedWordIds={new Set(["word-1"])}
      />,
    );
    expect(screen.getByRole("button", { name: "Bé" })).toHaveAttribute(
      "data-reading-state",
      "self-corrected",
    );
    expect(
      screen.getByRole("button", { name: "Bé" }),
    ).toHaveAccessibleDescription("Bé đã tự sửa đúng");
    expect(screen.getByRole("button", { name: "đọc" })).toHaveAttribute(
      "data-reading-state",
      "unresolved",
    );
    const practice = screen.getByRole("button", { name: "đọc" });
    expect(practice).toHaveAccessibleDescription("Mình sẽ luyện thêm");
    expect(practice).not.toHaveClass("bg-red-200");
    expect(practice).not.toHaveClass("bg-green-200");
    expect(initialErrors).toEqual(new Set(["word-0", "word-1"]));
  });
  it("preserves OCR line breaks and paragraph indentation while rendering words", () => {
    const formattedPage: ReadingPageDTO = {
      ...page,
      text: "Ngày xưa\ncó\n\n    một cậu\nbé",
      paragraph_start_line_indices: [2],
      indented_line_indices: [2],
      words: [
        {
          word_id: "11111111-1111-4111-8111-111111111111",
          word_index: 0,
          line_index: 0,
          text: "Ngày",
          bbox: [0.1, 0.1, 0.05, 0.02],
        },
        {
          word_id: "22222222-2222-4222-8222-222222222222",
          word_index: 1,
          line_index: 0,
          text: "xưa",
          bbox: [0.16, 0.1, 0.05, 0.02],
        },
        {
          word_id: "33333333-3333-4333-8333-333333333333",
          word_index: 2,
          line_index: 1,
          text: "có",
          bbox: [0.1, 0.15, 0.03, 0.02],
        },
        {
          word_id: "44444444-4444-4444-8444-444444444444",
          word_index: 3,
          line_index: 2,
          text: "một",
          bbox: [0.13, 0.23, 0.04, 0.02],
        },
        {
          word_id: "55555555-5555-4555-8555-555555555555",
          word_index: 4,
          line_index: 2,
          text: "cậu",
          bbox: [0.18, 0.23, 0.04, 0.02],
        },
        {
          word_id: "66666666-6666-4666-8666-666666666666",
          word_index: 5,
          line_index: 3,
          text: "bé",
          bbox: [0.1, 0.28, 0.03, 0.02],
        },
      ],
    };
    const { container } = render(
      <BookPageViewer currentWordId={null} page={formattedPage} />,
    );

    expect(screen.getByRole("button", { name: "Ngày" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "một" })).toBeInTheDocument();
    expect(container.querySelectorAll("br")).toHaveLength(4);
    expect(
      container.querySelector(
        '[data-word-id="44444444-4444-4444-8444-444444444444"]',
      ),
    ).toHaveAttribute("data-line-index", "2");
    expect(container.querySelectorAll('span[aria-hidden="true"]')).toHaveLength(
      1,
    );
  });

  it("keeps OCR text readable and offers the source image as an optional reference", () => {
    render(<BookPageViewer currentWordId={null} page={page} />);

    expect(screen.getByText("Mẹ đưa bé đến trường.")).toBeInTheDocument();
    expect(screen.queryByRole("img")).not.toBeInTheDocument();
    expect(screen.getByText("Trang sách của bé")).toBeInTheDocument();
    expect(screen.getByText("Xem ảnh trang sách")).toBeInTheDocument();
  });
});
