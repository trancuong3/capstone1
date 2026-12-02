export interface SpeechAssessmentTrace {
  readonly source: string;
  readonly expected: string;
  readonly heard: string;
  readonly verdict: string;
  readonly engine?: string;
  readonly reason?: string;
  readonly audioBytes?: number;
  readonly quality?: string;
}

/** Session-only opt-in diagnostics: no audio, child identifiers or persistence.
 * Enable in devtools: sessionStorage.setItem('viread:speech-debug', '1'). */
export function traceSpeechAssessment(event: SpeechAssessmentTrace): void {
  try {
    if (
      typeof window === "undefined" ||
      window.sessionStorage.getItem("viread:speech-debug") !== "1"
    )
      return;
    console.debug("[ViRead speech assessment]", {
      ...event,
      at: new Date().toISOString(),
    });
  } catch {
    // Diagnostics must never affect recording or scoring in restricted storage.
  }
}
