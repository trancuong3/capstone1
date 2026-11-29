/**
 * Parent Voice Provider Policy (`Chỉ máy này` vs `Máy này + Google dự phòng`)
 * and "Một buổi, một giọng" (`SessionVoiceLock`) state manager.
 *
 * Guarantees:
 *  1. Default mode is `local_with_google_fallback` ("Máy này + Google dự phòng") with
 *     automatic Online fallback ON for both STT and TTS, while parents can still switch
 *     to strict `local_only` ("Chỉ máy này") at any time.
 *  2. Separate parent toggles for Speech Recognition (`allowGoogleSttFallback`) and
 *     Sample Reading (`allowGoogleTtsFallback`).
 *  3. Before a reading session starts, locks `(provider, voiceId, region, modelVersion, speed)`
 *     for that `sessionId` and persists in `sessionStorage` across reloads/resumes.
 *  4. Every utterance spoken during the session uses the exact locked voice and records
 *     an auditable trace proving 0 mid-session unintended voice switches.
 *  5. Explicit parent/child voice switches immediately update ALL active and persisted
 *     session locks across Book Reading, Quiz, Difficult Words, Picture Description,
 *     and Sentence Shooter with zero stale locks.
 */

import {
  clampSpeed,
  DEFAULT_SPEED,
  getSpeechPreferences,
  setSpeechPreferences,
  subscribeSpeechPreferences,
} from "@/lib/reading/speech-preferences";
import {
  adaptTextToTeacherPersona as adaptPersonaTextBase,
  getTeacherPersonaForVoice,
  resolveVoiceGender,
  type TeacherPersona,
  type VoiceGender,
} from "@/lib/reading/voice-persona";

export type VoiceRegion = "north" | "central" | "south";
export type VoiceProviderMode = "local_only" | "local_with_google_fallback";
export type VoiceProviderKind = "local" | "google";

export const DEFAULT_LOCAL_VOICE_ID = "local_north_truc_ly";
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

export interface VoicePolicyPreferences {
  readonly region: VoiceRegion;
  readonly providerMode: VoiceProviderMode;
  readonly allowGoogleSttFallback: boolean;
  readonly allowGoogleTtsFallback: boolean;
  readonly modelVersion: string;
}

