"use client";

import {
  BookOpen,
  BookPlus,
  Pencil,
  RefreshCw,
  ShieldCheck,
  WandSparkles,
} from "lucide-react";
import { useContext, useEffect, useId, useMemo, useRef, useState } from "react";

import { ReadabilityBadge } from "@/components/books/readability-badge";
import { AiProgressBar } from "@/components/common/ai-progress-bar";
import { Button, ButtonLink } from "@/components/common/button";
import { Modal } from "@/components/common/modal";
import { StatusMessage } from "@/components/common/status-message";
import { AppStoreContext } from "@/components/providers/app-store-provider";
import { useAiProgress } from "@/hooks/use-ai-progress";
import { useAuthRuntime } from "@/hooks/use-auth-runtime";
import { useTranslations } from "@/hooks/use-i18n";
import { createChildService } from "@/lib/api/child-service";
import { emitStudioTasksChanged } from "@/lib/api/global-tasks-service";
import { createParentPrivateBookService } from "@/lib/api/parent-private-book-service";
import { isServiceError } from "@/lib/api/service-error";
import { hydrateTeacherVoiceFromChildProfile } from "@/lib/reading/session-voice-lock";
import {
  DEFAULT_USER_CACHE_TTL_MS,
  PERSISTENT_USER_CACHE_MAX_STALE_MS,
  readUserCacheWithStale,
} from "@/lib/cache/user-query-cache";
import type { ChildProfileDTO } from "@/types/child";
import type {
  ParentStoryweaverInput,
  ParentStoryweaverPreviewDTO,
  ParentStoryweaverResponseDTO,
  StoryweaverStyleMode,
} from "@/types/parent-private-book";

interface FamilyStoryweaverModalProps {
  readonly isOpen: boolean;
  readonly onClose: () => void;
  readonly onCreated?: (result: ParentStoryweaverResponseDTO) => void;
}

