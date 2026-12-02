import { afterEach, describe, expect, it, vi } from "vitest";
import { traceSpeechAssessment } from "@/lib/reading/speech-assessment-trace";

afterEach(() => {
  sessionStorage.removeItem("viread:speech-debug");
  vi.restoreAllMocks();
});

describe("speech assessment diagnostics", () => {
  it("logs expected and heard only after this tab explicitly enables diagnostics", () => {
    const debug = vi.spyOn(console, "debug").mockImplementation(() => {});
    const event = {
      source: "test",
      expected: "bé",
      heard: "bè",
      verdict: "INCORRECT",
    };
    traceSpeechAssessment(event);
    expect(debug).not.toHaveBeenCalled();
    sessionStorage.setItem("viread:speech-debug", "1");
    traceSpeechAssessment(event);
    expect(debug).toHaveBeenCalledWith(
      "[ViRead speech assessment]",
      expect.objectContaining(event),
    );
    expect(sessionStorage.length).toBe(1);
  });
  it("does not interrupt an attempt when storage access is blocked", () => {
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new Error("blocked");
    });
    expect(() =>
      traceSpeechAssessment({
        source: "test",
        expected: "bé",
        heard: "",
        verdict: "unknown",
      }),
    ).not.toThrow();
  });
});
