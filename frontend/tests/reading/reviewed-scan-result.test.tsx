import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ContinueReviewedReading,
  ReviewedScanResult,
} from "@/components/reading/reviewed-scan-result";
import type { LocalOcrPageScanDTO } from "@/lib/api/page-match-service";
import { ServiceError } from "@/lib/api/service-error";
import { childFixture } from "@/test/fixtures/report-data-fixture";
import { scanWords } from "@/test/fixtures/scan-words";
import { setChildModeLockedForUser } from "@/lib/security/child-mode-lock";
import { withholdEdition } from "@/lib/offline/reviewed-edition";

const api = vi.hoisted(() => ({
  last: vi.fn(),
  review: vi.fn(),
  get: vi.fn(),
}));
vi.mock("@/lib/api/page-match-service", () => ({
  lastReviewedScanPage: api.last,
  reviewEditedScan: api.review,
  getScanPageOcrJob: api.get,
}));
vi.mock("@/hooks/use-i18n", () => ({
  useI18n: () => ({ t: (s: string) => s, formatNumber: String }),
  useTranslations: () => (s: string) => s,
}));
vi.mock("@/components/reading/instant-scan-readalong-panel", () => ({
  tokenizeScannedTextToWords: (s: string) => s.split(/\s+/),
  InstantScanReadAlongPanel: ({ ocrText, ...rest }: { ocrText: string }) => (
    <div data-testid="read" data-editable={"onChangeOcrText" in rest}>
      {ocrText}
    </div>
  ),
}));
vi.mock("@/components/reading/scan-accent-review", () => ({
  ScanAccentReview: () => <div data-testid="accent" />,
}));
vi.mock("@/components/reading/save-scan-to-my-books-modal", () => ({
  SaveScanToMyBooksModal: () => <div data-testid="save" />,
}));
vi.mock("@/components/reading/paper-reader-tools", () => ({
  PaperReaderTools: () => <div data-testid="paper" />,
}));
const initial = {
  status: "SUCCEEDED",
  scan_job_id: "job1",
  matched: false,
  match_confidence: 0,
  ocr_text: "",
  review_status: "REVIEW_REQUIRED",
  parent_draft: { text: "Năng đã lên cao rồi.", words: [] },
  words: [],
} as unknown as LocalOcrPageScanDTO;
const accepted = {
  ...initial,
  review_status: "APPROVED",
  parent_draft: null,
  ocr_text: "Nắng đã lên cao rồi.",
  words: scanWords("Nắng đã lên cao rồi."),
  word_count: 5,
} as const;
const file = new File(["fixture"], "trang.jpg", { type: "image/jpeg" });
function view(result: LocalOcrPageScanDTO = initial, retakePage?: () => void) {
  return (
    <ReviewedScanResult
      key={result.scan_job_id}
      initial={result}
      file={file}
      fileName={file.name}
      child={childFixture}
      actorId="mom"
      openPage={vi.fn()}
      scanAgain={vi.fn()}
      retakePage={retakePage}
      retry={vi.fn()}
    />
  );
}
function noRelease() {
  for (const id of [
    "local-ocr-text",
    "instant-scan-readalong-cta",
    "save-scan-to-my-books-cta",
    "paper",
    "read",
    "save",
  ]) {
    expect(screen.queryByTestId(id)).toBeNull();
  }
}

