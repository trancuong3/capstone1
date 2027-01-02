import {
  getApiActorGeneration,
  registerCacheResetListener,
} from "@/lib/api/read-cache";

const PREFIX = "viread:parent-upload-receipt:";

function keyFor(actorId: string, bookId: string): string | null {
  if (typeof window === "undefined" || !actorId.trim() || !bookId.trim())
    return null;
  return `${PREFIX}${encodeURIComponent(actorId.trim())}:${encodeURIComponent(bookId)}`;
}

/** Only the opaque request key is persisted. No filenames, images, text or source notes. */
export function readPendingParentUpload(
  actorId: string,
  bookId: string,
): string | null {
  const key = keyFor(actorId, bookId);
  if (!key) return null;
  try {
    const value = window.sessionStorage.getItem(key);
    return value && value.length <= 128 && value.trim() === value
      ? value
      : null;
  } catch {
    return null;
  }
}

export function rememberPendingParentUpload(
  actorId: string,
  bookId: string,
  requestKey: string,
): void {
  const key = keyFor(actorId, bookId);
  if (!key || !requestKey.trim() || requestKey.length > 128) return;
  try {
    window.sessionStorage.setItem(key, requestKey);
  } catch {
    /* storage may be disabled */
  }
}

export function forgetPendingParentUpload(
  actorId: string,
  bookId: string,
  expectedKey: string,
): void {
  const key = keyFor(actorId, bookId);
  if (!key) return;
  try {
    if (window.sessionStorage.getItem(key) === expectedKey)
      window.sessionStorage.removeItem(key);
  } catch {
    /* another scope cannot read this key */
  }
}

export function clearStoredParentUploadReceipts(): void {
  if (typeof window === "undefined") return;
  try {
    for (let i = window.sessionStorage.length - 1; i >= 0; i--) {
      const key = window.sessionStorage.key(i);
      if (key?.startsWith(PREFIX)) window.sessionStorage.removeItem(key);
    }
  } catch {
    /* scoped access still prevents cross-account reads */
  }
}

let lastGeneration = getApiActorGeneration();
registerCacheResetListener(() => {
  const generation = getApiActorGeneration();
  // Initial anon-to-session bootstrap on F5 is not a logout.
  if (generation === lastGeneration) return;
  lastGeneration = generation;
  clearStoredParentUploadReceipts();
});