export interface SessionVoiceLock {
  readonly sessionId: string;
  readonly provider: VoiceProviderKind;
  readonly voiceId: string;
  readonly gender?: VoiceGender;
  readonly region: VoiceRegion;
  readonly modelVersion: string;
  readonly speed: number;
  readonly lockedAt: string;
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

export interface ChildVoiceProfile {
  readonly voiceId: string | null;
  readonly speed: number;
  readonly region: VoiceRegion;
  readonly providerMode: VoiceProviderMode;
  readonly allowGoogleTtsFallback: boolean;
  readonly allowGoogleSttFallback: boolean;
  readonly updatedAt?: number;
}

const POLICY_STORAGE_KEY = "viread.voice-policy.v2";
const LOCK_STORAGE_PREFIX = "viread.session-voice-lock.v1.";
const ALT_LOCK_STORAGE_PREFIX = "viread:voice-lock:";
const CHILD_VOICE_PROFILE_PREFIX = "viread:child-voice-profile:";

const DEFAULT_POLICY: VoicePolicyPreferences = {
  region: "north",
  providerMode: "local_with_google_fallback",
  allowGoogleSttFallback: true,
  allowGoogleTtsFallback: true,
  modelVersion: DEFAULT_LOCAL_TTS_MODEL_VERSION,
};

type Listener = () => void;
const listeners = new Set<Listener>();
let cachedPolicy: VoicePolicyPreferences | null = null;
let activeSessionId: string | null = null;
const memoryLocks = new Map<string, SessionVoiceLock>();
const utteranceAudits = new Map<string, SessionUtteranceAuditEntry[]>();
const _localVoiceUpdatedAtByChild = new Map<string, number>();
let _activeChildId: string | null = null;
let _suppressAutoSync = false;
let _explicitRegionSelected = false;
let _isNotifying = false;
let _childVoiceSyncTimer: ReturnType<typeof setTimeout> | null = null;

function isIsolatedPlaywrightProbe(): boolean {
  if (typeof window === "undefined") return false;
  return (
    typeof (window as unknown as { __ttsProbe?: unknown }).__ttsProbe !==
    "undefined"
  );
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
    lower.includes("nam") ||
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
    rec.providerMode === "local_only"
      ? "local_only"
      : "local_with_google_fallback";
  const allowGoogleSttFallback =
    providerMode === "local_only"
      ? false
      : rec.allowGoogleSttFallback === undefined
        ? true
        : Boolean(rec.allowGoogleSttFallback);
  const allowGoogleTtsFallback =
    providerMode === "local_only"
      ? false
      : rec.allowGoogleTtsFallback === undefined
        ? true
        : Boolean(rec.allowGoogleTtsFallback);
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

function notifyListeners(): void {
  if (_isNotifying) return;
  _isNotifying = true;
  try {
    for (const fn of [...listeners]) {
      fn();
    }
  } finally {
    _isNotifying = false;
  }
}

function areVoiceLocksEqual(
  a: SessionVoiceLock | null | undefined,
  b: SessionVoiceLock,
): boolean {
  if (!a) return false;
  return (
    a.sessionId === b.sessionId &&
    a.provider === b.provider &&
    a.voiceId === b.voiceId &&
    a.gender === b.gender &&
    a.region === b.region &&
    a.modelVersion === b.modelVersion &&
    a.speed === b.speed
  );
}

export function getVoicePolicyPreferences(): VoicePolicyPreferences {
  if (typeof window === "undefined") return DEFAULT_POLICY;
  if (cachedPolicy !== null) return cachedPolicy;
  try {
    const raw = window.localStorage.getItem(POLICY_STORAGE_KEY);
    cachedPolicy = raw ? sanitizePolicy(JSON.parse(raw)) : DEFAULT_POLICY;
  } catch {
    cachedPolicy = DEFAULT_POLICY;
  }
  return cachedPolicy;
}

export function setVoicePolicyPreferences(
  update: Partial<VoicePolicyPreferences>,
): VoicePolicyPreferences {
  if (update.region !== undefined) {
    _explicitRegionSelected = true;
  }
  const next = sanitizePolicy({ ...getVoicePolicyPreferences(), ...update });
  cachedPolicy = next;
  if (typeof window !== "undefined") {
    try {
      window.localStorage.setItem(POLICY_STORAGE_KEY, JSON.stringify(next));
    } catch {
      // In-memory state still applies for this page view.
    }
  }
  notifyListeners();
  if (!_suppressAutoSync) {
    syncAllLocksToCurrentPreferences();
    _persistChildVoiceDebounced();
  }
  return next;
}

export function subscribeVoicePolicy(listener: Listener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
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
  const gender: VoiceGender =
    rec.gender === "male" || rec.gender === "female"
      ? rec.gender
      : resolveVoiceGender(rec.voiceId);
  const lockedAt =
    typeof rec.lockedAt === "string" && rec.lockedAt
      ? rec.lockedAt
      : new Date().toISOString();

  return {
    sessionId: rec.sessionId.trim(),
    provider,
    voiceId: rec.voiceId,
    gender,
    region,
    modelVersion,
    speed,
    lockedAt,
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

/**
 * Resolve effective `(voiceId, region, provider, modelVersion, speed)` consistently
 * across `session-voice-lock.ts` and `tts-playback.ts`.
 *
 * SPLIT-BRAIN FIX: When `voiceId` is `null` ("Dùng giọng mặc định") and no explicit
 * region override was chosen, resolve consistently to `DEFAULT_LOCAL_VOICE_ID`
 * (`local_north_truc_ly`, `region: "north"`).
 */
export function resolveGlobalVoiceTarget(overrides?: {
  readonly voiceId?: string | null;
  readonly speed?: number;
  readonly region?: VoiceRegion;
  readonly modelVersion?: string;
}): {
  readonly voiceId: string;
  readonly region: VoiceRegion;
  readonly provider: VoiceProviderKind;
  readonly modelVersion: string;
  readonly speed: number;
  readonly gender: VoiceGender;
} {
  const speechPrefs = getSpeechPreferences();
  const policyPrefs = getVoicePolicyPreferences();
  const hasVoiceOverride =
    overrides !== undefined &&
    Object.prototype.hasOwnProperty.call(overrides, "voiceId");
  let requestedVoice = hasVoiceOverride
    ? (overrides?.voiceId ?? null)
    : speechPrefs.voiceId;

  if (isLegacyExternalVoiceId(requestedVoice)) {
    requestedVoice = null;
    if (isLegacyExternalVoiceId(speechPrefs.voiceId)) {
      _suppressAutoSync = true;
      try {
        setSpeechPreferences({ voiceId: null });
      } finally {
        _suppressAutoSync = false;
      }
    }
  }

  let region: VoiceRegion;
  if (overrides?.region) {
    region = overrides.region;
  } else if (requestedVoice) {
    region = inferRegionFromVoiceId(requestedVoice, policyPrefs.region);
  } else if (hasVoiceOverride && overrides?.voiceId === null) {
    region = "north";
  } else if (_explicitRegionSelected) {
    region = policyPrefs.region;
  } else {
    region = "north";
  }

  let resolvedVoiceId =
    requestedVoice && /^[A-Za-z0-9_-]{1,100}$/.test(requestedVoice)
      ? requestedVoice
      : (REGION_DEFAULT_VOICE_ID[region] ?? DEFAULT_LOCAL_VOICE_ID);

  // Enforce provider policy: never lock a Google voice when Google TTS is disabled!
  if (
    inferProviderFromVoiceId(resolvedVoiceId) === "google" &&
    (policyPrefs.providerMode !== "local_with_google_fallback" ||
      !policyPrefs.allowGoogleTtsFallback)
  ) {
    resolvedVoiceId = REGION_DEFAULT_VOICE_ID[region] ?? DEFAULT_LOCAL_VOICE_ID;
  }

  const resolvedRegion = inferRegionFromVoiceId(resolvedVoiceId, region);
  const provider = inferProviderFromVoiceId(resolvedVoiceId);
  const modelVersion = inferModelVersionForVoiceId(
    resolvedVoiceId,
    overrides?.modelVersion ?? policyPrefs.modelVersion,
  );
  const speed = clampSpeed(overrides?.speed ?? speechPrefs.speed);

  return {
    voiceId: resolvedVoiceId,
    region: resolvedRegion,
    provider,
    modelVersion,
    speed,
    gender: resolveVoiceGender(resolvedVoiceId),
  };
}

function writeLockToSessionStorage(
  sessionId: string,
  lock: SessionVoiceLock,
): void {
  if (typeof window === "undefined") return;
  const serialized = JSON.stringify(lock);
  try {
    window.sessionStorage.setItem(
      `${LOCK_STORAGE_PREFIX}${sessionId}`,
      serialized,
    );
    window.sessionStorage.setItem(
      `${ALT_LOCK_STORAGE_PREFIX}${sessionId}`,
      serialized,
    );
  } catch {
    // Ignore blocked sessionStorage
  }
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
    const raw =
      window.sessionStorage.getItem(`${LOCK_STORAGE_PREFIX}${key}`) ??
      window.sessionStorage.getItem(`${ALT_LOCK_STORAGE_PREFIX}${key}`);
    if (!raw) return null;
    const parsed = sanitizeSessionLock(JSON.parse(raw));
    if (parsed) {
      memoryLocks.set(key, parsed);
      return parsed;
    }
  } catch {
    // Ignore blocked sessionStorage
  }
  return null;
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
  if (
    existing &&
    !overrides?.forceUpdate &&
    !isLegacyExternalVoiceId(existing.voiceId)
  ) {
    activeSessionId = cleanSessionId;
    return existing;
  }

  const target = resolveGlobalVoiceTarget(overrides);

  const lock: SessionVoiceLock = {
    sessionId: cleanSessionId,
    provider: target.provider,
    voiceId: target.voiceId,
    gender: target.gender,
    region: target.region,
    modelVersion: target.modelVersion,
    speed: target.speed,
    lockedAt: new Date().toISOString(),
  };

  const prevActive = activeSessionId;
  if (existing && areVoiceLocksEqual(existing, lock)) {
    activeSessionId = cleanSessionId;
    if (prevActive !== cleanSessionId) {
      notifyListeners();
    }
    return existing;
  }

  memoryLocks.set(cleanSessionId, lock);
  activeSessionId = cleanSessionId;
  writeLockToSessionStorage(cleanSessionId, lock);
  notifyListeners();
  return lock;
}

export function setActiveVoiceSession(sessionId: string | null): void {
  const clean = sessionId ? sessionId.trim() || null : null;
  if (activeSessionId === clean) return;
  activeSessionId = clean;
  notifyListeners();
}

export function getActiveSessionVoiceLock(): SessionVoiceLock | null {
  if (!activeSessionId) return null;
  return getSessionVoiceLock(activeSessionId);
}

export function releaseSessionVoiceLock(sessionId: string): void {
  const clean = sessionId.trim();
  const hadLock = memoryLocks.delete(clean);
  let wasActive = false;
  if (activeSessionId === clean) {
    activeSessionId = null;
    wasActive = true;
  }
  if (typeof window !== "undefined") {
    try {
      window.sessionStorage.removeItem(`${LOCK_STORAGE_PREFIX}${clean}`);
      window.sessionStorage.removeItem(`${ALT_LOCK_STORAGE_PREFIX}${clean}`);
    } catch {
      // Ignore
    }
  }
  if (hadLock || wasActive) {
    notifyListeners();
  }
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
export function getEffectiveVoiceId(): string {
  const active = getActiveSessionVoiceLock();
  if (active?.voiceId && !isLegacyExternalVoiceId(active.voiceId)) {
    return active.voiceId;
  }
  return resolveGlobalVoiceTarget().voiceId;
}

/** Resolve the consistent Teacher Persona ("Cô giáo AI" vs "Thầy giáo AI") across ALL screens. */
export function getEffectiveTeacherPersona(): TeacherPersona {
  const active = getActiveSessionVoiceLock();
  const voiceId = getEffectiveVoiceId();
  return getTeacherPersonaForVoice(voiceId, active?.gender ?? null);
}

/** Resolve "Thầy" | "Cô" for an optional voiceId, defaulting to the effective voice. */
export function getCurrentTeacherPronoun(
  voiceId?: string | null,
): "Thầy" | "Cô" {
  const resolved =
    voiceId === undefined ? getEffectiveVoiceId() : (voiceId ?? null);
  return resolveVoiceGender(resolved) === "male" ? "Thầy" : "Cô";
}

/** Adapt coaching/tutor text to "Thầy" vs "Cô" using explicit or effective voiceId. */
export function adaptTextToTeacherPersona(
  text: string,
  voiceIdOrGender?: VoiceGender | string | null,
): string {
  const resolved =
    voiceIdOrGender === undefined
      ? getEffectiveVoiceId()
      : (voiceIdOrGender ?? getEffectiveVoiceId());
  return adaptPersonaTextBase(text, resolved);
}

/**
 * CRITICAL SYNC FIX:
 * Immediately update ALL existing locks in `memoryLocks` AND `window.sessionStorage`
 * (`viread.session-voice-lock.v1.*` and `viread:voice-lock:*`) and dispatch
 * `"viread:voice-lock-changed"` so switching voice in Book B or Difficult Words
 * immediately updates Book A, Quiz, Picture Description, and Sentence Shooter
 * with ZERO stale locks!
 */
export function syncAllLocksToCurrentPreferences(): void {
  const target = resolveGlobalVoiceTarget();
  const now = new Date().toISOString();

  // Discover any persisted locks in sessionStorage that were not yet loaded into memoryLocks
  if (typeof window !== "undefined") {
    try {
      const keysToInspect: string[] = [];
      for (let i = 0; i < window.sessionStorage.length; i += 1) {
        const k = window.sessionStorage.key(i);
        if (k) keysToInspect.push(k);
      }
      for (const storageKey of keysToInspect) {
        let sid: string | null = null;
        if (storageKey.startsWith(LOCK_STORAGE_PREFIX)) {
          sid = storageKey.slice(LOCK_STORAGE_PREFIX.length).trim();
        } else if (storageKey.startsWith(ALT_LOCK_STORAGE_PREFIX)) {
          sid = storageKey.slice(ALT_LOCK_STORAGE_PREFIX.length).trim();
        }
        if (sid && !memoryLocks.has(sid)) {
          const raw = window.sessionStorage.getItem(storageKey);
          if (raw) {
            const parsed = sanitizeSessionLock(JSON.parse(raw));
            if (parsed) memoryLocks.set(sid, parsed);
          }
        }
      }
    } catch {
      // Ignore blocked sessionStorage
    }
  }

  for (const [sid, existing] of memoryLocks.entries()) {
    const updated: SessionVoiceLock = {
      ...existing,
      sessionId: sid,
      provider: target.provider,
      voiceId: target.voiceId,
      gender: target.gender,
      region: target.region,
      modelVersion: target.modelVersion,
      speed: target.speed,
      lockedAt: now,
    };
    memoryLocks.set(sid, updated);
    writeLockToSessionStorage(sid, updated);
  }

  if (typeof window !== "undefined") {
    try {
      window.dispatchEvent(
        new CustomEvent("viread:voice-lock-changed", {
          detail: {
            voiceId: target.voiceId,
            speed: target.speed,
            region: target.region,
            provider: target.provider,
            gender: target.gender,
          },
        }),
      );
    } catch {
      // Ignore in non-DOM environments
    }
  }

  notifyListeners();
  _triggerPrewarm(target.voiceId, target.speed);
}

// Synchronously listen to SpeechPreferences changes so `setSpeechPreferences(...)`
// immediately updates all locks in the exact same tick!
subscribeSpeechPreferences(() => {
  if (_suppressAutoSync) return;
  const prefs = getSpeechPreferences();
  // SPLIT-BRAIN FIX: resetting voiceId to null resets region to "north" unless explicitly set
  if (prefs.voiceId === null) {
    _explicitRegionSelected = false;
    if (cachedPolicy && cachedPolicy.region !== "north") {
      cachedPolicy = { ...cachedPolicy, region: "north" };
      if (typeof window !== "undefined") {
        try {
          window.localStorage.setItem(
            POLICY_STORAGE_KEY,
            JSON.stringify(cachedPolicy),
          );
        } catch {
          // Ignore
        }
      }
    }
  }
  syncAllLocksToCurrentPreferences();
  _persistChildVoiceDebounced();
});

interface NormalizedPartialVoiceProfile {
  voiceId?: string | null;
  speed?: number;
  region?: VoiceRegion;
  providerMode?: VoiceProviderMode;
  allowGoogleTtsFallback?: boolean;
  allowGoogleSttFallback?: boolean;
  updatedAt: number;
}

function normalizeRawVoiceProfileRecord(
  raw: Record<string, unknown> | null,
): NormalizedPartialVoiceProfile | null {
  if (!raw) return null;
  const out: NormalizedPartialVoiceProfile = { updatedAt: 0 };
  const rawVoiceId =
    raw.voice_id !== undefined ? raw.voice_id : raw.voiceId;
  if (
    typeof rawVoiceId === "string" &&
    /^[A-Za-z0-9_-]{1,100}$/.test(rawVoiceId)
  ) {
    out.voiceId = rawVoiceId;
  } else if (rawVoiceId === null) {
    out.voiceId = null;
  }
  if (typeof raw.speed === "number" && Number.isFinite(raw.speed)) {
    out.speed = clampSpeed(raw.speed);
  }
  if (
    raw.region === "north" ||
    raw.region === "central" ||
    raw.region === "south"
  ) {
    out.region = raw.region;
  }
  const rawMode =
    raw.provider_mode !== undefined ? raw.provider_mode : raw.providerMode;
  if (rawMode === "local_only" || rawMode === "local_with_google_fallback") {
    out.providerMode = rawMode;
  }
  const rawAllowTts =
    raw.allow_google_tts !== undefined
      ? raw.allow_google_tts
      : raw.allowGoogleTtsFallback;
  if (typeof rawAllowTts === "boolean") {
    out.allowGoogleTtsFallback = rawAllowTts;
  }
  const rawAllowStt =
    raw.allow_google_stt !== undefined
      ? raw.allow_google_stt
      : raw.allowGoogleSttFallback;
  if (typeof rawAllowStt === "boolean") {
    out.allowGoogleSttFallback = rawAllowStt;
  }
  const rawUpdated =
    raw.updated_at !== undefined ? raw.updated_at : raw.updatedAt;
  if (
    typeof rawUpdated === "number" &&
    Number.isFinite(rawUpdated) &&
    rawUpdated > 0
  ) {
    out.updatedAt = Math.floor(rawUpdated);
  }
  return out;
}

/**
 * Store per-child voice preferences (`viread:child-voice-profile:<childId>`)
 * synced with global `SpeechPreferences` / `VoicePolicyPreferences` and optional
 * `child.settings?.voice` from backend.
 *
 * Anti-clobber guarantee:
 * Newer local voice selections (`updatedAt`) are NEVER overwritten by stale
 * `child.settings.voice` snapshots held in parent React state or in-flight fetches.
 */
export function syncActiveChildVoiceProfile(
  childId: string | null,
  childSettings?: Record<string, unknown> | null,
): void {
  const cleanChildId = childId?.trim() || null;
  const previousChildId = _activeChildId;
  _activeChildId = cleanChildId;
  if (!cleanChildId || typeof window === "undefined") return;

  const profileKey = `${CHILD_VOICE_PROFILE_PREFIX}${cleanChildId}`;
  let savedProfile: Record<string, unknown> | null = null;
  try {
    const raw = window.localStorage.getItem(profileKey);
    if (raw) {
      const parsed = JSON.parse(raw) as unknown;
      if (parsed && typeof parsed === "object") {
        savedProfile = parsed as Record<string, unknown>;
      }
    }
  } catch {
    // Ignore storage read errors
  }

  const rawVoice =
    childSettings && typeof childSettings === "object"
      ? (childSettings as Record<string, unknown>).voice
      : null;
  const backendVoice =
    rawVoice && typeof rawVoice === "object"
      ? (rawVoice as Record<string, unknown>)
      : null;

  if (!savedProfile && !backendVoice) {
    // When switching from Child A to a brand-new Child B with no saved profile,
    // reset to clean defaults so Child A's voice never bleeds into Child B.
    if (previousChildId !== null && previousChildId !== cleanChildId) {
      _suppressAutoSync = true;
      try {
        setSpeechPreferences({ voiceId: null, speed: DEFAULT_SPEED });
        _explicitRegionSelected = false;
        setVoicePolicyPreferences(DEFAULT_POLICY);
      } finally {
        _suppressAutoSync = false;
      }
      syncAllLocksToCurrentPreferences();
    }
    const prefs = getSpeechPreferences();
    const policy = getVoicePolicyPreferences();
    const current: ChildVoiceProfile = {
      voiceId: prefs.voiceId,
      speed: prefs.speed,
      region: policy.region,
      providerMode: policy.providerMode,
      allowGoogleTtsFallback: policy.allowGoogleTtsFallback,
      allowGoogleSttFallback: policy.allowGoogleSttFallback,
    };
    try {
      window.localStorage.setItem(profileKey, JSON.stringify(current));
    } catch {
      // Ignore
    }
    return;
  }

  const normSaved = normalizeRawVoiceProfileRecord(savedProfile);
  const normBackend = normalizeRawVoiceProfileRecord(backendVoice);
  const inMemTs = _localVoiceUpdatedAtByChild.get(cleanChildId) ?? 0;
  const localUpdatedAt = Math.max(inMemTs, normSaved?.updatedAt ?? 0);
  const backendUpdatedAt = normBackend?.updatedAt ?? 0;
  const preferSavedLocal =
    normSaved !== null &&
    localUpdatedAt > 0 &&
    localUpdatedAt >= backendUpdatedAt;

  const merged: Partial<NormalizedPartialVoiceProfile> = preferSavedLocal
    ? { ...(normBackend ?? {}), ...normSaved }
    : { ...(normSaved ?? {}), ...(normBackend ?? {}) };

  const normalizedVoiceId = merged.voiceId;
  const normalizedSpeed = merged.speed;
  const normalizedRegion = merged.region;
  const normalizedMode = merged.providerMode;
  const rawAllowTts = merged.allowGoogleTtsFallback;
  const rawAllowStt = merged.allowGoogleSttFallback;
  const effectiveUpdatedAt = Math.max(localUpdatedAt, backendUpdatedAt);
  if (effectiveUpdatedAt > 0) {
    _localVoiceUpdatedAtByChild.set(cleanChildId, effectiveUpdatedAt);
  }

  _suppressAutoSync = true;
  try {
    if (normalizedVoiceId !== undefined || normalizedSpeed !== undefined) {
      setSpeechPreferences({
        ...(normalizedVoiceId !== undefined
          ? { voiceId: normalizedVoiceId }
          : {}),
        ...(normalizedSpeed !== undefined ? { speed: normalizedSpeed } : {}),
      });
    }
    const policyPatch: {
      -readonly [K in keyof VoicePolicyPreferences]?: VoicePolicyPreferences[K];
    } = {};
    if (normalizedRegion !== undefined) {
      policyPatch.region = normalizedRegion;
      _explicitRegionSelected =
        normalizedRegion !== "north" || normalizedVoiceId !== null;
    } else if (normalizedVoiceId === null) {
      policyPatch.region = "north";
      _explicitRegionSelected = false;
    }
    if (normalizedMode !== undefined) policyPatch.providerMode = normalizedMode;
    if (typeof rawAllowTts === "boolean")
      policyPatch.allowGoogleTtsFallback = rawAllowTts;
    if (typeof rawAllowStt === "boolean")
      policyPatch.allowGoogleSttFallback = rawAllowStt;
    if (Object.keys(policyPatch).length > 0) {
      setVoicePolicyPreferences(policyPatch);
    }
  } finally {
    _suppressAutoSync = false;
  }

  const finalPrefs = getSpeechPreferences();
  const finalPolicy = getVoicePolicyPreferences();
  const finalProfile: ChildVoiceProfile = {
    voiceId: finalPrefs.voiceId,
    speed: finalPrefs.speed,
    region: finalPolicy.region,
    providerMode: finalPolicy.providerMode,
    allowGoogleTtsFallback: finalPolicy.allowGoogleTtsFallback,
    allowGoogleSttFallback: finalPolicy.allowGoogleSttFallback,
    ...(effectiveUpdatedAt > 0 ? { updatedAt: effectiveUpdatedAt } : {}),
  };
  try {
    window.localStorage.setItem(profileKey, JSON.stringify(finalProfile));
  } catch {
    // Ignore
  }

  syncAllLocksToCurrentPreferences();
}

/**
 * Single atomic updater for voiceId, speed, region, and fallback policy.
 * Updates global preferences, refreshes ALL session locks across screens,
 * persists to the active child's profile, and triggers non-blocking prewarm.
 */
export function updateGlobalVoiceSelection(patch: {
  voiceId?: string | null;
  speed?: number;
  region?: VoiceRegion;
  providerMode?: VoiceProviderMode;
  allowGoogleTtsFallback?: boolean;
  allowGoogleSttFallback?: boolean;
}): SessionVoiceLock | null {
  _suppressAutoSync = true;
  try {
    if (patch.voiceId !== undefined || patch.speed !== undefined) {
      setSpeechPreferences({
        ...(patch.voiceId !== undefined ? { voiceId: patch.voiceId } : {}),
        ...(patch.speed !== undefined ? { speed: patch.speed } : {}),
      });
    }

    const policyPatch: {
      -readonly [K in keyof VoicePolicyPreferences]?: VoicePolicyPreferences[K];
    } = {};
    if (patch.region !== undefined) {
      policyPatch.region = patch.region;
      _explicitRegionSelected = true;
    } else if (patch.voiceId === null) {
      // SPLIT-BRAIN FIX: "Dùng giọng mặc định" without explicit region resets to Miền Bắc
      policyPatch.region = "north";
      _explicitRegionSelected = false;
    } else if (typeof patch.voiceId === "string" && patch.voiceId.trim()) {
      policyPatch.region = inferRegionFromVoiceId(patch.voiceId, "north");
      _explicitRegionSelected = true;
    }

    if (patch.providerMode !== undefined) {
      policyPatch.providerMode = patch.providerMode;
    }
    if (patch.allowGoogleTtsFallback !== undefined) {
      policyPatch.allowGoogleTtsFallback = patch.allowGoogleTtsFallback;
    }
    if (patch.allowGoogleSttFallback !== undefined) {
      policyPatch.allowGoogleSttFallback = patch.allowGoogleSttFallback;
    }
    if (Object.keys(policyPatch).length > 0) {
      setVoicePolicyPreferences(policyPatch);
    }
  } finally {
    _suppressAutoSync = false;
  }

  syncAllLocksToCurrentPreferences();
  _persistChildVoiceDebounced();
  return getActiveSessionVoiceLock();
}

function _persistChildVoiceDebounced(): void {
  if (!_activeChildId || typeof window === "undefined") return;
  const prevTs = _localVoiceUpdatedAtByChild.get(_activeChildId) ?? 0;
  const updatedAt = Math.max(Date.now(), prevTs + 1);
  _localVoiceUpdatedAtByChild.set(_activeChildId, updatedAt);
  const prefs = getSpeechPreferences();
  const policy = getVoicePolicyPreferences();
  const profile: ChildVoiceProfile = {
    voiceId: prefs.voiceId,
    speed: prefs.speed,
    region: policy.region,
    providerMode: policy.providerMode,
    allowGoogleTtsFallback: policy.allowGoogleTtsFallback,
    allowGoogleSttFallback: policy.allowGoogleSttFallback,
    updatedAt,
  };
  try {
    window.localStorage.setItem(
      `${CHILD_VOICE_PROFILE_PREFIX}${_activeChildId}`,
      JSON.stringify(profile),
    );
  } catch {
    // Ignore
  }

  if (isIsolatedPlaywrightProbe()) return;

  const targetChildId = _activeChildId;
  if (_childVoiceSyncTimer) clearTimeout(_childVoiceSyncTimer);
  _childVoiceSyncTimer = setTimeout(() => {
    _childVoiceSyncTimer = null;
    void _patchChildVoiceSettings(targetChildId, profile);
  }, 150);
}

async function _patchChildVoiceSettings(
  childId: string,
  profile: ChildVoiceProfile,
): Promise<void> {
  if (typeof window === "undefined" || isIsolatedPlaywrightProbe()) return;
  try {
    const { createBrowserSupabaseClient } = await import(
      "@/lib/supabase/client"
    );
    const { getApiBaseUrl } = await import("@/lib/supabase/config");
    const supabase = createBrowserSupabaseClient();
    const { data } = await supabase.auth.getSession();
    const token = data.session?.access_token;
    if (!token || token.endsWith(".isolated-test-signature")) return;
    await fetch(
      `${getApiBaseUrl()}/profiles/children/${encodeURIComponent(childId)}/voice-settings`,
      {
        method: "PATCH",
        headers: {
          Accept: "application/json",
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          voice_id: profile.voiceId ?? null,
          speed: profile.speed,
          region: profile.region,
          provider_mode: profile.providerMode,
          allow_google_tts: profile.allowGoogleTtsFallback,
          allow_google_stt: profile.allowGoogleSttFallback,
          ...(profile.updatedAt ? { updated_at: profile.updatedAt } : {}),
        }),
        cache: "no-store",
        credentials: "omit",
      },
    );
  } catch {
    // Best-effort background sync — never blocks UI
  }
}

function _triggerPrewarm(voiceId: string, speed: number): void {
  if (
    typeof window === "undefined" ||
    isIsolatedPlaywrightProbe() ||
    !voiceId.startsWith("local_")
  ) {
    return;
  }
  void import("@/lib/reading/tts-playback")
    .then((m) => m.prewarmVoice(voiceId, speed))
    .catch(() => {});
}

export function resetVoiceLockAndPolicyForTests(): void {
  cachedPolicy = null;
  activeSessionId = null;
  _activeChildId = null;
  _suppressAutoSync = false;
  _explicitRegionSelected = false;
  _isNotifying = false;
  if (_childVoiceSyncTimer) {
    clearTimeout(_childVoiceSyncTimer);
    _childVoiceSyncTimer = null;
  }
  _localVoiceUpdatedAtByChild.clear();
  memoryLocks.clear();
  utteranceAudits.clear();
  if (_childVoiceSyncTimer) {
    clearTimeout(_childVoiceSyncTimer);
    _childVoiceSyncTimer = null;
  }
}
