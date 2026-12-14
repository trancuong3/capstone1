"use client";

import {
  useCallback,
  useEffect,
  useEffectEvent,
  useRef,
  useState,
} from "react";
import type {
  CreateMagicWordQuestInput,
  MagicRhythmChantDTO,
  MagicWordQuestDTO,
} from "@/types/adaptive-learning";
import type { ChildProfileDTO } from "@/types/child";

type Activity = MagicWordQuestDTO | MagicRhythmChantDTO;
type Phase = "LOADING" | "PLAYING" | "FINALE" | "DISSOLVED" | "ERROR";

interface SessionOptions<T extends Activity> {
  child: ChildProfileDTO;
  gender: "female" | "male";
  focusWords: readonly string[];
  storageKey: string;
  schema: {
    safeParse(value: unknown): { success: true; data: T } | { success: false };
  };
  create: (
    id: string,
    input: CreateMagicWordQuestInput,
    signal: AbortSignal,
  ) => Promise<T>;
  onReset: () => void;
}

function expiresAt(activity: Activity) {
  return (
    ("quest_exp" in activity ? activity.quest_exp : activity.chant_exp) * 1000
  );
}

// A panel can unmount during client-side navigation while its tab stays open.
// Only retain a storage key and a deadline, never the exercise or React tree.
const expiryTimers = new Map<string, number>();

function scheduleStoredExpiry(key: string, deadline: number) {
  window.clearTimeout(expiryTimers.get(key));
  const timer = window.setTimeout(
    () => {
      expiryTimers.delete(key);
      try {
        const raw = window.sessionStorage.getItem(key);
        if (!raw) return;
        const expiry = expiresAt(JSON.parse(raw));
        if (Number.isSafeInteger(expiry) && expiry > Date.now()) {
          scheduleStoredExpiry(key, expiry);
          return;
        }
      } catch {
        // Malformed, inaccessible or expired storage can always be discarded.
      }
      removeStored(key);
    },
    Math.min(2_147_483_647, Math.max(0, deadline - Date.now())),
  );
  expiryTimers.set(key, timer);
}

function removeStored(key: string) {
  window.clearTimeout(expiryTimers.get(key));
  expiryTimers.delete(key);
  try {
    window.sessionStorage.removeItem(key);
  } catch {
    // Restricted WebViews can play entirely in memory.
  }
}

function readStored<T extends Activity>(
  options: SessionOptions<T>,
  focus: string,
) {
  const { storageKey, schema, child } = options;
  try {
    const raw = window.sessionStorage.getItem(storageKey);
    if (!raw) return {};
    const entry = JSON.parse(raw);
    const parsed = schema.safeParse(entry);
    // Chỉ khôi phục bài còn hạn của đúng bé, đúng lớp và đúng bộ từ. Khi dữ liệu không khớp, bỏ
    // bản tạm để tạo bài phù hợp.
    if (parsed.success && parsed.data.child_id === child.id) {
      const expired = expiresAt(parsed.data) <= Date.now();
      if (
        !expired &&
        parsed.data.child_grade === child.grade &&
        (entry.requestedFocus ?? "[]") === focus
      ) {
        scheduleStoredExpiry(storageKey, expiresAt(parsed.data));
        const replay = Number(entry.replayIndex);
        return {
          data: parsed.data,
          replay:
            Number.isInteger(replay) && replay > 0 && replay <= 60 ? replay : 0,
        };
      }
      removeStored(storageKey);
      return { expired };
    }
  } catch {
    // Ignore invalid sessions and load an exercise from the service.
  }
  removeStored(storageKey);
  return {};
}

