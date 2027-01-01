import { allowFixtureSpeechUpload } from "@/test/fixtures/speech-upload-policy";
import { beforeEach } from "vitest";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { SpeechService } from "@/lib/api/speech-service";
import {
  LocalSegmentSpeechRecognition,
  resetLocalSttEmergencyStateForTests,
} from "@/lib/reading/local-segment-speech-recognition";
import { resetVoiceEngineStatus } from "@/lib/reading/voice-engine-status";

type Frame = { type: string; turn_id?: string; next_turn_id?: string };

async function createFixture(transcribe = vi.fn()) {
  const frames: Frame[] = [];
  const sockets: MockWs[] = [];
  class MockWs {
    static OPEN = 1;
    static CONNECTING = 0;
    readyState = MockWs.OPEN;
    binaryType = "";
    onopen: (() => void) | null = null;
    onmessage: ((event: MessageEvent) => void) | null = null;
    onerror: (() => void) | null = null;
    onclose: ((event: CloseEvent) => void) | null = null;

    constructor() {
      sockets.push(this);
      queueMicrotask(() => this.onopen?.());
    }

    send(data: string | ArrayBuffer) {
      if (typeof data === "string") frames.push(JSON.parse(data) as Frame);
    }

    emit(frame: Record<string, unknown>) {
      this.onmessage?.({ data: JSON.stringify(frame) } as MessageEvent);
    }

    close() {}
  }
  vi.stubGlobal("WebSocket", MockWs);

  const rec = new LocalSegmentSpeechRecognition(
    { transcribe } as unknown as SpeechService,
    () => ({ sessionId: "test-session", pageId: "test-page" }),
    async () => ({
      wsUrl: "wss://api.example.test/voice/stt-stream",
      token: "fixture-token",
    }),
  );
  const results: { isFinal: boolean; text: string; turnId?: string }[] = [];
  rec.onresult = ({ resultIndex, results: items }) => {
    const item = items[resultIndex];
    results.push({
      isFinal: item.isFinal,
      text: item[0].transcript,
      turnId: item.turnId,
    });
  };
  // Use the actual segmentation and transport implementation, with a
  // synthetic sample-level fixture and no microphone or network provider.
  const internal = rec as unknown as {
    active: boolean;
    openSttWebSocket: () => Promise<void>;
    consumeSamples16k: (chunk: Float32Array) => void;
  };
  internal.active = true;
  await internal.openSttWebSocket();
  await Promise.resolve();
  const socket = sockets[0]!;
  socket.emit({ type: "ready" });

  const speech = () => {
    for (let i = 0; i < 7; i++) {
      internal.consumeSamples16k(new Float32Array(640).fill(0.015));
    }
  };
  const flush = () => {
    speech();
    for (let i = 0; i < 20; i++) {
      internal.consumeSamples16k(new Float32Array(640));
    }
    const frame = frames.filter((entry) => entry.type === "flush").at(-1);
    expect(frame?.turn_id).toBeTruthy();
    expect(frame?.next_turn_id).toBeTruthy();
    return frame!;
  };

  const emit = (type: "final" | "interim", turnId: string, text: string) => {
    socket.emit({
      type,
      turn_id: turnId,
      session_id: "test-session",
      page_id: "test-page",
      text,
    });
  };

  return { rec, results, frames, speech, flush, emit, transcribe };
}

describe("LocalSegmentSpeechRecognition WebSocket turn ownership", () => {
  beforeEach(() => {
    allowFixtureSpeechUpload();
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    resetLocalSttEmergencyStateForTests();
    resetVoiceEngineStatus();
  });

  it("emits only the fallback result when an old WS final arrives after the flush deadline", async () => {
    vi.useFakeTimers();
    let complete!: (result: { text: string }) => void;
    const transcribe = vi.fn(
      () =>
        new Promise<{ text: string }>((resolve) => {
          complete = resolve;
        }),
    );
    const fixture = await createFixture(transcribe);
    try {
      const first = fixture.flush();
      await vi.advanceTimersByTimeAsync(1_801);
      expect(transcribe).toHaveBeenCalledTimes(1);

      // This turn has already transferred ownership to the HTTP fallback.
      fixture.emit("final", first.turn_id!, "con mèo");
      complete({ text: "con mèo" });
      await vi.advanceTimersByTimeAsync(0);

      expect(fixture.results).toEqual([
        { isFinal: true, text: "con mèo", turnId: first.turn_id },
      ]);
    } finally {
      fixture.rec.abort();
    }
  });

  it("discards previous-turn interims without suppressing the current turn", async () => {
    vi.useFakeTimers();
    const fixture = await createFixture();
    try {
      const first = fixture.flush();
      fixture.speech();
      fixture.emit("interim", first.turn_id!, "con mèo");
      fixture.emit("interim", first.next_turn_id!, "đang đọc");
      expect(fixture.results).toEqual([
        { isFinal: false, text: "đang đọc", turnId: first.next_turn_id },
      ]);
    } finally {
      fixture.rec.abort();
    }
  });

  it("discards a replayed final after an acknowledged WS flush", async () => {
    vi.useFakeTimers();
    const fixture = await createFixture();
    try {
      const first = fixture.flush();
      fixture.emit("final", first.turn_id!, "con mèo");
      await vi.advanceTimersByTimeAsync(0);
      fixture.emit("final", first.turn_id!, "con mèo");
      expect(fixture.results).toEqual([
        { isFinal: true, text: "con mèo", turnId: first.turn_id },
      ]);
      expect(fixture.transcribe).not.toHaveBeenCalled();
    } finally {
      fixture.rec.abort();
    }
  });

  it("preserves FIFO for two pending WS flushes when responses arrive out of order", async () => {
    vi.useFakeTimers();
    const fixture = await createFixture();
    try {
      const first = fixture.flush();
      const second = fixture.flush();
      expect(second.turn_id).toBe(first.next_turn_id);
      fixture.emit("final", second.turn_id!, "đang đọc");
      await vi.advanceTimersByTimeAsync(0);
      expect(fixture.results).toEqual([]);
      fixture.emit("final", first.turn_id!, "con mèo");
      await vi.advanceTimersByTimeAsync(0);
      expect(fixture.results).toEqual([
        { isFinal: true, text: "con mèo", turnId: first.turn_id },
        { isFinal: true, text: "đang đọc", turnId: second.turn_id },
      ]);
      expect(fixture.transcribe).not.toHaveBeenCalled();
    } finally {
      fixture.rec.abort();
    }
  });

  it("still accepts a spontaneous final for the currently streaming turn", async () => {
    const fixture = await createFixture();
    try {
      fixture.speech();
      const current = fixture.frames.find((frame) => frame.type === "start");
      expect(current?.turn_id).toBeTruthy();
      fixture.emit("final", current!.turn_id!, "con mèo");
      expect(fixture.results).toEqual([
        { isFinal: true, text: "con mèo", turnId: current?.turn_id },
      ]);
    } finally {
      fixture.rec.abort();
    }
  });
});
