/**
 * Parent Voice Provider Policy (`Chỉ máy này` vs `Máy này + Google dự phòng`)
 * and "Một buổi, một giọng" (`SessionVoiceLock`) state manager.
 *
 * Guarantees:
 *  1. Default mode is `local_only` ("Chỉ máy này") so child audio stays offline
 *     by default, while parents can opt in to `local_with_google_fallback` at any time.
 *  2. Separate parent toggles for Speech Recognition (`allowGoogleSttFallback`) and
 *     Sample Reading (`allowGoogleTtsFallback`).
 *  3. Before a reading session starts, locks `(provider, voiceId, region, modelVersion, speed)`
 *     for that `sessionId` and persists in `sessionStorage` across reloads/resumes.
 *  4. Every utterance spoken during the session uses the exact locked voice and records
 *     an auditable trace proving 0 mid-session unintended voice switches.
 */

import {
  clampSpeed,
  DEFAULT_SPEED,
  getSpeechPreferences,
  getSpeechPreferencesMeta,
  getSharedVoiceRollback,
  ownsSpeechSelection,
  SPEECH_PREFERENCES_META_STORAGE_KEY,
  resetSpeechPreferencesForActorSwitch,
  setSpeechPreferences,
  setSpeechPreferencesMeta,
  voiceSelectionRevision,
} from "@/lib/reading/speech-preferences";
import {
  getTeacherPersonaForVoice,
  resolveVoiceGender,
  type TeacherPersona,
  type VoiceGender,
} from "@/lib/reading/voice-persona";

export type VoiceRegion = "north" | "central" | "south";
export type VoiceProviderMode = "local_only" | "local_with_google_fallback";
export type VoiceProviderKind = "local" | "google";

export const DEFAULT_LOCAL_VOICE_ID = "local_north_truc_ly";
const PENDING_VOICE_PERSIST_STORAGE_KEY = "viread.pending-voice-persist.v1";
export const DEFAULT_LOCAL_TTS_MODEL_VERSION =
  "vieneu-v3-turbo-onnx-fp32-3.8.5";
export const GOOGLE_TTS_MODEL_VERSION = "google-cloud-tts-v1";

export const VOICE_REGION_LABELS: Readonly<Record<VoiceRegion, string>> = {
  north: "Miền Bắc",
  central: "Miền Trung",
  south: "Miền Nam",
};

export const REGION_DEFAULT_VOICE_ID: Readonly<Record<VoiceRegion, string>> = {
  north: "local_north_truc_ly",
  central: "local_central_ngoc_tran",
  south: "local_south_thuc_doan",
};

export const REGION_GENDER_DEFAULT_VOICE_ID: Readonly<
  Record<VoiceRegion, Readonly<Record<VoiceGender, string>>>
> = {
  north: {
    female: "local_north_truc_ly",
    male: "local_north_thien_minh",
  },
  central: {
    female: "local_central_ngoc_tran",
    male: "local_central_quang_son",
  },
  south: {
    female: "local_south_thuc_doan",
    male: "local_south_thai_son",
  },
};

export const REGION_DEFAULT_MALE_VOICE_ID: Readonly<
  Record<VoiceRegion, string>
> = {
  north: "local_north_thien_minh",
  central: "local_central_quang_son",
  south: "local_south_thai_son",
};

export interface StaticLocalVoiceCatalogItem {
  readonly voice_id: string;
  readonly name: string;
  readonly provider: "local";
  readonly region: VoiceRegion;
  readonly region_label: string;
  readonly model_version: string;
  readonly category: string;
  readonly gender: VoiceGender;
  readonly accent: string;
  readonly use_case: string;
  readonly description: string;
  readonly preview_url: null;
  readonly is_default: boolean;
}

export const STATIC_LOCAL_VOICES: readonly StaticLocalVoiceCatalogItem[] = [
  {
    voice_id: "local_north_truc_ly",
    name: "Cô Trúc Ly",
    provider: "local",
    region: "north",
    region_label: "Miền Bắc",
    model_version: DEFAULT_LOCAL_TTS_MODEL_VERSION,
    category: "local_neural",
    gender: "female",
    accent: "Miền Bắc",
    use_case: "reading_coach",
    description: "Miền Bắc · Nữ · Tự nhiên, ấm áp",
    preview_url: null,
    is_default: true,
  },
  {
    voice_id: "local_north_ngoc_linh",
    name: "Cô Ngọc Linh",
    provider: "local",
    region: "north",
    region_label: "Miền Bắc",
    model_version: DEFAULT_LOCAL_TTS_MODEL_VERSION,
    category: "local_neural",
    gender: "female",
    accent: "Miền Bắc",
    use_case: "storytelling",
    description: "Miền Bắc · Nữ · Kể chuyện dịu dàng",
    preview_url: null,
    is_default: false,
  },
  {
    voice_id: "local_north_thien_minh",
    name: "Thầy Thiện Minh",
    provider: "local",
    region: "north",
    region_label: "Miền Bắc",
    model_version: DEFAULT_LOCAL_TTS_MODEL_VERSION,
    category: "local_neural",
    gender: "male",
    accent: "Miền Bắc",
    use_case: "storytelling",
    description: "Miền Bắc · Nam · Kể chuyện truyền cảm",
    preview_url: null,
    is_default: false,
  },
  {
    voice_id: "local_central_ngoc_tran",
    name: "Cô Ngọc Trân",
    provider: "local",
    region: "central",
    region_label: "Miền Trung",
    model_version: DEFAULT_LOCAL_TTS_MODEL_VERSION,
    category: "local_neural",
    gender: "female",
    accent: "Miền Trung",
    use_case: "reading_coach",
    description: "Miền Trung · Nữ · Tự nhiên, dịu dàng",
    preview_url: null,
    is_default: false,
  },
  {
    voice_id: "local_central_quang_son",
    name: "Thầy Quang Sơn",
    provider: "local",
    region: "central",
    region_label: "Miền Trung",
    model_version: DEFAULT_LOCAL_TTS_MODEL_VERSION,
    category: "local_neural",
    gender: "male",
    accent: "Miền Trung",
    use_case: "reading_coach",
    description: "Miền Trung · Nam · Tự nhiên, rõ chữ",
    preview_url: null,
    is_default: false,
  },
  {
    voice_id: "local_south_thuc_doan",
    name: "Cô Thục Đoan",
    provider: "local",
    region: "south",
    region_label: "Miền Nam",
    model_version: DEFAULT_LOCAL_TTS_MODEL_VERSION,
    category: "local_neural",
    gender: "female",
    accent: "Miền Nam",
    use_case: "storytelling",
    description: "Miền Nam · Nữ · Kể chuyện ấm áp",
    preview_url: null,
    is_default: false,
  },
  {
    voice_id: "local_south_my_duyen",
    name: "Cô Mỹ Duyên",
    provider: "local",
    region: "south",
    region_label: "Miền Nam",
    model_version: DEFAULT_LOCAL_TTS_MODEL_VERSION,
    category: "local_neural",
    gender: "female",
    accent: "Miền Nam",
    use_case: "storytelling",
    description: "Miền Nam · Nữ · Đọc truyện thiếu nhi",
    preview_url: null,
    is_default: false,
  },
  {
    voice_id: "local_south_thai_son",
    name: "Thầy Thái Sơn",
    provider: "local",
    region: "south",
    region_label: "Miền Nam",
    model_version: DEFAULT_LOCAL_TTS_MODEL_VERSION,
    category: "local_neural",
    gender: "male",
    accent: "Miền Nam",
    use_case: "storytelling",
    description: "Miền Nam · Nam · Kể chuyện rõ ràng",
    preview_url: null,
    is_default: false,
  },
];

export function getDefaultVoiceIdForRegionAndGender(
  region: VoiceRegion,
  gender: VoiceGender,
): string {
  return (
    REGION_GENDER_DEFAULT_VOICE_ID[region]?.[gender] ??
    (gender === "male" ? "local_north_thien_minh" : DEFAULT_LOCAL_VOICE_ID)
  );
}

export const getDefaultLocalVoiceIdForRegionAndGender =
  getDefaultVoiceIdForRegionAndGender;

export interface VoicePolicyPreferences {
  readonly region: VoiceRegion;
  readonly providerMode: VoiceProviderMode;
  readonly allowGoogleSttFallback: boolean;
  readonly allowGoogleTtsFallback: boolean;
  readonly modelVersion: string;
}

export interface SessionVoiceLock {
  readonly sessionId: string;
  /** Revision numbers are comparable only for the same reader. */
  readonly childId?: string | null;
  readonly provider: VoiceProviderKind;
  readonly voiceId: string;
  readonly gender?: VoiceGender;
  readonly region: VoiceRegion;
  readonly modelVersion: string;
  readonly speed: number;
  readonly lockedAt: string;
  readonly voiceSwitched?: boolean;
}

/**
 * Returns true for client-only synthetic voice lock IDs (`practice_*`, `game_*`)
 * that coordinate in-page UI/audit state without a server reading session lock.
 */
export function isSyntheticClientVoiceSessionId(
  sessionId: string | null | undefined,
): boolean {
  const cleaned = (sessionId ?? "").trim();
  return Boolean(cleaned) && /^(?:practice_|game_)/i.test(cleaned);
}

export interface SessionUtteranceAuditEntry {
  readonly index: number;
  readonly kind: string;
  readonly provider: VoiceProviderKind;
  readonly voiceId: string;
  readonly region: VoiceRegion;
  readonly modelVersion: string;
  readonly speed: number;
  readonly textPreview: string;
}

const POLICY_STORAGE_KEY = "viread.voice-policy.v2";
const LOCK_STORAGE_PREFIX = "viread.session-voice-lock.v1.";

