const LEGACY_LAST_SCAN_JOB_KEY = "viread:book-scanner:last-job-id";
const SCOPED_SCAN_JOB_PREFIX = "viread:book-scanner:last-job-id:";

function scopedKey(
  userId: string | null | undefined,
  childId?: string | null,
  bookId?: string,
): string | null {
  const trimmed = userId?.trim();
  if (!trimmed) return null;
  const parent = SCOPED_SCAN_JOB_PREFIX + encodeURIComponent(trimmed);
  if (childId === undefined) return parent;
  if (!childId?.trim()) return null;
  return `${parent}:${encodeURIComponent(childId.trim())}:${encodeURIComponent(bookId ?? "")}`;
}

export function readStoredScanJobId(
  userId: string | null | undefined,
  childId?: string | null,
  bookId?: string,
): string | null {
  if (typeof window === "undefined") return null;
  try {
    // Always purge unscoped legacy key so another parent in the same tab cannot inherit it.
    window.sessionStorage.removeItem(LEGACY_LAST_SCAN_JOB_KEY);
    const key = scopedKey(userId, childId, bookId);
    if (!key) return null;
    const raw = window.sessionStorage.getItem(key);
    return raw && raw.trim() ? raw.trim() : null;
  } catch {
    return null;
  }
}

export function writeStoredScanJobId(
  userId: string | null | undefined,
  jobId: string | null,
  childId?: string | null,
  bookId?: string,
): void {
  if (typeof window === "undefined") return;
  try {
    window.sessionStorage.removeItem(LEGACY_LAST_SCAN_JOB_KEY);
    const key = scopedKey(userId, childId, bookId);
    if (!key) return;
    if (jobId && jobId.trim()) {
      window.sessionStorage.setItem(key, jobId.trim());
    } else {
      window.sessionStorage.removeItem(key);
    }
  } catch {
    // Ignore restricted storage contexts.
  }
}

// Before the server returns a job ID, keep only the opaque submission ID.
// The same tab, family, child and book scope applies to both kinds of pointer.
export function rememberCameraSubmission(
  userId: string,
  childId: string,
  bookId: string | undefined,
  submissionId: string,
): () => void {
  const pointer = "camera:" + submissionId;
  writeStoredScanJobId(userId, pointer, childId, bookId);
  return () => {
    if (readStoredScanJobId(userId, childId, bookId) === pointer)
      writeStoredScanJobId(userId, null, childId, bookId);
  };
}

export function cameraSubmissionFromPointer(pointer: string): string | null {
  return (
    /^camera:([\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12})$/i.exec(pointer)?.[1] ??
    null
  );
}

export function clearStoredScanJobIds(preserveUserId?: string | null): void {
  if (typeof window === "undefined") return;
  try {
    window.sessionStorage.removeItem(LEGACY_LAST_SCAN_JOB_KEY);
    const keepKey = scopedKey(preserveUserId);
    const keysToRemove: string[] = [];
    for (let i = 0; i < window.sessionStorage.length; i += 1) {
      const key = window.sessionStorage.key(i);
      if (
        key?.startsWith(SCOPED_SCAN_JOB_PREFIX) &&
        key !== keepKey &&
        !(keepKey && key.startsWith(keepKey + ":"))
      ) {
        keysToRemove.push(key);
      }
    }
    for (const key of keysToRemove) {
      window.sessionStorage.removeItem(key);
    }
  } catch {
    // Ignore restricted storage contexts.
  }
}
