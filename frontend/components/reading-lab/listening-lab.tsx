"use client";

import { useState } from "react";
import {
  BadgeCheck,
  BookOpen,
  Ear,
  ImageOff,
  RefreshCw,
  ScanText,
  Waves,
} from "lucide-react";
import { cn } from "@/lib/utils/cn";
import { ActivityPlayground } from "./activity-playground";

const examples = [
  {
    title: "Mất dấu khi quét",
    icon: ImageOff,
    ocr: "nghi",
    heard: "nghỉ",
    outcome: "Kiểm tra bản quét",
    child: "Mình đọc tiếng khác trước nhé.",
    why: "Bản quét lệch dấu so với chữ đã đối chiếu. Giữ lại vị trí để người lớn sửa bản nguồn trước khi dùng để đánh giá.",
  },
  {
    title: "Lớp học ồn",
    icon: Waves,
    ocr: "nghỉ",
    heard: "…",
    outcome: "Chưa nghe rõ",
    child: "Cú nghe chưa rõ. Con cứ đọc tiếp nhé.",
    why: "Một đoạn âm thanh bị che lấp không cho biết bé có bỏ tiếng đó hay không. Có thể nghe lại sau, không bắt bé lặp cả câu.",
  },
  {
    title: "Hỏi hay ngã?",
    icon: Ear,
    ocr: "nghỉ",
    heard: "nghĩ",
    outcome: "Cần nghe trong câu",
    child: "Mình cùng nghe lại câu Mây nghỉ chân nhé.",
    why: "“Nghỉ” và “nghĩ” khác nghĩa. Máy có thể nhầm thanh. Giữ nguyên chữ và gợi ý người lớn nghe lại trong ngữ cảnh, không tự đoán quê quán.",
  },
  {
    title: "Nghe rõ",
    icon: BadgeCheck,
    ocr: "nghỉ",
    heard: "nghỉ",
    outcome: "Tiếp tục đọc",
    child: "Mình sang cụm tiếp theo nhé.",
    why: "Bản chữ đã đối chiếu và bản chép lời trùng nhau. Trong minh họa này, bé có thể đi tiếp mà không cần xác nhận.",
  },
] as const;

export function ListeningLab() {
  const [index, setIndex] = useState(0);
  const item = examples[index];
  return (
    <section aria-labelledby="listen-heading" className="space-y-5">
      <div className="rounded-[26px] border border-[#d4e2d6] bg-white p-5 sm:p-8">
        <div className="mb-1 flex flex-wrap items-center justify-between gap-x-3">
          <p className="text-sm font-extrabold text-primary">
            Tình huống mô phỏng · Không dùng micro
          </p>
          <a
            href="#test-signal"
            className="inline-flex min-h-11 items-center gap-2 text-sm font-extrabold text-primary-hover underline underline-offset-4"
          >
            <Waves className="size-4" aria-hidden="true" />
            Tới phần nghe thử bộ lọc
          </a>
        </div>
        <h2
          id="listen-heading"
          className="text-2xl font-black tracking-tight sm:text-[30px]"
        >
          Nếu máy nghe khác chữ trong sách?
        </h2>
        <p className="mt-2 max-w-3xl leading-relaxed text-muted">
          Thay đổi một điều kiện trong câu “Mây nghỉ chân.” để xem ViRead nên
          phản hồi thế nào. Các kết quả dưới đây được soạn sẵn để thử cách hướng
          dẫn.
        </p>
        <div className="my-5 grid grid-cols-2 gap-2 md:grid-cols-4">
          {examples.map(({ title, icon: Icon }, i) => (
            <button
              key={title}
              type="button"
              className={cn(
                "flex min-h-12 items-center justify-center gap-2 rounded-2xl border px-2 py-2 text-sm font-bold sm:text-base",
                i === index
                  ? "border-primary bg-sky text-primary-hover"
                  : "border-border text-ink hover:bg-canvas",
              )}
              aria-pressed={index === i}
              onClick={() => setIndex(i)}
            >
              <Icon aria-hidden="true" className="size-5 shrink-0" />
              {title}
            </button>
          ))}
        </div>
        <div aria-live="polite" aria-atomic="true">
          <div className="grid gap-2.5 sm:grid-cols-3">
            {[
              { label: "Chữ đã đối chiếu", text: "nghỉ", icon: BookOpen },
              { label: "Chữ máy quét", text: item.ocr, icon: ScanText },
              { label: "Lời máy nghe", text: item.heard, icon: Ear },
            ].map(({ label, text, icon: Icon }) => (
              <div
                key={label}
                className="flex items-center justify-between gap-3 rounded-2xl bg-[#f5f6f0] px-4 py-3 sm:block sm:py-5"
              >
                <p className="flex items-center gap-2 text-sm font-bold text-muted">
                  <Icon aria-hidden="true" className="size-4" />
                  {label}
                </p>
                <p
                  className={cn(
                    "text-3xl font-black sm:mt-2 sm:text-4xl",
                    text === "nghỉ" ? "text-primary-hover" : "text-[#97610f]",
                  )}
                >
                  {text}
                </p>
              </div>
            ))}
          </div>
          <div className="mt-4 grid gap-4 rounded-[20px] bg-[#e1f2e9] p-5 md:grid-cols-[1fr_1.2fr]">
            <div>
              <p className="text-sm font-extrabold text-primary">
                Cú nói với bé
              </p>
              <p className="mt-1 text-xl font-black text-primary-hover">
                {item.child}
              </p>
            </div>
            <div>
              <p className="font-extrabold">{item.outcome}</p>
              <p className="mt-1 leading-relaxed">{item.why}</p>
            </div>
          </div>
        </div>
        {index !== 3 ? (
          <button
            type="button"
            onClick={() => setIndex(3)}
            className="mt-4 inline-flex min-h-12 items-center gap-2 rounded-2xl bg-primary px-4 py-2 font-bold text-white hover:bg-primary-hover"
          >
            <RefreshCw aria-hidden="true" className="size-4" />
            Thử lại khi chữ và âm đã rõ
          </button>
        ) : null}
      </div>
      <ActivityPlayground />
    </section>
  );
}
