import { describe, expect, it } from "vitest";
import {
  AudioQualityMonitor,
  hasShortWordBlockingAudioIssue,
  hasUnusableAudio,
} from "@/lib/reading/audio-quality";
import { isConfirmedSilentVoiceCapture } from "@/lib/reading/voice-capture-guard";

function frame(level: number) {
  return Float32Array.from({ length: 128 }, (_, i) => (i % 2 ? level : -level));
}
function feed(
  monitor: AudioQualityMonitor,
  level: number,
  start: number,
  end: number,
) {
  for (let t = start; t <= end; t += 20) monitor.addFrame(frame(level), t);
  return monitor.getSnapshot();
}

describe("audio quality and adaptive activity", () => {
  it("dates a short word from its first active frame without treating one click as speech", () => {
    const monitor = new AudioQualityMonitor({ mode: "short-word" });
    feed(monitor, 0.001, 0, 2_980);
    expect(monitor.getSpeechCandidateStart()).toBeNull();
    expect(monitor.addFrame(frame(0.02), 2_995).isSpeaking).toBe(false);
    expect(monitor.getSpeechCandidateStart()).toBe(2_995);
    expect(monitor.addFrame(frame(0.001), 3_010).isSpeaking).toBe(false);
    expect(monitor.getSpeechCandidateStart()).toBeNull();
    feed(monitor, 0.02, 3_030, 3_090);
    expect(monitor.getSpeechCandidateStart()).toBe(3_030);
    expect(monitor.getSnapshot().isSpeaking).toBe(true);
  });

  it("retains the confirmed onset through a brief gap across the 3 s boundary", () => {
    const monitor = new AudioQualityMonitor({ mode: "short-word" });
    feed(monitor, 0.001, 0, 2_940);
    monitor.addFrame(frame(0.001), 2_954);
    for (const time of [2_970, 2_986, 3_002, 3_018, 3_034]) {
      monitor.addFrame(frame(0.022), time);
    }
    const tail = monitor.addFrame(frame(0.001), 3_050);
    expect(tail.isSpeaking).toBe(true);
    expect(tail.speechDurationMs).toBeGreaterThanOrEqual(40);
    expect(monitor.getSpeechCandidateStart()).toBe(2_970);
    feed(monitor, 0.001, 3_070, 3_350);
    expect(monitor.getSpeechCandidateStart()).toBeNull();
    monitor.addFrame(frame(0.022), 3_366);
    expect(monitor.getSpeechCandidateStart()).toBe(3_366);
  });

  it("remains unknown without an analyzer", () => {
    const snapshot = new AudioQualityMonitor().getSnapshot();
    expect(snapshot.status).toBe("UNKNOWN");
    expect(hasUnusableAudio(snapshot)).toBe(false);
  });
  it("distinguishes silence from missing audio", () => {
    const q = feed(new AudioQualityMonitor(), 0, 0, 2000);
    expect(q.status).toBe("SILENCE");
    expect(q.speechDurationMs).toBe(0);
    expect(hasUnusableAudio(q)).toBe(true);
  });
  it("does not discard quiet or brief nonzero audio just because the last frame is silent", () => {
    const low = new AudioQualityMonitor();
    feed(low, 0.001, 0, 400);
    const lowSnap = feed(low, 0, 420, 800);
    expect(lowSnap.status).toBe("LOW_VOLUME");
    expect(lowSnap.rms).toBe(0);
    expect(lowSnap.speechDurationMs).toBe(0);
    expect(isConfirmedSilentVoiceCapture(lowSnap)).toBe(false);

    const brief = new AudioQualityMonitor();
    feed(brief, 0.05, 0, 40);
    const briefSnap = feed(brief, 0, 60, 100);
    expect(briefSnap.status).toBe("AUDIO_TOO_SHORT");
    expect(briefSnap.rms).toBe(0);
    expect(isConfirmedSilentVoiceCapture(briefSnap)).toBe(false);
  });

  it("still suppresses measured silence, including a short all-zero capture", () => {
    expect(
      isConfirmedSilentVoiceCapture(feed(new AudioQualityMonitor(), 0, 0, 100)),
    ).toBe(true);
    expect(
      isConfirmedSilentVoiceCapture(
        feed(new AudioQualityMonitor(), 0, 0, 1000),
      ),
    ).toBe(true);
    expect(
      isConfirmedSilentVoiceCapture(new AudioQualityMonitor().getSnapshot()),
    ).toBe(false);
  });

  it("does not report invalid PCM as confirmed silence", () => {
    const monitor = new AudioQualityMonitor();
    monitor.addFrame(frame(Number.NaN), 0);
    expect(isConfirmedSilentVoiceCapture(feed(monitor, 0, 20, 500))).toBe(
      false,
    );
  });

  it("does not turn low volume into a child error", () => {
    const m = new AudioQualityMonitor();
    feed(m, 0.0001, 0, 400);
    expect(feed(m, 0.005, 420, 1200).status).toBe("LOW_VOLUME");
  });
  it("detects activity above a measured floor and holds through brief pauses", () => {
    const m = new AudioQualityMonitor();
    feed(m, 0.001, 0, 400);
    expect(feed(m, 0.1, 420, 1000).status).toBe("SPEECH_DETECTED");
    expect(feed(m, 0.001, 1020, 1100).isSpeaking).toBe(true);
    expect(feed(m, 0.001, 1120, 1600).isSpeaking).toBe(false);
    expect(m.getSnapshot().speechDurationMs).toBeGreaterThan(100);
  });
  it("does not label constant loud fan noise as speech", () => {
    const q = feed(new AudioQualityMonitor(), 0.15, 0, 2000);
    expect(q.status).toBe("BACKGROUND_NOISE");
    expect(q.isSpeaking).toBe(false);
  });
  it("rejects a sudden loud impulse as evidence of speech", () => {
    const m = new AudioQualityMonitor();
    feed(m, 0.001, 0, 400);
    m.addFrame(frame(0.8), 420);
    expect(feed(m, 0.001, 440, 1000).speechDurationMs).toBe(0);
  });
  it("flags sustained clipping and invalid samples", () => {
    expect(feed(new AudioQualityMonitor(), 1, 0, 1000).status).toBe(
      "INVALID_AUDIO",
    );
    const m = new AudioQualityMonitor();
    expect(m.addFrame(frame(Number.NaN), 0).status).toBe("INVALID_AUDIO");
  });
  it("marks very short recordings without inferring pronunciation", () => {
    expect(feed(new AudioQualityMonitor(), 0.1, 0, 100).status).toBe(
      "AUDIO_TOO_SHORT",
    );
  });
  it("does not oscillate for single frames near the threshold", () => {
    const m = new AudioQualityMonitor();
    feed(m, 0.001, 0, 400);
    for (let t = 420; t <= 1200; t += 20)
      m.addFrame(frame(t % 40 ? 0.004 : 0.001), t);
    expect(m.getSnapshot().isSpeaking).toBe(false);
  });

  it("child-passage mode accepts soft child voices (RMS 0.0055) and holds across ~450ms spelling pauses (G22)", () => {
    const m = new AudioQualityMonitor({ mode: "child-passage" });
    feed(m, 0.0005, 0, 200);
    // Soft Grade-1 child voice at RMS 0.0055 -> SPEECH_DETECTED (not LOW_VOLUME)
    expect(feed(m, 0.0055, 220, 700).status).toBe("SPEECH_DETECTED");
    // 420ms breath/spelling pause between "ô i ôi" and "tờ ôi tôi" -> still speaking
    expect(feed(m, 0.0005, 720, 1120).isSpeaking).toBe(true);
    // Longer 600ms silence -> ends speaking cleanly
    expect(feed(m, 0.0005, 1140, 1340).isSpeaking).toBe(false);
    // Constant loud fan noise is still rejected as BACKGROUND_NOISE
    expect(
      feed(new AudioQualityMonitor({ mode: "child-passage" }), 0.15, 0, 2000)
        .status,
    ).toBe("BACKGROUND_NOISE");
  });

  it("ignores float32 overshoot 1.0001 and does not block STT on clipping when speechDurationMs >= minSpeechDurationMs", () => {
    const overshootMonitor = new AudioQualityMonitor({ mode: "short-word" });
    feed(overshootMonitor, 0.001, 0, 40);
    for (let t = 60; t <= 220; t += 20) {
      overshootMonitor.addFrame(frame(1.0001), t);
    }
    const overshootSnap = overshootMonitor.getSnapshot();
    expect(overshootSnap.clipped).toBe(true);
    expect(overshootSnap.speechDurationMs).toBeGreaterThanOrEqual(40);
    expect(hasShortWordBlockingAudioIssue(overshootSnap)).toBe(false);

    // Real NaN invalid audio MUST still block STT
    const nanMonitor = new AudioQualityMonitor({ mode: "short-word" });
    const nanSnap = nanMonitor.addFrame(frame(Number.NaN), 0);
    expect(nanSnap.status).toBe("INVALID_AUDIO");
    expect(nanSnap.clipped).toBe(false);
    expect(hasShortWordBlockingAudioIssue(nanSnap)).toBe(true);
  });

  it("short-word profile detects 40ms onset quickly with onsetMultiplier=1.8", () => {
    const m = new AudioQualityMonitor({ mode: "short-word" });
    feed(m, 0.001, 0, 40);
    const snap = feed(m, 0.006, 60, 200);
    expect(snap.status).toBe("SPEECH_DETECTED");
    expect(snap.speechDurationMs).toBeGreaterThanOrEqual(40);
  });
});
