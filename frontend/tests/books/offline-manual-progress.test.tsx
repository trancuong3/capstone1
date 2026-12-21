import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { OfflinePackAndQrPanel } from "@/components/books/offline-pack-and-qr-panel";
import type { BookDetailDTO } from "@/types/book";
import type { ChildProfileDTO } from "@/types/child";

const { enqueue, sync, stop } = vi.hoisted(() => ({
  enqueue: vi.fn(),
  sync: vi.fn(),
  stop: vi.fn(),
}));

vi.mock("@/components/reading/voice-engine-badge", () => ({
  VoiceEngineBadge: () => null,
}));
vi.mock("@/hooks/use-speech-player", () => ({
  useSpeechPlayer: () => ({ stop }),
}));
vi.mock("@/lib/offline/offline-reading-pack", () => ({
  enqueueOfflineReadingSession: enqueue,
  syncPendingOfflineSessions: sync,
  subscribeOfflinePackChanges: () => () => {},
  listPendingOfflineSessions: async () => [],
  getStoredOfflineReadingPack: async () => ({
    userId: "parent",
    bookId: "book",
    pack: {
      pack_version: 2,
      book: {
        book_id: "book",
        title: "Sách thử",
        visibility_scope: "CATALOG",
        page_count: 3,
      },
      pages: [
        ["Mùa", "xuân"],
        ["Bé", "đọc"],
        ["Chưa", "xem"],
      ].map((text, i) => ({
        page_number: i + 1,
        page_id: "p" + i,
        page_revision_id: "r" + i,
        text: text.join(" "),
        words: text.map((word, j) => ({
          word_id: "w" + i + j,
          word_index: j,
          text: word,
        })),
      })),
    },
  }),
}));

const approvedPages = [0, 1, 2].map((index) => ({
  page_id: "p" + index,
  current_verified_revision_id: "r" + index,
  lifecycle_status: "ACTIVE" as const,
}));
const panelProps = {
  userId: "parent",
  book: {
    id: "book",
    title: "Sách thử",
    lifecycle_status: "ACTIVE",
  } as BookDetailDTO,
  child: { id: "child", parent_id: "parent" } as ChildProfileDTO,
  startPageId: null,
  pages: approvedPages,
};

async function openReader() {
  const user = userEvent.setup();
  render(<OfflinePackAndQrPanel {...panelProps} />);
  await user.click(await screen.findByTestId("open-offline-reader-btn"));
  const reader = within(screen.getByRole("dialog"));
  return {
    user,
    reader,
    save: reader.getByTestId("finish-offline-session-btn"),
  };
}

describe("Manual offline reading progress", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    enqueue.mockResolvedValue({});
    sync.mockResolvedValue({ syncedCount: 1, failedCount: 0 });
  });

  it.each([
    { userId: "another-parent" },
    { pages: approvedPages.slice(1) },
    {
      pages: approvedPages.map((page) => ({
        ...page,
        current_verified_revision_id: "new",
      })),
    },
    { book: { ...panelProps.book, title: "Đã đổi tên" } },
    {
      book: { ...panelProps.book, visibility_scope: "PARENT_PRIVATE" as const },
    },
  ])(
    "withdraws the text and stops audio when the active copy is no longer authorized",
    async (change) => {
      const view = render(<OfflinePackAndQrPanel {...panelProps} />);
      await userEvent.click(
        await screen.findByTestId("open-offline-reader-btn"),
      );
      expect(screen.getByText("Mùa")).toBeVisible();
      stop.mockClear();
      view.rerender(<OfflinePackAndQrPanel {...panelProps} {...change} />);
      expect(screen.queryByText("Mùa")).toBeNull();
      expect(screen.queryByTestId("open-offline-reader-btn")).toBeNull();
      expect(stop).toHaveBeenCalled();
    },
  );

  it("ignores untouched pages and never turns manual marks into speech or retry events", async () => {
    const { user, reader, save } = await openReader();
    expect(save).toBeDisabled();
    expect(reader.getByText(/không chấm giọng đọc/)).toBeVisible();
    await user.click(save);
    expect(enqueue).not.toHaveBeenCalled();
    await user.click(reader.getByText("Mùa"));
    await user.click(reader.getByText("Mùa"));
    await user.click(reader.getByText("Trang tiếp"));
    await user.click(reader.getByText("đọc"));
    await user.click(reader.getByText("Bé"));
    await user.click(save);
    expect(enqueue).toHaveBeenCalledOnce();
    const [actor, session] = enqueue.mock.calls[0];
    expect(actor).toBe("parent");
    expect(session.events).toBeUndefined();
    expect(session.pages).toEqual([
      {
        page_id: "p0",
        page_revision_id: "r0",
        completed: false,
        started_at: expect.any(String),
        completed_at: null,
      },
      {
        page_id: "p1",
        page_revision_id: "r1",
        completed: true,
        started_at: expect.any(String),
        completed_at: expect.any(String),
      },
    ]);
    expect(session.pages[1].completed_at >= session.pages[1].started_at).toBe(
      true,
    );
    expect(session.requireDurableStorage).toBe(true);
  });

  it("keeps marks on local storage failure and does not enqueue twice while saving", async () => {
    const { user, reader, save } = await openReader();
    enqueue.mockRejectedValueOnce(new Error("quota"));
    await user.click(reader.getByText("Mùa"));
    await user.click(save);
    expect(await reader.findByRole("alert")).toBeVisible();
    expect(reader.getByText("Mùa")).toHaveAttribute("aria-pressed", "true");
    expect(sync).not.toHaveBeenCalled();
    let resolveSave!: () => void;
    enqueue.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          resolveSave = resolve;
        }),
    );
    fireEvent.click(save);
    fireEvent.click(save);
    expect(save).toBeDisabled();
    expect(enqueue).toHaveBeenCalledTimes(2);
    expect(enqueue.mock.calls[1][1].pages).toEqual(
      enqueue.mock.calls[0][1].pages,
    );
    sync.mockRejectedValueOnce(new Error("network"));
    await act(async () => resolveSave());
    await waitFor(() =>
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument(),
    );
    expect(
      await screen.findByText(/Đã lưu phiên đọc trên thiết bị/),
    ).toBeVisible();
  });
});
