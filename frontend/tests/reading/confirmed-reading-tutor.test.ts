import { describe, expect, it } from "vitest";
import {
  createAutomationState,
  reduce,
  nextWakeAt,
  AUTO_HELP_LADDER_CONFIG,
  type AutomationEvent,
  type AutomationState,
  type AutomationEffect,
} from "@/lib/reading/reading-automation";

const page = {
  sessionId: "one",
  pageId: "first",
  revisionId: "first-edition",
  isLastPage: false,
};
const words = [{ id: "w0" }, { id: "w1" }, { id: "w2" }, { id: "w3" }];
function lesson() {
  let state: AutomationState = createAutomationState(
    { assist: true, autoAdvance: true },
    AUTO_HELP_LADDER_CONFIG,
  );
  const log: AutomationEffect[] = [];
  let now = 0;
  const send = (event: AutomationEvent) => {
    now = event.at;
    const next = reduce(state, event);
    state = next.state;
    log.push(...next.effects);
    return next.effects;
  };
  const listen = () =>
    send({ type: "LISTEN_RESULT", at: now, runId: state.runId, ok: true });
  const tick = (ms: number) => send({ type: "TICK", at: now + ms });
  const evidence = (
    turnId: number,
    wordId = "w0",
    outcome: "correct" | "retry" | "unclear" = "retry",
  ) =>
    send({
      type: "WORD_EVIDENCE",
      at: now + 10,
      runId: state.runId,
      pageId: page.pageId,
      revisionId: page.revisionId,
      wordId,
      outcome,
      turnId,
    });
  const finish = (ok = true) => {
    if (!state.modeling) throw new Error("no active playback");
    send({
      type: ok ? "MODEL_ENDED" : "MODEL_FAILED",
      at: now + 350,
      gen: state.modeling.gen,
    });
    if (state.resumeListenAt !== null) {
      tick(state.resumeListenAt - now);
      listen();
    }
  };
  const plays = () =>
    log.filter((e) => e.type === "PLAY_MODEL").map((e) => e.kind);
  send({ type: "START_PAGE", at: now, page, words });
  listen();
  return {
    tick,
    evidence,
    finish,
    send,
    plays,
    log,
    get state() {
      return state;
    },
    get now() {
      return now;
    },
  };
}

