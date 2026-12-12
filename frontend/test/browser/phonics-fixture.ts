import { expect, type Route } from "@playwright/test";

/** Synthetic complete spelling audio, only for isolated browser API fixtures. */
export async function fulfillPhonicsFixture(
  route: Route,
  headers: Record<string, string>,
) {
  expect(route.request().method()).toBe("POST");
  const body = route.request().postDataJSON() as {
    steps: { id: string; spoken_text: string; pause_after_ms: number }[];
    voice_id?: string;
  };
  expect(body.steps.length).toBeGreaterThan(0);
  for (const step of body.steps) {
    expect(step.id).toBeTruthy();
    expect(step.spoken_text.trim()).toBeTruthy();
    expect(step.pause_after_ms).toBeGreaterThanOrEqual(0);
  }
  const duration = body.steps.length * 0.2;
  const audio = Buffer.alloc(44 + body.steps.length * 6400);
  audio.write("RIFF");
  audio.writeUInt32LE(audio.length - 8, 4);
  audio.write("WAVEfmt ", 8);
  audio.writeUInt32LE(16, 16);
  audio.writeUInt16LE(1, 20);
  audio.writeUInt16LE(1, 22);
  audio.writeUInt32LE(16000, 24);
  audio.writeUInt32LE(32000, 28);
  audio.writeUInt16LE(2, 32);
  audio.writeUInt16LE(16, 34);
  audio.write("data", 36);
  audio.writeUInt32LE(audio.length - 44, 40);
  return route.fulfill({
    headers,
    contentType: "application/json",
    body: JSON.stringify({
      audio_base64: audio.toString("base64"),
      content_type: "audio/wav",
      duration_seconds: duration,
      step_timings: body.steps.map((step, index) => ({
        id: step.id,
        index,
        start: index * 0.2,
        end: (index + 1) * 0.2,
      })),
      provider: "local",
      resolved_voice_id: body.voice_id ?? "local_north_truc_ly",
      region: route.request().headers()["x-voice-region"] ?? "north",
      model_version: "browser-fixture",
    }),
  });
}
