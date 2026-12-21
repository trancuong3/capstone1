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
import {
  classifyRetryTranscript,
  needsSpokenContext,
  shortWordContext,
} from "@/lib/reading/retry-word-recognition";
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
    title: "Dấu hoặc âm gần nhau",
    icon: Ear,
    ocr: "nghỉ",
    heard: "nghĩ",
    outcome: "Cần nghe trong câu",
    child: "Con thử đọc cả cụm “Mây nghỉ chân” nhé.",
    why: "Máy có thể nhầm dấu hoặc âm đầu. Bé luyện một cụm ngắn rồi đi tiếp. ViRead không tính lượt có gợi ý này là tự sửa đúng hay thêm một lỗi.",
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

const excerpts = [
  ["Mây nghỉ chân.", "nghỉ", "nghĩ"],
  ["Làn sương mỏng.", "sương", "xương"],
  ["Chú trâu nhỏ.", "trâu", "châu"],
  ["Trời nắng đẹp.", "nắng", "lắng"],
] as const;

function CompareTakes({
  story,
  onStory,
}: {
  story: number;
  onStory: (index: number) => void;
}) {
  const [choice, setChoice] = useState<number | null>(null);
  const [context, word, heard] = excerpts[story];
  const phrase = shortWordContext(word, context);
  if (!phrase || !needsSpokenContext(word, heard, context)) return null;
  const takes = [
    context,
    context.replace(word, "…"),
    context.replace(word, heard),
  ];
  const result =
    choice === null
      ? null
      : classifyRetryTranscript(word, takes[choice], {
          contextPhrase: context,
          promptedPhrase: phrase,
        });

  return (
    <div className="mt-4 border-t border-border pt-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-lg font-black text-primary-hover">
          Thử một lượt đọc lại
        </h3>
        <select
          className="min-h-11 max-w-full rounded-xl border border-border bg-white px-3 font-bold"
          aria-label="Câu thử đọc lại"
          value={story}
          onChange={(event) => {
            onStory(Number(event.target.value));
            setChoice(null);
          }}
        >
          {excerpts.map(([line], i) => (
            <option key={line} value={i}>
              {line}
            </option>
          ))}
        </select>
      </div>
      <p className="mt-2 leading-relaxed">
        Sách in <b>“{word}”</b>. Lần đầu máy nghe <b>“{heard}”</b>. ViRead chưa
        tính lỗi.
      </p>
      <fieldset className="mt-3 min-w-0">
        <legend className="text-sm font-bold text-muted">
          Khi đọc cả cụm, máy nghe được gì?
        </legend>
        <div className="mt-2 grid gap-2 sm:grid-cols-3">
          {takes.map((take, i) => (
            <button
              type="button"
              key={take}
              aria-pressed={choice === i}
              className={cn(
                "min-h-12 rounded-2xl border px-3 py-2 font-extrabold",
                choice === i
                  ? "border-primary bg-primary text-white"
                  : "border-border bg-white text-primary-hover hover:bg-sky",
              )}
              onClick={() => setChoice(i)}
            >
              {take}
            </button>
          ))}
        </div>
      </fieldset>
      <p
        role="status"
        className="mt-3 rounded-2xl bg-[#f5f6f0] p-3 font-semibold leading-relaxed"
      >
        {result === null
          ? "Chọn một bản chép để thử quy tắc đang dùng trong buổi đọc."
          : result === "CORRECT"
            ? "Bản chép trùng với sách. Bé đã luyện theo cụm và có thể đi tiếp. Máy chưa biết bé có tự sửa được khi đọc riêng hay không."
            : result === "INCORRECT"
              ? "Máy vẫn nghe khác dấu hoặc âm. Bé đi tiếp, không bị tính thêm lỗi."
              : "Thiếu tiếng cần đọc. Chưa chấm và không tự điền theo sách. Bé vẫn được đi tiếp."}
      </p>
      <p className="mt-2 text-sm leading-relaxed text-muted">
        Bản chép giả lập, giả sử âm thanh đủ rõ. Thí nghiệm chỉ kiểm tra cách xử
        lý chữ, chưa đo độ chính xác với giọng trẻ.
      </p>
    </div>
  );
}

export function ListeningLab() {
  const [index, setIndex] = useState(0);
  const [story, setStory] = useState(0);
  const [line, word, heard] = excerpts[index === 2 ? story : 0];
  const item =
    index === 2
      ? {
          ...examples[2],
          ocr: word,
          heard,
          child: `Con thử đọc cả cụm “${line.slice(0, -1)}” nhé.`,
        }
      : examples[index];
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
          Thay đổi một điều kiện trong câu “{line}” để xem ViRead nên phản hồi
          thế nào. Các kết quả dưới đây được soạn sẵn để thử cách hướng dẫn.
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
              { label: "Chữ đã đối chiếu", text: word, icon: BookOpen },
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
                    text === word ? "text-primary-hover" : "text-[#97610f]",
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
        {index === 2 ? <CompareTakes story={story} onStory={setStory} /> : null}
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
