import { getAbortReason, raceWithSignal } from "@/lib/api/cold-start-retry";
import {
  clearApiReadCache,
  getApiActorGeneration,
  registerCacheResetListener,
  setApiReadCacheActorScope,
  setApiReadCacheEnabled,
} from "@/lib/api/read-cache";
import { createBrowserSupabaseClient } from "@/lib/supabase/client";
import { mayShareEarlierRefresh } from "@/lib/supabase/renewal-owner";

const TOKEN_REFRESH_SAFETY_WINDOW_MS = 30_000;
const MAX_LOCAL_TOKEN_CACHE_MS = 15_000;
const AUTH_LOOKUP_TIMEOUT_MS = 10_000;

interface CachedTokenState {
  readonly accessToken: string;
  readonly generation: number;
  readonly expiresAtMs: number;
}

interface InflightTokenRefresh {
  readonly generation: number;
  promise: Promise<string | null>;
  waiters: number;
}

interface InflightTokenLookup {
  readonly generation: number;
  promise: Promise<string>;
  waiters: number;
  abandoned: boolean;
  cancelTimeout: () => void;
}

class UnauthorizedLookupError extends Error {
  constructor() {
    super("UNAUTHORIZED_LOOKUP");
    this.name = "UnauthorizedLookupError";
  }
}

let inflightTokenLookup: InflightTokenLookup | null = null;
let inflightTokenRefresh: InflightTokenRefresh | null = null;
// The SDK can keep an HTTP request alive after our last waiter leaves.
// Its singleton shares that request even across a new sign-in.
const sdkRenewals = new WeakMap<object, InflightTokenRefresh>();
let cachedTokenState: CachedTokenState | null = null;
let authListenerClient: object | null = null;
const initializedClients = new WeakSet<object>();

export function resetBrowserAuthCache(): void {
  if (inflightTokenLookup) {
    inflightTokenLookup.abandoned = true;
    inflightTokenLookup.cancelTimeout();
    inflightTokenLookup = null;
  }
  inflightTokenRefresh = null;
  cachedTokenState = null;
  authListenerClient = null;
}

registerCacheResetListener(resetBrowserAuthCache, { onActorSwitch: false });

export function invalidateBrowserTokenCache(failedToken?: string): void {
  if (!failedToken || cachedTokenState?.accessToken === failedToken)
    cachedTokenState = null;
}

function cacheToken(accessToken: string, expiresAt?: number | null) {
  const limit = Date.now() + MAX_LOCAL_TOKEN_CACHE_MS;
  cachedTokenState = {
    accessToken,
    generation: getApiActorGeneration(),
    expiresAtMs:
      typeof expiresAt === "number"
        ? Math.min(limit, expiresAt * 1000 - TOKEN_REFRESH_SAFETY_WINDOW_MS)
        : limit,
  };
}

export interface BrowserAccessTokenOptions {
  readonly onUnauthorized: () => Error;
  readonly signal?: AbortSignal;
}

/**
 * Gom các yêu cầu khởi tạo/đọc phiên đồng thời để nhiều API không hỏi lại SDK cùng lúc.
 * Chỉ cache token ngắn hạn khi theo dõi được sự kiện đổi phiên; trả lỗi khi không có phiên hợp lệ.
 */
