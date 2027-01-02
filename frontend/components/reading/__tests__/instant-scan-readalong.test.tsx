import { makePageFile } from "@/test/fixtures/page-photo";
import { scanWords } from "@/test/fixtures/scan-words";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { AppServicesProvider } from "@/components/providers/app-services-provider";
import { BookScannerScreen } from "@/components/reading/book-scanner-screen";
import { InstantScanReadAlongPanel } from "@/components/reading/instant-scan-readalong-panel";
import type { SpeechPlayer } from "@/hooks/use-speech-player";
import type { SpeechRecorder } from "@/hooks/use-speech-recorder";
import type { SpeechService } from "@/lib/api/speech-service";
import * as glossary from "@/lib/api/vocabulary-notebook-service";
import { AudioQualityMonitor } from "@/lib/reading/audio-quality";
import * as localSegments from "@/lib/reading/local-segment-speech-recognition";
import { allowFixtureSpeechUpload } from "@/test/fixtures/speech-upload-policy";
import type {
  SegmentSpeechRecognitionLike,
  SegmentSpeechResultItem,
} from "@/lib/reading/local-segment-speech-recognition";
import * as preloader from "@/lib/reading/voice-preloader";
import * as comfortCamera from "@/lib/reading-lab/comfort-camera";
import {
  apiFetchFixture,
  installApiFetchFixture,
} from "@/test/fixtures/api-test-fixture";
import {
  childFixture,
  TEST_CHILD_ID,
} from "@/test/fixtures/report-data-fixture";
import { WithSelectedChild } from "@/test/fixtures/selected-child-test-provider";

const { pushMock, replaceMock } = vi.hoisted(() => ({
  pushMock: vi.fn(),
  replaceMock: vi.fn(),
}));

vi.mock("@/hooks/use-auth-runtime", () => ({
  useAuthRuntime: () => ({ initialUserId: "parent-a", session: null }),
}));

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: pushMock, replace: replaceMock }),
}));

vi.mock("@/lib/supabase/client", () => ({
  createBrowserSupabaseClient: () => ({
    auth: {
      initialize: async () => ({ error: null }),
      getSession: async () => ({
        data: { session: { access_token: "isolated-test-token" } },
        error: null,
      }),
    },
  }),
}));

vi.mock("@/lib/supabase/config", () => ({
  getApiBaseUrl: () => "http://127.0.0.1:8000",
}));

function makeSpeechPlayerMock(
  overrides: Partial<SpeechPlayer> = {},
): SpeechPlayer {
  return {
    isPlaying: false,
    isPaused: false,
    state: "idle",
    fallbackNotice: null,
    play: vi.fn().mockResolvedValue(undefined),
    playPhonicsLesson: vi.fn().mockResolvedValue(undefined),
    playWithWordTimings: vi.fn().mockImplementation(async (_words, options) => {
      options.onWordChange?.(0);
      options.onEnded?.();
    }),
    pause: vi.fn(),
    resume: vi.fn().mockResolvedValue(undefined),
    stop: vi.fn(),
    ...overrides,
  };
}

function makeSpeechRecorderMock(): {
  recorder: SpeechRecorder;
  setRecordingState: (recording: boolean) => void;
} {
  let recording = false;
  const recorder: SpeechRecorder = {
    get isRecording() {
      return recording;
    },
    isSpeaking: false,
    audioLevel: 0,
    prepare: vi.fn().mockResolvedValue(undefined),
    start: vi.fn().mockImplementation(async () => {
      recording = true;
    }),
    stop: vi.fn().mockImplementation(async () => {
      recording = false;
      return new Blob([new Uint8Array([1, 2, 3, 4])], { type: "audio/webm" });
    }),
    cancel: vi.fn().mockImplementation(() => {
      recording = false;
    }),
    getStream: () => null,
    getIsSpeaking: () => false,
  };
  return {
    recorder,
    setRecordingState: (next) => {
      recording = next;
    },
  };
}

const scanText = "Con mèo nhỏ ngồi bên cửa sổ.\nTrời mùa thu mát mẻ.";
const scanTokens = scanWords(scanText);
const unmatchedOcrPayload = {
  scan_job_id: "11111111-2222-4333-8444-555555555555",
  request_id: "req-unmatched-001",
  idempotency_key: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
  status: "SUCCEEDED" as const,
  ocr_text: scanText,
  word_count: scanTokens.length,
  words: scanTokens,
  provenance: {
    engine: "paddleocr_vietocr_dual",
    device: "cuda" as const,
    engine_statuses: { paddleocr: "success", vietocr: "success" },
    model_profile: "FLOW1_EXTERNAL_TRDG",
    checkpoint_sha256: null,
    model_load_status: "loaded",
    cloud_ocr_used: false,
    elapsed_ms: 1850,
  },
  matched: false,
  matched_book_id: null,
  matched_book_title: null,
  match_confidence: 0,
  review_status: "APPROVED" as const,
  matched_page: null,
  message:
    "Đã nhận diện tiếng Việt trên trang sách. Trang này chưa có sẵn trong thư viện chung.",
};

