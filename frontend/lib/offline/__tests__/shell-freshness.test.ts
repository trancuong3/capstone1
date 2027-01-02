// @vitest-environment node
import { readFileSync } from "node:fs";
import path from "node:path";
import { runInNewContext } from "node:vm";
import { describe, expect, it, vi } from "vitest";

function asset(policy: string, payload: string) {
  return {
    type: "basic",
    status: 200,
    headers: new Headers({ "Cache-Control": policy }),
    payload,
    clone() {
      return this;
    },
  };
}
function harness(
  cachedPolicy: string,
  onlinePolicy: string,
  pathName = "/_next/static/chunks/app.css",
  cachedPath = pathName,
) {
  const origin = "http://localhost:3000";
  const old = asset(cachedPolicy, "old");
  const fresh = asset(onlinePolicy, "fresh");
  const cache = {
    match: vi.fn(async (request: Request) =>
      request.url === origin + cachedPath ? old : undefined,
    ),
    put: vi.fn(async () => {}),
  };
  const open = vi.fn(async () => cache);
  const keys = vi.fn(async () => [
    "viread-app-shell-old",
    "viread-app-shell-older",
    "viread-app-shell-v1",
    "viread-offline-pack:family",
    "other-site-cache",
  ]);
  const remove = vi.fn<(name: string) => Promise<boolean>>(async () => true);
  const skipWaiting = vi.fn(async () => {});
  const claim = vi.fn(async () => {});
  const fetch = vi.fn(async () => fresh);
  type Event = {
    request: Request;
    waitUntil: (value: Promise<unknown>) => void;
    respondWith: (value: Promise<unknown>) => void;
  };
  const handlers = new Map<string, (event: Event) => void>();
  runInNewContext(readFileSync(path.resolve("public/sw.js"), "utf8"), {
    self: {
      location: { origin },
      skipWaiting,
      clients: { claim },
      addEventListener: (type: string, handler: (event: Event) => void) =>
        handlers.set(type, handler),
    },
    caches: { open, keys, delete: remove },
    fetch,
    URL,
  });
  const request = new Request(origin + pathName);
  const writes: Promise<unknown>[] = [];
  function get(options: RequestInit = {}, navigate = false) {
    let response: Promise<unknown> | undefined;
    const incoming = new Request(request, options);
    if (navigate)
      Object.defineProperty(incoming, "mode", { value: "navigate" });
    handlers.get("fetch")!({
      request: incoming,
      waitUntil: (write) => writes.push(write),
      respondWith: (v) => {
        response = v;
      },
    });
    return response;
  }
  async function lifecycle(type: "install" | "activate") {
    const work: Promise<unknown>[] = [];
    handlers.get(type)!({
      request,
      waitUntil: (promise) => work.push(promise),
      respondWith: vi.fn(),
    });
    expect(work.length).toBeGreaterThan(0);
    await Promise.all(work);
  }
  return {
    get,
    fetch,
    open,
    cache,
    old,
    fresh,
    writes,
    keys,
    remove,
    skipWaiting,
    claim,
    lifecycle,
  };
}

