/**
 * A reviewer can publish or withdraw a book in a different window.
 * Recheck on return or bfcache restore, never on a timer. A caller can
 * also request reconnect handling if its own queue does not already do so.
 * Callers coalesce overlapping notifications with their in-flight request.
 */
export function watchCatalogResume(
  onResume: () => void,
  options?: { onSuspend?: () => void; reconnect?: boolean },
) {
  let away = document.visibilityState === "hidden";
  function suspend() {
    if (away) return;
    away = true;
    options?.onSuspend?.();
  }
  function resume() {
    if (document.visibilityState === "hidden") return;
    away = false;
    onResume();
  }
  function visibilityChanged() {
    if (document.visibilityState === "hidden") suspend();
    else if (away) resume();
  }
  function restored(event: PageTransitionEvent) {
    if (event.persisted) resume();
  }

  document.addEventListener("visibilitychange", visibilityChanged);
  window.addEventListener("pagehide", suspend);
  window.addEventListener("pageshow", restored);
  if (options?.reconnect) window.addEventListener("online", resume);
  return () => {
    document.removeEventListener("visibilitychange", visibilityChanged);
    window.removeEventListener("pagehide", suspend);
    window.removeEventListener("pageshow", restored);
    if (options?.reconnect) window.removeEventListener("online", resume);
  };
}