const DEFAULT_POLICY: VoicePolicyPreferences = {
  region: "north",
  providerMode: "local_only",
  allowGoogleSttFallback: false,
  allowGoogleTtsFallback: false,
  modelVersion: DEFAULT_LOCAL_TTS_MODEL_VERSION,
};

type Listener = () => void;
const policyListeners = new Set<Listener>();
const lockListeners = new Set<Listener>();
const voiceCacheInvalidators = new Set<Listener>();
const voiceSwitchedSessions = new Set<string>();
let cachedPolicy: VoicePolicyPreferences | null = null;
let speechUploadParent: string | null = null;
let policyStorageSyncInstalled = false;
let activeSessionId: string | null = null;
const previousSessionIds: string[] = [];
const memoryLocks = new Map<string, SessionVoiceLock>();
const utteranceAudits = new Map<string, SessionUtteranceAuditEntry[]>();

function pushPreviousSessionId(prevId: string | null, nextId: string): void {
  if (!prevId || prevId === nextId) return;
  if (!memoryLocks.has(prevId)) return;
  const existingIdx = previousSessionIds.indexOf(prevId);
  if (existingIdx >= 0) {
    previousSessionIds.splice(existingIdx, 1);
  }
  previousSessionIds.push(prevId);
  if (previousSessionIds.length > 16) {
    previousSessionIds.shift();
  }
}

function removeFromPreviousSessionIds(sessionId: string): void {
  for (let i = previousSessionIds.length - 1; i >= 0; i -= 1) {
    if (previousSessionIds[i] === sessionId) {
      previousSessionIds.splice(i, 1);
    }
  }
}

export type SessionDeviceTtsTransport = "wasm_tts" | "android_native";

const sessionDeviceTransports = new Map<string, SessionDeviceTtsTransport>();
const sessionServerAudioServedKeys = new Set<string>();

export type SessionLocalUnconfiguredTargetKind =
  "short_uncached" | "timed_uncached" | "phonics_uncached";

const sessionLocalUnconfiguredMissKeys = new Set<string>();

function buildSessionLocalUnconfiguredMissKey(
  voiceId: string,
  targetKind: SessionLocalUnconfiguredTargetKind,
): string {
  return `${voiceId.trim()}::${targetKind}`;
}

export function markSessionLocalVoiceUnconfiguredMiss(
  voiceId: string | null | undefined,
  targetKind: SessionLocalUnconfiguredTargetKind,
): void {
  const cleanVoiceId = voiceId?.trim();
  if (!cleanVoiceId) return;
  sessionLocalUnconfiguredMissKeys.add(
    buildSessionLocalUnconfiguredMissKey(cleanVoiceId, targetKind),
  );
}

export function hasSessionLocalVoiceUnconfiguredMiss(
  voiceId: string | null | undefined,
  targetKind: SessionLocalUnconfiguredTargetKind,
): boolean {
  const cleanVoiceId = voiceId?.trim();
  if (!cleanVoiceId) return false;
  return sessionLocalUnconfiguredMissKeys.has(
    buildSessionLocalUnconfiguredMissKey(cleanVoiceId, targetKind),
  );
}

export function clearSessionLocalVoiceUnconfiguredMisses(): void {
  sessionLocalUnconfiguredMissKeys.clear();
}

export function getSessionDeviceTransport(
  key: string,
): SessionDeviceTtsTransport | null {
  return sessionDeviceTransports.get(key) ?? null;
}

export function pinSessionDeviceTransport(
  key: string,
  transport: SessionDeviceTtsTransport,
): void {
  sessionDeviceTransports.set(key, transport);
}

export function clearSessionDeviceTransports(): void {
  sessionDeviceTransports.clear();
  sessionServerAudioServedKeys.clear();
}

export function markSessionServerAudioServedKey(key: string): void {
  sessionServerAudioServedKeys.add(key);
}

export function hasSessionServerAudioServedKey(key: string): boolean {
  return sessionServerAudioServedKeys.has(key);
}

export function registerVoiceCacheInvalidator(fn: Listener): () => void {
  voiceCacheInvalidators.add(fn);
  return () => {
    voiceCacheInvalidators.delete(fn);
  };
}

function invalidateRegisteredVoiceCaches(): void {
  clearSessionDeviceTransports();
  voiceCacheInvalidators.forEach((fn) => {
    try {
      fn();
    } catch {
      // Isolate invalidator errors
    }
  });
}

function ensurePolicyStorageSync(): void {
  if (policyStorageSyncInstalled || typeof window === "undefined") return;
  policyStorageSyncInstalled = true;
  window.addEventListener("storage", (event) => {
    // localStorage.clear() emits a null key. Never restore upload permission
    // from sessionStorage, a stale notification or unreadable settings.
    const removedOwner =
      event.key === SPEECH_PREFERENCES_META_STORAGE_KEY &&
      event.newValue === null;
    if (event.key !== POLICY_STORAGE_KEY && event.key !== null && !removedOwner)
      return;
    try {
      if (event.storageArea && event.storageArea !== window.localStorage)
        return;
      if (
        removedOwner &&
        window.localStorage.getItem(SPEECH_PREFERENCES_META_STORAGE_KEY) !==
          null
      )
        return;
      const stored = window.localStorage.getItem(POLICY_STORAGE_KEY);
      cachedPolicy =
        event.key && stored && stored === event.newValue
          ? readStoredVoicePolicy(stored).policy
          : DEFAULT_POLICY;
    } catch {
      cachedPolicy = DEFAULT_POLICY;
    }
    if (event.key === null || removedOwner) clearTabTeacherVoice();
    invalidateRegisteredVoiceCaches();
    notifyPolicyListeners();
  });
}

export function inferRegionFromVoiceId(
  voiceId: string | null | undefined,
  fallback: VoiceRegion = "north",
): VoiceRegion {
  if (!voiceId) return fallback;
  const lower = voiceId.toLowerCase();
  if (lower.includes("central") || lower.includes("trung")) return "central";
  if (
    lower.includes("south") ||
    /(?:^|[_\-\s])(mien[_\-\s]?nam|nam[_\-\s]?bo|sai[_\-\s]?gon)(?:$|[_\-\s])/u.test(
      lower,
    ) ||
    lower.includes("wavenet_b") ||
    lower.includes("wavenet_c")
  ) {
    return "south";
  }
  if (lower.includes("north") || lower.includes("bac")) return "north";
  return fallback;
}

export function inferProviderFromVoiceId(
  voiceId: string | null | undefined,
): VoiceProviderKind {
  if (voiceId && voiceId.toLowerCase().startsWith("google_")) {
    return "google";
  }
  return "local";
}

export function inferModelVersionForVoiceId(
  voiceId: string | null | undefined,
  explicitVersion?: string | null,
): string {
  if (explicitVersion && explicitVersion.trim()) {
    return explicitVersion.trim();
  }
  return inferProviderFromVoiceId(voiceId) === "google"
    ? GOOGLE_TTS_MODEL_VERSION
    : DEFAULT_LOCAL_TTS_MODEL_VERSION;
}

function sanitizePolicy(raw: unknown): VoicePolicyPreferences {
  if (typeof raw !== "object" || raw === null) return DEFAULT_POLICY;
  const rec = raw as Record<string, unknown>;
  const region: VoiceRegion =
    rec.region === "north" || rec.region === "central" || rec.region === "south"
      ? rec.region
      : "north";
  const providerMode: VoiceProviderMode =
    rec.providerMode === "local_with_google_fallback"
      ? "local_with_google_fallback"
      : "local_only";
  const allowGoogleSttFallback =
    providerMode !== "local_only" && rec.allowGoogleSttFallback === true;
  const allowGoogleTtsFallback =
    providerMode !== "local_only" && rec.allowGoogleTtsFallback === true;
  const modelVersion =
    typeof rec.modelVersion === "string" &&
    /^[A-Za-z0-9._-]{1,80}$/.test(rec.modelVersion)
      ? rec.modelVersion
      : DEFAULT_LOCAL_TTS_MODEL_VERSION;
  return {
    region,
    providerMode,
    allowGoogleSttFallback,
    allowGoogleTtsFallback,
    modelVersion,
  };
}

function notifyPolicyListeners(): void {
  policyListeners.forEach((fn) => fn());
}

function notifyLockListeners(): void {
  lockListeners.forEach((fn) => fn());
}

export function getDefaultVoicePolicyPreferences(): VoicePolicyPreferences {
  return DEFAULT_POLICY;
}

/** Only the authenticated parent may restore a microphone upload choice. */
export function setSpeechUploadParent(parentId: string | null): void {
  const next = parentId?.trim() || null;
  if (next === speechUploadParent) return;
  speechUploadParent = next;
  cachedPolicy = null;
  notifyPolicyListeners();
}

function readStoredVoicePolicy(value?: string) {
  try {
    const raw = value ?? window.localStorage.getItem(POLICY_STORAGE_KEY);
    const record: unknown = raw ? JSON.parse(raw) : null;
    const policy = sanitizePolicy(record);
    // Legacy choices have no verifiable owner. They need a fresh opt-in.
    const id =
      speechUploadParent &&
      record &&
      typeof record === "object" &&
      "speechGrantParent" in record &&
      record.speechGrantParent === speechUploadParent &&
      "speechGrant" in record
        ? record.speechGrant
        : null;
    const grant =
      policy.allowGoogleSttFallback &&
      typeof id === "string" &&
      /^[A-Za-z0-9-]{1,80}$/.test(id)
        ? id
        : null;
    if (policy.allowGoogleSttFallback && !grant) {
      return {
        policy: { ...policy, allowGoogleSttFallback: false },
        grant: null,
        unowned: true,
      };
    }
    return { policy, grant };
  } catch {
    return { policy: DEFAULT_POLICY, grant: null };
  }
}

