import { getApiActorGeneration } from "@/lib/api/read-cache";

// Bound a single token exchange, including its body, without shortening uploads.
export const REFRESH_HTTP_TIMEOUT_MS = 12_000;
// auth-js 2.x retries for one 30 s auto-refresh tick. The last HTTP
// exchange may still be reading its body after that tick. A TOKEN_REFRESHED
// event can come from another tab, so it cannot prove this exchange ended.
const SDK_RETRY_WINDOW_MS = 30_000;
let sharedRefresh: { generation: number; until: number } | undefined;

export function mayShareEarlierRefresh() {
  return (
    sharedRefresh !== undefined &&
    sharedRefresh.generation !== getApiActorGeneration() &&
    Date.now() < sharedRefresh.until
  );
}

export function noteSharedRefresh() {
  // An SDK retry after a change of account still belongs to the first one.
  if (!mayShareEarlierRefresh())
    sharedRefresh = {
      generation: getApiActorGeneration(),
      until: Date.now() + SDK_RETRY_WINDOW_MS + REFRESH_HTTP_TIMEOUT_MS,
    };
}
