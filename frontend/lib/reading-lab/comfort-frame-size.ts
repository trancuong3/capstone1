import type { ComfortSample } from "./comfort-monitor";

export const START_COMFORT_EDGE = 640;
export const MAX_COMFORT_EDGE = 960;
const PORTRAIT_EDGE = 864;
export type ComfortEdge =
  | 320
  | 384
  | typeof START_COMFORT_EDGE
  | typeof PORTRAIT_EDGE
  | typeof MAX_COMFORT_EDGE;

/** Keep the extra detail for small/far faces. A nearby face can be
 * analyzed at 320 px and still clear the 40 px eye-span floor. Base the
 * choice on the next frame, never retry an ambiguous frame at a new scale.
 */
export function nextComfortEdge(
  previous: ComfortEdge,
  sample: ComfortSample,
): ComfortEdge {
  if (sample.kind !== "face" && sample.kind !== "partial") {
    if (sample.unchanged) return previous;
    // Only look for more detail on a fresh frame. Do not zoom through
    // obstructions, poor lighting, extreme angles or an ambiguous group.
    return sample.kind === "missing" &&
      (!sample.issue || sample.issue === "small")
      ? MAX_COMFORT_EDGE
      : START_COMFORT_EDGE;
  }
  const spanAt320 = sample.scale * Math.min(1, sample.aspect) * 320;
  // The gap prevents switching back and forth when the reader moves slightly.
  if (!Number.isFinite(spanAt320)) return START_COMFORT_EDGE;
  if (sample.kind === "partial" && sample.edge === "distant") {
    if (spanAt320 < (previous === MAX_COMFORT_EDGE ? 19.5 : 17.5))
      return MAX_COMFORT_EDGE;
    // In portrait mode, a direct drop to 360 × 640 can lose the eye
    // line during an approach. Keep a 486 × 864 view at 9:16 until the
    // next smaller view has enough detail. Capture never upsamples.
    if (sample.aspect < 1 && spanAt320 < (previous === PORTRAIT_EDGE ? 27 : 24))
      return PORTRAIT_EDGE;
  }
  if (spanAt320 >= (previous === 320 ? 56 : 64)) return 320;
  // The 384 px tier is too small for some seated readers. Move back to
  // the native 640 px view before the old 40 px reliability gate is hit.
  if (spanAt320 * 1.2 >= (previous >= START_COMFORT_EDGE ? 56 : 48)) return 384;
  return START_COMFORT_EDGE;
}
