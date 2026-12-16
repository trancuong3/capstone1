"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { AudioLines, CircleStop, Play, SlidersHorizontal } from "lucide-react";
import { cn } from "@/lib/utils/cn";
import { TranscriptComparison } from "./transcript-comparison";
import { SpeechProbe } from "./speech-probe";
import {
  addHiss,
  compareOnDevice,
  COMPARISON_FILTERS,
  noiseReductionDb,
  type ComparisonResult,
  type DemoFilter,
  type SampleName,
} from "@/lib/reading-lab/listening-comparison";

const format = (n: number) =>
  n.toLocaleString("vi-VN", { maximumFractionDigits: 1 });

export function NoiseComparison({
  input,
  playing,
  play,
  stop,
}: {
  input: Float32Array;
  playing: SampleName | null;
  play: (name: SampleName, samples: Float32Array) => void;
  stop: () => void;
}) {
  const [filter, setFilter] = useState<DemoFilter>("wiener");
  const [hiss, setHiss] = useState(true);
  const [progress, setProgress] = useState<number | null>(null);
  const [failed, setFailed] = useState(false);
  const [result, setResult] = useState<ComparisonResult | null>(null);
  const active = useRef<AbortController | null>(null);
  const noisy = useMemo(() => (hiss ? addHiss(input) : input), [hiss, input]);
  useEffect(() => () => active.current?.abort(), []);

  function cancel() {
    active.current?.abort();
    active.current = null;
    setProgress(null);
    setResult(null);
    setFailed(false);
    stop();
  }

  async function compare() {
    if (active.current) {
      cancel();
      return;
    }
    stop();
    setFailed(false);
    setProgress(-1);
    const request = new AbortController();
    active.current = request;
    try {
      const response = await compareOnDevice(
        filter,
        noisy,
        request.signal,
        setProgress,
      );
      if (!request.signal.aborted) setResult(response);
    } catch {
      if (!request.signal.aborted) setFailed(true);
    } finally {
      if (active.current === request) {
        active.current = null;
        setProgress(null);
      }
    }
  }

  const versions = [
    { id: "noisy", title: "Chưa lọc", samples: noisy },
    { id: "filtered", title: "Đã lọc", samples: result?.filtered },
    ...(filter === "wiener"
      ? []
      : [
          {
            id: "mixed" as const,
            title: "Pha lại âm gốc",
            samples: result?.mixed,
          },
        ]),
  ] as const;

  return (
    <div className="mt-7 border-t border-border pt-6">
      <p className="mb-2 flex items-center gap-2 text-sm font-extrabold text-primary">
        <SlidersHorizontal className="size-4" aria-hidden="true" /> Dành cho
        người lớn · Thử trên mẫu giọng ở trên
      </p>
      <h4 className="text-2xl font-black tracking-tight">
        Cùng nghe trước và sau khi lọc
      </h4>
      <p className="mt-2 max-w-3xl leading-relaxed text-muted">
        Chỉ mẫu thử này đi qua bộ lọc. Tất cả được xử lý trên máy, không đổi
        cách chấm khi bé đọc.
      </p>
      <div className="my-4 flex flex-wrap items-end gap-3">
        <label className="grid min-w-0 flex-1 basis-64 gap-1 text-sm font-bold">
          Chọn bộ lọc
          <select
            value={filter}
            className="min-h-12 w-full min-w-0 rounded-xl border border-border bg-canvas px-3 text-base"
            onChange={(e) => {
              cancel();
              setFilter(e.target.value as DemoFilter);
            }}
          >
            {Object.entries(COMPARISON_FILTERS).map(([id, info]) => (
              <option key={id} value={id}>
                {info.title}
              </option>
            ))}
          </select>
        </label>
        <label className="inline-flex min-h-12 items-center gap-2 font-semibold">
          <input
            type="checkbox"
            checked={hiss}
            onChange={(e) => {
              cancel();
              setHiss(e.target.checked);
            }}
            className="size-5 accent-primary"
          />
          Thêm tiếng xì
        </label>
        {!result ? (
          <button
            type="button"
            onClick={() => void compare()}
            className="inline-flex min-h-12 items-center justify-center gap-2 rounded-2xl bg-primary px-5 font-extrabold text-white hover:bg-primary-hover"
          >
            {progress === null ? (
              <AudioLines className="size-5" aria-hidden="true" />
            ) : (
              <CircleStop className="size-5" aria-hidden="true" />
            )}
            {progress !== null
              ? "Hủy lọc"
              : failed
                ? "Thử lại bộ lọc"
                : "Lọc thử trên máy"}
          </button>
        ) : null}
      </div>
      <p className="text-sm leading-relaxed text-muted">
        {COMPARISON_FILTERS[filter].detail}
      </p>
      {progress !== null ? (
        <p
          role="status"
          className="mt-3 rounded-2xl bg-sky p-3 font-bold text-primary-hover"
        >
          {progress < 0
            ? "Đang mở bộ lọc…"
            : progress > 0
              ? "Đang lọc · " + Math.floor(progress * 100) + "%"
              : "Đang lọc mẫu âm thanh…"}
        </p>
      ) : null}
      {failed ? (
        <p
          role="status"
          className="mt-3 rounded-2xl bg-[#fff9e9] p-3 text-[#664b19]"
        >
          Máy chưa chạy được bộ lọc này. Bạn vẫn nghe được bản gốc và có thể
          chọn bộ lọc khác.
        </p>
      ) : null}
      {result || failed ? (
        <div className="mt-4 rounded-[20px] bg-[#f5f7ee] p-4">
          <div
            className={cn(
              "grid gap-2",
              filter === "wiener" ? "sm:grid-cols-2" : "sm:grid-cols-3",
            )}
          >
            {versions.map(({ id, title, samples }) => {
              if (!samples) return null;
              const isPlaying = playing === id;
              const diff = noiseReductionDb(noisy, samples);
              return (
                <button
                  key={id}
                  type="button"
                  aria-pressed={isPlaying}
                  aria-label={
                    isPlaying ? "Dừng nghe " + title : "Nghe " + title
                  }
                  onClick={() => play(id, samples)}
                  className={cn(
                    "flex min-h-16 items-center gap-3 rounded-2xl border px-3 py-3 text-start transition-colors motion-reduce:transition-none",
                    isPlaying
                      ? "border-primary bg-primary text-white"
                      : "border-border bg-white text-primary-hover hover:bg-sky",
                  )}
                >
                  {isPlaying ? (
                    <CircleStop
                      className="size-5 shrink-0"
                      aria-hidden="true"
                    />
                  ) : (
                    <Play className="size-5 shrink-0" aria-hidden="true" />
                  )}
                  <span className="flex flex-col break-words font-extrabold">
                    {title}
                    <span className="text-sm font-semibold">
                      {id === "noisy"
                        ? "Mẫu ban đầu"
                        : diff === null
                          ? "Đầu mẫu yên lặng"
                          : Math.abs(diff) < 0.05
                            ? "Nền gần như cũ"
                            : (diff > 0 ? "Giảm " : "Tăng ") +
                              format(Math.abs(diff)) +
                              " dB nền"}
                    </span>
                  </span>
                </button>
              );
            })}
          </div>
          {result ? (
            <p
              role="status"
              className="mt-3 text-sm leading-relaxed text-muted"
            >
              Mở bộ lọc mất <strong>{format(result.loadMs)} ms</strong>. Lọc{" "}
              {format(noisy.length / 16000)} giây âm thanh mất{" "}
              <strong>{format(result.filterMs)} ms</strong>. Độ giảm chỉ đo
              trong 0,8 giây đầu chưa có giọng. Nền nhỏ hơn chưa cho biết máy
              nghe đúng thêm bao nhiêu tiếng.
            </p>
          ) : null}
          {result ? (
            <TranscriptComparison
              tracks={versions.flatMap((v) =>
                v.samples ? [{ title: v.title, samples: v.samples }] : [],
              )}
            />
          ) : null}
        </div>
      ) : null}
      <SpeechProbe key={hiss ? "with-hiss" : "without-hiss"} samples={noisy} />
    </div>
  );
}
