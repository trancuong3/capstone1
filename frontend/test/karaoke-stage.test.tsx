import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { allowFixtureSpeechUpload } from "@/test/fixtures/speech-upload-policy";
import { ServiceError } from "@/lib/api/service-error";
import { KaraokePlayer } from "@/components/karaoke/karaoke-player";
import { KaraokeStage } from "@/components/karaoke/karaoke-stage";
import { useKaraokePlayer } from "@/hooks/use-karaoke-player";
import { previewDetail, syllableLyrics } from "@/test/karaoke-fixtures";
import {
  delayDeviceRecognition,
  mockReadyDeviceTranscription,
} from "@/test/fixtures/on-device-transcription";
import { installSyntheticSpeechInput } from "@/test/fixtures/synthetic-speech-input";

const audios: StageAudio[] = [];
class StageAudio extends EventTarget {
  src = "";
  preload = "";
  volume = 1;
  muted = false;
  currentTime = 0;
  duration = 20;
  paused = true;
  ended = false;
  playbackRate = 1;
  preservesPitch = true;
  play = vi.fn(async () => {
    this.paused = false;
    this.ended = false;
    this.dispatchEvent(new Event("playing"));
  });
  pause = vi.fn(() => {
    if (!this.paused) {
      this.paused = true;
      this.dispatchEvent(new Event("pause"));
    }
  });
  load = vi.fn();
  removeAttribute(name: string) {
    if (name === "src") this.src = "";
  }
  constructor() {
    super();
    audios.push(this);
  }
}
beforeEach(() => {
  audios.length = 0;
  vi.useFakeTimers();
  vi.stubGlobal("Audio", StageAudio);
  vi.stubGlobal("requestAnimationFrame", () => 1);
  vi.stubGlobal("cancelAnimationFrame", vi.fn());
});
afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});
function stage(
  audioRole?: "VOCAL_GUIDE" | "INSTRUMENTAL" | null,
  openMore = true,
  durationMs = 20000,
) {
  const source = {
    ...previewDetail(),
    duration_ms: durationMs,
    audio_role: audioRole,
    lyrics: syllableLyrics(),
    author:
      "Alexander Blu · CC BY 4.0 https://creativecommons.org/licenses/by/4.0/",
  };
  const result = render(
    <KaraokePlayer
      source={source}
      presentation="child"
      childAlias="Bé Tú"
      label="Hát cùng bé"
      onReload={vi.fn()}
    />,
  );
  audios[0].duration = durationMs / 1000;
  act(() => audios[0].dispatchEvent(new Event("loadedmetadata")));
  if (openMore)
    fireEvent.click(screen.getByText("Luyện thêm", { exact: true }));
  return result;
}
async function finishPreparation() {
  await act(async () => {
    vi.advanceTimersByTime(3000);
  });
}

