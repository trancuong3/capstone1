import { z } from "zod";
import { requestApi } from "@/lib/api/api-client";
import { getApiActorGeneration } from "@/lib/api/read-cache";
import { removeStoredOfflineReadingPack } from "@/lib/offline/offline-reading-pack";
import { invalidatesOfflineCopy } from "@/lib/offline/review-proof";
import {
  currentEdition,
  watchOpenedEdition,
  withholdEdition,
} from "@/lib/offline/reviewed-edition";

const revisions = z.array(
  z.object({
    page_id: z.guid(),
    page_number: z.number().int().positive(),
    lifecycle_status: z.literal("ACTIVE"),
    current_verified_revision_id: z.guid(),
  }),
);

type ReadingReference = {
  readonly page_id: string;
  readonly page_number: number;
} & (
  | { readonly current_verified_revision_id: string }
  | { readonly page_revision_id: string }
);

function stillPresent(
  expected: readonly ReadingReference[],
  fresh: z.infer<typeof revisions>,
) {
  const pages = new Map(fresh.map((p) => [p.page_id, p]));
  if (
    pages.size !== fresh.length ||
    new Set(fresh.map((p) => p.page_number)).size !== fresh.length
  )
    return false;
  return expected.every((page) => {
    const match = pages.get(page.page_id);
    return (
      match?.page_number === page.page_number &&
      match.current_verified_revision_id ===
        ("page_revision_id" in page
          ? page.page_revision_id
          : page.current_verified_revision_id)
    );
  });
}

/** A library match can be visible outside either reader. It has exactly the
 * same lifetime as its source page. Retain identifiers only, never pixels,
 * the transcript or the scanner response in the event listeners. */
export function watchMatchedPage(
  owner: string,
  book: string,
  {
    page_id,
    page_number,
    page_revision_id,
  }: {
    readonly page_id: string;
    readonly page_number: number;
    readonly page_revision_id: string;
  },
  onWithdrawn: () => void,
  child?: string | null,
) {
  const page = { page_id, page_number, page_revision_id };
  const stopCheck = watchReadingReturn(owner, book, () => [page], child);
  const stopMarker = watchOpenedEdition(owner, book, () => {
    stopCheck();
    onWithdrawn();
  });
  return () => {
    stopMarker();
    stopCheck();
  };
}

/**
 * A different device may withdraw a page while this reader is disconnected.
 * Check the open range on return, without polling, fetching page images or
 * adding a round trip to book opening. A response can only revoke access.
 */
export function watchReadingReturn(
  owner: string,
  book: string,
  getRange: () => readonly ReadingReference[],
  child?: string | null,
) {
  const opened = currentEdition(owner, book);
  return watchReviewReturn(
    async (signal) => {
      const expected = getRange();
      if (!expected.length) return false;
      const fresh = await requestApi(
        `/books/catalog/${encodeURIComponent(book)}/preview`,
        revisions,
        signal,
        { method: "GET", bypassCache: true, maxRetries: 0, timeoutMs: 12_000 },
      );
      return !stillPresent(expected, fresh);
    },
    async () => {
      withholdEdition(owner, book);
      const held = currentEdition(owner, book);
      // The marker closes both readers before asynchronous storage cleanup.
      await Promise.allSettled([
        removeStoredOfflineReadingPack(owner, book),
        child && opened?.startsWith("checked:") && held?.startsWith("held:")
          ? import("@/lib/offline/reading-pack-store").then(
              ({ deleteOfflineBookPack }) => {
                if (currentEdition(owner, book) === held)
                  return deleteOfflineBookPack(owner, child, book);
              },
            )
          : undefined,
      ]);
    },
    () => currentEdition(owner, book) === opened,
  );
}

/** Resume events often arrive together. Check once, abandon the result if
 * the account or view changed, and never grant access from this response. */
export function watchReviewReturn(
  isWithdrawn: (signal: AbortSignal) => Promise<boolean>,
  onWithdrawn: () => void,
  unchanged: () => boolean = () => true,
) {
  const generation = getApiActorGeneration();
  let pending: AbortController | null = null;
  let androidReturn = false;
  let active = true;
  const current = () =>
    active && getApiActorGeneration() === generation && unchanged();
  function cancel() {
    pending?.abort();
    pending = null;
  }
  async function check() {
    if (pending || document.hidden || navigator.onLine === false || !current())
      return;
    const controller = new AbortController();
    pending = controller;
    let retired = false;
    try {
      retired = await isWithdrawn(controller.signal);
    } catch (error) {
      retired = invalidatesOfflineCopy(error);
    } finally {
      if (pending === controller) pending = null;
    }
    if (!retired || controller.signal.aborted || !current()) return;
    onWithdrawn();
  }
  function onAndroidBackground() {
    // The installed WebView also emits this event for an audio interruption.
    // Keep a pending withdrawal effective until a real return is observed.
    androidReturn = true;
  }
  function onReturn() {
    if (document.hidden) return;
    if (androidReturn) {
      androidReturn = false;
      cancel();
    }
    void check();
  }
  function onFocus() {
    // Older Android shells send background but no matching resume event.
    // Ordinary focus changes (keyboard, dialogs) need no network request.
    if (androidReturn) onReturn();
  }
  function onVisibility() {
    if (document.hidden) cancel();
    else onReturn();
  }
  function restored(event: PageTransitionEvent) {
    if (event.persisted) onReturn();
  }
  window.addEventListener("online", check);
  window.addEventListener("offline", cancel);
  window.addEventListener("pagehide", cancel);
  window.addEventListener("pageshow", restored);
  window.addEventListener("focus", onFocus);
  document.addEventListener("freeze", cancel);
  document.addEventListener("resume", onReturn);
  document.addEventListener("viread:android-background", onAndroidBackground);
  window.addEventListener("viread:android-resume", onReturn);
  document.addEventListener("viread:android-resume", onReturn);
  document.addEventListener("visibilitychange", onVisibility);
  return () => {
    active = false;
    cancel();
    window.removeEventListener("online", check);
    window.removeEventListener("offline", cancel);
    window.removeEventListener("pagehide", cancel);
    window.removeEventListener("pageshow", restored);
    window.removeEventListener("focus", onFocus);
    document.removeEventListener("freeze", cancel);
    document.removeEventListener("resume", onReturn);
    document.removeEventListener(
      "viread:android-background",
      onAndroidBackground,
    );
    window.removeEventListener("viread:android-resume", onReturn);
    document.removeEventListener("viread:android-resume", onReturn);
    document.removeEventListener("visibilitychange", onVisibility);
  };
}
