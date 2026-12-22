"use client";

import { ArrowDown } from "lucide-react";
import {
  Fragment,
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from "react";
import { useTranslations } from "@/hooks/use-i18n";
import type { TranslateFn } from "@/lib/i18n/types";
import { useTeacherPersona } from "@/hooks/use-teacher-persona";
import {
  FOCUS_SIZES,
  ReadingFocusTools,
  type QuietPageNavigation,
} from "@/components/reading/reading-focus-tools";
import {
  groupReadingFocus,
  type ReadingFocus,
} from "@/lib/reading/reading-focus";
import {
  computeUniversalPageWordLayout,
  type PageReflowResult,
} from "@/lib/reading/ocr-text-reflow";
import { useReadingAutoScroll } from "@/lib/reading/use-reading-auto-scroll";
import {
  getWordHighlightTier,
  reportFluencyClasses,
  reportWordFluencyForPage,
  wordPresentationClasses,
  type PageWordEvidence,
  type WordPresentationState,
  type WordFluency,
  wordStateForPage,
} from "@/lib/reading/word-presentation";
import type {
  LucBatWordAnnotation,
  LucBatWordRole,
} from "@/lib/reading/luc-bat-cadence";

import { cn } from "@/lib/utils/cn";
import type { ReadingPageWordDTO } from "@/types/reading";

interface BookPageContentProps extends PageWordEvidence {
  focusMode?: boolean;
  focusFollowing?: boolean;
  focusSize?: number;
  onFocusSize?: (size: number) => void;
  focusSettings?: ReactNode;
  quietNavigation?: QuietPageNavigation;
  quietLayout?: {
    reflow: PageReflowResult;
    focus: ReadingFocus;
    group: number;
    onBrowse: (index: number) => void;
  };
  quietGuideWordId?: string | null;
  onFocusGroupChange?: (group: number) => void;
  wordActionLabel?: (text: string) => string;
  spokenWords?: Set<string>;
  onWordClick?: (word: ReadingPageWordDTO) => void;
  /** Optional instrumentation hook for render-count benchmarks. */
  onWordTokenRender?: (wordId: string) => void;
  /** Optional parent scroll container ref when hosted inside BookPageViewer. */
  scrollContainerRef?: RefObject<HTMLElement | null>;
  /** Optional word node registrar when parent manages container auto-scroll. */
  registerWordNode?: (wordId: string, node: HTMLElement | null) => void;
  /** Optional Lục Bát 6-8 cadence & 6th-syllable rhyme annotations (zero extra DOM nodes). */
  lucBatAnnotations?: ReadonlyMap<string, LucBatWordAnnotation> | null;
}

interface WordTokenProps {
  readonly word: ReadingPageWordDTO;
  readonly pageRevisionId: string;
  readonly lineIndex: number;
  readonly breakCount: number;
  readonly isIndented: boolean;
  readonly presentationState: WordPresentationState;
  readonly t: TranslateFn;
  readonly isMalePersona: boolean;
  readonly quiet: boolean;
  readonly wordActionLabel?: (text: string) => string;
  readonly isCurrent: boolean;
  readonly readOnly: boolean;
  readonly reportFluency?: WordFluency;
  readonly lucBatRole?: LucBatWordRole;
  readonly lucBatCaesura?: boolean;
  readonly onSelectWord: (word: ReadingPageWordDTO) => void;
  readonly registerNode: (wordId: string, node: HTMLSpanElement | null) => void;
  readonly onRender?: (wordId: string) => void;
}

const MemoWordToken = memo(function WordToken({
  word,
  pageRevisionId,
  lineIndex,
  breakCount,
  isIndented,
  presentationState,
  t,
  isMalePersona,
  quiet,
  wordActionLabel,
  isCurrent,
  readOnly,
  reportFluency,
  lucBatRole,
  lucBatCaesura,
  onSelectWord,
  registerNode,
  onRender,
}: WordTokenProps) {
  onRender?.(word.word_id);
  // The recognition cursor usually changes two tokens. Format their labels
  // here so a provisional update does not retranslate the entire page.
  const stateLabel =
    presentationState === "assisted" && isMalePersona
      ? t("wordStates.assistedMale")
      : t(`wordStates.${presentationState}`);
  const titleText = readOnly
    ? [
        stateLabel,
        reportFluency?.includes("repeated") && t("wordStates.repeated"),
        reportFluency?.includes("hesitation") && t("wordStates.hesitation"),
      ]
        .filter(Boolean)
        .join(" · ")
    : isCurrent && presentationState === "incorrect"
      ? t("pageContent.incorrectWordAria", { word: word.text })
      : (wordActionLabel?.(word.text) ??
        t("pageContent.tapToListenAria", { word: word.text }));
  const handleRef = useCallback(
    (node: HTMLSpanElement | null) => registerNode(word.word_id, node),
    [registerNode, word.word_id],
  );
  const handleClick = useCallback(() => {
    if (!readOnly) onSelectWord(word);
  }, [onSelectWord, readOnly, word]);
  const handleKeyDown = useCallback(
    (event: React.KeyboardEvent<HTMLSpanElement>) => {
      if (readOnly) return;
      if (event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        if (!event.repeat) onSelectWord(word);
      }
    },
    [onSelectWord, readOnly, word],
  );

  return (
    <Fragment>
      {breakCount >= 1 ? <br /> : null}
      {breakCount >= 2 ? <br /> : null}
      {isIndented ? (
        <span aria-hidden="true" className="inline-block w-[1.25em]" />
      ) : null}
      <span
        ref={handleRef}
        className={cn(
          "relative me-1 inline-block max-w-full scroll-mt-4 scroll-mb-6 rounded-control border-b-4 px-1.5 py-0.5 motion-reduce:transition-none sm:me-1.5 sm:px-2",
          lucBatCaesura && "me-3.5",
          (lucBatRole === "rhyme6_luc" || lucBatRole === "rhyme6_bat") &&
            "underline decoration-amber-500 decoration-wavy underline-offset-4",
          lucBatRole === "rhyme8_bat" &&
            "underline decoration-emerald-600 decoration-dotted underline-offset-4",
          isCurrent || presentationState === "current"
            ? "transition-none"
            : "transition-[background-color,color,border-color,box-shadow] duration-75 ease-out",
          !readOnly &&
            "min-h-11 focus-visible:outline-3 focus-visible:outline-offset-2 focus-visible:outline-primary",
          !readOnly && "cursor-pointer select-none",
          wordPresentationClasses[presentationState],
          reportFluency && reportFluencyClasses,
          isCurrent &&
            presentationState !== "current" &&
            (presentationState === "incorrect"
              ? "shadow-xs"
              : "ring-2 ring-primary/45 shadow-xs"),
          isCurrent && presentationState === "current" && "shadow-xs",
          presentationState === "unread" &&
            !readOnly &&
            "hover:bg-highlight/40",
        )}
        data-bbox={word.bbox.join(",")}
        data-line-index={lineIndex}
        data-luc-bat-caesura={lucBatCaesura ? "true" : undefined}
        data-luc-bat-role={lucBatRole}
        data-page-revision-id={pageRevisionId}
        data-word-id={word.word_id}
        data-reading-state={presentationState}
        data-report-fluency={reportFluency}
        data-reading-tier={getWordHighlightTier(presentationState, isCurrent)}
        aria-current={isCurrent ? "true" : undefined}
        aria-label={readOnly ? undefined : word.text}
        aria-describedby={
          readOnly
            ? undefined
            : `text-word-state-${pageRevisionId}-${word.word_id}`
        }
        onClick={readOnly ? undefined : handleClick}
        role={readOnly ? undefined : "button"}
        tabIndex={readOnly ? undefined : 0}
        title={titleText}
        onKeyDown={readOnly ? undefined : handleKeyDown}
      >
        {word.text}
        {!readOnly ? (
          <span hidden id={`text-word-state-${pageRevisionId}-${word.word_id}`}>
            {quiet && titleText ? titleText : stateLabel}
          </span>
        ) : null}
        {presentationState === "preview-correct" ? (
          <span
            aria-hidden="true"
            className="pointer-events-none absolute -top-0.5 -right-0.5 size-2 rounded-full bg-emerald-600"
          />
        ) : null}
        {presentationState === "self-corrected" ? (
          <span
            aria-hidden="true"
            className="pointer-events-none absolute -top-2 -right-1 rounded-full bg-white/95 px-1 text-[10px] leading-tight text-green-900 shadow-2xs"
          >
            ↺
          </span>
        ) : null}
        {presentationState === "unresolved" ? (
          <span
            aria-hidden="true"
            className="pointer-events-none absolute -top-2 -right-1 rounded-full bg-white/95 px-1 text-[10px] leading-tight text-sky-900 shadow-2xs"
          >
            ◇
          </span>
        ) : null}
        {presentationState === "uncertain" ? (
          <span
            aria-hidden="true"
            className="pointer-events-none absolute -top-2 -right-1 rounded-full bg-white/95 px-1 text-[10px] leading-tight text-slate-700 shadow-2xs"
          >
            ?
          </span>
        ) : null}
        {presentationState === "assisted" ? (
          <span
            aria-hidden="true"
            className="pointer-events-none absolute -top-2 -right-1 rounded-full bg-white/95 px-1 text-[10px] leading-tight text-primary shadow-2xs"
          >
            {"\u266A"}
          </span>
        ) : null}
      </span>{" "}
    </Fragment>
  );
});

// One update normally changes two words. Reconcile only the phrases that
// changed, keeping the same word nodes and keyboard focus in both layouts.
// Compare the displayed values, never the identity of mutable evidence sets.
const WordPhrase = memo(
  function WordPhrase({ tokens }: { tokens: readonly WordTokenProps[] }) {
    return tokens.map((token) => (
      <MemoWordToken key={token.word.word_id} {...token} />
    ));
  },
  (previous, next) =>
    previous.tokens.length === next.tokens.length &&
    previous.tokens.every((token, index) => {
      const other = next.tokens[index];
      for (const key in token) {
        const field = key as keyof WordTokenProps;
        if (!Object.is(token[field], other[field])) return false;
      }
      return true;
    }),
);

export function BookPageContent(props: BookPageContentProps) {
  const t = useTranslations("reading");
  const teacherPersona = useTeacherPersona();
  const isMalePersona = teacherPersona.gender === "male";
  const {
    page,
    currentWordId,
    onWordClick,
    previewSnapshot,
    readOnly = false,
    onWordTokenRender,
    scrollContainerRef,
    registerWordNode,
    lucBatAnnotations = null,
  } = props;
  const stateFor = wordStateForPage(
    props.focusMode && previewSnapshot && !readOnly
      ? {
          ...props,
          previewSnapshot: {
            ...previewSnapshot,
            currentWordId: currentWordId ?? null,
          },
        }
      : props,
  );
  const reportFluencyFor = reportWordFluencyForPage(props);
  const hasWords = page.words.length > 0;
  const panelRef = useRef<HTMLDivElement>(null);
  const wordNodesRef = useRef(new Map<string, HTMLSpanElement>());
  const onWordClickRef = useRef(onWordClick);
  const registerWordNodeRef = useRef(registerWordNode);
  useEffect(() => {
    onWordClickRef.current = onWordClick;
    registerWordNodeRef.current = registerWordNode;
  }, [onWordClick, registerWordNode]);

  const registerNode = useCallback(
    (wordId: string, node: HTMLSpanElement | null) => {
      if (node) wordNodesRef.current.set(wordId, node);
      else wordNodesRef.current.delete(wordId);
      registerWordNodeRef.current?.(wordId, node);
    },
    [],
  );

  const suppliedReflow = props.quietLayout?.reflow;
  const suppliedFocus =
    props.focusMode && !readOnly ? props.quietLayout?.focus : undefined;
  const reflow = useMemo(
    () => suppliedReflow ?? computeUniversalPageWordLayout(page),
    [page, suppliedReflow],
  );
  const phrases = useMemo(
    () => suppliedFocus ?? groupReadingFocus(reflow.entries),
    [reflow, suppliedFocus],
  );
  const focus = props.focusMode && !readOnly && hasWords ? phrases : null;
  const [browse, setBrowse] = useState<{
    anchor: number;
    group: number;
    revision: string;
  } | null>(null);
  const [localSize, setLocalSize] = useState(1);
  const size = props.focusSize ?? localSize;
  // Only committed words move the window. A provisional transcript may still
  // colour words in this group, but cannot move the next sentence under the child.
  const anchor = currentWordId
    ? (focus?.groupByWord.get(currentWordId) ?? 0)
    : focus && (props.correctWordIds?.size || props.quietNavigation?.openAtEnd)
      ? focus.groups.length - 1
      : 0;
  const browsing =
    browse &&
    focus &&
    !props.focusFollowing &&
    anchor === browse.anchor &&
    page.page_revision_id === browse.revision &&
    browse.group < focus.groups.length;
  if (browse && !browsing) {
    setBrowse(null);
  }
  const selected =
    props.quietLayout?.group ?? (browsing ? browse.group : anchor);
  const { onFocusGroupChange } = props;
  useEffect(() => {
    if (focus) onFocusGroupChange?.(selected);
  }, [focus, selected, onFocusGroupChange]);
  const selectedPhrase = focus?.groups[selected];
  const layout = selectedPhrase ? [selectedPhrase] : phrases.groups;

  const activeWordId =
    previewSnapshot && !focus ? previewSnapshot.currentWordId : currentWordId;
  const activeWordIdRef = useRef(activeWordId);
  useEffect(() => {
    activeWordIdRef.current = activeWordId;
  }, [activeWordId]);

  const isManagedByParent = Boolean(registerWordNode);
  const effectiveScrollRef = scrollContainerRef ?? panelRef;

  const getActiveWordNode = useCallback(
    () =>
      activeWordIdRef.current
        ? (wordNodesRef.current.get(activeWordIdRef.current) ?? null)
        : null,
    [],
  );

  const { isDetached, resumeAutoFollow } = useReadingAutoScroll({
    containerRef: effectiveScrollRef,
    getActiveElement: getActiveWordNode,
    activeWordId,
    pageKey: `${page.page_id}:${page.page_revision_id}:${focus ? `focus-${selected}-${size}` : "text"}`,
    enabled: !isManagedByParent && !readOnly,
  });

  const handleSelectWord = useCallback(
    (word: ReadingPageWordDTO) => {
      // Nếu màn đọc bên ngoài điều khiển cuộn, chỉ báo từ đã chọn. Nếu vùng văn bản tự điều
      // khiển, nối lại chế độ cuộn theo từ trước khi báo.
      if (!isManagedByParent) {
        resumeAutoFollow();
      }
      onWordClickRef.current?.(word);
    },
    [isManagedByParent, resumeAutoFollow],
  );

  return (
    <div
      ref={panelRef}
      data-reading-panel="text"
      data-reading-report={readOnly ? "true" : undefined}
      data-reflow-mode={reflow.mode}
      data-reading-scroll-container={
        !isManagedByParent && !scrollContainerRef ? "true" : undefined
      }
      data-auto-follow={
        !isManagedByParent ? (isDetached ? "paused" : "active") : undefined
      }
      className="min-h-0 flex-1 py-2"
      data-focus-group={focus ? selected : undefined}
    >
      {focus ? (
        <ReadingFocusTools
          current={selected}
          total={focus.groups.length}
          following={props.focusFollowing}
          size={size}
          onSize={props.onFocusSize ?? setLocalSize}
          onBrowse={
            props.quietLayout?.onBrowse ??
            ((group) =>
              setBrowse({ anchor, group, revision: page.page_revision_id }))
          }
          onReturn={
            currentWordId && selected !== anchor
              ? () => setBrowse(null)
              : undefined
          }
          settings={props.focusSettings}
          quietNavigation={props.quietNavigation}
        />
      ) : null}
      {hasWords ? (
        <p
          className={cn(
            "viread-learning-content w-full font-bold text-ink",
            focus
              ? cn(
                  "mx-auto max-w-[32ch] pt-3 leading-[1.9] tracking-[0.025em] text-balance [overflow-wrap:anywhere] sm:pt-6",
                  FOCUS_SIZES[size],
                )
              : "max-w-[62ch] text-[24px] leading-[2] tracking-[0.01em] sm:text-[30px] sm:leading-[1.95]",
          )}
          dir="ltr"
          lang="vi"
        >
          {layout.map((entries) => {
            const tokens = entries.map((entry): WordTokenProps => {
              const pState = stateFor(entry.word, entry.index);
              // The local voice follows the chosen phrase without moving the
              // reading cursor or producing any scoring evidence.
              const isCurr =
                (props.quietNavigation
                  ? props.quietGuideWordId
                  : activeWordId) === entry.word.word_id;
              const fluency = reportFluencyFor(entry.index, entry.word.word_id);
              const lb = lucBatAnnotations?.get(entry.word.word_id);
              return {
                word: entry.word,
                pageRevisionId: page.page_revision_id,
                lineIndex: entry.lineIndex,
                breakCount: focus ? 0 : entry.breakCount,
                isIndented: !focus && entry.isIndented,
                presentationState: pState,
                t,
                isMalePersona,
                quiet: Boolean(props.quietNavigation),
                wordActionLabel: props.wordActionLabel,
                isCurrent: isCurr,
                readOnly,
                reportFluency: fluency,
                lucBatRole: lb?.role,
                lucBatCaesura: lb?.caesuraAfter,
                onSelectWord: handleSelectWord,
                registerNode,
                onRender: onWordTokenRender,
              };
            });
            return <WordPhrase key={entries[0].word.word_id} tokens={tokens} />;
          })}
        </p>
      ) : page.text ? (
        <p
          className="viread-learning-content whitespace-pre-wrap text-[22px] font-semibold leading-[1.8] text-ink sm:text-[26px]"
          dir="ltr"
          lang="vi"
        >
          {page.text}
        </p>
      ) : (
        <p className="text-body text-muted">{t("pageContent.loadingText")}</p>
      )}
      {!isManagedByParent && isDetached && activeWordId ? (
        <div className="mt-2 flex shrink-0 justify-end">
          <button
            type="button"
            data-testid="resume-auto-follow-btn"
            onClick={resumeAutoFollow}
            className="inline-flex min-h-11 items-center gap-1.5 rounded-full border border-primary/40 bg-primary px-3.5 py-2 text-xs font-bold text-white shadow-sm hover:bg-primary-hover focus-visible:outline-3 focus-visible:outline-offset-2 focus-visible:outline-primary"
          >
            <ArrowDown aria-hidden="true" className="size-4 shrink-0" />
            {t("pageContent.scrollToCurrentWord")}
          </button>
        </div>
      ) : null}
    </div>
  );
}
