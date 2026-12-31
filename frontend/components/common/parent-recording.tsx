"use client";

import { Mic, Square } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { Button } from "@/components/common/button";
import { useApiActorGeneration } from "@/hooks/use-api-actor-generation";
import { useTranslations } from "@/hooks/use-i18n";
import { getApiActorGeneration } from "@/lib/api/read-cache";

interface Draft {
  readonly blob: Blob;
  readonly durationMs: number;
  readonly url: string;
}

interface RecordingProps {
  readonly kind: "encouragement" | "narration";
  readonly scope: string;
  readonly alias?: string;
  readonly beforeRecord?: () => void;
  readonly onActiveChange?: (active: boolean) => void;
  readonly onConfirm: (
    clip: Pick<Draft, "blob" | "durationMs">,
    signal: AbortSignal,
  ) => Promise<void>;
}

// Only an explicit confirmation may pass a parent recording to the service.
// Remount even when the same account returns after sign-out.
export function ParentRecording(props: RecordingProps) {
  const actor = useApiActorGeneration();
  return (
    <DraftRecorder
      key={JSON.stringify([actor, props.kind, props.scope])}
      {...props}
      actor={actor}
    />
  );
}

function DraftRecorder({
  kind,
  alias,
  actor,
  onConfirm,
  beforeRecord,
  onActiveChange,
}: RecordingProps & { actor: number }) {
  const t = useTranslations("parent");
  const common = useTranslations("common");
  const note = kind === "encouragement";
  const [phase, setPhase] = useState<
    "idle" | "requesting" | "recording" | "review" | "sending"
  >("idle");
  const [error, setError] = useState<string | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const generation = useRef(0);
  const acquiring = useRef(false);
  const current = useRef<MediaRecorder | null>(null);
  const tracks = useRef<MediaStream | null>(null);
  const timer = useRef<number | null>(null);
  const url = useRef<string | null>(null);
  const pending = useRef<AbortController | null>(null);
  const preview = useRef<HTMLAudioElement | null>(null);
  const activeDraft = phase !== "idle";
  useEffect(() => {
    onActiveChange?.(activeDraft);
    return () => {
      if (activeDraft) onActiveChange?.(false);
    };
  }, [activeDraft, onActiveChange]);

  function releaseCapture() {
    if (timer.current !== null) window.clearTimeout(timer.current);
    timer.current = null;
    const recorder = current.current;
    current.current = null;
    if (recorder) {
      recorder.ondataavailable = recorder.onstop = recorder.onerror = null;
      if (recorder.state !== "inactive") {
        try {
          recorder.stop();
        } catch {
          /* The track may have ended. */
        }
      }
    }
    tracks.current?.getTracks().forEach((track) => track.stop());
    tracks.current = null;
    acquiring.current = false;
  }
  function releasePreview() {
    if (url.current) URL.revokeObjectURL(url.current);
    url.current = null;
  }
  useEffect(() => {
    const player = preview;
    function invalidate() {
      generation.current++;
      if (player.current && !player.current.paused) player.current.pause();
      pending.current?.abort();
      pending.current = null;
      releaseCapture();
      releasePreview();
    }
    const leave = () => {
      invalidate();
      setDraft(null);
      setError(null);
      setPhase("idle");
    };
    const onVisibility = () => {
      if (!document.hidden) return;
      if (current.current || acquiring.current) leave();
      else if (player.current && !player.current.paused) player.current.pause();
    };
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("pagehide", leave);
    document.addEventListener("viread:android-background", leave);
    return () => {
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("pagehide", leave);
      document.removeEventListener("viread:android-background", leave);
      invalidate();
    };
  }, []);

  function stop() {
    const recorder = current.current;
    if (recorder?.state === "recording") recorder.stop();
  }
  async function start() {
    if (
      document.hidden ||
      acquiring.current ||
      current.current ||
      url.current ||
      pending.current ||
      actor !== getApiActorGeneration()
    )
      return;
    setError(null);
    if (
      !navigator.mediaDevices?.getUserMedia ||
      typeof MediaRecorder === "undefined"
    ) {
      setError(t("passport.micUnsupported"));
      return;
    }
    beforeRecord?.();
    const id = ++generation.current;
    const active = () =>
      id === generation.current && actor === getApiActorGeneration();
    acquiring.current = true;
    setPhase("requesting");
    function fail() {
      if (!active()) return;
      releaseCapture();
      setPhase("idle");
      setError(t("passport.micDenied"));
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      if (!active()) {
        stream.getTracks().forEach((track) => track.stop());
        return;
      }
      tracks.current = stream;
      const mimeType = [
        "audio/webm;codecs=opus",
        "audio/webm",
        "audio/ogg;codecs=opus",
        "audio/mp4",
      ].find((x) => MediaRecorder.isTypeSupported?.(x));
      const recorder = mimeType
        ? new MediaRecorder(stream, {
            mimeType,
            ...(note ? { audioBitsPerSecond: 32000 } : {}),
          })
        : new MediaRecorder(stream);
      current.current = recorder;
      const startedAt = performance.now();
      const data: Blob[] = [];
      recorder.ondataavailable = (e) => {
        if (e.data.size) data.push(e.data);
      };
      recorder.onerror = fail;
      recorder.onstop = () => {
        if (!active() || current.current !== recorder) return;
        releaseCapture();
        const blob = new Blob(data, {
          type: recorder.mimeType || "audio/webm",
        });
        if (!blob.size || blob.size > (note ? 262144 : 2097152)) {
          setError(
            t(note ? "passport.clipTooLarge" : "passport.narrationSize"),
          );
          setPhase("idle");
          return;
        }
        const elapsed = Math.round(performance.now() - startedAt);
        const durationMs = note
          ? Math.min(10000, Math.max(500, elapsed))
          : elapsed;
        try {
          url.current = URL.createObjectURL(blob);
          setDraft({ blob, durationMs, url: url.current });
          setPhase("review");
        } catch {
          fail();
        }
      };
      recorder.start();
      setPhase("recording");
      if (note) timer.current = window.setTimeout(stop, 9500);
    } catch {
      fail();
    }
  }
  function discard() {
    if (pending.current) return;
    releasePreview();
    setDraft(null);
    setError(null);
    setPhase("idle");
  }
  async function send() {
    if (
      !draft ||
      draft.url !== url.current ||
      pending.current ||
      phase !== "review" ||
      actor !== getApiActorGeneration()
    )
      return;
    const controller = new AbortController();
    pending.current = controller;
    setPhase("sending");
    setError(null);
    if (preview.current && !preview.current.paused) preview.current.pause();
    try {
      await onConfirm(
        { blob: draft.blob, durationMs: draft.durationMs },
        controller.signal,
      );
      if (controller.signal.aborted) return;
      pending.current = null;
      discard();
    } catch {
      if (controller.signal.aborted) return;
      pending.current = null;
      setError(t("passport.uploadFailed"));
      setPhase("review");
    }
  }
  const sending = phase === "sending",
    recording = phase === "recording";
  return (
    <div className="flex min-w-0 max-w-full flex-wrap items-center gap-2">
      {draft ? (
        <>
          <p role="status" className="w-full text-sm text-muted">
            {sending
              ? common("aiProgress.uploading")
              : t("passport.previewLocal")}
          </p>
          <audio
            ref={preview}
            src={draft.url}
            controls
            className="h-10 w-full max-w-xs"
            data-testid="parent-voice-preview"
          >
            <track kind="captions" />
          </audio>
          <Button
            type="button"
            size="compact"
            variant="primary"
            disabled={sending}
            onClick={() => void send()}
          >
            {note
              ? t("passport.confirmSend", { alias: alias ?? "" })
              : t("passport.confirmNarration")}
          </Button>
          <Button
            type="button"
            size="compact"
            variant="secondary"
            disabled={sending}
            onClick={discard}
          >
            {t("passport.discardDraft")}
          </Button>
        </>
      ) : (
        <Button
          type="button"
          size="compact"
          data-testid={
            note
              ? "record-parent-encouragement-btn"
              : "record-parent-narration-btn"
          }
          disabled={phase === "requesting"}
          variant={recording ? "secondary" : "primary"}
          onClick={() => (recording ? stop() : void start())}
        >
          {recording ? (
            <Square aria-hidden="true" className="size-3.5" />
          ) : (
            <Mic aria-hidden="true" className="size-3.5" />
          )}
          {recording
            ? t("passport.stopRecordButton")
            : t(note ? "passport.recordButton" : "passport.recordNarration")}
        </Button>
      )}
      {error ? (
        <p role="alert" className="w-full text-xs font-semibold text-danger">
          {error}
        </p>
      ) : null}
    </div>
  );
}