beforeEach(() => {
  api.last.mockResolvedValue(null);
  api.review.mockReset();
  api.get.mockReset();
});
afterEach(() => {
  act(() => setChildModeLockedForUser("mom", false));
});
describe("Scan review before any reading activity", () => {
  it.each(["REVIEW_REQUIRED", "UNAVAILABLE"] as const)(
    "keeps only the reviewed reading route for a child after %s",
    async (status) => {
      setChildModeLockedForUser("mom", true);
      render(view({ ...initial, review_status: status }));
      expect(await screen.findByTestId("scan-held")).toBeVisible();
      expect(screen.getByRole("link")).toBe(
        screen.getByTestId("continue-reviewed-reading"),
      );
      expect(screen.queryAllByRole("button")).toHaveLength(0);
      expect(api.review).not.toHaveBeenCalled();
      noRelease();
      act(() => setChildModeLockedForUser("mom", false));
      expect(screen.getByText("scanner.scanAnotherImage")).toBeVisible();
      if (status === "UNAVAILABLE")
        expect(screen.getByText("scanInstant.retry")).toBeVisible();
    },
  );

  it("puts the primary reading action ahead of a long approved transcript", () => {
    render(view(accepted));
    const read = screen.getByTestId("instant-scan-readalong-cta");
    expect(
      read.compareDocumentPosition(screen.getByTestId("local-ocr-text")) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(read).toHaveAttribute("aria-haspopup", "dialog");
  });

  it.each([
    "hold",
    "different-child",
    "different-book",
    "different-job",
    "changed-tone",
  ])(
    "retires an open standalone reading after %s without replacing or resubmitting the scan",
    async (reason) => {
      const job = {
        job_id: accepted.scan_job_id,
        child_id: childFixture.id,
        status: "SUCCEEDED",
        result: accepted,
      };
      api.get.mockResolvedValueOnce(job);
      render(view(accepted));
      fireEvent.click(screen.getByTestId("instant-scan-readalong-cta"));
      expect(screen.getByTestId("read")).toBeVisible();
      expect(api.get).not.toHaveBeenCalled();
      await act(async () => {
        window.dispatchEvent(new Event("online"));
        document.dispatchEvent(new Event("viread:android-resume"));
      });
      expect(api.get).toHaveBeenCalledExactlyOnceWith(
        "job1",
        expect.any(AbortSignal),
      );
      expect(screen.getByTestId("read")).toBeVisible();
      const other = "Năng đã lên cao rồi.";
      api.get.mockResolvedValueOnce({
        ...job,
        ...(reason === "hold" && { result: initial }),
        ...(reason === "different-child" && { child_id: "other" }),
        ...(reason === "different-book" && { book_id: "other" }),
        ...(reason === "different-job" && { job_id: "other" }),
        ...(reason === "changed-tone" && {
          result: { ...accepted, ocr_text: other, words: scanWords(other) },
        }),
      });
      await act(async () => {
        window.dispatchEvent(
          new PageTransitionEvent("pageshow", { persisted: true }),
        );
      });
      noRelease();
      expect(screen.queryByText(other)).toBeNull();
      expect(screen.getByTestId("continue-reviewed-reading")).toBeVisible();
      expect(api.review).not.toHaveBeenCalled();
    },
  );
  it("never restores a withdrawn version when the parent returns to an unsent edit", async () => {
    api.get.mockResolvedValueOnce({
      job_id: accepted.scan_job_id,
      child_id: childFixture.id,
      status: "SUCCEEDED",
      result: initial,
    });
    render(view(accepted));
    fireEvent.click(screen.getByTestId("scanner-quick-edit-ocr-btn"));
    fireEvent.change(screen.getByRole("textbox"), {
      target: { value: "Ba mẹ đang kiểm tra." },
    });
    await act(async () => {
      document.dispatchEvent(new Event("viread:android-resume"));
    });
    expect(api.get).toHaveBeenCalledOnce();
    expect(screen.getByTestId("scan-held")).toBeVisible();
    expect(screen.queryByRole("textbox")).toBeNull();
    expect(screen.queryByText("actions.cancel")).toBeNull();
    expect(api.review).not.toHaveBeenCalled();
    noRelease();
  });

  it("removes a disputed scan in another tab before the parent edit finishes, without sending words or pixels", async () => {
    const receive = vi.fn();
    const original = globalThis.BroadcastChannel;
    const channels: {
      name: string;
      onmessage: ((e: MessageEvent) => void) | null;
      close: ReturnType<typeof vi.fn>;
    }[] = [];
    class LocalChannel {
      onmessage: ((e: MessageEvent) => void) | null = null;
      close = vi.fn();
      constructor(readonly name: string) {
        channels.push(this);
      }
      postMessage(data: unknown) {
        receive(data);
        for (const receiver of channels) {
          if (
            receiver !== this &&
            receiver.name === this.name &&
            !receiver.close.mock.calls.length
          )
            receiver.onmessage?.(new MessageEvent("message", { data }));
        }
      }
    }
    vi.stubGlobal("BroadcastChannel", LocalChannel);
    try {
      const reader = render(view(accepted));
      const editor = render(view(accepted));
      api.review.mockReturnValueOnce(new Promise(() => {}));
      fireEvent.click(
        editor.container.querySelector(
          '[data-testid="scanner-quick-edit-ocr-btn"]',
        )!,
      );
      fireEvent.change(screen.getByRole("textbox"), {
        target: { value: "Nắng rất đẹp." },
      });
      fireEvent.click(screen.getByTestId("scanner-recheck"));
      expect(receive).toHaveBeenCalledExactlyOnceWith(accepted.scan_job_id);
      expect(
        reader.container.querySelector('[data-testid="local-ocr-text"]'),
      ).toBeNull();
      expect(
        screen.getByRole("button", { name: "scanInstant.stopWaiting" }),
      ).toBeVisible();
      reader.unmount();
      editor.unmount();
      expect(
        channels.every((channel) => channel.close.mock.calls.length > 0),
      ).toBe(true);
    } finally {
      vi.stubGlobal("BroadcastChannel", original);
    }
  });
  it("retires the matched transcript and paper view when this family loses access", () => {
    const match = {
      ...accepted,
      review_status: "VERIFIED_IMAGE",
      matched: true,
      match_confidence: 1,
      matched_book_id: "library",
      matched_page: {
        page_id: "page",
        page_revision_id: "reviewed",
        page_number: 1,
        width: 900,
        height: 1200,
        confidence: 1,
        words: accepted.words,
      },
    } as const;
    const { unmount } = render(view(match));
    const open = screen.getByRole("button", {
      name: "scanner.openMatchedPage",
    });
    expect(
      open.compareDocumentPosition(screen.getByTestId("local-ocr-text")) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(screen.getByTestId("paper")).toBeVisible();
    act(() => withholdEdition("dad", "library"));
    act(() => withholdEdition("mom", "another-book"));
    expect(screen.getByTestId("local-ocr-text")).toHaveTextContent(
      accepted.ocr_text,
    );
    act(() => withholdEdition("mom", "library"));
    noRelease();
    expect(screen.getByTestId("scan-held")).toBeVisible();
    expect(screen.queryByText(accepted.ocr_text)).toBeNull();
    expect(screen.queryByText("scanner.openMatchedPage")).toBeNull();
    unmount();
    render(<ReviewedScanResult {...view(match).props} actorId={null} />);
    noRelease();
    expect(screen.getByTestId("scan-held")).toBeVisible();
  });
  it.each([true, false])(
    "restores the reading action only if the delayed library link still has focus (%s)",
    async (keepFocus) => {
      let complete!: (page: unknown) => void;
      api.last.mockReturnValueOnce(
        new Promise((resolve) => {
          complete = resolve;
        }),
      );
      const onRead = vi.fn();
      render(
        <>
          <ContinueReviewedReading childId={childFixture.id} onRead={onRead} />
          <button>Elsewhere</button>
        </>,
      );
      const link = screen.getByRole("link");
      const elsewhere = screen.getByRole("button", { name: "Elsewhere" });
      link.focus();
      if (!keepFocus) elsewhere.focus();
      await act(async () => {
        complete({
          child_id: childFixture.id,
          book_id: "book",
          page_id: "page",
          page_revision_id: "revision",
          page_number: 3,
          visibility_scope: "PARENT_PRIVATE",
        });
      });
      const action = screen.getByRole("button", {
        name: "scanInstant.continueLast",
      });
      expect(keepFocus ? action : elsewhere).toHaveFocus();
      expect(onRead).not.toHaveBeenCalled();
    },
  );
  it("opens only a complete revision for this child and never navigates away during upload", async () => {
    const onRead = vi.fn();
    const position = {
      child_id: childFixture.id,
      book_id: "book",
      page_id: "page",
      page_revision_id: "revision",
      page_number: 3,
      visibility_scope: "PARENT_PRIVATE",
    };
    api.last.mockResolvedValueOnce(position);
    const { rerender } = render(
      <ContinueReviewedReading
        childId={childFixture.id}
        keepUploadOpen
        onRead={onRead}
      />,
    );
    fireEvent.click(
      await screen.findByRole("button", { name: "scanInstant.continueLast" }),
    );
    expect(onRead).toHaveBeenCalledWith(position);
    api.last.mockResolvedValueOnce({
      ...position,
      child_id: "sibling",
      page_revision_id: undefined,
    });
    await act(async () => {
      rerender(
        <ContinueReviewedReading
          childId="sibling"
          keepUploadOpen
          onRead={onRead}
        />,
      );
    });
    expect(screen.queryByTestId("continue-reviewed-reading")).toBeNull();
    rerender(<ContinueReviewedReading childId="sibling" onRead={onRead} />);
    expect(screen.getByTestId("continue-reviewed-reading")).toHaveAttribute(
      "href",
      "/books",
    );
  });
  it("offers a direct retake to parents when letters touch the edge, never the draft", async () => {
    const retake = vi.fn();
    render(view({ ...initial, review_hint: "RETAKE_WITH_MARGIN" }, retake));
    expect(screen.getByText("scanInstant.retakeMargin")).toBeVisible();
    fireEvent.click(
      screen.getByRole("button", { name: "scanInstant.retakePage" }),
    );
    expect(retake).toHaveBeenCalledOnce();
    expect(screen.queryByTestId("scanner-quick-edit-ocr-btn")).toBeNull();
    noRelease();
    act(() => setChildModeLockedForUser("mom", true));
    expect(screen.queryByText("scanInstant.retakeMargin")).toBeNull();
    expect(screen.queryByText("scanInstant.retakePage")).toBeNull();
    await screen.findByTestId("continue-reviewed-reading");
    noRelease();
  });
  it("offers the parent one retake when readers disagree and keeps the draft hidden", async () => {
    const retake = vi.fn();
    render(view({ ...initial, review_hint: "RETAKE_CLEAR_PRINT" }, retake));
    expect(screen.getByText("scanInstant.retakeClear")).toBeVisible();
    fireEvent.click(
      screen.getByRole("button", { name: "scanInstant.retakePage" }),
    );
    expect(retake).toHaveBeenCalledOnce();
    expect(screen.queryByTestId("scanner-quick-edit-ocr-btn")).toBeNull();
    noRelease();
    act(() => setChildModeLockedForUser("mom", true));
    expect(screen.queryByText("scanInstant.retakeClear")).toBeNull();
    expect(screen.queryByText("scanInstant.retakePage")).toBeNull();
    await screen.findByTestId("continue-reviewed-reading");
    noRelease();
  });
  it.each(["RETAKE_WITH_MARGIN", "RETAKE_CLEAR_PRINT"] as const)(
    "blocks a contradictory approval carrying %s",
    async (hint) => {
      render(view({ ...accepted, review_hint: hint }));
      await screen.findByTestId("scan-held");
      noRelease();
    },
  );
  it.each(["REVIEW_REQUIRED", "UNAVAILABLE", undefined] as const)(
    "withholds content even if a legacy endpoint leaked text with %s",
    async (status) => {
      api.last.mockResolvedValue({
        child_id: childFixture.id,
        book_id: "book",
        page_id: "page",
      });
      await act(async () => {
        render(
          view({
            ...initial,
            review_status: status,
            ocr_text: "Không được hiện",
            message: "Không được hiện",
          }),
        );
      });
      noRelease();
      expect(screen.queryByText(/Không được hiện/)).toBeNull();
      expect(screen.queryByText(/Năng/)).toBeNull();
      await waitFor(() =>
        expect(screen.getByTestId("continue-reviewed-reading")).toHaveAttribute(
          "href",
          "/books",
        ),
      );
    },
  );
  it("does not reveal the parent editor under the child lock or a previous profile's position", async () => {
    setChildModeLockedForUser("mom", true);
    api.last.mockResolvedValue({
      child_id: "other",
      book_id: "secret",
      page_id: "secret",
    });
    render(view());
    await waitFor(() =>
      expect(screen.getByTestId("continue-reviewed-reading")).toHaveAttribute(
        "href",
        "/books",
      ),
    );
    expect(screen.queryByTestId("scanner-quick-edit-ocr-btn")).toBeNull();
    noRelease();
  });
  it("unmounts reading and saving until the exact changed text passes a fresh check", async () => {
    let resolve!: (r: LocalOcrPageScanDTO) => void;
    api.review.mockImplementation(
      () =>
        new Promise((r) => {
          resolve = r;
        }),
    );
    render(view());
    fireEvent.click(screen.getByTestId("scanner-quick-edit-ocr-btn"));
    fireEvent.change(screen.getByRole("textbox"), {
      target: { value: accepted.ocr_text },
    });
    noRelease();
    fireEvent.click(screen.getByTestId("scanner-recheck"));
    expect(api.review).toHaveBeenCalledWith(
      "job1",
      file,
      accepted.ocr_text,
      expect.any(AbortSignal),
    );
    expect(screen.queryByRole("textbox")).toBeNull();
    noRelease();
    await act(async () => resolve(accepted));
    fireEvent.click(await screen.findByTestId("instant-scan-readalong-cta"));
    expect(screen.getByTestId("read")).toHaveAttribute(
      "data-editable",
      "false",
    );
    expect(screen.getByTestId("read")).toHaveTextContent(accepted.ocr_text);
  });
  it.each([
    { ...accepted, scan_job_id: "wrong-job" },
    { ...accepted, ocr_text: "Nội dung máy tự thay" },
    { ...initial, parent_draft: null, ocr_text: "" },
  ])("keeps a rejected or mismatched edit closed %#", async (response) => {
    api.review.mockResolvedValue(response);
    render(view(accepted));
    fireEvent.click(screen.getByTestId("scanner-quick-edit-ocr-btn"));
    fireEvent.change(screen.getByRole("textbox"), {
      target: { value: "Chữ mới." },
    });
    fireEvent.click(screen.getByTestId("scanner-recheck"));
    await waitFor(() =>
      expect(screen.queryByText("scanInstant.reviewing")).toBeNull(),
    );
    noRelease();
  });
  it.each([accepted, initial])(
    "retries the parent's exact edit after a service outage without rescanning the original %#",
    async (start) => {
      const correction = "Nắng đã lên cao rồi!";
      api.review
        .mockResolvedValueOnce({
          ...initial,
          review_status: "UNAVAILABLE",
          parent_draft: null,
          word_count: 0,
        })
        .mockResolvedValueOnce({
          ...accepted,
          ocr_text: correction,
          words: scanWords(correction),
        });
      render(view(start));
      fireEvent.click(screen.getByTestId("scanner-quick-edit-ocr-btn"));
      fireEvent.change(screen.getByRole("textbox"), {
        target: { value: correction },
      });
      fireEvent.click(screen.getByTestId("scanner-recheck"));
      await screen.findByText("scanInstant.editUnavailable");
      noRelease();
      expect(screen.queryByText("scanInstant.retry")).toBeNull();
      expect(screen.queryByRole("textbox")).toBeNull();
      fireEvent.click(
        screen.getByRole("button", { name: "scanInstant.recheck" }),
      );
      expect(api.review).toHaveBeenCalledTimes(2);
      expect(api.review).toHaveBeenLastCalledWith(
        "job1",
        file,
        correction,
        expect.any(AbortSignal),
      );
      expect(await screen.findByTestId("local-ocr-text")).toHaveTextContent(
        correction,
      );
    },
  );
  it("keeps an oversized Vietnamese draft editable and sends exactly 5000 normalized bytes", async () => {
    const limit = "bé ".repeat(1249) + "bé.";
    const over = limit + "!";
    expect(new TextEncoder().encode(over)).toHaveLength(5001);
    expect(over.length).toBeLessThan(5000);
    api.review.mockResolvedValueOnce({
      ...initial,
      review_status: "UNAVAILABLE",
    });
    render(view(accepted));
    fireEvent.click(screen.getByTestId("scanner-quick-edit-ocr-btn"));
    const editor = screen.getByRole("textbox");
    const submit = screen.getByTestId("scanner-recheck");
    fireEvent.change(editor, { target: { value: over } });
    expect(editor).toHaveValue(over);
    expect(editor).toHaveAccessibleDescription("scanInstant.editTooLong");
    expect(editor).toHaveAttribute("aria-invalid", "true");
    expect(submit).toBeDisabled();
    fireEvent.click(submit);
    expect(api.review).not.toHaveBeenCalled();
    noRelease();
    fireEvent.change(editor, { target: { value: limit.normalize("NFD") } });
    expect(screen.queryByText("scanInstant.editTooLong")).toBeNull();
    expect(submit).toBeEnabled();
    fireEvent.click(submit);
    expect(api.review).toHaveBeenCalledWith(
      "job1",
      file,
      limit,
      expect.any(AbortSignal),
    );
    await screen.findByText("scanInstant.editUnavailable");
    noRelease();
  });
  it("opens the existing status instead of looping on a conflicting edit", async () => {
    api.review.mockRejectedValueOnce(
      new ServiceError({
        code: "SESSION_STATE_INVALID",
        status: 409,
        request_id: "fixture",
        message: "internal error",
        retryable: false,
      }),
    );
    render(view(accepted));
    fireEvent.click(screen.getByTestId("scanner-quick-edit-ocr-btn"));
    fireEvent.change(screen.getByRole("textbox"), {
      target: { value: "Bé đọc sách." },
    });
    fireEvent.click(screen.getByTestId("scanner-recheck"));
    expect(await screen.findByText("scanInstant.editConflict")).toBeVisible();
    expect(
      screen.getByRole("link", { name: "scanInstant.viewResult" }),
    ).toHaveAttribute("href", "/studio/tasks?scanId=job1");
    expect(screen.queryByText("scanInstant.recheck")).toBeNull();
    expect(screen.queryByText("internal error")).toBeNull();
    expect(screen.queryByText("Bé đọc sách.")).toBeNull();
    noRelease();
    act(() => setChildModeLockedForUser("mom", true));
    expect(screen.queryByText("scanInstant.viewResult")).toBeNull();
    expect(screen.queryByText("scanInstant.editConflict")).toBeNull();
    expect(screen.getByTestId("continue-reviewed-reading")).toBeVisible();
    noRelease();
  });
  it.each([401, 403, 404])(
    "withdraws all edit controls on HTTP %s",
    async (status) => {
      api.review.mockRejectedValueOnce(
        new ServiceError({
          code: "FORBIDDEN",
          status,
          request_id: "fixture",
          message: "internal error",
          retryable: false,
        }),
      );
      render(view(initial));
      fireEvent.click(screen.getByTestId("scanner-quick-edit-ocr-btn"));
      fireEvent.change(screen.getByRole("textbox"), {
        target: { value: "Bé đọc sách." },
      });
      fireEvent.click(screen.getByTestId("scanner-recheck"));
      expect(await screen.findByTestId("scan-held")).toBeVisible();
      expect(screen.queryByText("scanInstant.recheck")).toBeNull();
      expect(screen.queryByText("scanInstant.viewResult")).toBeNull();
      expect(screen.queryByTestId("scanner-quick-edit-ocr-btn")).toBeNull();
      expect(screen.queryByText("internal error")).toBeNull();
      expect(screen.queryByText("Bé đọc sách.")).toBeNull();
      noRelease();
    },
  );
  it("does not let a child resend an interrupted parent correction", async () => {
    api.review.mockResolvedValueOnce({
      ...initial,
      review_status: "UNAVAILABLE",
      parent_draft: null,
      word_count: 0,
    });
    render(view(accepted));
    fireEvent.click(screen.getByTestId("scanner-quick-edit-ocr-btn"));
    fireEvent.change(screen.getByRole("textbox"), {
      target: { value: "Bé đọc sách." },
    });
    fireEvent.click(screen.getByTestId("scanner-recheck"));
    await screen.findByText("scanInstant.editUnavailable");
    act(() => setChildModeLockedForUser("mom", true));
    expect(screen.queryByText("scanInstant.editUnavailable")).toBeNull();
    expect(screen.queryByRole("button")).toBeNull();
    expect(screen.queryByRole("textbox")).toBeNull();
    expect(screen.queryByText("Bé đọc sách.")).toBeNull();
    expect(screen.getByTestId("continue-reviewed-reading")).toBeVisible();
    expect(api.review).toHaveBeenCalledOnce();
    noRelease();
  });
  it("lets a family stop waiting without restoring a disputed page or accepting a late edit", async () => {
    const edit = Promise.withResolvers<LocalOcrPageScanDTO>();
    api.review.mockReturnValueOnce(edit.promise);
    render(view(accepted));
    fireEvent.click(screen.getByTestId("scanner-quick-edit-ocr-btn"));
    fireEvent.change(screen.getByRole("textbox"), {
      target: { value: "Bé đọc sách." },
    });
    fireEvent.click(screen.getByTestId("scanner-recheck"));
    noRelease();
    fireEvent.click(
      screen.getByRole("button", { name: "scanInstant.stopWaiting" }),
    );
    expect(api.review.mock.calls[0]?.[3].aborted).toBe(true);
    expect(screen.getByTestId("continue-reviewed-reading")).toHaveAttribute(
      "href",
      "/books",
    );
    await act(async () =>
      edit.resolve({
        ...accepted,
        ocr_text: "Bé đọc sách.",
        words: scanWords("Bé đọc sách."),
        word_count: 3,
      }),
    );
    expect(api.review).toHaveBeenCalledOnce();
    expect(screen.getByTestId("scan-held")).toBeVisible();
    expect(screen.queryByTestId("scanner-quick-edit-ocr-btn")).toBeNull();
    noRelease();
  });
  it("aborts on job change and ignores a late answer", async () => {
    let resolve!: (r: LocalOcrPageScanDTO) => void;
    api.review.mockImplementation(
      () =>
        new Promise((r) => {
          resolve = r;
        }),
    );
    const { rerender } = render(view(accepted));
    fireEvent.click(screen.getByTestId("scanner-quick-edit-ocr-btn"));
    fireEvent.click(screen.getByTestId("scanner-recheck"));
    rerender(view({ ...initial, scan_job_id: "job2" }));
    expect(api.review.mock.calls[0]?.[3].aborted).toBe(true);
    await act(async () => resolve(accepted));
    noRelease();
  });
});
