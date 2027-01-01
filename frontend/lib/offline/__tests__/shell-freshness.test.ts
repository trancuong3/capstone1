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
  const fetch = vi.fn(async () => fresh);
  type Event = {
    request: Request;
    respondWith: (value: Promise<unknown>) => void;
  };
  const handlers = new Map<string, (event: Event) => void>();
  runInNewContext(readFileSync(path.resolve("public/sw.js"), "utf8"), {
    self: {
      location: { origin },
      addEventListener: (type: string, handler: (event: Event) => void) =>
        handlers.set(type, handler),
    },
    caches: { open: vi.fn(async () => cache) },
    fetch,
    URL,
  });
  const request = new Request(origin + pathName);
  function get(options: RequestInit = {}) {
    let response: Promise<unknown> | undefined;
    handlers.get("fetch")!({
      request: new Request(request, options),
      respondWith: (v) => {
        response = v;
      },
    });
    return response;
  }
  return { get, fetch, cache, old, fresh };
}

describe("Offline shell keeps development assets and expiring responses fresh", () => {
  it("requests the updated speech worker instead of replaying the cached v3 decoder", async () => {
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
      "/workers/sherpa-stt-worker.js?v=3",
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
