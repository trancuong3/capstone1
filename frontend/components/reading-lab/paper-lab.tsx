"use client";

import { useEffect, useState } from "react";
import { PaperReaderTools } from "@/components/reading/paper-reader-tools";
import { BookOpen, NotebookPen, ArrowRight } from "lucide-react";

function makeSample(
  tilt: number,
  columns: boolean,
  finish: (file: File | null) => void,
) {
  const surface = document.createElement("canvas");
  surface.width = 1680;
  surface.height = 1520;
  const ctx = surface.getContext("2d");
  if (!ctx) return finish(null);
  ctx.scale(2, 2);
  const fill = ctx.createLinearGradient(0, 0, 840, 760);
  fill.addColorStop(0, "#dbcdb5");
  fill.addColorStop(0.75, "#fffcf0");
  fill.addColorStop(1, "#fffdfb");
  ctx.fillStyle = fill;
  ctx.fillRect(0, 0, 840, 760);
  ctx.translate(420, 380);
  ctx.rotate((tilt * Math.PI) / 180);
  ctx.translate(-420, -380);
  ctx.fillStyle = "#293b37";
  ctx.font = "38px Arial, sans-serif";
  const lines = [
    "Buổi sớm, bản nhỏ thức giấc.",
    "Mây mở cửa, hít một hơi thật sâu.",
    "Sương đọng trên từng chiếc lá.",
    "Bên suối, tiếng khèn ngân dài.",
    "Chú chim sẻ chuyền qua kẽ lá.",
    "Mây khẽ gọi em dậy cùng đi học.",
    "Hai chị em bước trên con dốc nhỏ.",
    "Nắng đã về tới sân trường.",
  ];
  lines.forEach((line, i) => {
    if (columns) {
      ctx.fillText(line.split(",")[0], 60, 100 + i * 80, 285);
      ctx.fillText(lines[(i + 4) % 8], 480, 100 + i * 80, 285);
    } else ctx.fillText(line, 62, 100 + i * 80, 710);
  });
  surface.toBlob(
    (blob) => {
      surface.width = surface.height = 0;
      finish(
        blob ? new File([blob], "trang-mau.jpg", { type: blob.type }) : null,
      );
    },
    "image/jpeg",
    0.82,
  );
}

export function PaperLab() {
  const [example, setExample] = useState<"tilt" | "columns">("tilt");
  const [sample, setSample] = useState<File | null>(null);
  useEffect(() => {
    let active = true;
    makeSample(example === "tilt" ? 3.4 : 0, example === "columns", (file) => {
      if (active) setSample(file);
    });
    return () => {
      active = false;
    };
  }, [example]);
  return (
    <section
      lang="vi"
      dir="ltr"
      className="rounded-card border border-border bg-white p-4 text-ink sm:p-6"
    >
      <h2 className="text-2xl font-extrabold">Đọc ngay trên trang giấy</h2>
      <p className="mt-2 max-w-2xl leading-relaxed text-muted">
        Thử thước đọc với hai trang mẫu dưới đây. Với trang mới, ViRead kiểm tra
        chính tả và xem nội dung có phù hợp với trẻ không.
      </p>
      <div className="my-4 grid gap-3 sm:grid-cols-2">
        {(["tilt", "columns"] as const).map((kind) => (
          <button
            key={kind}
            type="button"
            aria-pressed={example === kind}
            onClick={() => {
              if (kind !== example) {
                setExample(kind);
                setSample(null);
              }
            }}
            className={
              "flex min-h-16 items-start gap-3 rounded-2xl border p-3 text-left focus-visible:outline-3 focus-visible:outline-primary " +
              (example === kind
                ? "border-primary bg-sky text-primary-hover"
                : "border-border bg-white")
            }
          >
            {kind === "tilt" ? (
              <BookOpen className="mt-0.5 size-6 shrink-0" aria-hidden="true" />
            ) : (
              <NotebookPen
                className="mt-0.5 size-6 shrink-0"
                aria-hidden="true"
              />
            )}
            <span>
              <b className="block text-base">
                {kind === "tilt" ? "Trang chụp nghiêng" : "Trang hai cột"}
              </b>
              <span className="mt-1 block text-sm leading-5">
                {kind === "tilt"
                  ? "Thử bám từng dòng, phóng chữ và chạm sang dòng khác."
                  : "Thử trường hợp ViRead nên để người đọc chọn chỗ."}
              </span>
            </span>
          </button>
        ))}
      </div>
      {sample ? (
        <PaperReaderTools sample={{ file: sample, label: "Thử trang mẫu" }} />
      ) : (
        <p role="status">Đang dựng trang mẫu…</p>
      )}
      <p className="mt-4 flex items-start gap-2 text-sm leading-relaxed text-muted">
        <ArrowRight className="mt-0.5 size-5 shrink-0" aria-hidden="true" />
        Mẫu dựng bằng chữ tiếng Việt. Đây là kính phóng ảnh, không tự sửa chữ,
        phát âm hay chấm điểm.
      </p>
    </section>
  );
}
