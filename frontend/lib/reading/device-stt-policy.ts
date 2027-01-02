import {
  getSpeechUploadGrant,
  subscribeVoicePolicy,
} from "@/lib/reading/session-voice-lock";

// Do not retain a recording or serialize its contents. A later change to the
// parent's setting only authorizes future takes, never these Blob instances.
const recordingGrants = new WeakMap<Blob, string | null>();

export function keepRecordingOnDevice<T extends Blob>(audio: T): T {
  recordingGrants.set(audio, null);
  return audio;
}

export function bindSpeechRecording<T extends Blob>(
  audio: T,
  grant: string | null,
): T {
  if (!recordingGrants.has(audio)) recordingGrants.set(audio, grant);
  else if (recordingGrants.get(audio) !== grant) keepRecordingOnDevice(audio);
  return audio;
}

export function preserveRecordingPolicy<T extends Blob>(
  source: Blob,
  copy: T,
): T {
  const grant = getSpeechUploadGrant();
  bindSpeechRecording(source, grant);
  return bindSpeechRecording(copy, recordingGrants.get(source) ?? null);
}

// A reachable ViRead worker is still outside this device. A TTS preference,
// a healthy API or stale request options never grant permission to send audio.
export function canSendSpeech(
  audio?: Blob | null,
  requestedMode?: string | null,
  requestedFallback?: boolean | null,
): boolean {
  const grant = getSpeechUploadGrant();
  return (
    !!grant &&
    (!audio ||
      !recordingGrants.has(audio) ||
      recordingGrants.get(audio) === grant) &&
    (requestedMode == null || requestedMode === "local_with_google_fallback") &&
    requestedFallback !== false
  );
}

export async function withSpeechUploadPermission<T>(
  signal: AbortSignal | undefined,
  send: (permitted: AbortSignal, beforeSend: () => void) => Promise<T>,
  audio: Blob,
  requestedMode?: string | null,
  requestedFallback?: boolean | null,
): Promise<T> {
  signal?.throwIfAborted();
  const denied = () =>
    new DOMException("Device-only speech", "NotAllowedError");
  const controller = new AbortController();
  const grant = getSpeechUploadGrant();
  bindSpeechRecording(audio, grant);
  const stillPermitted = () =>
    !!grant &&
    grant === getSpeechUploadGrant() &&
    canSendSpeech(audio, requestedMode, requestedFallback);
  const revoke = () => {
    keepRecordingOnDevice(audio);
    controller.abort(denied());
  };
  const beforeSend = () => {
    controller.signal.throwIfAborted();
    if (!stillPermitted()) {
      revoke();
      controller.signal.throwIfAborted();
    }
  };
  beforeSend();
  const cancel = () => controller.abort(signal?.reason);
  signal?.addEventListener("abort", cancel, { once: true });
  // Revocation also cancels deferred authentication and automatic retries.
  // Switching back to online later cannot resurrect a previous capture.
  const unsubscribe = subscribeVoicePolicy(() => {
    if (!stillPermitted()) revoke();
  });
  try {
    return await send(controller.signal, beforeSend);
  } finally {
    unsubscribe();
    signal?.removeEventListener("abort", cancel);
  }
}
