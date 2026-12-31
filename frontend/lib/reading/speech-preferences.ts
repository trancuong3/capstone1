/**
 * Child-friendly AI teacher voice choices, remembered locally and synced
 * across tabs + persisted per child profile.
 */

import {
  inferIntrinsicVoiceGender,
  normalizeVoiceGender,
  type VoiceGender,
} from "@/lib/reading/voice-persona";

export const SPEED_MIN = 0.7;
export const SPEED_MAX = 1.2;
export const SPEED_STEP = 0.05;
export const DEFAULT_SPEED = 0.9;
export const VOLUME_MIN = 0.2;
export const VOLUME_MAX = 1.0;
export const VOLUME_STEP = 0.05;
export const DEFAULT_VOLUME = 1.0;

export interface SpeechPreferences {
  /** `null` means the server's default voice (female north). */
  readonly voiceId: string | null;
  readonly speed: number;
}

export interface SpeechPreferencesMeta {
  readonly gender: VoiceGender;
  readonly updatedAt: number;
  /** Timestamp stamped ONLY by explicit global teacher voice switches (not bare low-level setSpeechPreferences). */
  readonly globalSelectionUpdatedAt: number;
  /** Optimistic revision displaced by a refusal or a tied server decision. */
  readonly revertedSelectionAt?: number;
  /** Child profile ID that currently owns this active voice preference (null when unassigned). */
  readonly childId?: string | null;
}

export const SPEECH_PREFERENCES_STORAGE_KEY = "viread.speech-preferences.v1";
export const SPEECH_PREFERENCES_META_STORAGE_KEY =
  "viread.speech-preferences.meta.v1";
export const SPEECH_VOLUME_STORAGE_KEY = "viread.speech-volume.v1";
const DEFAULT_PREFERENCES: SpeechPreferences = {
  voiceId: null,
  speed: DEFAULT_SPEED,
};
const DEFAULT_META: SpeechPreferencesMeta = {
  gender: "female",
  updatedAt: 0,
  globalSelectionUpdatedAt: 0,
  childId: null,
};

type Listener = () => void;
const listeners = new Set<Listener>();
const ownerListeners = new Set<Listener>();

/** Audio for a previous profile must stop even if the next voice is identical. */
export function subscribeSpeechOwnerChange(listener: Listener): () => void {
  // A device-only player may start without reading any named voice first.
  // Capture the current owner so a subsequent change in another tab stops it.
  getSpeechPreferencesMeta();
  ownerListeners.add(listener);
  return () => {
    ownerListeners.delete(listener);
  };
}

function notifyOwnerChange(): void {
  ownerListeners.forEach((listener) => listener());
}
let cached: SpeechPreferences | null = null;
let cachedMeta: SpeechPreferencesMeta | null = null;
let cachedVolume: number | null = null;
let storageSyncInstalled = false;

export function clampSpeed(value: number): number {
  if (!Number.isFinite(value)) return DEFAULT_SPEED;
  const stepped = Math.round(value / SPEED_STEP) * SPEED_STEP;
  return Number(Math.min(SPEED_MAX, Math.max(SPEED_MIN, stepped)).toFixed(2));
}

export function clampVolume(value: number): number {
  if (!Number.isFinite(value)) return DEFAULT_VOLUME;
  const stepped = Math.round(value / VOLUME_STEP) * VOLUME_STEP;
  return Number(Math.min(VOLUME_MAX, Math.max(VOLUME_MIN, stepped)).toFixed(2));
}

function sanitize(value: unknown): SpeechPreferences {
  if (typeof value !== "object" || value === null) return DEFAULT_PREFERENCES;
  const record = value as Record<string, unknown>;
  const voiceId =
    typeof record.voiceId === "string" &&
    /^[A-Za-z0-9_-]{1,100}$/.test(record.voiceId)
      ? record.voiceId
      : null;
  const speed =
    typeof record.speed === "number" ? clampSpeed(record.speed) : DEFAULT_SPEED;
  return { voiceId, speed };
}

// The same revision is also serialized into an ISO session lock.
export function voiceSelectionRevision(value: unknown): number {
  return typeof value === "number" && value > 0 && value < 8_640_000_000_000_000
    ? Math.floor(value)
    : 0;
}

