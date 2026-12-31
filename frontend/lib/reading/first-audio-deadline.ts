import { isDeviceVoiceInitializing } from "@/lib/reading/browser-wasm-tts";
import { requiresDeviceTeacherVoice } from "@/lib/reading/device-teacher-voice";
import { getEffectiveTeacherPersona } from "@/lib/reading/session-voice-lock";

// Allow one extra window for a cold model. Playback owns the stall watchdog
// once speech starts, so a long lesson is never cut off by this deadline.
const FIRST_AUDIO_TIMEOUT_MS = 16_000;
const DEVICE_SETUP_GRACE_MS = 20_000;

export async function playWithFirstAudioDeadline(
  play: (onPlay: () => void) => Promise<void>,
  discardUnheard: () => void,
): Promise<void> {
  let started = false;
  let timer: number | undefined;
  const deadline = new Promise<never>((_, reject) => {
    const expire = () =>
      reject(new DOMException("No audio started", "TimeoutError"));
    timer = window.setTimeout(() => {
      if (
        requiresDeviceTeacherVoice() &&
        isDeviceVoiceInitializing(getEffectiveTeacherPersona().gender)
      ) {
        timer = window.setTimeout(expire, DEVICE_SETUP_GRACE_MS);
        return;
      }
      expire();
    }, FIRST_AUDIO_TIMEOUT_MS);
  });
  const onPlay = () => {
    started = true;
    window.clearTimeout(timer);
  };
  try {
    await Promise.race([play(onPlay), deadline]);
  } catch (error) {
    if (!started) discardUnheard();
    throw error;
  } finally {
    window.clearTimeout(timer);
  }
}