describe("child karaoke stage", () => {
  it("guides a rhythm-only attempt with too few taps without asking for microphone access", async () => {
    stage();
    clickButton("Gõ nhịp theo bài hát");
    clickButton("Bắt đầu hát");
    await finishPreparation();
    clickButton("Kết thúc & chấm điểm");
    const summary = screen.getByTestId("karaoke-musical-summary");
    expect(summary).toHaveTextContent("Chấm gõ nhịp theo bài hát");
    expect(summary).toHaveTextContent(/nhấn nút Gõ nhịp/);
    expect(summary).not.toHaveTextContent(/micro|tín hiệu giọng hát/i);
  });

  it("returns to the same rhythm results after practising a slow passage", async () => {
    stage();
    clickButton("Gõ nhịp theo bài hát");
    clickButton("Bắt đầu hát");
    await finishPreparation();
    for (const seconds of [1.12, 1.94]) {
      act(() => {
        audios[0].currentTime = seconds;
        audios[0].dispatchEvent(new Event("timeupdate"));
      });
      clickButton("Gõ nhịp theo bài hát (Phím Cách)");
    }
    clickButton("Kết thúc & chấm điểm");
    const summary = screen.getByTestId("karaoke-musical-summary");
    expect(summary).toHaveTextContent("Nhịp điệu");
    const resultText = summary.textContent;
    fireEvent.click(screen.getByTestId("karaoke-practice-weakest-btn"));
    await finishPreparation();
    clickButton("Về kết quả bài hát");
    expect(screen.getByTestId("karaoke-musical-summary").textContent).toBe(
      resultText,
    );
    expect(
      screen.getByRole("button", { name: "Gõ nhịp theo bài hát" }),
    ).toHaveAttribute("aria-pressed", "true");
  });

  it("keeps essentials visible with practice controls folded by default", () => {
    stage(undefined, false);
    expect(screen.getByRole("button", { name: "Bắt đầu hát" })).toBeVisible();
    expect(
      screen.getByRole("button", { name: "Hát có chấm điểm" }),
    ).toBeVisible();
    expect(screen.getByTestId("karaoke-autopilot-toggle")).not.toBeVisible();
    fireEvent.click(screen.getByText("Luyện thêm", { exact: true }));
    expect(screen.getByRole("combobox", { name: "Tốc độ hát" })).toBeVisible();
    expect(
      screen.getByRole("button", { name: "Tăng tông 1 bán âm" }),
    ).toBeVisible();
    expect(
      screen.queryByTestId("karaoke-pitch-highway"),
    ).not.toBeInTheDocument();
    expect(screen.getByTestId("karaoke-autopilot-toggle")).toBeVisible();
  });
  it("sounds 3, 2, 1 and a distinct start cue, and stops sound on cancel or unmount", async () => {
    const contexts: {
      frequencies: number[];
      close: ReturnType<typeof vi.fn>;
    }[] = [];
    class CueContext {
      currentTime = 0;
      state = "running";
      destination = {};
      frequencies: number[] = [];
      resume = vi.fn(async () => {});
      close = vi.fn(async () => {
        this.state = "closed";
      });
      createOscillator = () => ({
        frequency: {
          setValueAtTime: (hz: number) => this.frequencies.push(hz),
        },
        connect: vi.fn(),
        start: vi.fn(),
        stop: vi.fn(),
        onended: null,
      });
      createGain = () => ({
        gain: { setValueAtTime: vi.fn(), linearRampToValueAtTime: vi.fn() },
        connect: vi.fn(),
      });
      constructor() {
        contexts.push(this);
      }
    }
    vi.stubGlobal("AudioContext", CueContext);
    const view = stage();
    expect(contexts).toHaveLength(0);
    fireEvent.click(screen.getByRole("button", { name: "Bắt đầu hát" }));
    expect(contexts[0].frequencies).toHaveLength(1);
    act(() => vi.advanceTimersByTime(2000));
    expect(contexts[0].frequencies).toHaveLength(3);
    await act(async () => {
      vi.advanceTimersByTime(1000);
    });
    const [three, two, one, go] = contexts[0].frequencies;
    expect([two, one]).toEqual([three, three]);
    expect(go).toBeGreaterThan(three);
    fireEvent.click(screen.getByRole("button", { name: "Hát lại câu này" }));
    expect(contexts[0].close).toHaveBeenCalledOnce();
    fireEvent.click(screen.getByRole("button", { name: "Hủy chuẩn bị" }));
    expect(contexts[1].close).toHaveBeenCalledOnce();
    const count = contexts[1].frequencies.length;
    await finishPreparation();
    expect(contexts[1].frequencies).toHaveLength(count);
    fireEvent.click(screen.getByRole("button", { name: "Hát lại câu này" }));
    view.unmount();
    expect(contexts.at(-1)!.close).toHaveBeenCalledOnce();
  });
  it("waits for a gesture, counts in without moving lyrics, and cancels preparation", async () => {
    stage();
    const audio = audios[0];
    expect(audio.play).not.toHaveBeenCalled();
    expect(screen.getByTestId("karaoke-cue")).toHaveTextContent(
      "Bấm Bắt đầu hát",
    );
    expect(screen.queryByTestId("karaoke-countdown")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Bắt đầu hát" }));
    expect(screen.getByTestId("karaoke-countdown")).toHaveTextContent("3");
    act(() => vi.advanceTimersByTime(1000));
    expect(screen.getByTestId("karaoke-countdown")).toHaveTextContent("2");
    act(() => vi.advanceTimersByTime(1000));
    expect(audio.play).not.toHaveBeenCalled();
    expect(audio.currentTime).toBe(0);
    expect(screen.getByTestId("karaoke-countdown")).toHaveTextContent("1");
    fireEvent.click(screen.getByRole("button", { name: "Hủy chuẩn bị" }));
    expect(screen.queryByTestId("karaoke-countdown")).toBeNull();
    await finishPreparation();
    expect(audio.play).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Bắt đầu hát" }));
    await finishPreparation();
    expect(audio.play).toHaveBeenCalledOnce();
    expect(screen.queryByTestId("karaoke-countdown")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Tạm dừng" }));
    fireEvent.click(screen.getByRole("button", { name: "Hát tiếp" }));
    await act(async () => {});
    expect(audio.play).toHaveBeenCalledTimes(2);
  });
  it("cancels a pending start on Android background and waits for a new gesture", async () => {
    stage();
    const audio = audios[0];
    clickButton("Bắt đầu hát");
    expect(screen.getByTestId("karaoke-countdown")).toHaveTextContent("3");
    act(() => document.dispatchEvent(new Event("viread:android-background")));
    expect(screen.queryByTestId("karaoke-countdown")).toBeNull();
    await finishPreparation();
    expect(audio.play).not.toHaveBeenCalled();
    clickButton("Bắt đầu hát");
    await finishPreparation();
    expect(audio.play).toHaveBeenCalledOnce();
  });

  it.each([
    ["retries with the same attempt after a storage failure", false, false],
    ["keeps the result visible after a publication conflict", true, false],
    ["saves and retries without randomUUID on older WebViews", false, true],
  ] as const)("%s", async (_, conflict, fallback) => {
    if (fallback) {
      vi.stubGlobal("crypto", {
        getRandomValues: globalThis.crypto.getRandomValues.bind(
          globalThis.crypto,
        ),
      });
    }
    const save = vi.fn().mockResolvedValue({ persisted: true });
    if (conflict) {
      save.mockRejectedValueOnce(
        new ServiceError({
          code: "VALIDATION_ERROR",
          status: 409,
          message: "Song version changed",
          request_id: "test",
          retryable: false,
        }),
      );
    } else {
      save.mockResolvedValueOnce({ persisted: false });
    }
    const source = { ...previewDetail(), lyrics: syllableLyrics() };
    function SaveStage() {
      const player = useKaraokePlayer(
        source.audio_url,
        source.duration_ms,
        source.audio_url_expires_at,
      );
      return (
        <KaraokeStage
          source={source}
          player={player}
          childAlias="Bé Tú"
          label="Hát cùng bé"
          onSavePracticeSession={save}
        />
      );
    }
    render(<SaveStage />);
    act(() => audios[0].dispatchEvent(new Event("loadedmetadata")));
    fireEvent.click(screen.getByText("Luyện thêm", { exact: true }));
    clickButton("Gõ nhịp theo bài hát");
    clickButton("Bắt đầu hát");
    await finishPreparation();
    clickButton("Kết thúc & chấm điểm");
    await act(async () => {});
    expect(save).toHaveBeenCalledTimes(1);
    expect(save.mock.calls[0][1].attemptId).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
    );
    expect(screen.getByText(/Kết quả vẫn ở đây/)).toBeVisible();
    if (conflict) {
      expect(screen.queryByRole("button", { name: "Thử lưu lại" })).toBeNull();
      return;
    }

    clickButton("Thử lưu lại");
    await act(async () => {});
    expect(save).toHaveBeenCalledTimes(2);
    expect(save.mock.calls[1]).toEqual(save.mock.calls[0]);
    expect(screen.getByText("Đã lưu kết quả.")).toBeVisible();
  });

  it("never starts a pending countdown after leaving the stage", async () => {
    const { unmount } = stage();
    const audio = audios[0];
    fireEvent.click(screen.getByRole("button", { name: "Bắt đầu hát" }));
    unmount();
    await finishPreparation();
    expect(audio.play).not.toHaveBeenCalled();
    expect(audio.src).toBe("");
  });
  it("follows the audio clock across notes, buffering and seeking; slows native audio", async () => {
    const { container } = stage();
    const audio = audios[0];
    fireEvent.change(screen.getByRole("combobox", { name: "Tốc độ hát" }), {
      target: { value: "0.75" },
    });
    expect(audio.playbackRate).toBe(0.75);
    expect(audio.preservesPitch).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Bắt đầu hát" }));
    await finishPreparation();
    act(() => {
      audio.currentTime = 1.25;
      audio.dispatchEvent(new Event("timeupdate"));
    });
    expect(container.querySelector('[data-state="active"]')).toHaveStyle({
      "--karaoke-fill": "50%",
    });
    act(() => audio.dispatchEvent(new Event("stalled")));
    expect(screen.getByTestId("karaoke-cue")).toHaveTextContent("Câu đang hát");
    act(() => audio.dispatchEvent(new Event("waiting")));
    expect(screen.getByTestId("karaoke-cue")).toHaveTextContent(
      "Đang tải nhạc",
    );
    act(() => vi.advanceTimersByTime(10000));
    expect(container.querySelector('[data-state="active"]')).toHaveStyle({
      "--karaoke-fill": "50%",
    });
    fireEvent.change(screen.getByRole("slider", { name: "Vị trí phát" }), {
      target: { value: "1600" },
    });
    expect(container.querySelector('[data-state="active"]')).toBeNull();
  });
  it("prepares a selected line and resumes loops from the line start rather than the pause position", async () => {
    stage();
    const audio = audios[0];
    fireEvent.click(screen.getByText("Chọn câu để luyện"));
    fireEvent.click(
      screen.getByRole("button", { name: "Luyện câu 1: Bé hát, vui!" }),
    );
    await finishPreparation();
    expect(audio.currentTime).toBe(1);
    fireEvent.click(screen.getByRole("button", { name: "Lặp câu" }));
    await act(async () => {});
    act(() => {
      audio.currentTime = 2;
      audio.dispatchEvent(new Event("timeupdate"));
    });
    fireEvent.click(screen.getByRole("button", { name: "Tạm dừng" }));
    fireEvent.click(screen.getByRole("button", { name: "Hát tiếp" }));
    await act(async () => {});
    act(() => {
      audio.currentTime = 4.1;
      audio.dispatchEvent(new Event("timeupdate"));
    });
    expect(audio.currentTime).toBe(1);
    fireEvent.change(screen.getByRole("slider", { name: "Vị trí phát" }), {
      target: { value: "6000" },
    });
    expect(
      screen.queryByRole("button", { name: "Đang lặp câu" }),
    ).not.toBeInTheDocument();
  });
  it("offers a friendly finish and gesture-only replay, with attribution available in details", async () => {
    stage();
    const audio = audios[0];
    expect(
      screen.getByRole("heading", { name: "Bài hát của bé" }),
    ).toBeInTheDocument();
    fireEvent.click(screen.getByText("Âm lượng và thông tin bài hát"));
    expect(screen.getByText(/Alexander Blu/)).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Bắt đầu hát" }));
    await finishPreparation();
    act(() => {
      audio.currentTime = 20;
      audio.ended = true;
      audio.paused = true;
      audio.dispatchEvent(new Event("ended"));
    });
    expect(
      screen.getByRole("heading", { name: "Bé Tú đã hát xong rồi!" }),
    ).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Chọn bài khác" })).toHaveAttribute(
      "href",
      "/karaoke",
    );
    fireEvent.click(screen.getByRole("button", { name: "Hát lại bài này" }));
    expect(audio.play).toHaveBeenCalledOnce();
    await finishPreparation();
    expect(audio.play).toHaveBeenCalledTimes(2);
  });
  it("celebrates the native ending despite tolerated MP3 duration precision", () => {
    stage();
    const audio = audios[0];
    act(() => {
      audio.duration = 19.998;
      audio.currentTime = 19.998;
      audio.ended = true;
      audio.dispatchEvent(new Event("ended"));
    });
    expect(
      screen.getByRole("button", { name: "Hát lại bài này" }),
    ).toBeVisible();
    fireEvent.change(screen.getByRole("slider", { name: "Vị trí phát" }), {
      target: { value: "5000" },
    });
    expect(
      screen.queryByRole("button", { name: "Hát lại bài này" }),
    ).toBeNull();
  });
  it("has a keyboard-accessible enlarged fallback and Escape restores focus", async () => {
    stage();
    const root = screen.getByRole("region", { name: "Hát cùng bé" });
    const expand = screen.getByRole("button", { name: "Mở rộng màn hát" });
    fireEvent.click(expand);
    await act(async () => {});
    expect(
      screen.getByRole("button", { name: "Thu gọn màn hát" }),
    ).toHaveAttribute("aria-pressed", "true");
    fireEvent.keyDown(root, { key: "Escape" });
    expect(
      screen.getByRole("button", { name: "Mở rộng màn hát" }),
    ).toHaveFocus();
  });
});

