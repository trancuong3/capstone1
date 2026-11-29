import { z } from "zod";

import { ServiceError } from "@/lib/api/service-error";
import { withRequestDeadline } from "@/lib/api/request-deadline";
import {
  cacheVoiceAccessToken,
  getCachedVoiceAccessToken,
  invalidateSpeechTokenCache,
  VOICE_AUTH_TOKEN_TTL_MS,
} from "@/lib/api/speech-service";
import {
  getActiveSessionVoiceLock,
  getVoicePolicyPreferences,
} from "@/lib/reading/session-voice-lock";
import {
  markLocalTtsWorkerReady,
  recordTtsEngineUsage,
} from "@/lib/reading/voice-engine-status";
import { resolveVoiceGender } from "@/lib/reading/voice-persona";
import { createBrowserSupabaseClient } from "@/lib/supabase/client";
import { getApiBaseUrl } from "@/lib/supabase/config";

const safeMessage =
  "Chức năng giọng nói đang chưa sẵn sàng. Vui lòng thử lại sau.";

const voiceSchema = z.object({
  voice_id: z.string().min(1),
  name: z.string().min(1),
  provider: z.string().nullable().optional(),
  region: z.string().nullable().optional(),
  region_label: z.string().nullable().optional(),
  model_version: z.string().nullable().optional(),
  category: z.string().nullable().optional(),
  gender: z.string().nullable().optional(),
  accent: z.string().nullable().optional(),
  age: z.string().nullable().optional(),
  use_case: z.string().nullable().optional(),
  description: z.string().nullable().optional(),
  preview_url: z.string().nullable().optional(),
  is_default: z.boolean().optional(),
});

const voiceListSchema = z.object({
  voices: z.array(voiceSchema),
  default_voice_id: z.string(),
  local_worker_ready: z.boolean().optional(),
  google_tts_available: z.boolean().optional(),
});

const timedSpeechSchema = z.object({
  audio_base64: z.string().min(1),
  content_type: z.string().startsWith("audio/"),
  duration_seconds: z.number().positive(),
  words: z.array(
    z.object({
      index: z.number().int().nonnegative(),
      start: z.number().nonnegative(),
      end: z.number().nonnegative(),
    }),
  ),
  provider: z.string().optional(),
  resolved_voice_id: z.string().nullable().optional(),
  region: z.string().nullable().optional(),
  model_version: z.string().nullable().optional(),
  used_fallback_voice: z.boolean().optional(),
});

export type VoiceOption = z.infer<typeof voiceSchema>;
export type VoiceList = z.infer<typeof voiceListSchema>;

export interface WordTiming {
  readonly index: number;
  readonly start: number;
  readonly end: number;
}

export interface TimedSpeech {
  readonly audio: Blob;
  readonly durationSeconds: number;
  readonly words: readonly WordTiming[];
  readonly provider?: string;
  readonly resolvedVoiceId?: string | null;
  readonly region?: string | null;
  readonly modelVersion?: string | null;
  readonly usedFallbackVoice?: boolean;
}

export interface TimedSpeechOptions {
  readonly voiceId?: string | null;
  readonly speed?: number;
  readonly structuredText?: string;
  readonly redactQuizBlanks?: boolean;
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
}

export interface VoiceStudioService {
  listVoices(signal?: AbortSignal): Promise<VoiceList>;
  /** Synthesizes the words in order and returns exact per-word audio times. */
  synthesizeTimed(
    words: readonly string[],
    options?: TimedSpeechOptions,
  ): Promise<TimedSpeech>;
}

function failure(status: number, retryable = false): ServiceError {
  return new ServiceError({
    code:
      status === 401
        ? "AUTH_REQUIRED"
        : status === 403
          ? "FORBIDDEN"
          : status === 422
            ? "VALIDATION_ERROR"
            : "TTS_UNAVAILABLE",
    message: safeMessage,
    status,
    request_id: "",
    retryable,
  });
}

function base64ToBlob(base64: string, contentType: string): Blob {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return new Blob([bytes], { type: contentType });
}

