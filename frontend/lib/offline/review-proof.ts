import { isServiceError, LocalSessionError } from "@/lib/api/service-error";
import peerSafety from "./peer-safety.json";

// Match the server veto even when an older download is opened offline.
// A valid digest proves which words were saved, not that a model got them right.
const harmInstructions = peerSafety.map((source) => new RegExp(source, "iu"));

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
    !harmInstructions.some((pattern) =>
      pattern.test(value.normalize("NFKC").trim()),
    ) &&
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

export function deniesBookAccess(status: number) {
  return [401, 403, 404, 409, 410].includes(status);
}

export function invalidatesOfflineCopy(error: unknown) {
  // Only a final HTTP rejection (after any token refresh) or a malformed
  // success withdraws the grant. Local auth and network errors cannot.
  return (
    isServiceError(error) &&
    !(error instanceof LocalSessionError) &&
    (deniesBookAccess(error.status) ||
      (error.status >= 200 && error.status < 300))
  );
}
