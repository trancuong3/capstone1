import {
  act,
  cleanup,
  render,
  screen,
  fireEvent,
  waitFor,
} from "@testing-library/react";
import { parentRecordingFixture } from "@/test/fixtures/parent-recording";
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
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("Reading passport independent data readiness", () => {
  async function newTake() {
    const rig = parentRecordingFixture();
    getPassport.mockImplementation(async (id: string) => passport(id, 2));
    getNote.mockResolvedValue(null);
    const ui = render(
      <ReadingPassportPanel childId="child-a" childAlias="Bé A" />,
    );
    const record = await screen.findByTestId("record-parent-encouragement-btn");
    return { ui, rig, record };
  }

  it.each(["button", "timeout"])(
    "parent voice stays local after stop by %s until an explicit send",
    async (end) => {
      const { record, rig } = await newTake();
      vi.useFakeTimers();
      await act(async () => {
        fireEvent.click(record);
      });
      if (end === "button")
        await act(async () => {
          fireEvent.click(record);
        });
      else await act(async () => vi.advanceTimersByTimeAsync(9600));
      expect(upload).not.toHaveBeenCalled();
      expect(rig.stopTrack).toHaveBeenCalledOnce();
      expect(screen.getByTestId("parent-voice-preview")).toHaveAttribute(
        "src",
        "blob:local-preview",
      );
      const send = screen.getByRole("button", { name: /Xác nhận gửi.*Bé A/u });
      upload.mockReturnValueOnce(new Promise(() => {}));
      await act(async () => {
        fireEvent.click(send);
        fireEvent.click(send);
      });
      expect(upload).toHaveBeenCalledExactlyOnceWith(
        "child-a",
        expect.objectContaining({ blob: expect.any(Blob) }),
        expect.any(AbortSignal),
      );
      expect((upload.mock.calls[0][1].blob as Blob).size).toBeGreaterThan(0);
    },
  );

  it.each(["child", "record", "hidden"] as const)(
    "does not play a late private clip after %s",
    async (action) => {
      getNote.mockResolvedValueOnce({ child_id: "child-a", id: "old-note" });
      const { record, ui, rig } = await newTake();
      const pending = Promise.withResolvers<Blob>();
      getAudio.mockReturnValueOnce(pending.promise);
      const play = vi.fn(async () => {});
      vi.stubGlobal(
        "Audio",
        class {
          play = play;
          pause = vi.fn();
        },
      );
      fireEvent.click(screen.getByTestId("play-parent-encouragement-btn"));
      expect(getAudio).toHaveBeenCalledOnce();
      if (action === "child")
        ui.rerender(
          <ReadingPassportPanel childId="child-b" childAlias="Bé B" />,
        );
      else if (action === "hidden") fireEvent(window, new Event("pagehide"));
      else
        await act(async () => {
          fireEvent.click(record);
        });
      await act(async () => pending.resolve(new Blob(["fixture"])));
      expect(play).not.toHaveBeenCalled();
      expect(rig.urls.create).not.toHaveBeenCalled();
      if (action === "record")
        expect(
          screen.queryByTestId("play-parent-encouragement-btn"),
        ).toBeNull();
      expect(upload).not.toHaveBeenCalled();
    },
  );
  it("parent voice can be discarded locally without replacing a saved encouragement", async () => {
    const { record, rig } = await newTake();
    await act(async () => {
      fireEvent.click(record);
    });
    await act(async () => {
      fireEvent.click(record);
    });
    fireEvent.click(screen.getByRole("button", { name: /Bỏ bản thu/u }));
    expect(rig.urls.revoke).toHaveBeenCalledWith("blob:local-preview");
    expect(upload).not.toHaveBeenCalled();
    expect(remove).not.toHaveBeenCalled();
    expect(
      screen.queryByTestId("parent-voice-preview"),
    ).not.toBeInTheDocument();
  });

  it("stops recording if the tab becomes hidden, without sending a partial note", async () => {
    const { record, rig } = await newTake();
    await act(async () => {
      fireEvent.click(record);
    });
    const visibility = vi
      .spyOn(document, "hidden", "get")
      .mockReturnValue(true);
    try {
      fireEvent(document, new Event("visibilitychange"));
      expect(rig.stopTrack).toHaveBeenCalledOnce();
      expect(upload).not.toHaveBeenCalled();
      expect(screen.queryByTestId("parent-voice-preview")).toBeNull();
    } finally {
      visibility.mockRestore();
    }
  });
  it("keeps a failed note private, retries only on confirmation and cancels when changing child", async () => {
    const { ui, record, rig } = await newTake();
    await act(async () => {
      fireEvent.click(record);
    });
    await act(async () => {
      fireEvent.click(record);
    });
    const send = screen.getByRole("button", { name: /Xác nhận gửi.*Bé A/u });
    upload
      .mockRejectedValueOnce(new Error("offline"))
      .mockReturnValueOnce(new Promise(() => {}));
    await act(async () => {
      fireEvent.click(send);
    });
    expect(upload).toHaveBeenCalledOnce();
    expect(screen.getByTestId("parent-voice-preview")).toBeInTheDocument();
    await act(async () => {
      fireEvent.click(send);
    });
    expect(upload).toHaveBeenCalledTimes(2);
    const signal = upload.mock.calls[1][2] as AbortSignal;
    expect(signal.aborted).toBe(false);
    ui.rerender(<ReadingPassportPanel childId="child-b" childAlias="Bé B" />);
    expect(signal.aborted).toBe(true);
    expect(rig.urls.revoke).toHaveBeenCalledWith("blob:local-preview");
  });
  it("parent voice loses the draft when the child changes and releases a late permission", async () => {
    const { ui, record, rig } = await newTake();
    let open!: (s: MediaStream) => void;
    rig.open.mockReturnValueOnce(
      new Promise((resolve) => {
        open = resolve;
      }),
    );
    fireEvent.click(record);
    ui.rerender(<ReadingPassportPanel childId="child-b" childAlias="Bé B" />);
    await act(async () => open(rig.stream));
    await waitFor(() => expect(rig.stopTrack).toHaveBeenCalledOnce());
    expect(
      screen.queryByTestId("parent-voice-preview"),
    ).not.toBeInTheDocument();
    expect(upload).not.toHaveBeenCalled();
  });

  it("parent voice cannot reuse a draft after a profile switch", async () => {
    const { ui, record, rig } = await newTake();
    await act(async () => {
      fireEvent.click(record);
    });
    await act(async () => {
      fireEvent.click(record);
    });
    expect(screen.getByTestId("parent-voice-preview")).toBeVisible();
    ui.rerender(<ReadingPassportPanel childId="child-b" childAlias="Bé B" />);
    await screen.findByTestId("record-parent-encouragement-btn");
    expect(
      screen.queryByTestId("parent-voice-preview"),
    ).not.toBeInTheDocument();
    expect(rig.urls.revoke).toHaveBeenCalledWith("blob:local-preview");
    expect(upload).not.toHaveBeenCalled();
  });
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
