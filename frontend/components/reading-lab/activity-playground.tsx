"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { AudioLines, CircleStop, Volume2 } from "lucide-react";
import type { SampleName } from "@/lib/reading-lab/listening-comparison";
import { NoiseComparison } from "./noise-comparison";
import {
  createActivityExample,
  EXAMPLE_VOICES,
  loadExampleVoice,
} from "@/lib/reading-lab/activity-example";

function Track({
  label,
  flags,
  leadFrames,
}: {
  label: string;
  flags: boolean[];
  leadFrames: number;
}) {
  const count = flags.slice(0, leadFrames).filter(Boolean).length;
  return (
    <div>
      <div className="mb-1 flex flex-wrap items-baseline justify-between gap-x-2 text-sm font-bold">
        <span>{label}</span>
        <span className={count ? "text-[#91580d]" : "text-primary-hover"}>
          {count}/{leadFrames} khung báo có tiếng khi chỉ có ù
        </span>
      </div>
      <svg
        viewBox={`0 0 ${flags.length} 25`}
        preserveAspectRatio="none"
        className="h-12 w-full rounded-lg"
        aria-hidden="true"
      >
        <rect width={flags.length} height="25" fill="#eaf1eb" />
        <rect width={leadFrames} height="25" fill="#fff0ca" />
        {flags.map((active, i) =>
          active ? (
            <rect
              key={i}
              x={i}
              y="4"
              width=".95"
              height="17"
              fill={i < leadFrames ? "#a96008" : "#087467"}
            />
          ) : null,
        )}
        <path
          d={`M${leadFrames} 0v25`}
          stroke="#536660"
          strokeDasharray="2 2"
        />
      </svg>
    </div>
  );
}

