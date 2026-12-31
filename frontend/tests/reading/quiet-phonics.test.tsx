import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { QuietReadingPage } from "@/components/reading/quiet-reading-page";
import type { ReadingPageDTO } from "@/types/reading";
import { buildPhonicsLesson } from "@/lib/reading/phonics-lesson";
import {
  getSpeechPreferences,
  resetSpeechPreferencesCache,
  resetSpeechPreferencesForActorSwitch,
  setSpeechPreferences,
  setSpeechVolume,
  SPEECH_PREFERENCES_META_STORAGE_KEY,
} from "@/lib/reading/speech-preferences";

const plan = buildPhonicsLesson("mốt");
if (!plan.supported) throw Error("Missing test lesson");
const lesson = plan;
const local: {
  lang: string;
  localService: boolean;
  name?: string;
  voiceURI?: string;
} = { lang: "vi-VN", localService: true };

function install(
  voices: (typeof local)[] = [
    { lang: "vi-VN", localService: false },
    { lang: "en-US", localService: true },
    local,
  ],
) {
  const target = new EventTarget();
  const synth = Object.assign(target, {
    getVoices: vi.fn(() => voices),
    speak: vi.fn<(value: SpeechSynthesisUtterance) => void>(),
    cancel: vi.fn(),
  });
  vi.stubGlobal("speechSynthesis", synth);
  vi.stubGlobal(
    "SpeechSynthesisUtterance",
    class {
      constructor(public text: string) {}
    },
  );
  return synth;
}
function renderLesson() {
  const view = samplePage("mốt");
  fireEvent.click(screen.getByRole("button", { name: "mốt" }));
  return view;
}
const trigger = () =>
  fireEvent.click(screen.getByRole("button", { name: "Nghe đánh vần" }));
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});
describe("quiet reader, optional pronunciation from a local device voice", () => {
  it("stops a device-only first visit when a sibling takes over in another tab", () => {
    const synth = install();
    setSpeechPreferences({ childId: "a", voiceId: "local_north_truc_ly" });
    resetSpeechPreferencesCache();
    const view = renderLesson();
    try {
      trigger();
      expect(synth.speak).toHaveBeenCalledOnce();
      const key = SPEECH_PREFERENCES_META_STORAGE_KEY;
      const oldValue = localStorage.getItem(key);
      const newValue = JSON.stringify({
        ...JSON.parse(oldValue!),
        childId: "b",
      });
      act(() => {
        localStorage.setItem(key, newValue);
        window.dispatchEvent(
          new StorageEvent("storage", {
            key,
            oldValue,
            newValue,
            storageArea: localStorage,
          }),
        );
      });
      expect(synth.cancel).toHaveBeenCalledOnce();
      expect(
        screen.getByRole("button", { name: "Nghe đánh vần" }),
      ).toBeEnabled();
    } finally {
      view.unmount();
      resetSpeechPreferencesForActorSwitch();
    }
  });

  it.each(["profile", "account", "other tab"] as const)(
    "stops a local syllable and its delayed continuation on a %s change",
    (change) => {
      vi.useFakeTimers();
      const synth = install();
      setSpeechPreferences({ childId: "a", voiceId: "local_north_truc_ly" });
      const view = renderLesson();
      try {
        trigger();
        const lateEnd = synth.speak.mock.calls[0][0].onend;
        act(() => {
          // The same reader can finish an audible sample after a voice change.
          setSpeechPreferences({ voiceId: "local_central_ngoc_tran" });
          expect(synth.cancel).not.toHaveBeenCalled();
          if (change === "other tab") {
            localStorage.clear();
            window.dispatchEvent(
              new StorageEvent("storage", {
                key: null,
                storageArea: localStorage,
              }),
            );
          } else if (change === "profile") {
            setSpeechPreferences({ childId: "b" });
          } else {
            resetSpeechPreferencesForActorSwitch();
          }
          lateEnd?.call(
            synth.speak.mock.calls[0][0],
            new Event("end") as SpeechSynthesisEvent,
          );
          vi.advanceTimersByTime(1_000);
        });
        expect(synth.cancel).toHaveBeenCalledOnce();
        expect(synth.speak).toHaveBeenCalledOnce();
        expect(
          screen.getByRole("button", { name: "Nghe đánh vần" }),
        ).toBeEnabled();
      } finally {
        view.unmount();
        resetSpeechPreferencesForActorSwitch();
      }
    },
  );

  it("discards a paused spelling step on profile change and uses the chosen speech volume", () => {
    vi.useFakeTimers();
    const synth = install();
    setSpeechPreferences({ childId: "a", voiceId: "local_north_truc_ly" });
    setSpeechVolume(0.4);
    const view = renderLesson();
    try {
      trigger();
      const output = synth.speak.mock.calls[0][0];
      act(() => {
        output.onend?.(new Event("end") as SpeechSynthesisEvent);
        setSpeechPreferences({ childId: "b" });
        vi.advanceTimersByTime(1_000);
      });
      expect(synth.speak).toHaveBeenCalledOnce();
      expect(output.volume).toBe(0.4);
    } finally {
      view.unmount();
      resetSpeechPreferencesForActorSwitch();
    }
  });

  it("keeps the same local narrator through spelling when the voice list changes order", () => {
    vi.useFakeTimers();
    const voice = { ...local, name: "Giọng đã chọn", voiceURI: "local:chosen" };
    const other = { ...voice, voiceURI: "local:other" };
    const synth = install([voice, other]);
    renderLesson();
    trigger();
    const first = synth.speak.mock.calls[0][0];
    const refreshed = { ...voice };
    synth.getVoices.mockReturnValue([other, refreshed]);
    act(() => {
      synth.dispatchEvent(new Event("voiceschanged"));
      first.onend?.(new Event("end") as SpeechSynthesisEvent);
      vi.advanceTimersByTime(lesson.steps[0].pauseAfterMs);
    });
    expect(synth.speak.mock.calls[1][0].voice).toBe(refreshed);
  });

  it("never advances to the next phrase in a replacement or remote voice", () => {
    vi.useFakeTimers();
    const voice = { ...local, name: "Giọng kể", voiceURI: "local:chosen" };
    const synth = install([voice]);
    samplePage("Mây mở sách. Bé đọc tiếp.");
    fireEvent.click(screen.getByRole("button", { name: "Nghe đến hết trang" }));
    const first = synth.speak.mock.calls[0][0];
    synth.getVoices.mockReturnValue([
      { ...voice, localService: false },
      { ...voice, voiceURI: "local:other" },
    ]);
    act(() => {
      synth.dispatchEvent(new Event("voiceschanged"));
      first.onend?.(new Event("end") as SpeechSynthesisEvent);
      vi.advanceTimersByTime(420);
    });
    expect(synth.speak).toHaveBeenCalledOnce();
    expect(screen.getByText("Cụm 1/2")).toBeVisible();
    expect(screen.getByText(/chưa phát được âm thanh/i)).toBeVisible();
  });
  it("excludes remote and non-Vietnamese voices and always shows the visual lesson", () => {
    const synth = install([
      { lang: "vi-VN", localService: false },
      { lang: "en-US", localService: true },
    ]);
    renderLesson();
    expect(screen.queryByRole("button", { name: "Nghe đánh vần" })).toBeNull();
    expect(screen.getAllByRole("listitem")).toHaveLength(lesson.steps.length);
    expect(synth.speak).not.toHaveBeenCalled();
    synth.getVoices.mockReturnValue([local]);
    act(() => {
      synth.dispatchEvent(new Event("voiceschanged"));
    });
    expect(screen.getByRole("button", { name: "Nghe đánh vần" })).toBeVisible();
    expect(synth.speak).not.toHaveBeenCalled();
  });
  it("one tap speaks the actual lesson with pauses and marks the current step", () => {
    vi.useFakeTimers();
    const synth = install();
    renderLesson();
    expect(synth.speak).not.toHaveBeenCalled();
    expect(screen.getByTestId("quiet-device-voice")).toHaveTextContent(
      /Giọng có sẵn trên thiết bị.*0,8×/,
    );
    expect(
      screen.getByTestId("quiet-device-voice").querySelector("bdi"),
    ).toBeNull();
    trigger();
    for (const [i, step] of lesson.steps.entries()) {
      expect(synth.speak).toHaveBeenCalledTimes(i + 1);
      const utterance = synth.speak.mock.calls[i][0];
      expect(utterance.voice).toBe(local);
      expect(utterance.text).toBe(step.spokenText);
      expect(screen.getAllByRole("listitem")[i]).toHaveAttribute(
        "aria-current",
        "step",
      );
      act(() => {
        utterance.onend?.(new Event("end") as SpeechSynthesisEvent);
      });
      if (i + 1 < lesson.steps.length) {
        expect(synth.speak).toHaveBeenCalledTimes(i + 1);
        act(() => {
          vi.advanceTimersByTime(step.pauseAfterMs);
        });
      }
    }
    expect(screen.getByRole("button", { name: "Nghe đánh vần" })).toBeVisible();
  });
  it("does not continue through background, late audio, unmount or a stale pause", () => {
    vi.useFakeTimers();
    const synth = install();
    const { unmount } = renderLesson();
    trigger();
    const old = synth.speak.mock.calls[0][0];
    const end = old.onend;
    act(() => {
      window.dispatchEvent(new Event("pagehide"));
    });
    expect(synth.cancel).toHaveBeenCalledOnce();
    act(() => {
      end?.call(old, new Event("end") as SpeechSynthesisEvent);
      vi.advanceTimersByTime(10000);
    });
    expect(synth.speak).toHaveBeenCalledOnce();
    trigger();
    const next = synth.speak.mock.calls[1][0];
    act(() => {
      next.onend?.(new Event("end") as SpeechSynthesisEvent);
    });
    unmount();
    act(() => {
      vi.advanceTimersByTime(10000);
    });
    expect(synth.speak).toHaveBeenCalledTimes(2);
  });
  it("recovers when the voice throws or never acknowledges playback", () => {
    vi.useFakeTimers();
    const synth = install();
    synth.speak.mockImplementationOnce(() => {
      throw new Error("Device gone");
    });
    renderLesson();
    trigger();
    expect(screen.getByText(/chưa phát được âm thanh/i)).toBeVisible();
    trigger();
    act(() => {
      vi.advanceTimersByTime(8000);
    });
    expect(screen.getByRole("button", { name: "Nghe đánh vần" })).toBeVisible();
    expect(screen.getByText(/chưa phát được âm thanh/i)).toBeVisible();
    expect(synth.speak).toHaveBeenCalledTimes(2);
  });
});

