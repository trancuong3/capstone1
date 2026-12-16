import {
  detectSpeechActivity,
  INITIAL_NOISE_FLOOR,
  SpeechBandMeter16k,
} from "@/lib/reading/speech-band-meter";

const SAMPLE_RATE = 16000;
const FRAME = 320;
const LEAD_FRAMES = 40;
const TAIL_FRAMES = 15;

export const EXAMPLE_VOICES = [
  {
    label: "Trúc Ly · Bắc",
    path: "/audio/voice-previews/local_north_truc_ly__female.mp3",
  },
  {
    label: "Ngọc Trân · Trung",
    path: "/audio/voice-previews/local_central_ngoc_tran__female.mp3",
  },
  {
    label: "Mỹ Duyên · Nam",
    path: "/audio/voice-previews/local_south_my_duyen__female.mp3",
  },
] as const;

export interface ActivityExample {
  sampleRate: number;
  samples: Float32Array;
  leadFrames: number;
  before: boolean[];
  after: boolean[];
}

/** Known leading silence before the locally decoded, synthetic teacher clip.
 * Scores are per-frame onset candidates, not word errors or a recording.
 */
export function createActivityExample(
  voice: Float32Array,
  hz: 50 | 60,
  amplitude: number,
  harmonic: boolean,
): ActivityExample {
  const frames = LEAD_FRAMES + Math.ceil(voice.length / FRAME) + TAIL_FRAMES;
  const samples = new Float32Array(frames * FRAME);
  samples.set(voice, LEAD_FRAMES * FRAME);
  for (let i = 0; i < samples.length; i++) {
    const phase = (2 * Math.PI * hz * i) / SAMPLE_RATE;
    samples[i] = Math.max(
      -1,
      Math.min(
        1,
        samples[i] +
          amplitude *
            (Math.sin(phase) + (harmonic ? 0.2 * Math.sin(phase * 2) : 0)),
      ),
    );
  }
  function analyze(meter?: SpeechBandMeter16k) {
    const flags: boolean[] = [];
    let floor = INITIAL_NOISE_FLOOR;
    for (let i = 0; i < frames; i++) {
      const chunk = samples.subarray(i * FRAME, (i + 1) * FRAME);
      let sum = 0,
        peak = 0;
      for (const sample of chunk) {
        sum += sample * sample;
        peak = Math.max(peak, Math.abs(sample));
      }
      meter?.measure(chunk);
      const result = detectSpeechActivity(
        Math.sqrt(sum / FRAME),
        peak,
        floor,
        meter,
      );
      flags.push(result.isOnsetFrame);
      if (!result.isOnsetFrame) floor = result.quietFloor;
    }
    return flags;
  }
  return {
    samples,
    sampleRate: SAMPLE_RATE,
    leadFrames: LEAD_FRAMES,
    before: analyze(),
    after: analyze(new SpeechBandMeter16k()),
  };
}

export async function loadExampleVoice(
  voice: (typeof EXAMPLE_VOICES)[number],
  signal: AbortSignal,
) {
  const response = await fetch(voice.path, {
    credentials: "omit",
    signal,
    redirect: "error",
  });
  if (!response.ok) throw Error("Missing local audio");
  const buffer = await response.arrayBuffer();
  if (buffer.byteLength > 1024 * 1024) throw Error("Unexpected preview size");
  const context = new OfflineAudioContext(1, 1, SAMPLE_RATE);
  const decoded = await context.decodeAudioData(buffer);
  if (
    decoded.duration > 12 ||
    !decoded.length ||
    decoded.sampleRate !== SAMPLE_RATE
  )
    throw Error("Unexpected recording length");
  // Use mono channel 0. All selected ViRead previews are mono teacher clips.
  return decoded.getChannelData(0);
}
