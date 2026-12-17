import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  getApiActorGeneration,
  resetApiReadCacheForActorSwitch,
  invalidateApiReadCache,
} from "@/lib/api/read-cache";
import {
  leaveComfortNote,
  getComfortNote,
  dismissComfortNote,
  watchComfortNotes,
} from "@/lib/reading/comfort-note";

const first = { ownerId: "p1", childId: "c1" };
const sibling = { ownerId: "p1", childId: "c2" };
const other = { ownerId: "p2", childId: "c1" };
const twoHours = 2 * 60 * 60_000;

describe("in-tab reading comfort note", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    resetApiReadCacheForActorSwitch();
  });
  afterEach(() => {
    resetApiReadCacheForActorSwitch();
    vi.useRealTimers();
  });
  it("shows the first repeated signal only to the same parent and child, even across unrelated writes", () => {
    const saved = vi.fn();
    const unsubscribe = watchComfortNotes(saved);
    const token = getApiActorGeneration();
    leaveComfortNote(first, "near", token);
    leaveComfortNote(first, "narrow", token);
    expect(saved).toHaveBeenCalledTimes(1);
    expect(getComfortNote(other)).toBeNull();
    expect(getComfortNote(sibling)).toBeNull();
    dismissComfortNote(other);
    invalidateApiReadCache();
    expect(getComfortNote(first)).toBe("near");
    unsubscribe();
    dismissComfortNote(first);
    expect(getComfortNote(first)).toBeNull();
    expect(saved).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });
  it("expires siblings independently and does not extend the first reminder by repeating it", () => {
    const token = getApiActorGeneration();
    leaveComfortNote(first, "near", token);
    vi.advanceTimersByTime(1000);
    leaveComfortNote(first, "near", token);
    leaveComfortNote(sibling, "narrow", token);
    vi.advanceTimersByTime(twoHours - 1000);
    expect(getComfortNote(first)).toBeNull();
    expect(getComfortNote(sibling)).toBe("narrow");
    vi.advanceTimersByTime(1000);
    expect(getComfortNote(sibling)).toBeNull();
    expect(vi.getTimerCount()).toBe(0);
  });
  it("drops all notes and rejects late callbacks after logout, even when the original profile comes back", () => {
    const old = getApiActorGeneration();
    leaveComfortNote(first, "near", old);
    resetApiReadCacheForActorSwitch();
    leaveComfortNote(first, "near", old);
    expect(getComfortNote(first)).toBeNull();
    expect(vi.getTimerCount()).toBe(0);
  });
});