function sanitizeMeta(
  value: unknown,
  voiceId: string | null,
): SpeechPreferencesMeta {
  const record =
    typeof value === "object" && value !== null
      ? (value as Record<string, unknown>)
      : {};
  const explicitGender =
    typeof record.gender === "string"
      ? normalizeVoiceGender(record.gender)
      : null;
  const gender: VoiceGender =
    (voiceId ? inferIntrinsicVoiceGender(voiceId) : null) ??
    explicitGender ??
    "female";
  const updatedAt = voiceSelectionRevision(record.updatedAt);
  const globalSelectionUpdatedAt = voiceSelectionRevision(
    record.globalSelectionUpdatedAt,
  );
  const revertedSelectionAt = voiceSelectionRevision(
    record.revertedSelectionAt,
  );
  const childId =
    typeof record.childId === "string" &&
    record.childId.trim().length > 0 &&
    record.childId.trim().length <= 100
      ? record.childId.trim()
      : null;
  return {
    gender,
    updatedAt,
    globalSelectionUpdatedAt,
    childId,
    ...(childId &&
    revertedSelectionAt > 0 &&
    revertedSelectionAt >= globalSelectionUpdatedAt
      ? { revertedSelectionAt }
      : {}),
  };
}

function read(): SpeechPreferences {
  try {
    const raw = window.localStorage.getItem(SPEECH_PREFERENCES_STORAGE_KEY);
    return raw ? sanitize(JSON.parse(raw)) : DEFAULT_PREFERENCES;
  } catch {
    // Private mode or blocked storage: keep working with defaults.
    return DEFAULT_PREFERENCES;
  }
}

function readMeta(voiceId: string | null): SpeechPreferencesMeta {
  try {
    const raw = window.localStorage.getItem(
      SPEECH_PREFERENCES_META_STORAGE_KEY,
    );
    return raw
      ? sanitizeMeta(JSON.parse(raw), voiceId)
      : sanitizeMeta(null, voiceId);
  } catch {
    return sanitizeMeta(null, voiceId);
  }
}

function readVolume(): number {
  if (typeof window === "undefined") return DEFAULT_VOLUME;
  try {
    const raw = window.localStorage.getItem(SPEECH_VOLUME_STORAGE_KEY);
    if (raw === null) return DEFAULT_VOLUME;
    const parsed = Number(raw);
    return Number.isFinite(parsed) ? clampVolume(parsed) : DEFAULT_VOLUME;
  } catch {
    return DEFAULT_VOLUME;
  }
}

function ensureStorageSync(): void {
  if (storageSyncInstalled || typeof window === "undefined") return;
  storageSyncInstalled = true;
  window.addEventListener("storage", (event) => {
    if (
      event.key !== null &&
      event.key !== SPEECH_PREFERENCES_STORAGE_KEY &&
      event.key !== SPEECH_PREFERENCES_META_STORAGE_KEY &&
      event.key !== SPEECH_VOLUME_STORAGE_KEY
    )
      return;
    try {
      if (event.storageArea && event.storageArea !== window.localStorage)
        return;
    } catch {
      // read(), readMeta() and readVolume() use defaults if storage is blocked.
    }
    if (event.key === SPEECH_VOLUME_STORAGE_KEY || event.key === null) {
      cachedVolume = readVolume();
    }
    if (event.key !== SPEECH_VOLUME_STORAGE_KEY) {
      // A delayed event can refer to the previous speaker. Read the current
      // preference and its timestamp together instead of mixing two choices.
      const previousOwner = cachedMeta?.childId;
      cached = read();
      cachedMeta = readMeta(cached.voiceId);
      if (
        event.key === null ||
        (previousOwner && previousOwner !== cachedMeta.childId)
      )
        notifyOwnerChange();
    }
    listeners.forEach((listener) => listener());
  });
}

export function getSpeechVolume(): number {
  if (typeof window === "undefined") return DEFAULT_VOLUME;
  ensureStorageSync();
  if (cachedVolume === null) cachedVolume = readVolume();
  return cachedVolume;
}

export function setSpeechVolume(volume: number): number {
  const next = clampVolume(volume);
  cachedVolume = next;
  if (typeof window !== "undefined") {
    try {
      window.localStorage.setItem(SPEECH_VOLUME_STORAGE_KEY, String(next));
    } catch {
      // Keep in-memory copy when storage is unavailable.
    }
  }
  listeners.forEach((listener) => listener());
  return next;
}

