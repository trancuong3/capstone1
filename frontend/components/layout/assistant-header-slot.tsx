"use client";

import { useSyncExternalStore } from "react";

// The assistant lives above the authenticated layout so drafts survive navigation.
// Only its small launcher moves into the child header while that header is mounted.
let headerSlot: HTMLSpanElement | null = null;
const listeners = new Set<() => void>();

function registerSlot(node: HTMLSpanElement | null) {
  headerSlot = node;
  listeners.forEach((listener) => listener());
}

function subscribe(listener: () => void) {
  const media = window.matchMedia?.("(width < 80rem)");
  listeners.add(listener);
  media?.addEventListener("change", listener);
  return () => {
    listeners.delete(listener);
    media?.removeEventListener("change", listener);
  };
}

function getSlot() {
  return headerSlot && window.matchMedia?.("(width < 80rem)").matches
    ? headerSlot
    : null;
}

export function useAssistantHeaderSlot() {
  return useSyncExternalStore(subscribe, getSlot, () => null);
}

export function AssistantHeaderSlot() {
  return (
    <span
      className="flex shrink-0 items-center empty:hidden xl:hidden"
      ref={registerSlot}
    />
  );
}
