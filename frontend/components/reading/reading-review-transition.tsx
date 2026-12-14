"use client";

import {
  ArrowLeft,
  BookOpen,
  Check,
  MessageCircleQuestion,
  Mic,
  RefreshCw,
  Sparkle,
} from "lucide-react";
import Image from "next/image";

import { Button, ButtonLink } from "@/components/common/button";
import { useTranslations } from "@/hooks/use-i18n";

import styles from "./reading-review-transition.module.css";

type ReviewStage =
  | "finishing"
  | "preparing-questions"
  | "opening"
  | "question-empty"
  | "question-error";

interface ReadingReviewTransitionProps {
  readonly stage: ReviewStage;
  readonly bookTitle: string;
  readonly correctedCount: number;
  readonly hasPractice: boolean;
  readonly savingOnly?: boolean;
  readonly onRetry: () => void;
  readonly onSkip: () => void;
}

export function ReadingReviewOwl({ className }: { className: string }) {
  return (
    <Image
      alt=""
      className={className}
      src="/images/reading-review-owl.webp"
      width={840}
      height={560}
      loading="eager"
      unoptimized
    />
  );
}

export function ReadingReviewTransition({
  stage,
  bookTitle,
  correctedCount,
  hasPractice,
  savingOnly = false,
  onRetry,
  onSkip,
}: ReadingReviewTransitionProps) {
  const t = useTranslations("reading");
  const common = useTranslations("common");
  // Nếu đã chốt phiên nhưng không lấy được câu hỏi, vẫn cho phép vào báo cáo hoặc thử tải
  // lại phần đọc hiểu.
  const unavailable = stage === "question-empty" || stage === "question-error";
  const skipToReport = (
    <Button
      type="button"
      onClick={onSkip}
      size="touch"
      variant="quiet"
      className="rounded-full text-primary-hover"
      fullWidth={false}
    >
      {t("comprehension.skipToReport")}
    </Button>
  );
  const status =
    stage === "finishing"
      ? t("session.finishing")
      : stage === "opening"
        ? t("comprehension.loadingAria")
        : common("aiProgress.generatingQuestion");
  const steps = [
    { icon: BookOpen, label: t("reviewTransition.reading") },
    ...(hasPractice
      ? [
          {
            icon: Mic,
            label: correctedCount
              ? t("reviewTransition.corrected", {
                  count: correctedCount,
                })
              : t("reviewTransition.practice"),
          },
        ]
      : []),
    { icon: MessageCircleQuestion, label: t("reviewTransition.questions") },
  ];

  return (
    <section
      aria-busy={stage === "finishing"}
      aria-labelledby="reading-review-title"
      className={styles.scene}
      data-testid="reading-review-transition"
      data-stage={stage}
    >
      <div className={styles.content}>
        <div className={styles.art} aria-hidden="true">
          <Sparkle className={styles.sparkle} />
          <ReadingReviewOwl className={styles.owl} />
          <Sparkle className={styles.sparkle} />
        </div>
        <p className={styles.book}>
          <BookOpen aria-hidden="true" size={17} />
          <bdi dir="auto">{bookTitle}</bdi>
        </p>
        <h1 className={styles.title} id="reading-review-title">
          {unavailable
            ? t("comprehension.loadErrorTitle")
            : savingOnly
              ? t("session.finishing")
              : t("reviewTransition.title")}
        </h1>
        {unavailable ? (
          <>
            <p
              className={styles.hint}
              role={stage === "question-error" ? "alert" : "status"}
            >
              {stage === "question-empty"
                ? t("comprehension.insufficientSource")
                : t("comprehension.loadErrorDesc")}
            </p>
            <div className={styles.actions}>
              <Button
                onClick={onRetry}
                size="touch"
                className="rounded-full"
                fullWidth={false}
              >
                <RefreshCw aria-hidden="true" className="size-5" />
                {t("comprehension.retry")}
              </Button>
              {skipToReport}
              <ButtonLink
                href="/books"
                variant="quiet"
                size="touch"
                className="rounded-full"
                fullWidth={false}
              >
                <ArrowLeft
                  aria-hidden="true"
                  className="viread-rtl-flip size-5"
                />
                {t("session.backToLibrary")}
              </ButtonLink>
            </div>
          </>
        ) : (
          <>
            {!savingOnly && (
              <>
                <p className={styles.hint}>{t("reviewTransition.hint")}</p>
                <ol className={styles.steps}>
                  {steps.map(({ icon: Icon, label }, index) => {
                    const current = index === steps.length - 1;
                    return (
                      <li
                        key={index}
                        aria-current={current ? "step" : undefined}
                      >
                        <span className={styles.medal} aria-hidden="true">
                          <Icon strokeWidth={2.4} />
                          {!current && (
                            <Check className={styles.check} strokeWidth={3.5} />
                          )}
                        </span>
                        {label}
                      </li>
                    );
                  })}
                </ol>
              </>
            )}
            <div className={styles.progress}>
              <p className={styles.status} role="status" aria-atomic="true">
                <span className={styles.dots} aria-hidden="true">
                  <i />
                  <i />
                  <i />
                </span>
                <span className={savingOnly ? "sr-only" : undefined}>
                  {status}
                </span>
              </p>
              {stage !== "finishing" && skipToReport}
            </div>
          </>
        )}
      </div>
    </section>
  );
}