/** A local consent change is independent of voice identity, speed and locale. */
export function getSpeechUploadGrant(): string | null {
  if (!getVoicePolicyPreferences().allowGoogleSttFallback) return null;
  return readStoredVoicePolicy().grant;
}

export function getVoicePolicyPreferences(): VoicePolicyPreferences {
  if (typeof window === "undefined") return DEFAULT_POLICY;
  ensurePolicyStorageSync();
  if (cachedPolicy === null) cachedPolicy = readStoredVoicePolicy().policy;
  else if (cachedPolicy.providerMode !== "local_only") {
    // A different tab can revoke access before its storage event arrives.
    // An ordinary read or a speed edit can reduce consent, never expand it.
    const { policy: stored } = readStoredVoicePolicy();
    const stt =
      cachedPolicy.allowGoogleSttFallback && stored.allowGoogleSttFallback;
    const tts =
      cachedPolicy.allowGoogleTtsFallback && stored.allowGoogleTtsFallback;
    if (
      stored.providerMode !== cachedPolicy.providerMode ||
      stt !== cachedPolicy.allowGoogleSttFallback ||
      tts !== cachedPolicy.allowGoogleTtsFallback
    ) {
      cachedPolicy = {
        ...cachedPolicy,
        providerMode: stored.providerMode,
        allowGoogleSttFallback: stt,
        allowGoogleTtsFallback: tts,
      };
    }
  }
  return cachedPolicy;
}

export function setVoicePolicyPreferences(
  update: Partial<VoicePolicyPreferences>,
): VoicePolicyPreferences {
  const current = getVoicePolicyPreferences();
  const next = sanitizePolicy({
    ...current,
    ...update,
    ...(!speechUploadParent && { allowGoogleSttFallback: false }),
  });
  const changed =
    current.region !== next.region ||
    current.providerMode !== next.providerMode ||
    current.allowGoogleSttFallback !== next.allowGoogleSttFallback ||
    current.allowGoogleTtsFallback !== next.allowGoogleTtsFallback ||
    current.modelVersion !== next.modelVersion;
  cachedPolicy = next;
  if (typeof window !== "undefined") {
    try {
      const { policy: stored, grant, unowned } = readStoredVoicePolicy();
      const editsConsent =
        update.providerMode !== undefined ||
        update.allowGoogleSttFallback !== undefined ||
        update.allowGoogleTtsFallback !== undefined;
      // Do not override a new explicit choice with an unrelated update from
      // a tab that has not received the consent change yet.
      if (
        editsConsent ||
        (!unowned &&
          current.providerMode === stored.providerMode &&
          current.allowGoogleSttFallback === stored.allowGoogleSttFallback &&
          current.allowGoogleTtsFallback === stored.allowGoogleTtsFallback)
      ) {
        const speechGrant = next.allowGoogleSttFallback
          ? grant || window.crypto.getRandomValues(new Uint32Array(4)).join("-")
          : undefined;
        window.localStorage.setItem(
          POLICY_STORAGE_KEY,
          JSON.stringify({
            ...next,
            speechGrant,
            speechGrantParent: speechGrant ? speechUploadParent : undefined,
          }),
        );
      }
    } catch {
      // In-memory state still applies for this page view.
    }
  }
  if (changed) {
    notifyPolicyListeners();
  }
  return next;
}

export function subscribeVoicePolicy(listener: Listener): () => void {
  policyListeners.add(listener);
  return () => {
    policyListeners.delete(listener);
  };
}

export function subscribeVoiceLock(listener: Listener): () => void {
  lockListeners.add(listener);
  return () => {
    lockListeners.delete(listener);
  };
}

export function subscribeVoicePolicyPreferences(
  listener: Listener,
): () => void {
  policyListeners.add(listener);
  return () => {
    policyListeners.delete(listener);
  };
}

function sanitizeSessionLock(raw: unknown): SessionVoiceLock | null {
  if (typeof raw !== "object" || raw === null) return null;
  const rec = raw as Record<string, unknown>;
  if (
    typeof rec.sessionId !== "string" ||
    !rec.sessionId.trim() ||
    typeof rec.voiceId !== "string" ||
    !/^[A-Za-z0-9_-]{1,100}$/.test(rec.voiceId)
  ) {
    return null;
  }
  const provider: VoiceProviderKind =
    rec.provider === "google" ? "google" : "local";
  const region: VoiceRegion =
    rec.region === "north" || rec.region === "central" || rec.region === "south"
      ? rec.region
      : inferRegionFromVoiceId(rec.voiceId);
  const modelVersion =
    typeof rec.modelVersion === "string" && rec.modelVersion.trim()
      ? rec.modelVersion.trim()
      : inferModelVersionForVoiceId(rec.voiceId);
  const speed = typeof rec.speed === "number" ? clampSpeed(rec.speed) : 0.9;
  const lockedAt =
    typeof rec.lockedAt === "string" &&
    Number.isFinite(Date.parse(rec.lockedAt))
      ? rec.lockedAt
      : new Date(0).toISOString();
  const gender: VoiceGender =
    rec.gender === "male" || rec.gender === "female"
      ? rec.gender
      : resolveVoiceGender(rec.voiceId);

  return {
    sessionId: rec.sessionId.trim(),
    childId:
      typeof rec.childId === "string" && rec.childId.trim().length <= 100
        ? rec.childId.trim() || null
        : null,
    provider,
    voiceId: rec.voiceId,
    gender,
    region,
    modelVersion,
    speed,
    lockedAt,
    ...(rec.voiceSwitched === true ? { voiceSwitched: true } : {}),
  };
}

function isLegacyExternalVoiceId(voiceId: string | null | undefined): boolean {
  const cleaned = (voiceId ?? "").trim();
  if (!cleaned) return false;
  if (cleaned.startsWith("local_") || cleaned.startsWith("google_")) {
    return false;
  }
  // Legacy ElevenLabs IDs saved in old browser localStorage are 18-28 mixed-case alphanumeric chars
  return /^[A-Za-z0-9]{18,28}$/.test(cleaned);
}

export function getSessionVoiceLock(
  sessionId: string,
): SessionVoiceLock | null {
  const key = sessionId.trim();
  if (!key) return null;
  const inMem = memoryLocks.get(key);
  if (inMem) return inMem;
  if (typeof window === "undefined") return null;
  try {
    const raw = window.sessionStorage.getItem(`${LOCK_STORAGE_PREFIX}${key}`);
    if (!raw) return null;
    const parsed = sanitizeSessionLock(JSON.parse(raw));
    if (parsed) {
      memoryLocks.set(key, parsed);
      if (parsed.voiceSwitched) {
        voiceSwitchedSessions.add(parsed.sessionId);
      }
      return parsed;
    }
  } catch {
    // Ignore blocked sessionStorage
  }
  return null;
}

function selectionReplacesLock(lock: SessionVoiceLock): boolean {
  const meta = getSpeechPreferencesMeta();
  if ((lock.childId ?? null) !== meta.childId) return true;
  const revision = Date.parse(lock.lockedAt);
  if (meta.globalSelectionUpdatedAt > revision) return true;
  // A suspended tab may have seen only an intermediate rejected edit.
  // A rollback retires all superseded locks up to the rejected revision,
  // but must never undo an edit made after the rollback.
  if ((meta.revertedSelectionAt ?? -1) < revision) return false;
  if (meta.globalSelectionUpdatedAt !== revision) return true;
  // The server can resolve a tie without advancing the revision. Reconcile
  // the losing lock once, without repeatedly stopping the winning speaker.
  const prefs = getSpeechPreferences();
  return (
    (prefs.voiceId !== null && prefs.voiceId !== lock.voiceId) ||
    prefs.speed !== lock.speed ||
    meta.gender !== (lock.gender ?? resolveVoiceGender(lock.voiceId))
  );
}

function storeSessionVoiceLock(lock: SessionVoiceLock): void {
  memoryLocks.set(lock.sessionId, lock);
  if (typeof window === "undefined") return;
  try {
    window.sessionStorage.setItem(
      `${LOCK_STORAGE_PREFIX}${lock.sessionId}`,
      JSON.stringify(lock),
    );
  } catch {
    // The current tab still has the in-memory lock.
  }
}