describe("Live reading tutor — independently heard turns, not transcript callbacks", () => {
  it("asks once to repeat, then offers listening or neutral continuation", () => {
    const t = lesson();
    t.evidence(1, "w0", "unclear");
    t.evidence(1, "w0", "unclear");
    t.tick(800);
    expect(t.plays()).toEqual([]);
    t.tick(1600);
    expect(t.plays()).toEqual(["prompt"]);
    expect(t.state.cursor).toBe(0);
    expect(t.state.choice).toBeNull();
    t.finish();
    t.evidence(2, "w0", "unclear");
    t.tick(2200);
    expect(t.state.choice).toBe("unclear");
    expect(t.state.listening).toBe(false);
    t.tick(60000);
    expect(t.plays()).toEqual(["prompt"]);
    const effects = t.send({
      type: "CHOOSE_READING",
      action: "continue",
      at: t.now,
    });
    expect(effects).toContainEqual({ type: "ADVANCE_UNCERTAIN", wordId: "w0" });
    expect(t.state.cursor).toBe(1);
    expect(t.state.wordStates.w0).toBe("uncertain");
    expect(t.state.gaveUp).toEqual([]);
    expect(t.state.needsPractice).toEqual([]);
    expect(t.state.helped).toEqual([]);
    expect(t.state.attempts).toEqual({});
  });

  it("lets the child finish, cancels a reminder on correction and ignores a stale pair", () => {
    const t = lesson();
    t.evidence(1, "w0", "unclear");
    t.tick(950);
    t.send({ type: "SPEECH_ACTIVITY", at: t.now, runId: t.state.runId });
    t.tick(950);
    expect(t.plays()).toEqual([]);
    t.evidence(2, "w0", "correct");
    t.evidence(3, "w0", "unclear");
    t.tick(2000);
    expect(t.plays()).toEqual([]);
    expect(t.state.cursor).toBe(1);
    expect(t.state.wordStates.w0).toBe("correct");
    expect(t.state.needsPractice).toEqual([]);
    expect(t.state.choice).toBeNull();
  });

  it("never uses two unclear syllables as a second clear failed attempt", () => {
    const t = lesson();
    t.evidence(1);
    t.evidence(2, "w0", "unclear");
    t.tick(1800);
    expect(t.plays()).toEqual(["prompt"]);
    t.finish();
    t.evidence(3);
    t.tick(1800);
    expect(t.plays()).toEqual(["prompt"]);
    t.evidence(4);
    t.tick(1800);
    expect(t.plays()).toEqual(["prompt", "spell"]);
  });

  it("does not interrupt a line choice or count silence as an attempt", () => {
    const t = lesson();
    t.evidence(1);
    t.evidence(2);
    const event = {
      type: "LINE_LOCATION" as const,
      runId: t.state.runId,
      pageId: page.pageId,
      revisionId: page.revisionId,
      currentWordId: "w0",
      waiting: true,
    };
    t.send({ ...event, at: t.now });
    t.tick(30000);
    expect(t.plays()).toEqual([]);
    expect(t.state.needsPractice).toEqual([]);
    expect(nextWakeAt(t.state, t.now)).toBeNull();
    t.send({
      ...event,
      at: t.now,
      waiting: false,
      currentWordId: "w2",
      revisionId: "previous",
    });
    t.tick(30000);
    expect(t.plays()).toEqual([]);
    t.send({ ...event, at: t.now, waiting: false, currentWordId: "w2" });
    t.evidence(3, "w1", "correct");
    expect(t.state.cursor).toBe(2);
    expect(t.state.wordStates.w0).toBe("pending");
    expect(t.state.wordStates.w1).toBe("correct");
    t.tick(100);
    expect(t.plays()).toEqual([]);
    t.tick(30000);
    expect(t.plays()).toEqual(["prompt"]);
  });

  it("a line selected after pausing sets the next cursor without starting a mic or supplying a score", () => {
    const t = lesson();
    t.send({ type: "PAUSE", at: t.now, by: "child" });
    const event = {
      type: "LINE_LOCATION" as const,
      runId: t.state.runId,
      pageId: page.pageId,
      revisionId: page.revisionId,
      currentWordId: "w0",
      waiting: true,
    };
    t.send({ ...event, at: t.now });
    const selected = t.send({
      ...event,
      at: t.now,
      waiting: false,
      currentWordId: "w3",
    });
    expect(selected).toEqual([]);
    expect(t.state.cursor).toBe(3);
    expect(t.state.userStopped).toBe(true);
    expect(t.state.listening).toBe(false);
    expect(Object.values(t.state.wordStates)).toEqual(
      words.map(() => "pending"),
    );
    expect(nextWakeAt(t.state, t.now)).toBeNull();
    t.send({ type: "RESUME", at: t.now, autoListen: false });
    expect(t.state.cursor).toBe(3);
    expect(t.state.listening).toBe(false);
    expect(t.plays()).toEqual([]);
  });
  it("waits for two different clear turns on the same word, then spells exactly once after the child finishes", () => {
    const t = lesson();
    t.evidence(1);
    t.tick(1800);
    t.evidence(1);
    t.tick(2000);
    expect(t.plays()).toEqual([]);
    expect(t.state.needsPractice).toEqual([]);
    t.evidence(2);
    t.tick(1300);
    t.send({ type: "SPEECH_ACTIVITY", at: t.now, runId: t.state.runId });
    t.tick(1000);
    expect(t.plays()).toEqual([]);
    t.tick(300);
    expect(t.plays()).toEqual(["spell"]);
    expect(t.state.helped).toEqual([]);
    t.finish();
    expect(t.state.helped).toEqual(["w0"]);
    expect(t.state.cursor).toBe(0);
    expect(t.state.attempts.w0).toBe(1);
  });
  it("uses one phrase only on the next difficulty, then waits with the mic off until a deliberate choice", () => {
    const t = lesson();
    t.evidence(1);
    t.evidence(2);
    t.tick(1700);
    t.finish();
    t.evidence(3);
    t.tick(1700);
    expect(t.plays()).toEqual(["spell", "phrase"]);
    t.finish();
    expect(t.state.choice).toBe("limit");
    expect(t.state.listening).toBe(false);
    expect(nextWakeAt(t.state, t.now)).toBeNull();
    t.tick(80000);
    expect(t.state.cursor).toBe(0);
    expect(t.state.gaveUp).toEqual([]);
    expect(t.log.some((x) => x.type === "GIVE_UP_WORD")).toBe(false);
    t.send({ type: "CHOOSE_READING", action: "retry", at: t.now });
    t.send({
      type: "LISTEN_RESULT",
      at: t.now,
      runId: t.state.runId,
      ok: true,
    });
    t.evidence(4);
    t.tick(2000);
    expect(t.plays()).toEqual(["spell", "phrase"]);
    expect(t.state.choice).toBe("limit");
    t.send({ type: "CHOOSE_READING", action: "continue", at: t.now });
    expect(t.state.cursor).toBe(1);
    expect(t.state.wordStates.w0).toBe("skipped");
    expect(t.log.filter((x) => x.type === "GIVE_UP_WORD")).toEqual([
      { type: "GIVE_UP_WORD", wordId: "w0" },
    ]);
  });
  it("gives only one gentle reminder on silence and never spends or saves a reading attempt", () => {
    const t = lesson();
    t.tick(10100);
    expect(t.plays()).toEqual(["prompt"]);
    t.finish();
    t.tick(20000);
    expect(t.state.choice).toBe("silence");
    expect(t.state.listening).toBe(false);
    t.tick(65000);
    expect(t.plays()).toEqual(["prompt"]);
    expect(t.state.attempts).toEqual({});
    expect(t.state.helped).toEqual([]);
    expect(t.state.needsPractice).toEqual([]);
    expect(t.state.cursor).toBe(0);
    expect(t.log.some((x) => x.type === "SAVE_PAGE")).toBe(false);
    t.send({ type: "CHOOSE_READING", action: "continue", at: t.now });
    expect(t.state.cursor).toBe(0);
  });
  it("ignores incomplete, stale, uncertain or corrected evidence without penalising a new word", () => {
    const t = lesson();
    t.evidence(1);
    t.send({
      type: "WORD_EVIDENCE",
      at: t.now,
      wordId: "w0",
      outcome: "retry",
      pageId: page.pageId,
      revisionId: page.revisionId,
      runId: t.state.runId,
    });
    t.tick(1700);
    expect(t.plays()).toEqual([]);
    t.evidence(2);
    t.send({ type: "UNSURE_POSITION", at: t.now, runId: t.state.runId });
    t.tick(1600);
    expect(t.plays()).toEqual([]);
    t.evidence(3, "w0", "correct");
    t.evidence(4, "w1");
    t.tick(1800);
    expect(t.plays()).toEqual([]);
    expect(t.state.needsPractice).toEqual([]);
    t.evidence(5, "w1");
    t.tick(1000);
    t.evidence(6, "w1", "correct");
    t.tick(2200);
    expect(t.state.wordStates.w1).toBe("correct");
    expect(t.state.cursor).toBe(2);
    expect(t.state.needsPractice).toEqual([]);
    expect(t.plays()).toEqual([]);
  });
  it("a late failed lesson never counts as help, never reopens the microphone, and cannot affect a new page", () => {
    const t = lesson();
    t.evidence(1);
    t.evidence(2);
    t.tick(1800);
    const gen = t.state.modelGen;
    t.finish(false);
    expect(t.state.choice).toBe("audio");
    t.tick(30000);
    expect(t.state.listening).toBe(false);
    expect(t.state.helped).toEqual([]);
    expect(t.state.attempts).toEqual({});
    t.send({
      type: "START_PAGE",
      at: t.now,
      page: { ...page, revisionId: "second-edition" },
      words,
    });
    const before = t.state;
    t.send({ type: "MODEL_ENDED", at: t.now, gen });
    expect(t.state).toEqual(before);
    expect(t.state.choice).toBeNull();
  });
  it("accepts only same-generation progress before playback and never bills a skipped model", () => {
    const t = lesson();
    t.evidence(1);
    t.evidence(2);
    t.tick(1700);
    const gen = t.state.modelGen;
    const correct = {
      type: "WORD_EVIDENCE",
      at: t.now,
      runId: t.state.runId,
      pageId: page.pageId,
      revisionId: page.revisionId,
      wordId: "w0",
      outcome: "correct",
    } as const;
    t.send(correct);
    t.send({ ...correct, drainingModelGen: gen - 1 });
    expect(t.state.cursor).toBe(0);
    t.send({ ...correct, drainingModelGen: gen });
    t.send({ type: "MODEL_SKIPPED", at: t.now, gen, reason: "progress" });
    t.tick(500);
    expect(t.state.cursor).toBe(1);
    expect(t.state.wordStates.w0).toBe("correct");
    expect(t.state.helped).toEqual([]);
    expect(t.state.attempts).toEqual({});
    expect(t.log.filter((e) => e.type === "START_LISTENING")).toHaveLength(2);
  });
  it("does not restart a missing mic or charge a reminder that was never heard", () => {
    const t = lesson();
    t.tick(10500);
    t.send({
      type: "MODEL_SKIPPED",
      at: t.now,
      gen: t.state.modelGen,
      reason: "inactive",
    });
    t.tick(60000);
    expect(t.state.silenceReminders).toBe(0);
    expect(t.state.listening).toBe(false);
    expect(t.log.filter((e) => e.type === "START_LISTENING")).toHaveLength(1);
  });
  it("answers only a named clarification option and never charges the child an automatic round", () => {
    const t = lesson();
    t.send({
      type: "DISAMBIGUATION_NEEDED",
      candidates: ["w0", "w1"],
      at: t.now,
    });
    t.finish();
    t.send({ type: "DISAMBIGUATION_RESOLVED", wordId: "w3", at: t.now });
    expect(t.plays()).toEqual(["clarify"]);
    t.send({ type: "DISAMBIGUATION_RESOLVED", wordId: "w1", at: t.now });
    expect(t.plays()).toEqual(["clarify", "word"]);
    t.finish();
    expect(t.state.attempts).toEqual({});
    expect(t.state.cursor).toBe(0);
    t.send({ type: "DISAMBIGUATION_RESOLVED", wordId: "w1", at: t.now });
    expect(t.plays()).toEqual(["clarify", "word"]);
  });
  it("changes a queued reminder to a requested word only when the current recorder asks before playback", () => {
    const t = lesson();
    t.tick(11000);
    const gen = t.state.modelGen;
    t.send({
      type: "DRAINED_HELP_REQUEST",
      gen: gen - 1,
      at: t.now,
      wordId: "w0",
    });
    expect(t.state.modeling?.reminder).toBe(true);
    t.send({ type: "DRAINED_HELP_REQUEST", gen, at: t.now, wordId: "w1" });
    expect(t.state.modeling?.reminder).toBe(true);
    t.send({ type: "DRAINED_HELP_REQUEST", gen, at: t.now, wordId: "w0" });
    t.finish();
    expect(t.state.helped).toEqual(["w0"]);
    expect(t.state.attempts).toEqual({});
    expect(t.state.silenceReminders).toBe(0);
    expect(t.state.cursor).toBe(0);
  });
  it("honours explicit help even with automatic assistance off without charging a round", () => {
    const t = lesson();
    t.send({ type: "SET_SETTINGS", at: t.now, settings: { assist: false } });
    t.send({ type: "HELP_REQUEST", at: t.now, scope: "word", source: "voice" });
    expect(t.plays()).toEqual(["word"]);
    t.finish();
    expect(t.state.attempts).toEqual({});
    expect(t.state.helped).toContain("w0");
    t.tick(90000);
    expect(t.plays()).toEqual(["word"]);
  });
  it.each(["network", "permission"])(
    "never reacquires a waiting child's mic after %s recovery",
    (source) => {
      const t = lesson();
      t.tick(11000);
      t.finish();
      t.tick(20000);
      expect(t.state.choice).toBe("silence");
      const starts = () =>
        t.log.filter((e) => e.type === "START_LISTENING").length;
      const before = starts();
      const change = (enabled: boolean) =>
        source === "network"
          ? t.send({ type: "NETWORK", at: t.now, online: enabled })
          : t.send({ type: "PERMISSION", at: t.now, granted: enabled });
      change(false);
      change(true);
      t.tick(60000);
      expect(starts()).toBe(before);
      expect(t.state.choice).toBe("silence");
      change(false);
      t.send({ type: "CHOOSE_READING", at: t.now, action: "retry" });
      expect(t.state.choice).toBe("silence");
      change(true);
      expect(starts()).toBe(before);
      t.send({ type: "CHOOSE_READING", at: t.now, action: "retry" });
      expect(starts()).toBe(before + 1);
    },
  );
});
