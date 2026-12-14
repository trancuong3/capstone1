import { getAbortReason } from "@/lib/api/cold-start-retry";
import {
  clearApiReadCache,
  getApiActorGeneration,
  registerCacheResetListener,
  setApiReadCacheActorScope,
  setApiReadCacheEnabled,
} from "@/lib/api/read-cache";
import { createBrowserSupabaseClient } from "@/lib/supabase/client";

const TOKEN_REFRESH_SAFETY_WINDOW_MS = 30_000;
const MAX_LOCAL_TOKEN_CACHE_MS = 15_000;
const AUTH_LOOKUP_TIMEOUT_MS = 10_000;

interface CachedTokenState {
  readonly accessToken: string;
  readonly userId: string | null;
  readonly expiresAtMs: number;
}

interface InflightTokenLookup {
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
let inflightTokenRefresh: Promise<string | null> | null = null;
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

export function invalidateBrowserTokenCache(): void {
  cachedTokenState = null;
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

  const now = Date.now();
  if (cachedTokenState && cachedTokenState.expiresAtMs > now) {
    return cachedTokenState.accessToken;
  }

  if (!inflightTokenLookup) {
    let lookupTimedOut = false;
    let timeoutId: ReturnType<typeof setTimeout> | undefined;
    const entry: InflightTokenLookup = {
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

    const generation = getApiActorGeneration();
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

          const nextUserId = session.user?.id ?? null;
          setApiReadCacheActorScope(nextUserId);
          const sessionExpMs =
            typeof session.expires_at === "number"
              ? session.expires_at * 1000 - TOKEN_REFRESH_SAFETY_WINDOW_MS
              : Date.now() + MAX_LOCAL_TOKEN_CACHE_MS;
          cachedTokenState = {
            accessToken: session.access_token,
            userId: nextUserId,
            expiresAtMs: Math.min(
              Date.now() + MAX_LOCAL_TOKEN_CACHE_MS,
              sessionExpMs,
            ),
          };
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
        const sessionExpMs =
          typeof data.session?.expires_at === "number"
            ? data.session.expires_at * 1000 - TOKEN_REFRESH_SAFETY_WINDOW_MS
            : Date.now() + MAX_LOCAL_TOKEN_CACHE_MS;
        cachedTokenState = {
          accessToken: token,
          userId,
          expiresAtMs: Math.min(
            Date.now() + MAX_LOCAL_TOKEN_CACHE_MS,
            sessionExpMs,
          ),
        };
        if (userId) {
          setApiReadCacheActorScope(userId);
        }
      }

      return token;
    })();
    rawLookupPromise.catch(() => undefined);

    const timeoutPromise = new Promise<never>((_resolve, reject) => {
      timeoutId = setTimeout(() => {
        lookupTimedOut = true;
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
      // Nhiều yêu cầu có thể cùng chờ một phiên. Chỉ bỏ lần tra cứu chung khi không còn bên nào
      // cần kết quả.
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
  failedToken?: string,
): Promise<string | null> {
  const now = Date.now();
  if (
    cachedTokenState &&
    cachedTokenState.expiresAtMs > now &&
    (!failedToken || cachedTokenState.accessToken !== failedToken)
  ) {
    return cachedTokenState.accessToken;
  }

  // Khi nhiều API cùng báo hết phiên, tất cả chờ một lần làm mới để tránh đổi token liên
  // tiếp.
  if (inflightTokenRefresh) {
    return await inflightTokenRefresh;
  }

  const refreshPromise = (async (): Promise<string | null> => {
    const supabase = createBrowserSupabaseClient();
    const auth = supabase.auth as unknown as {
      refreshSession?: () => Promise<{
        data: {
          session: {
            access_token?: string | null;
            expires_at?: number | null;
            user?: { id?: string | null } | null;
          } | null;
        };
        error: unknown | null;
      }>;
      onAuthStateChange?: unknown;
    };

    if (typeof auth.refreshSession !== "function") {
      cachedTokenState = null;
      return null;
    }

    const generation = getApiActorGeneration();
    let result: Awaited<ReturnType<NonNullable<typeof auth.refreshSession>>>;
    try {
      result = await auth.refreshSession();
    } catch {
      cachedTokenState = null;
      return null;
    }

    // Bỏ kết quả refresh đến muộn sau khi phụ huynh đã đổi tài khoản.
    // Người dùng có thể vừa đổi tài khoản trong lúc chờ làm mới. Bỏ token trả về muộn để yêu
    // cầu cũ không tiếp tục dưới danh tính khác.
    if (generation !== getApiActorGeneration()) return null;
    const refreshedToken = result.data?.session?.access_token;
    if (
      result.error ||
      typeof refreshedToken !== "string" ||
      !refreshedToken ||
      (failedToken && refreshedToken === failedToken)
    ) {
      cachedTokenState = null;
      return null;
    }

    const supportsReactiveAuthEvents =
      typeof auth.onAuthStateChange === "function";
    if (supportsReactiveAuthEvents) {
      const userId = result.data.session?.user?.id ?? null;
      const sessionExpMs =
        typeof result.data.session?.expires_at === "number"
          ? result.data.session.expires_at * 1000 -
            TOKEN_REFRESH_SAFETY_WINDOW_MS
          : Date.now() + MAX_LOCAL_TOKEN_CACHE_MS;
      cachedTokenState = {
        accessToken: refreshedToken,
        userId,
        expiresAtMs: Math.min(
          Date.now() + MAX_LOCAL_TOKEN_CACHE_MS,
          sessionExpMs,
        ),
      };
      if (userId) {
        setApiReadCacheActorScope(userId);
      }
    }

    return refreshedToken;
  })();

  inflightTokenRefresh = refreshPromise;
  try {
    return await refreshPromise;
  } finally {
    if (inflightTokenRefresh === refreshPromise) {
      inflightTokenRefresh = null;
    }
  }
}
