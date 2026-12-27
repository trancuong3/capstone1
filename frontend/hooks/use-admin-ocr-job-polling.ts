"use client";

import { useCallback, useLayoutEffect, useRef } from "react";

import {
  getAdminOcrJob,
  type AdminOcrJobDTO,
} from "@/lib/api/admin-page-service";

type Outcome = "done" | "pending";
type Poll = (completed?: AdminOcrJobDTO) => Promise<Outcome>;

interface Options {
  bookId: string;
  pageId: string;
  job: AdminOcrJobDTO | null;
  apply: (next: AdminOcrJobDTO, isCancelled: () => boolean) => Promise<Outcome>;
}

/** One read at a time per page, including the slower revision and workflow reads.
 * Returning to the tab, worker recovery and the check button join that same read. */
export function useAdminOcrJobPolling({ bookId, pageId, job, apply }: Options) {
  const jobId = job?.id;
  const offline = job?.worker_online === false;
  const currentPoll = useRef<{ id: string; poll: Poll } | null>(null);
  const applyRef = useRef(apply);
  // A task notification can change the callback during a pending request.
  // Update the handler without restarting the timer or discarding the revision.
  useLayoutEffect(() => {
    applyRef.current = apply;
  }, [apply]);

  // Listen when the banner is committed, before a tab can become visible.
  // Network work only starts in the timer or on explicit recovery.
  useLayoutEffect(() => {
    if (!jobId) return;
    const controller = new AbortController();
    const cancelled = () => controller.signal.aborted;
    let inFlight: Promise<Outcome> | null = null;
    let completedJob: AdminOcrJobDTO | undefined;
    let timer: ReturnType<typeof globalThis.setTimeout> | undefined;

    function clearTimer() {
      globalThis.clearTimeout(timer);
      timer = undefined;
    }

    function schedule(ms: number) {
      clearTimer();
      if (cancelled() || document.visibilityState === "hidden") return;
      timer = globalThis.setTimeout(() => {
        if (document.visibilityState !== "hidden")
          void poll().catch(() => undefined);
      }, ms);
    }

    const read = async (): Promise<Outcome> => {
      try {
        const response =
          completedJob ?? (await getAdminOcrJob(jobId, controller.signal));
        if (cancelled()) return "done";
        // DELETE may confirm completion while an older status request is in flight.
        const next = completedJob ?? response;
        if (
          next.id !== jobId ||
          (next.page_id != null && next.page_id !== pageId) ||
          (next.book_id != null && next.book_id !== bookId)
        )
          throw new Error("Unexpected OCR job identity");
        const outcome = await applyRef.current(next, cancelled);
        if (outcome === "pending")
          schedule(next.worker_online === false ? 12_000 : 3_000);
        return outcome;
      } catch (cause) {
        if (cancelled()) return "done";
        schedule(offline ? 12_000 : 5_000);
        throw cause;
      }
    };

    function poll(completed?: AdminOcrJobDTO): Promise<Outcome> {
      if (cancelled()) return Promise.resolve("done");
      if (completed) completedJob = completed;
      if (inFlight) return inFlight;
      clearTimer();
      inFlight = read().finally(() => {
        inFlight = null;
      });
      return inFlight;
    }

    function onVisibilityChange() {
      if (document.visibilityState === "hidden") clearTimer();
      else if (!inFlight) schedule(400);
    }

    currentPoll.current = { id: jobId, poll };
    document.addEventListener("visibilitychange", onVisibilityChange);
    schedule(offline ? 12_000 : 3_000);
    return () => {
      controller.abort();
      clearTimer();
      currentPoll.current = null;
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, [bookId, pageId, jobId, offline]);

  const isCurrent = useCallback(
    () => Boolean(jobId && currentPoll.current?.id === jobId),
    [jobId],
  );
  const check = useCallback(
    (completed?: AdminOcrJobDTO) =>
      isCurrent() ? currentPoll.current?.poll(completed) : undefined,
    [isCurrent],
  );
  return { check, isCurrent };
}