// Nhập thông tin câu chuyện mới và chuyển kết quả tạo thành một cuốn sách trong danh sách riêng.
export function FamilyStoryweaverModal({
  isOpen,
  onClose,
  onCreated,
}: FamilyStoryweaverModalProps) {
  const t = useTranslations("books");
  const tCommon = useTranslations("common");
  const authRuntime = useAuthRuntime();
  const appStore = useContext(AppStoreContext);
  const service = useMemo(() => createParentPrivateBookService(), []);

  const currentUserId =
    authRuntime.session?.user?.id ?? authRuntime.initialUserId ?? null;
  const validatedChild = appStore?.validatedSelectedChild ?? null;
  const [fetchedChildren, setFetchedChildren] = useState<{
    userId: string | null;
    items: readonly ChildProfileDTO[];
  } | null>(null);
  const childService = useMemo(() => createChildService(), []);

  const cachedChildren = useMemo(
    () =>
      readUserCacheWithStale<ChildProfileDTO[]>(
        currentUserId,
        "children",
        DEFAULT_USER_CACHE_TTL_MS,
        PERSISTENT_USER_CACHE_MAX_STALE_MS,
      ),
    [currentUserId],
  );

  useEffect(() => {
    if (!isOpen || (cachedChildren?.data.length && !cachedChildren.isStale))
      return;
    const controller = new AbortController();
    void childService
      .list(controller.signal)
      .then((items) => {
        if (!controller.signal.aborted) {
          setFetchedChildren({ userId: currentUserId, items });
        }
      })
      .catch(() => undefined);
    return () => controller.abort();
  }, [cachedChildren, childService, currentUserId, isOpen]);

  // The current reader can be shown immediately, but is not the whole family.
  const childrenProfiles =
    fetchedChildren?.userId === currentUserId
      ? fetchedChildren.items
      : cachedChildren?.data.length
        ? cachedChildren.data
        : validatedChild?.parent_id === currentUserId
          ? [validatedChild]
          : [];
  const [chosenChildId, setSelectedChildId] = useState<string | null>(null);
  const selectedChildId = chosenChildId ?? appStore?.selectedChildId;
  const [theme, setTheme] = useState("");
  const [title, setTitle] = useState("");
  const [styleMode, setStyleMode] = useState<StoryweaverStyleMode>("PROSE");
  const [pageCount, setPageCount] = useState<3 | 4>(3);
  const [targetGrade, setTargetGrade] = useState(1);
  const [customWordsRaw, setCustomWordsRaw] = useState("");
  const [pending, setPending] = useState<"write" | "save" | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [preview, setPreview] = useState<{
    input: ParentStoryweaverInput;
    result: ParentStoryweaverPreviewDTO;
  } | null>(null);
  const [createdResult, setCreatedResult] =
    useState<ParentStoryweaverResponseDTO | null>(null);
  const [resetEpoch, setResetEpoch] = useState(0);
  const formId = useId();
  const startRef = useRef<HTMLDivElement>(null);
  const isGenerating = pending !== null;

  const selectedChild =
    childrenProfiles.find((c) => c.id === selectedChildId) ??
    childrenProfiles[0] ??
    null;
  const effectiveGrade = selectedChild?.grade ?? targetGrade;
  const practiceWords = useMemo(() => {
    const words = new Map<string, string>();
    for (const part of customWordsRaw.normalize("NFC").split(/[,;，、،\n]+/)) {
      const word = part.trim().replace(/\s+/g, " ");
      const key = word.toLocaleLowerCase("vi");
      if (word && !words.has(key)) words.set(key, word);
    }
    return [...words.values()];
  }, [customWordsRaw]);

  useEffect(() => {
    if (isOpen && selectedChild) {
      hydrateTeacherVoiceFromChildProfile(selectedChild);
    }
  }, [isOpen, selectedChild]);

  useEffect(() => {
    if (isOpen && (isGenerating || preview || errorMessage || createdResult)) {
      startRef.current?.focus();
      startRef.current?.scrollIntoView?.({ block: "start" });
    }
  }, [isOpen, isGenerating, preview, errorMessage, createdResult]);

  const progress = useAiProgress({
    active: pending === "write",
    completed: Boolean(preview && !isGenerating && !errorMessage),
    failed: Boolean(errorMessage && !isGenerating),
    expectedDurationMs: 18_000,
    resetKey: resetEpoch,
    stages: [
      { atPct: 0, label: t("myBooks.storyweaver.stagePreparing") },
      { atPct: 25, label: t("myBooks.storyweaver.stageWeaving") },
      { atPct: 76, label: tCommon("aiProgress.safetyChecking") },
      { atPct: 91, label: tCommon("aiProgress.finalizing") },
    ],
  });

  async function writePreview() {
    if (isGenerating || !service.previewStoryweaverBook) return;
    const trimmedTheme = theme.trim().normalize("NFC");
    if (trimmedTheme.length < 2 || !/\p{L}/u.test(trimmedTheme)) {
      setErrorMessage(t("myBooks.storyweaver.themeRequiredError"));
      return;
    }
    if (
      practiceWords.length > 6 ||
      practiceWords.some(
        (word) =>
          word.length > 40 || !/^\p{L}+(?:[ -]\p{L}+){0,4}$/u.test(word),
      )
    ) {
      setErrorMessage(t("myBooks.storyweaver.wordsError"));
      return;
    }
    // Snapshot the exact instructions that produced this version. A late
    // child-profile refresh must never silently change the selected reader.
    const input: ParentStoryweaverInput = preview?.input ?? {
      child_id: selectedChild?.id ?? null,
      title: title.trim() || null,
      theme: trimmedTheme,
      page_count: pageCount,
      target_grade: effectiveGrade,
      style_mode: styleMode,
      custom_words: practiceWords,
    };
    setErrorMessage(null);
    setResetEpoch((n) => n + 1);
    setPending("write");
    try {
      const result = await service.previewStoryweaverBook({
        ...input,
        ...(preview ? { draft: preview.result.draft } : {}),
      });
      setPreview({ input, result });
    } catch (error: unknown) {
      setErrorMessage(
        isServiceError(error)
          ? error.message
          : t("myBooks.storyweaver.genericError"),
      );
    } finally {
      setPending(null);
    }
  }

  async function savePreview() {
    if (isGenerating || !preview || !service.createStoryweaverBook) return;
    setPending("save");
    setErrorMessage(null);
    try {
      const response = await service.createStoryweaverBook({
        ...preview.input,
        draft: preview.result.draft,
      });
      setCreatedResult(response);
      onCreated?.(response);
      if (currentUserId) {
        emitStudioTasksChanged({
          portal: "parent",
          actorId: currentUserId,
          source: "family-storyweaver",
        });
      }
    } catch (error: unknown) {
      setErrorMessage(
        isServiceError(error)
          ? error.message
          : t("myBooks.storyweaver.genericError"),
      );
    } finally {
      setPending(null);
    }
  }

  const createdBook = createdResult?.book_detail.book ?? null;
  const firstPage = createdResult?.book_detail.pages[0] ?? null;
  const lastPage =
    createdResult?.book_detail.pages[
      createdResult.book_detail.pages.length - 1
    ] ?? null;
  const readNowHref =
    createdBook && firstPage && lastPage
      ? `/reading-preparation?${new URLSearchParams({
          bookId: createdBook.id,
          pageId: firstPage.page_id,
          endPageId: lastPage.page_id,
          ...(preview?.input.child_id
            ? { childId: preview.input.child_id }
            : {}),
        }).toString()}`
      : createdBook
        ? `/my-books/${encodeURIComponent(createdBook.id)}`
        : "/my-books";

  return (
    <Modal
      closeOnEscape={!isGenerating}
      isOpen={isOpen}
      onClose={() => {
        if (!isGenerating) onClose();
      }}
      showCloseButton={!isGenerating}
      footer={
        createdResult ? undefined : preview ? (
          <div className="grid grid-cols-2 gap-2 sm:flex sm:flex-wrap sm:justify-end">
            <Button
              disabled={isGenerating}
              onClick={() => {
                setErrorMessage(null);
                setPreview(null);
              }}
              size="touch"
              variant="outline"
              className="sm:w-auto"
            >
              <Pencil aria-hidden="true" className="size-4 shrink-0" />
              {t("myBooks.storyweaver.editIdea")}
            </Button>
            <Button
              disabled={isGenerating}
              isLoading={pending === "write"}
              onClick={() => void writePreview()}
              size="touch"
              variant="secondary"
              className="sm:w-auto"
            >
              {pending !== "write" ? (
                <RefreshCw aria-hidden="true" className="size-4 shrink-0" />
              ) : null}
              {t("myBooks.storyweaver.rewrite")}
            </Button>
            <Button
              className="col-span-2 sm:w-auto"
              disabled={isGenerating}
              isLoading={pending === "save"}
              onClick={() => void savePreview()}
              size="touch"
            >
              {pending !== "save" ? (
                <BookPlus aria-hidden="true" className="size-4 shrink-0" />
              ) : null}
              {t("myBooks.storyweaver.saveBook")}
            </Button>
          </div>
        ) : (
          <div className="flex items-center justify-end gap-2">
            <Button
              disabled={isGenerating}
              fullWidth={false}
              onClick={onClose}
              size="touch"
              variant="secondary"
            >
              {tCommon("actions.cancel")}
            </Button>
            <Button
              disabled={isGenerating}
              form={formId}
              fullWidth={false}
              isLoading={isGenerating}
              size="touch"
              type="submit"
            >
              {!isGenerating ? (
                <WandSparkles aria-hidden="true" className="size-4 shrink-0" />
              ) : null}
              {t("myBooks.storyweaver.submitAction")}
            </Button>
          </div>
        )
      }
      title={t(
        preview && !createdResult
          ? "myBooks.storyweaver.previewTitle"
          : "myBooks.storyweaver.modalTitle",
      )}
    >
      <div className="space-y-4" data-testid="family-storyweaver-modal">
        <div
          ref={startRef}
          tabIndex={-1}
          className="scroll-mt-5 text-sm text-muted outline-none"
        >
          {t(
            createdResult
              ? "myBooks.storyweaver.createdNotice"
              : preview
                ? "myBooks.storyweaver.previewHint"
                : "myBooks.storyweaver.modalDescription",
          )}
        </div>

        {errorMessage ? (
          <StatusMessage tone="error">{errorMessage}</StatusMessage>
        ) : null}

        {pending === "write" ? (
          <div className="rounded-card border border-primary/30 bg-sky/40 p-4">
            <AiProgressBar
              active
              elapsedSeconds={progress.elapsedSeconds}
              label={
                progress.stageLabel ?? t("myBooks.storyweaver.stageWeaving")
              }
              percent={progress.percent}
              size="md"
              testId="storyweaver-ai-progress"
            />
          </div>
        ) : null}

        {createdResult && createdBook ? (
          <div
            className="space-y-3 rounded-card border border-emerald-300 bg-emerald-50/70 p-4"
            data-testid="storyweaver-created-card"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p className="text-base font-extrabold text-emerald-950">
                {createdBook.title}
              </p>
              <ReadabilityBadge readability={createdResult.readability} />
            </div>
            {createdResult.target_words_used.length > 0 ? (
              <p className="text-xs font-semibold text-emerald-900">
                {t("myBooks.storyweaver.wordsUsedLabel", {
                  words: createdResult.target_words_used.join(", "),
                })}
              </p>
            ) : null}
            <div className="flex flex-wrap items-center gap-2 pt-1">
              <ButtonLink className="sm:w-auto" href={readNowHref}>
                <BookOpen aria-hidden="true" className="size-4" />
                {t("myBooks.storyweaver.readTogetherNow")}
              </ButtonLink>
              <ButtonLink
                className="sm:w-auto"
                href={`/my-books/${encodeURIComponent(createdBook.id)}`}
                variant="secondary"
              >
                {t("myBooks.storyweaver.openBookDetail")}
              </ButtonLink>
            </div>
          </div>
        ) : preview ? (
          <section className="space-y-4" data-testid="storyweaver-preview">
            <div className="space-y-2">
              <h3
                className="text-xl leading-snug font-extrabold text-ink [overflow-wrap:anywhere]"
                lang="vi"
              >
                {preview.result.draft.title}
              </h3>
              <ReadabilityBadge readability={preview.result.readability} />
              {preview.result.draft.target_words_used.length > 0 ? (
                <p className="text-sm font-semibold text-primary-hover">
                  {t("myBooks.storyweaver.wordsUsedLabel", {
                    words: preview.result.draft.target_words_used.join(", "),
                  })}
                </p>
              ) : null}
            </div>
            <ol className="space-y-3" data-testid="storyweaver-pages">
              {preview.result.draft.pages.map((page, index) => (
                <li
                  className="rounded-card border border-border bg-white px-4 py-3"
                  key={index}
                >
                  <span className="text-xs font-extrabold text-primary">
                    {t("detail.pageNumberOption", { page: index + 1 })}
                  </span>
                  <p
                    className="mt-1 text-base leading-relaxed font-medium whitespace-pre-line text-ink [overflow-wrap:anywhere]"
                    dir="ltr"
                    lang="vi"
                  >
                    {page}
                  </p>
                </li>
              ))}
            </ol>
          </section>
        ) : (
          <form
            className="space-y-4"
            id={formId}
            onSubmit={(event) => {
              event.preventDefault();
              void writePreview();
            }}
          >
            {childrenProfiles.length > 0 ? (
              <label className="block space-y-1.5 text-sm font-bold text-ink">
                <span>{t("myBooks.storyweaver.childLabel")}</span>
                <select
                  className="min-h-11 w-full rounded-control border border-border bg-white px-3 text-sm font-semibold text-ink"
                  disabled={isGenerating}
                  onChange={(e) => setSelectedChildId(e.target.value)}
                  value={selectedChild?.id ?? ""}
                >
                  {childrenProfiles.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.alias} ({t("catalog.gradeOption", { grade: c.grade })})
                    </option>
                  ))}
                </select>
              </label>
            ) : (
              <label className="block space-y-1.5 text-sm font-bold text-ink">
                <span>{t("myBooks.storyweaver.gradeLabel")}</span>
                <select
                  className="min-h-11 w-full rounded-control border border-border bg-white px-3 text-sm font-semibold text-ink"
                  disabled={isGenerating}
                  onChange={(e) => setTargetGrade(Number(e.target.value) || 1)}
                  value={targetGrade}
                >
                  {[1, 2, 3, 4, 5].map((g) => (
                    <option key={g} value={g}>
                      {t("catalog.gradeOption", { grade: g })}
                    </option>
                  ))}
                </select>
              </label>
            )}

            <label className="block space-y-1.5 text-sm font-bold text-ink">
              <span>{t("myBooks.storyweaver.themeLabel")}</span>
              <textarea
                className="block min-h-24 w-full resize-y rounded-control border border-border bg-white px-3 py-2.5 text-base leading-relaxed font-medium text-ink sm:text-sm"
                disabled={isGenerating}
                maxLength={360}
                rows={3}
                onChange={(e) => setTheme(e.target.value)}
                placeholder={t("myBooks.storyweaver.themePlaceholder")}
                required
                value={theme}
              />
              <span
                aria-hidden="true"
                className="block text-end text-xs font-medium tabular-nums text-muted"
              >
                {theme.length}/360
              </span>
            </label>

            <label className="block space-y-1.5 text-sm font-bold text-ink">
              <span>{t("myBooks.storyweaver.titleOptionalLabel")}</span>
              <input
                className="min-h-11 w-full rounded-control border border-border bg-white px-3 text-sm text-ink"
                disabled={isGenerating}
                maxLength={180}
                onChange={(e) => setTitle(e.target.value)}
                placeholder={t("myBooks.storyweaver.titleOptionalPlaceholder")}
                type="text"
                value={title}
              />
            </label>

            <div className="grid gap-3 sm:grid-cols-2">
              <label className="block space-y-1.5 text-sm font-bold text-ink">
                <span>{t("myBooks.storyweaver.styleModeLabel")}</span>
                <select
                  className="min-h-11 w-full rounded-control border border-border bg-white px-3 text-sm font-semibold text-ink"
                  disabled={isGenerating}
                  onChange={(e) =>
                    setStyleMode(e.target.value as StoryweaverStyleMode)
                  }
                  value={styleMode}
                >
                  <option value="DUET_DIALOGUE">
                    {t("myBooks.storyweaver.styleDuet")}
                  </option>
                  <option value="POEM">
                    {t("myBooks.storyweaver.stylePoem")}
                  </option>
                  <option value="PROSE">
                    {t("myBooks.storyweaver.styleProse")}
                  </option>
                </select>
              </label>

              <label className="block space-y-1.5 text-sm font-bold text-ink">
                <span>{t("myBooks.storyweaver.pageCountLabel")}</span>
                <select
                  className="min-h-11 w-full rounded-control border border-border bg-white px-3 text-sm font-semibold text-ink"
                  disabled={isGenerating}
                  onChange={(e) =>
                    setPageCount(Number(e.target.value) === 4 ? 4 : 3)
                  }
                  value={pageCount}
                >
                  <option value={3}>
                    {t("myBooks.storyweaver.threePages")}
                  </option>
                  <option value={4}>
                    {t("myBooks.storyweaver.fourPages")}
                  </option>
                </select>
              </label>
            </div>

            <label className="block space-y-1.5 text-sm font-bold text-ink">
              <span>{t("myBooks.storyweaver.customWordsLabel")}</span>
              <input
                className="min-h-11 w-full rounded-control border border-border bg-white px-3 text-sm text-ink"
                disabled={isGenerating}
                maxLength={300}
                onChange={(e) => setCustomWordsRaw(e.target.value)}
                placeholder={t("myBooks.storyweaver.customWordsPlaceholder")}
                type="text"
                value={customWordsRaw}
              />
            </label>

            <p className="flex items-start gap-2 rounded-control bg-emerald-50 px-3 py-2.5 text-xs leading-relaxed text-emerald-950">
              <ShieldCheck
                aria-hidden="true"
                className="mt-0.5 size-4 shrink-0 text-primary"
              />
              {t("myBooks.storyweaver.safetyFootnote")}
            </p>
          </form>
        )}
      </div>
    </Modal>
  );
}