export function lockSessionVoice(
  sessionId: string,
  overrides?: {
    readonly voiceId?: string | null;
    readonly speed?: number;
    readonly region?: VoiceRegion;
    readonly modelVersion?: string;
    readonly forceUpdate?: boolean;
  },
): SessionVoiceLock {
  const cleanSessionId = sessionId.trim();
  const existing = getSessionVoiceLock(cleanSessionId);
  const speechPrefs = getSpeechPreferences();
  const speechMeta = getSpeechPreferencesMeta();
  const policyPrefs = getVoicePolicyPreferences();
  const refreshRevision = existing && selectionReplacesLock(existing);
  const expectedGlobalVoiceId =
    speechPrefs.voiceId && !isLegacyExternalVoiceId(speechPrefs.voiceId)
      ? speechPrefs.voiceId
      : getDefaultVoiceIdForRegionAndGender(
          policyPrefs.region,
          speechMeta.gender,
        );
  // So thời điểm chọn giọng toàn ứng dụng với thời điểm chốt giọng trong phiên. Nếu người dùng
  // vừa đổi giọng hoặc tốc độ, cần áp dụng lựa chọn mới.
  const hasNewerGlobalPreference =
    refreshRevision &&
    (expectedGlobalVoiceId !== existing.voiceId ||
      clampSpeed(speechPrefs.speed) !== clampSpeed(existing.speed) ||
      speechMeta.gender !==
        (existing.gender ?? resolveVoiceGender(existing.voiceId)));

  if (
    existing &&
    !overrides?.forceUpdate &&
    !refreshRevision &&
    !isLegacyExternalVoiceId(existing.voiceId)
  ) {
    const changedActive = activeSessionId !== cleanSessionId;
    if (changedActive) {
      pushPreviousSessionId(activeSessionId, cleanSessionId);
      removeFromPreviousSessionIds(cleanSessionId);
    }
    activeSessionId = cleanSessionId;
    if (changedActive) {
      notifyLockListeners();
    }
    return existing;
  }

  let requestedVoice = overrides?.voiceId ?? speechPrefs.voiceId;
  if (isLegacyExternalVoiceId(requestedVoice)) {
    requestedVoice = null;
    if (isLegacyExternalVoiceId(speechPrefs.voiceId)) {
      setSpeechPreferences({ voiceId: null });
    }
  }
  const region =
    overrides?.region ??
    inferRegionFromVoiceId(requestedVoice, policyPrefs.region);
  let resolvedVoiceId =
    requestedVoice && /^[A-Za-z0-9_-]{1,100}$/.test(requestedVoice)
      ? requestedVoice
      : getDefaultVoiceIdForRegionAndGender(region, speechMeta.gender);

  // Enforce provider policy: never lock a Google voice when Google TTS is disabled,
  // while preserving the saved gender (male/female) and region!
  if (
    inferProviderFromVoiceId(resolvedVoiceId) === "google" &&
    (policyPrefs.providerMode !== "local_with_google_fallback" ||
      !policyPrefs.allowGoogleTtsFallback)
  ) {
    resolvedVoiceId = getDefaultVoiceIdForRegionAndGender(
      region,
      resolveVoiceGender(resolvedVoiceId, speechMeta.gender),
    );
  }

  const provider = inferProviderFromVoiceId(resolvedVoiceId);
  const modelVersion = inferModelVersionForVoiceId(
    resolvedVoiceId,
    overrides?.modelVersion ?? policyPrefs.modelVersion,
  );
  const speed = clampSpeed(overrides?.speed ?? speechPrefs.speed);

  const didSwitchVoice = Boolean(
    !isSyntheticClientVoiceSessionId(cleanSessionId) &&
    (voiceSwitchedSessions.has(cleanSessionId) ||
      (existing &&
        ((overrides?.forceUpdate && existing.voiceId !== resolvedVoiceId) ||
          hasNewerGlobalPreference ||
          existing.voiceSwitched === true))),
  );

  const lock: SessionVoiceLock = {
    sessionId: cleanSessionId,
    childId: speechMeta.childId,
    provider,
    voiceId: resolvedVoiceId,
    gender: resolveVoiceGender(resolvedVoiceId),
    region: inferRegionFromVoiceId(resolvedVoiceId, region),
    modelVersion,
    speed,
    // Opening or restoring a lesson is not a new voice choice. A delayed
    // profile update can already have been saved before this tab opened.
    lockedAt: new Date(
      speechMeta.globalSelectionUpdatedAt ||
        (speechMeta.childId ? 0 : Date.now()),
    ).toISOString(),
    ...(didSwitchVoice ? { voiceSwitched: true } : {}),
  };

  storeSessionVoiceLock(lock);
  if (activeSessionId !== cleanSessionId) {
    pushPreviousSessionId(activeSessionId, cleanSessionId);
    removeFromPreviousSessionIds(cleanSessionId);
  }
  activeSessionId = cleanSessionId;
  if (didSwitchVoice) {
    voiceSwitchedSessions.add(cleanSessionId);
  }
  notifyLockListeners();
  return lock;
}

export function setActiveVoiceSession(sessionId: string | null): void {
  const nextId = sessionId ? sessionId.trim() || null : null;
  if (nextId && activeSessionId && activeSessionId !== nextId) {
    pushPreviousSessionId(activeSessionId, nextId);
    removeFromPreviousSessionIds(nextId);
  }
  activeSessionId = nextId;
  notifyLockListeners();
}

export function getActiveSessionVoiceLock(): SessionVoiceLock | null {
  if (!activeSessionId) return null;
  const existing = getSessionVoiceLock(activeSessionId);
  // storage events update the shared preference, but sessionStorage and memory
  // locks belong to this tab. Reconcile before *any* feature reads the lock so
  // short speech, phonics and timed page audio all request the same new voice.
  if (existing && selectionReplacesLock(existing))
    return lockSessionVoice(activeSessionId);
  return existing;
}

export function releaseSessionVoiceLock(sessionId: string): void {
  const clean = sessionId.trim();
  memoryLocks.delete(clean);
  voiceSwitchedSessions.delete(clean);
  removeFromPreviousSessionIds(clean);
  if (activeSessionId === clean) {
    let restored: string | null = null;
    while (previousSessionIds.length > 0) {
      const candidate = previousSessionIds.pop()!;
      if (candidate !== clean && getSessionVoiceLock(candidate) !== null) {
        restored = candidate;
        break;
      }
    }
    activeSessionId = restored;
  }
  if (typeof window !== "undefined") {
    try {
      window.sessionStorage.removeItem(`${LOCK_STORAGE_PREFIX}${clean}`);
    } catch {
      // Ignore
    }
  }
  notifyLockListeners();
}

export function recordSessionUtteranceVoice(
  entry: Omit<SessionUtteranceAuditEntry, "index">,
  sessionId?: string | null,
): void {
  const sid = (sessionId ?? activeSessionId ?? "__global__").trim();
  const list = utteranceAudits.get(sid) ?? [];
  list.push({
    ...entry,
    index: list.length,
    textPreview: entry.textPreview.slice(0, 80),
  });
  if (list.length > 250) {
    list.shift();
  }
  utteranceAudits.set(sid, list);
}

export function getSessionVoiceAudit(
  sessionId?: string | null,
): readonly SessionUtteranceAuditEntry[] {
  const sid = (sessionId ?? activeSessionId ?? "__global__").trim();
  return utteranceAudits.get(sid) ?? [];
}

/** Count how many times `(provider, voiceId, region, modelVersion)` switched unexpectedly in a session. */
export function countUnintendedVoiceSwitches(
  sessionId?: string | null,
): number {
  const entries = getSessionVoiceAudit(sessionId);
  if (entries.length <= 1) return 0;
  let switches = 0;
  for (let i = 1; i < entries.length; i += 1) {
    const prev = entries[i - 1];
    const curr = entries[i];
    if (
      prev.provider !== curr.provider ||
      prev.voiceId !== curr.voiceId ||
      prev.region !== curr.region ||
      prev.modelVersion !== curr.modelVersion
    ) {
      switches += 1;
    }
  }
  return switches;
}

/** Resolve the single source of truth for the active/selected voice across ALL screens. */
export function getEffectiveVoiceId(ignoreSessionLock = false): string {
  const active = ignoreSessionLock ? null : getActiveSessionVoiceLock();
  const prefs = getSpeechPreferences();
  const meta = getSpeechPreferencesMeta();
  const activeLockedAtMs = active ? Date.parse(active.lockedAt) : 0;
  const prefsNewerThanLock =
    Boolean(active) &&
    meta.globalSelectionUpdatedAt > 0 &&
    Number.isFinite(activeLockedAtMs) &&
    meta.globalSelectionUpdatedAt > activeLockedAtMs;

  if (
    active?.voiceId &&
    !prefsNewerThanLock &&
    !isLegacyExternalVoiceId(active.voiceId)
  ) {
    return active.voiceId;
  }
  if (prefs.voiceId && !isLegacyExternalVoiceId(prefs.voiceId)) {
    return prefs.voiceId;
  }
  const policy = getVoicePolicyPreferences();
  return getDefaultVoiceIdForRegionAndGender(policy.region, meta.gender);
}

export function getSelectedDeviceTeacherVoiceId(): string {
  const selected = getEffectiveVoiceId(true);
  return getDefaultVoiceIdForRegionAndGender(
    inferRegionFromVoiceId(selected, getVoicePolicyPreferences().region),
    resolveVoiceGender(selected),
  );
}

/** Resolve the consistent Teacher Persona ("Cô giáo AI" vs "Thầy giáo AI") across ALL screens. */
export function getEffectiveTeacherPersona(): TeacherPersona {
  const active = getActiveSessionVoiceLock();
  const meta = getSpeechPreferencesMeta();
  const voiceId = getEffectiveVoiceId();
  const activeLockedAtMs = active ? Date.parse(active.lockedAt) : 0;
  const prefsNewerThanLock =
    Boolean(active) &&
    meta.globalSelectionUpdatedAt > 0 &&
    Number.isFinite(activeLockedAtMs) &&
    meta.globalSelectionUpdatedAt > activeLockedAtMs;
  const explicitGender =
    active && !prefsNewerThanLock ? (active.gender ?? null) : meta.gender;
  return getTeacherPersonaForVoice(voiceId, explicitGender);
}

export interface GlobalTeacherVoiceSelectionInput {
  readonly voiceId?: string | null;
  /** Optional explicit override stored in `SpeechPreferences.voiceId` (e.g. `null` when choosing server default). */
  readonly storedVoiceId?: string | null;
  readonly gender?: VoiceGender;
  readonly region?: VoiceRegion;
  readonly speed?: number;
  readonly modelVersion?: string;
  readonly updatedAt?: number;
  readonly revertedSelectionAt?: number;
  readonly childId?: string | null;
  readonly persistToBackend?: (
    childId: string,
    payload: PendingTeacherVoicePersistPayload,
  ) => Promise<unknown>;
  readonly syncActiveServerSessionLock?: (input: {
    readonly sessionId: string;
    readonly voiceId: string;
  }) => Promise<unknown>;
}

export interface GlobalTeacherVoiceSelectionResult {
  readonly voiceId: string;
  readonly gender: VoiceGender;
  readonly region: VoiceRegion;
  readonly speed: number;
  readonly modelVersion: string;
  readonly updatedAt: number;
}