// SpeechRecognition delivers permission, final results and end as independent
// events. Tests control the order, just as the browser can delay the last words.
function installRecognition() {
  allowFixtureSpeechUpload();
  return stubWebSpeech();
}
function stubWebSpeech() {
  const instances: Recognition[] = [];
  class Recognition {
    onspeechstart: (() => void) | null = null;
    onspeechend: (() => void) | null = null;
    onstart: (() => void) | null = null;
    onend: (() => void) | null = null;
    onerror: ((event: { error: string }) => void) | null = null;
    onresult: ((event: ReturnType<typeof finalResults>) => void) | null = null;
    start = vi.fn();
    stop = vi.fn();
    abort = vi.fn();
    constructor() {
      instances.push(this);
    }
  }
  vi.stubGlobal("SpeechRecognition", Recognition);
  return instances;
}
function finalResults(...phrases: string[]) {
  return {
    resultIndex: 0,
    results: phrases.map((transcript) => ({
      isFinal: true,
      0: { transcript, confidence: 0.99 },
    })),
  };
}
function clickButton(name: string) {
  fireEvent.click(screen.getByRole("button", { name }));
}
function phrase(
  capture: ReturnType<typeof installRecognition>[number],
  from: number,
  to: number,
) {
  audios[0].currentTime = from;
  capture.onspeechstart?.();
  audios[0].currentTime = to;
  capture.onspeechend?.();
  audios[0].dispatchEvent(new Event("timeupdate"));
}
function finishSong() {
  act(() => {
    const audio = audios[0];
    audio.currentTime = audio.duration;
    audio.ended = true;
    audio.paused = true;
    audio.dispatchEvent(new Event("ended"));
  });
}
async function scoredStage(audioRole?: "INSTRUMENTAL") {
  const recognizers = installRecognition();
  const view = stage(audioRole);
  clickButton("Hát có chấm điểm");
  clickButton("Bắt đầu hát");
  const probe = recognizers[0];
  expect(probe.start).toHaveBeenCalledOnce();
  expect(audios[0].play).not.toHaveBeenCalled();
  expect(screen.queryByTestId("karaoke-countdown")).toBeNull();
  await act(async () => probe.onstart?.());
  expect(screen.getByTestId("karaoke-countdown")).toHaveTextContent("3");
  await finishPreparation();
  expect(audios[0].play).toHaveBeenCalledOnce();
  const capture = recognizers[1];
  expect(capture.start).toHaveBeenCalledOnce();
  act(() => capture.onstart?.());
  return { view, recognizers, capture };
}