export function getSpeechPreferences(): SpeechPreferences {
  if (typeof window === "undefined") return DEFAULT_PREFERENCES;
  ensureStorageSync();
  if (cached === null) cached = read();
  return cached;
}

export function getSpeechPreferencesMeta(): SpeechPreferencesMeta {
  if (typeof window === "undefined") return DEFAULT_META;
  ensureStorageSync();
  const prefs = getSpeechPreferences();
  if (cachedMeta === null) cachedMeta = readMeta(prefs.voiceId);
  return cachedMeta;
}

export function getSpeechPreferencesUpdatedAt(): number {
  return getSpeechPreferencesMeta().updatedAt;
}

export function getGlobalVoiceSelectionUpdatedAt(): number {
  return getSpeechPreferencesMeta().globalSelectionUpdatedAt;
}

interface SpeechSelection {
  readonly voice_id: string;
  readonly speed: number;
  readonly updated_at: number;
}

/** A PATCH can finish before the other tab's storage event is delivered. */
export function ownsSpeechSelection(
  childId: string,
  choice: SpeechSelection,
): boolean {
  const current = getSpeechPreferencesMeta();
  const prefs = getSpeechPreferences();
  if (
    current.childId !== childId ||
    current.globalSelectionUpdatedAt !== choice.updated_at ||
    (prefs.voiceId !== null && prefs.voiceId !== choice.voice_id) ||
    prefs.speed !== choice.speed
  )
    return false;
  if (typeof window === "undefined") return false;
  let rawMeta: string | null, rawPrefs: string | null;
  try {
    rawMeta = window.localStorage.getItem(SPEECH_PREFERENCES_META_STORAGE_KEY);
    rawPrefs = window.localStorage.getItem(SPEECH_PREFERENCES_STORAGE_KEY);
  } catch {
    // Restricted storage leaves only the live, in-memory selection.
    return true;
  }
  if (!rawMeta || !rawPrefs) return false;
  try {
    const stored = sanitize(JSON.parse(rawPrefs));
    const owner = sanitizeMeta(JSON.parse(rawMeta), stored.voiceId);
    return (
      owner.childId === childId &&
      owner.globalSelectionUpdatedAt === choice.updated_at &&
      stored.voiceId === prefs.voiceId &&
      stored.speed === prefs.speed
    );
  } catch {
    // An unreadable write by another tab does not establish ownership.
    return false;
  }
}

/** Read a completed rollback even if this tab still shows the refused edit. */
export function getSharedVoiceRollback(
  childId: string,
  previous?: SpeechSelection,
): number | undefined {
  const live = getSpeechPreferencesMeta();
  if (typeof window === "undefined" || live.childId !== childId) return;
  // A child's first edit rolls back to an explicitly stored null speaker.
  // A missing or damaged record (including after sign-out) is never proof.
  let stored: Partial<SpeechPreferences> | null;
  try {
    const raw = window.localStorage.getItem(SPEECH_PREFERENCES_STORAGE_KEY);
    stored = raw ? JSON.parse(raw) : null;
  } catch {
    return;
  }
  if (
    !stored ||
    stored.voiceId !== (previous?.voice_id ?? null) ||
    stored.speed !== (previous?.speed ?? DEFAULT_SPEED)
  )
    return;
  const owner = readMeta(stored.voiceId);
  const stamp = previous?.updated_at ?? 0;
  if (
    owner.childId === childId &&
    owner.globalSelectionUpdatedAt === stamp &&
    owner.updatedAt === stamp &&
    owner.revertedSelectionAt &&
    live.globalSelectionUpdatedAt <= owner.revertedSelectionAt
  )
    return owner.revertedSelectionAt;
}

export function setSpeechPreferencesMeta(
  update: Partial<SpeechPreferencesMeta>,
): SpeechPreferencesMeta {
  const prefs = getSpeechPreferences();
  const current = getSpeechPreferencesMeta();
  const next = sanitizeMeta(
    {
      ...current,
      ...update,
    },
    prefs.voiceId,
  );
  cachedMeta = next;
  if (current.childId && current.childId !== next.childId) notifyOwnerChange();
  try {
    window.localStorage.setItem(
      SPEECH_PREFERENCES_META_STORAGE_KEY,
      JSON.stringify(next),
    );
  } catch {
    // Keep in-memory copy when storage is unavailable.
  }
  return next;
}

