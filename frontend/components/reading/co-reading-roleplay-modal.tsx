"use client";

import React, { useCallback, useEffect, useMemo, useState } from "react";
import { ParentRecording } from "@/components/common/parent-recording";
import { useApiActorGeneration } from "@/hooks/use-api-actor-generation";

import { fetchAuthenticatedBlobUrl } from "@/lib/api/api-client";
import {
  type CoReadingService,
  type DialogueTurnDTO,
  type NarrationMetaDTO,
  type ParseScriptResponseDTO,
  createCoReadingService,
} from "@/lib/api/co-reading-service";
import {
  getEffectiveVoiceId,
  subscribeVoiceLock,
} from "@/lib/reading/session-voice-lock";
import { subscribeSpeechPreferences } from "@/lib/reading/speech-preferences";

// ---------------------------------------------------------------------------
// Props
// ---------------------------------------------------------------------------

export interface CoReadingRolePlayModalProps {
  childId: string;
  bookId?: string;
  pageId?: string;
  pageText?: string;
  teacherVoiceId?: string;
  allowParentRecording?: boolean;
  onClose?: () => void;
  /** Override for testing */
  service?: CoReadingService;
}

// ---------------------------------------------------------------------------
// Sub-components
// ---------------------------------------------------------------------------

function TurnBadge({ owner }: { owner: "AI_OR_PARENT" | "CHILD" }) {
  if (owner === "CHILD") {
    return (
      <span className="inline-block rounded-full bg-amber-100 px-2 py-0.5 text-xs font-semibold text-amber-800">
        🧒 Lượt Con
      </span>
    );
  }
  return (
    <span className="inline-block rounded-full bg-sky-100 px-2 py-0.5 text-xs font-semibold text-sky-800">
      📖 Ba Mẹ / AI Đọc
    </span>
  );
}

function RoleBadge({ role }: { role: string }) {
  const map: Record<string, string> = {
    NARRATOR: "🎙 Người Dẫn",
    CHARACTER_A: "🌸 Nhân Vật A",
    CHARACTER_B: "🌿 Nhân Vật B",
  };
  return (
    <span className="rounded bg-gray-100 px-1.5 py-0.5 text-xs text-gray-600">
      {map[role] ?? role}
    </span>
  );
}

