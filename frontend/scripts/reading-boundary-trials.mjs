// Offline ablations only. The app never imports this module. The Vite transform
// alters only the in-memory module and fails closed if either seam has moved.
export const boundaryTrials = {
  name: "reading-lab-boundary-trials",
  enforce: "pre",
  transform(code, id) {
    if (
      !id
        .replaceAll("\\", "/")
        .endsWith("/lib/reading/local-segment-speech-recognition.ts")
    )
      return;
    function replaceOnce(original, alternate) {
      if (code.split(original).length !== 2)
        throw new Error(
          "Changed segmentation seam. Revalidate the ablation first.",
        );
      code = code.replace(original, alternate);
    }
    replaceOnce(
      "activeSpanMs >= MAX_SEGMENT_MS",
      "(this.trialCut?.(activeSpanMs, rawRms, chunk.length) ?? (activeSpanMs >= MAX_SEGMENT_MS))",
    );
    replaceOnce(
      "Math.min(combined.length, OVERLAP_CARRY_SAMPLES)",
      "Math.min(combined.length, this.trialCarry ?? OVERLAP_CARRY_SAMPLES)",
    );
    return { code, map: null };
  },
};

const ms = (n) => n * 16;
const policies = {
  original: {},
  short: { carry: 160 },
  dip: { dip: true },
  dip_short: { dip: true, gapCarry: 100 },
  longer: { limit: 5400 },
  longer_dip: { limit: 5400, dip: true, gapCarry: 100 },
};

export function tryBoundary(rec, name, interims, stats) {
  if (!Object.hasOwn(policies, name))
    throw new Error("Unknown segmentation ablation");
  const {
    limit = 3600,
    carry = 320,
    dip = false,
    gapCarry = carry,
  } = policies[name];
  rec.interimResults = interims;
  stats.forced = 0;
  stats.at_dip = 0;
  stats.decode_samples = 0;
  stats.peak_window = 0;
  let lowSamples = 0;
  const flush = rec.flushCurrentSegment.bind(rec);
  rec.flushCurrentSegment = (forced = false) => {
    if (forced) stats.forced++;
    lowSamples = 0;
    return flush(forced);
  };
  if (name === "original") return;
  rec.trialCut = (span, rms, samples) => {
    // The first 2.8 s are always identical. Short glottal breaks do not
    // trigger a cut. No look-ahead, transcript, language cues or extra VAD.
    const low =
      dip &&
      span >= 2800 &&
      rec.voicedSamples >= ms(1000) &&
      rms * rms < (0.16 * rec.segmentSumSq) / rec.voicedSamples;
    lowSamples = low ? lowSamples + samples : 0;
    const quiet = lowSamples >= ms(80);
    rec.trialCarry = ms(quiet ? gapCarry : carry);
    if (quiet) stats.at_dip++;
    return quiet || span >= limit;
  };
}
