import { useEffect, useState } from "react";

import { requestWordIllustration } from "@/lib/api/word-illustration-service";

// Short waits normally finish quickly. Keep the last checks for the slow
// vision review and private upload, without polling every five seconds.
const minimumDelays = [2, 5, 8, 12, 15, 18, 22, 26, 30, 35, 40, 48, 56];
const maxLookups = minimumDelays.length + 1;

// An illustration is an optional clue. Never cache family art in browser storage,
// preload an entire word list or hold up speech, answers and the next question.
export function useWordIllustration(
  childId: string,
  word: string,
  hasLocalArt: boolean,
) {
  const [picture, setPicture] = useState<{
    child: string;
    word: string;
    url: string;
  } | null>(null);
  useEffect(() => {
    if (hasLocalArt || !childId || !word) return;
    let controller: AbortController | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let attempts = 0;
    let visible = false;

    function stop() {
      visible = false;
      controller?.abort();
      clearTimeout(timer);
    }

    async function check() {
      if (!visible || attempts >= maxLookups) return;
      const request = new AbortController();
      controller = request;
      attempts++;
      try {
        const result = await requestWordIllustration(
          childId,
          word,
          request.signal,
        );
        if (request.signal.aborted || !visible) return;
        if (result.status === "ready") {
          attempts = 0;
          setPicture({ child: childId, word, url: result.image_data_url });
        } else if (result.status === "pending" && attempts < maxLookups) {
          const delay = Math.max(
            minimumDelays[attempts - 1],
            result.retry_after_seconds,
          );
          timer = setTimeout(check, delay * 1000);
        }
      } catch {
        // The text and optional read-aloud remain available offline or on a hold.
      }
    }
    function hide() {
      stop();
      setPicture(null);
    }
    function resume() {
      if (visible || document.visibilityState === "hidden") return;
      visible = true;
      void check();
    }
    function visibility() {
      if (document.visibilityState === "hidden") hide();
      else resume();
    }

    resume();
    document.addEventListener("visibilitychange", visibility);
    window.addEventListener("pagehide", hide);
    window.addEventListener("pageshow", resume);
    return () => {
      stop();
      document.removeEventListener("visibilitychange", visibility);
      window.removeEventListener("pagehide", hide);
      window.removeEventListener("pageshow", resume);
    };
  }, [childId, word, hasLocalArt]);

  return !hasLocalArt && picture?.child === childId && picture.word === word
    ? picture.url
    : null;
}
