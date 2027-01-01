import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { useSpeechRecorder } from "@/hooks/use-speech-recorder";
import { canSendSpeech } from "@/lib/reading/device-stt-policy";
import {
  setSpeechUploadParent,
  setVoicePolicyPreferences,
} from "@/lib/reading/session-voice-lock";
import { prepareShortWordAudio } from "@/lib/reading/short-word-audio";

it.each([
  "before",
  "during",
  "before-stop",
  "after-stop",
  "after-copy",
  "never",
] as const)(
  "carries the most restrictive speech permission through a take (%s)",
  async (when) => {
    setSpeechUploadParent("fixture-parent");
    const online = {
      providerMode: "local_with_google_fallback" as const,
      allowGoogleSttFallback: true,
    };
    const local = { providerMode: "local_only" as const };
    setVoicePolicyPreferences(when === "before" ? local : online);
    const { result } = renderHook(() => useSpeechRecorder());
    try {
      await act(async () => result.current.start());
      if (when === "during") setVoicePolicyPreferences(local);
      setVoicePolicyPreferences(online);
      const cycleInAnotherTab = async () => {
        vi.resetModules();
        const tab = await import("@/lib/reading/session-voice-lock");
        tab.setSpeechUploadParent("fixture-parent");
        tab.setVoicePolicyPreferences(local);
        tab.setVoicePolicyPreferences(online);
      };
      if (when === "before-stop") await cycleInAnotherTab();
      let take!: Blob;
      await act(async () => {
        take = (await result.current.stop())!;
      });
      expect(take.size).toBeGreaterThan(0);
      if (when === "after-stop") await cycleInAnotherTab();
      const prepared = await prepareShortWordAudio(take);
      expect(prepared?.size).toBeGreaterThan(0);
      if (when === "after-copy") await cycleInAnotherTab();
      expect(canSendSpeech(take)).toBe(when === "never");
      expect(canSendSpeech(prepared)).toBe(when === "never");
    } finally {
      setVoicePolicyPreferences(local);
    }
  },
);

class FakeMediaRecorder {
  static instances: FakeMediaRecorder[] = [];
  static isTypeSupported = vi.fn<(type: string) => boolean>(() => false);
  state: RecordingState = "inactive";
  mimeType = "audio/webm";
  ondataavailable: ((event: BlobEvent) => void) | null = null;
  onstop: (() => void) | null = null;
  onerror: (() => void) | null = null;

  constructor(
    readonly stream: MediaStream,
    options?: MediaRecorderOptions,
  ) {
    this.mimeType = options?.mimeType ?? "audio/webm";
    FakeMediaRecorder.instances.push(this);
  }

  start(): void {
    this.state = "recording";
  }

  stop(): void {
    this.state = "inactive";
    this.ondataavailable?.({ data: new Blob(["spoken audio"]) } as BlobEvent);
    this.onstop?.();
  }
}

let previousMediaRecorder: PropertyDescriptor | undefined;
let previousMediaDevices: PropertyDescriptor | undefined;
let microphoneStream: MediaStream;
const stopTrack = vi.fn<() => void>();
const getUserMedia = vi.fn();

beforeEach(() => {
  FakeMediaRecorder.instances = [];
  FakeMediaRecorder.isTypeSupported.mockReset().mockReturnValue(false);
  previousMediaRecorder = Object.getOwnPropertyDescriptor(
    globalThis,
    "MediaRecorder",
  );
  previousMediaDevices = Object.getOwnPropertyDescriptor(
    navigator,
    "mediaDevices",
  );
  stopTrack.mockReset();
  const track = {
    readyState: "live",
    stop: () => {
      stopTrack();
    },
  } as unknown as MediaStreamTrack;
  microphoneStream = {
    getTracks: () => [track],
  } as unknown as MediaStream;
  getUserMedia.mockReset().mockResolvedValue(microphoneStream);
  vi.stubGlobal("MediaRecorder", FakeMediaRecorder);
  Object.defineProperty(navigator, "mediaDevices", {
    configurable: true,
    value: { getUserMedia },
  });
});