export async function getBrowserAccessToken({
  onUnauthorized,
  signal,
}: BrowserAccessTokenOptions): Promise<string> {
  if (signal?.aborted) {
    throw getAbortReason(signal);
  }

  const generation = getApiActorGeneration();
  if (
    cachedTokenState?.generation === generation &&
    cachedTokenState.expiresAtMs > Date.now()
  ) {
    return cachedTokenState.accessToken;
  }

  if (inflightTokenLookup?.generation !== generation) {
    let lookupTimedOut = false;
    let timeoutId: ReturnType<typeof setTimeout> | undefined;
    const entry: InflightTokenLookup = {
      generation,
      promise: Promise.resolve(""),
      waiters: 0,
      abandoned: false,
      cancelTimeout: () => {
        if (timeoutId !== undefined) {
          clearTimeout(timeoutId);
          timeoutId = undefined;
        }
      },
    };

    const rawLookupPromise = (async (): Promise<string> => {
      const supabase = createBrowserSupabaseClient();
      const auth = supabase.auth as unknown as {
        initialize?: () => Promise<{ error: unknown | null }>;
        getSession: () => Promise<{
          data: {
            session: {
              access_token?: string | null;
              expires_at?: number | null;
              user?: { id?: string | null } | null;
            } | null;
          };
          error: unknown | null;
        }>;
        onAuthStateChange?: (
          callback: (
            event: string,
            session: {
              access_token?: string | null;
              expires_at?: number | null;
              user?: { id?: string | null } | null;
            } | null,
          ) => void,
        ) => { data?: { subscription?: { unsubscribe?: () => void } } };
      };

      const supportsReactiveAuthEvents =
        typeof auth.onAuthStateChange === "function";
      if (supportsReactiveAuthEvents) {
        setApiReadCacheEnabled(true);
      }
      if (supportsReactiveAuthEvents && authListenerClient !== auth) {
        authListenerClient = auth;
        auth.onAuthStateChange?.((event, session) => {
          if (event === "SIGNED_OUT" || !session?.access_token) {
            cachedTokenState = null;
            setApiReadCacheActorScope(null);
            clearApiReadCache();
            return;
          }

          setApiReadCacheActorScope(session.user?.id);
          cacheToken(session.access_token, session.expires_at);
        });
      }

      if (typeof auth.initialize === "function") {
        const shouldInitialize =
          !supportsReactiveAuthEvents || !initializedClients.has(auth);
        if (shouldInitialize) {
          const { error: initializationError } = await auth.initialize();
          if (initializationError) {
            throw new UnauthorizedLookupError();
          }
          if (supportsReactiveAuthEvents) {
            initializedClients.add(auth);
          }
        }
      }

      const { data, error } = await auth.getSession();
      if (entry.abandoned || generation !== getApiActorGeneration())
        throw new UnauthorizedLookupError();
      const token = data.session?.access_token;
      if (error || typeof token !== "string" || !token) {
        cachedTokenState = null;
        throw new UnauthorizedLookupError();
      }

      if (supportsReactiveAuthEvents && !lookupTimedOut && !entry.abandoned) {
        const userId = data.session?.user?.id ?? null;
        if (userId) setApiReadCacheActorScope(userId);
        cacheToken(token, data.session?.expires_at);
      }

      return token;
    })();
    rawLookupPromise.catch(() => undefined);

    const timeoutPromise = new Promise<never>((_resolve, reject) => {
      timeoutId = setTimeout(() => {
        lookupTimedOut = true;
        if (
          generation === getApiActorGeneration() &&
          inflightTokenLookup === entry
        )
          cachedTokenState = null;
        reject(new UnauthorizedLookupError());
      }, AUTH_LOOKUP_TIMEOUT_MS);
    });

    entry.promise = Promise.race([rawLookupPromise, timeoutPromise]).finally(
      () => {
        entry.cancelTimeout();
        if (inflightTokenLookup === entry) {
          inflightTokenLookup = null;
        }
      },
    );
    entry.promise.catch(() => undefined);
    inflightTokenLookup = entry;
  }

  const activeEntry = inflightTokenLookup;
  activeEntry.waiters += 1;

  return await new Promise<string>((resolve, reject) => {
    let settled = false;

    // Nhiều màn hình có thể chờ cùng một lần đọc phiên. Hủy một màn hình chỉ bỏ lượt chờ
    // của nó, đến người chờ cuối cùng mới bỏ kết quả chung.
    const onAbort = () => {
      if (settled) return;
      settled = true;
      activeEntry.waiters = Math.max(0, activeEntry.waiters - 1);
      // Nhiều yêu cầu có thể cùng chờ một phiên. Chỉ bỏ lần
      // tra cứu chung khi không còn bên nào cần kết quả.
      if (activeEntry.waiters === 0) {
        activeEntry.abandoned = true;
        activeEntry.cancelTimeout();
        if (inflightTokenLookup === activeEntry) {
          inflightTokenLookup = null;
        }
      }
      reject(getAbortReason(signal));
    };

    if (signal?.aborted) {
      onAbort();
      return;
    }
    signal?.addEventListener("abort", onAbort, { once: true });

    activeEntry.promise.then(
      (token) => {
        if (settled) return;
        settled = true;
        signal?.removeEventListener("abort", onAbort);
        resolve(token);
      },
      () => {
        if (settled) return;
        settled = true;
        signal?.removeEventListener("abort", onAbort);
        reject(onUnauthorized());
      },
    );
  });
}

