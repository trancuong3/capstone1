"use client";

import { useEffect, useRef, useState } from "react";

import { discoverAdminBookOcrTaskPage } from "@/lib/admin/admin-book-upload-session";
import { STUDIO_TASKS_CHANGED_EVENT } from "@/lib/api/global-tasks-service";
import { getApiActorSignal } from "@/lib/api/read-cache";
import type { StudioTasksChangedDetail } from "@/types/global-tasks";

interface DiscoveryState {
  readonly status: "loading" | "partial" | "complete" | "unavailable";
  readonly cursor: string | null;
}

// Covers the ordinary active job cap (60) without an unbounded walk.
// An explicit user continuation may fetch another two pages. On F5 all
// pages are freshly discovered; no raw task data or cursor is persisted.
const MAX_PAGES_PER_TRAVERSAL = 2;
const MUTATION_REFRESH_MIN_MS = 10_000;

export function useAdminBookOcrDiscovery(
  bookId: string,
  actorId: string | null,
) {
  const [state, setState] = useState<DiscoveryState>({
    status: "loading",
    cursor: null,
  });
  const request = useRef<(cursor: string | null) => void>(() => undefined);

  useEffect(() => {
    if (!actorId) return;
    const login = getApiActorSignal();
    let disposed = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let controller: AbortController | null = null;
    let pending = false;
    let lastStartedAt = 0;
    const visible = () => document.visibilityState !== "hidden";
    const allowed = () => !disposed && !login.aborted && visible();
    const schedule = (cursor: string | null, fromMutation = false) => {
      if (!allowed()) return;
      if (controller) {
        pending = true;
        return;
      }
      if (timer !== undefined) {
        // A file upload may emit a mutation for every accepted file.
        // Keep the existing timer (especially an explicit continuation).
        if (fromMutation) return;
        clearTimeout(timer);
      }
      const delay = fromMutation
        ? Math.max(250, lastStartedAt + MUTATION_REFRESH_MIN_MS - Date.now())
        : 250;
      timer = setTimeout(() => {
        timer = undefined;
        void discover(cursor);
      }, delay);
    };
    async function discover(initialCursor: string | null) {
      if (!allowed() || controller || !actorId) return;
      const current = new AbortController();
      controller = current;
      lastStartedAt = Date.now();
      const stopped = () => !allowed() || current.signal.aborted;
      let cursor = initialCursor;
      setState({ status: "loading", cursor: null });
      try {
        for (let index = 0; index < MAX_PAGES_PER_TRAVERSAL; index++) {
          cursor = await discoverAdminBookOcrTaskPage(bookId, actorId, cursor, {
            signal: current.signal,
          });
          if (stopped()) return;
          if (cursor === null) break;
        }
        // "complete" refers to the bounded traversal at query time. It is
        // never used to infer that omitted IDs have finished.
        setState({ status: cursor ? "partial" : "complete", cursor });
      } catch {
        if (!stopped())
          setState({ status: "unavailable", cursor: initialCursor });
      } finally {
        controller = null;
        if (pending) {
          pending = false;
          schedule(null, true);
        }
      }
    }
    const onMutation = (event: Event) => {
      const detail = (event as CustomEvent<StudioTasksChangedDetail>).detail;
      if (detail?.portal && detail.portal !== "admin") return;
      if (detail?.actorId && detail.actorId !== actorId) return;
      schedule(null, true);
    };
    const onResume = () => schedule(null);
    const onVisibility = () => {
      if (visible()) schedule(null);
      else {
        if (timer !== undefined) clearTimeout(timer);
        timer = undefined;
        controller?.abort();
      }
    };
    request.current = schedule;
    schedule(null);
    window.addEventListener(STUDIO_TASKS_CHANGED_EVENT, onMutation);
    window.addEventListener("viread:android-resume", onResume);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      disposed = true;
      if (timer !== undefined) clearTimeout(timer);
      controller?.abort();
      request.current = () => undefined;
      window.removeEventListener(STUDIO_TASKS_CHANGED_EVENT, onMutation);
      window.removeEventListener("viread:android-resume", onResume);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [actorId, bookId]);

  return { ...state, continueDiscovery: () => request.current(state.cursor) };
}
