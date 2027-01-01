"use client";

import {
  useEffect,
  useId,
  useLayoutEffect,
  useState,
  useRef,
  useSyncExternalStore,
} from "react";
import {
  BookmarkPlus,
  BookOpen,
  FileImage,
  Pencil,
  RefreshCw,
  ShieldCheck,
} from "lucide-react";
import { Button, ButtonLink } from "@/components/common/button";
import { lockBodyScroll, unlockBodyScroll } from "@/components/common/modal";
import { ScanAccentReview } from "@/components/reading/scan-accent-review";
import { PaperReaderTools } from "@/components/reading/paper-reader-tools";
import {
  InstantScanReadAlongPanel,
  tokenizeScannedTextToWords,
} from "@/components/reading/instant-scan-readalong-panel";
import { SaveScanToMyBooksModal } from "@/components/reading/save-scan-to-my-books-modal";
import { useI18n, useTranslations } from "@/hooks/use-i18n";
import {
  lastReviewedScanPage,
  reviewEditedScan,
  type LocalOcrPageScanDTO,
} from "@/lib/api/page-match-service";
import { isServiceError } from "@/lib/api/service-error";
import { scanVerdict } from "@/lib/reading/scan-verdict";
import { watchMatchedPage } from "@/lib/reading/recheck-open-book";
import { disputeScan, watchReviewedScan } from "@/lib/reading/recheck-scan";
import {
  subscribeChildModeLock,
  isChildModeLockedForUser,
} from "@/lib/security/child-mode-lock";
import type { ChildProfileDTO } from "@/types/child";
import type { ReadingPageDTO } from "@/types/reading";

export type ResumeReadingPage = NonNullable<
  Awaited<ReturnType<typeof lastReviewedScanPage>>
>;

export function ContinueReviewedReading({
  childId,
  onRead,
  keepUploadOpen = false,
}: {
  childId: string;
  onRead?: (page: ResumeReadingPage) => void;
  keepUploadOpen?: boolean;
}) {
  const { t } = useI18n();
  const [position, setPosition] = useState<ResumeReadingPage | null>(null);
  const actionId = useId();
  const replaceFocusedLink = useRef(false);
  useLayoutEffect(() => {
    if (!replaceFocusedLink.current) return;
    replaceFocusedLink.current = false;
    if (!document.hidden && document.activeElement === document.body)
      document.getElementById(actionId)?.focus({ preventScroll: true });
  }, [actionId, position]);
  useEffect(() => {
    const controller = new AbortController();
    const resume = async () => {
      try {
        const page = await lastReviewedScanPage(childId, controller.signal);
        if (
          !controller.signal.aborted &&
          page?.child_id === childId &&
          page.book_id &&
          page.page_id &&
          page.page_revision_id &&
          page.page_number > 0 &&
          page.visibility_scope
        ) {
          // The inline reader requests this exact revision. A page-only link
          // could silently open a replacement edition under a different profile.
          // A late lookup may replace a focused library link with a button
          // after the reader has closed. Never move focus from another control.
          replaceFocusedLink.current = document.activeElement?.id === actionId;
          setPosition(page);
        }
      } catch {
        // An unavailable position is never reconstructed from a cached excerpt.
      }
    };
    void resume();
    return () => controller.abort();
  }, [actionId, childId]);
  const target = position?.child_id === childId ? position : null;
  if (target && onRead)
    return (
      <Button
        id={actionId}
        data-testid="continue-reviewed-reading"
        data-scan-reading-action=""
        className="min-h-14 w-full sm:w-auto"
        aria-haspopup="dialog"
        onClick={() => onRead(target)}
      >
        <BookOpen aria-hidden="true" className="size-5" />
        {t("scanInstant.continueLast")}
      </Button>
    );
  // Leaving this screen before the server accepts the file aborts its upload.
  // A library link is safe once the scan has a durable job or a verdict.
  if (keepUploadOpen) return null;
  return (
    <ButtonLink
      id={actionId}
      data-testid="continue-reviewed-reading"
      data-scan-reading-action=""
      className="min-h-14 w-full sm:w-auto"
      href="/books"
    >
      <BookOpen aria-hidden="true" className="size-5" />
      {t("scanInstant.chooseApproved")}
    </ButtonLink>
  );
}

type Props = {
  actorId: string | null;
  bookId?: string;
  onRead?: (page: ResumeReadingPage) => void;
  child: ChildProfileDTO;
  initial: LocalOcrPageScanDTO;
  file: File | null;
  fileName: string;
  openPage: (book: string, page: ReadingPageDTO, confidence: number) => void;
  scanAgain: () => void;
  retakePage?: () => void;
  retry: () => void;
};