/**
 * Synchronizes EVERY cached & persisted SessionVoiceLock (both active in-memory
 * locks and any stored `viread.session-voice-lock.v1.*` entries in sessionStorage)
 * so resuming an older reading session never reverts to an outdated voice/gender.
 */
export function syncAllSessionVoiceLocks(input: {
  readonly voiceId: string;
  readonly gender: VoiceGender;
  readonly region: VoiceRegion;
  readonly speed: number;
  readonly modelVersion: string;
  readonly updatedAt?: number;
}): void {
  const sessionIds = new Set<string>(memoryLocks.keys());
  if (activeSessionId) {
    sessionIds.add(activeSessionId);
  }
  if (typeof window !== "undefined") {
    try {
      for (let i = 0; i < window.sessionStorage.length; i += 1) {
        const key = window.sessionStorage.key(i);
        if (key && key.startsWith(LOCK_STORAGE_PREFIX)) {
          const sid = key.slice(LOCK_STORAGE_PREFIX.length).trim();
          if (sid) sessionIds.add(sid);
        }
      }
    } catch {
      // Ignore restricted sessionStorage
    }
  }

  const lockedAt = new Date(
    voiceSelectionRevision(input.updatedAt ?? Date.now()),
  ).toISOString();
  const provider = inferProviderFromVoiceId(input.voiceId);
  const childId = getSpeechPreferencesMeta().childId;
  for (const sid of sessionIds) {
    const isRealSession = !isSyntheticClientVoiceSessionId(sid);
    const updatedLock: SessionVoiceLock = {
      sessionId: sid,
      childId,
      provider,
      voiceId: input.voiceId,
      gender: input.gender,
      region: input.region,
      modelVersion: input.modelVersion,
      speed: input.speed,
      lockedAt,
      ...(isRealSession ? { voiceSwitched: true } : {}),
    };
    memoryLocks.set(sid, updatedLock);
    if (isRealSession) {
      voiceSwitchedSessions.add(sid);
    }
    if (typeof window !== "undefined") {
      try {
        window.sessionStorage.setItem(
          `${LOCK_STORAGE_PREFIX}${sid}`,
          JSON.stringify(updatedLock),
        );
      } catch {
        // Ignore restricted sessionStorage
      }
    }
  }
  if (sessionIds.size > 0) {
    notifyLockListeners();
  }
}

/**
 * Single atomic entry point for changing the AI teacher voice/gender/region/speed
 * from ANY screen (Dashboard, Reading, Prep, Comprehension, Difficult Words).
 */
export function applyGlobalTeacherVoiceSelection(
  input: GlobalTeacherVoiceSelectionInput,
): GlobalTeacherVoiceSelectionResult {
  if (input.persistToBackend) rememberConfirmedVoice();
  const currentPrefs = getSpeechPreferences();
  const currentPolicy = getVoicePolicyPreferences();
  const currentEffectiveVoiceId = getEffectiveVoiceId();

  const targetRegion: VoiceRegion =
    input.region ??
    (input.voiceId
      ? inferRegionFromVoiceId(input.voiceId, currentPolicy.region)
      : inferRegionFromVoiceId(currentEffectiveVoiceId, currentPolicy.region));

  let targetVoiceId: string;
  let targetGender: VoiceGender;

  if (
    typeof input.voiceId === "string" &&
    /^[A-Za-z0-9_-]{1,100}$/.test(input.voiceId)
  ) {
    targetVoiceId = input.voiceId;
    targetGender = resolveVoiceGender(targetVoiceId, input.gender ?? null);
  } else if (input.gender) {
    targetGender = input.gender;
    targetVoiceId = getDefaultVoiceIdForRegionAndGender(
      targetRegion,
      targetGender,
    );
  } else if (input.region) {
    targetGender = resolveVoiceGender(
      currentEffectiveVoiceId,
      getSpeechPreferencesMeta().gender,
    );
    const currentVoiceRegion = inferRegionFromVoiceId(
      currentEffectiveVoiceId,
      currentPolicy.region,
    );
    targetVoiceId =
      currentVoiceRegion === targetRegion
        ? currentEffectiveVoiceId
        : getDefaultVoiceIdForRegionAndGender(targetRegion, targetGender);
  } else {
    targetVoiceId = currentEffectiveVoiceId;
    targetGender = resolveVoiceGender(
      targetVoiceId,
      getSpeechPreferencesMeta().gender,
    );
  }

  // Enforce provider policy: never keep a Google voice if Google TTS fallback is disabled.
  if (
    inferProviderFromVoiceId(targetVoiceId) === "google" &&
    (currentPolicy.providerMode !== "local_with_google_fallback" ||
      !currentPolicy.allowGoogleTtsFallback)
  ) {
    targetVoiceId = getDefaultVoiceIdForRegionAndGender(
      targetRegion,
      targetGender,
    );
  }

  const finalRegion = inferRegionFromVoiceId(targetVoiceId, targetRegion);
  const finalSpeed = clampSpeed(input.speed ?? currentPrefs.speed);
  const finalModelVersion = inferModelVersionForVoiceId(
    targetVoiceId,
    input.modelVersion ?? currentPolicy.modelVersion,
  );
  const prevActiveLock = getActiveSessionVoiceLock();
  const prevActiveLockedAtMs = prevActiveLock
    ? Date.parse(prevActiveLock.lockedAt)
    : 0;
  const minMonotonicStamp = Math.max(
    getSpeechPreferencesMeta().globalSelectionUpdatedAt,
    Number.isFinite(prevActiveLockedAtMs) ? prevActiveLockedAtMs : 0,
  );
  const finalUpdatedAt = voiceSelectionRevision(
    input.updatedAt ??
      Math.max(Date.now(), minMonotonicStamp > 0 ? minMonotonicStamp + 1 : 0),
  );

  // 1. Update local preferences (notifies useSpeechPreferences, useTeacherPersona, TtsPlayback)
  const storedVoiceId =
    input.storedVoiceId !== undefined ? input.storedVoiceId : targetVoiceId;
  const resolvedChildId =
    input.childId !== undefined
      ? input.childId
      : (getSpeechPreferencesMeta().childId ?? null);
  setSpeechPreferences({
    voiceId: storedVoiceId,
    gender: targetGender,
    speed: finalSpeed,
    updatedAt: finalUpdatedAt,
    globalSelectionUpdatedAt: finalUpdatedAt,
    revertedSelectionAt: input.revertedSelectionAt,
    childId: resolvedChildId,
  });
  // Keep child hydration cache consistent so switching Child A -> Child B (change voice) -> Child A
  // always restores Child A's persisted voice instead of skipping due to a stale cache key.
  lastHydratedChildVoiceKey = resolvedChildId
    ? `${resolvedChildId}:${targetVoiceId}:${targetGender}:${finalRegion}:${finalSpeed}:${finalUpdatedAt}`
    : null;

  // 2. Update voice policy region & model version
  setVoicePolicyPreferences({
    region: finalRegion,
    modelVersion: finalModelVersion,
  });

  // 3. Synchronize ALL active & stored SessionVoiceLocks
  syncAllSessionVoiceLocks({
    voiceId: targetVoiceId,
    gender: targetGender,
    region: finalRegion,
    speed: finalSpeed,
    modelVersion: finalModelVersion,
    updatedAt: finalUpdatedAt,
  });

  // 4. Clear pinned browser voices & client TTS caches
  invalidateRegisteredVoiceCaches();

  // 5. Resync server-side SessionVoiceLock if an active reading session is locked
  if (
    prevActiveLock &&
    !isSyntheticClientVoiceSessionId(prevActiveLock.sessionId) &&
    prevActiveLock.voiceId !== targetVoiceId &&
    typeof input.syncActiveServerSessionLock === "function"
  ) {
    const change = captureSessionVoiceSwitch(
      prevActiveLock.sessionId,
      targetVoiceId,
    );
    void input
      .syncActiveServerSessionLock({
        sessionId: prevActiveLock.sessionId,
        voiceId: targetVoiceId,
      })
      .then(change.acknowledge)
      .catch(() => undefined);
  }

  // 6. Persist to backend child profile settings (queue retryable failures durably)
  if (input.childId && typeof input.persistToBackend === "function") {
    const targetChildId = input.childId;
    const persistPayload: PendingTeacherVoicePersistPayload = {
      voice_id: targetVoiceId,
      gender: targetGender,
      region: finalRegion,
      speed: finalSpeed,
      updated_at: finalUpdatedAt,
    };
    void persistTeacherVoiceChoice(
      targetChildId,
      persistPayload,
      input.persistToBackend,
    );
  }

  return {
    voiceId: targetVoiceId,
    gender: targetGender,
    region: finalRegion,
    speed: finalSpeed,
    modelVersion: finalModelVersion,
    updatedAt: finalUpdatedAt,
  };
}

let lastHydratedChildVoiceKey: string | null = null;

/**
 * Hydrates the global AI teacher voice selection from a child's persisted
 * `settings.voice_preferences` (e.g., when switching child profiles or signing in
 * on another device). Does not trigger a redundant backend PATCH.
 */
