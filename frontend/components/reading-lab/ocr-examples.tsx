"use client";

import { useEffect, useState } from "react";
import Image from "next/image";
import { ScanText, ChevronDown } from "lucide-react";
import {
  fixtureCondition,
  markOcrDifferences,
  OCR_CONDITIONS,
  type OcrExample,
} from "@/lib/reading-lab/ocr-examples";

const examples = [
  [
    "vi_noise_02",
    "Đọc đúng hơn",
    "Tên An và tiếng “bàn” đã khớp với ảnh. Trước đó, máy nhận thành “Ẩn” và “bản”.",
  ],
  [
    "vi_small_text_01",
    "Vẫn còn nhầm",
    "Máy đã nhận đúng “líu” nhưng đổi “cành” thành “cảnh”. Tổng số lỗi không đổi.",
  ],
  [
    "vi_italic_03",
    "Phát sinh lỗi",
    "Chữ “gốc” thành “góc” làm thay đổi nghĩa của câu. Nếu bé đọc “gốc”, người lớn cần sửa bản quét trước khi so với lời bé.",
  ],
] as const;
const root = "/reading-lab-assets/ocr/";

function ReadingSample({
  expected,
  result,
  label,
}: {
  expected: string;
  result: OcrExample["after"];
  label: string;
}) {
  const marks = markOcrDifferences(expected, result.text);
  return (
    <div className="min-w-0 rounded-2xl border border-[#d4e2d6] bg-white p-4">
      <h5 className="flex flex-wrap items-center justify-between gap-2 font-extrabold">
        {label}
        <span className="text-sm font-semibold tabular-nums">
          {result.errors} lỗi ký tự
        </span>
      </h5>
      <p className="mt-2 text-lg leading-relaxed [overflow-wrap:anywhere]">
        {marks.map(({ from, to }, i) =>
          from === to ? (
            to
          ) : (
            <mark
              key={i}
              className="rounded bg-[#ffe2ad] font-black text-[#703608] underline decoration-2 underline-offset-2"
            >
              {to === "" ? (
                <>
                  <span aria-hidden="true">□</span>
                  <span className="sr-only"> thiếu {from} </span>
                </>
              ) : to === " " ? (
                <>
                  <span aria-hidden="true">␣</span>
                  <span className="sr-only"> khoảng trắng </span>
                </>
              ) : (
                to
              )}
            </mark>
          ),
        )}
      </p>
    </div>
  );
}

function SourceImage({ row }: { row: OcrExample }) {
  const [unavailable, setUnavailable] = useState(false);
  return (
    <figure className="my-4 grid items-center gap-4 md:grid-cols-2">
      {unavailable ? (
        <p className="rounded-xl bg-white p-4 text-sm" role="status">
          Không mở được ảnh gốc đã kiểm tra. Vẫn có thể đối chiếu phần chữ.
        </p>
      ) : (
        <a
          className="relative block aspect-[2.2] rounded-xl border border-[#d4e2d6] bg-white focus-visible:outline-2"
          href={root + row.id + ".png"}
          target="_blank"
          rel="noreferrer"
          aria-label="Mở ảnh mẫu ở kích thước gốc trong thẻ mới"
        >
          <Image
            fill
            unoptimized
            className="rounded-xl object-contain"
            src={root + row.id + ".png"}
            alt={"Trang mẫu " + OCR_CONDITIONS[row.condition]}
            onError={() => setUnavailable(true)}
          />
        </a>
      )}
      <figcaption className="min-w-0">
        <p className="text-sm font-extrabold text-primary-hover">
          Chữ chuẩn của ảnh · {row.characters} ký tự
        </p>
        <p className="mt-1 text-lg leading-relaxed whitespace-pre-line [overflow-wrap:anywhere]">
          {row.expected}
        </p>
      </figcaption>
    </figure>
  );
}

