import type { Page } from "@playwright/test";
import { ids, PLAYWRIGHT_ORIGIN } from "./real-data-fixture";

// Only for synthetic microphone tests with an intercepted speech provider.
// Seed the test parent's initial choice without restoring a revoked grant.
export async function allowSyntheticSpeechUpload(page: Page) {
  await page.addInitScript(
    ({ origin, parentId }) => {
      if (location.origin !== origin || window.top !== window) return;
      const key = "viread.voice-policy.v2";
      if (localStorage.getItem(key) !== null) return;
      localStorage.setItem(
        key,
        JSON.stringify({
          providerMode: "local_with_google_fallback",
          allowGoogleSttFallback: true,
          allowGoogleTtsFallback: false,
          speechGrantParent: parentId,
          speechGrant: "fixture-grant",
        }),
      );
    },
    { origin: PLAYWRIGHT_ORIGIN, parentId: ids.parent },
  );
}
