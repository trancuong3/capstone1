import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useKaraokeScoring } from "@/hooks/use-karaoke-scoring";
import * as signalMonitor from "@/lib/karaoke/microphone-signal";
import * as musicalDsp from "@/lib/karaoke/musical-dsp";
import { browserSingingProvider } from "@/lib/karaoke/recognition-provider";
import { getBrowserWasmSttClient } from "@/lib/reading/browser-wasm-stt";
import { canSendSpeech } from "@/lib/reading/device-stt-policy";
import * as voiceLock from "@/lib/reading/session-voice-lock";
import * as voiceStatus from "@/lib/reading/voice-engine-status";
import {
  delayDeviceRecognition,
  mockReadyDeviceTranscription,
} from "@/test/fixtures/on-device-transcription";
import { installSyntheticSpeechInput } from "@/test/fixtures/synthetic-speech-input";
import type { KaraokeLyrics } from "@/types/karaoke";

const lyrics: KaraokeLyrics = {
  format_version: 1,
  lines: [{ id: "line-1", text: "Bé đi học", start_ms: 0, end_ms: 3000 }],
};

describe("karaoke with the real browser segment recognizer and a synthetic microphone", () => {
  let mic: ReturnType<typeof installSyntheticSpeechInput>;
  beforeEach(() => {
    vi.useFakeTimers();
    mic = installSyntheticSpeechInput();
    vi.spyOn(signalMonitor, "monitorSingingTrack").mockImplementation(() => ({
      flush: vi.fn(),
      stop: vi.fn(),
    }));
    vi.spyOn(musicalDsp, "createBrowserMusicalMonitor").mockReturnValue(null);
    mockReadyDeviceTranscription("");
    expect(canSendSpeech()).toBe(false);
    expect(browserSingingProvider.supported()).toBe(true);
  });
  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("waits for device recognition before the mic and starts its permission timeout separately", async () => {
    const model = delayDeviceRecognition();
    const permission = deferMicrophone();
    const { result, unmount } = renderHook(() =>
      useKaraokeScoring(lyrics, () => 0),
    );
    const armed = vi.fn();
    await act(async () => {
      void result.current.arm().then(armed);
      await vi.advanceTimersByTimeAsync(20_000);
    });
    expect(mic.getUserMedia).not.toHaveBeenCalled();
    expect(model.init).toHaveBeenCalledOnce();
    expect(armed).not.toHaveBeenCalled();
    expect(result.current).toMatchObject({
      status: "arming",
      preparingSpeech: true,
      listening: false,
      error: null,
    });

    await act(async () => {
      model.release();
      await vi.advanceTimersByTimeAsync(14_990);
    });
    expect(armed).not.toHaveBeenCalled();
    expect(mic.getUserMedia).toHaveBeenCalledOnce();
    expect(result.current).toMatchObject({
      status: "arming",
      preparingSpeech: false,
    });
    await act(async () => {
      permission.release();
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(armed).toHaveBeenCalledExactlyOnceWith(true);
    expect(result.current.status).toBe("armed");
    expect(permission.track.stop).toHaveBeenCalledOnce();
    expect(result.current.listening).toBe(false);
    unmount();
    expect(mic.getUserMedia).toHaveBeenCalledOnce();
    expect(WebSocket).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each([
    "reset",
    "background",
    "unmount",
    "endPractice",
    "newLyrics",
  ] as const)(
    "never opens the mic after a late device model finishes following %s",
    async (action) => {
      const model = delayDeviceRecognition();
      const { result, unmount, rerender } = renderHook(
        (song: KaraokeLyrics) => useKaraokeScoring(song, () => 0),
        { initialProps: lyrics },
      );
      const armed = vi.fn();
      await act(async () => {
        void result.current
          .arm(action === "endPractice" ? "line-1" : undefined)
          .then(armed);
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(mic.getUserMedia).not.toHaveBeenCalled();
      const signal = model.init.mock.calls[0]?.[0];
      expect(signal?.aborted).toBe(false);
      if (action === "unmount") unmount();
      else if (action === "newLyrics")
        rerender({ ...lyrics, lines: [...lyrics.lines] });
      else
        act(() => {
          if (action === "background")
            document.dispatchEvent(new Event("viread:android-background"));
          else result.current[action]();
        });
      await act(async () => {
        model.release();
        await vi.advanceTimersByTimeAsync(30_000);
      });
      expect(signal?.aborted).toBe(true);
      expect(armed).toHaveBeenCalledExactlyOnceWith(false);
      expect(mic.getUserMedia).not.toHaveBeenCalled();
      if (action !== "unmount") {
        expect(result.current).toMatchObject({
          status: "idle",
          preparingSpeech: false,
        });
        unmount();
      }
      expect(WebSocket).not.toHaveBeenCalled();
      expect(fetch).not.toHaveBeenCalled();
    },
  );

  it("lets a second song request wait on the same device model without reviving the first mic", async () => {
    const model = delayDeviceRecognition();
    const { result, unmount } = renderHook(() =>
      useKaraokeScoring(lyrics, () => 0),
    );
    const superseded = vi.fn();
    const active = vi.fn();
    await act(async () => {
      void result.current.arm().then(superseded);
      void result.current.arm().then(active);
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(superseded).toHaveBeenCalledExactlyOnceWith(false);
    expect(active).not.toHaveBeenCalled();
    expect(mic.getUserMedia).not.toHaveBeenCalled();
    expect(model.init.mock.calls[0]?.[0]?.aborted).toBe(true);
    expect(model.init.mock.calls[1]?.[0]?.aborted).toBe(false);
    await act(async () => {
      model.release();
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(active).toHaveBeenCalledExactlyOnceWith(true);
    expect(mic.getUserMedia).toHaveBeenCalledOnce();
    expect(mic.tracks[0].stop).toHaveBeenCalledOnce();
    unmount();
  });

  it("keeps the mic closed on a device model failure and allows a later explicit retry", async () => {
    const model = delayDeviceRecognition();
    const { result, unmount } = renderHook(() =>
      useKaraokeScoring(lyrics, () => 0),
    );
    const armed = vi.fn();
    await act(async () => {
      void result.current.arm().then(armed);
      model.fail();
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(armed).toHaveBeenCalledExactlyOnceWith(false);
    expect(result.current).toMatchObject({
      status: "unavailable",
      preparingSpeech: false,
      listening: false,
    });
    expect(result.current.error).toMatch(/hát tự do/i);
    expect(mic.getUserMedia).not.toHaveBeenCalled();
    const retry = delayDeviceRecognition();
    const retried = vi.fn();
    await act(async () => {
      void result.current.arm().then(retried);
      retry.release();
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(retried).toHaveBeenCalledExactlyOnceWith(true);
    expect(mic.getUserMedia).toHaveBeenCalledOnce();
    unmount();
    expect(WebSocket).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each([false, true])(
    "prepares the selected local route with an upload grant and backend STT ready=%s",
    async (ready) => {
      vi.spyOn(voiceLock, "getSpeechUploadGrant").mockReturnValue(
        "test-allow-remote",
      );
      vi.spyOn(voiceStatus, "getVoiceEngineHealthForRouting").mockReturnValue({
        default_mode: "local_only",
        default_voice_id: "test",
        local: { available: true, stt_ready: ready, tts_ready: true },
        google: {
          stt_configured: false,
          tts_configured: false,
          stt_cooldown: false,
          tts_cooldown: false,
        },
      });
      expect(canSendSpeech()).toBe(true);
      const model = delayDeviceRecognition();
      const { result, unmount } = renderHook(() =>
        useKaraokeScoring(lyrics, () => 0),
      );
      const armed = vi.fn();
      await act(async () => {
        void result.current.arm().then(armed);
        await vi.advanceTimersByTimeAsync(1000);
      });
      if (!ready) {
        expect(mic.getUserMedia).not.toHaveBeenCalled();
        expect(model.init).toHaveBeenCalledOnce();
        expect(result.current.preparingSpeech).toBe(true);
        await act(async () => {
          model.release();
          await vi.advanceTimersByTimeAsync(0);
        });
      } else expect(model.init).not.toHaveBeenCalled();
      expect(armed).toHaveBeenCalledExactlyOnceWith(true);
      expect(mic.getUserMedia).toHaveBeenCalledOnce();
      unmount();
      expect(fetch).not.toHaveBeenCalled();
      expect(WebSocket).not.toHaveBeenCalled();
    },
  );

  it("does not score a song when the live device input failed after a successful probe", async () => {
    const { result, unmount } = renderHook(() =>
      useKaraokeScoring(lyrics, () => 0),
    );
    await act(async () => {
      void result.current.arm();
      await vi.advanceTimersByTimeAsync(5);
    });
    expect(result.current.status).toBe("armed");
    mic.getUserMedia.mockRejectedValueOnce(
      new DOMException("Denied", "NotAllowedError"),
    );
    await act(async () => {
      result.current.resume();
      await vi.advanceTimersByTimeAsync(5);
    });
    expect(result.current.status).toBe("unavailable");
    act(() => result.current.finish());
    expect(result.current.status).toBe("unavailable");
    expect(result.current.score).toBeNull();
    unmount();
  });

  function deferMicrophone() {
    const track = mic.makeTrack();
    const stream = new mic.LocalStream([track]);
    let release!: () => void;
    let refuse!: () => void;
    const pending = new Promise<typeof stream>((resolve, reject) => {
      release = () => resolve(stream);
      refuse = () => reject(new DOMException("Denied", "NotAllowedError"));
    });
    mic.getUserMedia.mockReturnValueOnce(pending);
    return { track, release, refuse };
  }

  it.each(["release", "refuse"] as const)(
    "keeps a late local-only permission result out of the next prompt (%s)",
    async (outcome) => {
      vi.spyOn(browserSingingProvider, "supported").mockReturnValue(false);
      const stale = deferMicrophone();
      const current = deferMicrophone();
      const { result, unmount } = renderHook(() =>
        useKaraokeScoring(lyrics, () => 0),
      );
      const first = vi.fn(),
        second = vi.fn();
      act(() => {
        void result.current.arm().then(first);
      });
      await act(async () => {
        document.dispatchEvent(new Event("viread:android-background"));
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(first).toHaveBeenCalledWith(false);
      await act(async () => {
        void result.current.arm().then(second);
        stale[outcome]();
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(stale.track.stop).toHaveBeenCalledTimes(
        outcome === "release" ? 1 : 0,
      );
      expect(second).not.toHaveBeenCalled();
      expect(result.current.status).toBe("arming");
      await act(async () => {
        current.release();
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(second).toHaveBeenCalledExactlyOnceWith(true);
      expect(current.track.stop).toHaveBeenCalledOnce();
      expect(result.current.sttAvailable).toBe(false);
      expect(WebSocket).not.toHaveBeenCalled();
      expect(fetch).not.toHaveBeenCalled();
      unmount();
    },
  );

  it("times out a local-only permission prompt and stops a later grant", async () => {
    vi.spyOn(browserSingingProvider, "supported").mockReturnValue(false);
    const late = deferMicrophone();
    const { result, unmount } = renderHook(() =>
      useKaraokeScoring(lyrics, () => 0),
    );
    const armed = vi.fn();
    await act(async () => {
      void result.current.arm().then(armed);
      await vi.advanceTimersByTimeAsync(14_999);
    });
    expect(armed).not.toHaveBeenCalled();
    await act(() => vi.advanceTimersByTimeAsync(1));
    expect(armed).toHaveBeenCalledExactlyOnceWith(false);
    expect(result.current.status).toBe("unavailable");
    await act(async () => {
      late.release();
      await vi.advanceTimersByTimeAsync(1);
    });
    expect(late.track.stop).toHaveBeenCalledOnce();
    expect(result.current.status).toBe("unavailable");
    expect(mic.getUserMedia).toHaveBeenCalledOnce();
    expect(fetch).not.toHaveBeenCalled();
    unmount();
  });

  it("stops a superseded local track without pausing the new capture", async () => {
    vi.spyOn(browserSingingProvider, "supported").mockReturnValue(false);
    const { result, unmount } = renderHook(() =>
      useKaraokeScoring(lyrics, () => 0),
    );
    await act(async () => {
      expect(await result.current.arm()).toBe(true);
    });
    const late = deferMicrophone();
    const current = deferMicrophone();
    await act(async () => {
      result.current.resume();
      result.current.pause();
      result.current.resume();
      current.release();
      await vi.advanceTimersByTimeAsync(1);
    });
    expect(result.current.listening).toBe(true);
    await act(async () => {
      late.release();
      await vi.advanceTimersByTimeAsync(15_100);
    });
    expect(late.track.stop).toHaveBeenCalledOnce();
    expect(current.track.stop).not.toHaveBeenCalled();
    expect(result.current.listening).toBe(true);
    expect(result.current.sttAvailable).toBe(false);
    unmount();
    expect(current.track.stop).toHaveBeenCalledOnce();
    expect(WebSocket).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });

  it("starts only on the first captured frames and never opens another mic for a closed track", async () => {
    const { makeTrack, feed, inputs, getUserMedia } = mic;
    const recognizer = browserSingingProvider.create()!;
    const onStart = vi.fn();
    recognizer.onstart = onStart;
    const ended = makeTrack();
    ended.stop();
    expect(() =>
      recognizer.start(ended as unknown as MediaStreamTrack),
    ).toThrow(expect.objectContaining({ name: "InvalidStateError" }));
    expect(getUserMedia).not.toHaveBeenCalled();
    const live = makeTrack();
    recognizer.start(live as unknown as MediaStreamTrack);
    await vi.advanceTimersByTimeAsync(0);
    expect(onStart).not.toHaveBeenCalled();
    expect(inputs).toHaveLength(1);
    const input = inputs[0].onaudioprocess!;
    feed(input);
    feed(input);
    expect(onStart).toHaveBeenCalledOnce();
    recognizer.abort();
    feed(input);
    expect(onStart).toHaveBeenCalledOnce();
    expect(getUserMedia).not.toHaveBeenCalled();
    expect(WebSocket).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each(["canceled", "completed"] as const)(
    "restores the full song and its live input handshake after %s line practice",
    async (practice) => {
      const song: KaraokeLyrics = {
        ...lyrics,
        lines: [
          ...lyrics.lines,
          { id: "line-2", text: "Bé về nhà", start_ms: 4000, end_ms: 6500 },
        ],
      };
      const createMonitor = vi.mocked(musicalDsp.createBrowserMusicalMonitor);
      const { result } = renderHook(() => useKaraokeScoring(song, () => 0));
      await act(async () => {
        expect(await result.current.arm()).toBe(true);
        result.current.resume();
        await vi.advanceTimersByTimeAsync(15);
      });
      await act(async () => mic.feed(mic.inputs.at(-1)!.onaudioprocess!));
      expect(result.current.listening).toBe(true);
      const first = createMonitor.mock.calls[0][0];
      expect(first.lyricSpans).toHaveLength(2);
      act(() => result.current.pause());
      if (practice === "canceled") {
        const delayed = deferMicrophone();
        const armed = vi.fn();
        await act(async () => {
          void result.current.arm("line-1").then(armed);
          await vi.advanceTimersByTimeAsync(5);
        });
        act(() => result.current.endPractice());
        await act(async () => delayed.release());
        expect(armed).toHaveBeenCalledWith(false);
      } else {
        await act(async () => {
          expect(await result.current.arm("line-1")).toBe(true);
          result.current.resume();
          await vi.advanceTimersByTimeAsync(15);
        });
        await act(async () => mic.feed(mic.inputs.at(-1)!.onaudioprocess!));
        expect(createMonitor.mock.calls.at(-1)![0].lyricSpans).toHaveLength(1);
        act(() => result.current.endPractice());
      }
      expect(result.current.status).toBe("paused");
      const prepared = vi.fn();
      await act(async () => {
        const input = result.current.startLiveInput();
        expect(input).toBeDefined();
        void input?.then(prepared);
        await vi.advanceTimersByTimeAsync(5);
      });
      expect(prepared).not.toHaveBeenCalled();
      const live = mic.inputs.at(-1)!.onaudioprocess!;
      await act(async () => mic.feed(live));
      expect(prepared).toHaveBeenCalledWith(true);
      expect(result.current.listening).toBe(false);
      act(() => result.current.resume());
      await act(async () => mic.feed(live));
      expect(result.current.listening).toBe(true);
      expect(createMonitor.mock.calls.at(-1)![0].lyricSpans).toEqual(
        first.lyricSpans,
      );
    },
  );

  it("releases the permission probe, shares the live input and never reopens on a stale frame", async () => {
    const { tracks, feed, inputs, getUserMedia } = mic;
    const decode = vi
      .spyOn(getBrowserWasmSttClient(), "transcribeSamples")
      .mockResolvedValue({ text: "Bé đi học", decodeMs: 28 });
    const { result, unmount } = renderHook(() =>
      useKaraokeScoring(lyrics, () => 0),
    );
    const armed = vi.fn();
    await act(async () => {
      void result.current.arm().then(armed);
      await vi.advanceTimersByTimeAsync(5);
    });
    expect(getUserMedia).toHaveBeenCalledOnce();
    expect(armed).toHaveBeenCalledWith(true);
    expect(tracks[0].stop).toHaveBeenCalledOnce();
    expect(inputs).toHaveLength(0);
    await act(async () => {
      result.current.resume();
      await vi.advanceTimersByTimeAsync(5);
    });
    expect(getUserMedia).toHaveBeenCalledTimes(2);
    expect(result.current.listening).toBe(false);
    const first = inputs[0].onaudioprocess!;
    act(() => feed(first));
    expect(result.current.listening).toBe(true);
    await act(() => vi.advanceTimersByTimeAsync(15_100));
    expect(result.current.listening).toBe(true);
    expect(tracks[1].stop).not.toHaveBeenCalled();
    act(() => result.current.pause());
    expect(tracks[1].stop).toHaveBeenCalledOnce();
    act(() => feed(first));
    expect(result.current.status).toBe("paused");
    expect(getUserMedia).toHaveBeenCalledTimes(2);
    await act(async () => {
      result.current.resume();
      await vi.advanceTimersByTimeAsync(5);
    });
    const second = inputs[1].onaudioprocess!;
    act(() => feed(first));
    expect(result.current.listening).toBe(false);
    act(() => feed(second));
    expect(result.current.listening).toBe(true);
    unmount();
    expect(tracks[2].stop).toHaveBeenCalledOnce();
    expect(decode).not.toHaveBeenCalled();
    expect(getUserMedia).toHaveBeenCalledTimes(3);
    expect(WebSocket).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });
});