function ComparePages() {
  const [id, setId] = useState<string>(examples[0][0]);
  const [request, setRequest] = useState(0);
  const [rows, setRows] = useState<OcrExample[] | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    async function load() {
      const response = await fetch(root + "examples.json", {
        signal: controller.signal,
        credentials: "omit",
        redirect: "error",
      });
      if (!response.ok) throw new Error("Report not installed");
      const data: { rows: OcrExample[] } = await response.json();
      const items = data?.rows;
      if (
        !Array.isArray(items) ||
        items.length !== 63 ||
        new Set(items.map((r) => r.id)).size !== items.length ||
        !items.every(
          (r) =>
            typeof r.id === "string" &&
            !!r.condition &&
            fixtureCondition(r.id) === r.condition &&
            [r.expected, r.before.text, r.after.text].every(
              (v) => typeof v === "string" && v.length <= 512,
            ),
        )
      )
        throw new Error("Unexpected sample report");
      if (!controller.signal.aborted) setRows(items);
    }
    void load().catch(() => {
      if (!controller.signal.aborted) setRows([]);
    });
    return () => controller.abort();
  }, [request]);
  if (!rows)
    return (
      <p role="status" className="mt-3">
        Đang mở bản đối chiếu…
      </p>
    );
  const row = rows.find((r) => r.id === id);
  if (!row)
    return (
      <div className="mt-3 flex flex-wrap items-center gap-2">
        <p role="status">Chưa mở được các mẫu thử trên máy này.</p>
        <button
          type="button"
          className="min-h-11 font-bold underline"
          onClick={() => {
            setRows(null);
            setRequest((n) => n + 1);
          }}
        >
          Mở lại
        </button>
      </div>
    );
  const note = examples.find(([key]) => key === row.id)?.[2];
  return (
    <div className="pt-3">
      <p className="text-sm leading-relaxed text-muted">
        63 ảnh được dựng từ 18 đoạn chữ. Có 16 ảnh giảm lỗi, 45 ảnh giữ nguyên
        số lỗi và 2 ảnh tăng lỗi. Đây là kết quả Tesseract đã ghi lại. Chọn một
        ảnh để so từng chữ.
      </p>
      <div className="mt-4 flex flex-wrap items-center gap-2">
        {examples.map(([key, label]) => (
          <button
            key={key}
            type="button"
            aria-pressed={key === id}
            onClick={() => setId(key)}
            className="min-h-11 rounded-xl border border-[#c1d8ce] bg-white px-3 text-sm font-bold aria-pressed:border-primary aria-pressed:bg-primary aria-pressed:text-white"
          >
            {label}
          </button>
        ))}
        <label className="ms-auto flex min-w-0 flex-wrap items-center gap-2 text-sm font-bold max-sm:w-full">
          Ảnh mẫu
          <select
            className="min-h-11 min-w-0 grow rounded-xl border border-[#c1d8ce] bg-white px-2 text-base"
            value={id}
            onChange={(e) => setId(e.target.value)}
          >
            {rows.map((item) => (
              <option value={item.id} key={item.id}>
                {OCR_CONDITIONS[item.condition]} · {Number(item.id.slice(-2))}
              </option>
            ))}
          </select>
        </label>
      </div>
      <SourceImage key={row.id} row={row} />
      <div className="grid gap-3 md:grid-cols-2">
        <ReadingSample
          expected={row.expected}
          result={row.before}
          label="Bản trước"
        />
        <ReadingSample
          expected={row.expected}
          result={row.after}
          label="Bản mới"
        />
      </div>
      <p className="mt-2 text-sm leading-relaxed text-muted">
        Gạch chân đánh dấu chỗ khác với chữ chuẩn. Ký hiệu □ là ký tự bị thiếu,
        ␣ là khoảng trắng khác bản chuẩn. Chạm ảnh để phóng to.
      </p>
      <p
        className="mt-3 rounded-xl bg-[#e1f2e9] p-3 font-bold leading-relaxed text-primary-hover"
        role="status"
      >
        {note ||
          "Số lỗi ký tự trên ảnh này từ " +
            row.before.errors +
            " thành " +
            row.after.errors +
            ". ViRead chỉ mở trang sau khi kiểm tra chính tả, nội dung và hình ảnh."}
      </p>
    </div>
  );
}

export function OcrExamples() {
  const [open, setOpen] = useState(false);
  return (
    <section
      className="mt-4 rounded-[20px] border border-[#c5ddd0] bg-[#f4f8f1] px-4 py-3 sm:px-5"
      aria-labelledby="ocr-examples-heading"
    >
      <h4 id="ocr-examples-heading">
        <button
          type="button"
          className="flex min-h-12 w-full items-center gap-3 text-start text-lg font-black text-primary-hover"
          aria-expanded={open}
          aria-controls="ocr-examples-view"
          onClick={() => setOpen(!open)}
        >
          <ScanText aria-hidden="true" className="size-6 shrink-0" />
          Đối chiếu 63 ảnh với chữ máy nhận
          <ChevronDown
            aria-hidden="true"
            className={"ms-auto size-5 shrink-0 " + (open ? "rotate-180" : "")}
          />
        </button>
      </h4>
      <div id="ocr-examples-view" hidden={!open}>
        {open ? <ComparePages /> : null}
      </div>
    </section>
  );
}
