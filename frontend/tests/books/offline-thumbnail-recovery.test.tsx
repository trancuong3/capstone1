import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BookPageThumbnail } from "@/components/books/book-page-thumbnail";
import { OfflinePackControls } from "@/components/offline/offline-pack-controls";
import { OfflinePackAndQrPanel } from "@/components/books/offline-pack-and-qr-panel";
import * as api from "@/lib/api/api-client";
import { ServiceError } from "@/lib/api/service-error";
import { OfflinePackStorageError } from "@/lib/offline/offline-pack-errors";
import { currentEdition } from "@/lib/offline/reviewed-edition";
import type { BookDetailDTO } from "@/types/book";
import type { ChildProfileDTO } from "@/types/child";

const { getPack, download, stop, childDownload, listChildPacks } = vi.hoisted(
  () => ({
    getPack: vi.fn(),
    download: vi.fn(),
    stop: vi.fn(),
    childDownload: vi.fn(),
    listChildPacks: vi.fn(),
  }),
);
vi.mock("@/components/reading/voice-engine-badge", () => ({
  VoiceEngineBadge: () => null,
}));
vi.mock("@/hooks/use-speech-player", () => ({
  useSpeechPlayer: () => ({ stop }),
}));
vi.mock("@/lib/offline/offline-reading-pack", async (original) => {
  const actual =
    await original<typeof import("@/lib/offline/offline-reading-pack")>();
  return {
    ...actual,
    fetchAndSaveOfflineReadingPack: download,
    getStoredOfflineReadingPack: getPack,
    listPendingOfflineSessions: async () => [],
    subscribeOfflinePackChanges: () => () => {},
  };
});

vi.mock("@/lib/offline/reading-pack-store", async (original) => {
  const actual =
    await original<typeof import("@/lib/offline/reading-pack-store")>();
  return {
    ...actual,
    downloadAndSaveOfflineBookPack: childDownload,
    listOfflineBookPacks: listChildPacks,
    subscribeOfflinePackStore: () => () => {},
  };
});
vi.mock("@/lib/offline/register-offline-sw", () => ({
  registerOfflineServiceWorker: vi.fn(async () => undefined),
}));
vi.mock("@/lib/reading/browser-wasm-stt", () => ({
  detectBrowserWasmSttSupport: () => ({ supported: false }),
  getBrowserWasmSttClient: () => ({ isReady: () => false }),
  getWasmModelCacheStatus: async () => null,
  SHERPA_WASM_MODEL_BYTES: 34_000_000,
}));

