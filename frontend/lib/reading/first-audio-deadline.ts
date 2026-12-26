// A cold device voice can take 12s to initialise. Once sound starts,
// playback owns its stall watchdog. Never clip the end of a spoken lesson.
const FIRST_AUDIO_TIMEOUT_MS = 16_000;

export async function playWithFirstAudioDeadline(
  play: (onPlay: () => void) => Promise<void>,
  discardUnheard: () => void,
): Promise<void> {
  let started = false;
  let timer: number | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = window.setTimeout(() => {
      reject(new DOMException("No audio started", "TimeoutError"));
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