/** One live exercise per child, grade, teacher and ordered vocabulary selection. */
export function useMagicActivitySession<T extends Activity>(
  options: SessionOptions<T>,
) {
  const { child, storageKey, focusWords } = options;
  const focus = JSON.stringify(
    Array.from(
      new Set(
        focusWords
          .map((word) => word.normalize("NFC").trim().replace(/\s+/gu, " "))
          .filter(Boolean),
      ),
    ).slice(0, 6),
  );
  const scope = JSON.stringify([storageKey, child.grade, focus]);
  const [state, setState] = useState<{
    scope: string;
    phase: Phase;
    activity: T | null;
    expired?: boolean;
    message?: string;
  }>({ scope, phase: "LOADING", activity: null });
  const [revision, setRevision] = useState(0);
  const replayIndex = useRef(0);
  const refreshRequested = useRef(false);
  const pending = useRef<AbortController | null>(null);
  const current = state.scope === scope;
  const activity = current ? state.activity : null;
  const expiry = activity ? expiresAt(activity) : null;

  const load = useEffectEvent(async (signal: AbortSignal) => {
    options.onReset();
    const cached = refreshRequested.current ? {} : readStored(options, focus);
    const refresh = refreshRequested.current || !!cached.expired;
    const replay = refreshRequested.current
      ? (replayIndex.current % 60) + 1
      : cached.expired
        ? 1
        : (cached.replay ?? 0);
    replayIndex.current = replay;
    refreshRequested.current = false;
    if (cached.data) {
      setState({ scope, phase: "PLAYING", activity: cached.data });
      return;
    }
    setState({ scope, phase: "LOADING", activity: null });
    try {
      const created = await options.create(
        child.id,
        {
          focus_words: JSON.parse(focus) as string[],
          teacher_gender: options.gender,
          refresh,
          ...(refresh ? { replay_index: replay } : {}),
        },
        signal,
      );
      if (signal.aborted) return;
      if (
        created.child_id !== child.id ||
        created.child_grade !== child.grade ||
        !Number.isSafeInteger(expiresAt(created)) ||
        expiresAt(created) <= Date.now()
      ) {
        setState({ scope, phase: "ERROR", activity: null });
        return;
      }
      try {
        window.sessionStorage.setItem(
          storageKey,
          JSON.stringify({
            ...created,
            requestedFocus: focus,
            replayIndex: replay,
          }),
        );
        scheduleStoredExpiry(storageKey, expiresAt(created));
      } catch {
        // Quota and private browsing do not prevent this round.
      }
      setState({
        scope,
        phase: "PLAYING",
        activity: created,
        expired: cached.expired,
      });
    } catch {
      if (!signal.aborted) setState({ scope, phase: "ERROR", activity: null });
    }
  });

  useEffect(() => {
    const controller = new AbortController();
    pending.current = controller;
    void load(controller.signal);
    return () => controller.abort();
  }, [scope, revision]);

  const showFinale = useCallback(() => {
    // Kết thúc thì xóa nội dung tạm của bài trong trình duyệt. Kết quả kỹ năng được ghi qua yêu
    // cầu hoàn thành riêng.
    removeStored(storageKey);
    setState((previous) =>
      previous.scope === scope && previous.phase === "PLAYING"
        ? { ...previous, phase: "FINALE" }
        : previous,
    );
  }, [scope, storageKey]);

  const discard = useCallback(() => {
    pending.current?.abort();
    removeStored(storageKey);
    setState((previous) => {
      if (previous.scope !== scope) return previous;
      const game = previous.phase === "FINALE" ? previous.activity : null;
      const message = game?.dissolve_message_template_vi
        .replace(/\{alias\}/gu, () => child.alias)
        .replace(/\{count\}/gu, String(game.target_words.length));
      return { scope, phase: "DISSOLVED", activity: null, message };
    });
  }, [scope, child.alias, storageKey]);

  const expire = useEffectEvent(() => {
    if (expiry === null || Date.now() < expiry) return;
    options.onReset();
    discard();
  });
  useEffect(() => {
    if (expiry === null) return;
    const check = () => expire();
    const timer = window.setTimeout(check, Math.max(0, expiry - Date.now()));
    window.addEventListener("pageshow", check);
    document.addEventListener("visibilitychange", check);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener("pageshow", check);
      document.removeEventListener("visibilitychange", check);
    };
  }, [expiry]);

  const refresh = useCallback(() => {
    discard();
    refreshRequested.current = true;
    setRevision((n) => n + 1);
  }, [discard]);

  return {
    activity,
    phase: current ? state.phase : "LOADING",
    expiredReloadBanner: current && !!state.expired,
    dissolvedText: current ? state.message : undefined,
    discard,
    showFinale,
    refresh,
  };
}
