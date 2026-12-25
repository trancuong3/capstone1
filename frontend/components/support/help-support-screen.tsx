"use client";

import { ArrowLeft, BookOpenCheck, Bot, Send, ShieldCheck } from "lucide-react";
import Link from "next/link";
import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
} from "react";

import { openViReadAssistant } from "@/components/assistant/viread-assistant-widget";
import { Button } from "@/components/common/button";
import { StatusMessage } from "@/components/common/status-message";
import { useAuthService } from "@/hooks/use-auth-service";
import { useI18n } from "@/hooks/use-i18n";
import {
  createSupportService,
  SupportFeedbackError,
} from "@/lib/api/support-service";
import { VIREAD_SUPPORT_EMAIL } from "@/lib/config/contact";
import type { SupportFeedbackCategory } from "@/types/support";

type SupportErrorState =
  | { readonly kind: "required" }
  | { readonly kind: "length" }
  | { readonly kind: "email" }
  | { readonly kind: "submit"; readonly rawMessage?: string };

type FeedbackField = "subject" | "message" | "contactEmail";
type FeedbackFieldError = "required" | "length" | "email";
type FeedbackFieldErrors = Record<FeedbackField, FeedbackFieldError | null>;

const feedbackFields = ["subject", "message", "contactEmail"] as const;
const feedbackFieldIds: Record<FeedbackField, string> = {
  subject: "support-subject",
  message: "support-message",
  contactEmail: "support-contact-email",
};

function validateFeedbackFields(
  subject: string,
  message: string,
  contactEmail: string,
): FeedbackFieldErrors {
  const normalizedSubject = subject.trim();
  const normalizedMessage = message.trim();
  const normalizedEmail = contactEmail.trim().toLowerCase();
  return {
    subject: !normalizedSubject
      ? "required"
      : normalizedSubject.length > 120
        ? "length"
        : null,
    message: !normalizedMessage
      ? "required"
      : normalizedMessage.length > 5000
        ? "length"
        : null,
    contactEmail: !normalizedEmail
      ? "required"
      : normalizedEmail.length > 254 ||
          !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalizedEmail)
        ? "email"
        : null,
  };
}

const categoryValues: readonly SupportFeedbackCategory[] = [
  "technical_issue",
  "feature_feedback",
  "account_support",
  "how_to",
  "feature_request",
  "other",
];

const faqStructure = [
  { key: "account", items: ["1", "2", "3"] },
  { key: "children", items: ["1", "2"] },
  { key: "books", items: ["1", "2"] },
  { key: "reading", items: ["1", "2", "3"] },
] as const;

interface SupportFeedbackEditorProps {
  readonly category: SupportFeedbackCategory;
  readonly subject: string;
  readonly message: string;
  readonly contactEmail: string;
  readonly isSubmitting: boolean;
  readonly isSuccess: boolean;
  readonly errorMessage: string | null;
  readonly onCategoryChange: (value: SupportFeedbackCategory) => void;
  readonly onSubjectChange: (value: string) => void;
  readonly onMessageChange: (value: string) => void;
  readonly onContactEmailChange: (value: string) => void;
  readonly onBack: () => void;
  readonly onSubmit: (event: FormEvent<HTMLFormElement>) => void;
}

