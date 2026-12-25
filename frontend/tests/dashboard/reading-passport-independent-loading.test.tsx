import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ReadingPassportPanel } from "@/components/dashboard/reading-passport-panel";
import type {
  ParentEncouragementNoteDTO,
  ReadingPassportDTO,
} from "@/lib/api/family-pedagogy-service";

const { getPassport, getNote, upload, getAudio, remove } = vi.hoisted(() => ({
  getPassport: vi.fn(),
  getNote: vi.fn(),
  upload: vi.fn(),
  getAudio: vi.fn(),
  remove: vi.fn(),
}));
vi.mock("@/lib/api/family-pedagogy-service", () => ({
  createFamilyPedagogyService: () => ({
    getReadingPassport: getPassport,
    getEncouragementNote: getNote,
    uploadEncouragementNote: upload,
    fetchEncouragementAudioBlob: getAudio,
    deleteEncouragementNote: remove,
  }),
}));

function passport(childId: string, count: number): ReadingPassportDTO {
  return {
    child_id: childId,
    child_alias: "Bé thử",
    streak_days: 0,
    best_goal_streak_cycles: 0,
    completed_sessions: 0,
    books_explored: 0,
    mastered_difficult_words: 0,
    comprehension_correct: 0,
    unlocked_stamps_count: count,
    total_stamps_count: 6,
    stamps: [],
    gentle_message_vi: "Mẫu hộ chiếu kiểm thử",
    has_parent_encouragement: false,
  };
}
beforeEach(() => vi.clearAllMocks());
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("Reading passport independent data readiness", () => {
  it("shows confirmed stamps before an unrelated encouragement-note request settles", async () => {
    let resolveNote!: (note: ParentEncouragementNoteDTO | null) => void;
    getPassport.mockResolvedValueOnce(passport("child-a", 2));
    getNote.mockReturnValueOnce(
      new Promise<ParentEncouragementNoteDTO | null>((resolve) => {
        resolveNote = resolve;
      }),
    );
    const mic = vi.fn();
    vi.stubGlobal(
      "navigator",
      Object.assign(Object.create(navigator), {
        mediaDevices: { getUserMedia: mic },
      }),
    );
    render(<ReadingPassportPanel childId="child-a" childAlias="Bé thử" />);
    await act(async () => {});
    expect(screen.getByText("Hộ chiếu đọc sách · 2/6 con dấu")).toBeVisible();
    expect(
      screen.queryByTestId("play-parent-encouragement-btn"),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByTestId("record-parent-encouragement-btn"),
    ).not.toBeInTheDocument();
    await act(async () => resolveNote(null));
    expect(screen.getByText("Hộ chiếu đọc sách · 2/6 con dấu")).toBeVisible();
    expect(screen.getByTestId("record-parent-encouragement-btn")).toBeVisible();
    expect(mic).not.toHaveBeenCalled();
    expect(upload).not.toHaveBeenCalled();
    expect(getAudio).not.toHaveBeenCalled();
    expect(remove).not.toHaveBeenCalled();
  });

  it("keeps the confirmed stamp count when the note fails and does not offer unconfirmed recording controls", async () => {
    getPassport.mockResolvedValueOnce(passport("child-a", 0));
    getNote.mockRejectedValueOnce(new Error("synthetic unavailable"));
    render(<ReadingPassportPanel childId="child-a" childAlias="Bé thử" />);
    expect(
      await screen.findByText("Hộ chiếu đọc sách · 0/6 con dấu"),
    ).toBeVisible();
    expect(screen.getByTestId("encouragement-note-state")).toHaveTextContent(
      "Không thể tải thông tin",
    );
    expect(
      screen.queryByTestId("play-parent-encouragement-btn"),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByTestId("record-parent-encouragement-btn"),
    ).not.toBeInTheDocument();
  });

  it("ignores both old-child responses after switching, without requiring a microphone", async () => {
    let resolveOldPassport!: (value: ReadingPassportDTO) => void;
    let resolveOldNote!: (value: ParentEncouragementNoteDTO | null) => void;
    getPassport
      .mockReturnValueOnce(
        new Promise((resolve) => {
          resolveOldPassport = resolve;
        }),
      )
      .mockResolvedValueOnce(passport("child-b", 1));
    getNote
      .mockReturnValueOnce(
        new Promise((resolve) => {
          resolveOldNote = resolve;
        }),
      )
      .mockResolvedValueOnce(null);
    const { rerender } = render(
      <ReadingPassportPanel
        childId="child-a"
        childAlias="Bé A"
        allowParentRecording={false}
      />,
    );
    rerender(
      <ReadingPassportPanel
        childId="child-b"
        childAlias="Bé B"
        allowParentRecording={false}
      />,
    );
    expect(
      await screen.findByText("Hộ chiếu đọc sách · 1/6 con dấu"),
    ).toBeVisible();
    await act(async () => {
      resolveOldPassport(passport("child-a", 5));
      resolveOldNote({
        child_id: "child-a",
        id: "note-a",
        title: "note",
        mime_type: "audio/webm",
        size_bytes: 10,
        duration_ms: 100,
        audio_stream_path: "/mock",
        signed_audio_url: null,
        created_at: "2026-12-01",
      });
    });
    expect(screen.getByText("Hộ chiếu đọc sách · 1/6 con dấu")).toBeVisible();
    expect(
      screen.queryByText("Hộ chiếu đọc sách · 5/6 con dấu"),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByTestId("play-parent-encouragement-btn"),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByTestId("record-parent-encouragement-btn"),
    ).not.toBeInTheDocument();
    expect(getAudio).not.toHaveBeenCalled();
    expect(upload).not.toHaveBeenCalled();
  });

  it("never shows a zero passport count for a rejected passport read", async () => {
    getPassport.mockRejectedValueOnce(new Error("synthetic unavailable"));
    getNote.mockResolvedValueOnce(null);
    render(
      <ReadingPassportPanel
        childId="child-a"
        childAlias="Bé thử"
        allowParentRecording={false}
      />,
    );
    expect(await screen.findByText("Không thể tải thông tin")).toBeVisible();
    expect(
      screen.queryByText("Hộ chiếu đọc sách · 0/6 con dấu"),
    ).not.toBeInTheDocument();
  });
});