function TurnCard({ turn }: { turn: DialogueTurnDTO }) {
  const isChild = turn.turn_owner === "CHILD";
  return (
    <div
      className={`rounded-xl border p-3 ${
        isChild ? "border-amber-200 bg-amber-50" : "border-sky-100 bg-sky-50"
      }`}
      data-testid={`turn-card-${turn.index}`}
    >
      <div className="mb-1 flex items-center gap-2">
        <TurnBadge owner={turn.turn_owner} />
        <RoleBadge role={turn.role} />
        <span className="text-xs text-gray-500">{turn.speaker_label}</span>
      </div>
      <p className="text-sm leading-relaxed text-gray-800">{turn.text}</p>
      {isChild && turn.coaching_prompt_vi && (
        <p className="mt-1.5 text-xs font-medium text-amber-700">
          💬 {turn.coaching_prompt_vi}
        </p>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Narration recorder (parent-side)
// ---------------------------------------------------------------------------

interface NarrationRecorderProps {
  bookId: string;
  pageId: string;
  existingMeta: NarrationMetaDTO | null;
  service: CoReadingService;
  onUpdated: (meta: NarrationMetaDTO | null) => void;
}

function NarrationRecorder({
  bookId,
  pageId,
  existingMeta,
  service,
  onUpdated,
}: NarrationRecorderProps) {
  const [saving, setSaving] = useState(false);
  const [hasLocalRecording, setHasLocalRecording] = useState(false);
  const savedPlayer = React.useRef<HTMLAudioElement | null>(null);
  const [blobUrl, setBlobUrl] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  // Stream private audio if already recorded
  useEffect(() => {
    if (!existingMeta?.audio_endpoint) return;
    let cancelled = false;
    let mediaUrl: string | undefined;
    fetchAuthenticatedBlobUrl(existingMeta.audio_endpoint)
      .then((url) => {
        if (cancelled) URL.revokeObjectURL(url);
        else {
          mediaUrl = url;
          setBlobUrl(url);
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
      if (mediaUrl) URL.revokeObjectURL(mediaUrl);
    };
  }, [
    existingMeta?.audio_endpoint,
    existingMeta?.id,
    existingMeta?.updated_at,
  ]);

  const deleteNarration = useCallback(async () => {
    setSaving(true);
    setError(null);
    try {
      await service.deleteNarration(bookId, pageId);
      setBlobUrl(null);
      onUpdated(null);
    } catch {
      setError("Không thể xóa. Vui lòng thử lại.");
    } finally {
      setSaving(false);
    }
  }, [bookId, pageId, service, onUpdated]);

  return (
    <div className="rounded-xl border border-rose-100 bg-rose-50 p-3">
      <p className="mb-2 text-sm font-semibold text-rose-700">
        🎤 Giọng Ba Mẹ Kể Chuyện
      </p>
      {error && (
        <p className="mb-2 text-xs text-red-600" role="alert">
          {error}
        </p>
      )}
      <div className="flex flex-wrap items-center gap-2">
        {!saving && (
          <ParentRecording
            kind="narration"
            onActiveChange={setHasLocalRecording}
            beforeRecord={() => {
              const saved = savedPlayer.current;
              if (saved && !saved.paused) saved.pause();
            }}
            scope={JSON.stringify([bookId, pageId])}
            onConfirm={async ({ blob }, signal) => {
              const ext = blob.type.startsWith("audio/mp4")
                ? "m4a"
                : blob.type.startsWith("audio/ogg")
                  ? "ogg"
                  : "webm";
              const file = new File([blob], "narration." + ext, {
                type: blob.type,
              });
              const meta = await service.uploadNarration(
                bookId,
                pageId,
                file,
                undefined,
                signal,
              );
              signal.throwIfAborted();
              if (meta.book_id !== bookId || meta.page_id !== pageId)
                throw new Error("Unexpected page");
              setBlobUrl(null);
              onUpdated(meta);
            }}
          />
        )}
        {blobUrl && !hasLocalRecording && (
          <audio
            ref={savedPlayer}
            src={blobUrl}
            controls
            className="h-8 max-w-[200px]"
            data-testid="narration-audio"
          >
            <track kind="captions" />
          </audio>
        )}

        {existingMeta && !hasLocalRecording && (
          <>
            <span className="text-xs text-green-700">
              ✓ Đã có giọng Ba Mẹ kể
            </span>
            <button
              type="button"
              onClick={deleteNarration}
              disabled={saving}
              className="rounded-lg bg-gray-200 px-3 py-1.5 text-xs font-medium text-gray-700 hover:bg-gray-300 disabled:opacity-50"
              data-testid="delete-narration-btn"
            >
              Xóa
            </button>
          </>
        )}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Main modal
// ---------------------------------------------------------------------------

export function CoReadingRolePlayModal(props: CoReadingRolePlayModalProps) {
  const actor = useApiActorGeneration();
  return (
    <ScopedRolePlay
      key={JSON.stringify([
        actor,
        props.childId,
        props.bookId,
        props.pageId,
        props.pageText,
      ])}
      {...props}
    />
  );
}

function ScopedRolePlay({
  childId,
  bookId,
  pageId,
  pageText,
  teacherVoiceId,
  allowParentRecording = true,
  onClose,
  service: injectedService,
}: CoReadingRolePlayModalProps) {
  const service = useMemo(
    () => injectedService ?? createCoReadingService(),
    [injectedService],
  );
  const [liveVoiceId, setLiveVoiceId] = useState<string>(() =>
    getEffectiveVoiceId(),
  );

  useEffect(() => {
    const syncVoice = () => {
      setLiveVoiceId(getEffectiveVoiceId());
    };
    const unsubPrefs = subscribeSpeechPreferences(syncVoice);
    const unsubLock = subscribeVoiceLock(syncVoice);
    return () => {
      unsubPrefs();
      unsubLock();
    };
  }, []);

  const effectiveTeacherVoiceId = teacherVoiceId ?? liveVoiceId;

  // Start with loading=true so we never flash "empty" before the first fetch
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [scriptData, setScriptData] = useState<ParseScriptResponseDTO | null>(
    null,
  );
  const [narrationMeta, setNarrationMeta] = useState<NarrationMetaDTO | null>(
    null,
  );

  useEffect(() => {
    const ac = new AbortController();

    // Reset state for new child/page — done inside callbacks to avoid
    // synchronous setState-in-effect lint violation
    service
      .parseScript(
        childId,
        {
          page_text: pageText,
          book_id: bookId,
          page_id: pageId,
          teacher_voice_id: effectiveTeacherVoiceId,
        },
        ac.signal,
      )
      .then((data) => {
        if (ac.signal.aborted) return;
        setScriptData(data);
        setError(null);
        setLoading(false);
        if (bookId && pageId) {
          return service
            .getNarrationMeta(bookId, pageId, ac.signal)
            .then((m) => {
              if (
                !ac.signal.aborted &&
                m?.book_id === bookId &&
                m.page_id === pageId
              )
                setNarrationMeta(m);
            })
            .catch(() => {}); // 404 means none yet — not an error
        }
      })
      .catch((e: Error) => {
        if (!ac.signal.aborted && e.name !== "AbortError") {
          setError("Không thể tải dữ liệu. Vui lòng thử lại.");
          setLoading(false);
        }
      });

    return () => ac.abort();
  }, [childId, bookId, pageId, pageText, effectiveTeacherVoiceId, service]);

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="co-reading-title"
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4"
    >
      <div className="relative flex max-h-[90vh] w-full max-w-lg flex-col overflow-hidden rounded-2xl bg-white shadow-2xl">
        {/* Header */}
        <div className="flex items-center justify-between border-b p-4">
          <h2
            id="co-reading-title"
            className="text-base font-bold text-gray-800"
          >
            📖 Đọc Cùng Con — Phân Vai
          </h2>
          <button
            type="button"
            onClick={onClose}
            aria-label="Đóng"
            className="rounded-full p-1.5 text-gray-500 hover:bg-gray-100"
          >
            ✕
          </button>
        </div>

        {/* Body */}
        <div className="flex-1 overflow-y-auto p-4">
          {loading && (
            <p className="text-center text-sm text-gray-500">
              Đang phân tích lượt đọc...
            </p>
          )}

          {error && !loading && (
            <p className="text-center text-sm text-red-600" role="alert">
              {error}
            </p>
          )}

          {scriptData && !loading && (
            <div className="space-y-3">
              {/* Character voices info */}
              {scriptData.has_dialogue && (
                <div className="rounded-lg border border-gray-200 bg-gray-50 p-2 text-xs text-gray-600">
                  <span className="font-semibold">Phân vai: </span>
                  {Object.entries(scriptData.character_voices).map(
                    ([role, voiceId]) => (
                      <span key={role} className="mr-2">
                        {role === "CHARACTER_A" ? "🌸" : "🌿"} {role}: {voiceId}
                      </span>
                    ),
                  )}
                </div>
              )}

              {/* Turns */}
              <div className="space-y-2" data-testid="turns-list">
                {scriptData.turns.map((turn) => (
                  <TurnCard key={turn.index} turn={turn} />
                ))}
              </div>

              {/* Parent narration recorder (only if book+page available) */}
              {allowParentRecording && bookId && pageId && (
                <NarrationRecorder
                  bookId={bookId}
                  pageId={pageId}
                  existingMeta={narrationMeta}
                  service={service}
                  onUpdated={setNarrationMeta}
                />
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

export default CoReadingRolePlayModal;