function SupportFeedbackEditor({
  category,
  subject,
  message,
  contactEmail,
  isSubmitting,
  isSuccess,
  errorMessage,
  onCategoryChange,
  onSubjectChange,
  onMessageChange,
  onContactEmailChange,
  onBack,
  onSubmit,
}: SupportFeedbackEditorProps) {
  const { t, formatNumber } = useI18n();
  const headingRef = useRef<HTMLHeadingElement>(null);
  const [touched, setTouched] = useState<
    Partial<Record<FeedbackField, boolean>>
  >({});
  const errors = validateFeedbackFields(subject, message, contactEmail);
  const revealField = (field: FeedbackField) =>
    setTouched((previous) => ({ ...previous, [field]: true }));
  const visibleError = (field: FeedbackField) =>
    touched[field] ? errors[field] : null;
  const fieldLabel = (field: FeedbackField) =>
    t(
      `parent.support.${field === "contactEmail" ? "contactEmailLabel" : field === "subject" ? "subjectLabel" : "messageLabel"}`,
    );
  const fieldErrorMessage = (field: FeedbackField) => {
    const error = visibleError(field);
    if (error === "required")
      return t("validation.required", { field: fieldLabel(field) });
    if (error === "length") return t("validation.supportLengthExceeded");
    if (error === "email") return t("validation.supportContactEmailInvalid");
    return null;
  };
  const fieldError = (field: FeedbackField) => {
    const message = fieldErrorMessage(field);
    return message ? (
      <p
        className="text-xs font-semibold text-red-700"
        id={`${feedbackFieldIds[field]}-error`}
      >
        {message}
      </p>
    ) : null;
  };
  const fieldValidationProps = (field: FeedbackField) => ({
    "aria-invalid": visibleError(field) ? true : undefined,
    "aria-describedby": visibleError(field)
      ? `${feedbackFieldIds[field]}-error`
      : undefined,
    onBlur: () => revealField(field),
  });
  const handleEditorSubmit = (event: FormEvent<HTMLFormElement>) => {
    const firstInvalid = feedbackFields.find((field) => errors[field]);
    if (firstInvalid) {
      setTouched({ subject: true, message: true, contactEmail: true });
      event.currentTarget
        .querySelector<HTMLElement>(`#${feedbackFieldIds[firstInvalid]}`)
        ?.focus();
    } else {
      setTouched({});
    }
    onSubmit(event);
  };

  useLayoutEffect(() => {
    window.scrollTo?.({ top: 0, behavior: "instant" });
    headingRef.current?.focus({ preventScroll: true });
  }, []);

  return (
    <section className="figma-form-page mx-auto flex w-full max-w-[1120px] flex-col gap-4 pb-2 sm:pb-0">
      <Button
        className="min-h-11 self-start max-sm:rounded-full max-sm:border max-sm:border-border sm:min-h-14 sm:max-w-60"
        fullWidth={false}
        onClick={onBack}
        variant="quiet"
      >
        <ArrowLeft aria-hidden="true" className="size-4 viread-rtl-flip" />
        {t("common.actions.back")}
      </Button>

      <header className="flex flex-col gap-1.5 sm:gap-2">
        <h1
          className="book-title text-heading leading-tight text-ink outline-none"
          ref={headingRef}
          tabIndex={-1}
        >
          {t("parent.support.feedbackTitle")}
        </h1>
        <p className="text-sm leading-relaxed text-muted sm:text-body">
          {t("parent.support.feedbackDescription")}
        </p>
      </header>

      {isSuccess ? (
        <StatusMessage tone="success">
          {t("parent.support.sentSuccessDetail")}
        </StatusMessage>
      ) : null}
      {errorMessage ? (
        <StatusMessage tone="error">{errorMessage}</StatusMessage>
      ) : null}

      <div className="flex flex-col gap-4 rounded-3xl border border-border bg-white p-4 sm:rounded-card sm:px-8 sm:py-6">
        <form
          className="flex flex-col gap-4 sm:grid sm:grid-cols-2"
          noValidate
          onSubmit={handleEditorSubmit}
        >
          <div className="flex min-h-[72px] min-w-0 flex-col gap-1 rounded-control border border-border bg-white px-4 py-3">
            <label
              className="text-label font-semibold text-muted"
              htmlFor="support-category"
            >
              {t("parent.support.categoryLabel")}
            </label>
            <select
              className="min-h-11 w-full min-w-0 flex-1 bg-transparent text-start text-body text-ink outline-none focus-visible:outline-2 focus-visible:outline-primary"
              id="support-category"
              onChange={(event) =>
                onCategoryChange(event.target.value as SupportFeedbackCategory)
              }
              value={category}
            >
              {categoryValues.map((value) => (
                <option key={value} value={value}>
                  {t(`parent.support.categories.${value}`)}
                </option>
              ))}
            </select>
          </div>

          <div className="flex min-h-[72px] min-w-0 flex-col gap-1 rounded-control border border-border bg-white px-4 py-3">
            <label
              className="text-label font-semibold text-muted"
              htmlFor="support-subject"
            >
              {t("parent.support.subjectLabel")}
            </label>
            <input
              className="min-h-11 w-full min-w-0 flex-1 bg-transparent text-start text-body text-ink outline-none focus-visible:outline-2 focus-visible:outline-primary"
              id="support-subject"
              {...fieldValidationProps("subject")}
              maxLength={120}
              onChange={(event) => onSubjectChange(event.target.value)}
              required
              value={subject}
            />
            {fieldError("subject")}
            <span className="text-end text-xs text-muted tabular-nums">
              {t("parent.support.charCount", {
                count: formatNumber(subject.length),
                max: formatNumber(120),
              })}
            </span>
          </div>

          <div className="flex flex-col gap-1 rounded-control border border-border bg-white px-4 py-3 sm:col-span-2">
            <label
              className="text-label font-semibold text-muted"
              htmlFor="support-message"
            >
              {t("parent.support.messageLabel")}
            </label>
            <textarea
              className="min-h-36 resize-y bg-transparent text-start text-body leading-6 text-ink outline-none focus-visible:outline-2 focus-visible:outline-primary"
              id="support-message"
              {...fieldValidationProps("message")}
              maxLength={5000}
              onChange={(event) => onMessageChange(event.target.value)}
              placeholder={t("parent.support.messagePlaceholder")}
              required
              rows={6}
              value={message}
            />
            {fieldError("message")}
            <span className="text-end text-xs text-muted tabular-nums">
              {t("parent.support.charCount", {
                count: formatNumber(message.length),
                max: formatNumber(5000),
              })}
            </span>
          </div>

          <div className="flex min-h-[72px] min-w-0 flex-col gap-1 rounded-control border border-border bg-white px-4 py-3 sm:col-span-2">
            <label
              className="text-label font-semibold text-muted"
              htmlFor="support-contact-email"
            >
              {t("parent.support.contactEmailLabel")}
            </label>
            <input
              autoComplete="email"
              className="min-h-11 w-full min-w-0 flex-1 bg-transparent text-start text-body text-ink outline-none focus-visible:outline-2 focus-visible:outline-primary"
              id="support-contact-email"
              {...fieldValidationProps("contactEmail")}
              maxLength={254}
              onChange={(event) => onContactEmailChange(event.target.value)}
              required
              type="email"
              value={contactEmail}
            />
            {fieldError("contactEmail")}
          </div>

          <Button
            className="sm:col-span-2 sm:w-auto sm:self-start sm:px-8"
            disabled={isSubmitting}
            isLoading={isSubmitting}
            type="submit"
          >
            <Send aria-hidden="true" className="size-5 viread-rtl-flip" />
            {t("parent.support.submitFeedback")}
          </Button>
        </form>

        <Button className="sm:max-w-60" onClick={onBack} variant="quiet">
          {t("common.actions.cancel")}
        </Button>

        <p className="flex items-start gap-2 text-xs leading-5 text-muted">
          <ShieldCheck aria-hidden="true" className="mt-0.5 size-4 shrink-0" />
          {t("parent.support.privacyNote")}
        </p>
      </div>
    </section>
  );
}

