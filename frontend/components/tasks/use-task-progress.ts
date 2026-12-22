"use client";

import { useSyncExternalStore } from "react";

import {
  clampAiProgressPct,
  computeStagedAiProgress,
} from "@/hooks/use-ai-progress";
import { taskProgressData } from "@/lib/tasks/task-presentation";
import type { GlobalTaskItem } from "@/types/global-tasks";

// Use one timer for the drawer, page and pinned task. Pause it when the tab is hidden.
const listeners = new Set<() => void>();
let nowMs = 0;
let timer: ReturnType<typeof setInterval> | undefined;
function tick() {
  nowMs = Date.now();
  listeners.forEach((notify) => notify());
}
function syncClock() {
  clearInterval(timer);
  if (listeners.size && document.visibilityState !== "hidden") {
    tick();
    timer = setInterval(tick, 1000);
  }
}
function subscribe(notify: () => void) {
  listeners.add(notify);
  if (listeners.size === 1) {
    document.addEventListener("visibilitychange", syncClock);
    syncClock();
  }
  return () => {
    listeners.delete(notify);
    if (!listeners.size) {
      document.removeEventListener("visibilitychange", syncClock);
      clearInterval(timer);
      nowMs = 0;
    }
  };
}
const idle = () => () => {};
const snapshot = () => nowMs;
const zero = () => 0;

export function useTaskClock(active: boolean) {
  return useSyncExternalStore(
    active ? subscribe : idle,
    active ? snapshot : zero,
    zero,
  );
}

export function useTaskProgress(task?: GlobalTaskItem) {
  const data = task ? taskProgressData(task) : null;
  const running = task?.status === "RUNNING";
  const start =
    task && running ? Date.parse(task.started_at ?? task.created_at) : NaN;
  const now = useTaskClock(
    running && data?.percent === null && Number.isFinite(start),
  );
  // OCR may have finished while the page is still withheld from the reader.
  // Older feeds even report 100 here. There is no running task to estimate.
  if (
    task?.job_type === "LOCAL_PAGE_SCAN" &&
    task.status === "WAITING_FOR_REVIEW"
  ) {
    return { percent: null, estimated: false, hasCounts: false };
  }
  const completed =
    task?.status === "SUCCEEDED" || task?.status === "WAITING_FOR_REVIEW";
  // Anchor estimates to the server start time so opening or pinning a job never restarts it.
  const percent = completed
    ? 100
    : (data?.percent ??
      (running
        ? computeStagedAiProgress(now - start, { expectedDurationMs: 18_000 })
        : null));
  return {
    percent: percent === null ? null : clampAiProgressPct(percent),
    estimated: !completed && Boolean(data?.estimated),
    hasCounts: data?.hasCounts ?? false,
  };
}