function samplePage(text = "Mây mở sách. Bé đọc tiếp.") {
  const page: ReadingPageDTO = {
    page_id: "test",
    page_revision_id: "edition",
    page_number: 1,
    confidence: null,
    width: 800,
    height: 800,
    text,
    words: text.split(" ").map((text, i) => ({
      word_id: `word-${i}`,
      word_index: i,
      line_index: 0,
      text,
      bbox: [i * 0.1, 0.1, 0.09, 0.08],
    })),
  };
  return render(
    <QuietReadingPage
      page={page}
      size={1}
      onSize={vi.fn()}
      navigation={{ openAtEnd: false }}
    />,
  );
}
describe("quiet reader local phrase guidance", () => {
  it("discloses the actual device voice and fixed rate, independently of the chosen AI teacher", () => {
    const previous = getSpeechPreferences();
    setSpeechPreferences({ voiceId: "local_north_truc_ly", speed: 0.9 });
    try {
      const device = { ...local, name: "Synthetic device VI" };
      const synth = install([
        { ...device, localService: false, name: "Remote VI" },
        device,
      ]);
      samplePage("Bé tưới cây.");
      expect(
        screen.getByText(/Giọng có sẵn trên thiết bị.*0,8×/),
      ).toBeVisible();
      expect(screen.getByText("Synthetic device VI")).toBeVisible();
      expect(screen.queryByText("Remote VI")).toBeNull();
      fireEvent.click(screen.getByRole("button", { name: "Nghe cả cụm" }));
      expect(synth.speak.mock.calls[0][0]).toMatchObject({
        voice: device,
        rate: 0.8,
      });
      fireEvent.click(screen.getByRole("button", { name: "tưới" }));
      trigger();
      expect(synth.speak.mock.calls[1][0]).toMatchObject({
        voice: device,
        rate: 0.8,
      });
      expect(getSpeechPreferences()).toMatchObject({
        voiceId: "local_north_truc_ly",
        speed: 0.9,
      });
    } finally {
      setSpeechPreferences(previous);
    }
  });
  it("updates the displayed device voice when voices become available and keeps the already playing voice name", () => {
    const synth = install([
      { ...local, localService: false, name: "Remote VI" },
    ]);
    samplePage();
    expect(screen.queryByText(/Giọng có sẵn trên thiết bị/)).toBeNull();
    const actual = { ...local, name: "First local VI" };
    const next = { ...local, name: "Second local VI" };
    synth.getVoices.mockReturnValue([actual]);
    act(() => synth.dispatchEvent(new Event("voiceschanged")));
    expect(screen.getByText("First local VI")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Nghe cả cụm" }));
    expect(synth.speak.mock.calls[0][0].voice).toBe(actual);
    synth.getVoices.mockReturnValue([next]);
    act(() => synth.dispatchEvent(new Event("voiceschanged")));
    expect(screen.getByText("First local VI")).toBeVisible();
    expect(screen.queryByText("Second local VI")).toBeNull();
    act(() =>
      synth.speak.mock.calls[0][0].onend?.(
        new Event("end") as SpeechSynthesisEvent,
      ),
    );
    expect(screen.getByText("Second local VI")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Nghe cả cụm" }));
    expect(synth.speak.mock.calls[1][0].voice).toBe(next);
    synth.getVoices.mockReturnValue([]);
    act(() => synth.dispatchEvent(new Event("voiceschanged")));
    expect(screen.queryByText(/Giọng có sẵn trên thiết bị/)).toBeNull();
    expect(screen.queryByText("Second local VI")).toBeNull();
    expect(
      screen.getByText(/Máy này chưa có giọng đọc tiếng Việt/),
    ).toBeVisible();
  });
  it("plays the rest of the open page in one tap, follows real phrase endings and offers an unscored restart", () => {
    vi.useFakeTimers();
    const synth = install();
    samplePage("Mây mở sách. Bé đọc tiếp. Cú lắng nghe.");
    fireEvent.click(screen.getByRole("button", { name: "Cụm tiếp theo" }));
    fireEvent.click(screen.getByRole("button", { name: "Nghe đến hết trang" }));
    const first = synth.speak.mock.calls[0][0];
    expect(first.text).toBe("Bé đọc tiếp.");
    act(() => vi.advanceTimersByTime(4200));
    expect(screen.getByText("Cụm 2/3")).toBeVisible();
    act(() => first.onend?.(new Event("end") as SpeechSynthesisEvent));
    act(() => vi.advanceTimersByTime(380));
    expect(screen.getByText("Cụm 3/3")).toBeVisible();
    const last = synth.speak.mock.calls[1][0];
    expect(last.text).toBe("Cú lắng nghe.");
    act(() => last.onend?.(new Event("end") as SpeechSynthesisEvent));
    act(() => vi.runOnlyPendingTimers());
    expect(screen.getByText(/Con nhớ nhất điều gì/)).toBeVisible();
    expect(synth.speak).toHaveBeenCalledTimes(2);
    fireEvent.click(screen.getByRole("button", { name: "Đọc lại" }));
    expect(screen.getByText("Cụm 1/3")).toBeVisible();
    expect(synth.speak).toHaveBeenCalledTimes(2);
  });
  it.each(["stop", "background", "word", "manual"] as const)(
    "cancels follow-along during a gap on %s and ignores stale callbacks",
    (reason) => {
      vi.useFakeTimers();
      const synth = install();
      samplePage("Mây mở sách. Bé đọc tiếp. Cú lắng nghe.");
      fireEvent.click(
        screen.getByRole("button", { name: "Nghe đến hết trang" }),
      );
      const first = synth.speak.mock.calls[0][0];
      const end = first.onend!;
      act(() => end.call(first, new Event("end") as SpeechSynthesisEvent));
      if (reason === "background")
        act(() => {
          document.dispatchEvent(new Event("viread:android-background"));
        });
      else
        fireEvent.click(
          screen.getByRole("button", {
            name:
              reason === "stop"
                ? "Dừng đọc mẫu"
                : reason === "manual"
                  ? "Cụm tiếp theo"
                  : "sách.",
          }),
        );
      act(() => {
        end.call(first, new Event("end") as SpeechSynthesisEvent);
        vi.advanceTimersByTime(30_000);
      });
      expect(synth.speak).toHaveBeenCalledTimes(1);
      expect(
        screen.getByText(reason === "manual" ? "Cụm 2/3" : "Cụm 1/3"),
      ).toBeVisible();
      expect(screen.queryByText(/chưa phát được âm thanh/i)).toBeNull();
    },
  );
  it("speaks only the visible phrase on demand and follows word boundaries without scoring", () => {
    const synth = install();
    const { container } = samplePage();
    expect(synth.speak).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Nghe cả cụm" }));
    const utterance = synth.speak.mock.calls[0][0];
    expect(utterance.text).toBe("Mây mở sách.");
    expect(utterance.voice).toBe(local);
    expect(container.querySelector("[data-word-id][aria-current]")).toBeNull();
    const boundary = utterance.onboundary!;
    act(() =>
      boundary.call(utterance, {
        charIndex: 4,
        name: "word",
      } as SpeechSynthesisEvent),
    );
    expect(screen.getByRole("button", { name: "mở" })).toHaveAttribute(
      "aria-current",
      "true",
    );
    expect(
      container.querySelectorAll('[data-reading-state="unread"]'),
    ).toHaveLength(3);
    act(() =>
      boundary.call(utterance, {
        charIndex: 8,
        name: "sentence",
      } as SpeechSynthesisEvent),
    );
    expect(screen.getByRole("button", { name: "mở" })).toHaveAttribute(
      "aria-current",
      "true",
    );
    fireEvent.click(screen.getByRole("button", { name: "Cụm tiếp theo" }));
    expect(synth.cancel).toHaveBeenCalledOnce();
    act(() =>
      boundary.call(utterance, {
        charIndex: 1,
        name: "word",
      } as SpeechSynthesisEvent),
    );
    expect(container.querySelector("[data-word-id][aria-current]")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Nghe cả cụm" }));
    expect(synth.speak.mock.calls[1][0].text).toBe("Bé đọc tiếp.");
    fireEvent.click(screen.getByRole("button", { name: "Dừng đọc mẫu" }));
    expect(synth.cancel).toHaveBeenCalledTimes(2);
  });
  it("stops the current phrase for phonics and toggles a word hint without starting any audio", () => {
    const synth = install();
    samplePage();
    fireEvent.click(screen.getByRole("button", { name: "Nghe cả cụm" }));
    const book = screen.getByRole("button", { name: "sách." });
    fireEvent.click(book);
    expect(synth.cancel).toHaveBeenCalledOnce();
    expect(synth.speak).toHaveBeenCalledOnce();
    expect(book).toHaveAttribute("aria-current", "true");
    expect(screen.getByRole("button", { name: "Nghe cả cụm" })).toBeVisible();
    expect(book).toHaveAccessibleDescription("Xem cách đánh vần “sách.”");
    fireEvent.keyDown(book, { key: "Enter", repeat: true });
    expect(book).toHaveAttribute("aria-current", "true");
    trigger();
    expect(synth.speak).toHaveBeenCalledTimes(2);
    fireEvent.click(book);
    expect(synth.cancel).toHaveBeenCalledTimes(2);
    expect(screen.getByRole("button", { name: "Nghe cả cụm" })).toBeVisible();
    expect(book).not.toHaveAttribute("aria-current");
    expect(synth.speak).toHaveBeenCalledTimes(2);
  });
  it("switches directly between the word and the phrase, and restores focus on close", () => {
    const synth = install();
    samplePage();
    const book = screen.getByRole("button", { name: "sách." });
    fireEvent.click(book);
    trigger();
    const phrase = screen.getByRole("button", { name: "Nghe cả cụm" });
    fireEvent.click(phrase);
    expect(synth.cancel).toHaveBeenCalledOnce();
    expect(synth.speak.mock.calls[1][0].text).toBe("Mây mở sách.");
    expect(screen.getByRole("button", { name: "Nghe đánh vần" })).toBeVisible();
    trigger();
    expect(synth.cancel).toHaveBeenCalledTimes(2);
    expect(synth.speak).toHaveBeenCalledTimes(3);
    fireEvent.click(
      screen.getByRole("button", { name: "Đóng hướng dẫn đánh vần" }),
    );
    expect(synth.cancel).toHaveBeenCalledTimes(3);
    expect(book).toHaveFocus();
    expect(screen.queryByRole("list")).toBeNull();
  });
  it("keeps phrase playback available on a token without a phonics lesson", () => {
    const synth = install();
    samplePage("Bé có 123.");
    fireEvent.click(screen.getByRole("button", { name: "123." }));
    expect(screen.queryByRole("button", { name: "Nghe đánh vần" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Nghe cả cụm" }));
    expect(synth.speak.mock.calls[0][0].text).toBe("Bé có 123.");
    expect(screen.getByRole("button", { name: "Dừng đọc mẫu" })).toBeVisible();
  });
  it("recovers after a silent engine and ignores old boundaries while retrying", () => {
    vi.useFakeTimers();
    const synth = install();
    samplePage();
    const listen = () =>
      fireEvent.click(screen.getByRole("button", { name: "Nghe cả cụm" }));
    listen();
    const stale = synth.speak.mock.calls[0][0];
    const boundary = stale.onboundary!;
    act(() => {
      vi.advanceTimersByTime(15000);
    });
    expect(screen.getByText(/chưa phát được âm thanh/i)).toBeVisible();
    expect(synth.cancel).toHaveBeenCalledOnce();
    listen();
    act(() =>
      boundary.call(stale, {
        name: "word",
        charIndex: 4,
      } as SpeechSynthesisEvent),
    );
    expect(screen.getByRole("button", { name: "mở" })).not.toHaveAttribute(
      "aria-current",
    );
    expect(screen.queryByText(/chưa phát được âm thanh/i)).toBeNull();
    synth.getVoices.mockReturnValue([]);
    act(() => {
      synth.dispatchEvent(new Event("voiceschanged"));
    });
    expect(synth.cancel).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole("button", { name: "Dừng đọc mẫu" })).toBeNull();
  });
  it("never falls back to a network voice or advances when the speaker goes away", () => {
    const synth = install([{ lang: "vi-VN", localService: false }]);
    samplePage();
    expect(screen.queryByRole("button", { name: "Nghe cả cụm" })).toBeNull();
    expect(
      screen.getByText(/Máy này chưa có giọng đọc tiếng Việt/),
    ).toBeVisible();
    synth.getVoices.mockReturnValue([local]);
    act(() => {
      synth.dispatchEvent(new Event("voiceschanged"));
    });
    expect(
      screen.queryByText(/Máy này chưa có giọng đọc tiếng Việt/),
    ).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Nghe cả cụm" }));
    act(() => {
      document.dispatchEvent(new Event("viread:android-background"));
    });
    expect(synth.cancel).toHaveBeenCalledOnce();
    expect(screen.getByText("Cụm 1/2")).toBeVisible();
    expect(screen.getByRole("button", { name: "Nghe cả cụm" })).toBeVisible();
  });
});