export function setSpeechPreferences(
  update: Partial<SpeechPreferences> & {
    readonly gender?: VoiceGender;
    readonly updatedAt?: number;
    readonly globalSelectionUpdatedAt?: number;
    readonly revertedSelectionAt?: number;
    readonly childId?: string | null;
  },
): SpeechPreferences {
  const current = getSpeechPreferences();
  const next = sanitize({
    voiceId: update.voiceId !== undefined ? update.voiceId : current.voiceId,
    speed: update.speed !== undefined ? update.speed : current.speed,
  });
  const currentMeta = getSpeechPreferencesMeta();
  const intrinsicGender =
    next.voiceId !== null ? inferIntrinsicVoiceGender(next.voiceId) : null;
  const fallbackExplicit =
    update.gender ??
    (next.voiceId === current.voiceId ? currentMeta.gender : undefined);
  const nextGender: VoiceGender =
    intrinsicGender ?? fallbackExplicit ?? "female";
  // Phân biệt thời điểm cập nhật dữ liệu với lần người dùng chủ động chọn giọng chung. Khi phục
  // hồi phiên cần biết lựa chọn nào mới hơn.
  const nextUpdatedAt =
    update.updatedAt !== undefined ? update.updatedAt : Date.now();
  const nextGlobalSelectionUpdatedAt =
    update.globalSelectionUpdatedAt !== undefined
      ? update.globalSelectionUpdatedAt
      : currentMeta.globalSelectionUpdatedAt;
  const nextChildId =
    update.childId !== undefined
      ? update.childId
      : (currentMeta.childId ?? null);
  const nextMeta = sanitizeMeta(
    {
      gender: nextGender,
      updatedAt: nextUpdatedAt,
      globalSelectionUpdatedAt: nextGlobalSelectionUpdatedAt,
      revertedSelectionAt: update.revertedSelectionAt,
      childId: nextChildId,
    },
    next.voiceId,
  );
  cached = next;
  cachedMeta = nextMeta;
  if (currentMeta.childId && currentMeta.childId !== nextMeta.childId)
    notifyOwnerChange();
  try {
    window.localStorage.setItem(
      SPEECH_PREFERENCES_STORAGE_KEY,
      JSON.stringify(next),
    );
    window.localStorage.setItem(
      SPEECH_PREFERENCES_META_STORAGE_KEY,
      JSON.stringify(nextMeta),
    );
  } catch {
    // The choice still applies for this page view.
  }
  listeners.forEach((listener) => listener());
  return next;
}

export function subscribeSpeechPreferences(listener: Listener): () => void {
  ensureStorageSync();
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Reset persisted teacher voice preferences on sign-out or parent account switch. */
export function resetSpeechPreferencesForActorSwitch(): void {
  notifyOwnerChange();
  const prevPrefs = cached;
  const prevMeta = cachedMeta;
  const prevVolume = cachedVolume;
  cached = DEFAULT_PREFERENCES;
  cachedMeta = DEFAULT_META;
  cachedVolume = DEFAULT_VOLUME;
  if (typeof window !== "undefined") {
    try {
      window.localStorage.removeItem(SPEECH_PREFERENCES_STORAGE_KEY);
      window.localStorage.removeItem(SPEECH_PREFERENCES_META_STORAGE_KEY);
      window.localStorage.removeItem(SPEECH_VOLUME_STORAGE_KEY);
    } catch {
      // Ignore blocked storage.
    }
  }
  const hadNonDefault =
    prevPrefs === null ||
    prevMeta === null ||
    prevPrefs.voiceId !== null ||
    prevPrefs.speed !== DEFAULT_SPEED ||
    (prevVolume !== null && prevVolume !== DEFAULT_VOLUME) ||
    prevMeta.gender !== "female" ||
    prevMeta.childId !== null;
  if (hadNonDefault) {
    listeners.forEach((listener) => listener());
  }
}

/** Test helper: forget the in-memory copy so storage is read again. */
export function resetSpeechPreferencesCache(): void {
  cached = null;
  cachedMeta = null;
  cachedVolume = null;
}
