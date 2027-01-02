export interface SynthesizedAudioMeta {
  readonly resolvedVoiceId: string | null;
  readonly usedFallbackVoice: boolean;
  readonly provider?: string | null;
  readonly region?: string | null;
  readonly modelVersion?: string | null;
  readonly cachedSpeed?: number | null;
}

const synthesizedAudioMeta = new WeakMap<Blob, SynthesizedAudioMeta>();

// The fallback flag is optional on older workers. An explicit different
// narrator must never be stored or re-labelled as the selected speaker.
export function matchesRequestedVoice(
  expected: string,
  result?: {
    readonly resolvedVoiceId?: string | null;
    readonly usedFallbackVoice?: boolean;
  },
): boolean {
  const served = result?.resolvedVoiceId?.trim();
  return !result?.usedFallbackVoice && (!served || served === expected);
}

export function setSynthesizedAudioMeta(
  audio: Blob,
  meta: SynthesizedAudioMeta,
): void {
  synthesizedAudioMeta.set(audio, meta);
}

export function getSynthesizedAudioMeta(
  audio: Blob,
): SynthesizedAudioMeta | undefined {
  return synthesizedAudioMeta.get(audio);
}
