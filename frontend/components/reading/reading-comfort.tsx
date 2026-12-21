"use client";

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type RefObject,
} from "react";
import { createPortal } from "react-dom";
import {
  Camera,
  CameraOff,
  RotateCcw,
  Glasses,
  Type,
  X,
  AudioLines,
  Check,
} from "lucide-react";

import { lockBodyScroll, unlockBodyScroll } from "@/components/common/modal";
import { useTranslations } from "@/hooks/use-i18n";
import { useApiActorGeneration } from "@/hooks/use-api-actor-generation";
import { getApiActorGeneration } from "@/lib/api/read-cache";
import { leaveComfortNote, type ReaderScope } from "@/lib/reading/comfort-note";
import type {
  CameraStep,
  CameraFailure,
} from "@/lib/reading-lab/comfort-camera";

type Status = CameraStep | CameraFailure | "off";
export interface ComfortProps {
  scope: ReaderScope;
  /** Active camera status lives outside the small toolbar, never on top of the story. */
  outlet: RefObject<HTMLDivElement | null>;
  cameraBusy?: boolean;
  cameraChecking?: boolean;
  humEnabled?: boolean;
  /** Restore the prior display choice without changing the reading position. */
  enlarge: () => () => void;
  canEnlarge: boolean;
  onHumChange?: (enabled: boolean) => void;
}

const action =
  "inline-flex min-h-11 min-w-11 shrink-0 items-center justify-center gap-1.5 rounded-2xl px-3 text-sm font-bold focus-visible:outline-3 focus-visible:outline-primary disabled:opacity-50";
const isError = (step: Status) =>
  ["unsupported", "slow", "denied", "unavailable", "hidden", "frozen"].includes(
    step,
  );
const isHint = (step: Status) =>
  step === "near" ||
  step === "tilted" ||
  step === "lowered" ||
  step === "narrow";

export function ReadingComfort(props: ComfortProps) {
  const generation = useApiActorGeneration();
  const { ownerId, childId } = props.scope;
  if (!ownerId || !childId) return null;
  return (
    <SessionComfort
      key={JSON.stringify([ownerId, childId, generation, props.cameraBusy])}
      {...props}
      generation={generation}
    />
  );
}