export function hydrateTeacherVoiceFromChildProfile(
  child:
    | {
        readonly id: string;
        readonly settings?: Record<string, unknown> | null;
      }
    | null
    | undefined,
  options?: {
    readonly force?: boolean;
    /** Set only after matching the loaded child to this reading session. */
    readonly readingSessionId?: string;
    readonly syncActiveServerSessionLock?: (input: {
      readonly sessionId: string;
      readonly voiceId: string;
    }) => Promise<unknown>;
  },
): GlobalTeacherVoiceSelectionResult | null {
  if (!child?.id) {
    lastHydratedChildVoiceKey = null;
    return null;
  }
  const raw =
    child.settings && typeof child.settings === "object"
      ? (child.settings as Record<string, unknown>).voice_preferences
      : undefined;
  const rec = voiceForHydration(child.id, raw);
  const rawVoiceId =
    rec &&
    typeof rec.voice_id === "string" &&
    /^[A-Za-z0-9_-]{1,100}$/.test(rec.voice_id)
      ? rec.voice_id
      : null;

  const currentMeta = getSpeechPreferencesMeta();
  const isSiblingSwitch = Boolean(
    currentMeta.childId && currentMeta.childId !== child.id,
  );
  if (!rawVoiceId) {
    lastHydratedChildVoiceKey = null;
    // Prevent sibling voice leak: if the currently active voice explicitly belonged to
    // ANOTHER child profile, reset cleanly to the default female northern voice for this child.
    // Khi đổi sang bé chưa có giọng riêng, đưa thiết lập của bé trước về mặc định để hai hồ sơ
    // không dùng nhầm giọng nhau.
    if (isSiblingSwitch) {
      const activeLock = getActiveSessionVoiceLock();
      const alreadyDefault =
        getEffectiveVoiceId() === DEFAULT_LOCAL_VOICE_ID &&
        getEffectiveTeacherPersona().gender === "female" &&
        getVoicePolicyPreferences().region === "north" &&
        getSpeechPreferences().speed === DEFAULT_SPEED &&
        (!activeLock ||
          (activeLock.voiceId === DEFAULT_LOCAL_VOICE_ID &&
            activeLock.gender === "female" &&
            activeLock.speed === DEFAULT_SPEED));
      if (alreadyDefault) {
        setSpeechPreferencesMeta({
          gender: "female",
          updatedAt: 0,
          globalSelectionUpdatedAt: 0,
          childId: child.id,
        });
        return {
          voiceId: DEFAULT_LOCAL_VOICE_ID,
          gender: "female",
          region: "north",
          speed: DEFAULT_SPEED,
          modelVersion: getVoicePolicyPreferences().modelVersion,
          updatedAt: 0,
        };
      }
      return applyGlobalTeacherVoiceSelection({
        voiceId: DEFAULT_LOCAL_VOICE_ID,
        storedVoiceId: null,
        gender: "female",
        region: "north",
        speed: DEFAULT_SPEED,
        updatedAt: 0,
        childId: child.id,
        syncActiveServerSessionLock: options?.syncActiveServerSessionLock,
      });
    }
    if (currentMeta.globalSelectionUpdatedAt > 0 && !currentMeta.childId) {
      bindUnassignedVoice(child.id);
    } else if (!currentMeta.childId) {
      // The very first lesson already belongs to this reader. Opening it
      // must not create a choice newer than the first real profile save.
      const opening =
        activeSessionId && options?.readingSessionId === activeSessionId
          ? getSessionVoiceLock(activeSessionId)
          : null;
      setSpeechPreferencesMeta({ childId: child.id });
      if (
        opening &&
        !opening.childId &&
        opening.sessionId === activeSessionId &&
        !isLegacyExternalVoiceId(opening.voiceId)
      ) {
        // Attach only this lesson's existing voice. There is no new global
        // selection, server switch, or permission to reassign a sibling lock.
        storeSessionVoiceLock({
          ...opening,
          childId: child.id,
          lockedAt: new Date(0).toISOString(),
        });
        notifyLockListeners();
      }
    }
    return null;
  }

  const rawGender: VoiceGender =
    rec?.gender === "male" || rec?.gender === "female"
      ? rec.gender
      : resolveVoiceGender(rawVoiceId);
  const rawRegion: VoiceRegion =
    rec?.region === "north" ||
    rec?.region === "central" ||
    rec?.region === "south"
      ? rec.region
      : inferRegionFromVoiceId(rawVoiceId, "north");
  const rawSpeed =
    typeof rec?.speed === "number"
      ? clampSpeed(rec.speed)
      : isSiblingSwitch
        ? DEFAULT_SPEED
        : getSpeechPreferences().speed;
  const rawUpdatedAt = voiceSelectionRevision(rec?.updated_at);

  const key = `${child.id}:${rawVoiceId}:${rawGender}:${rawRegion}:${rawSpeed}:${rawUpdatedAt}`;
  if (
    !options?.force &&
    !isSiblingSwitch &&
    lastHydratedChildVoiceKey === key
  ) {
    return null;
  }

  // If the user just explicitly chose a voice on Dashboard BEFORE selecting any child,
  // bind that newer pre-child selection to this child instead of overwriting it with an older DB preference.
  if (
    !currentMeta.childId &&
    currentMeta.globalSelectionUpdatedAt > 0 &&
    (rawUpdatedAt === 0 || currentMeta.globalSelectionUpdatedAt > rawUpdatedAt)
  ) {
    bindUnassignedVoice(child.id);
    return null;
  }

  // Never overwrite a newer local selection for the SAME child (even when force=true on child card re-click).
  const sameChildPrefix = `${child.id}:`;
  const isSameChild = currentMeta.childId
    ? currentMeta.childId === child.id
    : lastHydratedChildVoiceKey?.startsWith(sameChildPrefix);
  if (
    isSameChild &&
    currentMeta.updatedAt > 0 &&
    (rawUpdatedAt === 0 || currentMeta.updatedAt > rawUpdatedAt)
  ) {
    return null;
  }

  const currentPolicy = getVoicePolicyPreferences();
  const effectiveTargetVoiceId =
    inferProviderFromVoiceId(rawVoiceId) === "google" &&
    (currentPolicy.providerMode !== "local_with_google_fallback" ||
      !currentPolicy.allowGoogleTtsFallback)
      ? getDefaultVoiceIdForRegionAndGender(rawRegion, rawGender)
      : rawVoiceId;
  const finalRegion = inferRegionFromVoiceId(effectiveTargetVoiceId, rawRegion);
  const finalModelVersion = inferModelVersionForVoiceId(
    effectiveTargetVoiceId,
    currentPolicy.modelVersion,
  );
  // A missing server timestamp is not a new user choice. Never borrow a
  // sibling's clock, even if they happen to use the same voice and speed.
  const effectiveUpdatedAt = rawUpdatedAt;
  const activeLock = getActiveSessionVoiceLock();
  const lockMatches =
    !activeLock ||
    (activeLock.voiceId === effectiveTargetVoiceId &&
      activeLock.gender === rawGender &&
      activeLock.region === finalRegion &&
      activeLock.speed === rawSpeed);
  const activeVoiceMatches =
    lockMatches &&
    getEffectiveVoiceId() === effectiveTargetVoiceId &&
    getEffectiveTeacherPersona().gender === rawGender &&
    currentPolicy.region === finalRegion &&
    getSpeechPreferences().speed === rawSpeed;

  // Avoid firing preference/policy change listeners (which call `TtsPlayback.stop()`)
  // when background hydration resolves for the exact voice/gender/region/speed already playing.
  if (activeVoiceMatches) {
    const nextStamp = isSiblingSwitch
      ? effectiveUpdatedAt
      : Math.max(currentMeta.updatedAt, effectiveUpdatedAt);
    setSpeechPreferencesMeta({
      gender: rawGender,
      updatedAt: nextStamp,
      globalSelectionUpdatedAt: isSiblingSwitch
        ? nextStamp
        : Math.max(currentMeta.globalSelectionUpdatedAt, nextStamp),
      childId: child.id,
    });
    lastHydratedChildVoiceKey = key;
    return {
      voiceId: effectiveTargetVoiceId,
      gender: rawGender,
      region: finalRegion,
      speed: rawSpeed,
      modelVersion: finalModelVersion,
      updatedAt: nextStamp,
    };
  }

  const applied = applyGlobalTeacherVoiceSelection({
    voiceId: rawVoiceId,
    gender: rawGender,
    region: rawRegion,
    speed: rawSpeed,
    updatedAt: effectiveUpdatedAt,
    revertedSelectionAt:
      isSameChild && currentMeta.globalSelectionUpdatedAt === effectiveUpdatedAt
        ? effectiveUpdatedAt
        : undefined,
    childId: child.id,
    syncActiveServerSessionLock: options?.syncActiveServerSessionLock,
  });
  lastHydratedChildVoiceKey = key;
  return applied;
}

/**
 * Clears persisted teacher voice preferences and session voice locks on sign-out
 * or parent account switch so one family's voice selection never leaks to another account.
 */
export function resetTeacherVoiceForActorSwitch(): void {
  clearTabTeacherVoice();
  if (typeof window !== "undefined") {
    try {
      window.localStorage.removeItem(PENDING_VOICE_PERSIST_STORAGE_KEY);
    } catch {
      // Session locks have already been cleared even if storage is restricted.
    }
  }
  resetSpeechPreferencesForActorSwitch();
  setVoicePolicyPreferences(DEFAULT_POLICY);
  invalidateRegisteredVoiceCaches();
}

// A sign-out in another tab must drop our session locks without writing to
// shared storage, which might already belong to the next signed-in family.
function clearTabTeacherVoice() {
  forgetPendingVoiceWork();
  lastHydratedChildVoiceKey = null;
  previousSessionIds.length = 0;
  activeSessionId = null;
  memoryLocks.clear();
  voiceSwitchedSessions.clear();
  utteranceAudits.clear();
  clearSessionLocalVoiceUnconfiguredMisses();
  if (typeof window !== "undefined") {
    try {
      const keysToRemove: string[] = [];
      for (let i = 0; i < window.sessionStorage.length; i += 1) {
        const k = window.sessionStorage.key(i);
        if (k && k.startsWith(LOCK_STORAGE_PREFIX)) {
          keysToRemove.push(k);
        }
      }
      for (const k of keysToRemove) {
        window.sessionStorage.removeItem(k);
      }
    } catch {
      // Ignore restricted sessionStorage
    }
  }
  notifyLockListeners();
}