type Mode =
  | "summary"
  | "edit"
  | "checking"
  | "conflict"
  | "stopped"
  | "error"
  | "reading"
  | "saving"
  | "withdrawn";

export function ReviewedScanResult({
  actorId,
  bookId,
  onRead,
  child,
  initial,
  file,
  fileName,
  openPage,
  scanAgain,
  retakePage,
  retry,
}: Props) {
  const { formatNumber, t } = useI18n();
  const ocr = useTranslations("ocr");
  const common = useTranslations("common");
  const [result, setResult] = useState(initial);
  const [mode, setMode] = useState<Mode>("summary");
  const [draft, setDraft] = useState("");
  const pending = useRef<AbortController | null>(null);
  const locked = useSyncExternalStore(
    subscribeChildModeLock,
    () => !actorId || isChildModeLockedForUser(actorId),
    () => true,
  );
  useEffect(() => () => pending.current?.abort(), []);
  // An edit disputes the original decision. Leaving the wait must never
  // restore a previously accepted page, even if the server replies late.
  const decision = scanVerdict(result);
  const closed =
    mode === "stopped" ||
    mode === "withdrawn" ||
    mode === "conflict" ||
    !actorId;
  const verdict = closed ? "hold" : decision;
  const submitted = mode === "checking" || mode === "error";
  const editing = mode === "edit" || submitted;
  useEffect(() => {
    // Until submission, Cancel can return to the approved text. Keep watching
    // that version while the parent writes, even across a background/resume.
    if (!actorId || submitted) return;
    if (verdict === "read") {
      return watchReviewedScan(
        actorId,
        result.scan_job_id,
        result.ocr_text,
        child.id,
        bookId,
        () => {
          // This tab's own submission already hid the original. Its response
          // must pass an independent review before a new version can appear.
          if (pending.current) return;
          setDraft("");
          setMode("withdrawn");
        },
      );
    }
    if (
      verdict !== "library" ||
      !result.matched_book_id ||
      !result.matched_page
    )
      return;
    return watchMatchedPage(
      actorId,
      result.matched_book_id,
      result.matched_page,
      () => setMode("withdrawn"),
      child.id,
    );
  }, [actorId, bookId, child.id, submitted, result, verdict]);
  const retakeHint =
    !locked && result.review_status === "REVIEW_REQUIRED"
      ? result.review_hint
      : null;
  const reading = mode === "reading" && verdict === "read";
  const dialog = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    const element = dialog.current;
    if (!reading || !element) return;
    // Keep the scanner, including its other camera, inert while reading.
    const previous = document.activeElement;
    if (typeof element.showModal === "function") element.showModal();
    else element.open = true;
    lockBodyScroll();
    return () => {
      element.close?.();
      unlockBodyScroll();
      if (previous instanceof HTMLElement && previous.isConnected)
        previous.focus({ preventScroll: true });
    };
  }, [reading]);
  const proposal =
    verdict === "read"
      ? { text: result.ocr_text, words: result.words }
      : verdict === "hold" &&
          !result.review_hint &&
          result.review_status === "REVIEW_REQUIRED" &&
          result.matched === false
        ? result.parent_draft
        : null;
  const canEdit = !closed && !locked && file && proposal?.text.trim();
  function heldDescription() {
    if (mode === "stopped") return t("scanInstant.stopped");
    if (mode === "conflict" && !locked) return t("scanInstant.editConflict");
    if (closed) return t("scanInstant.holdHelp");
    if (retakeHint === "RETAKE_WITH_MARGIN")
      return t("scanInstant.retakeMargin");
    if (retakeHint === "RETAKE_CLEAR_PRINT")
      return t("scanInstant.retakeClear");
    if (result.review_status !== "REVIEW_REQUIRED")
      return t("scanInstant.unavailable");
    return t(canEdit ? "scanInstant.checkPrint" : "scanInstant.holdHelp");
  }
  // The review endpoint limits normalized UTF-8 bytes. A textarea's
  // maxLength counts UTF-16 units and can silently truncate pasted text.
  const typed = draft.trim().replace(/\r\n?/g, "\n").normalize("NFC");
  const tooLong =
    typed.length > 5000 || new TextEncoder().encode(typed).byteLength > 5000;
  const check = async () => {
    if (!actorId || !file || locked || pending.current || !typed || tooLong)
      return;
    const controller = new AbortController();
    pending.current = controller;
    setMode("checking");
    try {
      disputeScan(actorId, initial.scan_job_id);
      const next = await reviewEditedScan(
        initial.scan_job_id,
        file,
        typed,
        controller.signal,
      );
      if (controller.signal.aborted) return;
      if (
        next.scan_job_id !== initial.scan_job_id ||
        // Keep the parent's draft in this tab on a temporary failure.
        // The generic scan retry would re-upload the uncorrected photo.
        next.review_status === "UNAVAILABLE" ||
        scanVerdict(next) === "library" ||
        (scanVerdict(next) === "read" && next.ocr_text !== typed)
      ) {
        setMode("error");
        return;
      }
      setResult(next);
      setDraft("");
      setMode("summary");
    } catch (error) {
      if (controller.signal.aborted) return;
      if (
        isServiceError(error) &&
        [401, 403, 404, 409].includes(error.status)
      ) {
        // A changed job or lost access cannot be fixed by replaying the edit.
        setDraft("");
        setMode(error.status === 409 ? "conflict" : "withdrawn");
        return;
      }
      setMode("error");
    } finally {
      if (pending.current === controller) pending.current = null;
    }
  };

  const editButton =
    canEdit && proposal ? (
      <Button
        type="button"
        data-testid="scanner-quick-edit-ocr-btn"
        variant="secondary"
        onClick={() => {
          setDraft(proposal.text);
          setMode("edit");
        }}
      >
        <Pencil className="size-4" aria-hidden="true" />
        {t("scanInstant.parentReview")}
      </Button>
    ) : null;
  const another = locked ? null : (
    <Button
      className="min-h-12"
      onClick={retakeHint && retakePage ? retakePage : scanAgain}
      variant="secondary"
    >
      <FileImage className="size-5" aria-hidden="true" />
      {retakeHint && retakePage
        ? t("scanInstant.retakePage")
        : ocr("scanner.scanAnotherImage")}
    </Button>
  );
  // Put the one reading action above the scrollable transcript on small
  // screens. The transcript remains available for the parent's comparison.
  const transcript =
    verdict === "library" || verdict === "read" ? (
      <div
        className="viread-learning-content max-h-60 overflow-y-auto rounded-2xl bg-cream p-4 text-lg leading-relaxed whitespace-pre-wrap text-ink [overflow-wrap:anywhere]"
        data-testid="local-ocr-text"
        dir="ltr"
        lang="vi"
      >
        {result.ocr_text}
      </div>
    ) : null;

  return (
    <section
      aria-label={ocr("scanner.resultRegionAria")}
      data-testid="local-ocr-result"
      className="flex min-w-0 flex-col gap-4 rounded-card border border-border bg-white p-4 shadow-sm sm:p-6"
    >
      {editing ? (
        <>
          {mode === "checking" ? (
            <div className="flex flex-wrap items-center gap-3">
              <p className="font-bold text-ink" role="status">
                {t("scanInstant.reviewing")}
              </p>
              {!locked ? (
                <Button
                  variant="secondary"
                  onClick={() => {
                    pending.current?.abort();
                    pending.current = null;
                    setDraft("");
                    setMode("stopped");
                  }}
                >
                  {t("scanInstant.stopWaiting")}
                </Button>
              ) : null}
            </div>
          ) : mode === "error" || locked || !file || !proposal ? (
            <div className="flex flex-col items-start gap-3">
              <p role="alert">
                {t(
                  !locked && file && proposal && mode === "error"
                    ? "scanInstant.editUnavailable"
                    : "scanInstant.unavailable",
                )}
              </p>
              {!locked && file && proposal ? (
                <Button onClick={() => void check()}>
                  {t("scanInstant.recheck")}
                </Button>
              ) : null}
              {another}
            </div>
          ) : (
            <div className="flex flex-col gap-3">
              <label className="font-bold" htmlFor="scanner-inline-ocr-editor">
                {t("scanInstant.parentDraft")}
              </label>
              {!tooLong && (
                <ScanAccentReview
                  key={result.scan_job_id}
                  file={file}
                  words={proposal.words}
                  text={draft}
                  onChange={setDraft}
                />
              )}
              <textarea
                id="scanner-inline-ocr-editor"
                data-testid="scanner-inline-ocr-textarea"
                className="min-h-36 w-full rounded-2xl border border-primary/40 bg-cream p-4 text-base leading-relaxed text-ink focus-visible:outline-3 focus-visible:outline-offset-2 focus-visible:outline-primary"
                dir="ltr"
                lang="vi"
                value={draft}
                aria-invalid={tooLong || undefined}
                aria-describedby={tooLong ? "scanner-edit-length" : undefined}
                onChange={(event) => setDraft(event.target.value)}
              />
              {tooLong && (
                <p
                  id="scanner-edit-length"
                  role="alert"
                  className="text-sm font-semibold text-ink"
                >
                  {t("scanInstant.editTooLong")}
                </p>
              )}
              <div className="flex flex-wrap gap-3">
                <Button
                  data-testid="scanner-recheck"
                  disabled={!typed || tooLong}
                  onClick={() => void check()}
                >
                  {t("scanInstant.recheck")}
                </Button>
                <Button
                  variant="secondary"
                  onClick={() => {
                    setDraft("");
                    setMode("summary");
                  }}
                >
                  {common("actions.cancel")}
                </Button>
              </div>
            </div>
          )}
          <ContinueReviewedReading
            childId={child.id}
            onRead={onRead}
            keepUploadOpen={mode === "checking"}
          />
        </>
      ) : verdict === "hold" ? (
        <>
          <div role="status" data-testid="scan-held" className="space-y-1">
            <h2 className="text-lg font-extrabold text-ink">
              {t("scanInstant.held")}
            </h2>
            <p className="text-sm leading-relaxed text-muted">
              {heldDescription()}
            </p>
          </div>
          <div className="flex flex-wrap gap-3">
            {mode === "conflict" && !locked ? (
              <ButtonLink
                href={`/studio/tasks?scanId=${encodeURIComponent(result.scan_job_id)}`}
                variant="secondary"
              >
                {t("scanInstant.viewResult")}
              </ButtonLink>
            ) : null}
            <ContinueReviewedReading childId={child.id} onRead={onRead} />
            {editButton}
            {!closed &&
            !locked &&
            result.review_status === "UNAVAILABLE" &&
            file ? (
              <Button variant="secondary" onClick={retry}>
                <RefreshCw className="size-5" aria-hidden="true" />
                {t("scanInstant.retry")}
              </Button>
            ) : null}
            {another}
          </div>
        </>
      ) : (
        <>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="flex items-center gap-2 text-lg font-extrabold text-emerald-900">
              <ShieldCheck aria-hidden="true" className="size-6 shrink-0" />
              {t("scanInstant.approved")}
            </h2>
            <span className="text-sm text-muted">
              {ocr("scanner.wordCountSummary", {
                count: formatNumber(
                  tokenizeScannedTextToWords(result.ocr_text).length,
                ),
              })}
            </span>
          </div>
          {verdict === "library" &&
          result.matched_book_id &&
          result.matched_page ? (
            <>
              <Button
                className="min-h-14"
                aria-haspopup="dialog"
                data-scan-reading-action=""
                onClick={() =>
                  openPage(
                    result.matched_book_id!,
                    {
                      ...result.matched_page!,
                      text: result.ocr_text,
                    },
                    1,
                  )
                }
              >
                <BookOpen className="size-5 shrink-0" aria-hidden="true" />
                {ocr("scanner.openMatchedPage", {
                  page: formatNumber(result.matched_page.page_number),
                })}
              </Button>
              {transcript}
              {file ? <PaperReaderTools verified={{ file, result }} /> : null}
              {another}
            </>
          ) : verdict === "read" ? (
            <>
              {reading ? (
                <dialog
                  ref={dialog}
                  data-testid="reviewed-reading-dialog"
                  aria-label={t("scanInstant.panel.regionAria")}
                  onKeyDown={(event) => event.stopPropagation()}
                  onCancel={(event) => {
                    event.preventDefault();
                    setMode("summary");
                  }}
                  className="m-auto max-h-[98dvh] w-[min(97vw,52rem)] max-w-full overflow-x-hidden overflow-y-auto overscroll-contain rounded-3xl bg-white text-ink shadow-xl backdrop:bg-ink/60"
                >
                  <InstantScanReadAlongPanel
                    key={JSON.stringify([
                      actorId,
                      child.id,
                      result.scan_job_id,
                    ])}
                    ownerId={actorId}
                    child={child}
                    ocrText={result.ocr_text}
                    onClose={() => setMode("summary")}
                  />
                </dialog>
              ) : null}
              <Button
                className="min-h-14"
                aria-haspopup="dialog"
                data-testid="instant-scan-readalong-cta"
                data-scan-reading-action=""
                onClick={() => setMode("reading")}
              >
                <BookOpen className="size-5 shrink-0" aria-hidden="true" />
                {t("scanInstant.readNowCta")}
              </Button>
              {transcript}
              <div className="flex flex-wrap gap-3">
                {!locked && file ? (
                  <Button
                    variant="secondary"
                    data-testid="save-scan-to-my-books-cta"
                    onClick={() => setMode("saving")}
                  >
                    <BookmarkPlus className="size-5" aria-hidden="true" />
                    {t("scanInstant.saveToMyBooksCta")}
                  </Button>
                ) : null}
                {editButton}
                {another}
              </div>
              {!locked && file && mode === "saving" ? (
                <SaveScanToMyBooksModal
                  defaultGrade={child.grade}
                  file={file}
                  fileName={fileName}
                  ocrText={result.ocr_text}
                  ocrWords={result.words}
                  scanJobId={result.scan_job_id}
                  onClose={() => setMode("summary")}
                  open
                />
              ) : null}
            </>
          ) : null}
        </>
      )}
    </section>
  );
}
