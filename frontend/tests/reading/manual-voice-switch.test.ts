import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createManualVoiceSwitch } from "@/lib/reading/manual-voice-switch";

function active() {
  return {
    volume: 0.78,
    currentTime: 0.7,
    ended: false,
    muted: false,
    paused: false,
  };
}

describe("switching between reading a word and spelling it", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("lowers an active clip progressively before allowing a replacement", async () => {
    const el = active();
    const switcher = createManualVoiceSwitch(el);
    const result = switcher.prepare();
    const levels = [el.volume];
    for (let step = 0; step < 8; step++) {
      vi.advanceTimersByTime(4);
      levels.push(el.volume);
    }
    expect(levels[0]).toBeGreaterThan(0.6);
    expect(levels[0]).toBeLessThan(0.78);
    expect(levels.at(-1)).toBe(0);
    expect(new Set(levels).size).toBeGreaterThanOrEqual(7);
    expect(levels).toEqual([...levels].sort((a, b) => b - a));
    await expect(result).resolves.toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("only the latest tap wins and repeated taps do not restart the timer", async () => {
    const el = active();
    const switcher = createManualVoiceSwitch(el);
    const first = switcher.prepare();
    vi.advanceTimersByTime(16);
    const middleVolume = el.volume;
    const second = switcher.prepare();
    expect(el.volume).toBe(middleVolume);
    await expect(first).resolves.toBe(false);
    vi.advanceTimersByTime(16);
    await expect(second).resolves.toBe(true);
    expect(el.volume).toBe(0);
  });

  it("an explicit pause cancels a pending switch and restores the level on the paused element", async () => {
    const el = active();
    const switcher = createManualVoiceSwitch(el);
    const pending = switcher.prepare();
    vi.advanceTimersByTime(12);
    el.paused = true;
    switcher.cancel();
    expect(el.volume).toBe(0.78);
    expect(vi.getTimerCount()).toBe(0);
    await expect(pending).resolves.toBe(false);
    el.volume = 0.3;
    vi.advanceTimersByTime(300);
    expect(el.volume).toBe(0.3);
    el.paused = false;
    const next = switcher.prepare();
    vi.advanceTimersByTime(32);
    await expect(next).resolves.toBe(true);
  });

  it("restores the current clip when the child returns to it before the switch", async () => {
    const el = active();
    const switcher = createManualVoiceSwitch(el);
    const destination = switcher.prepare();
    vi.advanceTimersByTime(12);
    expect(el.volume).toBeLessThan(0.78);
    switcher.cancel();
    await expect(destination).resolves.toBe(false);
    vi.advanceTimersByTime(60);
    expect(el.volume).toBe(0.78);
    expect(el.paused).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("does not retain a timer or let an old tap run after stop, unmount or profile change", async () => {
    const el = active();
    const switcher = createManualVoiceSwitch(el);
    const pending = switcher.prepare();
    switcher.finish(false);
    el.volume = 0.62;
    vi.advanceTimersByTime(100);
    expect(el.volume).toBe(0.62);
    await expect(pending).resolves.toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("the requested word can start if the previous clip finishes naturally", async () => {
    const el = active();
    const switcher = createManualVoiceSwitch(el);
    const pending = switcher.prepare();
    el.ended = true;
    switcher.finish(true);
    await expect(pending).resolves.toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([
    { muted: true },
    { paused: true },
    { ended: true },
    { volume: 0 },
    { currentTime: 0 },
  ])("adds no wait when no audible media is playing %o", (state) => {
    const el = { ...active(), ...state };
    const initial = el.volume;
    expect(createManualVoiceSwitch(el).prepare()).toBeUndefined();
    expect(el.volume).toBe(initial);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(["ignore", "throw"])(
    "keeps playback usable when the device volume setter will %s",
    async (mode) => {
      const el = active();
      Object.defineProperty(el, "volume", {
        get: () => 1,
        set: () => {
          if (mode === "throw") throw new Error("Unavailable");
        },
      });
      const result = createManualVoiceSwitch(el).prepare();
      await expect(result).resolves.toBe(true);
      expect(vi.getTimerCount()).toBe(0);
    },
  );
});