export function ActivityPlayground() {
  const [voice, setVoice] = useState(0);
  const [hz, setHz] = useState<50 | 60>(50);
  const [level, setLevel] = useState(16);
  const [harmonic, setHarmonic] = useState(false);
  const [audio, setAudio] = useState<{
    index: number;
    samples: Float32Array;
  } | null>(null);
  const [failed, setFailed] = useState(false);
  const [retry, setRetry] = useState(0);
  const [playing, setPlaying] = useState<SampleName | null>(null);
  const startTime = useRef(0);
  const context = useRef<AudioContext | null>(null);
  const playback = useRef<AudioBufferSourceNode | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8000);
    let mounted = true;
    // If a tab is replaced before the effect settles (including a Strict
    // Mode remount), cancel before issuing the request, not after download.
    void Promise.resolve()
      .then(() => {
        controller.signal.throwIfAborted();
        return loadExampleVoice(EXAMPLE_VOICES[voice], controller.signal);
      })
      .then((samples) => {
        if (mounted && !controller.signal.aborted)
          setAudio({ index: voice, samples });
        else if (mounted) setFailed(true);
      })
      .catch(() => {
        if (mounted) setFailed(true);
      })
      .finally(() => clearTimeout(timer));
    return () => {
      mounted = false;
      controller.abort();
      clearTimeout(timer);
    };
  }, [voice, retry]);
  useEffect(
    () => () => {
      playback.current = null;
      const ctx = context.current;
      context.current = null;
      if (ctx) void ctx.close().catch(() => undefined);
    },
    [],
  );
  const data = useMemo(
    () =>
      audio?.index === voice
        ? createActivityExample(audio.samples, hz, level / 1000, harmonic)
        : null,
    [audio, voice, hz, level, harmonic],
  );
  function stop() {
    const src = playback.current;
    playback.current = null;
    if (src) {
      src.onended = null;
      src.stop();
      src.disconnect();
    }
    setPlaying(null);
  }
  async function hear(name: SampleName, samples: Float32Array) {
    if (!data) return;
    if (playing === name) {
      stop();
      return;
    }
    // Switch between versions at the same syllable. Restart near the end
    // so the user never hears only the quiet tail after tapping a version.
    const elapsed =
      context.current &&
      playback.current &&
      name !== "example" &&
      playing !== "example"
        ? Math.max(0, context.current.currentTime - startTime.current)
        : 0;
    const offset =
      elapsed < samples.length / data.sampleRate - 0.5 ? elapsed : 0;
    stop();
    let pending: AudioBufferSourceNode | null = null;
    try {
      const ctx = context.current ?? new AudioContext();
      context.current = ctx;
      const buffer = ctx.createBuffer(1, samples.length, data.sampleRate);
      buffer.getChannelData(0).set(samples);
      const source = ctx.createBufferSource();
      pending = source;
      playback.current = source;
      source.buffer = buffer;
      source.connect(ctx.destination);
      source.onended = () => {
        if (playback.current === source) {
          playback.current = null;
          source.disconnect();
          setPlaying(null);
        }
      };
      setPlaying(name);
      startTime.current = ctx.currentTime - offset;
      source.start(0, offset);
      if (ctx.state === "suspended") await ctx.resume();
    } catch {
      // A rejected resume from a superseded clip must not stop the new one.
      if (pending !== playback.current || context.current?.state === "closed")
        return;
      stop();
      setFailed(true);
    }
  }
  return (
    <section
      aria-labelledby="test-signal"
      className="rounded-[26px] border border-[#d4e2d6] bg-white p-5 sm:p-8"
    >
      <div className="mb-2 flex items-center gap-2 text-sm font-extrabold text-primary">
        <AudioLines className="size-5" aria-hidden="true" />
        Đo trực tiếp trên máy · Giọng đọc tổng hợp
      </div>
      <h3
        id="test-signal"
        className="text-2xl leading-tight font-black tracking-tight"
      >
        Khi nào máy tưởng có người nói?
      </h3>
      <p className="mt-2 max-w-3xl leading-relaxed text-muted">
        Mỗi đoạn bắt đầu với 0,8 giây chỉ có tiếng ù. Chọn giọng và mức ù để thử
        cùng bộ phát hiện đang dùng khi bé đọc. Không bật micro.
      </p>
      <div className="my-5 grid items-end gap-4 sm:grid-cols-[1.25fr_1fr_1fr]">
        <label className="grid gap-1 text-sm font-bold">
          Mẫu giọng giáo viên
          <select
            value={voice}
            className="min-h-12 rounded-xl border border-border bg-canvas px-3 text-base"
            onChange={(e) => {
              const nextVoice = Number(e.currentTarget.value);
              // The loader only runs when the voice or retry count changes.
              if (nextVoice === voice) return;
              stop();
              setFailed(false);
              setAudio(null);
              setVoice(nextVoice);
            }}
          >
            {EXAMPLE_VOICES.map((item, i) => (
              <option key={item.path} value={i}>
                {item.label}
              </option>
            ))}
          </select>
        </label>
        <label className="grid gap-1 text-sm font-bold">
          Tần số tiếng ù
          <select
            value={hz}
            className="min-h-12 rounded-xl border border-border bg-canvas px-3 text-base"
            onChange={(e) => {
              stop();
              setHz(e.target.value === "60" ? 60 : 50);
            }}
          >
            <option value="50">50 Hz</option>
            <option value="60">60 Hz</option>
          </select>
        </label>
        <label className="grid gap-1 text-sm font-bold">
          Biên độ ù · {(level / 10).toLocaleString("vi-VN")}% mức tối đa
          <input
            type="range"
            className="min-h-12 w-full accent-primary"
            min={0}
            max={32}
            step={2}
            value={level}
            onChange={(e) => {
              stop();
              setLevel(Number(e.target.value));
            }}
          />
        </label>
      </div>
      <div className="mb-5 flex flex-wrap items-center justify-between gap-3">
        <label className="inline-flex min-h-11 items-center gap-2 font-semibold">
          <input
            type="checkbox"
            className="size-5 accent-primary"
            checked={harmonic}
            onChange={(e) => {
              stop();
              setHarmonic(e.target.checked);
            }}
          />
          Thêm âm bội ở {2 * hz} Hz
        </label>
        {data && !failed ? (
          <button
            type="button"
            onClick={() => void hear("example", data.samples)}
            className="inline-flex min-h-12 items-center gap-2 rounded-2xl bg-sky px-4 font-extrabold text-primary-hover"
          >
            {playing === "example" ? (
              <CircleStop aria-hidden="true" className="size-5" />
            ) : (
              <Volume2 aria-hidden="true" className="size-5" />
            )}
            {playing === "example" ? "Dừng nghe" : "Nghe mẫu có tiếng ù"}
          </button>
        ) : null}
      </div>
      {failed ? (
        <div
          role="status"
          className="flex flex-wrap items-center gap-3 text-muted"
        >
          Máy chưa mở được mẫu âm thanh.
          <button
            type="button"
            className="min-h-11 font-bold text-primary underline"
            onClick={() => {
              setFailed(false);
              setRetry((x) => x + 1);
            }}
          >
            Thử lại
          </button>
        </div>
      ) : data ? (
        <div className="space-y-4">
          <Track
            label="Trước khi lọc"
            flags={data.before}
            leadFrames={data.leadFrames}
          />
          <Track
            label="Sau khi lọc tín hiệu phát hiện"
            flags={data.after}
            leadFrames={data.leadFrames}
          />
          <p className="text-sm leading-relaxed text-muted">
            Mỗi vạch là một khung 20 mili giây vượt ngưỡng. Nền vàng là khoảng
            thử trước khi phát giọng. Bộ lọc chỉ hỗ trợ nhận biết lúc bắt đầu
            nói, giữ nguyên âm thanh gốc để nhận dạng. Số khung này không phải
            số từ đọc sai.
          </p>
          <NoiseComparison
            key={[voice, hz, level, harmonic, retry].join("/")}
            input={data.samples}
            playing={playing}
            play={(name, samples) => void hear(name, samples)}
            stop={stop}
          />
        </div>
      ) : (
        <p role="status">Đang mở mẫu giọng trên máy…</p>
      )}
    </section>
  );
}