function SessionComfort({
  scope,
  outlet,
  cameraBusy,
  cameraChecking,
  humEnabled: hum = false,
  enlarge,
  canEnlarge,
  onHumChange,
  generation,
}: ComfortProps & { generation: number }) {
  const t = useTranslations("reading");
  const tc = useTranslations("common");
  const dialog = useRef<HTMLDialogElement>(null);
  const opener = useRef<HTMLButtonElement>(null);
  const video = useRef<HTMLVideoElement>(null);
  const disposer = useRef<(() => void) | null>(null);
  const [open, setOpen] = useState(false);
  const [host, setHost] = useState<HTMLDivElement | null>(null);
  const [adult, setAdult] = useState(false);
  const [child, setChild] = useState(false);
  const [auto, setAuto] = useState(false);
  const [step, setStep] = useState<Status>("off");
  const [larger, setLarger] = useState(false);
  const restore = useRef<(() => void) | null>(null);
  const [leftNote, setLeftNote] = useState(false);
  const latest = useRef({ canEnlarge, enlarge });
  useLayoutEffect(() => {
    latest.current = { canEnlarge, enlarge };
  }, [canEnlarge, enlarge]);
  const close = useCallback(() => {
    setOpen(false);
    setAdult(false);
    setChild(false);
    setAuto(false);
  }, []);
  const stop = useCallback((reason: Status = "off") => {
    disposer.current?.();
    disposer.current = null;
    // The child can keep the larger print or undo it even after the camera
    // stops. The undo only holds a display preference for this reader.
    setStep(reason);
    setLeftNote(false);
  }, []);
  useLayoutEffect(() => {
    if (!open) return;
    const el = dialog.current!;
    const trigger = opener.current;
    el.showModal();
    lockBodyScroll();
    const leave = () => {
      if (document.hidden) close();
    };
    document.addEventListener("visibilitychange", leave);
    document.addEventListener("viread:android-background", close);
    return () => {
      document.removeEventListener("visibilitychange", leave);
      document.removeEventListener("viread:android-background", close);
      el.close();
      unlockBodyScroll();
      if (trigger?.isConnected) trigger.focus({ preventScroll: true });
    };
  }, [open, close]);
  useLayoutEffect(
    () => () => {
      disposer.current?.();
      disposer.current = null;
    },
    [],
  );

  function begin() {
    if (
      !adult ||
      !child ||
      cameraBusy ||
      cameraChecking ||
      disposer.current ||
      document.hidden ||
      !video.current
    )
      return;
    const element = video.current;
    const automatic = auto;
    close();
    setHost(outlet.current);
    setStep("loading");
    let stopped = false,
      enlarged = false;
    let release: (() => void) | undefined;
    const active = () =>
      !stopped && generation === getApiActorGeneration() && !document.hidden;
    const hidden = () => stop("hidden");
    const visibility = () => {
      if (document.hidden) hidden();
    };
    // Also cover the small gap while the camera code itself is being loaded.
    document.addEventListener("visibilitychange", visibility);
    document.addEventListener("viread:android-background", hidden);
    window.addEventListener("pagehide", hidden);
    disposer.current = () => {
      stopped = true;
      document.removeEventListener("visibilitychange", visibility);
      document.removeEventListener("viread:android-background", hidden);
      window.removeEventListener("pagehide", hidden);
      release?.();
    };
    void import("@/lib/reading-lab/comfort-camera")
      .then(({ startComfortCamera }) => {
        if (!active()) return;
        release = startComfortCamera(
          element,
          {
            update(next) {
              if (!active()) return;
              setStep(next);
              if (!isHint(next)) setLeftNote(false);
              // Moving back can resolve a hint before the reader has time
              // to undo. Retain undo until a manual size or mode change.
              if (restore.current && latest.current.canEnlarge) {
                restore.current = null;
                setLarger(false);
              }
              if (
                automatic &&
                !enlarged &&
                (next === "near" || next === "narrow")
              ) {
                enlarged = true;
                if (latest.current.canEnlarge) {
                  restore.current = latest.current.enlarge();
                  setLarger(true);
                }
              }
            },
            repeated(reason) {
              if (!active()) return;
              leaveComfortNote(scope, reason, generation);
              setLeftNote(true);
            },
            ended(reason) {
              if (!stopped) stop(reason);
            },
          },
          "reader",
        );
      })
      .catch(() => {
        if (!stopped) stop("unavailable");
      });
  }
  useEffect(() => {
    if (step !== "untracked") return;
    // The camera is already released. Leave the book and focus untouched.
    const timer = window.setTimeout(() => {
      setStep((now) => (now === "untracked" ? "off" : now));
    }, 6_000);
    return () => window.clearTimeout(timer);
  }, [step]);
  const failed = isError(step);
  const watching = step !== "off" && step !== "untracked" && !failed;
  // Keep the camera switch visible, but never show live classification,
  // tracking gaps or cooldowns in the child's book. The lab owns those.
  const setup =
    step === "loading" || step === "starting" || step === "permission";
  const showMessage = failed || setup || isHint(step) || step === "untracked";
  const statusKey = failed
    ? step === "denied" || step === "hidden"
      ? step
      : "unavailable"
    : step === "loading" || step === "starting"
      ? "loading"
      : step;
  const title = watching ? t("comfort.stop") : t("comfort.open");
  return (
    <>
      <button
        type="button"
        ref={opener}
        aria-label={title}
        title={title}
        aria-haspopup={watching ? undefined : "dialog"}
        className={`inline-flex min-h-11 min-w-11 shrink-0 items-center justify-center gap-1 rounded-control px-1.5 text-sm font-bold focus-visible:outline-3 focus-visible:outline-primary ${watching ? "bg-teal-800 text-white" : "text-primary-hover hover:bg-sky"}`}
        onClick={() => {
          if (watching) stop();
          else {
            stop();
            setOpen(true);
          }
        }}
      >
        {watching ? (
          <CameraOff aria-hidden="true" className="size-5" />
        ) : (
          <Glasses aria-hidden="true" className="size-5" />
        )}
        <span className="hidden lg:inline">
          {watching ? t("comfort.stop") : t("comfort.short")}
        </span>
        {watching ? (
          <span className="lg:hidden">{t("comfort.off")}</span>
        ) : null}
        {hum ? (
          <AudioLines aria-label={t("comfort.hum")} className="size-4" />
        ) : null}
      </button>
      {larger && !canEnlarge ? (
        <button
          type="button"
          className={action + " bg-sky px-1.5 text-primary-hover"}
          aria-label={t("comfort.undo")}
          title={t("comfort.undo")}
          onClick={() => {
            restore.current?.();
            restore.current = null;
            setLarger(false);
            opener.current?.focus({ preventScroll: true });
          }}
        >
          <RotateCcw aria-hidden="true" className="size-4" />
          <span className="hidden lg:inline">{t("comfort.undo")}</span>
        </button>
      ) : null}
      <video
        ref={video}
        muted
        playsInline
        aria-hidden="true"
        className="pointer-events-none absolute size-px opacity-0"
      />
      {showMessage && host
        ? createPortal(
            <div
              data-testid="comfort-status"
              className={`flex min-h-14 w-full min-w-0 flex-wrap items-center gap-2 rounded-2xl border px-2.5 py-1 text-sm font-semibold ${isHint(step) ? "border-amber-300 bg-amber-50 text-amber-950" : "border-teal-200 bg-teal-50 text-teal-950"}`}
            >
              {watching ? (
                <Camera aria-hidden="true" className="size-5 shrink-0" />
              ) : null}
              <span role="status" className="min-w-0 flex-1 basis-32 leading-5">
                {t(`comfort.${statusKey}`)}
                {larger && !canEnlarge && isHint(step)
                  ? " " + t("comfort.larger")
                  : ""}
                {leftNote && isHint(step) ? " " + t("comfort.sent") : ""}
              </span>
              {canEnlarge &&
              (step === "near" || step === "narrow" || failed) ? (
                <button
                  type="button"
                  className={action + " bg-white text-primary-hover"}
                  onClick={() => {
                    restore.current = enlarge();
                    setLarger(true);
                    opener.current?.focus({ preventScroll: true });
                  }}
                >
                  <Type aria-hidden="true" className="size-4" />
                  {t("comfort.bigger")}
                </button>
              ) : null}
              {failed ? (
                <button
                  type="button"
                  className={action + " text-teal-950 hover:bg-white"}
                  onClick={() => {
                    stop();
                    opener.current?.focus({ preventScroll: true });
                  }}
                  aria-label={tc("actions.close")}
                >
                  <X className="size-5" aria-hidden="true" />
                </button>
              ) : null}
            </div>,
            host,
          )
        : null}
      {open ? (
        <dialog
          ref={dialog}
          aria-label={t("comfort.open")}
          onKeyDown={(event) => event.stopPropagation()}
          onCancel={(event) => {
            event.preventDefault();
            event.stopPropagation();
            close();
          }}
          className="m-auto max-h-[92dvh] w-[min(94vw,28rem)] overflow-y-auto overscroll-contain rounded-3xl border border-border bg-white p-4 text-ink shadow-xl backdrop:bg-ink/45 sm:p-6"
        >
          <header className="mb-3 flex items-center justify-between gap-2">
            <h2 className="flex items-center gap-2 text-xl font-extrabold">
              <Glasses className="size-6 text-primary" aria-hidden="true" />
              {t("comfort.open")}
            </h2>
            <button
              type="button"
              className={action + " hover:bg-sky"}
              onClick={close}
              aria-label={tc("actions.close")}
            >
              <X aria-hidden="true" className="size-5" />
            </button>
          </header>
          <button
            type="button"
            disabled={!canEnlarge}
            onClick={() => {
              close();
              restore.current = enlarge();
              setLarger(true);
            }}
            className={
              action +
              " w-full justify-start rounded-2xl bg-sky px-4 py-3 text-base text-primary-hover"
            }
          >
            <Type className="size-5" aria-hidden="true" />
            {canEnlarge ? t("comfort.enlarge") : t("comfort.largest")}
          </button>
          {onHumChange ? (
            <label className="mt-2 flex min-h-12 cursor-pointer items-center gap-3 rounded-2xl border border-border px-3 py-2 text-sm">
              <AudioLines
                className="size-5 shrink-0 text-primary"
                aria-hidden="true"
              />
              <span className="flex-1">
                <b className="block">{t("comfort.hum")}</b>
                <span className="text-xs leading-4 text-muted">
                  {t("comfort.humHelp")}
                </span>
              </span>
              <input
                type="checkbox"
                className="size-5 shrink-0 accent-primary"
                checked={hum}
                onChange={(e) => onHumChange(e.currentTarget.checked)}
              />
            </label>
          ) : null}
          <div className="mt-4 rounded-2xl border border-teal-200 bg-teal-50/60 p-3 text-sm leading-5 text-teal-950">
            <h3 className="flex items-center gap-2 font-extrabold">
              <Camera className="size-5 shrink-0" aria-hidden="true" />
              {t("comfort.camera")}
            </h3>
            {cameraChecking || cameraBusy ? (
              <p className="mt-2" role="status">
                {t(cameraChecking ? "comfort.loading" : "comfort.busy")}
              </p>
            ) : (
              <>
                <p className="mt-2">{t("comfort.privacy")}</p>
                <p className="mt-1.5">{t("comfort.notice")}</p>
                <div className="mt-2 border-t border-teal-200">
                  {(
                    [
                      ["adult", adult, setAdult],
                      ["child", child, setChild],
                      ["auto", auto, setAuto],
                    ] as const
                  ).map(([label, checked, change]) => (
                    <label
                      key={label}
                      className="flex min-h-11 cursor-pointer items-center gap-2 py-1.5 font-semibold"
                    >
                      <input
                        type="checkbox"
                        className="size-5 shrink-0 accent-teal-800"
                        checked={checked}
                        onChange={(e) => change(e.currentTarget.checked)}
                      />
                      {t(`comfort.${label}`)}
                    </label>
                  ))}
                </div>
                <button
                  type="button"
                  className={
                    action +
                    " mt-1 w-full bg-teal-800 text-white hover:bg-teal-900"
                  }
                  disabled={!adult || !child}
                  onClick={begin}
                >
                  {adult && child ? (
                    <Check aria-hidden="true" className="size-5" />
                  ) : null}
                  {t("comfort.start")}
                </button>
              </>
            )}
          </div>
        </dialog>
      ) : null}
    </>
  );
}