describe("Offline shell keeps development assets and expiring responses fresh", () => {
  it.each(["open", "keys", "delete"] as const)(
    "activates the updated worker when optional shell cache %s is unavailable",
    async (failure) => {
      const h = harness("public", "public");
      const error = new Error("storage unavailable");
      if (failure === "open") h.open.mockRejectedValue(error);
      if (failure === "keys") h.keys.mockRejectedValueOnce(error);
      if (failure === "delete") h.remove.mockRejectedValueOnce(error);
      await h.lifecycle("install");
      expect(h.skipWaiting).toHaveBeenCalledOnce();
      await h.lifecycle("activate");
      expect(h.claim).toHaveBeenCalledOnce();
      expect(h.remove.mock.calls.map(([name]) => name)).toEqual(
        failure === "keys"
          ? []
          : ["viread-app-shell-old", "viread-app-shell-older"],
      );
      if (failure === "open") expect(await h.get()).toBe(h.fresh);
    },
  );

  it("handles synchronous storage denial without concealing activation errors", async () => {
    const h = harness("public", "public");
    const denied = () => {
      throw new Error("access denied");
    };
    h.open.mockImplementation(denied);
    h.keys.mockImplementation(denied);
    await h.lifecycle("install");
    expect(h.skipWaiting).toHaveBeenCalledOnce();
    h.claim.mockRejectedValueOnce(new Error("could not claim clients"));
    await expect(h.lifecycle("activate")).rejects.toThrow(
      "could not claim clients",
    );
    expect(h.claim).toHaveBeenCalledOnce();
  });

  it("requests the updated speech worker instead of replaying the cached v4 decoder", async () => {
    const client = readFileSync(
      path.resolve("lib/reading/browser-wasm-stt.ts"),
      "utf8",
    );
    const workerUrl = client.match(
      /new Worker\("([^"]+sherpa-stt-worker\.js[^"]*)"/,
    )?.[1];
    expect(workerUrl).toBeDefined();
    const shell = readFileSync(path.resolve("public/sw.js"), "utf8");
    expect(shell).toContain(`"${workerUrl}"`);
    const { get, fetch, cache, fresh } = harness(
      "public",
      "public",
      workerUrl,
      "/workers/sherpa-stt-worker.js?v=4",
    );
    expect(await get()).toBe(fresh);
    expect(fetch).toHaveBeenCalledOnce();
    expect(cache.put).toHaveBeenCalledOnce();
  });
  it.each([
    "must-revalidate, no-cache",
    "private, no-store",
    "public, max-age=0, must-revalidate",
    "NO-CACHE",
  ])("never reuses stale Next assets under %s", async (policy) => {
    const { get, fetch, cache, fresh } = harness(policy, policy);
    expect(await get()).toBe(fresh);
    expect(fetch).toHaveBeenCalledOnce();
    expect(cache.put).not.toHaveBeenCalled();
  });
  it.each(["open", "match"] as const)(
    "loads the real login assets even when CacheStorage.%s rejects",
    async (operation) => {
      const { get, fetch, open, cache, fresh } = harness("public", "no-cache");
      const unavailable = new DOMException(
        "Storage unavailable",
        "SecurityError",
      );
      if (operation === "open") open.mockRejectedValueOnce(unavailable);
      else cache.match.mockRejectedValueOnce(unavailable);
      expect(await get()).toBe(fresh);
      expect(fetch).toHaveBeenCalledOnce();
      expect(cache.put).not.toHaveBeenCalled();
    },
  );

  it("keeps the network response if storage is full", async () => {
    const { get, fetch, cache, fresh } = harness(
      "no-cache",
      "public, immutable",
    );
    cache.put.mockRejectedValueOnce(
      new DOMException("Full", "QuotaExceededError"),
    );
    expect(await get()).toBe(fresh);
    expect(fetch).toHaveBeenCalledOnce();
    expect(cache.put).toHaveBeenCalledOnce();
  });

  it.each(["/dashboard", "/_next/static/login.js"])(
    "keeps the live response if cache.put throws synchronously on %s",
    async (path) => {
      const { get, fetch, cache, fresh, writes } = harness(
        "no-cache",
        "public",
        path,
      );
      cache.put.mockImplementationOnce(() => {
        throw new DOMException("Storage denied", "SecurityError");
      });
      await expect(get({}, path === "/dashboard")).resolves.toBe(fresh);
      expect(fetch).toHaveBeenCalledOnce();
      expect(cache.put).toHaveBeenCalledOnce();
      expect(writes).toHaveLength(1);
      await Promise.all(writes);
    },
  );

  it("does not replace a live dashboard with an offline copy when opening storage fails", async () => {
    const { get, fetch, open, cache, fresh, writes } = harness(
      "public",
      "public",
      "/dashboard",
    );
    open.mockRejectedValue(new DOMException("Storage denied", "SecurityError"));
    await expect(get({}, true)).resolves.toBe(fresh);
    await Promise.all(writes);
    expect(open).toHaveBeenCalledOnce();
    expect(fetch).toHaveBeenCalledOnce();
    expect(cache.match).not.toHaveBeenCalled();
  });

  it("never stores private dashboard responses", async () => {
    const { get, open, fresh, writes } = harness(
      "public",
      "private",
      "/dashboard",
    );
    await expect(get({}, true)).resolves.toBe(fresh);
    expect(writes).toHaveLength(0);
    expect(open).not.toHaveBeenCalled();
  });

  it("continues serving fingerprinted production bundles offline", async () => {
    const immutable = "public, max-age=31536000, immutable";
    const { get, fetch, old } = harness(immutable, immutable);
    expect(await get()).toBe(old);
    expect(fetch).not.toHaveBeenCalled();
  });
  it("refreshes a stale entry with a new cacheable response", async () => {
    const { get, cache, fresh } = harness(
      "no-cache",
      "public, max-age=31536000, immutable",
    );
    expect(await get()).toBe(fresh);
    expect(cache.put).toHaveBeenCalledOnce();
  });
  it("keeps private routes and authorized requests out of the shared cache", () => {
    const { get, cache } = harness("public", "public", "/reading/sessions/abc");
    expect(get()).toBeUndefined();
    expect(cache.match).not.toHaveBeenCalled();
    expect(
      harness("public", "public").get({
        headers: { Authorization: "Test fixture" },
      }),
    ).toBeUndefined();
  });
});
