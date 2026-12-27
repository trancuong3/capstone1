"use client";

import { useEffect, useEffectEvent, useState } from "react";
import { useAdminKaraoke } from "@/components/karaoke/karaoke-services-provider";
import type { SimpleImportResult } from "@/lib/api/karaoke-simple-import-service";
import { isServiceError } from "@/lib/api/service-error";
import { lyricsSchema, type KaraokeLyrics } from "@/types/karaoke";

type Options = {
  result: SimpleImportResult | null;
  input: File | string | null;
  enabled: boolean;
  onSaved: (result: SimpleImportResult, reviewIds: readonly string[]) => void;
  onSaveError: (lyrics: KaraokeLyrics, error: unknown) => void;
};

/** One attempt per untouched upload revision, after server analysis has stopped. */
export function useOnDeviceLyrics({
  result,
  input,
  enabled,
  onSaved,
  onSaveError,
}: Options) {
  const service = useAdminKaraoke();
  const draft = result?.song.draft;
  const key =
    enabled &&
    input &&
    draft &&
    result?.browser_transcription_allowed &&
    result.version_id === draft.id &&
    result.song.song_id === result.song_id &&
    result.revision === result.song.revision &&
    !result.pending_analysis &&
    !result.published &&
    result.audio_type !== "INSTRUMENTAL_ONLY" &&
    !draft.audio_layout?.startsWith("PAIR") &&
    draft.audio_layout !== "INSTRUMENTAL" &&
    draft.lyrics.lines.every(
      (line) =>
        line.start_ms === null && line.end_ms === null && !line.syllables,
    )
      ? [result.song_id, result.version_id, result.revision].join("/")
      : null;
  const [finished, setFinished] = useState<string | null>(null);
  const [progress, setProgress] = useState<{
    key: string;
    percent: number;
  } | null>(null);
  const running = Boolean(key && finished !== key);
  const saved = useEffectEvent(onSaved);
  const failed = useEffectEvent(onSaveError);
  const saving = running && progress?.key === key && progress?.percent === 100;
  useEffect(() => {
    if (!running || !key || !input || !result || !draft) return;
    const controller = new AbortController();
    const { signal } = controller;
    async function analyze(
      audio: File | string,
      upload: SimpleImportResult,
      id: string,
    ) {
      const original = upload.song.draft!;
      try {
        const { transcribeKaraokeOnDevice } =
          await import("@/lib/karaoke/local-lyrics");
        if (signal.aborted) return;
        let reviewIds: readonly string[] = [];
        const found = await transcribeKaraokeOnDevice(audio, {
          durationMs: upload.duration_ms,
          signal,
          supplied: original.lyrics,
          onReviewLines: (ids) => {
            reviewIds = ids;
          },
          onProgress: (percent) => {
            if (!signal.aborted)
              setProgress({ key: id, percent: Math.min(99, percent) });
          },
        });
        if (signal.aborted || !found?.lines.length) return;
        setProgress({ key: id, percent: 100 });
        try {
          // Do not grant rights, approve, or change metadata in an automatic save.
          const song = await service
            .save(
              upload.song_id,
              {
                draft_version_id: upload.version_id,
                expected_revision: upload.revision,
                title: original.title,
                author: original.author,
                min_grade: original.min_grade,
                max_grade: original.max_grade,
                source_note: original.source_note,
                usage_note: original.usage_note,
                lyrics: found,
              },
              signal,
            )
            .catch(async (error: unknown) => {
              // A timeout can arrive after the server has committed. Never repeat the PUT.
              if (
                signal.aborted ||
                (isServiceError(error) &&
                  error.status >= 400 &&
                  error.status < 500 &&
                  error.status !== 408)
              )
                throw error;
              const current = await service
                .get(upload.song_id, signal)
                .catch(() => null);
              if (
                signal.aborted ||
                !current ||
                current.revision === upload.revision
              )
                throw error;
              const draft = current.draft;
              if (
                !draft ||
                current.song_id !== upload.song_id ||
                current.revision !== upload.revision + 1 ||
                draft.id !== upload.version_id ||
                draft.state !== "DRAFT" ||
                draft.audio_sha256 !== original.audio_sha256 ||
                draft.reference_audio_sha256 !==
                  original.reference_audio_sha256 ||
                draft.audio_layout !== original.audio_layout ||
                draft.duration_ms !== original.duration_ms ||
                draft.audio_size_bytes !== original.audio_size_bytes ||
                draft.title !== original.title ||
                draft.author !== original.author ||
                draft.min_grade !== original.min_grade ||
                draft.max_grade !== original.max_grade ||
                draft.source_note !== original.source_note ||
                draft.usage_note !== original.usage_note ||
                current.processing_review?.required ||
                JSON.stringify(lyricsSchema.parse(draft.lyrics)) !==
                  JSON.stringify(lyricsSchema.parse(found))
              )
                throw new Error("KARAOKE_REVISION_MISMATCH");
              return current;
            });
          if (signal.aborted) return;
          if (
            song.song_id !== upload.song_id ||
            song.draft?.id !== upload.version_id ||
            song.revision <= upload.revision
          ) {
            failed(found, new Error("KARAOKE_REVISION_MISMATCH"));
            return;
          }
          saved(
            {
              ...upload,
              song,
              revision: song.revision,
              browser_transcription_allowed: false,
              lyrics_line_count: found.lines.length,
              lyrics_source:
                upload.lyrics_source === "NONE"
                  ? "LOCAL_TRANSCRIPTION"
                  : upload.lyrics_source,
              flagged_lines: [],
              requires_lyrics_input: false,
              lifecycle_state: "NEEDS_REVIEW",
              processing_notice: null,
              guidance_vi: "",
            },
            reviewIds,
          );
        } catch (error) {
          if (!signal.aborted) failed(found, error);
        }
      } catch {
        // An unsupported device or uncertain transcription leaves the existing draft intact.
      } finally {
        if (!signal.aborted) setFinished(id);
      }
    }
    const start = window.setTimeout(() => void analyze(input, result, key), 0);
    return () => {
      window.clearTimeout(start);
      controller.abort();
    };
  }, [running, key, input, service, result, draft]);

  return {
    running,
    saving,
    percent: progress?.key === key ? progress.percent : 0,
    retry:
      key && finished === key
        ? () => {
            setProgress(null);
            setFinished(null);
          }
        : null,
    cancel: () => {
      if (!saving) setFinished(key);
    },
  };
}
