import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  clearAllOfflineReadingPacks,
  enqueueOfflineReadingSession,
  listPendingOfflineSessions,
  subscribeOfflinePackChanges,
  syncPendingOfflineSessions,
} from "@/lib/offline/offline-reading-pack";

const { send } = vi.hoisted(() => ({ send: vi.fn() }));
vi.mock("@/lib/api/api-client", () => ({ requestApi: send }));

function queue(id: string, parent = "parent") {
  return enqueueOfflineReadingSession(parent, {
    clientSyncId: id,
    childId: "child",
    bookId: "book",
    startedAt: "2026-12-12T01:03:00Z",
    endedAt: "2026-12-12T01:04:00Z",
    pages: [{ page_id: "p1", page_revision_id: "r1", completed: false }],
  });
}
beforeEach(() => {
  vi.stubGlobal("indexedDB", undefined);
  send.mockReset();
});
afterEach(async () => {
  await clearAllOfflineReadingPacks();
  vi.unstubAllGlobals();
});

describe("manual offline session sync", () => {
  it("shares a save between the reader and the app's automatic sync", async () => {
    await queue("item-1");
    const results = await Promise.all([
      syncPendingOfflineSessions("parent"),
      syncPendingOfflineSessions("parent"),
    ]);
    expect(send).toHaveBeenCalledTimes(1);
    expect(results).toEqual([
      { syncedCount: 1, failedCount: 0 },
      { syncedCount: 1, failedCount: 0 },
    ]);
    expect(await listPendingOfflineSessions("parent")).toEqual([]);
  });

  it("does not retrigger automatic sync on failure and retries the same record", async () => {
    await queue("retry");
    send.mockRejectedValueOnce(new Error("Unavailable"));
    const changed = vi.fn();
    const unsubscribe = subscribeOfflinePackChanges(changed);
    try {
      expect(await syncPendingOfflineSessions("parent")).toEqual({
        syncedCount: 0,
        failedCount: 1,
      });
      expect(changed).not.toHaveBeenCalled();
      expect(await listPendingOfflineSessions("parent")).toHaveLength(1);
      expect(await syncPendingOfflineSessions("parent")).toEqual({
        syncedCount: 1,
        failedCount: 0,
      });
      expect(changed).toHaveBeenCalledOnce();
      expect(send).toHaveBeenCalledTimes(2);
      expect(send.mock.calls[0][3].body).toEqual(send.mock.calls[1][3].body);
    } finally {
      unsubscribe();
    }
  });

  it("keeps separately queued sessions while an earlier request is pending", async () => {
    let finish!: () => void;
    const delayed = new Promise<void>((done) => {
      finish = done;
    });
    send.mockReturnValueOnce(delayed);
    await queue("first");
    const first = syncPendingOfflineSessions("parent");
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    await queue("second");
    await queue("other", "another-parent");
    const later = syncPendingOfflineSessions("parent");
    finish();
    await Promise.all([first, later]);
    expect(send.mock.calls.map((args) => args[3].body.client_sync_id)).toEqual([
      "first",
      "second",
    ]);
    expect(await listPendingOfflineSessions("parent")).toHaveLength(0);
    expect(await listPendingOfflineSessions("another-parent")).toHaveLength(1);
  });

  it("leaves only failed saves pending across concurrent partial successes", async () => {
    await queue("outage");
    await queue("reachable");
    await queue("separate", "other");
    send.mockRejectedValueOnce(new Error("Unavailable"));
    const changed = vi.fn();
    const unsubscribe = subscribeOfflinePackChanges(changed);
    try {
      const [first, other, repeated] = await Promise.all([
        syncPendingOfflineSessions("parent"),
        syncPendingOfflineSessions("other"),
        syncPendingOfflineSessions(" parent "),
      ]);
      expect(first).toEqual({ syncedCount: 1, failedCount: 1 });
      expect(repeated).toEqual(first);
      expect(other).toEqual({ syncedCount: 1, failedCount: 0 });
      expect(send).toHaveBeenCalledTimes(3);
      expect(changed).toHaveBeenCalledTimes(2);
      expect(
        (await listPendingOfflineSessions("parent")).map(
          (record) => record.client_sync_id,
        ),
      ).toEqual(["outage"]);
      expect(await listPendingOfflineSessions("other")).toEqual([]);
    } finally {
      unsubscribe();
    }
  });
});
