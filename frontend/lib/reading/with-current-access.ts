import { removeStoredOfflineReadingPack } from "@/lib/offline/offline-reading-pack";
import { invalidatesOfflineCopy } from "@/lib/offline/review-proof";
import {
  currentEdition,
  withholdEdition,
} from "@/lib/offline/reviewed-edition";

/** Only wrap authoritative book and page requests. A timer, microphone
 * failure or progress conflict says nothing about access to the book. */
export async function withCurrentAccess<T>(
  ownerId: string | null,
  bookId: string,
  request: Promise<T>,
): Promise<T> {
  const opened = ownerId ? currentEdition(ownerId, bookId) : null;
  try {
    const result = await request;
    if (ownerId && currentEdition(ownerId, bookId) !== opened)
      throw new DOMException("Edition changed", "AbortError");
    return result;
  } catch (error) {
    // A later loss of connectivity must not bring back a refused edition.
    if (ownerId && invalidatesOfflineCopy(error)) {
      withholdEdition(ownerId, bookId);
      await removeStoredOfflineReadingPack(ownerId, bookId);
    }
    throw error;
  }
}
