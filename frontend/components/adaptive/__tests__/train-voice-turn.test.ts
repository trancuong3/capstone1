import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SegmentSpeechRecognitionLike } from "@/lib/reading/local-segment-speech-recognition";
import { listenToTrainReading } from "../train-voice-turn";

vi.mock("@/lib/api/speech-service", () => ({
  createSpeechService: () => ({}),
}));

let mic: SegmentSpeechRecognitionLike;
const opened = vi.fn<(instance: SegmentSpeechRecognitionLike) => void>();
class TestRecognition implements SegmentSpeechRecognitionLike {
  constructor() {
    opened(this);
  }
  continuous = false;
  interimResults = true;
  lang = "";
  maxAlternatives = 0;
  onend: SegmentSpeechRecognitionLike["onend"] = null;
  onresult: SegmentSpeechRecognitionLike["onresult"] = null;
  onerror: SegmentSpeechRecognitionLike["onerror"] = null;
  start = vi.fn();
  stop = vi.fn();
  abort = vi.fn();
}

function start(text = "trong trẻo") {
  const controller = new AbortController();
  let stop = () => {};
  const result = listenToTrainReading(text, controller.signal, (fn) => {
    stop = fn;
  });
  mic = opened.mock.lastCall![0];
  return { result, stop, controller };
}

function heard(transcript: string, isFinal = true, confidence = 0.99) {
  mic.onresult?.({
    resultIndex: 0,
    results: [{ isFinal, length: 1, 0: { transcript, confidence } }],
  });
}

describe("Reading train microphone evidence", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal("SpeechRecognition", TestRecognition);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });
  it("does not count a live silent microphone, even if stop never fires onend", async () => {
    const turn = start();
    expect(mic.lang).toBe("vi-VN");
    await vi.advanceTimersByTimeAsync(12000);
    await expect(turn.result).resolves.toBe("retry");
    expect(mic.stop).toHaveBeenCalledOnce();
    expect(mic.abort).toHaveBeenCalledOnce();
  });
  it("waits for a confident final on manual stop and releases the track", async () => {
    const turn = start();
    heard("trong trẻo", false);
    turn.stop();
    expect(mic.stop).toHaveBeenCalledOnce();
    heard("Trong trẻo.");
    await expect(turn.result).resolves.toBe("matched");
    expect(mic.abort).toHaveBeenCalledOnce();
  });
  it.each([
    ["trong treo", 0.99],
    ["trong trẻo", 0.1],
    ["trời nắng", 0.99],
  ] as const)(
    "rejects unsupported word evidence %s (%f)",
    async (text, confidence) => {
      const turn = start();
      heard(text, true, confidence);
      mic.onend?.();
      await expect(turn.result).resolves.toBe("retry");
    },
  );
  it("requires the end of a passage and matches Vietnamese text in order", async () => {
    const passage = "Buổi chiều yên ả, ánh nắng dịu nhẹ trải trên bàn học nhỏ.";
    const short = start(passage);
    heard("Buổi chiều yên ả, ánh nắng dịu nhẹ trải trên bàn");
    mic.onend?.();
    await expect(short.result).resolves.toBe("retry");
    const full = start(passage);
    heard(passage);
    await expect(full.result).resolves.toBe("matched");
  });
  it("offers touch fallback on denied permission and ignores stale events after cancellation", async () => {
    const denied = start();
    mic.onerror?.({ error: "not-allowed" });
    await expect(denied.result).resolves.toBe("unavailable");
    const cancelled = start();
    cancelled.controller.abort();
    heard("trong trẻo");
    await expect(cancelled.result).resolves.toBe("cancelled");
    expect(mic.onresult).toBeNull();
  });
});