export function HelpSupportScreen() {
  const { t } = useI18n();
  const authService = useAuthService();
  const supportService = useMemo(() => createSupportService(), []);
  const [category, setCategory] =
    useState<SupportFeedbackCategory>("technical_issue");
  const [subject, setSubject] = useState("");
  const [message, setMessage] = useState("");
  const [contactEmail, setContactEmail] = useState("");
  const [hasEditedEmail, setHasEditedEmail] = useState(false);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [showFeedbackEditor, setShowFeedbackEditor] = useState(false);
  const [errorState, setErrorState] = useState<SupportErrorState | null>(null);
  const [isSuccess, setIsSuccess] = useState(false);

  useEffect(() => {
    let active = true;
    void authService
      .getCurrentUser()
      .then((user) => {
        if (active && !hasEditedEmail && user?.email) {
          setContactEmail(user.email);
        }
      })
      .catch(() => {
        // Email remains editable if Auth lookup is temporarily unavailable.
      });

    return () => {
      active = false;
    };
  }, [authService, hasEditedEmail]);

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (isSubmitting) return;

    setErrorState(null);
    setIsSuccess(false);

    const normalizedSubject = subject.trim();
    const normalizedMessage = message.trim();
    const normalizedEmail = contactEmail.trim().toLowerCase();

    // The submit boundary shares the same validation as inline field help.
    // Never rely on browser maxlength or blur alone to reject invalid input.
    const errors = validateFeedbackFields(subject, message, contactEmail);
    const invalid = (["required", "length", "email"] as const).find((kind) =>
      feedbackFields.some((field) => errors[field] === kind),
    );
    if (invalid) {
      setErrorState({ kind: invalid });
      return;
    }

    setIsSubmitting(true);
    try {
      await supportService.submitFeedback({
        category,
        subject: normalizedSubject,
        message: normalizedMessage,
        contact_email: normalizedEmail,
      });
      setSubject("");
      setMessage("");
      setIsSuccess(true);
    } catch (error) {
      setErrorState({
        kind: "submit",
        rawMessage:
          error instanceof SupportFeedbackError ? error.message : undefined,
      });
    } finally {
      setIsSubmitting(false);
    }
  }

  const errorMessage =
    errorState?.kind === "required"
      ? t("validation.supportRequiredFields")
      : errorState?.kind === "length"
        ? t("validation.supportLengthExceeded")
        : errorState?.kind === "email"
          ? t("validation.supportContactEmailInvalid")
          : errorState?.kind === "submit"
            ? (errorState.rawMessage ?? t("parent.support.submitError"))
            : null;

  if (showFeedbackEditor) {
    return (
      <SupportFeedbackEditor
        category={category}
        contactEmail={contactEmail}
        errorMessage={errorMessage}
        isSubmitting={isSubmitting}
        isSuccess={isSuccess}
        message={message}
        onBack={() => setShowFeedbackEditor(false)}
        onCategoryChange={setCategory}
        onContactEmailChange={(value) => {
          setHasEditedEmail(true);
          setContactEmail(value);
        }}
        onMessageChange={setMessage}
        onSubjectChange={setSubject}
        onSubmit={(event) => void handleSubmit(event)}
        subject={subject}
      />
    );
  }

  return (
    <section className="support-sheet mx-auto flex w-full max-w-[1120px] flex-col gap-5 pb-2 sm:gap-4 sm:pb-0">
      <header className="flex flex-col gap-2 sm:border-b sm:border-border sm:pb-5">
        <span className="inline-flex w-fit items-center rounded-full bg-sky px-3 py-1 text-xs font-extrabold tracking-wide text-primary sm:hidden">
          {t("common.brand.name")}
        </span>
        <h1 className="book-title text-heading leading-tight text-ink sm:mt-1 sm:text-3xl lg:text-[40px]">
          {t("parent.support.title")}
        </h1>
        <p className="max-w-2xl text-sm leading-relaxed text-muted sm:mt-1 sm:text-body sm:leading-6">
          {t("parent.support.description")}
        </p>
      </header>

      <section
        aria-labelledby="support-quick-guide-heading"
        className="flex flex-col gap-4 rounded-card border border-border bg-white p-4 sm:px-8 sm:py-6"
        id="user-guide"
      >
        <div className="flex items-start gap-3">
          <span
            aria-hidden="true"
            className="flex size-10 shrink-0 items-center justify-center rounded-full bg-sky text-primary"
          >
            <BookOpenCheck className="size-5" />
          </span>
          <div>
            <h2
              className="text-xl font-extrabold text-ink sm:text-2xl"
              id="support-quick-guide-heading"
            >
              {t("navigation.guide.title")}
            </h2>
            <p className="text-sm text-muted">
              {t("navigation.guide.subtitle")}
            </p>
          </div>
        </div>

        <ol className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
          {(
            [
              { key: "1", href: "/children" },
              { key: "2", href: "/my-books" },
              { key: "3", href: "/device-permissions/check" },
              { key: "4", href: "/reports/difficult-words" },
              { key: "5", href: "/reading-management" },
            ] as const
          ).map((step) => (
            <li
              className="flex flex-col justify-between gap-2.5 rounded-control border border-border bg-canvas/60 p-3.5"
              key={step.key}
            >
              <div>
                <p className="text-sm font-extrabold text-ink">
                  {t(`navigation.guide.steps.${step.key}.title`)}
                </p>
                <p className="mt-1 text-xs leading-5 text-muted">
                  {t(`navigation.guide.steps.${step.key}.body`)}
                </p>
              </div>
              <Link
                className="inline-flex min-h-11 self-start items-center rounded-control border border-primary/30 bg-white px-3 text-xs font-bold text-primary transition-colors hover:bg-sky"
                href={step.href}
              >
                {t(`navigation.guide.steps.${step.key}.action`)}
              </Link>
            </li>
          ))}
        </ol>
      </section>

      <section
        aria-labelledby="support-faq-heading"
        className="order-2 flex flex-col gap-3 sm:order-1 sm:gap-4 sm:rounded-card sm:border sm:border-border sm:bg-white sm:px-8 sm:py-6"
      >
        <div>
          <h2
            className="text-lg font-extrabold text-ink sm:text-2xl"
            id="support-faq-heading"
          >
            {t("parent.support.faqHeading")}
          </h2>
          <p className="mt-0.5 text-sm text-muted sm:mt-0">
            {t("parent.support.faqSubtitle")}
          </p>
        </div>

        {faqStructure.map((group) => (
          <div
            className="flex flex-col gap-1 rounded-3xl border border-border bg-white p-4 sm:gap-2 sm:rounded-none sm:border-0 sm:bg-transparent sm:p-0"
            key={group.key}
          >
            <h3 className="pb-1 text-base font-extrabold text-ink sm:pb-0 sm:text-xl">
              {t(`parent.support.faq.${group.key}.title`)}
            </h3>
            <div className="flex flex-col max-sm:divide-y max-sm:divide-border/70 sm:gap-1">
              {group.items.map((itemKey) => (
                <details className="group py-1" key={itemKey}>
                  <summary className="flex min-h-11 cursor-pointer list-none items-center justify-between gap-3 rounded-control py-2 text-start text-sm font-semibold text-ink outline-none marker:hidden hover:text-primary focus-visible:ring-2 focus-visible:ring-primary sm:text-body sm:font-normal [&::-webkit-details-marker]:hidden">
                    <span>
                      {t(`parent.support.faq.${group.key}.q${itemKey}`)}
                    </span>
                    <span
                      aria-hidden="true"
                      className="shrink-0 text-lg font-bold text-primary transition-transform group-open:rotate-45 sm:font-normal"
                    >
                      +
                    </span>
                  </summary>
                  <p className="pb-2.5 pt-1 text-sm leading-6 text-muted sm:pb-2">
                    {t(`parent.support.faq.${group.key}.a${itemKey}`)}
                  </p>
                </details>
              ))}
            </div>
          </div>
        ))}
      </section>

      <section
        aria-labelledby="support-contact-heading"
        className="order-1 flex flex-col gap-4 sm:order-2"
      >
        <div className="flex w-full flex-col gap-3 overflow-hidden rounded-3xl border border-border bg-gradient-to-br from-sky/60 via-cream to-white p-4 sm:gap-4 sm:rounded-card sm:bg-none sm:bg-white sm:p-6">
          <h2
            className="text-lg font-extrabold text-ink sm:text-2xl"
            id="support-contact-heading"
          >
            {t("parent.support.contactHeading")}
          </h2>
          <p className="text-sm leading-relaxed text-muted sm:hidden">
            {t("parent.support.subtitle")}
          </p>
          <a
            className="inline-flex min-h-11 w-fit max-w-full items-center gap-2 rounded-control px-1 font-bold text-primary underline-offset-4 hover:underline focus-visible:outline-3 focus-visible:outline-offset-3 focus-visible:outline-primary sm:gap-3 sm:px-0"
            href={"mailto:" + VIREAD_SUPPORT_EMAIL}
          >
            <span className="break-all">{VIREAD_SUPPORT_EMAIL}</span>
          </a>
          <div className="mt-2 flex flex-wrap gap-2">
            <Button
              className="sm:max-w-72"
              onClick={() => setShowFeedbackEditor(true)}
              variant="primary"
            >
              {t("parent.support.openFeedbackButton")}
            </Button>
            <Button
              className="sm:max-w-72"
              onClick={() => openViReadAssistant()}
              variant="outline"
            >
              <Bot aria-hidden="true" className="size-4" />
              {t("common.assistant.openFromSupport")}
            </Button>
          </div>
        </div>
      </section>
    </section>
  );
}
