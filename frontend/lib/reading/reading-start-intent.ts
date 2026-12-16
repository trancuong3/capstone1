import { getApiActorGeneration } from "@/lib/api/read-cache";

interface ReadingStartTarget {
  readonly parentId: string;
  readonly childId: string;
  readonly bookId: string;
  readonly pageId: string;
  readonly revisionId: string;
}

// This is an explicit tap, not an account preference. Never put it in the URL,
// sessionStorage, history or the server response. A reload must ask again.
const START_WINDOW_MS = 12_000;
let pending: {
  target: ReadingStartTarget;
  generation: number;
  sessionId?: string;
  expires: number;
  clear: () => void;
} | null = null;

export function cancelReadingStart() {
  pending?.clear();
}

export function beginReadingStart(target: ReadingStartTarget) {
  cancelReadingStart();
  if (document.hidden || !Object.values(target).every(Boolean)) return;
  const clear = () => {
    if (pending?.clear !== clear) return;
    pending = null;
    window.clearTimeout(timer);
    window.removeEventListener("pagehide", clear);
    window.removeEventListener("popstate", clear);
    document.removeEventListener("visibilitychange", clear);
    document.removeEventListener("viread:android-background", clear);
    document.removeEventListener("pointerdown", clear, true);
    document.removeEventListener("keydown", clear, true);
  };
  const timer = window.setTimeout(clear, START_WINDOW_MS);
  pending = {
    target,
    generation: getApiActorGeneration(),
    expires: performance.now() + START_WINDOW_MS,
    clear,
  };
  window.addEventListener("pagehide", clear);
  window.addEventListener("popstate", clear);
  document.addEventListener("visibilitychange", clear);
  document.addEventListener("viread:android-background", clear);
  document.addEventListener("pointerdown", clear, true);
  document.addEventListener("keydown", clear, true);
  return {
    clear,
    bind(session: {
      session_id: string;
      selected_page_id: string;
      selected_page_revision_id: string;
    }) {
      if (pending?.clear !== clear) return;
      if (
        !session.session_id ||
        session.selected_page_id !== target.pageId ||
        session.selected_page_revision_id !== target.revisionId
      ) {
        clear();
        return;
      }
      pending.sessionId = session.session_id;
    },
  };
}

/** Consume once, including on a mismatch. Never retry automatically. */
export function takeReadingStart(
  sessionId: string,
  current: ReadingStartTarget,
) {
  const entry = pending;
  if (!entry) return false;
  entry.clear();
  const { target } = entry;
  return Boolean(
    !document.hidden &&
    entry.expires > performance.now() &&
    entry.generation === getApiActorGeneration() &&
    entry.sessionId === sessionId &&
    current.parentId === target.parentId &&
    current.childId === target.childId &&
    current.bookId === target.bookId &&
    current.pageId === target.pageId &&
    current.revisionId === target.revisionId,
  );
}
