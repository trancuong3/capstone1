"use client";

import { useEffect, useRef, useState } from "react";
import { Captions } from "lucide-react";
import {
  PREVIEW_TEXT,
  transcribeTracks,
  type Transcript,
  type ComparisonTrack,
} from "@/lib/reading-lab/transcribe-comparison";

export function TranscriptComparison({
  tracks,
}: {
  tracks: ComparisonTrack[];
}) {
  const [state, setState] = useState<"ready" | "running" | "done" | "failed">(
    "ready",
  );
  const [rows, setRows] = useState<Transcript[]>([]);
  const active = useRef<AbortController | null>(null);
  useEffect(
    () => () => {
      active.current?.abort();
      active.current = null;
    },
    [],
  );
  async function run() {
    if (active.current) {
      active.current.abort();
      active.current = null;
      setState("ready");
      setRows([]);
      return;
    }
    const request = new AbortController();
    active.current = request;
    setState("running");
    setRows([]);
    try {
      await transcribeTracks(tracks, request.signal, setRows);
      if (!request.signal.aborted) setState("done");
    } catch {
      if (!request.signal.aborted) setState("failed");
    } finally {
      if (active.current === request) active.current = null;
    }
  }
  return (
    <div className="mt-4 border-t border-[#d4e2d6] pt-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0 flex-1 basis-64">
          <h5 className="text-lg font-black text-primary-hover">
            Máy chép đúng hơn không?
          </h5>
          <p className="mt-1 text-sm leading-relaxed text-muted">
            Dùng bộ nhận dạng tiếng Việt của ViRead trên máy. Chỉ mở khi bạn
            bấm, khoảng 46 MB.
          </p>
        </div>
        {state !== "done" ? (
          <button
            type="button"
            className="inline-flex min-h-12 items-center gap-2 rounded-2xl bg-primary px-4 py-2 font-extrabold text-white hover:bg-primary-hover"
            onClick={() => void run()}
          >
            <Captions className="size-5" aria-hidden="true" />
            {state === "running"
              ? "Hủy chép lời"
              : state === "failed"
                ? "Thử chép lại"
                : "So sánh bản chép"}
          </button>
        ) : null}
      </div>
      <div aria-live="polite" aria-atomic="false">
        {state === "running" ? (
          <p className="mt-3 font-bold text-primary-hover">
            {rows.length === 0
              ? "Đang mở giọng mẫu và chép bản đầu…"
              : "Đang chép bản " +
                (rows.length + 1) +
                "/" +
                tracks.length +
                "…"}
          </p>
        ) : state === "failed" ? (
          <p role="status" className="mt-3 text-[#744d13]">
            Máy chưa chép được mẫu này. Bạn vẫn có thể nghe các bản âm thanh.
          </p>
        ) : null}
        {rows.length ? (
          <div className="mt-3 grid gap-2">
            <p className="leading-relaxed">
              <strong>Câu mẫu · </strong>
              {PREVIEW_TEXT}
            </p>
            {rows.map((row) => (
              <div
                key={row.title}
                className="rounded-2xl border border-border bg-white p-3"
              >
                <p className="flex flex-wrap justify-between gap-x-3 font-extrabold text-primary-hover">
                  {row.title}
                  <span>
                    {row.errors} lỗi / {row.count} tiếng
                  </span>
                </p>
                <p className="mt-1 break-words leading-relaxed">
                  {row.text || "Máy chưa nghe được tiếng nào."}
                </p>
              </div>
            ))}
            <p className="text-sm leading-relaxed text-muted">
              Mỗi lần thêm, bớt hoặc thay một tiếng tính một lỗi. Câu mẫu chỉ
              dùng để so sau khi máy chép xong. Một lượt nghe chưa đủ để chọn bộ
              lọc cho trẻ.
            </p>
          </div>
        ) : null}
      </div>
    </div>
  );
}
