import { describe, expect, it, vi } from "vitest";

import { deferService } from "@/components/providers/deferred-service";
import {
  resetApiReadCacheForActorSwitch,
  setApiReadCacheActorScope,
} from "@/lib/api/read-cache";

describe("deferService", () => {
  it("shares the first import without sharing requests or caching their results", async () => {
    const read = vi.fn(async (id: string, signal?: AbortSignal) => ({
      id,
      signal,
    }));
    const write = vi.fn(async (id: string) => id);
    const load = vi.fn(async () => ({ read, write }));
    const service = deferService(load, ["read", "write"]);
    const { read: readLater } = service;
    expect(service.read).toBe(readLater);
    expect(load).not.toHaveBeenCalled();

    const signal = new AbortController().signal;
    const [first, second, result] = await Promise.all([
      readLater("a", signal),
      service.read("a", signal),
      service.write("b"),
    ]);
    expect(load).toHaveBeenCalledOnce();
    expect(read).toHaveBeenCalledTimes(2);
    expect(first.signal).toBe(signal);
    expect(second).not.toBe(first);
    expect(result).toBe("b");
    expect(write).toHaveBeenCalledOnce();
    const subsequent = service.read("a");
    expect(read).toHaveBeenCalledTimes(3);
    await subsequent;
    expect(load).toHaveBeenCalledOnce();
  });

  it("skips an import for an already cancelled request", async () => {
    const read = vi.fn(async (id: string, signal: AbortSignal) => ({
      id,
      signal,
    }));
    const load = vi.fn(async () => ({ read }));
    const service = deferService(load, ["read"]);
    const controller = new AbortController();
    controller.abort();
    await expect(service.read("a", controller.signal)).rejects.toBe(
      controller.signal.reason,
    );
    expect(load).not.toHaveBeenCalled();
    expect(read).not.toHaveBeenCalled();
  });

  it("does not call an already-loaded service when the next caller is cancelled", async () => {
    const read = vi.fn(async (id: string, signal?: AbortSignal) => ({
      id,
      signal,
    }));
    const load = vi.fn(async () => ({ read }));
    const service = deferService(load, ["read"]);
    await service.read("warm");
    const controller = new AbortController();
    controller.abort();
    await expect(service.read("cancelled", controller.signal)).rejects.toBe(
      controller.signal.reason,
    );
    expect(read).toHaveBeenCalledExactlyOnceWith("warm");
    expect(load).toHaveBeenCalledOnce();
  });

  it("cancels one caller while the same chunk continues loading for another", async () => {
    const read = vi.fn<
      (id: string, options?: { signal: AbortSignal }) => Promise<string>
    >(async (id) => id);
    let complete!: () => void;
    const held = new Promise<void>((resolve) => {
      complete = resolve;
    });
    const load = vi.fn(async () => {
      await held;
      return { read };
    });
    const service = deferService(load, ["read"]);
    const controller = new AbortController();
    const cancelled = service.read("a", { signal: controller.signal });
    const live = service.read("b");
    controller.abort();
    try {
      const pending = Symbol("still waiting");
      const outcome = await Promise.race([
        cancelled.catch((error: unknown) => error),
        new Promise((resolve) => setTimeout(() => resolve(pending), 0)),
      ]);
      expect(outcome).toBe(controller.signal.reason);
      expect(read).not.toHaveBeenCalled();
    } finally {
      complete();
    }
    await expect(live).resolves.toBe("b");
    expect(read).toHaveBeenCalledExactlyOnceWith("b");
    expect(load).toHaveBeenCalledOnce();
  });

  it("allows a new import after a failed load without replaying a failed mutation", async () => {
    const offline = new Error("offline");
    const denied = new Error("denied");
    const write = vi.fn(async () => {
      throw denied;
    });
    const load = vi.fn(async () => ({ write })).mockRejectedValueOnce(offline);
    const service = deferService(load, ["write"]);

    await expect(service.write()).rejects.toBe(offline);
    expect(write).not.toHaveBeenCalled();
    await expect(service.write()).rejects.toBe(denied);
    expect(write).toHaveBeenCalledOnce();
    await expect(service.write()).rejects.toBe(denied);
    expect(write).toHaveBeenCalledTimes(2);
    expect(load).toHaveBeenCalledTimes(2);
  });

  it("blocks a delayed call after sign-out even if the original account returns", async () => {
    const write = vi.fn(async (id: string) => id);
    const service = deferService(async () => ({ write }), ["write"]);
    setApiReadCacheActorScope("parent-a");
    const stale = service.write("stale");
    resetApiReadCacheForActorSwitch();
    setApiReadCacheActorScope("parent-b");
    setApiReadCacheActorScope("parent-a");

    await expect(stale).rejects.toMatchObject({ name: "AbortError" });
    expect(write).not.toHaveBeenCalled();
    await expect(service.write("new")).resolves.toBe("new");
    expect(write).toHaveBeenCalledExactlyOnceWith("new");
  });
});