// A response can acknowledge only the selection present when synthesis began.
// Hold the actual lock object, as two rapid choices may have the same voice ID.
const explicitlyApprovedLocks = new WeakSet<SessionVoiceLock>();
export function captureSessionVoiceSwitch(
  sessionId: string | null,
  voiceId: string,
) {
  const id = sessionId?.trim();
  const generation = voiceActorGeneration;
  const selection = getSpeechPreferencesMeta();
  let lock = id ? getSessionVoiceLock(id) : null;
  const current = () =>
    Boolean(
      id &&
      generation === voiceActorGeneration &&
      getSpeechPreferencesMeta().childId === selection.childId &&
      getSpeechPreferencesMeta().globalSelectionUpdatedAt ===
        selection.globalSelectionUpdatedAt &&
      getSessionVoiceLock(id) === lock,
    );
  return {
    pending: () =>
      current() &&
      hasPendingSessionVoiceSwitch(id) &&
      (!lock || lock.voiceId === voiceId || explicitlyApprovedLocks.has(lock)),
    approveRetry: () => {
      if (!id || !current() || (lock && lock.voiceId !== voiceId)) return false;
      approveSessionVoiceSwitch(id);
      lock = getSessionVoiceLock(id);
      return true;
    },
    acknowledge: () => {
      if (current()) clearPendingSessionVoiceSwitch(id);
    },
  };
}

export function approveSessionVoiceSwitch(
  sessionId: string | null | undefined,
): void {
  const clean = (sessionId ?? "").trim();
  if (!clean || isSyntheticClientVoiceSessionId(clean)) return;
  voiceSwitchedSessions.add(clean);
  const existing = getSessionVoiceLock(clean);
  if (existing && !existing.voiceSwitched) {
    const next: SessionVoiceLock = { ...existing, voiceSwitched: true };
    explicitlyApprovedLocks.add(next);
    memoryLocks.set(clean, next);
    if (typeof window !== "undefined") {
      try {
        window.sessionStorage.setItem(
          `${LOCK_STORAGE_PREFIX}${clean}`,
          JSON.stringify(next),
        );
      } catch {
        // Ignore restricted sessionStorage
      }
    }
  }
}

export function clearPendingSessionVoiceSwitch(
  sessionId: string | null | undefined,
): void {
  const clean = (sessionId ?? "").trim();
  if (!clean) return;
  voiceSwitchedSessions.delete(clean);
  const existing = memoryLocks.get(clean);
  if (existing?.voiceSwitched) {
    const next: SessionVoiceLock = {
      sessionId: existing.sessionId,
      childId: existing.childId ?? null,
      provider: existing.provider,
      voiceId: existing.voiceId,
      gender: existing.gender,
      region: existing.region,
      modelVersion: existing.modelVersion,
      speed: existing.speed,
      lockedAt: existing.lockedAt,
    };
    memoryLocks.set(clean, next);
    if (typeof window !== "undefined") {
      try {
        window.sessionStorage.setItem(
          `${LOCK_STORAGE_PREFIX}${clean}`,
          JSON.stringify(next),
        );
      } catch {
        // Ignore restricted sessionStorage
      }
    }
  }
}

export function hasPendingSessionVoiceSwitch(
  sessionId: string | null | undefined,
): boolean {
  const clean = (sessionId ?? "").trim();
  if (!clean || isSyntheticClientVoiceSessionId(clean)) return false;
  if (voiceSwitchedSessions.has(clean)) return true;
  return Boolean(getSessionVoiceLock(clean)?.voiceSwitched);
}

let pendingUnboundVoicePersistForChildId: string | null = null;

export interface PendingTeacherVoicePersistPayload {
  readonly voice_id: string;
  readonly gender: VoiceGender;
  readonly region: VoiceRegion;
  readonly speed: number;
  readonly updated_at: number;
}

function isPermanentVoicePersistError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const status = (error as { status?: unknown }).status;
  return (
    typeof status === "number" &&
    (status === 400 ||
      status === 401 ||
      status === 403 ||
      status === 404 ||
      status === 422)
  );
}

function parseVoiceChoice(
  raw: unknown,
): PendingTeacherVoicePersistPayload | null {
  if (!raw || typeof raw !== "object") return null;
  const rec = raw as Record<string, unknown>;
  if (
    typeof rec.voice_id !== "string" ||
    !/^[A-Za-z0-9_-]{1,100}$/.test(rec.voice_id) ||
    (rec.gender !== "female" && rec.gender !== "male") ||
    (rec.region !== "north" &&
      rec.region !== "central" &&
      rec.region !== "south") ||
    typeof rec.speed !== "number" ||
    !Number.isFinite(rec.speed) ||
    typeof rec.updated_at !== "number" ||
    !Number.isSafeInteger(rec.updated_at) ||
    voiceSelectionRevision(rec.updated_at) !== rec.updated_at
  )
    return null;
  return {
    voice_id: rec.voice_id,
    gender: rec.gender,
    region: rec.region,
    speed: clampSpeed(rec.speed),
    updated_at: rec.updated_at,
  };
}

// A newer tab may already be editing this child when the older save returns.
// Keep its rollback target only for the lifetime of the pending edit. Never
// include it in an API request or use it to select a different profile.
type QueuedVoiceChoice = PendingTeacherVoicePersistPayload & {
  readonly previous?: PendingTeacherVoicePersistPayload;
};

function readPendingTeacherVoicePersists(): Record<string, QueuedVoiceChoice> {
  if (typeof window === "undefined") return {};
  try {
    const raw = window.localStorage.getItem(PENDING_VOICE_PERSIST_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return {};
    }
    const clean: Record<string, QueuedVoiceChoice> = {};
    for (const [cId, val] of Object.entries(parsed)) {
      const choice = parseVoiceChoice(val);
      if (!cId || !choice) continue;
      const previous = parseVoiceChoice(
        (val as Record<string, unknown>).previous,
      );
      clean[cId] =
        previous && previous.updated_at < choice.updated_at
          ? { ...choice, previous }
          : choice;
    }
    return clean;
  } catch {
    return {};
  }
}

function writePendingTeacherVoicePersists(
  entries: Record<string, QueuedVoiceChoice>,
): void {
  if (typeof window === "undefined") return;
  try {
    const keys = Object.keys(entries);
    if (keys.length === 0) {
      window.localStorage.removeItem(PENDING_VOICE_PERSIST_STORAGE_KEY);
    } else {
      window.localStorage.setItem(
        PENDING_VOICE_PERSIST_STORAGE_KEY,
        JSON.stringify(entries),
      );
    }
  } catch {
    // Ignore storage quota / private mode failures.
  }
}

function enqueuePendingTeacherVoicePersist(
  childId: string,
  payload: PendingTeacherVoicePersistPayload,
): void {
  const cleanId = childId.trim();
  if (!cleanId) return;
  const current = readPendingTeacherVoicePersists();
  const prev = current[cleanId];
  if (prev && prev.updated_at > payload.updated_at) return;
  const recent = recentTeacherChoices.get(cleanId);
  const previous =
    prev?.previous && prev.previous.updated_at > (recent?.updated_at ?? -1)
      ? prev.previous
      : recent;
  current[cleanId] =
    previous && previous.updated_at < payload.updated_at
      ? { ...payload, previous }
      : payload;
  writePendingTeacherVoicePersists(current);
}

// Each in-flight write owns only its own completion. A later choice, a successful
// retry or a change of account may have invalidated it while the network was down.
const activeVoicePersists = new Map<
  string,
  PendingTeacherVoicePersistPayload
>();
let voiceActorGeneration = 0;

// The dashboard list can predate a PATCH or be re-used after a child switch.
// Keep the last confirmed choice separate from pending optimistic edits.
const recentTeacherChoices = new Map<
  string,
  PendingTeacherVoicePersistPayload
>();

function rememberConfirmedVoice() {
  // A reset stores null locally, but has a real effective speaker. Snapshot
  // it before a new edit or a change of profile, including cross-tab updates.
  const meta = getSpeechPreferencesMeta();
  const id = meta.childId;
  const stamp = meta.globalSelectionUpdatedAt;
  if (
    !id ||
    (!stamp && !getSpeechPreferences().voiceId) ||
    stamp <= (recentTeacherChoices.get(id)?.updated_at ?? -1) ||
    activeVoicePersists.get(id)?.updated_at === stamp ||
    readPendingTeacherVoicePersists()[id]?.updated_at === stamp
  )
    return;
  const voiceId = getEffectiveVoiceId(true);
  recentTeacherChoices.set(id, {
    voice_id: voiceId,
    gender: resolveVoiceGender(voiceId, meta.gender),
    region: inferRegionFromVoiceId(voiceId, getVoicePolicyPreferences().region),
    speed: getSpeechPreferences().speed,
    updated_at: stamp,
  });
}

function voiceForHydration(id: string, raw: unknown) {
  rememberConfirmedVoice();
  const remote =
    raw && typeof raw === "object"
      ? (raw as Record<string, unknown>)
      : undefined;
  const savedAt =
    typeof remote?.voice_id === "string" &&
    /^[A-Za-z0-9_-]{1,100}$/.test(remote.voice_id)
      ? voiceSelectionRevision(remote.updated_at)
      : 0;
  const queued = readPendingTeacherVoicePersists()[id];
  const recent = recentTeacherChoices.get(id);
  const local =
    queued && (!recent || queued.updated_at > recent.updated_at)
      ? queued
      : recent;
  if (!local) return remote;
  if (local.updated_at > savedAt) return local;
  if (queued) removePendingTeacherVoicePersist(id, queued);
  if (local.updated_at < savedAt) recentTeacherChoices.delete(id);
  return remote;
}