const owner = "11111111-1111-4111-8111-111111111111";
const bookId = "22222222-2222-4222-8222-222222222222";
const pageId = "33333333-3333-4333-8333-333333333333";
const revision = "44444444-4444-4444-8444-444444444444";
const page = {
  page_id: pageId,
  page_number: 1,
  lifecycle_status: "ACTIVE" as const,
  current_verified_revision_id: revision,
  preview_url: "https://storage.example.test/old-original.webp",
};
const source = `/books/catalog/${bookId}/pages/${pageId}/image?revision_id=${revision}`;
const book = {
  id: bookId,
  title: "Vườn thử",
  author: null,
  visibility_scope: "PARENT_PRIVATE",
  lifecycle_status: "ACTIVE",
} as BookDetailDTO;
const child = {
  id: "55555555-5555-4555-8555-555555555555",
  parent_id: owner,
  grade: 2,
} as ChildProfileDTO;
function error(status: number) {
  return new ServiceError({
    status,
    code:
      status === 401
        ? "AUTH_REQUIRED"
        : status === 403
          ? "FORBIDDEN"
          : status === 404
            ? "RESOURCE_NOT_FOUND"
            : status === 409
              ? "CONTENT_INACTIVE"
              : "NETWORK_ERROR",
    message: "private raw message must not appear",
    request_id: "",
    retryable: status === 0 || status >= 500,
  });
}
const saved = () => ({
  userId: owner,
  bookId,
  pack: {
    pack_version: 2,
    book: {
      book_id: bookId,
      title: book.title,
      author: null,
      visibility_scope: "PARENT_PRIVATE",
      page_count: 1,
    },
    pages: [
      {
        page_id: pageId,
        page_number: 1,
        page_revision_id: revision,
        text: "Bé đọc",
        words: [
          { word_id: "w0", word_index: 0, text: "Bé" },
          { word_id: "w1", word_index: 1, text: "đọc" },
        ],
      },
    ],
  },
});
function renderPanel() {
  return render(
    <OfflinePackAndQrPanel
      userId={owner}
      book={book}
      pages={[page]}
      child={child}
      startPageId={null}
    />,
  );
}
describe("Reviewed page and quiet pack recovery", () => {
  beforeEach(() => {
    download.mockReset();
    getPack.mockReset();
    childDownload.mockReset();
    listChildPacks.mockReset();
    listChildPacks.mockResolvedValue([]);
    vi.stubGlobal("IntersectionObserver", undefined);
    window.localStorage.clear();
    getPack.mockResolvedValue(null);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });
  it("retries a visible thumbnail only on a deliberate tap after transient failure", async () => {
    const before = currentEdition(owner, bookId);
    const load = vi
      .spyOn(api, "fetchAuthenticatedBlobUrl")
      .mockRejectedValueOnce(error(503))
      .mockResolvedValueOnce("blob:reviewed-thumbnail");
    vi.spyOn(api, "revokePrivateBlobUrl").mockImplementation(() => {});
    const select = vi.fn();
    render(
      <BookPageThumbnail
        bookId={bookId}
        ownerId={owner}
        page={page}
        isSelected={false}
        onSelect={select}
      />,
    );
    await screen.findByText("Không tải được ảnh trang");
    expect(currentEdition(owner, bookId)).toBe(before);
    expect(load).toHaveBeenCalledTimes(1);
    fireEvent.click(
      screen.getByRole("button", { name: /Chọn trang 1.*Thử tải ảnh lại/ }),
    );
    await waitFor(() =>
      expect(screen.getByAltText("Ảnh xem trước trang 1")).toHaveAttribute(
        "src",
        "blob:reviewed-thumbnail",
      ),
    );
    expect(load.mock.calls.map(([url]) => url)).toEqual([source, source]);
    expect(select).toHaveBeenCalledOnce();
  });
  it.each([401, 403, 404, 409, 410, 200])(
    "does not retry or display a thumbnail after terminal review refusal %s",
    async (status) => {
      const load = vi
        .spyOn(api, "fetchAuthenticatedBlobUrl")
        .mockRejectedValue(error(status));
      render(
        <BookPageThumbnail
          bookId={bookId}
          ownerId={owner}
          page={page}
          isSelected={false}
          onSelect={vi.fn()}
        />,
      );
      await screen.findByText("Không tải được ảnh trang");
      expect(currentEdition(owner, bookId)).toMatch(/^held:/);
      expect(screen.queryByText("Thử tải ảnh lại")).not.toBeInTheDocument();
      fireEvent.click(screen.getByRole("button", { name: "Chọn trang 1" }));
      expect(load).toHaveBeenCalledTimes(1);
      expect(
        screen.queryByAltText("Ảnh xem trước trang 1"),
      ).not.toBeInTheDocument();
    },
  );
  it("offers an explicit retry after a transient pack failure, and claims ready only after durable download", async () => {
    download.mockRejectedValueOnce(error(503)).mockResolvedValueOnce(saved());
    renderPanel();
    fireEvent.click(await screen.findByTestId("download-offline-pack-btn"));
    expect(await screen.findByRole("alert")).toBeVisible();
    expect(
      screen.queryByText("private raw message must not appear"),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByTestId("open-offline-reader-btn"),
    ).not.toBeInTheDocument();
    expect(download).toHaveBeenCalledWith(
      owner,
      bookId,
      expect.objectContaining({ requireDurableStorage: true }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Thử lại" }));
    expect(await screen.findByTestId("open-offline-reader-btn")).toBeVisible();
    expect(screen.getByText("Đã lưu (1 trang)")).toBeVisible();
    expect(download).toHaveBeenCalledTimes(2);
  });
  it.each([
    [401, /đăng nhập lại/i],
    [403, /không có quyền/i],
    [404, /Không tìm thấy/i],
    [409, /xác minh/i],
    [200, /xác minh/i],
  ] as const)(
    "distinguishes pack access or review refusal %s from a network error",
    async (status, phrase) => {
      download.mockRejectedValueOnce(error(status));
      renderPanel();
      fireEvent.click(await screen.findByTestId("download-offline-pack-btn"));
      expect(await screen.findByRole("alert")).toHaveTextContent(phrase);
      expect(
        screen.queryByTestId("open-offline-reader-btn"),
      ).not.toBeInTheDocument();
      expect(
        screen.queryByText("private raw message must not appear"),
      ).not.toBeInTheDocument();
      expect(download).toHaveBeenCalledTimes(1);
    },
  );
  it("separates the child-specific full pack from book-wide text-only quiet reading and requires persistence on the child download", async () => {
    childDownload.mockRejectedValueOnce(error(503));
    render(
      <>
        <OfflinePackControls
          parentAccountId={owner}
          childProfileId={child.id}
          child={child}
          bookId={bookId}
          estimatedPageCount={1}
        />
        <OfflinePackAndQrPanel
          userId={owner}
          book={book}
          pages={[page]}
          child={child}
          startPageId={null}
        />
      </>,
    );
    expect(
      screen.getByText("Luyện đọc ngoại tuyến theo hồ sơ bé"),
    ).toBeVisible();
    expect(screen.getByText("Đọc văn bản ngoại tuyến")).toBeVisible();
    expect(screen.getByText(/không tải ảnh hay âm thanh/i)).toBeVisible();
    fireEvent.click(screen.getByTestId("offline-pack-download-btn"));
    expect(await screen.findByRole("alert")).toBeVisible();
    expect(childDownload).toHaveBeenCalledWith(
      expect.objectContaining({
        parentAccountId: owner,
        childProfileId: child.id,
        bookId,
        requireDurableStorage: true,
      }),
    );
    expect(listChildPacks).toHaveBeenCalledWith(
      owner,
      child.id,
      expect.objectContaining({ requireDurableStorage: true }),
    );
    expect(download).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Thử lại" })).toBeVisible();
    expect(
      screen.queryByTestId("offline-pack-open-reader-btn"),
    ).not.toBeInTheDocument();
  });
  it("never shows a ready badge after device storage failure on either card", async () => {
    childDownload.mockRejectedValueOnce(new OfflinePackStorageError());
    download.mockRejectedValueOnce(new OfflinePackStorageError());
    render(
      <>
        <OfflinePackControls
          parentAccountId={owner}
          childProfileId={child.id}
          child={child}
          bookId={bookId}
          estimatedPageCount={1}
        />
        <OfflinePackAndQrPanel
          userId={owner}
          book={book}
          pages={[page]}
          child={child}
          startPageId={null}
        />
      </>,
    );
    fireEvent.click(screen.getByTestId("offline-pack-download-btn"));
    fireEvent.click(screen.getByTestId("download-offline-pack-btn"));
    await waitFor(() => expect(screen.getAllByRole("alert")).toHaveLength(2));
    for (const message of screen.getAllByRole("alert"))
      expect(message).toHaveTextContent(/Thiết bị chưa lưu được/i);
    expect(
      screen.queryByTestId("open-offline-reader-btn"),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByTestId("offline-pack-open-reader-btn"),
    ).not.toBeInTheDocument();
    expect(screen.queryByText("Đã tải ngoại tuyến")).not.toBeInTheDocument();
    expect(screen.getAllByRole("button", { name: "Thử lại" })).toHaveLength(2);
  });
});