beforeEach(() => {
  installApiFetchFixture();
  pushMock.mockReset();
  replaceMock.mockReset();
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("InstantScanReadAlongPanel", () => {
  const mic = () => screen.getByTestId("instant-scan-mic-start-btn");
  const pause = () => screen.getByTestId("instant-scan-mic-stop-btn");
  function session(
    playerOptions: Partial<SpeechPlayer> = {},
    ocrText = "Mèo con đi học.",
  ) {
    const { recorder } = makeSpeechRecorderMock();
    const transcribe = vi.fn<SpeechService["transcribe"]>();
    const player = makeSpeechPlayerMock(playerOptions);
    const panel = (
      <InstantScanReadAlongPanel
        ocrText={ocrText}
        child={childFixture}
        ownerId="parent-a"
        speechPlayerOverride={player}
        speechRecorderOverride={recorder}
        speechServiceOverride={{ synthesize: vi.fn(), transcribe }}
      />
    );
    const view = render(panel);
    return { ...view, recorder, transcribe, player };
  }
  function liveEngine() {
    const instances: SegmentSpeechRecognitionLike[] = [];
    const current = () => instances.at(-1)!;
    class Recognition implements SegmentSpeechRecognitionLike {
      lang = "";
      continuous = false;
      interimResults = false;
      maxAlternatives = 1;
      onresult: SegmentSpeechRecognitionLike["onresult"] = null;
      onend: SegmentSpeechRecognitionLike["onend"] = null;
      onerror = null;
      start = () => {
        instances.push(this);
      };
      stop = vi.fn(() => this.onend?.());
      abort = vi.fn();
    }
    vi.stubGlobal("SpeechRecognition", Recognition);
    return {
      current,
      send(text: string, options: Partial<SegmentSpeechResultItem> = {}) {
        const result: SegmentSpeechResultItem = {
          0: { transcript: text, confidence: 0.92 },
          isFinal: true,
          length: 1,
          ...options,
        };
        act(() => current().onresult?.({ resultIndex: 0, results: [result] }));
      },
    };
  }
  const spoken = (text: string) => ({
    text,
    language_probability: 0.99,
    language_code: "vi",
    words: null,
  });

  function scanGlossary() {
    const entry = glossary.buildLocalPreviewExplanation(
      "học",
      childFixture.grade,
    );
    const explainWord = vi.fn().mockResolvedValue({
      ...entry,
      spoken_tts_text: "Học là tìm hiểu điều mới.",
    });
    const saveWord = vi.fn();
    vi.spyOn(glossary, "createVocabularyNotebookService").mockReturnValue({
      explainWord,
      listNotebook: vi.fn(),
      saveWord,
      deleteWord: vi.fn(),
    });
    return { explainWord, saveWord };
  }

  it("stops a live scan for the selected child's private explanation and holds just that clip on interruption", async () => {
    const user = userEvent.setup();
    const { explainWord, saveWord } = scanGlossary();
    const { recorder, transcribe, player } = session();
    await user.click(mic());
    await user.click(screen.getByTestId("instant-scan-word-3"));
    await user.click(screen.getByTestId("phonics-tab-meaning"));
    const button = await screen.findByTestId("glossary-listen-tts-btn");
    expect(explainWord).toHaveBeenCalledWith(
      childFixture.id,
      expect.objectContaining({
        word: "học",
        grade_override: childFixture.grade,
      }),
      expect.any(AbortSignal),
    );
    const play = vi.mocked(player.play);
    play.mockRejectedValueOnce(
      Object.assign(new Error("interrupted"), { name: "PartialPlaybackError" }),
    );
    await user.click(button);
    expect(recorder.isRecording).toBe(false);
    expect(recorder.cancel).toHaveBeenCalledWith({ retainStream: false });
    expect(vi.mocked(recorder.cancel).mock.invocationCallOrder[0]).toBeLessThan(
      play.mock.invocationCallOrder[0]!,
    );
    expect(play).toHaveBeenCalledWith(
      "Học là tìm hiểu điều mới.",
      expect.objectContaining({ ephemeral: true, coaching: true }),
    );
    expect(play.mock.calls[0][1]?.bypassSessionLock).not.toBe(true);
    expect(await screen.findByText(/Âm thanh bị gián đoạn/)).toBeVisible();
    await user.click(screen.getByRole("button", { name: "Nghe lại" }));
    await waitFor(() => expect(play).toHaveBeenCalledTimes(2));
    expect(play.mock.calls[1]).toEqual(play.mock.calls[0]);
    expect(explainWord).toHaveBeenCalledOnce();
    expect(screen.queryByText(/Âm thanh bị gián đoạn/)).toBeNull();
    expect(mic()).toBeEnabled();
    expect(recorder.start).toHaveBeenCalledOnce();
    expect(transcribe).not.toHaveBeenCalled();
    expect(saveWord).not.toHaveBeenCalled();
  });

  it("discards glossary audio errors after the child returns to the scan mic", async () => {
    const user = userEvent.setup();
    scanGlossary();
    const { recorder, transcribe, player } = session();
    const pending = Promise.withResolvers<void>();
    const play = vi.mocked(player.play).mockReturnValueOnce(pending.promise);
    await user.click(screen.getByTestId("instant-scan-word-3"));
    await user.click(screen.getByTestId("phonics-tab-meaning"));
    await user.click(await screen.findByTestId("glossary-listen-tts-btn"));
    expect(play).toHaveBeenCalledOnce();
    await user.click(mic());
    await act(async () => {
      pending.reject(
        Object.assign(new Error("interrupted"), {
          name: "PartialPlaybackError",
        }),
      );
    });
    expect(screen.queryByText(/Âm thanh bị gián đoạn/)).toBeNull();
    expect(recorder.start).toHaveBeenCalledOnce();
    expect(recorder.isRecording).toBe(true);
    expect(transcribe).not.toHaveBeenCalled();
    await user.click(await screen.findByTestId("glossary-listen-tts-btn"));
    expect(recorder.isRecording).toBe(false);
    expect(play).toHaveBeenCalledTimes(2);
  });

  it("hands only the actual playback reference to the live recognizer, never the printed answer", async () => {
    const user = userEvent.setup();
    const resolver = vi
      .spyOn(localSegments, "resolveLocalFirstSpeechRecognitionConstructor")
      .mockReturnValue(undefined);
    const stopForListening = vi.fn();
    const sample = new Float32Array([0.15, -0.13]);
    const matchesRecentPlayback = vi.fn((pcm) => pcm === sample);
    const { player } = session({ stopForListening, matchesRecentPlayback });
    await user.click(screen.getByTestId("instant-scan-listen-ai-btn"));
    await user.click(mic());
    const context = resolver.mock.calls[0]?.[2]?.();
    expect.soft(stopForListening).toHaveBeenCalledOnce();
    expect.soft(player.stop).not.toHaveBeenCalled();
    expect.soft(context?.keyterms).toBeUndefined();
    expect.soft(context?.matchesRecentPlayback?.(sample)).toBe(true);
    expect.soft(context?.matchesRecentPlayback?.(sample.slice())).toBe(false);
    act(() => {
      document.dispatchEvent(new Event("viread:android-background"));
    });
    expect(player.stop).toHaveBeenCalledOnce();
  });

  it.each([true, false])(
    "counts the same words only from a separate reader after a model turn (copy %s)",
    async (copy) => {
      const user = userEvent.setup();
      const local = vi
        .spyOn(preloader, "tryTranscribeWithWarmWasm")
        .mockResolvedValue({ handled: true, text: "Mèo con đi học" });
      const matchesRecentRecording = vi.fn(async () => copy);
      const { transcribe } = session({
        matchesRecentRecording,
        stopForListening: vi.fn(),
      });
      await user.click(screen.getByTestId("instant-scan-listen-ai-btn"));
      await user.click(mic());
      await user.click(pause());
      if (copy) {
        await screen.findByText(/ViRead chưa nghe rõ/);
        expect(
          screen.queryByTestId("instant-scan-alignment-summary"),
        ).toBeNull();
        expect(local).not.toHaveBeenCalled();
      } else {
        expect(
          await screen.findByTestId("instant-scan-alignment-summary"),
        ).toHaveTextContent("4/4");
        expect(local).toHaveBeenCalledOnce();
      }
      expect(matchesRecentRecording).toHaveBeenCalledOnce();
      expect(transcribe).not.toHaveBeenCalled();
    },
  );

  it("never decodes, scores or sends a recording after leaving during the copy check", async () => {
    allowFixtureSpeechUpload();
    const user = userEvent.setup();
    const local = vi
      .spyOn(preloader, "tryTranscribeWithWarmWasm")
      .mockResolvedValue({ handled: false, text: "" });
    let finish!: (value: boolean) => void;
    const matchesRecentRecording = vi.fn(
      () =>
        new Promise<boolean>((resolve) => {
          finish = resolve;
        }),
    );
    const { transcribe } = session({ matchesRecentRecording });
    transcribe.mockResolvedValue(spoken("Mèo con đi học"));
    await user.click(mic());
    await user.click(pause());
    await waitFor(() => expect(matchesRecentRecording).toHaveBeenCalledOnce());
    await act(async () => {
      document.dispatchEvent(new Event("viread:android-background"));
      finish(false);
    });
    expect(local).not.toHaveBeenCalled();
    expect(transcribe).not.toHaveBeenCalled();
    expect(screen.queryByTestId("instant-scan-alignment-summary")).toBeNull();
  });

  it("keeps private page words out of an explicitly enabled transcription fallback", async () => {
    allowFixtureSpeechUpload();
    const user = userEvent.setup();
    vi.spyOn(preloader, "tryTranscribeWithWarmWasm").mockResolvedValue({
      handled: false,
      text: "",
    });
    const { transcribe } = session();
    transcribe.mockResolvedValue(spoken("Mèo con"));
    await user.click(mic());
    await user.click(pause());
    expect(
      await screen.findByTestId("instant-scan-alignment-summary"),
    ).toHaveTextContent("2/4");
    expect(transcribe.mock.calls[0]?.[1]?.keyterms).toBeUndefined();
  });

  it("retains the passage kind when word-timed playback falls back to a single private clip", async () => {
    const user = userEvent.setup();
    const { player } = session({
      playWithWordTimings: vi.fn(async (_words, _options, fallback) => {
        await fallback?.();
      }),
    });
    await user.click(screen.getByTestId("instant-scan-listen-ai-btn"));
    expect(player.play).toHaveBeenCalledWith(
      "Mèo con đi học.",
      expect.objectContaining({
        utteranceKind: "page_sample",
        isPrivateBook: true,
      }),
    );
  });

  it("warms speech on demand and resumes a partial recording at the next word", async () => {
    allowFixtureSpeechUpload();
    const warm = vi
      .spyOn(preloader, "preloadReadingVoiceEngines")
      .mockResolvedValue();
    const user = userEvent.setup();
    const { recorder, transcribe } = session();
    expect(warm).not.toHaveBeenCalled();
    transcribe
      .mockResolvedValueOnce(spoken("Mèo con"))
      .mockResolvedValueOnce(spoken("đi học"));
    await user.click(mic());
    expect(recorder.start).toHaveBeenCalledWith({ mode: "child-passage" });
    expect(warm).toHaveBeenCalledWith({ warmTts: false });
    await user.click(pause());
    expect(
      await screen.findByTestId("instant-scan-alignment-summary"),
    ).toHaveTextContent("2/4");
    expect(screen.getByTestId("instant-scan-word-2")).toHaveAttribute(
      "data-word-status",
      "idle",
    );
    await user.click(mic());
    expect(screen.getByTestId("instant-scan-word-2")).toHaveAttribute(
      "data-word-status",
      "current",
    );
    await user.click(pause());
    await waitFor(() =>
      expect(
        screen.getByTestId("instant-scan-alignment-summary"),
      ).toHaveTextContent("4/4"),
    );
  });

  it.each([
    "NO_AUDIO",
    "SILENCE",
    "AUDIO_TOO_SHORT",
    "INVALID_AUDIO",
    "BACKGROUND_NOISE",
  ] as const)(
    "keeps %s recordings out of batch recognition",
    async (status) => {
      const user = userEvent.setup();
      const { recorder, transcribe } = session();
      recorder.getQuality = () => ({
        ...new AudioQualityMonitor().getSnapshot(),
        status,
      });
      await user.click(mic());
      await user.click(pause());
      await screen.findByText(/ViRead chưa nghe rõ/);
      expect(transcribe).not.toHaveBeenCalled();
      expect(screen.queryByTestId("instant-scan-alignment-summary")).toBeNull();
    },
  );

  it.each(["live", "batch", "continued"] as const)(
    "similar lines on the approved scan only credit what the child said (%s)",
    async (mode) => {
      const user = userEvent.setup();
      const engine = liveEngine();
      const { transcribe, player, recorder } = session(
        {},
        "Sáng nay trời trong và mát\nBé Lan đi chợ.\nNgoài sân có nắng vàng\nBé Lan đi học.",
      );
      if (mode === "batch") allowFixtureSpeechUpload();
      await user.click(mic());
      if (mode === "batch") {
        transcribe.mockResolvedValue(spoken("Bé Lan đi"));
        await user.click(pause());
      } else {
        engine.send("Bé Lan đi", { isFinal: false });
        expect(screen.queryByTestId("reading-line-choice")).toBeNull();
        engine.send("Bé Lan đi", { segmentId: "first" });
      }
      expect(screen.queryByTestId("instant-scan-alignment-summary")).toBeNull();
      const panel = await screen.findByTestId(
        "reading-line-choice",
        {},
        { timeout: 1800 },
      );
      const choices = panel.querySelectorAll("button");
      expect(choices).toHaveLength(2);
      expect(choices[1]).toHaveTextContent("Bé Lan đi học.");
      if (mode === "continued") engine.send("học", { segmentId: "end" });
      else await user.click(choices[1]);
      expect(screen.queryByTestId("reading-line-choice")).toBeNull();
      expect(
        screen.getByTestId("instant-scan-alignment-summary"),
      ).toHaveTextContent(mode === "continued" ? "4/19" : "3/19");
      expect(screen.getByTestId("instant-scan-word-6")).not.toHaveAttribute(
        "data-word-status",
        "matched",
      );
      expect(recorder.start).toHaveBeenCalledOnce();
      expect(player.play).not.toHaveBeenCalled();
      if (mode !== "batch") expect(transcribe).not.toHaveBeenCalled();
    },
  );

  it.each(["gap", "whileChoosing"] as const)(
    "keeps both plausible lines after clipped speech, with no credit on the wrong line (%s)",
    async (when) => {
      const user = userEvent.setup();
      const engine = liveEngine();
      const { recorder, player, transcribe } = session(
        {},
        "Sáng nay trời trong và mát\nBé Lan đi chợ.\nNgoài sân có nắng vàng\nBé Lan đi học.",
      );
      await user.click(mic());
      if (when === "gap")
        engine.send("Sáng nay trời trong và mát", { segmentId: "opening" });
      else engine.send("Bé Lan đi", { segmentId: "have-choice" });
      engine.send("học", {
        segmentId: "gap",
        audioQuality: {
          status: "CLIPPING",
          peak: 1,
          rms: 1,
          speechDurationMs: 370,
        },
      });
      if (when === "gap") engine.send("Bé Lan đi", { segmentId: "new-start" });
      const panel = await screen.findByTestId(
        "reading-line-choice",
        {},
        { timeout: 1800 },
      );
      expect(panel.querySelectorAll("button")).toHaveLength(2);
      expect(screen.getByTestId("instant-scan-word-6")).not.toHaveAttribute(
        "data-word-status",
        "matched",
      );
      engine.send("học", { segmentId: "later" });
      expect(screen.queryByTestId("reading-line-choice")).toBeNull();
      expect(
        screen.getByTestId("instant-scan-alignment-summary"),
      ).toHaveTextContent(when === "gap" ? "10/19" : "4/19");
      expect(screen.getByTestId("instant-scan-word-6")).not.toHaveAttribute(
        "data-word-status",
        "matched",
      );
      expect(screen.getByTestId("instant-scan-word-18")).toHaveAttribute(
        "data-word-status",
        "matched",
      );
      expect(recorder.start).toHaveBeenCalledOnce();
      expect(player.play).not.toHaveBeenCalled();
      expect(transcribe).not.toHaveBeenCalled();
    },
  );

  it("never counts a tentative phrase, waits for the last live word and ignores clipped speech", async () => {
    const engine = liveEngine();
    const user = userEvent.setup();
    const { transcribe } = session();
    await user.click(mic());
    engine.send("Mèo con", { isFinal: false });
    expect(screen.queryByTestId("instant-scan-alignment-summary")).toBeNull();
    engine.send("Mèo con", {
      audioQuality: {
        status: "CLIPPING",
        peak: 1,
        rms: 1,
        speechDurationMs: 300,
      },
    });
    expect(screen.getByTestId("instant-scan-word-0")).toHaveAttribute(
      "data-word-status",
      "current",
    );
    engine.send("Mèo", {
      audioQuality: {
        status: "LOW_VOLUME",
        peak: 0.02,
        rms: 0.002,
        speechDurationMs: 300,
      },
    });
    engine.send("học", {
      audioQuality: {
        status: "LOW_VOLUME",
        peak: 0.02,
        rms: 0.002,
        speechDurationMs: 300,
      },
    });
    expect(
      screen.getByTestId("instant-scan-alignment-summary"),
    ).toHaveTextContent("1/4");
    const rec = engine.current();
    rec.stop = () =>
      queueMicrotask(() => {
        engine.send("con đi học", { segmentId: "last" });
        rec.onend?.();
      });
    await user.click(pause());
    await waitFor(() =>
      expect(
        screen.getByTestId("instant-scan-alignment-summary"),
      ).toHaveTextContent("4/4"),
    );
    expect(transcribe).not.toHaveBeenCalled();
  });

  it("keeps live callbacks and pending responses out of a hidden or closed page", async () => {
    const engine = liveEngine();
    const user = userEvent.setup();
    const { recorder, transcribe } = session();
    await user.click(mic());
    const rec = engine.current();
    const callback = rec.onresult;
    act(() => {
      document.dispatchEvent(new Event("viread:android-background"));
    });
    expect(rec.abort).toHaveBeenCalled();
    expect(recorder.cancel).toHaveBeenCalled();
    act(() =>
      callback?.({
        resultIndex: 0,
        results: [{ 0: { transcript: "Mèo con" }, length: 1, isFinal: true }],
      }),
    );
    expect(screen.queryByTestId("instant-scan-alignment-summary")).toBeNull();
    expect(transcribe).not.toHaveBeenCalled();
  });

  it("cancels an in-flight transcription when the reader closes", async () => {
    allowFixtureSpeechUpload();
    const user = userEvent.setup();
    const { transcribe, unmount } = session();
    transcribe.mockImplementation(() => new Promise(() => {}));
    await user.click(mic());
    await user.click(pause());
    await waitFor(() => expect(transcribe).toHaveBeenCalledOnce());
    const signal = transcribe.mock.calls[0]?.[1]?.signal;
    unmount();
    expect(signal?.aborted).toBe(true);
  });

  function installDialogs() {
    const show = vi.fn(function (this: HTMLDialogElement) {
      this.open = true;
    });
    HTMLDialogElement.prototype.showModal = show;
    HTMLDialogElement.prototype.close = vi.fn(function (
      this: HTMLDialogElement,
    ) {
      this.open = false;
    });
    return show;
  }

  it("uses reader consent, keeps quiet tracking silent, and preserves undo after switching the camera off", async () => {
    const user = userEvent.setup();
    installDialogs();
    const dispose = Object.assign(vi.fn<() => void>(), {
      resetReference: vi.fn(),
    });
    const start = vi
      .spyOn(comfortCamera, "startComfortCamera")
      .mockReturnValue(dispose);
    session();
    await user.click(screen.getByRole("button", { name: "Đọc dễ hơn" }));
    const begin = screen.getByRole("button", { name: "Bật cho lượt này" });
    await user.click(screen.getByRole("checkbox", { name: "Ba mẹ đồng ý" }));
    expect(begin).toBeDisabled();
    expect(start).not.toHaveBeenCalled();
    await user.click(
      screen.getByRole("checkbox", { name: "Con cũng muốn thử" }),
    );
    await user.click(screen.getByRole("checkbox", { name: /Tự phóng chữ/ }));
    await user.click(begin);
    await waitFor(() => expect(start).toHaveBeenCalledOnce());
    const [, callbacks, context] = start.mock.calls[0]!;
    expect(context).toBe("reader");
    for (const step of [
      "calibrating",
      "ready",
      "missing",
      "limited",
    ] as const) {
      act(() => callbacks.update(step));
      expect(screen.queryByTestId("comfort-status")).toBeNull();
    }
    act(() => callbacks.update("near"));
    expect(screen.getByTestId("comfort-status")).toHaveTextContent(
      "Mình lùi ra",
    );
    expect(screen.getByTestId("instant-scan-word-0")).toHaveClass("text-2xl");
    await user.click(screen.getByRole("button", { name: "Tắt camera" }));
    expect(dispose).toHaveBeenCalledOnce();
    act(() => callbacks.update("narrow"));
    expect(screen.queryByTestId("comfort-status")).toBeNull();
    await user.click(screen.getByRole("button", { name: "Cỡ cũ" }));
    expect(screen.getByTestId("instant-scan-word-0")).not.toHaveClass(
      "text-2xl",
    );
  });

  it("allows larger text and undo without requesting the camera", async () => {
    const user = userEvent.setup();
    const getUserMedia = vi.fn();
    vi.stubGlobal(
      "navigator",
      Object.create(navigator, { mediaDevices: { value: { getUserMedia } } }),
    );
    const show = installDialogs();
    session();
    await user.click(screen.getByRole("button", { name: "Đọc dễ hơn" }));
    expect(show).toHaveBeenCalledOnce();
    expect(
      screen.getByRole("button", { name: "Bật cho lượt này" }),
    ).toBeDisabled();
    await user.click(screen.getByRole("button", { name: "Phóng to từng cụm" }));
    expect(screen.getByTestId("instant-scan-word-0")).toHaveClass("text-2xl");
    await user.click(screen.getByRole("button", { name: "Cỡ cũ" }));
    expect(screen.getByTestId("instant-scan-word-0")).not.toHaveClass(
      "text-2xl",
    );
    expect(getUserMedia).not.toHaveBeenCalled();
  });
  it("plays AI model reading with private cache scope and opens PhonicsLessonCard when any word is tapped", async () => {
    const user = userEvent.setup();
    const playerMock = makeSpeechPlayerMock();
    const { recorder } = makeSpeechRecorderMock();
    const speechServiceMock: SpeechService = {
      synthesize: vi.fn(),
      transcribe: vi.fn(),
    };

    render(
      <InstantScanReadAlongPanel
        child={childFixture}
        ocrText="Mèo con đi học."
        speechPlayerOverride={playerMock}
        speechRecorderOverride={recorder}
        speechServiceOverride={speechServiceMock}
      />,
    );

    // 1. Whole-passage AI model reading
    await user.click(screen.getByTestId("instant-scan-listen-ai-btn"));
    expect(playerMock.playWithWordTimings).toHaveBeenCalledTimes(1);
    const [wordList, timedOpts] = (
      playerMock.playWithWordTimings as ReturnType<typeof vi.fn>
    ).mock.calls[0]!;
    expect(wordList).toEqual(["Mèo", "con", "đi", "học."]);
    expect(timedOpts).toMatchObject({
      text: "Mèo con đi học.",
      isPrivateBook: true,
      cacheScope: "PRIVATE",
    });
    expect(timedOpts).not.toHaveProperty("bypassSessionLock", true);

    // 2. Tap word "học." -> opens Vietnamese PhonicsLessonCard
    await user.click(screen.getByTestId("instant-scan-word-3"));
    const phonicsCard = await screen.findByTestId("phonics-lesson-card");
    expect(phonicsCard).toBeInTheDocument();
    expect(screen.getByTestId("phonics-focus-syllable")).toHaveTextContent(
      "học",
    );

    // Play single word sample & step-by-step phonics from card
    await user.click(screen.getByRole("button", { name: /Nghe từ/i }));
    expect(playerMock.play).toHaveBeenCalledWith(
      "học.",
      expect.objectContaining({
        wordSample: true,
        isPrivateBook: true,
        cacheScope: "PRIVATE",
      }),
    );

    await user.click(screen.getByRole("button", { name: /Nghe đánh vần/i }));
    expect(playerMock.playPhonicsLesson).toHaveBeenCalledTimes(1);
  });

  it("keeps an unfamiliar word private and offers only the approved whole word", async () => {
    const user = userEvent.setup();
    const player = makeSpeechPlayerMock();
    const analyzePhonics = vi.fn();
    render(
      <InstantScanReadAlongPanel
        ocrText="Bé xem robot."
        speechPlayerOverride={player}
        speechServiceOverride={{
          synthesize: vi.fn(),
          transcribe: vi.fn(),
          analyzePhonics,
        }}
      />,
    );
    await user.click(screen.getByTestId("instant-scan-word-2"));
    expect(screen.getByTestId("phonics-lesson-unsupported")).toBeVisible();
    await user.click(screen.getByRole("button", { name: "Nghe từ" }));
    expect(analyzePhonics).not.toHaveBeenCalled();
    expect(player.playPhonicsLesson).not.toHaveBeenCalled();
    expect(player.play).toHaveBeenCalledWith(
      "robot.",
      expect.objectContaining({ cacheScope: "PRIVATE" }),
    );
  });

  it("releases the spelling control when the selected narrator changes during preparation", async () => {
    const user = userEvent.setup();
    let reject!: (error: Error) => void;
    const play = vi
      .fn<SpeechPlayer["playPhonicsLesson"]>()
      .mockImplementationOnce(
        () =>
          new Promise<void>((_, fail) => {
            reject = fail;
          }),
      )
      .mockResolvedValue(undefined);
    session({ playPhonicsLesson: play, state: "loading" }, "Giấy trắng.");
    await user.click(screen.getByTestId("instant-scan-word-0"));
    const spell = () => screen.getByRole("button", { name: /Nghe đánh vần/i });
    await user.click(spell());
    expect(screen.getByTestId("phonics-preparing-indicator")).toBeVisible();
    expect(play).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        cacheScope: "PRIVATE",
        isPrivateBook: true,
        manualRequestAt: expect.any(Number),
      }),
    );
    await act(async () => {
      reject(new DOMException("Voice changed", "AbortError"));
    });
    expect(screen.queryByTestId("phonics-preparing-indicator")).toBeNull();
    expect(screen.queryByRole("button", { name: /Dừng đánh vần/i })).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
    await user.click(spell());
    expect(play).toHaveBeenCalledTimes(2);
  });

  it.each(["passage", "word", "phonics"] as const)(
    "offers the interrupted private %s from the start without enabling the microphone",
    async (mode) => {
      const user = userEvent.setup();
      const { recorder, player, transcribe } = session();
      const play = vi.mocked(
        mode === "passage"
          ? player.playWithWordTimings
          : mode === "word"
            ? player.play
            : player.playPhonicsLesson,
      );
      play.mockRejectedValueOnce(
        Object.assign(new Error("interrupted"), {
          name: "PartialPlaybackError",
        }),
      );
      if (mode === "passage")
        await user.click(screen.getByTestId("instant-scan-listen-ai-btn"));
      else {
        await user.click(screen.getByTestId("instant-scan-word-3"));
        await user.click(
          await screen.findByRole("button", {
            name: mode === "word" ? /Nghe từ/i : /Nghe đánh vần/i,
          }),
        );
      }
      const replay = await screen.findByRole("button", { name: "Nghe lại" });
      expect(screen.getByText(/Âm thanh bị gián đoạn/)).toBeVisible();
      expect(play).toHaveBeenCalledOnce();
      expect(recorder.start).not.toHaveBeenCalled();
      await user.click(replay);
      await waitFor(() => expect(play).toHaveBeenCalledTimes(2));
      expect(play.mock.calls[1][0]).toEqual(play.mock.calls[0][0]);
      expect(play.mock.calls[1][1]).toMatchObject({
        isPrivateBook: true,
        cacheScope: "PRIVATE",
      });
      expect(screen.queryByText(/Âm thanh bị gián đoạn/)).toBeNull();
      expect(recorder.start).not.toHaveBeenCalled();
      expect(transcribe).not.toHaveBeenCalled();
    },
  );

  it.each(["word", "background", "source"] as const)(
    "forgets a pending private audio replay on %s change",
    async (mode) => {
      const user = userEvent.setup();
      const { recorder, player, transcribe, rerender } = session();
      vi.mocked(player.playWithWordTimings).mockRejectedValueOnce(
        Object.assign(new Error("interrupted"), {
          name: "PartialPlaybackError",
        }),
      );
      await user.click(screen.getByTestId("instant-scan-listen-ai-btn"));
      expect(
        await screen.findByRole("button", { name: "Nghe lại" }),
      ).toBeVisible();
      if (mode === "word")
        await user.click(screen.getByTestId("instant-scan-word-0"));
      else if (mode === "source")
        rerender(
          <InstantScanReadAlongPanel
            child={childFixture}
            ownerId="parent-a"
            ocrText="Bé đi học."
            speechPlayerOverride={player}
            speechRecorderOverride={recorder}
            speechServiceOverride={{ synthesize: vi.fn(), transcribe }}
          />,
        );
      else fireEvent(document, new Event("viread:android-background"));
      expect(screen.queryByRole("button", { name: "Nghe lại" })).toBeNull();
      expect(screen.queryByText(/Âm thanh bị gián đoạn/)).toBeNull();
      expect(player.playWithWordTimings).toHaveBeenCalledOnce();
      expect(recorder.start).not.toHaveBeenCalled();
    },
  );

  it.each(["child", "family", "page"] as const)(
    "restores an idle scan when the %s changes during listening",
    async (kind) => {
      const user = userEvent.setup();
      const { recorder, player, transcribe, rerender } = session();
      await user.click(mic());
      expect(
        await screen.findByTestId("instant-scan-mic-stop-btn"),
      ).toBeEnabled();
      rerender(
        <InstantScanReadAlongPanel
          ownerId={kind === "family" ? "parent-b" : "parent-a"}
          child={
            kind === "child"
              ? { ...childFixture, id: "62000000-0000-4000-8000-000000000088" }
              : childFixture
          }
          ocrText={kind === "page" ? "Bé đi học." : "Mèo con đi học."}
          speechPlayerOverride={player}
          speechRecorderOverride={recorder}
          speechServiceOverride={{ synthesize: vi.fn(), transcribe }}
        />,
      );
      expect(recorder.cancel).toHaveBeenCalledWith({ retainStream: false });
      expect(mic()).toBeEnabled();
      expect(recorder.start).toHaveBeenCalledOnce();
      expect(transcribe).not.toHaveBeenCalled();
      expect(screen.queryByTestId("instant-scan-alignment-summary")).toBeNull();
    },
  );

  it("discards a private recognition waiting on the echo check when the child changes", async () => {
    const user = userEvent.setup();
    const gate = Promise.withResolvers<boolean>();
    const matchesRecentRecording = vi.fn(() => gate.promise);
    const local = vi
      .spyOn(preloader, "tryTranscribeWithWarmWasm")
      .mockResolvedValue({ handled: true, text: "Mèo con đi học" });
    const { recorder, player, transcribe, rerender } = session({
      matchesRecentRecording,
    });
    await user.click(mic());
    await user.click(pause());
    await waitFor(() => expect(matchesRecentRecording).toHaveBeenCalledOnce());
    rerender(
      <InstantScanReadAlongPanel
        ocrText="Mèo con đi học."
        ownerId="parent-a"
        child={{ ...childFixture, id: "62000000-0000-4000-8000-000000000087" }}
        speechPlayerOverride={player}
        speechRecorderOverride={recorder}
        speechServiceOverride={{ synthesize: vi.fn(), transcribe }}
      />,
    );
    await act(async () => {
      gate.resolve(false);
    });
    expect(mic()).toBeEnabled();
    expect(local).not.toHaveBeenCalled();
    expect(transcribe).not.toHaveBeenCalled();
    expect(screen.queryByTestId("instant-scan-alignment-summary")).toBeNull();
  });

  it("clears the highlighted scanned word when a passage aborts without a replacement", async () => {
    const user = userEvent.setup();
    session({
      playWithWordTimings: async (_words, options) => {
        options.onWordChange?.(2);
        throw new DOMException("Voice changed", "AbortError");
      },
    });
    await user.click(screen.getByTestId("instant-scan-listen-ai-btn"));
    expect(screen.getByTestId("instant-scan-word-2")).toHaveAttribute(
      "data-word-status",
      "idle",
    );
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("drops delayed highlighting, fallback audio and errors after changing words or leaving the page", async () => {
    const user = userEvent.setup();
    let reject!: (reason: Error) => void;
    const playTimed = vi.fn<SpeechPlayer["playWithWordTimings"]>(
      () =>
        new Promise<void>((_, fail) => {
          reject = fail;
        }),
    );
    const player = makeSpeechPlayerMock({ playWithWordTimings: playTimed });
    render(
      <InstantScanReadAlongPanel
        ocrText="Bé học bài."
        speechPlayerOverride={player}
      />,
    );
    for (const leave of [false, true]) {
      await user.click(screen.getByTestId("instant-scan-listen-ai-btn"));
      const [, options, fallback] = playTimed.mock.calls.at(-1)!;
      if (leave) {
        act(() => {
          document.dispatchEvent(new Event("viread:android-background"));
        });
      } else {
        await user.click(screen.getByTestId("instant-scan-word-1"));
      }
      await act(async () => {
        options.onWordChange?.(2);
        await fallback?.();
        reject(new Error("stale playback"));
      });
      expect(screen.getByTestId("instant-scan-word-2")).toHaveAttribute(
        "data-word-status",
        "idle",
      );
      expect(screen.queryByRole("alert")).toBeNull();
      expect(player.play).not.toHaveBeenCalled();
    }
    expect(player.stop).toHaveBeenCalledTimes(2);
  });

  it("reports what was heard without scoring a child or flagging an uncertain word", async () => {
    allowFixtureSpeechUpload();
    const user = userEvent.setup();
    const playerMock = makeSpeechPlayerMock();
    const { recorder } = makeSpeechRecorderMock();
    const speechServiceMock: SpeechService = {
      synthesize: vi.fn(),
      transcribe: vi.fn().mockResolvedValue({
        text: "Mèo con đi ngủ",
        language_code: "vi",
        language_probability: 0.98,
        words: null,
      }),
    };

    const { rerender } = render(
      <InstantScanReadAlongPanel
        ocrText="Mèo con đi học"
        speechPlayerOverride={playerMock}
        speechRecorderOverride={recorder}
        speechServiceOverride={speechServiceMock}
      />,
    );

    await user.click(screen.getByTestId("instant-scan-mic-start-btn"));
    expect(recorder.start).toHaveBeenCalledTimes(1);

    // Rerender so component observes mock getter recorder.isRecording === true
    rerender(
      <InstantScanReadAlongPanel
        ocrText="Mèo con đi học"
        speechPlayerOverride={playerMock}
        speechRecorderOverride={recorder}
        speechServiceOverride={speechServiceMock}
      />,
    );

    await user.click(screen.getByTestId("instant-scan-mic-stop-btn"));
    expect(recorder.stop).toHaveBeenCalledTimes(1);
    expect(speechServiceMock.transcribe).toHaveBeenCalledTimes(1);

    await waitFor(() => {
      expect(
        screen.getByTestId("instant-scan-alignment-summary"),
      ).toHaveTextContent("ViRead nghe được 3/4 từ");
    });
    expect(
      screen.getByTestId("instant-scan-alignment-summary"),
    ).not.toHaveTextContent("%");

    expect(screen.getByTestId("instant-scan-word-0")).toHaveAttribute(
      "data-word-status",
      "matched",
    );
    expect(screen.getByTestId("instant-scan-word-1")).toHaveAttribute(
      "data-word-status",
      "matched",
    );
    expect(screen.getByTestId("instant-scan-word-2")).toHaveAttribute(
      "data-word-status",
      "matched",
    );
    expect(screen.getByTestId("instant-scan-word-3")).toHaveAttribute(
      "data-word-status",
      "idle",
    );

    // Reset alignment
    await user.click(screen.getByTestId("instant-scan-reset-alignment-btn"));
    expect(
      screen.queryByTestId("instant-scan-alignment-summary"),
    ).not.toBeInTheDocument();
  });
});

describe("BookScannerScreen unmatched instant Read-Along & 1-tap private save integration", () => {
  it("requires fresh AI approval after edits before reading or saving", async () => {
    const user = userEvent.setup();
    const savedBookId = "77777777-8888-4999-8aaa-bbbbbbbbbbbb";
    const savedPageId = "cccccccc-dddd-4eee-8fff-111111111111";
    let capturedSaveForm: FormData | null = null;

    apiFetchFixture.mockImplementation(async (input, init) => {
      const url = new URL(String(input));
      const path = url.pathname;
      if (
        path ===
        `/reading/scan-page-ocr/jobs/${unmatchedOcrPayload.scan_job_id}/review`
      ) {
        const form = init?.body as FormData;
        expect(form.get("file")).toBeTruthy();
        return Response.json({
          ...unmatchedOcrPayload,
          ocr_text: form.get("text"),
          words: scanWords(String(form.get("text"))),
        });
      }
      if (path === `/profiles/children/${TEST_CHILD_ID}`) {
        return Response.json(childFixture);
      }
      if (path === "/reading/scan-page-ocr/jobs" && init?.method === "POST") {
        return Response.json(
          {
            job_id: unmatchedOcrPayload.scan_job_id,
            child_id: TEST_CHILD_ID,
            book_id: null,
            status: "SUCCEEDED",
            worker_online: true,
            created_at: "2026-11-28T07:00:00Z",
            updated_at: "2026-11-28T07:00:02Z",
            error_code: null,
            error_message: null,
            result: unmatchedOcrPayload,
          },
          { status: 202 },
        );
      }
      if (path === "/reading/scan-page-ocr/jobs" && init?.method === "GET") {
        return Response.json({ worker_online: true, jobs: [] });
      }
      if (
        path === "/books/my-books" &&
        (!init?.method || init.method === "GET")
      ) {
        return Response.json([
          {
            id: "99999999-1111-4222-8333-444444444444",
            title: "Sách Tiếng Việt Ở Nhà",
            author: null,
            min_grade: 2,
            max_grade: 2,
            lifecycle_status: "ACTIVE",
            visibility_scope: "PARENT_PRIVATE",
            moderation_status: "ACTIVE",
            suspended_reason: null,
            source_declaration: "[OWNED_PHYSICAL_BOOK]",
            committed_page_count: 3,
            pending_submission_count: 0,
            flagged_submission_count: 0,
            failed_submission_count: 0,
            ready_to_add_count: 0,
            readable_for_children: true,
            has_held_multipage_batch: false,
            privacy_notice: "Riêng tư",
            created_at: "2026-11-27T10:00:00Z",
          },
        ]);
      }
      if (path === "/books/my-books/from-scan" && init?.method === "POST") {
        capturedSaveForm = init.body as FormData;
        return Response.json(
          {
            book_id: savedBookId,
            page_id: savedPageId,
            page_number: 1,
            revision_id: "22222222-3333-4444-8555-666666666666",
            title: String(capturedSaveForm.get("title") || "Con mèo nhỏ"),
            visibility_scope: "PARENT_PRIVATE",
            reader_href: `/books/${savedBookId}?pageId=${savedPageId}`,
          },
          { status: 201 },
        );
      }
      throw new Error(`Unexpected path: ${path}`);
    });

    render(
      <WithSelectedChild childId={TEST_CHILD_ID}>
        <AppServicesProvider>
          <BookScannerScreen />
        </AppServicesProvider>
      </WithSelectedChild>,
    );

    await screen.findByRole("button", { name: /Chọn ảnh trang sách/i });
    const fileInput = screen.getByTestId(
      "local-ocr-file-input",
    ) as HTMLInputElement;
    await user.upload(fileInput, makePageFile("trang-sach-meo.png"));

    // Both CTAs are only available on a reviewed scan.
    expect(await screen.findByTestId("local-ocr-text")).toBeInTheDocument();
    const readNowBtn = screen.getByTestId("instant-scan-readalong-cta");
    const saveBtn = screen.getByTestId("save-scan-to-my-books-cta");
    expect(readNowBtn).toHaveTextContent("Đọc ngay cùng AI");
    expect(saveBtn).toHaveTextContent("Lưu vào Sách của tôi");

    // Inline quick-edit OCR diacritic fix before reading/saving
    await user.click(screen.getByTestId("scanner-quick-edit-ocr-btn"));
    const textarea = screen.getByTestId(
      "scanner-inline-ocr-textarea",
    ) as HTMLTextAreaElement;
    fireEvent.change(textarea, {
      target: {
        value: "Chú mèo nhỏ ngồi bên cửa sổ.\nTrời mùa thu mát lành.",
      },
    });
    expect(screen.queryByTestId("instant-scan-readalong-cta")).toBeNull();
    expect(screen.queryByTestId("save-scan-to-my-books-cta")).toBeNull();
    await user.click(screen.getByTestId("scanner-recheck"));
    expect(await screen.findByTestId("local-ocr-text")).toHaveTextContent(
      "Chú mèo nhỏ ngồi bên cửa sổ.",
    );

    // Click "Đọc ngay cùng AI" -> opens InstantScanReadAlongPanel with edited words
    await user.click(screen.getByTestId("instant-scan-readalong-cta"));
    expect(
      await screen.findByTestId("instant-scan-readalong-panel"),
    ).toBeInTheDocument();
    expect(screen.getByTestId("instant-scan-word-0")).toHaveTextContent("Chú");
    expect(
      screen.getByRole("button", { name: "Đọc dễ hơn" }),
    ).toBeInTheDocument();
    expect(screen.queryByRole("textbox")).toBeNull();

    // Click "Lưu vào Sách của tôi" -> opens modal with pre-filled title & attached file (no 2nd upload!)
    await user.click(screen.getByRole("button", { name: "Thu gọn" }));
    await user.click(screen.getByTestId("save-scan-to-my-books-cta"));
    const modal = await screen.findByTestId("save-scan-to-my-books-modal");
    expect(modal).toBeInTheDocument();
    expect(
      screen.getByTestId("save-scan-attached-file-chip"),
    ).toHaveTextContent("trang-sach-meo.png");

    const titleInput = screen.getByTestId(
      "save-scan-title-input",
    ) as HTMLInputElement;
    expect(titleInput.value).toBe("Chú mèo nhỏ ngồi bên cửa sổ");
    fireEvent.change(titleInput, {
      target: { value: "Truyện Chú Mèo Bên Cửa Sổ" },
    });

    await user.click(screen.getByTestId("save-scan-submit-btn"));

    const openSavedLink = await screen.findByTestId(
      "open-saved-scan-book-link",
    );
    expect(openSavedLink).toHaveAttribute(
      "href",
      `/books/${savedBookId}?pageId=${savedPageId}`,
    );

    expect(capturedSaveForm).not.toBeNull();
    expect(capturedSaveForm!.get("mode")).toBe("create_book");
    expect(capturedSaveForm!.get("title")).toBe("Truyện Chú Mèo Bên Cửa Sổ");
    expect(capturedSaveForm!.get("ocr_text")).toBe(
      "Chú mèo nhỏ ngồi bên cửa sổ.\nTrời mùa thu mát lành.",
    );
    expect(capturedSaveForm!.get("image")).toBeInstanceOf(File);
  });

  it("supports appending a scanned page to an existing book in Sách của tôi", async () => {
    const user = userEvent.setup();
    const existingBookId = "99999999-1111-4222-8333-444444444444";
    const appendedPageId = "dddddddd-eeee-4fff-8000-222222222222";
    let capturedAppendForm: FormData | null = null;

    apiFetchFixture.mockImplementation(async (input, init) => {
      const path = new URL(String(input)).pathname;
      if (path === `/profiles/children/${TEST_CHILD_ID}`) {
        return Response.json(childFixture);
      }
      if (path === "/reading/scan-page-ocr/jobs" && init?.method === "POST") {
        return Response.json(
          {
            job_id: unmatchedOcrPayload.scan_job_id,
            child_id: TEST_CHILD_ID,
            book_id: null,
            status: "SUCCEEDED",
            worker_online: true,
            created_at: "2026-11-28T07:00:00Z",
            updated_at: "2026-11-28T07:00:02Z",
            error_code: null,
            error_message: null,
            result: unmatchedOcrPayload,
          },
          { status: 202 },
        );
      }
      if (path === "/reading/scan-page-ocr/jobs" && init?.method === "GET") {
        return Response.json({ worker_online: true, jobs: [] });
      }
      if (path === "/books/my-books") {
        return Response.json([
          {
            id: existingBookId,
            title: "Sách Đọc Thêm Lớp 2",
            author: null,
            min_grade: 2,
            max_grade: 2,
            lifecycle_status: "ACTIVE",
            visibility_scope: "PARENT_PRIVATE",
            moderation_status: "ACTIVE",
            suspended_reason: null,
            source_declaration: "[OWNED_PHYSICAL_BOOK]",
            committed_page_count: 4,
            pending_submission_count: 0,
            flagged_submission_count: 0,
            failed_submission_count: 0,
            ready_to_add_count: 0,
            readable_for_children: true,
            has_held_multipage_batch: false,
            privacy_notice: "Riêng tư",
            created_at: "2026-11-27T10:00:00Z",
          },
        ]);
      }
      if (path === "/books/my-books/from-scan" && init?.method === "POST") {
        capturedAppendForm = init.body as FormData;
        return Response.json(
          {
            book_id: existingBookId,
            page_id: appendedPageId,
            page_number: 5,
            revision_id: "33333333-4444-4555-8666-777777777777",
            title: "Sách Đọc Thêm Lớp 2",
            visibility_scope: "PARENT_PRIVATE",
            reader_href: `/books/${existingBookId}?pageId=${appendedPageId}`,
          },
          { status: 201 },
        );
      }
      throw new Error(`Unexpected path: ${path}`);
    });

    render(
      <WithSelectedChild childId={TEST_CHILD_ID}>
        <AppServicesProvider>
          <BookScannerScreen />
        </AppServicesProvider>
      </WithSelectedChild>,
    );

    await screen.findByRole("button", { name: /Chọn ảnh trang sách/i });
    await user.upload(
      screen.getByTestId("local-ocr-file-input"),
      makePageFile("trang-5.png"),
    );

    await user.click(await screen.findByTestId("save-scan-to-my-books-cta"));
    await screen.findByTestId("save-scan-to-my-books-modal");

    await user.click(screen.getByTestId("save-scan-mode-append"));
    const select = await screen.findByTestId("save-scan-target-book-select");
    expect(select).toHaveValue(existingBookId);

    await user.click(screen.getByTestId("save-scan-submit-btn"));

    const openLink = await screen.findByTestId("open-saved-scan-book-link");
    expect(openLink).toHaveAttribute(
      "href",
      `/books/${existingBookId}?pageId=${appendedPageId}`,
    );
    expect(openLink).toHaveTextContent("Mở Trang 5 để đọc ngay");
    expect(capturedAppendForm!.get("mode")).toBe("append_page");
    expect(capturedAppendForm!.get("target_book_id")).toBe(existingBookId);
  });
});
