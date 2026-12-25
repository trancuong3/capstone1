"use client";

import { BookOpen, Sparkles } from "lucide-react";
import { type CSSProperties, useEffect, useRef, useState } from "react";

import {
  fetchAuthenticatedBlobUrl,
  revokePrivateBlobUrl,
} from "@/lib/api/api-client";
import { isStudioAuthenticatedMediaUrl } from "@/lib/api/book-assets-service";
import {
  reviewedArtworkPath,
  reviewedBookMedia,
} from "@/lib/api/reviewed-page-image";
import { invalidateBrowserTokenCache } from "@/lib/api/browser-auth";
import { isServiceError } from "@/lib/api/service-error";
import { coverPalette, selectCoverScene } from "@/lib/books/cover-scene";
import { cn } from "@/lib/utils/cn";
import type { BookListItemDTO } from "@/types/book";
import type { AssetSourceType } from "@/types/book-assets";

import styles from "./book-cover.module.css";

function formatBookGrade(
  book: BookListItemDTO,
  overrideGrade?: string | null,
): string {
  if (overrideGrade && overrideGrade.trim()) {
    return overrideGrade.trim();
  }
  if (book.min_grade === book.max_grade) {
    return `Lớp ${book.min_grade}`;
  }
  return `Lớp ${book.min_grade}–${book.max_grade}`;
}

function isSafeImageSrc(url: string | null | undefined): string | null {
  if (!url) return null;
  const trimmed = url.trim();
  if (!trimmed || trimmed.startsWith("//") || trimmed.startsWith("/\\")) {
    return null;
  }
  if (
    trimmed.startsWith("/") ||
    trimmed.startsWith("blob:") ||
    trimmed.startsWith("https://") ||
    trimmed.startsWith("http://")
  ) {
    return trimmed;
  }
  return null;
}

const explicitWidthClassPattern = /(?:^|\s)(?:(?:sm|md|lg|xl):)?w-\S+/;
const explicitHeightClassPattern = /(?:^|\s)(?:(?:sm|md|lg|xl):)?h-\S+/;

export interface BookCoverProps {
  book: BookListItemDTO;
  className?: string;
  hero?: boolean;
  titleAsHeading?: boolean;
  showTitle?: boolean;
  size?: "default" | "medium" | "small";
  coverUrl?: string | null;
  author?: string | null;
  grade?: string | null;
  coverSourceType?: AssetSourceType | null;
  /** Explicitly requested by a marked story owner; never infer from title. */
  neutralFallbackLabel?: string;
}

