import { onTestFinished } from "vitest";

import {
  getVoicePolicyPreferences,
  setSpeechUploadParent,
  setVoicePolicyPreferences,
} from "@/lib/reading/session-voice-lock";

/** For scenarios that explicitly exercise a mocked server or its failure. */
export function allowFixtureSpeechUpload(parentId = "fixture-parent") {
  setSpeechUploadParent(parentId);
  const saved = getVoicePolicyPreferences();
  setVoicePolicyPreferences({
    providerMode: "local_with_google_fallback",
    allowGoogleSttFallback: true,
  });
  onTestFinished(() => {
    setVoicePolicyPreferences(saved);
  });
}
