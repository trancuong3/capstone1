"use client";

import {
  BookHeart,
  Lock,
  Sparkles,
  Square,
  Trash2,
  Volume2,
  X,
} from "lucide-react";
import {
  useCallback,
  useEffect,
  useEffectEvent,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";

import { Button, ButtonLink } from "@/components/common/button";
import type { SpeechPlayer } from "@/hooks/use-speech-player";
import { useTeacherPersona } from "@/hooks/use-teacher-persona";
import { createSpeechService } from "@/lib/api/speech-service";
import {
  createVocabularyNotebookService,
  type FavoriteWordDTO,
  type VocabularyNotebookListDTO,
  type VocabularyNotebookService,
} from "@/lib/api/vocabulary-notebook-service";
import { createVoiceStudioService } from "@/lib/api/voice-studio-service";
import { TtsPlayback } from "@/lib/reading/tts-playback";
import { requiresDeviceTeacherVoice } from "@/lib/reading/device-teacher-voice";
import { adaptTextToTeacherPersona } from "@/lib/reading/voice-persona";
import { useWordGlossaryTranslations } from "@/messages/features/word_glossary";

export interface VocabularyNotebookDrawerProps {
  readonly open: boolean;
  readonly onClose: () => void;
  readonly childId: string | null;
  readonly childAlias?: string | null;
  readonly service?: VocabularyNotebookService;
  readonly speechPlayer?: Pick<SpeechPlayer, "play" | "stop" | "isPlaying">;
  readonly initialNotebook?: VocabularyNotebookListDTO | null;
  readonly onNotebookChange?: (notebook: VocabularyNotebookListDTO) => void;
  readonly showGameLinks?: boolean;
}

export function VocabularyNotebookDrawer(props: VocabularyNotebookDrawerProps) {
  if (!props.open) return null;
  // A new opening or child selection must not inherit a previous list result.
  return (
    <OpenVocabularyNotebookDrawer key={props.childId ?? "none"} {...props} />
  );
}

function OpenVocabularyNotebookDrawer({
  open,
  onClose,
  childId,
  childAlias = null,
  service,
  speechPlayer,
  initialNotebook = null,
  onNotebookChange,
  showGameLinks = true,
}: VocabularyNotebookDrawerProps) {
  const tGlossary = useWordGlossaryTranslations();
  const teacherPersona = useTeacherPersona();
  const headingId = useId();
  const resolvedService = useMemo(
    () => service ?? createVocabularyNotebookService(),
    [service],
  );
  const lazyPlayerRef = useRef<TtsPlayback | null>(null);

  const [fetchedState, setFetchedState] = useState<{
    readonly childId: string;
    readonly data: VocabularyNotebookListDTO;
  } | null>(null);
  const [fetchStatus, setFetchStatus] = useState<
    "loading" | "success" | "error"
  >("loading");
  const [fetchAttempt, setFetchAttempt] = useState(0);
  const notifyNotebookLoaded = useEffectEvent(
    (data: VocabularyNotebookListDTO) => {
      onNotebookChange?.(data);
    },
  );
  const [playingItemId, setPlayingItemId] = useState<string | null>(null);
  const playbackId = useRef(0);
  const [removingItemId, setRemovingItemId] = useState<string | null>(null);

  const stopExternalAudio = useCallback(() => {
    playbackId.current += 1;
    if (speechPlayer) {
      speechPlayer.stop();
    } else {
      lazyPlayerRef.current?.stop();
    }
    if (typeof window !== "undefined" && "speechSynthesis" in window) {
      try {
        window.speechSynthesis.cancel();
      } catch {
        // Ignore synthesis cancel errors.
      }
    }
  }, [speechPlayer]);

  const stopAudio = useCallback(() => {
    setPlayingItemId(null);
    stopExternalAudio();
  }, [stopExternalAudio]);

  useEffect(() => {
    return () => {
      lazyPlayerRef.current?.dispose();
      lazyPlayerRef.current = null;
    };
  }, []);

  // The player publishes a new snapshot when speech starts. Only closing the
  // drawer or changing profiles should tear down the current playback.
  const closeOnEscape = useEffectEvent(() => {
    stopAudio();
    onClose();
  });
  const stopOnExit = useEffectEvent(() => stopExternalAudio());
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") closeOnEscape();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      stopOnExit();
    };
  }, [open]);

  // Chỉ tải sổ khi ngăn xem đang mở và đã biết hồ sơ bé.
  // Khi đóng, đổi bé hoặc thử lại, hủy yêu cầu cũ.
  useEffect(() => {
    if (!open || !childId) return;
    const controller = new AbortController();
    void resolvedService
      .listNotebook(childId, 50, controller.signal)
      .then((data) => {
        if (controller.signal.aborted) return;
        if (data.child_id !== childId) {
          setFetchStatus("error");
          return;
        }
        setFetchedState({ childId, data });
        setFetchStatus("success");
        notifyNotebookLoaded(data);
      })
      .catch(() => {
        if (!controller.signal.aborted) {
          setFetchStatus("error");
        }
      });
    return () => controller.abort();
  }, [childId, fetchAttempt, open, resolvedService]);

  const notebook =
    fetchedState && fetchedState.childId === childId
      ? fetchedState.data
      : initialNotebook && initialNotebook.child_id === childId
        ? initialNotebook
        : null;
  const loading = Boolean(childId && fetchStatus === "loading");
  const confirmedTotal =
    fetchStatus === "success" && notebook ? notebook.total : null;

  const handlePlayItem = async (item: FavoriteWordDTO) => {
    if (playingItemId === item.id) {
      stopAudio();
      return;
    }
    stopAudio();
    const playback = playbackId.current;
    setPlayingItemId(item.id);
    const spokenText = adaptTextToTeacherPersona(
      item.spoken_tts_text,
      teacherPersona.gender,
    );
    try {
      if (speechPlayer) {
        await speechPlayer.play(spokenText, {
          coaching: true,
          bypassSessionLock: true,
          isPrivateBook: true,
          cacheScope: "PRIVATE",
        });
      } else {
        if (!lazyPlayerRef.current) {
          lazyPlayerRef.current = new TtsPlayback(
            createSpeechService(),
            createVoiceStudioService(),
            requiresDeviceTeacherVoice,
          );
        }
        await lazyPlayerRef.current.play(spokenText, {
          coaching: true,
          bypassSessionLock: true,
          isPrivateBook: true,
          cacheScope: "PRIVATE",
        });
      }
    } catch {
      // Calm silent recovery if audio device is unavailable.
    } finally {
      // A stopped play can finish after the same entry has restarted.
      if (playback === playbackId.current) setPlayingItemId(null);
    }
  };

  const handleDeleteItem = async (item: FavoriteWordDTO) => {
    if (!childId || removingItemId) return;
    if (playingItemId === item.id) {
      stopAudio();
    }
    setRemovingItemId(item.id);
    try {
      // Chờ máy chủ xác nhận xóa đúng mục trong sổ của
      // bé rồi mới cập nhật danh sách đang hiển thị.
      await resolvedService.deleteWord(childId, item.id);
      if (notebook) {
        const remaining = notebook.items.filter(
          (entry) => entry.id !== item.id,
        );
        const nextStoryWords = remaining.slice(0, 3).map((entry) => entry.word);
        const updated: VocabularyNotebookListDTO = {
          child_id: notebook.child_id,
          total: Math.max(0, notebook.total - 1),
          storytelling_words: nextStoryWords,
          items: remaining,
        };
        setFetchedState({ childId, data: updated });
        onNotebookChange?.(updated);
      }
    } catch {
      // Keep item in list if transient network delete failed.
    } finally {
      setRemovingItemId((prev) => (prev === item.id ? null : prev));
    }
  };

  if (!open) return null;

  const items = notebook?.items ?? [];
  const storyWords = (
    notebook?.storytelling_words?.length
      ? notebook.storytelling_words
      : items.slice(0, 3).map((it) => it.word)
  ).slice(0, 3);
  const focusQuery = storyWords.length
    ? `?focus=${encodeURIComponent(storyWords.join(","))}`
    : "";

  return (
    <div
      className="fixed inset-0 z-50 flex items-end justify-center bg-ink/45 p-2 sm:items-center sm:p-4"
      data-testid="vocabulary-notebook-backdrop"
      onClick={(event) => {
        if (event.target === event.currentTarget) {
          stopAudio();
          onClose();
        }
      }}
    >
      <section
        aria-busy={loading}
        aria-labelledby={headingId}
        aria-modal="true"
        className="flex max-h-[88vh] w-full max-w-2xl flex-col overflow-hidden rounded-3xl border-2 border-amber-200 bg-cream shadow-xl"
        data-testid="vocabulary-notebook-drawer"
        role="dialog"
      >
        <header className="flex items-start justify-between gap-3 border-b border-amber-200/80 bg-gradient-to-r from-amber-50 via-white to-sky/40 px-5 py-4">
          <div className="space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <span className="inline-flex items-center gap-1.5 rounded-full bg-amber-100 px-3 py-1 text-xs font-extrabold text-amber-950">
                <BookHeart aria-hidden="true" className="size-3.5" />
                {childAlias
                  ? `${tGlossary("drawerTitle")} • ${childAlias}`
                  : tGlossary("drawerTitle")}
              </span>
              <span className="inline-flex items-center gap-1 rounded-full border border-emerald-300 bg-emerald-50 px-2.5 py-0.5 text-xs font-bold text-emerald-900">
                <Lock aria-hidden="true" className="size-3" />
                {tGlossary("privateBadge")}
              </span>
              <span
                className="rounded-full bg-white px-2.5 py-0.5 text-xs font-bold text-muted"
                data-testid="notebook-total-badge"
              >
                {confirmedTotal === null
                  ? "—"
                  : tGlossary("wordCountBadge", { count: confirmedTotal })}
              </span>
            </div>
            <h2 className="text-xl font-extrabold text-ink" id={headingId}>
              {tGlossary("drawerTitle")}
            </h2>
            <p className="text-xs font-semibold text-muted">
              {tGlossary("drawerSubtitle")}
            </p>
          </div>

          <button
            aria-label={tGlossary("closeDrawer")}
            className="inline-flex min-h-11 min-w-11 shrink-0 items-center justify-center rounded-control border border-border bg-white text-ink hover:bg-canvas focus-visible:outline-3 focus-visible:outline-offset-2 focus-visible:outline-primary"
            data-testid="close-vocabulary-notebook-btn"
            onClick={() => {
              stopAudio();
              onClose();
            }}
            type="button"
          >
            <X aria-hidden="true" className="size-4" />
          </button>
        </header>

        <div className="flex-1 space-y-3 overflow-y-auto p-5">
          {showGameLinks && fetchStatus !== "error" && storyWords.length > 0 ? (
            <div
              className="rounded-2xl border border-amber-300/80 bg-amber-50/90 p-3.5"
              data-testid="notebook-storytelling-bridge"
            >
              <p className="flex items-center gap-1.5 text-xs font-extrabold text-amber-950">
                <Sparkles
                  aria-hidden="true"
                  className="size-4 text-amber-600"
                />
                {tGlossary("storyPromptBanner")}{" "}
                <span className="viread-learning-content" dir="ltr" lang="vi">
                  {storyWords.join(", ")}
                </span>
              </p>
              <div className="mt-2.5 flex flex-wrap gap-2">
                <ButtonLink
                  className="min-h-10 w-auto!"
                  data-testid="notebook-launch-picture-game"
                  href={`/entertainment/picture-description${focusQuery}`}
                  onClick={() => stopAudio()}
                  size="compact"
                >
                  {tGlossary("playPictureStoryCta")}
                </ButtonLink>
                <ButtonLink
                  className="min-h-10 w-auto!"
                  data-testid="notebook-launch-memory-game"
                  href={`/entertainment/memory-game${focusQuery}`}
                  onClick={() => stopAudio()}
                  size="compact"
                  variant="secondary"
                >
                  {tGlossary("playMemoryStoryCta")}
                </ButtonLink>
              </div>
            </div>
          ) : null}

          {!childId ? (
            <p className="py-8 text-center text-sm font-semibold text-muted">
              {tGlossary("selectChildHint")}
            </p>
          ) : fetchStatus === "error" ? (
            <div className="rounded-2xl border border-amber-200 bg-amber-50 p-4 text-center">
              <p className="text-sm font-semibold text-amber-950" role="alert">
                {tGlossary("notebookLoadError")}
              </p>
              <Button
                className="mt-3"
                onClick={() => {
                  setFetchStatus("loading");
                  setFetchAttempt((attempt) => attempt + 1);
                }}
                type="button"
                variant="secondary"
              >
                {tGlossary("retryExplain")}
              </Button>
            </div>
          ) : loading && items.length === 0 ? (
            <p
              className="py-8 text-center text-sm font-semibold text-muted"
              role="status"
            >
              {tGlossary("loadingNotebook")}
            </p>
          ) : items.length === 0 ? (
            <div
              className="rounded-2xl border border-dashed border-border bg-white p-6 text-center"
              data-testid="notebook-empty-state"
            >
              <p className="text-base font-extrabold text-ink">
                {tGlossary("emptyTitle")}
              </p>
              <p className="mt-1 text-sm text-muted">
                {tGlossary("emptyDescription")}
              </p>
            </div>
          ) : (
            <ul className="space-y-3" data-testid="notebook-word-list">
              {items.map((item) => {
                const isPlaying = playingItemId === item.id;
                const isRemoving = removingItemId === item.id;
                return (
                  <li
                    className="rounded-2xl border border-border bg-white p-4 shadow-2xs"
                    data-testid="notebook-word-item"
                    key={item.id}
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex flex-wrap items-center gap-2">
                        <span
                          className="viread-learning-content text-lg font-extrabold text-ink"
                          dir="ltr"
                          lang="vi"
                        >
                          {item.word}
                        </span>
                        <span className="rounded-full bg-sky px-2.5 py-0.5 text-xs font-bold text-primary">
                          {item.grade_band === "GRADE_3_5"
                            ? tGlossary("grade35Badge")
                            : tGlossary("grade12Badge")}
                        </span>
                      </div>

                      <div className="flex flex-wrap items-center gap-2">
                        <Button
                          className="min-h-10 w-auto!"
                          data-testid={`notebook-listen-${item.normalized_word}`}
                          disabled={isRemoving}
                          onClick={() => void handlePlayItem(item)}
                          size="compact"
                          type="button"
                          variant="secondary"
                        >
                          {isPlaying ? (
                            <>
                              <Square aria-hidden="true" className="size-3.5" />
                              {tGlossary("stopListeningExplanation")}
                            </>
                          ) : (
                            <>
                              <Volume2
                                aria-hidden="true"
                                className="size-3.5"
                              />
                              {tGlossary("listenItem")}
                            </>
                          )}
                        </Button>
                        <Button
                          className="min-h-10 w-auto!"
                          data-testid={`notebook-delete-${item.normalized_word}`}
                          disabled={isRemoving}
                          onClick={() => void handleDeleteItem(item)}
                          size="compact"
                          type="button"
                          variant="quiet"
                        >
                          <Trash2 aria-hidden="true" className="size-3.5" />
                          {isRemoving
                            ? tGlossary("removingItem")
                            : tGlossary("removeItem")}
                        </Button>
                      </div>
                    </div>

                    <p
                      className="viread-learning-content mt-2 text-sm font-semibold text-ink"
                      dir="ltr"
                      lang="vi"
                    >
                      {adaptTextToTeacherPersona(
                        item.definition_vi,
                        teacherPersona.gender,
                      )}
                    </p>
                    {item.nuance_note_vi ? (
                      <p
                        className="viread-learning-content mt-1 text-xs font-semibold text-primary"
                        dir="ltr"
                        lang="vi"
                      >
                        💡{" "}
                        {adaptTextToTeacherPersona(
                          item.nuance_note_vi,
                          teacherPersona.gender,
                        )}
                      </p>
                    ) : null}
                    <p
                      className="viread-learning-content mt-1.5 rounded-xl bg-amber-50/70 px-3 py-2 text-xs font-semibold text-amber-950"
                      dir="ltr"
                      lang="vi"
                    >
                      “
                      {adaptTextToTeacherPersona(
                        item.example_sentence_vi,
                        teacherPersona.gender,
                      )}
                      ”
                    </p>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      </section>
    </div>
  );
}
