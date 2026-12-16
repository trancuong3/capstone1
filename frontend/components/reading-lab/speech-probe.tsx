"use client";

import { useEffect, useRef, useState } from "react";
import {
  checkExampleSpeech,
  checkEarshotExample,
} from "@/lib/reading-lab/speech-probe";

type Reading = Awaited<ReturnType<typeof checkExampleSpeech>>;

export function SpeechProbe({ samples }: { samples: Float32Array }) {
  return (
    <div className="mt-5 border-t border-[#d4e2d6] pt-5">
      <h4 className="text-lg font-extrabold">
        Máy có nhận ra lúc bắt đầu nói?
      </h4>
      <p className="mt-1 text-sm leading-relaxed text-muted">
        Thử riêng từng bộ dò trên cùng mẫu chưa lọc. Earshot tải khoảng 54 KB,
        Silero khoảng 16,2 MB kèm thư viện chạy. Cả hai đều có thể bắt giọng
        người bên cạnh. Vùng vàng là 0,8 giây đầu chỉ có tiếng nền.
      </p>
      <div className="mt-3 grid items-start gap-3 sm:grid-cols-2">
        <Detector name="Earshot" samples={samples} />
        <Detector name="Silero" samples={samples} />
      </div>
    </div>
  );
}

function Detector({
  name,
  samples,
}: {
  name: "Earshot" | "Silero";
  samples: Float32Array;
}) {
  const active = useRef<AbortController | null>(null);
  const [result, setResult] = useState<"idle" | "running" | "failed" | Reading>(
    "idle",
  );
  useEffect(
    () => () => {
      active.current?.abort();
    },
    [],
  );
  async function run() {
    if (active.current) {
      active.current.abort();
      active.current = null;
      setResult("idle");
      return;
    }
    const request = new AbortController();
    active.current = request;
    setResult("running");
    try {
      const check =
        name === "Earshot" ? checkEarshotExample : checkExampleSpeech;
      const response = await check(samples, request.signal);
      if (!request.signal.aborted) setResult(response);
    } catch {
      if (!request.signal.aborted) setResult("failed");
    } finally {
      if (active.current === request) active.current = null;
    }
  }

  return (
    <section aria-label={name} className="min-w-0 rounded-xl bg-[#f7faf6] p-3">
      {result === "idle" || result === "failed" || result === "running" ? (
        <button
          type="button"
          onClick={() => void run()}
          className="min-h-12 w-full rounded-2xl bg-sky px-3 font-extrabold text-primary-hover"
        >
          {result === "running"
            ? `Hủy dò giọng với ${name}`
            : `Thử dò giọng với ${name}`}
        </button>
      ) : null}
      <div
        role="status"
        aria-live="polite"
        className="mt-2 text-sm leading-relaxed"
      >
        {result === "failed"
          ? "Chưa mở được bộ dò trên máy. Bạn vẫn có thể nghe các mẫu phía trên."
          : null}
        {result === "running" ? "Đang kiểm tra mẫu giọng trên máy…" : null}
        {typeof result === "object" ? (
          <div className="space-y-2">
            <p className="font-bold">
              {name} báo có lời nói ở {result.leadFrames}/{result.prefixFrames}{" "}
              khung chỉ có tiếng nền.
            </p>
            <svg
              aria-hidden="true"
              className="h-14 w-full rounded-lg"
              viewBox={`0 0 ${result.probabilities.length} 32`}
              preserveAspectRatio="none"
            >
              <rect
                width={result.probabilities.length}
                height={32}
                fill="#eaf1eb"
              />
              <rect width={result.prefixFrames} height={32} fill="#fff0ca" />
              {Array.from(result.probabilities, (v, i) => (
                <rect
                  key={i}
                  x={i}
                  y={32 - v * 32}
                  height={v * 32}
                  width={0.98}
                  fill={i < result.prefixFrames ? "#a96008" : "#087467"}
                />
              ))}
              <path
                d={`M0 16H${result.probabilities.length}`}
                stroke="#354a43"
                strokeDasharray="2 2"
                strokeWidth=".7"
              />
            </svg>
            <p>
              {result.start === null
                ? "Chưa đủ tín hiệu để xác nhận có lời nói."
                : `Máy đạt 90 ms tín hiệu ở mốc ${(result.start / 1000).toLocaleString("vi-VN", { maximumFractionDigits: 3 })} giây.`}{" "}
              Sau khoảng nền vàng, có {result.voiceFrames} khung đạt ngưỡng.
            </p>
            <p className="text-muted">
              Mỗi cột dài {result.frameMs} ms. Đường đứt là ngưỡng 0,5. Đây là
              kết quả dò giọng trên mẫu tổng hợp, chưa dùng để chấm bé.
            </p>
          </div>
        ) : null}
      </div>
    </section>
  );
}
