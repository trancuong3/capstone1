import { describe, expect, it, vi } from "vitest";
import {
  ComfortMonitor,
  compareComfortEpisodes,
  type ComfortSample,
} from "@/lib/reading-lab/comfort-monitor";

const neutral = {
  kind: "face",
  scale: 0.25,
  pitch: 0.46,
  tilt: 0,
  left: 0.23,
  right: 0.21,
  aspect: 4 / 3,
} as const;
const examples = {
  near: { ...neutral, scale: 0.34 },
  narrow: { ...neutral, left: 0.12, right: 0.11 },
  tilted: { ...neutral, tilt: 16 },
  blink: { ...neutral, left: 0.02, right: 0.02 },
  lighting: { kind: "lighting" },
  multiple: { kind: "multiple" },
  missing: { kind: "missing" },
  neutral,
} as const satisfies Record<string, ComfortSample>;

function replay() {
  const notify = vi.fn();
  const monitor = new ComfortMonitor(notify);
  let now = 0;
  function show(sample: keyof typeof examples, duration: number) {
    const end = now + duration;
    for (; now < end; now += 400) monitor.observe(examples[sample], now);
  }
  show("neutral", 3200);
  function episode(reason: keyof typeof examples) {
    show(reason, 13_600);
    show("neutral", 90000);
  }
  return { show, episode, notify };
}

describe("Parent reading comfort note", () => {
  it("demonstrates the actual distinction between one long and three separate changes without publishing notes", () => {
    for (const reason of ["near", "narrow"] as const) {
      expect(compareComfortEpisodes(reason, false)).toEqual({
        note: reason,
        checkpoints: [12, 108, 204].map((seconds) => ({
          seconds,
          prompted: true,
        })),
      });
      const once = compareComfortEpisodes(reason, true);
      expect(once.note).toBeNull();
      expect(once.checkpoints.map((c) => c.prompted)).toEqual([
        true,
        false,
        false,
      ]);
    }
    for (const reason of ["blink", "multiple", "lighting", "tilted"] as const) {
      expect(compareComfortEpisodes(reason, false).note).toBeNull();
    }
  });
  it.each(["near", "narrow"] as const)(
    "after three separate %s events, at most once for this session",
    (reason) => {
      const { episode, notify } = replay();
      episode(reason);
      episode(reason);
      expect(notify).not.toHaveBeenCalled();
      episode(reason);
      episode(reason);
      expect(notify.mock.calls).toEqual([[reason]]);
    },
  );
  it.each(["multiple", "lighting", "missing"] as const)(
    "does not connect observations across %s",
    (gap) => {
      const { episode, show, notify } = replay();
      episode("near");
      episode("near");
      show(gap, 400);
      show("neutral", 3200);
      episode("near");
      expect(notify).not.toHaveBeenCalled();
    },
  );
  it("does not use interrupted eyelid observations for a family note", () => {
    const { show, notify } = replay();
    for (let i = 0; i < 3; i++) {
      show("narrow", 6400);
      show("blink", 400);
      show("narrow", 6800);
      show("neutral", 92000);
    }
    expect(notify).not.toHaveBeenCalled();
  });
  it("rejects a long event, short releases, blinks and stale episodes", () => {
    const { show, episode, notify } = replay();
    for (let i = 0; i < 4; i++) {
      show("narrow", 96000);
      show("blink", 400);
      show("neutral", 800);
    }
    show("neutral", 620000);
    episode("narrow");
    episode("narrow");
    expect(notify).not.toHaveBeenCalled();
  });
  it("does not pool different changes or count tilts towards a parent note", () => {
    const { episode, notify } = replay();
    for (const v of [
      "near",
      "narrow",
      "near",
      "narrow",
      "tilted",
      "tilted",
      "tilted",
    ] as const)
      episode(v);
    expect(notify).not.toHaveBeenCalled();
  });
});