afterEach(() => {
  if (previousMediaRecorder) {
    Object.defineProperty(globalThis, "MediaRecorder", previousMediaRecorder);
  } else {
    Reflect.deleteProperty(globalThis, "MediaRecorder");
  }
  if (previousMediaDevices) {
    Object.defineProperty(navigator, "mediaDevices", previousMediaDevices);
  } else {
    Reflect.deleteProperty(navigator, "mediaDevices");
  }
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("useSpeechRecorder", () => {
  it.each(["audio/webm;codecs=opus", "audio/mp4"])(
    "selects supported MIME %s",
    async (mime) => {
      FakeMediaRecorder.isTypeSupported.mockImplementation(
        (type) => type === mime,
      );
      const { result } = renderHook(() => useSpeechRecorder());
      await act(async () => result.current.start());
      expect(FakeMediaRecorder.instances[0].mimeType).toBe(mime);
      await act(async () =>
        expect((await result.current.stop())?.type).toBe(mime),
      );
    },
  );

  it("bounds a missing onstop callback and releases the stream", async () => {
    vi.useFakeTimers();
    const { result } = renderHook(() => useSpeechRecorder());
    await act(async () => result.current.start());
    vi.spyOn(FakeMediaRecorder.instances[0], "stop").mockImplementation(() => {
      FakeMediaRecorder.instances[0].state = "inactive";
    });
    let outcome: Promise<unknown> = Promise.resolve();
    act(() => {
      outcome = result.current.stop().catch((error: unknown) => error);
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3001);
    });
    expect(await outcome).toMatchObject({
      message: "Microphone stop timed out.",
    });
    expect(stopTrack).toHaveBeenCalledOnce();
  });

  it("caps long capture without uploading truncated audio as valid evidence", async () => {
    vi.useFakeTimers();
    const { result } = renderHook(() => useSpeechRecorder());
    await act(async () => result.current.start());
    await act(async () => {
      await vi.advanceTimersByTimeAsync(300001);
    });
    await expect(result.current.stop()).rejects.toThrow("duration limit");
    expect(result.current.getQuality?.().status).toBe("INVALID_AUDIO");
    expect(stopTrack).toHaveBeenCalledOnce();
  });

  it("requests permission before capture and retains the prepared stream for retry audio", async () => {
    const { result, unmount } = renderHook(() => useSpeechRecorder());

    await act(async () => {
      await result.current.prepare();
    });
    expect(getUserMedia).toHaveBeenCalledWith({ audio: true });
    expect(FakeMediaRecorder.instances).toHaveLength(0);

    await act(async () => {
      await result.current.start({ retainStream: true });
    });
    expect(FakeMediaRecorder.instances).toHaveLength(1);
    expect(getUserMedia).toHaveBeenCalledOnce();

    let recording!: Blob | null;
    await act(async () => {
      recording = await result.current.stop();
    });
    expect(recording?.size).toBeGreaterThan(0);
    expect(stopTrack).not.toHaveBeenCalled();

    unmount();
    expect(stopTrack).toHaveBeenCalledOnce();
  });

  it("stops an active recording track when the hook unmounts", async () => {
    const { result, unmount } = renderHook(() => useSpeechRecorder());
    await act(async () => {
      await result.current.start();
    });
    expect(FakeMediaRecorder.instances[0].state).toBe("recording");

    unmount();
    expect(stopTrack).toHaveBeenCalledOnce();
  });

  it("stops microphone stream tracks on pagehide (page unload)", async () => {
    const { result } = renderHook(() => useSpeechRecorder());
    await act(async () => {
      await result.current.start({ retainStream: true });
    });
    expect(FakeMediaRecorder.instances[0].state).toBe("recording");

    act(() => {
      window.dispatchEvent(new Event("pagehide"));
    });
    expect(stopTrack).toHaveBeenCalledOnce();
    expect(result.current.getStream()).toBeNull();
    expect(result.current.isRecording).toBe(false);
  });

  it("cannot start capture after stop while microphone permission is pending", async () => {
    let grantPermission: (stream: MediaStream) => void = () => undefined;
    getUserMedia.mockReturnValueOnce(
      new Promise<MediaStream>((resolve) => {
        grantPermission = resolve;
      }),
    );
    const { result } = renderHook(() => useSpeechRecorder());
    let startOutcome: Promise<unknown> = Promise.resolve();
    act(() => {
      startOutcome = result.current.start().catch((error: unknown) => error);
    });
    await act(async () => {
      expect(await result.current.stop()).toBeNull();
      grantPermission(microphoneStream);
      await startOutcome;
    });
    expect(await startOutcome).toMatchObject({ name: "AbortError" });
    expect(FakeMediaRecorder.instances).toHaveLength(0);
    expect(stopTrack).toHaveBeenCalledOnce();
    expect(result.current.isRecording).toBe(false);
  });

  it("starts a fresh mic attempt immediately after stopping a pending permission request", async () => {
    let grantOld!: (stream: MediaStream) => void;
    const stopOld = vi.fn();
    const oldStream = {
      getTracks: () => [{ readyState: "live", stop: stopOld }],
    } as unknown as MediaStream;
    getUserMedia.mockReturnValueOnce(
      new Promise<MediaStream>((resolve) => {
        grantOld = resolve;
      }),
    );
    const { result } = renderHook(() => useSpeechRecorder());
    let first: Promise<unknown> = Promise.resolve();
    let retry: Promise<unknown> = Promise.resolve();
    act(() => {
      first = result.current
        .start({ mode: "child-passage" })
        .catch((e: unknown) => e);
    });
    try {
      await act(async () => {
        expect(await result.current.stop()).toBeNull();
        retry = result.current
          .start({ mode: "child-passage" })
          .catch((e: unknown) => e);
      });
      // The initial permission request is deliberately still unresolved.
      expect(getUserMedia).toHaveBeenCalledTimes(2);
      await act(async () => {
        expect(await retry).toBeUndefined();
      });
      expect(FakeMediaRecorder.instances).toHaveLength(1);
      expect(result.current.isRecording).toBe(true);
      expect(result.current.getStream()).toBe(microphoneStream);

      await act(async () => {
        grantOld(oldStream);
        expect(await first).toMatchObject({ name: "AbortError" });
      });
      expect(stopOld).toHaveBeenCalledOnce();
      expect(stopTrack).not.toHaveBeenCalled();
      expect(result.current.getStream()).toBe(microphoneStream);
      expect(result.current.isRecording).toBe(true);
    } finally {
      // Even on the failing baseline, settle the held request and release only test resources.
      grantOld(oldStream);
      await act(async () => {
        await Promise.all([first, retry]);
        result.current.cancel();
      });
    }
  });

  it("times out a stalled child-passage permission request and releases a late grant without affecting a retry", async () => {
    vi.useFakeTimers();
    let grant: (stream: MediaStream) => void = () => undefined;
    const lateStop = vi.fn();
    const lateStream = {
      getTracks: () => [{ stop: lateStop }],
    } as unknown as MediaStream;
    getUserMedia.mockReturnValueOnce(
      new Promise<MediaStream>((resolve) => {
        grant = resolve;
      }),
    );
    const { result } = renderHook(() => useSpeechRecorder());
    const failed = vi.fn();
    await act(async () => {
      void result.current.start({ mode: "child-passage" }).catch(failed);
      await vi.advanceTimersByTimeAsync(14_999);
    });
    expect(failed).not.toHaveBeenCalled();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });
    expect(failed).toHaveBeenCalledWith(
      expect.objectContaining({ name: "TimeoutError" }),
    );
    expect(result.current.isRecording).toBe(false);
    await act(async () => result.current.start({ mode: "child-passage" }));
    expect(getUserMedia).toHaveBeenCalledTimes(2);
    await act(async () => grant(lateStream));
    expect(lateStop).toHaveBeenCalledOnce();
    expect(stopTrack).not.toHaveBeenCalled();
    expect(FakeMediaRecorder.instances).toHaveLength(1);
    expect(result.current.getStream()).toBe(microphoneStream);
    expect(result.current.isRecording).toBe(true);
    act(() => result.current.cancel());
  });

  it("shares one permission deadline between countdown preparation and the first capture", async () => {
    vi.useFakeTimers();
    let grant!: (stream: MediaStream) => void;
    getUserMedia.mockReturnValueOnce(
      new Promise<MediaStream>((resolve) => {
        grant = resolve;
      }),
    );
    const { result } = renderHook(() => useSpeechRecorder());
    const prepareFailed = vi.fn();
    const captureFailed = vi.fn();
    await act(async () => {
      void result.current.prepare("child-passage").catch(prepareFailed);
      await vi.advanceTimersByTimeAsync(3_000);
      void result.current.start({ mode: "child-passage" }).catch(captureFailed);
      await vi.advanceTimersByTimeAsync(11_999);
    });
    expect(getUserMedia).toHaveBeenCalledOnce();
    expect(prepareFailed).not.toHaveBeenCalled();
    expect(captureFailed).not.toHaveBeenCalled();
    await act(async () => vi.advanceTimersByTimeAsync(1));
    for (const report of [prepareFailed, captureFailed]) {
      expect(report).toHaveBeenCalledWith(
        expect.objectContaining({ name: "TimeoutError" }),
      );
    }
    await act(async () => grant(microphoneStream));
    expect(stopTrack).toHaveBeenCalledOnce();
    expect(FakeMediaRecorder.instances).toHaveLength(0);
    expect(result.current.getStream()).toBeNull();
  });

  it("releases tracks even if cancelling the recorder throws", async () => {
    const { result } = renderHook(() => useSpeechRecorder());
    await act(async () => result.current.start());
    vi.spyOn(FakeMediaRecorder.instances[0], "stop").mockImplementationOnce(
      () => {
        throw new Error("Recorder already stopped");
      },
    );
    act(() => result.current.cancel());
    expect(stopTrack).toHaveBeenCalledOnce();
    expect(result.current.getStream()).toBeNull();
    expect(result.current.isRecording).toBe(false);
  });

  it("settles both callers when stop is requested before the final chunk arrives", async () => {
    const { result } = renderHook(() => useSpeechRecorder());
    await act(async () => result.current.start());
    const recorder = FakeMediaRecorder.instances[0];
    const stop = vi.spyOn(recorder, "stop").mockImplementation(() => {
      recorder.state = "inactive";
    });
    let firstSettled = false;
    let secondSettled = false;
    const recordings: Array<Blob | null> = [];
    await act(async () => {
      void result.current.stop().then((blob) => {
        firstSettled = true;
        recordings.push(blob);
      });
      void result.current.stop().then((blob) => {
        secondSettled = true;
        recordings.push(blob);
      });
      expect(firstSettled).toBe(false);
      expect(secondSettled).toBe(false);
      recorder.ondataavailable?.({
        data: new Blob(["final audio"]),
      } as BlobEvent);
      recorder.onstop?.();
    });
    expect(firstSettled).toBe(true);
    expect(secondSettled).toBe(true);
    expect(recordings).toHaveLength(2);
    expect(recordings.every((blob) => blob !== null && blob.size > 0)).toBe(
      true,
    );
    expect(recordings[0]).toBe(recordings[1]);
    expect(stop).toHaveBeenCalledOnce();
    expect(stopTrack).toHaveBeenCalledOnce();
  });

  it("shares concurrent prepare and start requests", async () => {
    const { result } = renderHook(() => useSpeechRecorder());
    await act(async () => {
      await Promise.all([result.current.prepare(), result.current.prepare()]);
    });
    expect(getUserMedia).toHaveBeenCalledOnce();
    await act(async () => {
      await Promise.all([result.current.start(), result.current.start()]);
    });
    expect(FakeMediaRecorder.instances).toHaveLength(1);
    act(() => result.current.cancel());
  });

  it("uses supported processing constraints and reports actual track settings", async () => {
    const getSupportedConstraints = vi.fn(() => ({
      echoCancellation: true,
      noiseSuppression: true,
    }));
    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: { getUserMedia, getSupportedConstraints },
    });
    const settings = { sampleRate: 48000, echoCancellation: true };
    microphoneStream.getTracks()[0].getSettings = () => settings;
    const { result } = renderHook(() => useSpeechRecorder());
    await act(async () => result.current.prepare());
    expect(getUserMedia).toHaveBeenCalledWith({
      audio: { echoCancellation: true, noiseSuppression: true },
    });
    expect(result.current.getSettings?.()).toEqual(settings);
    act(() => result.current.cancel());
  });

  it("retries unsupported constraints once with unconstrained audio", async () => {
    getUserMedia.mockRejectedValueOnce(
      new DOMException("Unsupported", "OverconstrainedError"),
    );
    const { result } = renderHook(() => useSpeechRecorder());
    await act(async () => result.current.prepare());
    expect(getUserMedia).toHaveBeenCalledTimes(2);
    expect(getUserMedia).toHaveBeenLastCalledWith({ audio: true });
    act(() => result.current.cancel());
  });

  it("releases late permission after unmount", async () => {
    let grant: (stream: MediaStream) => void = () => undefined;
    getUserMedia.mockReturnValueOnce(
      new Promise<MediaStream>((resolve) => {
        grant = resolve;
      }),
    );
    const { result, unmount } = renderHook(() => useSpeechRecorder());
    const pending = result.current.prepare().catch((error: unknown) => error);
    unmount();
    grant(microphoneStream);
    expect(await pending).toMatchObject({ name: "AbortError" });
    expect(stopTrack).toHaveBeenCalledOnce();
  });

  it("preserves a recorder failure for stop instead of returning a valid blob", async () => {
    const { result } = renderHook(() => useSpeechRecorder());
    await act(async () => result.current.start());
    act(() => FakeMediaRecorder.instances[0].onerror?.());
    await expect(result.current.stop()).rejects.toThrow(
      "Microphone recording failed",
    );
    expect(result.current.getQuality?.().status).toBe("INVALID_AUDIO");
    expect(stopTrack).toHaveBeenCalledOnce();
  });

  it("handles track disconnection without retaining the microphone", async () => {
    const track = microphoneStream.getTracks()[0];
    const target = new EventTarget();
    track.addEventListener = target.addEventListener.bind(target);
    track.removeEventListener = target.removeEventListener.bind(target);
    const { result } = renderHook(() => useSpeechRecorder());
    await act(async () => result.current.start({ retainStream: true }));
    act(() => {
      target.dispatchEvent(new Event("ended"));
    });
    await expect(result.current.stop()).rejects.toThrow("disconnected");
    expect(result.current.getStream()).toBeNull();
    expect(stopTrack).toHaveBeenCalledOnce();
  });

  it("notifies the latest consumer once on a live capture failure and can record again", async () => {
    const first = vi.fn();
    const latest = vi.fn();
    const { result, rerender } = renderHook(
      ({ onError }) => useSpeechRecorder(onError),
      { initialProps: { onError: first } },
    );
    await act(async () => result.current.start());
    const failed = FakeMediaRecorder.instances[0];
    const lateError = failed.onerror;
    rerender({ onError: latest });
    act(() => lateError?.());
    expect(first).not.toHaveBeenCalled();
    expect(latest).toHaveBeenCalledExactlyOnceWith(expect.any(Error));
    expect(result.current.isRecording).toBe(false);
    act(() => lateError?.());
    expect(latest).toHaveBeenCalledOnce();
    await expect(result.current.stop()).rejects.toThrow("recording failed");
    await act(async () => result.current.start());
    expect(result.current.isRecording).toBe(true);
    expect(result.current.getQuality?.().status).not.toBe("INVALID_AUDIO");
    act(() => result.current.cancel());
    expect(latest).toHaveBeenCalledOnce();
  });

  it("returns null when the recorder emits no chunks", async () => {
    const { result } = renderHook(() => useSpeechRecorder());
    await act(async () => result.current.start());
    const recorder = FakeMediaRecorder.instances[0];
    vi.spyOn(recorder, "stop").mockImplementation(() => {
      recorder.state = "inactive";
      recorder.onstop?.();
    });
    await act(async () => expect(await result.current.stop()).toBeNull());
  });

  it("does not hide denied microphone permission", async () => {
    const denied = new DOMException("Permission denied", "NotAllowedError");
    getUserMedia.mockRejectedValueOnce(denied);
    const { result } = renderHook(() => useSpeechRecorder());

    await expect(result.current.prepare()).rejects.toBe(denied);
    expect(FakeMediaRecorder.instances).toHaveLength(0);
  });

  it("keeps action callbacks referentially stable and live getAudioLevel while throttling UI audioLevel churn", async () => {
    let rafCallback: FrameRequestCallback | null = null;
    const origRaf = globalThis.requestAnimationFrame;
    const origCancelRaf = globalThis.cancelAnimationFrame;
    let fakeNow = 1_000;
    const nowSpy = vi
      .spyOn(performance, "now")
      .mockImplementation(() => fakeNow);
    let currentAmplitude = 0;

    class FakeAnalyser {
      fftSize = 2048;
      smoothingTimeConstant = 0.5;
      getFloatTimeDomainData(buf: Float32Array) {
        buf.fill(currentAmplitude);
      }
    }
    class FakeAudioContext {
      state: AudioContextState = "running";
      createMediaStreamSource() {
        return { connect: vi.fn(), disconnect: vi.fn() };
      }
      createAnalyser() {
        return new FakeAnalyser();
      }
      resume() {
        return Promise.resolve();
      }
      close() {
        return Promise.resolve();
      }
    }

    vi.stubGlobal("AudioContext", FakeAudioContext);
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
      rafCallback = cb;
      return 1;
    });
    vi.stubGlobal("cancelAnimationFrame", vi.fn());

    let renders = 0;
    try {
      const { result } = renderHook(() => {
        renders += 1;
        return useSpeechRecorder();
      });
      const initialPrepare = result.current.prepare;
      const initialStart = result.current.start;
      const initialStop = result.current.stop;
      const initialCancel = result.current.cancel;
      const initialGetAudioLevel = result.current.getAudioLevel;

      await act(async () => result.current.start({ mode: "short-word" }));
      const rendersAfterStart = renders;

      // First non-zero frames establish speaking + initial level (0 -> 20)
      currentAmplitude = 0.04; // rms=0.04 => level=20
      fakeNow = 1_020;
      act(() => rafCallback?.(fakeNow));
      fakeNow = 1_080;
      act(() => rafCallback?.(fakeNow));
      expect(result.current.isSpeaking).toBe(true);
      expect(result.current.getAudioLevel?.()).toBe(20);
      expect(result.current.audioLevel).toBe(20);

      // Tiny 1-3 point jitter within 200ms updates live ref without re-rendering UI
      const rendersAfterFirstLevel = renders;
      currentAmplitude = 0.044; // level=22 (delta=2 < 4)
      fakeNow = 1_120;
      act(() => rafCallback?.(fakeNow));
      currentAmplitude = 0.046; // level=23 (delta=3 < 4)
      fakeNow = 1_180;
      act(() => rafCallback?.(fakeNow));
      expect(result.current.getAudioLevel?.()).toBe(23);
      expect(result.current.audioLevel).toBe(20);
      expect(renders).toBe(rendersAfterFirstLevel);

      // After >= 200ms with >= 4 delta, UI updates once
      currentAmplitude = 0.06; // level=30 (delta=10 >= 4)
      fakeNow = 1_260;
      act(() => rafCallback?.(fakeNow));
      expect(result.current.getAudioLevel?.()).toBe(30);
      expect(result.current.audioLevel).toBe(30);
      expect(renders).toBeGreaterThan(rendersAfterStart);

      // Short, quiet syllables must remain visible long enough to perceive.
      // The real-time level used by VAD still drops to zero immediately.
      currentAmplitude = 0;
      fakeNow = 1_520;
      act(() => rafCallback?.(fakeNow));
      expect(result.current.audioLevel).toBe(0);
      currentAmplitude = 0.0024;
      fakeNow = 1_540;
      act(() => rafCallback?.(fakeNow));
      expect(result.current.audioLevel).toBe(1);
      currentAmplitude = 0;
      fakeNow = 1_588;
      act(() => rafCallback?.(fakeNow));
      expect(result.current.getAudioLevel?.()).toBe(0);
      expect(result.current.audioLevel).toBe(1);
      fakeNow = 1_780;
      act(() => rafCallback?.(fakeNow));
      expect(result.current.audioLevel).toBe(0);

      // Action callbacks stay 100% referentially stable across audio level updates
      expect(result.current.prepare).toBe(initialPrepare);
      expect(result.current.start).toBe(initialStart);
      expect(result.current.stop).toBe(initialStop);
      expect(result.current.cancel).toBe(initialCancel);
      expect(result.current.getAudioLevel).toBe(initialGetAudioLevel);

      act(() => result.current.cancel());
    } finally {
      nowSpy.mockRestore();
      vi.stubGlobal("requestAnimationFrame", origRaf);
      vi.stubGlobal("cancelAnimationFrame", origCancelRaf);
    }
  });
});
