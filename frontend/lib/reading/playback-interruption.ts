// The player and the reading screens can be loaded in different chunks.
// Keep their error contract independent of the audio engine and locale.
export const INTERRUPTED_PLAYBACK = "PartialPlaybackError";

export function isInterruptedPlayback(error: unknown): boolean {
  return error instanceof Error && error.name === INTERRUPTED_PLAYBACK;
}

// DOMException may come from a different window or WebView realm.
export function wasPlaybackCancelled(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "name" in error &&
    error.name === "AbortError"
  );
}
