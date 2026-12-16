// Run with Node 24+. Uses the exact activity detector, no files or microphone.
import { performance } from "node:perf_hooks";
import { writeFileSync } from "node:fs";
import {
  detectSpeechActivity,
  INITIAL_NOISE_FLOOR,
  SpeechBandMeter16k,
} from "../lib/reading/speech-band-meter.ts";

const rate = 16000;
const stats = {};
function sweep(label, hzValues, levels, mode, durations = [0]) {
  let trials = 0;
  const counts = {
    broadband: { falseStarts: 0, misses: 0, delays: [] },
    bandLimited: { falseStarts: 0, misses: 0, delays: [] },
  };
  for (const hz of hzValues)
    for (const peak of levels)
      for (const frameLength of [171, 320, 512])
        for (let phase = 0; phase < 8; phase++)
          for (const duration of durations) {
            trials++;
            const signal = new Float32Array(rate);
            const onset = 0.52;
            for (let i = 0; i < signal.length; i++) {
              const time = i / rate;
              const x = 2 * Math.PI * hz * time + (phase * Math.PI) / 4;
              const hum = peak * Math.sin(x);
              const syllable = time >= onset && time < onset + duration / 1000;
              signal[i] =
                mode === "hum"
                  ? hum
                  : mode === "humAndVoice"
                    ? hum +
                      (syllable
                        ? 0.009 * Math.sin(2 * Math.PI * 209 * time)
                        : 0)
                    : mode === "voice"
                      ? syllable
                        ? hum
                        : 0
                      : hum + 0.2 * peak * Math.sin(2 * x);
            }
            for (const [name, results] of Object.entries(counts)) {
              const meter =
                name === "bandLimited" ? new SpeechBandMeter16k() : undefined;
              let floor = INITIAL_NOISE_FLOOR;
              let falseStart = false;
              let firstTime = null;
              for (
                let i = 0;
                i + frameLength <= signal.length;
                i += frameLength
              ) {
                const frame = signal.subarray(i, i + frameLength);
                let power = 0,
                  maximum = 0;
                for (const v of frame) {
                  power += v * v;
                  maximum = Math.max(maximum, Math.abs(v));
                }
                meter?.measure(frame);
                const decision = detectSpeechActivity(
                  Math.sqrt(power / frame.length),
                  maximum,
                  floor,
                  meter,
                );
                // Count a trial once, even if a continuous hum trips every window.
                // Continue scanning independently to test detection during the burst.
                if (decision.isOnsetFrame) {
                  if (!duration || (i + frameLength) / rate <= onset)
                    falseStart = true;
                  else if (
                    i / rate < onset + duration / 1000 &&
                    firstTime === null
                  )
                    firstTime = ((i + frameLength) / rate - onset) * 1000;
                } else floor = decision.quietFloor;
              }
              if (falseStart) results.falseStarts++;
              if (duration && firstTime === null) results.misses++;
              if (firstTime !== null) results.delays.push(firstTime);
            }
          }
  stats[label] = { trials, hzValues, levels, durations };
  for (const [name, { falseStarts, misses, delays }] of Object.entries(
    counts,
  )) {
    delays.sort((a, b) => a - b);
    stats[label][name] = {
      falseStarts,
      misses,
      medianEndOfFirstPositiveWindowMs: delays.length
        ? Number(delays[Math.floor(delays.length / 2)].toFixed(2))
        : null,
    };
  }
}

sweep("humOnly", [30, 40, 50, 60], [0.008, 0.016, 0.024], "hum");
sweep(
  "humAndShortBurst",
  [50, 60],
  [0.008, 0.016, 0.024],
  "humAndVoice",
  [100, 200],
);
sweep(
  "quietBurst",
  [100, 125, 190, 260, 310, 420],
  [0.006, 0.012],
  "voice",
  [100, 200],
);
sweep("humWithHarmonic", [50, 60], [0.008, 0.016, 0.024], "harmonic");

const probe = Float32Array.from(
  { length: 320 },
  (_, i) => 0.02 * Math.sin((i * 2 * Math.PI * 50) / rate),
);
const timing = [];
for (let r = 0; r < 21; r++) {
  const meter = new SpeechBandMeter16k();
  const start = performance.now();
  for (let i = 0; i < 5000; i++) meter.measure(probe);
  if (r > 0) timing.push((performance.now() - start) / 100);
}
timing.sort((a, b) => a - b);
const report = {
  runtime: process.version,
  sampleRate: rate,
  frameSamples: [171, 320, 512],
  phases: 8,
  notes:
    "Synthetic tones, no spoken words. Each trial lasts one second. These counts are not ASR accuracy.",
  stats,
  medianFilterMsPerSecond: Number(((timing[9] + timing[10]) / 2).toFixed(3)),
};
console.log(JSON.stringify(report, null, 2));
if (process.argv[2])
  writeFileSync(process.argv[2], JSON.stringify(report, null, 2) + "\n", {
    encoding: "utf8",
  });
