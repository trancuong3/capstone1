import { afterEach, describe, expect, it, vi } from "vitest";
import { resetApiReadCacheForActorSwitch } from "@/lib/api/read-cache";
import {
  beginReadingStart,
  cancelReadingStart,
  takeReadingStart,
} from "@/lib/reading/reading-start-intent";

const target = {
  parentId: "parent",
  childId: "child",
  bookId: "book",
  pageId: "page",
  revisionId: "revision",
};
const created = {
  session_id: "session",
  selected_page_id: "page",
  selected_page_revision_id: "revision",
};
function take() {
  return takeReadingStart(created.session_id, target);
}

afterEach(() => {
  cancelReadingStart();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("A single explicit start from preparation", () => {
  it("requires an explicit tap, a matching server response and consumes it once", () => {
    expect(take()).toBe(false);
    beginReadingStart(target)?.bind(created);
    expect(take()).toBe(true);
    expect(take()).toBe(false);
    beginReadingStart(target)?.bind({
      ...created,
      selected_page_revision_id: "changed",
    });
    expect(take()).toBe(false);
    beginReadingStart(target)?.bind(created);
    expect(takeReadingStart("another-session", target)).toBe(false);
    expect(take()).toBe(false);
  });

  it.each(Object.keys(target))(
    "will not switch %s or reuse an invalidated tap",
    (field) => {
      beginReadingStart(target)?.bind(created);
      expect(
        takeReadingStart("session", { ...target, [field]: "different" }),
      ).toBe(false);
      expect(take()).toBe(false);
    },
  );

  it.each([
    "visibilitychange",
    "viread:android-background",
    "pagehide",
    "popstate",
    "pointerdown",
    "keydown",
  ])("cancels on %s before or after creating the session", (event) => {
    const emitter =
      event === "pagehide" || event === "popstate" ? window : document;
    const tap = beginReadingStart(target);
    emitter.dispatchEvent(new Event(event));
    tap?.bind(created);
    expect(take()).toBe(false);
    beginReadingStart(target)?.bind(created);
    emitter.dispatchEvent(new Event(event));
    expect(take()).toBe(false);
  });

  it("times out from the tap, including the server wait, and ignores stale callbacks", () => {
    vi.useFakeTimers();
    const first = beginReadingStart(target);
    const replacement = beginReadingStart(target);
    first?.bind(created);
    first?.clear();
    replacement?.bind(created);
    expect(take()).toBe(true);
    const slow = beginReadingStart(target);
    vi.advanceTimersByTime(12_000);
    slow?.bind(created);
    expect(take()).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("rejects a background page, a missing parent and even a switch back to the same account", () => {
    beginReadingStart(target)?.bind(created);
    resetApiReadCacheForActorSwitch();
    expect(take()).toBe(false);
    expect(beginReadingStart({ ...target, parentId: "" })).toBeUndefined();
    vi.spyOn(document, "hidden", "get").mockReturnValue(true);
    expect(beginReadingStart(target)).toBeUndefined();
  });
});