describe("child karaoke microphone lifecycle", () => {
  it.each(["INSTRUMENTAL", "VOCAL_GUIDE"] as const)(
    "offers free singing on %s while the local recognizer loads without opening the mic or starting the song",
    async (role) => {
      const mic = installSyntheticSpeechInput();
      mockReadyDeviceTranscription("");
      const model = delayDeviceRecognition();
      stage(role, false);
      clickButton("Hát có chấm điểm");
      clickButton("Bắt đầu hát");
      await act(() => vi.advanceTimersByTimeAsync(20_000));
      expect(mic.getUserMedia).not.toHaveBeenCalled();
      expect(audios[0].play).not.toHaveBeenCalled();
      expect(screen.queryByTestId("karaoke-countdown")).toBeNull();
      expect(screen.getByText(/Đang chuẩn bị chấm lời/)).toBeVisible();
      expect(screen.queryByText(/chờ quyền micro/)).toBeNull();
      expect(screen.queryByLabelText("Đang lắng nghe")).toBeNull();
      expect(
        screen.getByRole("button", { name: "Hủy chuẩn bị" }),
      ).toBeEnabled();
      clickButton("Hát tự do");
      await act(async () => {
        model.release();
        await vi.advanceTimersByTimeAsync(5_000);
      });
      expect(mic.getUserMedia).not.toHaveBeenCalled();
      expect(audios[0].play).not.toHaveBeenCalled();
      expect(screen.queryByText(/Đang chuẩn bị chấm lời/)).toBeNull();
      clickButton("Bắt đầu hát");
      await finishPreparation();
      expect(audios[0].play).toHaveBeenCalledOnce();
      expect(audios[0].muted).toBe(false);
      expect(mic.getUserMedia).not.toHaveBeenCalled();
    },
  );

  it("starts the countdown only after the device recognizer and mic are both ready", async () => {
    const mic = installSyntheticSpeechInput();
    mockReadyDeviceTranscription("");
    const model = delayDeviceRecognition();
    stage("INSTRUMENTAL", false);
    clickButton("Hát có chấm điểm");
    clickButton("Bắt đầu hát");
    await act(() => vi.advanceTimersByTimeAsync(19_000));
    expect(mic.getUserMedia).not.toHaveBeenCalled();
    await act(async () => {
      model.release();
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(mic.getUserMedia).toHaveBeenCalledOnce();
    expect(mic.tracks[0].stop).toHaveBeenCalledOnce();
    expect(audios[0].play).not.toHaveBeenCalled();
    expect(screen.getByTestId("karaoke-countdown")).toHaveTextContent("3");
    expect(screen.queryByText(/Đang chuẩn bị chấm lời/)).toBeNull();
    await act(() => vi.advanceTimersByTimeAsync(2_999));
    expect(audios[0].play).not.toHaveBeenCalled();
    await act(() => vi.advanceTimersByTimeAsync(1));
    expect(audios[0].play).not.toHaveBeenCalled();
    expect(mic.getUserMedia).toHaveBeenCalledTimes(2);
    expect(screen.queryByLabelText("Đang lắng nghe")).toBeNull();
    await act(async () => mic.feed(mic.inputs[0].onaudioprocess!));
    expect(audios[0].play).toHaveBeenCalledOnce();
    expect(screen.queryByLabelText("Đang lắng nghe")).toBeNull();
    await act(async () => mic.feed(mic.inputs[0].onaudioprocess!));
    expect(screen.getByLabelText("Đang lắng nghe")).toBeVisible();
  });

  it.each(["muted", "stalled", "muted-after-play"] as const)(
    "does not report live singing from a standby frame when the input is %s",
    async (fault) => {
      const mic = installSyntheticSpeechInput();
      const decode = mockReadyDeviceTranscription("Bé hát");
      stage("INSTRUMENTAL", false);
      clickButton("Hát có chấm điểm");
      clickButton("Bắt đầu hát");
      await act(() => vi.advanceTimersByTimeAsync(3_005));
      const feed = mic.inputs[0].onaudioprocess!;
      const track = mic.tracks[1];
      if (fault === "muted") Object.assign(track, { muted: true });
      await act(async () => mic.feed(feed));
      expect(audios[0].play).toHaveBeenCalledTimes(fault === "muted" ? 0 : 1);
      if (fault === "muted-after-play") {
        Object.assign(track, { muted: true });
        await act(async () => mic.feed(feed));
      }
      expect(screen.queryByLabelText("Đang lắng nghe")).toBeNull();
      await act(() => vi.advanceTimersByTimeAsync(16_000));
      expect(track.readyState).toBe("ended");
      expect(audios[0].paused).toBe(true);
      expect(decode).not.toHaveBeenCalled();
      expect(screen.queryByText(/^\d+\/100$/)).toBeNull();
      expect(screen.getByRole("button", { name: "Hát tự do" })).toBeEnabled();
    },
  );

  it.each(["waiting", "waiting-then-playing", "twice"] as const)(
    "stays paused at the same scored lyric after %s until a tap and a fresh frame",
    async (stall) => {
      const mic = installSyntheticSpeechInput();
      mockReadyDeviceTranscription("");
      stage("INSTRUMENTAL", false);
      const audio = audios[0];
      clickButton("Hát có chấm điểm");
      clickButton("Bắt đầu hát");
      await act(() => vi.advanceTimersByTimeAsync(3005));
      const first = mic.inputs[0].onaudioprocess!;
      await act(async () => mic.feed(first));
      await act(async () => mic.feed(first));
      expect(screen.getByLabelText("Đang lắng nghe")).toBeVisible();
      for (let pass = 0; pass < (stall === "twice" ? 2 : 1); pass++) {
        const position = 1.25 + pass;
        act(() => {
          audio.currentTime = position;
          audio.dispatchEvent(new Event("timeupdate"));
          audio.dispatchEvent(new Event("waiting"));
          if (stall === "waiting-then-playing")
            audio.dispatchEvent(new Event("playing"));
        });
        expect(audio.paused).toBe(true);
        expect(mic.tracks[pass + 1].readyState).toBe("ended");
        expect(screen.queryByLabelText("Đang lắng nghe")).toBeNull();
        expect(screen.getByRole("button", { name: "Hát tiếp" })).toBeEnabled();
        await act(async () => {
          for (const name of [
            "canplay",
            "playing",
            "waiting",
            "canplaythrough",
          ])
            audio.dispatchEvent(new Event(name));
          await vi.advanceTimersByTimeAsync(16_000);
        });
        expect(audio.currentTime).toBe(position);
        expect(audio.play).toHaveBeenCalledTimes(1 + pass);
        expect(mic.getUserMedia).toHaveBeenCalledTimes(2 + pass);
        clickButton("Hát tiếp");
        await act(() => vi.advanceTimersByTimeAsync(5));
        expect(mic.getUserMedia).toHaveBeenCalledTimes(3 + pass);
        expect(audio.paused).toBe(true);
        expect(audio.play).toHaveBeenCalledTimes(1 + pass);
        const live = mic.inputs.at(-1)!.onaudioprocess!;
        await act(async () => mic.feed(live));
        expect(audio.currentTime).toBe(position);
        expect(audio.play).toHaveBeenCalledTimes(2 + pass);
        expect(screen.queryByLabelText("Đang lắng nghe")).toBeNull();
        await act(async () => mic.feed(live));
        expect(screen.getByLabelText("Đang lắng nghe")).toBeVisible();
      }
    },
  );

  it.each(["cancel", "background", "timeout", "denied"] as const)(
    "leaves a buffered song at its own position when resuming is interrupted by %s",
    async (reason) => {
      const mic = installSyntheticSpeechInput();
      mockReadyDeviceTranscription("");
      stage("INSTRUMENTAL", false);
      const audio = audios[0];
      clickButton("Hát có chấm điểm");
      clickButton("Bắt đầu hát");
      await act(() => vi.advanceTimersByTimeAsync(3005));
      const feed = mic.inputs[0].onaudioprocess!;
      await act(async () => mic.feed(feed));
      await act(async () => mic.feed(feed));
      act(() => {
        audio.currentTime = 2.125;
        audio.dispatchEvent(new Event("waiting"));
      });
      if (reason === "denied")
        mic.getUserMedia.mockRejectedValueOnce(
          new DOMException("Denied", "NotAllowedError"),
        );
      clickButton("Hát tiếp");
      await act(() => vi.advanceTimersByTimeAsync(5));
      const late = mic.inputs.at(-1)?.onaudioprocess;
      if (reason === "cancel") clickButton("Hủy chuẩn bị");
      if (reason === "background")
        act(() => {
          document.dispatchEvent(new Event("viread:android-background"));
        });
      await act(() => vi.advanceTimersByTimeAsync(16_000));
      if (late) await act(async () => mic.feed(late));
      expect(audio.paused).toBe(true);
      expect(audio.currentTime).toBe(2.125);
      expect(audio.play).toHaveBeenCalledOnce();
      expect(mic.tracks.every((t) => t.readyState === "ended")).toBe(true);
      expect(screen.queryByLabelText("Đang lắng nghe")).toBeNull();
      expect(screen.getByRole("button", { name: "Hát tự do" })).toBeEnabled();
      clickButton("Hát tiếp");
      await act(() => vi.advanceTimersByTimeAsync(5));
      expect(screen.queryByTestId("karaoke-countdown")).toBeNull();
      const fresh = mic.inputs.at(-1)!.onaudioprocess!;
      await act(async () => mic.feed(fresh));
      await act(async () => mic.feed(fresh));
      expect(audio.play).toHaveBeenCalledTimes(2);
      expect(audio.currentTime).toBe(2.125);
      expect(screen.getByLabelText("Đang lắng nghe")).toBeVisible();
    },
  );

  it("preserves an earlier final through a scored stall and ignores a late playing event", async () => {
    const { recognizers, capture } = await scoredStage();
    const audio = audios[0];
    const stale = capture.onresult!;
    act(() => {
      phrase(capture, 1, 1.5);
      stale(finalResults("bé"));
      audio.dispatchEvent(new Event("waiting"));
      audio.dispatchEvent(new Event("playing"));
    });
    expect(audio.paused).toBe(true);
    expect(capture.abort).toHaveBeenCalledOnce();
    act(() => stale(finalResults("bé", "hát")));
    expect(recognizers).toHaveLength(2);
    clickButton("Hát tiếp");
    await act(async () => {});
    const resumed = recognizers.at(-1)!;
    expect(resumed).not.toBe(capture);
    act(() => {
      resumed.onstart?.();
      phrase(resumed, 2.6, 3.9);
      resumed.onresult?.(finalResults("vui"));
    });
    finishSong();
    act(() => resumed.onend?.());
    expect(screen.getByText("Đã đánh giá 2/3 tiếng.")).toBeVisible();
    expect(screen.getByText("100/100", { exact: true })).toBeVisible();
  });

  it.each(["playing", "cancel", "background", "error", "timeout"] as const)(
    "keeps the first track on standby through initial buffering until %s",
    async (outcome) => {
      const mic = installSyntheticSpeechInput();
      const decode = mockReadyDeviceTranscription("Bé hát");
      stage("INSTRUMENTAL", false);
      const audio = audios[0];
      let settle!: () => void;
      audio.play.mockImplementationOnce(() => {
        audio.paused = false;
        audio.dispatchEvent(new Event("waiting"));
        return new Promise<void>((resolve) => {
          settle = resolve;
        });
      });
      clickButton("Hát có chấm điểm");
      clickButton("Bắt đầu hát");
      await act(() => vi.advanceTimersByTimeAsync(3_005));
      const feed = mic.inputs[0].onaudioprocess!;
      await act(async () => mic.feed(feed));
      expect(audio.play).toHaveBeenCalledOnce();
      expect(mic.getUserMedia).toHaveBeenCalledTimes(2);
      expect(mic.tracks[1].readyState).toBe("live");
      expect(screen.queryByLabelText("Đang lắng nghe")).toBeNull();
      expect(
        screen.getByRole("button", { name: "Hủy chuẩn bị" }),
      ).toBeEnabled();
      await act(async () => {
        for (let i = 0; i < 32; i++)
          mic.feed(
            feed,
            Float32Array.from(
              { length: 512 },
              (_, j) => 0.15 * Math.sin(j / 4),
            ),
          );
        for (let i = 0; i < 50; i++) mic.feed(feed);
      });
      expect(decode).not.toHaveBeenCalled();
      if (outcome === "cancel") clickButton("Hủy chuẩn bị");
      if (outcome === "background")
        act(() => {
          document.dispatchEvent(new Event("viread:android-background"));
        });
      if (outcome === "error")
        act(() => {
          audio.dispatchEvent(new Event("error"));
        });
      if (outcome === "timeout")
        await act(() => vi.advanceTimersByTimeAsync(16_000));
      await act(async () => {
        audio.dispatchEvent(new Event("playing"));
        settle();
      });
      expect(mic.getUserMedia).toHaveBeenCalledTimes(2);
      expect(decode).not.toHaveBeenCalled();
      if (outcome === "playing") {
        expect(screen.queryByLabelText("Đang lắng nghe")).toBeNull();
        await act(async () => mic.feed(feed));
        expect(screen.getByLabelText("Đang lắng nghe")).toBeVisible();
        expect(mic.tracks[1].readyState).toBe("live");
        act(() => {
          audio.dispatchEvent(new Event("waiting"));
        });
      } else expect(audio.paused).toBe(true);
      expect(mic.tracks[1].readyState).toBe("ended");
      expect(screen.queryByLabelText("Đang lắng nghe")).toBeNull();
    },
  );

  it.each(["denied", "silent", "cancelled"] as const)(
    "never starts a scored song when the live track after countdown is %s",
    async (mode) => {
      const mic = installSyntheticSpeechInput();
      mockReadyDeviceTranscription("");
      stage("INSTRUMENTAL", false);
      clickButton("Hát có chấm điểm");
      clickButton("Bắt đầu hát");
      await act(() => vi.advanceTimersByTimeAsync(5));
      expect(mic.getUserMedia).toHaveBeenCalledOnce();
      if (mode === "denied")
        mic.getUserMedia.mockRejectedValueOnce(
          new DOMException("Denied", "NotAllowedError"),
        );
      await act(() => vi.advanceTimersByTimeAsync(3000));
      expect(mic.getUserMedia).toHaveBeenCalledTimes(2);
      const late = mic.inputs[0]?.onaudioprocess;
      if (mode === "cancelled") clickButton("Hủy chuẩn bị");
      await act(() => vi.advanceTimersByTimeAsync(16000));
      if (late) await act(async () => mic.feed(late));
      expect(audios[0].play).not.toHaveBeenCalled();
      expect(screen.queryByLabelText("Đang lắng nghe")).toBeNull();
      expect(mic.tracks.every((track) => track.readyState === "ended")).toBe(
        true,
      );
      clickButton("Hát tự do");
      clickButton("Bắt đầu hát");
      await finishPreparation();
      expect(audios[0].play).toHaveBeenCalledOnce();
      expect(mic.getUserMedia).toHaveBeenCalledTimes(2);
    },
  );

  it("lets the child sing manually without opening Web Speech when device-only recognition is unavailable", async () => {
    const recognizers = stubWebSpeech();
    stage();
    expect(
      screen.getByRole("button", { name: "Hát có chấm điểm" }),
    ).toBeDisabled();
    clickButton("Hát tự do");
    clickButton("Bắt đầu hát");
    await finishPreparation();
    expect(audios[0].play).toHaveBeenCalledOnce();
    finishSong();
    expect(recognizers).toHaveLength(0);
    expect(screen.queryByText(/^\d+\/100$/)).toBeNull();
  });

  it.each(["VOCAL_GUIDE", null] as const)(
    "keeps a %s recording out of microphone scoring and restores it for free singing",
    async (audioRole) => {
      const recognizers = installRecognition();
      stage(audioRole);
      const audio = audios[0];
      expect(audio.muted).toBe(false);
      clickButton("Hát có chấm điểm");
      const speaker = screen.queryByRole("button", {
        name: /Bật nhạc đệm qua loa/,
      });
      if (speaker) fireEvent.click(speaker);
      expect(audio.muted).toBe(true);

      fireEvent.click(screen.getByTestId("karaoke-autopilot-toggle"));
      await act(async () => {});
      expect(audio.muted).toBe(true);

      clickButton("Bắt đầu hát");
      await act(async () => recognizers[0].onstart?.());
      await finishPreparation();
      expect(audio.play).toHaveBeenCalledOnce();
      expect(audio.muted).toBe(true);
      act(() => {
        audio.currentTime = 1.5;
        audio.dispatchEvent(new Event("timeupdate"));
      });
      expect(screen.getByTestId("karaoke-active-line")).toHaveTextContent("Bé");

      clickButton("Gõ nhịp theo bài hát");
      expect(audio.muted).toBe(false);
      clickButton("Hát cả bài");
      expect(audio.muted).toBe(true);
      clickButton(audioRole === "VOCAL_GUIDE" ? "Hát theo" : "Hát tự do");
      expect(audio.muted).toBe(false);
    },
  );

  it("waits for permission before playback and lets the child sing freely after denial", async () => {
    const recognizers = installRecognition();
    stage();
    clickButton("Hát có chấm điểm");
    expect(recognizers).toHaveLength(0);
    clickButton("Bắt đầu hát");
    expect(recognizers[0].start).toHaveBeenCalledOnce();
    await finishPreparation();
    expect(audios[0].play).not.toHaveBeenCalled();
    await act(async () => recognizers[0].onerror?.({ error: "not-allowed" }));
    clickButton("Hát tự do");
    clickButton("Bắt đầu hát");
    await finishPreparation();
    expect(audios[0].play).toHaveBeenCalledOnce();
    expect(recognizers).toHaveLength(1);
    finishSong();
    expect(screen.queryByText(/^\d+\/100$/)).toBeNull();
  });

  it("keeps earlier finals on resume and ignores queued callbacks from before the pause", async () => {
    const { recognizers, capture } = await scoredStage();
    const oldResult = capture.onresult!;
    act(() => {
      phrase(capture, 1, 1.5);
      oldResult(finalResults("bé"));
    });
    clickButton("Tạm dừng");
    expect(capture.abort).toHaveBeenCalledOnce();
    act(() => oldResult(finalResults("bé", "hát")));
    clickButton("Hát tiếp");
    await act(async () => {});
    const resumed = recognizers.at(-1)!;
    expect(resumed).not.toBe(capture);
    act(() => {
      resumed.onstart?.();
      phrase(resumed, 2.6, 3.9);
      resumed.onresult?.(finalResults("vui"));
    });
    finishSong();
    act(() => resumed.onend?.());
    expect(screen.getByText("Đã đánh giá 2/3 tiếng.")).toBeVisible();
    expect(screen.getByText("Điểm phần đã nghe")).toBeVisible();
    expect(screen.getByText("100/100", { exact: true })).toBeVisible();
    expect(screen.queryByText("Điểm đúng lời", { exact: true })).toBeNull();
  });

  it("flushes the last final after native end and closes the score exactly once", async () => {
    const { capture, recognizers } = await scoredStage();
    const finishResult = capture.onresult!;
    const finishCycle = capture.onend!;
    act(() => {
      phrase(capture, 1, 1.5);
      finishResult(finalResults("bé"));
      phrase(capture, 1.8, 2.5);
    });
    // Native media can pause before the ended event. The MP3 clock can also
    // stop a few milliseconds short of the metadata duration stored by admin.
    act(() => {
      audios[0].duration = 19.998;
      audios[0].currentTime = 19.998;
      audios[0].ended = true;
      audios[0].pause();
    });
    finishSong();
    expect(capture.stop).toHaveBeenCalledOnce();
    expect(screen.queryByText(/^\d+\/100$/)).toBeNull();
    act(() => {
      finishResult(finalResults("bé", "hát"));
      finishCycle();
    });
    expect(screen.getByText("Đã đánh giá 2/3 tiếng.")).toBeVisible();
    act(() => {
      finishResult(finalResults("bé", "hát", "vui"));
      finishCycle();
      vi.advanceTimersByTime(5000);
    });
    expect(screen.getAllByText("Đã đánh giá 2/3 tiếng.")).toHaveLength(1);
    expect(recognizers).toHaveLength(2);
  });

  it("closes the score using accepted finals when the browser never sends end", async () => {
    const { capture } = await scoredStage();
    const lastResult = capture.onresult!;
    act(() => {
      phrase(capture, 1, 1.5);
      lastResult(finalResults("bé"));
    });
    finishSong();
    expect(screen.queryByText(/^\d+\/100$/)).toBeNull();
    act(() => vi.advanceTimersByTime(3000));
    expect(screen.getByText("Đã đánh giá 1/3 tiếng.")).toBeVisible();
    act(() => lastResult(finalResults("bé", "hát vui")));
    expect(screen.getByText("Đã đánh giá 1/3 tiếng.")).toBeVisible();
  });

  it("ignores a permission grant after the child cancels the start", async () => {
    const recognizers = installRecognition();
    stage();
    clickButton("Hát có chấm điểm");
    clickButton("Bắt đầu hát");
    const oldStart = recognizers[0].onstart!;
    clickButton("Hủy chuẩn bị");
    await act(async () => oldStart());
    await finishPreparation();
    expect(audios[0].play).not.toHaveBeenCalled();
    expect(recognizers).toHaveLength(1);
    expect(recognizers[0].abort).toHaveBeenCalledOnce();
  });

  it("isolates a replay even when results from the previous song arrive late", async () => {
    const { capture, recognizers } = await scoredStage();
    const oldResult = capture.onresult!;
    act(() => {
      phrase(capture, 1, 4);
      oldResult(finalResults("bé hát vui"));
    });
    finishSong();
    act(() => capture.onend?.());
    expect(screen.getByText("Điểm đúng lời", { exact: true })).toBeVisible();
    expect(screen.getByText("100/100", { exact: true })).toBeVisible();
    clickButton("Hát lại bài này");
    await act(async () => recognizers.at(-1)!.onstart?.());
    await finishPreparation();
    const replay = recognizers.at(-1)!;
    expect(replay).not.toBe(capture);
    act(() => {
      replay.onstart?.();
      oldResult(finalResults("bé hát vui"));
    });
    finishSong();
    act(() => replay.onend?.());
    expect(screen.getByText(/Mình chưa nghe rõ/)).toBeVisible();
    expect(screen.queryByText(/^\d+\/100$/)).toBeNull();
  });

  it("retains the words heard before a network error without grading the silent remainder", async () => {
    const { capture } = await scoredStage();
    act(() => {
      phrase(capture, 1, 1.5);
      capture.onresult?.(finalResults("bé"));
      capture.onerror?.({ error: "network" });
    });
    finishSong();
    expect(screen.getByText("Đã đánh giá 1/3 tiếng.")).toBeVisible();
    expect(screen.getByText("Điểm phần đã nghe")).toBeVisible();
    expect(screen.getByText("100/100", { exact: true })).toBeVisible();
  });

  it("marks the exact live words, isolates speaker backing and preserves the song score after practice", async () => {
    const { capture, recognizers } = await scoredStage("INSTRUMENTAL");
    expect(audios[0]).toHaveProperty("muted", false);
    clickButton("Đang bật nhạc đệm qua loa");
    expect(audios[0]).toHaveProperty("muted", true);
    const headphones = screen.getByRole("checkbox", { name: /tai nghe/ });
    fireEvent.click(headphones);
    expect(audios[0]).toHaveProperty("muted", false);
    fireEvent.click(headphones);
    expect(audios[0]).toHaveProperty("muted", true);
    act(() => {
      phrase(capture, 1, 3.9);
      capture.onresult?.(finalResults("bé vui"));
    });
    const confirmed = screen
      .getByTestId("karaoke-active-line")
      .querySelectorAll("[data-heard]");
    expect([...confirmed].map((el) => el.textContent)).toEqual([
      "Bé (đã nghe khớp)",
      "vui (đã nghe khớp)",
    ]);
    finishSong();
    act(() => capture.onend?.());
    expect(screen.getByText("Điểm đúng lời", { exact: true })).toBeVisible();
    expect(screen.getByText("67/100", { exact: true })).toBeVisible();
    clickButton("Luyện lại câu 1");
    await act(async () => recognizers.at(-1)!.onstart?.());
    await finishPreparation();
    const practice = recognizers.at(-1)!;
    act(() => {
      practice.onstart?.();
      phrase(practice, 1, 3.99);
      practice.onresult?.(finalResults("bé hát vui"));
      audios[0].currentTime = 4.1;
      audios[0].dispatchEvent(new Event("timeupdate"));
    });
    act(() => practice.onend?.());
    expect(
      screen.getByText("Bé hát khớp 3/3 tiếng trong phần đã nghe."),
    ).toBeVisible();
    expect(screen.queryByText(/^\d+\/100$/)).toBeNull();
    clickButton("Về kết quả bài hát");
    expect(screen.getByText("67/100", { exact: true })).toBeVisible();
  });

  it("keeps the saved song score on background during a practice microphone request", async () => {
    const { capture, recognizers } = await scoredStage("INSTRUMENTAL");
    act(() => {
      phrase(capture, 1, 3.9);
      capture.onresult?.(finalResults("bé vui"));
    });
    finishSong();
    act(() => capture.onend?.());
    expect(screen.getByText("67/100", { exact: true })).toBeVisible();
    clickButton("Luyện lại câu 1");
    const request = recognizers.at(-1)!;
    const callback = request.onstart!;
    act(() => {
      document.dispatchEvent(new Event("viread:android-background"));
    });
    await act(async () => callback());
    await finishPreparation();
    expect(request.abort).toHaveBeenCalledOnce();
    expect(screen.queryByLabelText("Đang lắng nghe")).toBeNull();
    expect(audios[0].play).toHaveBeenCalledOnce();
    expect(screen.getByText("67/100", { exact: true })).toBeVisible();
  });

  it("resumes a buffered native tail past the declared duration without finishing early", async () => {
    const { capture, recognizers } = await scoredStage("INSTRUMENTAL");
    const audio = audios[0];
    act(() => {
      audio.duration = 20.6;
      audio.dispatchEvent(new Event("durationchange"));
      audio.currentTime = 20.1;
      audio.dispatchEvent(new Event("timeupdate"));
      audio.dispatchEvent(new Event("waiting"));
    });
    expect(audio.paused).toBe(true);
    expect(capture.abort).toHaveBeenCalledOnce();
    expect(
      screen.queryByRole("button", { name: "Hát lại bài này" }),
    ).toBeNull();
    await act(async () => clickButton("Hát tiếp"));
    expect(audio.currentTime).toBe(20.1);
    expect(audio.play).toHaveBeenCalledTimes(2);
    act(() => recognizers.at(-1)!.onstart?.());
    finishSong();
    expect(
      screen.getByRole("button", { name: "Hát lại bài này" }),
    ).toBeVisible();
  });

  it.each(["delayed", "immediate"] as const)(
    "holds a native loop that buffers on %s restart until the child resumes",
    async (stall) => {
      const recognizers = installRecognition();
      stage("INSTRUMENTAL", true, 4000);
      clickButton("Hát có chấm điểm");
      fireEvent.click(screen.getByText("Chọn câu để luyện"));
      clickButton("Luyện câu 1: Bé hát, vui!");
      await act(async () => recognizers.at(-1)!.onstart?.());
      await finishPreparation();
      const capture = recognizers.at(-1)!;
      act(() => capture.onstart?.());
      const audio = audios[0];
      await act(async () => clickButton("Lặp câu"));
      const previousCount = recognizers.length;
      const pending = Promise.withResolvers<void>();
      audio.play.mockImplementationOnce(() => {
        audio.paused = false;
        audio.ended = false;
        if (stall === "immediate") audio.dispatchEvent(new Event("waiting"));
        return pending.promise;
      });
      act(() => {
        audio.currentTime = 4;
        audio.paused = true;
        audio.ended = true;
        audio.dispatchEvent(new Event("pause"));
        audio.dispatchEvent(new Event("ended"));
      });
      expect(audio.currentTime).toBe(1);
      expect(capture.abort).toHaveBeenCalledOnce();
      expect(recognizers).toHaveLength(previousCount);
      await act(async () => {
        if (stall === "delayed") audio.dispatchEvent(new Event("waiting"));
        audio.dispatchEvent(new Event("playing"));
        pending.resolve();
        await vi.advanceTimersByTimeAsync(1200);
      });
      expect(audio.paused).toBe(true);
      expect(audio.currentTime).toBe(1);
      expect(screen.getByRole("button", { name: "Hát tiếp" })).toBeEnabled();
      expect(recognizers).toHaveLength(previousCount);
      await act(async () => clickButton("Hát tiếp"));
      expect(audio.currentTime).toBe(1);
      expect(recognizers).toHaveLength(previousCount + 1);
    },
  );

  it("holds a scored line on waiting even if a loop toggle did not restart playback", async () => {
    const { recognizers } = await scoredStage("INSTRUMENTAL");
    fireEvent.click(screen.getByText("Chọn câu để luyện"));
    clickButton("Luyện câu 1: Bé hát, vui!");
    await act(async () => recognizers.at(-1)!.onstart?.());
    await finishPreparation();
    const capture = recognizers.at(-1)!;
    act(() => capture.onstart?.());
    const audio = audios[0];
    audio.play.mockImplementationOnce(async () => {});
    await act(async () => clickButton("Lặp câu"));
    act(() => {
      audio.currentTime = 2.2;
      audio.dispatchEvent(new Event("waiting"));
      audio.dispatchEvent(new Event("playing"));
    });
    expect(audio.paused).toBe(true);
    expect(audio.currentTime).toBe(2.2);
    expect(capture.abort).toHaveBeenCalledOnce();
    expect(screen.getByRole("button", { name: "Hát tiếp" })).toBeEnabled();
    expect(screen.queryByLabelText("Đang lắng nghe")).toBeNull();
  });

  it("releases the listening microphone when the child leaves the song", async () => {
    const { view, capture, recognizers } = await scoredStage();
    const lateEnd = capture.onend!;
    view.unmount();
    expect(capture.abort).toHaveBeenCalledOnce();
    act(() => {
      lateEnd();
      vi.advanceTimersByTime(5000);
    });
    expect(recognizers).toHaveLength(2);
  });

  it("keeps interim feedback neutral, then shows confirmed right/wrong and the final score", async () => {
    const recognizers = installRecognition();
    stage();
    // Start in free mode first, then switch to scored mode while playing
    clickButton("Bắt đầu hát");
    await finishPreparation();
    expect(
      screen.getByRole("button", { name: "Hát có chấm điểm" }),
    ).not.toBeDisabled();
    clickButton("Hát có chấm điểm");
    clickButton("Bắt đầu hát");
    await act(async () => recognizers[0].onstart?.());
    await finishPreparation();
    const capture = recognizers[1];
    act(() => {
      capture.onstart?.();
      audios[0].currentTime = 1.4;
      audios[0].dispatchEvent(new Event("timeupdate"));
      // Interim result while singing: "bé nói" ("bé" right, "nói" wrong for "hát")
      capture.onresult?.({
        resultIndex: 0,
        results: [
          {
            isFinal: false,
            0: { transcript: "bé nói", confidence: 0.95 },
          },
        ],
      });
    });
    const activeLine = screen.getByTestId("karaoke-active-line");
    expect(
      activeLine.querySelector('[data-word-state="processing"]'),
    ).toHaveTextContent("Bé");
    expect(
      activeLine.querySelector('[data-word-state="different"]'),
    ).toBeNull();
    expect(activeLine.querySelector('[data-word-state="omitted"]')).toBeNull();
    expect(screen.getByTestId("karaoke-live-feedback")).toHaveTextContent(
      "Đúng: 0",
    );
    expect(screen.getByTestId("karaoke-live-feedback")).toHaveTextContent(
      "Chưa đúng: 0",
    );

    // Final result: "bé nói vui" ("bé" matched, "hát" different, "vui" matched)
    act(() => {
      phrase(capture, 1, 3.8);
      capture.onresult?.(finalResults("bé nói vui"));
    });
    expect(
      activeLine.querySelector('[data-word-state="different"]'),
    ).toHaveTextContent("hát (chưa đúng lời)");
    expect(screen.getByTestId("karaoke-live-feedback")).toHaveTextContent(
      "Đúng: 2",
    );
    expect(screen.getByTestId("karaoke-live-feedback")).toHaveTextContent(
      "Chưa đúng: 1",
    );
    expect(screen.getByTestId("karaoke-live-feedback")).toHaveTextContent(
      "Tỉ lệ đúng: 67%",
    );

    // Finish and score the song via the dedicated button
    clickButton("Kết thúc & chấm điểm");
    act(() => capture.onend?.());
    expect(screen.getByText("Điểm đúng lời", { exact: true })).toBeVisible();
    expect(screen.getByText("67/100", { exact: true })).toBeVisible();
    const breakdown = screen.getByTestId("karaoke-score-breakdown");
    expect(breakdown).toHaveTextContent("Hát đúng2");
    expect(breakdown).toHaveTextContent("Chưa đúng1");
    expect(breakdown).toHaveTextContent("Bỏ qua0");
  });

  it("counts each wrong lyric once when the child repeats one word over the next notes", async () => {
    const { capture } = await scoredStage();
    const feedback = screen.getByTestId("karaoke-live-feedback");
    // The reference is “Bé hát vui”. Each final covers one distinct timed syllable.
    act(() => {
      phrase(capture, 1, 1.5);
      capture.onresult?.(finalResults("bé"));
    });
    act(() => {
      phrase(capture, 1.8, 2.5);
      capture.onresult?.(finalResults("bé", "bé"));
    });
    expect(feedback).toHaveTextContent("Chưa đúng: 1");
    act(() => {
      phrase(capture, 2.6, 4);
      capture.onresult?.(finalResults("bé", "bé", "bé"));
      capture.onresult?.(finalResults("bé", "bé", "bé"));
    });
    expect(feedback).toHaveTextContent("Đúng: 1");
    expect(feedback).toHaveTextContent("Chưa đúng: 2");
    expect(feedback).toHaveTextContent("Bỏ qua: 0");
    expect(feedback).toHaveTextContent("Tỉ lệ đúng: 33%");
    clickButton("Kết thúc & chấm điểm");
    act(() => capture.onend?.());
    const breakdown = screen.getByTestId("karaoke-score-breakdown");
    expect(breakdown).toHaveTextContent("Chưa đúng2");
    expect(breakdown).toHaveTextContent("Bỏ qua0");
  });

  it("keeps missing recognition pending and finishes unassessed instead of assigning zero", async () => {
    const { capture } = await scoredStage();
    for (const ms of [
      500, 1000, 1300, 1660, 2000, 2400, 2660, 3100, 3600, 3950,
    ]) {
      act(() => {
        audios[0].currentTime = ms / 1000;
        audios[0].dispatchEvent(new Event("timeupdate"));
      });
    }
    const activeLine = screen.getByTestId("karaoke-active-line");
    expect(
      activeLine.querySelectorAll('[data-word-state="omitted"]'),
    ).toHaveLength(0);
    expect(screen.getByTestId("karaoke-live-feedback")).toHaveTextContent(
      "Bỏ qua: 0",
    );
    expect(screen.getByTestId("karaoke-live-feedback")).toHaveTextContent(
      "Đang xử lý:",
    );
    expect(screen.getByTestId("karaoke-live-feedback")).not.toHaveTextContent(
      "Tỉ lệ đúng:",
    );
    clickButton("Kết thúc & chấm điểm");
    act(() => capture.onend?.());
    expect(screen.queryByText("0/100", { exact: true })).toBeNull();
    expect(
      screen.getByText("Mình chưa nghe rõ. Bé thử lại nhé!"),
    ).toBeVisible();
    expect(
      screen.getByText("Chưa đánh giá: 3 tiếng. Phần này không tính là sai."),
    ).toBeVisible();
  });

  it("syncs reducedMotion & calmSound preferences and isolates Vietnamese lyrics with RTL attributes", async () => {
    window.localStorage.setItem(
      "viread:entertainment-preferences.v1",
      JSON.stringify({ reducedMotion: true, calmSound: false }),
    );
    const audioPlayed: number[] = [];
    class SpyCueContext {
      currentTime = 0;
      state = "running";
      destination = {};
      resume = vi.fn(async () => {});
      close = vi.fn(async () => {
        this.state = "closed";
      });
      createOscillator = () => ({
        frequency: {
          setValueAtTime: (hz: number) => audioPlayed.push(hz),
        },
        connect: vi.fn(),
        start: vi.fn(),
        stop: vi.fn(),
        onended: null,
      });
      createGain = () => ({
        gain: { setValueAtTime: vi.fn(), linearRampToValueAtTime: vi.fn() },
        connect: vi.fn(),
      });
    }
    vi.stubGlobal("AudioContext", SpyCueContext);

    const { container } = stage();
    const rootSection = container.querySelector("section[data-reduced-motion]");
    expect(rootSection).toHaveAttribute("data-reduced-motion", "true");
    const ltrLyric = container.querySelector(
      '.viread-learning-content[dir="ltr"][lang="vi"]',
    );
    expect(ltrLyric).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Bắt đầu hát" }));
    await finishPreparation();
    // calmSound=false suppresses countdown oscillator beeps without blocking playback.
    expect(audioPlayed).toHaveLength(0);
    expect(audios[0].play).toHaveBeenCalledOnce();

    window.localStorage.removeItem("viread:entertainment-preferences.v1");
  });
});
