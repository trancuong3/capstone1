"use client";

import { useSyncExternalStore } from "react";
import {
  getApiActorGeneration,
  registerCacheResetListener,
} from "@/lib/api/read-cache";

const accountListeners = new Set<() => void>();
registerCacheResetListener(() => {
  for (const listener of accountListeners) listener();
});
function subscribeToAccountChanges(listener: () => void) {
  accountListeners.add(listener);
  return () => {
    accountListeners.delete(listener);
  };
}

/** Invalidate even if a parent logs out and returns to the same account. */
export function useApiActorGeneration() {
  return useSyncExternalStore(
    subscribeToAccountChanges,
    getApiActorGeneration,
    () => 0,
  );
}