/**
 * Coalesces concurrent 401-triggered `supabase.auth.refreshSession()` calls so
 * parallel API failures perform at most one token refresh round-trip.
 */
export async function refreshBrowserAccessToken(
  failedToken: string,
  signal: AbortSignal,
): Promise<string | null> {
  if (signal.aborted) throw getAbortReason(signal);
  const generation = getApiActorGeneration();
  if (
    cachedTokenState?.generation === generation &&
    cachedTokenState.expiresAtMs > Date.now() &&
    cachedTokenState.accessToken !== failedToken
  ) {
    return cachedTokenState.accessToken;
  }

  // Chỉ chia sẻ lượt làm mới còn người chờ trong cùng một phiên.
  // SDK có thể trả kết quả sau khi mọi yêu cầu đã hết hạn.
  if (inflightTokenRefresh?.generation !== generation) {
    const entry: InflightTokenRefresh = {
      generation,
      waiters: 0,
      promise: Promise.resolve(null),
    };
    inflightTokenRefresh = entry;
    entry.promise = renewToken(entry, failedToken);
  }
  const active = inflightTokenRefresh;
  active.waiters++;
  try {
    return await raceWithSignal(active.promise, signal);
  } finally {
    active.waiters--;
    if (active.waiters === 0 && inflightTokenRefresh === active)
      inflightTokenRefresh = null;
  }
}

async function renewSession(
  shared: ReturnType<typeof createBrowserSupabaseClient>["auth"],
  entry: InflightTokenRefresh,
) {
  const previous = sdkRenewals.get(shared);
  const separate =
    (previous && previous.generation !== entry.generation) ||
    mayShareEarlierRefresh();
  // Only overlapping, distinct accounts need an independent SDK operation.
  // Let Supabase manage cookie rotation and its stale-session commit guard.
  const client = separate
    ? createBrowserSupabaseClient("isolated-renewal").auth
    : shared;
  sdkRenewals.set(client, entry);
  try {
    return await client.refreshSession();
  } finally {
    if (sdkRenewals.get(client) === entry) sdkRenewals.delete(client);
    if (client !== shared) await client.dispose();
  }
}

async function renewToken(entry: InflightTokenRefresh, failedToken: string) {
  try {
    const auth = createBrowserSupabaseClient().auth;
    if (typeof auth.refreshSession !== "function") return null;
    const result = await renewSession(auth, entry);
    if (
      entry !== inflightTokenRefresh ||
      entry.generation !== getApiActorGeneration()
    )
      return null;
    const refreshedToken = result.data?.session?.access_token;
    if (
      result.error ||
      typeof refreshedToken !== "string" ||
      !refreshedToken ||
      refreshedToken === failedToken
    ) {
      return null;
    }

    const supportsReactiveAuthEvents =
      typeof auth.onAuthStateChange === "function";
    if (supportsReactiveAuthEvents) {
      const userId = result.data.session?.user?.id ?? null;
      if (userId) setApiReadCacheActorScope(userId);
      cacheToken(refreshedToken, result.data.session?.expires_at);
    }

    return refreshedToken;
  } catch {
    return null;
  }
}
