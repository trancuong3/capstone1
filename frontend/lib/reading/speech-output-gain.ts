import { getWarmAudioContext } from "@/lib/reading/android-audio-unlock";
import { observeRenderedPlayback } from "@/lib/reading/rendered-playback-reference";

// A media element can be connected to Web Audio only once, including the
// unlocked mobile player and the element shared by a spelling sequence.
const outputs = new WeakMap<HTMLAudioElement, MediaElementAudioSourceNode>();
const fadeToSilence = new Float32Array([1, 0]);

function supportsMediaInput(
  context: BaseAudioContext,
): context is AudioContext {
  return (
    "createMediaElementSource" in context &&
    typeof context.createMediaElementSource === "function"
  );
}

export function canReuseSpeechElement(
  audio: HTMLAudioElement,
  source: Blob | string,
) {
  const output = outputs.get(audio);
  return (
    !output ||
    (typeof source !== "string" && output.context.state === "running")
  );
}

export function attachSpeechGain(
  audio: HTMLAudioElement,
  source: Blob | string,
) {
  // Never divert a remote URL or an audible HTML player into a suspended
  // graph. Reuse the context already unlocked on a gesture, even on mobile.
  if (typeof source === "string") return;
  const previous = outputs.get(audio);
  const context = previous?.context ?? getWarmAudioContext();
  if (context?.state !== "running" || !supportsMediaInput(context)) return;
  let gain: GainNode | undefined;
  let output = previous;
  try {
    gain = context.createGain();
    if (typeof gain.gain.setValueCurveAtTime !== "function") return;
    gain.connect(context.destination);
    if (!output) {
      output = context.createMediaElementSource(audio);
      outputs.set(audio, output);
    }
    output.connect(gain);
  } catch {
    // A WebView can implement GainNode without media-element support.
    gain?.disconnect();
    if (output) {
      // createMediaElementSource permanently redirects the element. Keep an
      // audible direct path if this device rejected the gain connection.
      const direct = output;
      direct.connect(context.destination);
      return { release: () => direct.disconnect() };
    }
    return;
  }
  const node = gain;
  const input = output;
  return {
    observeRendered: () => observeRenderedPlayback(input),
    fade(ms: number) {
      if (context.state !== "running") return;
      // One scheduling call preserves the full slope even when a busy
      // renderer would stall between a start point and a separate ramp.
      const duration = ms / 1000;
      try {
        node.gain.setValueCurveAtTime(
          fadeToSilence,
          context.currentTime,
          duration,
        );
      } catch {
        return;
      }
      const end = context.currentTime + duration;
      return () => (end - context.currentTime) * 1000;
    },
    release() {
      input.disconnect();
      node.disconnect();
    },
  };
}
