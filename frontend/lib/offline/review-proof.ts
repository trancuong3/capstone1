import { isServiceError } from "@/lib/api/service-error";

// Match the server's NFC and line ending normalization. Case, Vietnamese
// diacritics, punctuation and interior whitespace remain significant.
function normalized(value: string) {
  return value.normalize("NFC").replace(/\r\n?/g, "\n").trim();
}

export async function matchesReviewedBytes(
  bytes: Uint8Array<ArrayBuffer>,
  expected: string | undefined | null,
) {
  if (
    !bytes.byteLength ||
    typeof expected !== "string" ||
    !/^[0-9a-f]{64}$/.test(expected)
  )
    return false;
  try {
    // Web Crypto snapshots the exact view before returning its promise.
    // Passing bytes.buffer would also include an unrelated prefix or suffix.
    const digest = new Uint8Array(
      await globalThis.crypto.subtle.digest("SHA-256", bytes),
    );
    return (
      Array.from(digest, (n) => n.toString(16).padStart(2, "0")).join("") ===
      expected
    );
  } catch {
    return false;
  }
}

export function matchesReviewedText(
  value: string | undefined,
  expected: string | undefined | null,
) {
  return (
    typeof value === "string" &&
    matchesReviewedBytes(new TextEncoder().encode(normalized(value)), expected)
  );
}

export function matchesReviewedBook(
  title: string,
  author: string | null | undefined,
  expected: string | undefined | null,
) {
  if (
    typeof title !== "string" ||
    !title.trim() ||
    (author != null && typeof author !== "string")
  )
    return false;
  return matchesReviewedText(
    [normalized(title), normalized(author ?? "")].filter(Boolean).join("\n"),
    expected,
  );
}

export function invalidatesOfflineCopy(error: unknown) {
  // A malformed success response or a denial invalidates saved permission.
  // Timeouts and connectivity failures do not.
  return (
    isServiceError(error) &&
    ([403, 404, 409, 410].includes(error.status) ||
      (error.status >= 200 && error.status < 300))
  );
}
