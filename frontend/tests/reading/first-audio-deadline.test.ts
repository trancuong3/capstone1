import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { playWithFirstAudioDeadline } from "@/lib/reading/first-audio-deadline";

const voice = vi.hoisted(() => ({
  deviceOnly: true,
  pending: "female" as string | null,
}));

vi.mock("@/lib/reading/device-teacher-voice", () => ({
  requiresDeviceTeacherVoice: () => voice.deviceOnly,
}));
vi.mock("@/lib/reading/browser-wasm-tts", () => ({
  isDeviceVoiceInitializing: (gender: string) => voice.pending === gender,
}));
vi.mock("@/lib/reading/session-voice-lock", () => ({
  getEffectiveTeacherPersona: () => ({ gender: "female" }),
}));

function attempt() {
  const discard = vi.fn();
  let start!: () => void;
  let finish!: () => void;
  const result = playWithFirstAudioDeadline(
    (onPlay) =>
      new Promise<void>((resolve) => {
        start = onPlay;
        finish = resolve;
      }),
    discard,
  ).catch((error: DOMException) => error.name);
  return { discard, result, start, finish };
}

describe("first audio deadline", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    voice.deviceOnly = true;
    voice.pending = "female";
  });
  afterEach(() => vi.useRealTimers());

  it.each([
    [false, "female"],
    [true, null],
    [true, "male"],
  ] as const)(
    "keeps the normal deadline for deviceOnly=%s, pending=%s",
    async (deviceOnly, pending) => {
      voice.deviceOnly = deviceOnly;
      voice.pending = pending;
      const play = attempt();
      await vi.advanceTimersByTimeAsync(16_000);
      expect(await play.result).toBe("TimeoutError");
      expect(play.discard).toHaveBeenCalledTimes(1);
    },
  );

  it("waits for the selected device voice and never clips a long lesson", async () => {
    const play = attempt();
    await vi.advanceTimersByTimeAsync(23_300);
    expect(play.discard).not.toHaveBeenCalled();
    voice.pending = null;
    play.start();
    await vi.advanceTimersByTimeAsync(45_000);
    play.finish();
    expect(await play.result).toBeUndefined();
    expect(play.discard).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("bounds the wait when the device never finishes loading", async () => {
    const play = attempt();
    await vi.advanceTimersByTimeAsync(35_999);
    expect(play.discard).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(await play.result).toBe("TimeoutError");
    expect(play.discard).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("clears the extended timer when playback is stopped", async () => {
    const play = attempt();
    await vi.advanceTimersByTimeAsync(17_000);
    play.finish();
    expect(await play.result).toBeUndefined();
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(45_000);
    expect(play.discard).not.toHaveBeenCalled();
  });
});
