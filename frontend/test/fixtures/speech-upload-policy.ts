import { onTestFinished } from "vitest";

import {
  getVoicePolicyPreferences,
  setVoicePolicyPreferences,
} from "@/lib/reading/session-voice-lock";

/** For scenarios that explicitly exercise a mocked server or its failure. */
export function allowFixtureSpeechUpload() {
  const saved = getVoicePolicyPreferences();
  setVoicePolicyPreferences({
    providerMode: "local_with_google_fallback",
    allowGoogleSttFallback: true,
  });
  onTestFinished(() => {
    setVoicePolicyPreferences(saved);
  });
}