function forgetPendingVoiceWork(): void {
  voiceActorGeneration += 1;
  activeVoicePersists.clear();
  recentTeacherChoices.clear();
  pendingUnboundVoicePersistForChildId = null;
}

function sameVoicePersist(
  a: PendingTeacherVoicePersistPayload | undefined,
  b: PendingTeacherVoicePersistPayload,
): boolean {
  return (
    a?.updated_at === b.updated_at &&
    a.voice_id === b.voice_id &&
    a.speed === b.speed &&
    a.region === b.region &&
    a.gender === b.gender
  );
}

function bindUnassignedVoice(childId: string): void {
  const meta = getSpeechPreferencesMeta();
  const prefs = getSpeechPreferences();
  const voiceId = prefs.voiceId ?? getEffectiveVoiceId();
  pendingUnboundVoicePersistForChildId = childId;
  // Capture the actual selected voice now. The next online event may happen
  // after a different child has opened a book.
  enqueuePendingTeacherVoicePersist(childId, {
    voice_id: voiceId,
    gender: resolveVoiceGender(voiceId, meta.gender),
    region: inferRegionFromVoiceId(voiceId, getVoicePolicyPreferences().region),
    speed: clampSpeed(prefs.speed),
    updated_at: meta.globalSelectionUpdatedAt,
  });
  setSpeechPreferencesMeta({ ...meta, childId });
}

function removePendingTeacherVoicePersist(
  childId: string,
  payload: PendingTeacherVoicePersistPayload,
): void {
  const current = readPendingTeacherVoicePersists();
  const queued = current[childId];
  if (
    !queued ||
    queued.updated_at > payload.updated_at ||
    (queued.updated_at === payload.updated_at &&
      !sameVoicePersist(queued, payload))
  )
    return;
  delete current[childId];
  writePendingTeacherVoicePersists(current);
}

type VoicePersist = NonNullable<
  GlobalTeacherVoiceSelectionInput["persistToBackend"]
>;

function restoreConfirmedVoice(id: string, rejectedAt: number) {
  // Revert the voice, speed and locks together. A speed-only edit must
  // never be able to submit the rejected speaker again.
  const previous = recentTeacherChoices.get(id);
  applyGlobalTeacherVoiceSelection({
    childId: id,
    voiceId: previous?.voice_id ?? DEFAULT_LOCAL_VOICE_ID,
    storedVoiceId: previous?.voice_id ?? null,
    gender: previous?.gender ?? "female",
    region: previous?.region ?? "north",
    speed: previous?.speed ?? DEFAULT_SPEED,
    updatedAt: previous?.updated_at ?? 0,
    revertedSelectionAt: rejectedAt,
  });
}

function acknowledgeVoiceChoice(
  id: string,
  confirmed: PendingTeacherVoicePersistPayload,
  request: PendingTeacherVoicePersistPayload,
  verifiedResponse: boolean,
) {
  const previous = recentTeacherChoices.get(id);
  if (previous && previous.updated_at > confirmed.updated_at) return;
  recentTeacherChoices.set(id, confirmed);
  const queue = readPendingTeacherVoicePersists();
  const waiting = queue[id];
  if (waiting) {
    if (
      waiting.updated_at > confirmed.updated_at &&
      confirmed.updated_at > (waiting.previous?.updated_at ?? -1)
    ) {
      queue[id] = { ...waiting, previous: confirmed };
      writePendingTeacherVoicePersists(queue);
    }
    return;
  }
  // If the newer edit was already refused, a late, verified save can still
  // replace its rollback target. Never displace an unrelated active choice.
  if (activeVoicePersists.has(id) && activeVoicePersists.get(id) !== request)
    return;
  const target = previous ?? {
    voice_id: DEFAULT_LOCAL_VOICE_ID,
    speed: DEFAULT_SPEED,
    updated_at: 0,
  };
  const rejectedAt = verifiedResponse
    ? getSharedVoiceRollback(id, previous)
    : undefined;
  const localRollback = getSpeechPreferencesMeta().revertedSelectionAt;
  if (rejectedAt && request.updated_at < rejectedAt) {
    restoreConfirmedVoice(id, rejectedAt);
  } else if (
    localRollback &&
    request.updated_at < localRollback &&
    ownsSpeechSelection(id, target)
  ) {
    restoreConfirmedVoice(id, localRollback);
  }
}

export async function persistTeacherVoiceChoice(
  childId: string,
  payload: PendingTeacherVoicePersistPayload,
  persistFn: VoicePersist,
): Promise<boolean> {
  const id = childId.trim();
  if (!id) return false;
  ensurePolicyStorageSync();
  const active = activeVoicePersists.get(id);
  if (active && active.updated_at >= payload.updated_at) return false;
  const queued = readPendingTeacherVoicePersists()[id];
  if (queued && queued.updated_at > payload.updated_at) return false;
  const generation = voiceActorGeneration;
  const ownsWrite = () =>
    generation === voiceActorGeneration &&
    activeVoicePersists.get(id) === payload;
  activeVoicePersists.set(id, payload);
  // A reload can cancel a request before its rejection handler runs.
  if (!sameVoicePersist(queued, payload))
    enqueuePendingTeacherVoicePersist(id, payload);
  if (pendingUnboundVoicePersistForChildId === id)
    pendingUnboundVoicePersistForChildId = null;
  try {
    const response = await persistFn(id, payload);
    if (generation !== voiceActorGeneration) return false;
    const profile =
      response && typeof response === "object"
        ? (response as {
            id?: unknown;
            settings?: Record<string, unknown> | null;
          })
        : undefined;
    if (profile?.id !== undefined && profile.id !== id) return false;
    const saved = parseVoiceChoice(profile?.settings?.voice_preferences);
    if (saved && saved.updated_at < payload.updated_at) return false;
    const current = ownsWrite();
    // Only a response that identifies the same child and the saved revision
    // can change the rollback target once another edit owns this tab.
    if (!current && (profile?.id !== id || !saved)) return false;
    if (current) removePendingTeacherVoicePersist(id, payload);
    const confirmed = profile?.id === id && saved ? saved : payload;
    acknowledgeVoiceChoice(
      id,
      confirmed,
      payload,
      profile?.id === id && !!saved,
    );
    // An older request may be the first one to observe a newer save from
    // another device. Compare the returned revision, not the request order.
    // Recheck shared storage before touching a tab whose owner may have changed.
    const revision = getSpeechPreferencesMeta().globalSelectionUpdatedAt;
    const newerOnServer =
      profile?.id === id &&
      saved &&
      saved.updated_at > payload.updated_at &&
      saved.updated_at > revision &&
      saved.updated_at >
        (readPendingTeacherVoicePersists()[id]?.updated_at ?? -1) &&
      ownsSpeechSelection(id, {
        voice_id: getEffectiveVoiceId(true),
        speed: getSpeechPreferences().speed,
        updated_at: revision,
      });
    if (
      recentTeacherChoices.get(id) === confirmed &&
      (newerOnServer ||
        (current &&
          !sameVoicePersist(confirmed, payload) &&
          ownsSpeechSelection(id, payload)))
    ) {
      hydrateTeacherVoiceFromChildProfile(
        { id, settings: { voice_preferences: confirmed } },
        { force: true },
      );
    }
    return current;
  } catch (error) {
    if (!ownsWrite()) return false;
    if (isPermanentVoicePersistError(error)) {
      const pending = readPendingTeacherVoicePersists()[id];
      if (
        sameVoicePersist(pending, payload) &&
        pending?.previous &&
        pending.previous.updated_at >
          (recentTeacherChoices.get(id)?.updated_at ?? -1)
      ) {
        recentTeacherChoices.set(id, pending.previous);
      }
      removePendingTeacherVoicePersist(id, payload);
      if (ownsSpeechSelection(id, payload))
        restoreConfirmedVoice(id, payload.updated_at);
    }
    return false;
  } finally {
    if (ownsWrite()) activeVoicePersists.delete(id);
  }
}

export async function flushPendingTeacherVoicePersists(
  persistFn: VoicePersist,
): Promise<number> {
  const generation = voiceActorGeneration;
  const queued = readPendingTeacherVoicePersists();
  let flushedCount = 0;
  for (const [childId, payload] of Object.entries(queued)) {
    if (generation !== voiceActorGeneration) break;
    if (
      activeVoicePersists.has(childId) ||
      !sameVoicePersist(readPendingTeacherVoicePersists()[childId], payload)
    )
      continue;
    const request = parseVoiceChoice(payload);
    if (
      request &&
      (await persistTeacherVoiceChoice(childId, request, persistFn))
    )
      flushedCount += 1;
  }
  return flushedCount;
}

export function consumePendingUnboundVoicePersist(
  childId: string | null | undefined,
): boolean {
  const clean = (childId ?? "").trim();
  if (!clean || pendingUnboundVoicePersistForChildId !== clean) {
    return false;
  }
  pendingUnboundVoicePersistForChildId = null;
  return true;
}

export function resetVoiceLockAndPolicyForTests(): void {
  speechUploadParent = null;
  cachedPolicy = null;
  activeSessionId = null;
  previousSessionIds.length = 0;
  lastHydratedChildVoiceKey = null;
  forgetPendingVoiceWork();
  memoryLocks.clear();
  voiceSwitchedSessions.clear();
  utteranceAudits.clear();
  clearSessionDeviceTransports();
  clearSessionLocalVoiceUnconfiguredMisses();
  if (typeof window !== "undefined") {
    try {
      window.localStorage.removeItem(PENDING_VOICE_PERSIST_STORAGE_KEY);
    } catch {
      // Ignore storage failures
    }
  }
}
