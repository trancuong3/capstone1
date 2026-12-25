import { describe, expect, it } from "vitest";
import {
  createGoldenNetworkTrace,
  labelGoldenRequest,
} from "@/test/browser/golden-path-diagnostics";

const origin = "http://127.0.0.1:8000";
describe("Golden Path failure trace labels", () => {
  it("records only allowlisted retry status, not raw speech, IDs or unknown values", () => {
    expect(
      labelGoldenRequest(`${origin}/reading/events?token=private`, "POST", {
        Type: "WORD_RETRY",
        Status: "CONFIRMED",
        Metadata: { recognized_text: "private" },
        SessionId: "private",
      }),
    ).toEqual({
      endpoint: "retry-event",
      method: "POST",
      retryStatus: "CONFIRMED",
    });
    expect(
      labelGoldenRequest(`${origin}/reading/events`, "POST", {
        Type: "WORD_RETRY",
        Status: "private",
      }),
    ).toEqual({ endpoint: "retry-event", method: "POST" });
    expect(
      labelGoldenRequest(`${origin}/reading/events`, "POST", {
        Type: "private",
      }),
    ).toEqual({ endpoint: "reading-event", method: "POST" });
  });
  it("classifies only synthetic loopback endpoints and never retains route IDs", () => {
    expect(
      labelGoldenRequest(`${origin}/reading/sessions/private/finish`, "POST"),
    ).toEqual({ endpoint: "finish", method: "POST" });
    expect(
      labelGoldenRequest(
        `${origin}/reading/sessions/private/pages/secret/complete`,
        "POST",
      ),
    ).toEqual({ endpoint: "page-complete", method: "POST" });
    expect(
      labelGoldenRequest(`${origin}/tutor/private/questions/generate`, "POST"),
    ).toEqual({ endpoint: "quiz-generate", method: "POST" });
    expect(
      labelGoldenRequest(`${origin}/tutor/private/questions/next`, "GET"),
    ).toEqual({ endpoint: "quiz-next", method: "GET" });
    expect(
      labelGoldenRequest(
        `${origin}/tutor/private/questions/secret/answer`,
        "POST",
      ),
    ).toEqual({ endpoint: "quiz-answer", method: "POST" });
    expect(
      labelGoldenRequest(`${origin}/tutor/private/questions/next`, "OPTIONS"),
    ).toBeNull();
    expect(
      labelGoldenRequest(
        "https://example.com/tutor/private/questions/next",
        "GET",
      ),
    ).toBeNull();
    expect(labelGoldenRequest(`${origin}/other`, "POST")).toBeNull();
  });
  it("bounds the trace, records response status or failure, and returns detached snapshots", () => {
    let time = 10;
    const trace = createGoldenNetworkTrace(() => time);
    const label = {
      endpoint: "retry-event",
      method: "POST",
      retryStatus: "CONFIRMED",
    } as const;
    for (let index = 0; index < 100; index++) {
      time++;
      trace.record(label, "request");
    }
    time += 10;
    trace.record(label, "response", 201);
    trace.record({ endpoint: "quiz-next", method: "GET" }, "failed");
    const snapshot = trace.snapshot();
    expect(snapshot).toHaveLength(96);
    expect(snapshot.at(-2)).toEqual({
      ...label,
      phase: "response",
      elapsedMs: 110,
      status: 201,
    });
    expect(snapshot.at(-1)).toEqual({
      endpoint: "quiz-next",
      method: "GET",
      phase: "failed",
      elapsedMs: 110,
    });
    snapshot[0].elapsedMs = -1;
    expect(trace.snapshot()[0].elapsedMs).toBeGreaterThan(0);
  });
});