// Dùng ảnh bìa hợp lệ khi có và giữ bìa tạo từ metadata khi tải ảnh gặp lỗi.
export function BookCover({
  book,
  className,
  hero = false,
  titleAsHeading = false,
  showTitle = true,
  size = "default",
  coverUrl,
  author,
  grade,
  coverSourceType,
  neutralFallbackLabel,
}: BookCoverProps) {
  // Editing tools pass an explicit draft preview. Catalog cards and the
  // child reader only receive a verified asset through their own book.
  const requestedUrl =
    coverUrl === undefined
      ? reviewedArtworkPath(book.id, book.cover_url)
      : isSafeImageSrc(coverUrl);
  const needsAuth = isStudioAuthenticatedMediaUrl(requestedUrl);

  const retriedSrcRef = useRef<string | null>(null);
  const [retryNonce, setRetryNonce] = useState(0);
  const [authState, setAuthState] = useState<{
    src: string;
    blobUrl: string | null;
    failed: boolean;
  }>({ src: "", blobUrl: null, failed: false });
  const [failedDirectUrl, setFailedDirectUrl] = useState<string | null>(null);

  useEffect(() => {
    if (!needsAuth || !requestedUrl) {
      return;
    }

    const controller = new AbortController();
    let createdBlob: string | null = null;
    let active = true;

    void fetchAuthenticatedBlobUrl(requestedUrl, controller.signal)
      .then((blobUrl) => {
        if (!active) {
          revokePrivateBlobUrl(blobUrl);
          return;
        }
        createdBlob = blobUrl;
        setAuthState({ src: requestedUrl, blobUrl, failed: false });
      })
      .catch((error: unknown) => {
        if (!active || controller.signal.aborted) return;
        if (
          isServiceError(error) &&
          error.status === 401 &&
          !reviewedBookMedia(requestedUrl) &&
          retriedSrcRef.current !== requestedUrl
        ) {
          retriedSrcRef.current = requestedUrl;
          invalidateBrowserTokenCache();
          setRetryNonce((value) => value + 1);
          return;
        }
        setAuthState({ src: requestedUrl, blobUrl: null, failed: true });
      });

    return () => {
      active = false;
      controller.abort(new DOMException("Aborted", "AbortError"));
      if (createdBlob) {
        revokePrivateBlobUrl(createdBlob);
      }
    };
  }, [needsAuth, requestedUrl, retryNonce]);

  const resolvedImageSrc =
    requestedUrl && needsAuth
      ? authState.src === requestedUrl && !authState.failed
        ? authState.blobUrl
        : null
      : requestedUrl && failedDirectUrl !== requestedUrl
        ? requestedUrl
        : null;

  const source = coverSourceType ?? book.cover_source_type;
  const effectiveSource =
    source === "AI_GENERATED" ||
    source === "ORIGINAL_CROP" ||
    source === "ENHANCED_CROP"
      ? source
      : "USER_UPLOAD";
  const displayTitle = book.title.normalize("NFC").trim() || "Sách đọc ViRead";
  const displayAuthor = (author ?? book.author ?? "").normalize("NFC").trim();
  const displayGrade = formatBookGrade(book, grade);
  const compact = size !== "default";
  const hasExplicitWidth =
    Boolean(className) && explicitWidthClassPattern.test(className ?? "");
  const hasExplicitHeight =
    Boolean(className) && explicitHeightClassPattern.test(className ?? "");
  const coverDimensions =
    size === "small"
      ? { width: 56, height: 80 }
      : size === "medium"
        ? { width: 112, height: 144 }
        : undefined;

  const handleImageError = () => {
    if (!requestedUrl) return;
    if (needsAuth) {
      if (coverUrl !== undefined && retriedSrcRef.current !== requestedUrl) {
        retriedSrcRef.current = requestedUrl;
        invalidateBrowserTokenCache();
        setRetryNonce((value) => value + 1);
        return;
      }
      setAuthState({ src: requestedUrl, blobUrl: null, failed: true });
      return;
    }
    setFailedDirectUrl(requestedUrl);
  };

  // Uploaded covers and page crops may already contain lettering. Only add
  // typography to the built-in illustrations and verified text-free AI art.
  if (resolvedImageSrc && effectiveSource !== "AI_GENERATED") {
    return (
      <div
        className={cn(
          "relative flex flex-col overflow-hidden bg-cream",
          hero ? "rounded-control" : "rounded-card border border-border",
          !hasExplicitWidth && "w-full",
          compact
            ? "shrink-0"
            : !hasExplicitHeight && (hero ? "h-[205px]" : "h-[260px]"),
          className,
        )}
        data-cover-source={effectiveSource}
        style={coverDimensions}
      >
        <div className="relative min-h-0 flex-1 w-full overflow-hidden">
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img
            alt={`Ảnh bìa sách ${displayTitle}`}
            className="h-full w-full object-contain"
            onError={handleImageError}
            src={resolvedImageSrc}
          />
        </div>
        {showTitle && !compact && titleAsHeading ? (
          <div className="bg-white/95 px-3 py-2 text-center">
            <h2 className="line-clamp-2 text-base font-extrabold leading-snug text-ink">
              {displayTitle}
            </h2>
          </div>
        ) : null}
      </div>
    );
  }

  // A family-composed story without a usable reviewed cover gets a plain
  // metadata jacket, not a seemingly story-specific random illustration.
  // Keep the existing authenticated image handling above intact.
  if (!resolvedImageSrc && neutralFallbackLabel) {
    return (
      <div
        aria-label={neutralFallbackLabel + ": " + displayTitle}
        className={cn(
          "relative flex flex-col items-center justify-center gap-1 overflow-hidden border border-border bg-cream px-1 text-center text-ink shadow-xs",
          hero ? "rounded-control" : "rounded-card",
          !hasExplicitWidth && "w-full",
          compact
            ? "shrink-0"
            : !hasExplicitHeight && (hero ? "h-[205px]" : "h-[260px]"),
          className,
        )}
        data-cover-source="METADATA_RENDER"
        data-cover-scene="neutral"
        role="img"
        style={coverDimensions}
      >
        <BookOpen
          aria-hidden="true"
          className={compact ? "size-5 shrink-0" : "size-12 shrink-0"}
        />
        {showTitle ? (
          <span
            className="line-clamp-3 break-words px-2 text-sm font-extrabold"
            lang="vi"
          >
            {displayTitle}
          </span>
        ) : null}
        <span
          className={cn(
            "break-words font-semibold text-muted",
            compact ? "text-[9px] leading-tight" : "text-xs",
          )}
        >
          {neutralFallbackLabel}
        </span>
      </div>
    );
  }

  const scene = selectCoverScene(displayTitle);
  const palette = coverPalette(scene);
  const Title = titleAsHeading ? "h2" : "p";
  const titleLength = Array.from(displayTitle).length;
  return (
    <div
      aria-hidden={hero || !showTitle || undefined}
      className={cn(
        styles.cover,
        "relative overflow-hidden shadow-xs",
        hero ? "rounded-control" : "rounded-card",
        !hasExplicitWidth && "w-full",
        compact
          ? "shrink-0"
          : !hasExplicitHeight && (hero ? "h-[205px]" : "h-[260px]"),
        className,
      )}
      data-cover-palette={palette.name}
      data-cover-scene={scene}
      data-cover-source={resolvedImageSrc ? "AI_GENERATED" : "METADATA_RENDER"}
      data-title-length={
        titleLength > 58
          ? "extended"
          : titleLength > 38
            ? "long"
            : titleLength > 22
              ? "medium"
              : "short"
      }
      dir="ltr"
      style={
        {
          ...coverDimensions,
          "--paper": palette.paper,
          "--ink": palette.ink,
          "--foil": palette.accent,
        } as CSSProperties
      }
    >
      <div
        aria-hidden="true"
        className={styles.art}
        data-cover-part="art"
        style={
          resolvedImageSrc
            ? undefined
            : { backgroundImage: `url("/images/book-covers/${scene}.webp")` }
        }
      >
        {resolvedImageSrc ? (
          // eslint-disable-next-line @next/next/no-img-element
          <img alt="" src={resolvedImageSrc} onError={handleImageError} />
        ) : null}
      </div>
      {showTitle ? (
        <div className={styles.body} data-cover-part="body">
          <div className={styles.titleBlock} data-cover-part="title-block">
            <Title
              className={cn("viread-learning-content", styles.title)}
              lang="vi"
              title={displayTitle}
            >
              {displayTitle}
            </Title>
            {displayAuthor &&
            displayAuthor.toLowerCase() !== "viread" &&
            size === "default" ? (
              <p
                className={cn("viread-learning-content", styles.author)}
                lang="vi"
                title={displayAuthor}
              >
                {displayAuthor}
              </p>
            ) : null}
          </div>
          <div className={styles.imprint} data-cover-part="footer">
            <span
              className={styles.brand}
              data-cover-part="monogram"
              aria-hidden="true"
            >
              {resolvedImageSrc ? (
                <span
                  className={styles.brand}
                  data-testid="book-cover-ai-badge"
                >
                  <Sparkles className="size-[1.2em]" /> Bìa AI
                </span>
              ) : (
                <>
                  <BookOpen className="size-[1.2em]" /> ViRead
                </>
              )}
            </span>
            <span data-cover-part="header">
              <span data-cover-part="grade">{displayGrade}</span>
            </span>
          </div>
        </div>
      ) : null}
      <span
        aria-hidden="true"
        className={styles.spine}
        data-cover-part="spine"
      />
    </div>
  );
}
