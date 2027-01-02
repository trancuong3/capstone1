/* ViRead Offline App Shell Service Worker (CSP-safe, strict privacy guardrails).
 *
 * Security & privacy invariants:
 * - Zero external scripts, zero eval, same-origin GET only.
 * - NEVER caches `/admin`, `/auth`, `/api`, `/offline`, `/books/my-books`,
 *   `viread-private-books`, authenticated requests, or `Cache-Control: private|no-store`
 *   responses in shared shell caches.
 * - Immediately purges partitioned `viread-offline-pack:*` caches on
 *   `VIREAD_PURGE_ACCOUNT_CACHE` message (logout / auth clear).
 */

const SHELL_CACHE_NAME = "viread-app-shell-v1";
const OFFLINE_PACK_CACHE_PREFIX = "viread-offline-pack:";

const PRECACHE_SHELL_URLS = [
  "/icon.svg",
  "/favicon.ico",
  "/workers/sherpa-stt-worker.js?v=5",
  "/workers/sherpa-tts-worker.js?v=5",
];

const DENYLIST_PATH_PREFIXES = [
  "/admin",
  "/auth",
  "/api/",
  "/offline/",
  "/books/my-books",
  "/studio/",
  "/voice/",
  "/reading/sessions",
];

function isPublicStaticAsset(pathname) {
  return (
    pathname.startsWith("/_next/static/") ||
    pathname.startsWith("/wasm/") ||
    pathname.startsWith("/workers/") ||
    pathname.startsWith("/images/") ||
    pathname.startsWith("/audio/word-samples/") ||
    pathname === "/icon.svg" ||
    pathname === "/favicon.ico"
  );
}

function isSafeAppShellNavigation(request, url) {
  if (request.mode !== "navigate") return false;
  const p = url.pathname;
  if (DENYLIST_PATH_PREFIXES.some((prefix) => p.startsWith(prefix))) {
    return false;
  }
  return (
    p === "/books" ||
    p.startsWith("/books/") ||
    p.startsWith("/reading/") ||
    p === "/reading-preparation" ||
    p === "/dashboard"
  );
}

function canCacheShellResponse(response) {
  if (!response || response.status !== 200 || response.type !== "basic") {
    return false;
  }
  const cc = (response.headers.get("Cache-Control") || "").toLowerCase();
  if (cc.includes("private") || cc.includes("no-store")) {
    return false;
  }
  return true;
}

function canServeStaticAsset(response, pathname) {
  if (!canCacheShellResponse(response)) return false;
  // Next dev reuses the same chunk URLs across builds. Cache Storage does not
  // enforce HTTP revalidation, so stale JS and new HTML could disagree even on
  // a reload. Also check old cache entries, without deleting offline books.
  if (!pathname.startsWith("/_next/static/")) return true;
  const policy = response.headers.get("Cache-Control") || "";
  return !/(?:^|,)\s*(?:no-cache\b|max-age\s*=\s*"?0"?\s*(?:,|$))/i.test(
    policy,
  );
}

async function prepareShell() {
  try {
    const cache = await caches.open(SHELL_CACHE_NAME);
    await Promise.allSettled(
      PRECACHE_SHELL_URLS.map(async (url) => {
        const response = await fetch(url, { credentials: "same-origin" });
        if (canCacheShellResponse(response)) await cache.put(url, response);
      }),
    );
  } catch {
    // A browser can deny CacheStorage even when the network is available.
    // The new worker must still replace a version without a network fallback.
  }
  await self.skipWaiting();
}

async function activateShell() {
  try {
    const keys = await caches.keys();
    await Promise.allSettled(
      keys
        .filter(
          (key) =>
            key.startsWith("viread-app-shell-") && key !== SHELL_CACHE_NAME,
        )
        .map(async (key) => caches.delete(key)),
    );
  } catch {
    // Only public shell cleanup is optional. Account purges are separate.
  }
  await self.clients.claim();
}

self.addEventListener("install", (event) => {
  event.waitUntil(prepareShell());
});

self.addEventListener("activate", (event) => {
  event.waitUntil(activateShell());
});

self.addEventListener("message", (event) => {
  const data = event.data;
  if (!data || typeof data !== "object") return;
  if (data.type === "VIREAD_PURGE_ACCOUNT_CACHE") {
    const parentId =
      typeof data.parentAccountId === "string" && data.parentAccountId.trim()
        ? data.parentAccountId.trim()
        : null;
    const prefix = parentId
      ? `${OFFLINE_PACK_CACHE_PREFIX}${encodeURIComponent(parentId)}:`
      : OFFLINE_PACK_CACHE_PREFIX;
    event.waitUntil(
      caches
        .keys()
        .then((keys) =>
          Promise.all(
            keys
              .filter((name) => name.startsWith(prefix))
              .map((name) => caches.delete(name)),
          ),
        ),
    );
  }
});

// Clone before the first await. The browser can consume the live response as
// soon as respondWith resolves, without waiting for a disk write.
async function rememberShellResponse(key, response, cache) {
  try {
    const copy = response.clone();
    const target = cache ?? (await caches.open(SHELL_CACHE_NAME));
    await target.put(key, copy);
  } catch {
    // A failed cache write must never turn a successful fetch into an error.
  }
}

// Storage can be denied, temporarily unavailable or full. Login still
// needs its stylesheet and scripts. Never retry a failed network request.
async function servePublicAsset(event, pathname) {
  const { request } = event;
  let cache;
  try {
    cache = await caches.open(SHELL_CACHE_NAME);
    const cached = await cache.match(request);
    if (canServeStaticAsset(cached, pathname)) return cached;
  } catch {
    return fetch(request);
  }
  const response = await fetch(request);
  if (canServeStaticAsset(response, pathname)) {
    event.waitUntil(rememberShellResponse(request, response, cache));
  }
  return response;
}

self.addEventListener("fetch", (event) => {
  const request = event.request;
  if (request.method !== "GET") return;
  if (request.headers.has("Authorization")) return;

  let url;
  try {
    url = new URL(request.url);
  } catch {
    return;
  }
  if (url.origin !== self.location.origin) return;
  if (
    DENYLIST_PATH_PREFIXES.some((prefix) => url.pathname.startsWith(prefix))
  ) {
    return;
  }

  if (isPublicStaticAsset(url.pathname)) {
    event.respondWith(servePublicAsset(event, url.pathname));
    return;
  }

  if (isSafeAppShellNavigation(request, url)) {
    event.respondWith(
      fetch(request)
        .then((networkResponse) => {
          if (canCacheShellResponse(networkResponse)) {
            event.waitUntil(
              rememberShellResponse(url.pathname, networkResponse),
            );
          }
          return networkResponse;
        })
        .catch(async () => {
          const cache = await caches.open(SHELL_CACHE_NAME);
          const exact = await cache.match(url.pathname);
          if (exact) return exact;
          if (url.pathname.startsWith("/reading/")) {
            const fallbackReading = await cache.match("/books");
            if (fallbackReading) return fallbackReading;
          }
          const fallbackDashboard = await cache.match("/dashboard");
          if (fallbackDashboard) return fallbackDashboard;
          throw new Error("OFFLINE_SHELL_UNAVAILABLE");
        }),
    );
  }
});