export function createVoiceStudioService(): VoiceStudioService {
  let instanceToken: { readonly token: string; readonly expiresAt: number } | null =
    null;
  let inflightTokenPromise: Promise<string> | null = null;

  const clearToken = () => {
    instanceToken = null;
    inflightTokenPromise = null;
    invalidateSpeechTokenCache();
  };

  async function accessToken(): Promise<string> {
    const now = Date.now();
    if (instanceToken && now < instanceToken.expiresAt) {
      return instanceToken.token;
    }
    try {
      const supabase = createBrowserSupabaseClient();
      const canShare =
        typeof (
          supabase.auth as { onAuthStateChange?: unknown } | undefined
        )?.onAuthStateChange === "function";
      if (canShare) {
        const shared = getCachedVoiceAccessToken();
        if (shared) {
          instanceToken = {
            token: shared,
            expiresAt: now + VOICE_AUTH_TOKEN_TTL_MS,
          };
          return shared;
        }
      }

      if (inflightTokenPromise) {
        return await inflightTokenPromise;
      }

      const task = (async (): Promise<string> => {
        const { error: initializationError } = await supabase.auth.initialize();
        if (initializationError) throw failure(401);
        const { data, error } = await supabase.auth.getSession();
        if (error || !data.session?.access_token) throw failure(401);
        const token = data.session.access_token;
        const expSec = (data.session as { expires_at?: number }).expires_at;
        const resolvedNow = Date.now();
        const maxByJwt =
          typeof expSec === "number" && expSec > 0
            ? Math.max(0, expSec * 1000 - 5_000)
            : resolvedNow + VOICE_AUTH_TOKEN_TTL_MS;
        const expiresAt = Math.min(
          resolvedNow + VOICE_AUTH_TOKEN_TTL_MS,
          maxByJwt,
        );
        if (expiresAt > resolvedNow) {
          instanceToken = { token, expiresAt };
          if (canShare) {
            cacheVoiceAccessToken(token, expSec);
          }
        }
        return token;
      })();

      inflightTokenPromise = task;
      try {
        return await task;
      } finally {
        if (inflightTokenPromise === task) {
          inflightTokenPromise = null;
        }
      }
    } catch (error) {
      if (error instanceof ServiceError) throw error;
      throw failure(401);
    }
  }

  async function request(
    path: string,
    init: RequestInit,
    signal?: AbortSignal,
    timeoutMs = 30_000,
  ): Promise<unknown> {
    try {
      return await withRequestDeadline(
        async (requestSignal) => {
          const token = await accessToken();
          requestSignal.throwIfAborted();
          const response = await fetch(`${getApiBaseUrl()}${path}`, {
            ...init,
            headers: {
              Accept: "application/json",
              Authorization: `Bearer ${token}`,
              ...(init.body ? { "Content-Type": "application/json" } : {}),
            },
            cache: "no-store",
            credentials: "omit",
            redirect: "error",
            signal: requestSignal,
          });
          if (!response.ok) {
            if (response.status === 401) {
              clearToken();
            }
            throw failure(
              response.status,
              response.status === 429 || response.status >= 500,
            );
          }
          const payload: unknown = await response.json();
          requestSignal.throwIfAborted();
          return payload;
        },
        signal,
        timeoutMs,
      );
    } catch (error) {
      if (error instanceof ServiceError || signal?.aborted) throw error;
      throw failure(0, true);
    }
  }

  return {
    async listVoices(signal) {
      const policy = getVoicePolicyPreferences();
      const query =
        policy.providerMode === "local_with_google_fallback" &&
        policy.allowGoogleTtsFallback
          ? "?provider_mode=local_with_google_fallback&allow_google_tts=true"
          : "";
      const payload = await request(
        `/voice/voices${query}`,
        { method: "GET" },
        signal,
      );
      const parsed = voiceListSchema.safeParse(payload);
      if (!parsed.success) throw failure(502);
      if (parsed.data.local_worker_ready !== undefined) {
        markLocalTtsWorkerReady(Boolean(parsed.data.local_worker_ready));
      }
      const seen = new Set<string>();
      return {
        ...parsed.data,
        voices: parsed.data.voices.filter((voice) => {
          if (seen.has(voice.voice_id)) return false;
          seen.add(voice.voice_id);
          return true;
        }),
      };
    },

    async synthesizeTimed(words, options = {}) {
      const policy = getVoicePolicyPreferences();
      const activeLock = getActiveSessionVoiceLock();
      const payload = await request(
        "/voice/text-to-speech/timed",
        {
          method: "POST",
          body: JSON.stringify({
            words,
            ...(options.structuredText
              ? { structured_text: options.structuredText }
              : {}),
            ...(options.redactQuizBlanks ? { redact_quiz_blanks: true } : {}),
            ...(options.voiceId ? { voice_id: options.voiceId } : {}),
            ...(options.speed !== undefined ? { speed: options.speed } : {}),
            ...(policy.providerMode !== "local_only"
              ? { provider_mode: policy.providerMode }
              : {}),
            ...(policy.allowGoogleTtsFallback
              ? { allow_google_tts: true }
              : {}),
            ...(activeLock?.sessionId
              ? { session_id: activeLock.sessionId }
              : {}),
          }),
        },
        options.signal,
        options.timeoutMs,
      );
      const parsed = timedSpeechSchema.safeParse(payload);
      if (!parsed.success || parsed.data.words.length !== words.length) {
        throw failure(502);
      }
      let previousEnd = 0;
      for (const [index, word] of parsed.data.words.entries()) {
        if (
          word.index !== index ||
          word.start < previousEnd ||
          word.end < word.start ||
          word.end > parsed.data.duration_seconds
        ) {
          throw failure(502);
        }
        previousEnd = word.end;
      }
      let audio: Blob;
      try {
        audio = base64ToBlob(
          parsed.data.audio_base64,
          parsed.data.content_type,
        );
      } catch {
        throw failure(502);
      }
      if (!audio.size) throw failure(502);
      const timedProvider = parsed.data.provider ?? "local";
      const resolvedId =
        parsed.data.resolved_voice_id ?? options.voiceId ?? null;
      recordTtsEngineUsage({
        provider: timedProvider,
        fallbackUsed:
          Boolean(parsed.data.used_fallback_voice) ||
          timedProvider === "google",
        voiceId: resolvedId,
        voiceGender: resolveVoiceGender(resolvedId),
      });
      return {
        audio,
        durationSeconds: parsed.data.duration_seconds,
        words: parsed.data.words,
        provider: parsed.data.provider ?? "local",
        resolvedVoiceId: parsed.data.resolved_voice_id ?? null,
        region: parsed.data.region ?? null,
        modelVersion: parsed.data.model_version ?? null,
        usedFallbackVoice: Boolean(parsed.data.used_fallback_voice),
      };
    },
  };
}
