"use client";

import { useState } from "react";
import { BookOpen, Camera, Ear, ScanText } from "lucide-react";
import {
  BOOK_PHOTOS,
  CAMERA_FRAMING as camera,
  CAMERA_VIDEO,
  PHOTO_WAIT,
  PAGE_REPAIR,
  PROMPT_READS,
} from "@/lib/reading-lab/noise-results";
import { cn } from "@/lib/utils/cn";

const format = (n: number) => n.toLocaleString("vi-VN");
const input =
  "min-h-11 min-w-0 max-w-full rounded-xl border border-border bg-white px-3 font-bold text-ink";
const photoNames = {
  all: "Tất cả điều kiện",
  faint: "Chữ nhạt",
  fold: "Bóng nếp gấp",
  oblique: "Chụp xiên",
};
const noiseNames = {
  all: "Tất cả môi trường",
  clean: "Không thêm ồn",
  cafeteria10: "Căng tin · 10 dB",
  cafeteria0: "Căng tin · 0 dB",
  hum0: "Tiếng ù · 0 dB",
};

function Pair({
  title,
  values,
  denominator,
  labels = ["Trước", "Sau"],
}: {
  title: string;
  values: readonly [number, number];
  denominator: number;
  labels?: readonly [string, string];
}) {
  return (
    <div className="min-w-0 rounded-2xl border border-[#d4e2d6] bg-white p-4">
      <p className="font-bold text-ink">{title}</p>
      <dl className="mt-3 grid gap-2">
        {values.map((value, i) => (
          <div
            key={labels[i]}
            className="flex flex-wrap items-baseline justify-between gap-x-2"
          >
            <dt className="text-sm font-semibold text-muted">{labels[i]}</dt>
            <dd className="text-xl font-black tabular-nums text-ink">
              {format(value)}
              <span className="text-sm font-semibold text-muted">
                {" "}
                / {format(denominator)}
              </span>
            </dd>
          </div>
        ))}
      </dl>
    </div>
  );
}

function PageStudy() {
  const [mode, setMode] = useState("hybrid");
  const [kind, setKind] = useState("all");
  const row = PAGE_REPAIR.find((r) => r.mode === mode && r.id === kind)!;
  return (
    <>
      <div className="flex flex-wrap gap-2">
        <select
          aria-label="Bộ đọc ảnh"
          className={input}
          value={mode}
          onChange={(e) => setMode(e.target.value)}
        >
          <option value="hybrid">Bộ chính</option>
          <option value="fallback">Bộ dự phòng</option>
        </select>
        <select
          aria-label="Điều kiện chụp"
          className={input}
          value={kind}
          onChange={(e) => setKind(e.target.value)}
        >
          {Object.entries(photoNames).map(([key, label]) => (
            <option key={key} value={key}>
              {label}
            </option>
          ))}
        </select>
      </div>
      <div aria-live="polite" aria-atomic="true">
        <h4 className="my-3 text-xl font-black">
          {row.pages} ảnh trang sách có nhiễu đốm
        </h4>
        <div className="grid gap-3 sm:grid-cols-2">
          <Pair
            title="Lỗi ký tự trên tổng ký tự"
            values={row.errors}
            denominator={row.chars}
          />
          <Pair
            title="Đúng cả tiếng và vị trí tô"
            values={row.placed}
            denominator={row.boxes}
          />
        </div>
        <p className="mt-3 leading-relaxed">
          Sau lọc, <b>{row.better} ảnh ít lỗi chữ hơn</b>, {row.same} ảnh giữ
          nguyên số lỗi và <b>{row.worse} ảnh nhiều lỗi hơn</b>.
        </p>
      </div>
      <p className="mt-2 text-sm leading-relaxed text-muted">
        16 đoạn mới, mỗi đoạn dùng hai phông chữ. Tất cả ảnh đều được tạo bằng
        chương trình. Khung tô phải khớp chữ và có tỷ lệ diện tích giao trên hợp
        từ 50%. Với chữ chưa chắc, người lớn vẫn cần đối chiếu ảnh gốc.
      </p>
    </>
  );
}
function BookStudy() {
  const [set, change] = useState<keyof typeof BOOK_PHOTOS>("even");
  const row = BOOK_PHOTOS[set];
  const wait = PHOTO_WAIT;
  return (
    <>
      <select
        aria-label="Nhóm ảnh sách thật"
        value={set}
        className={input}
        onChange={(e) => change(e.target.value === "odd" ? "odd" : "even")}
      >
        <option value="even">Đối chiếu · 18 ảnh</option>
        <option value="odd">Chọn cách xử lý · 27 ảnh</option>
      </select>
      <div aria-live="polite" aria-atomic="true">
        <h4 className="my-3 text-xl font-black">
          Cân sáng giúp bộ dự phòng tìm lại bao nhiêu cụm?
        </h4>
        <p className="mb-3 leading-relaxed">
          {row.views} ảnh chụp từ {row.pages} trang sách tiếng Việt. ViRead chỉ
          cân sáng thêm cho {row.selected} ảnh có chữ trải rộng và nền sáng tối
          không đều.
        </p>
        <div className="grid gap-3 sm:grid-cols-2">
          <Pair
            title="Cụm ba tiếng liên tiếp"
            values={row.matched}
            denominator={row.total}
          />
          <Pair
            title="Trong đó, cụm có chữ như ơ, ế, đ"
            values={row.marked}
            denominator={row.markedTotal}
          />
        </div>
        <p className="mt-3 leading-relaxed">
          <b>{row.better} ảnh tìm được nhiều cụm hơn</b>, {row.same} ảnh không
          đổi và <b>{row.worse} ảnh tìm được ít hơn</b>. Trong nhóm không đổi có{" "}
          {row.unscored} ảnh thiếu cụm để so.
        </p>
        <p className="mt-2 text-sm leading-relaxed text-muted">
          Máy cũng trả nhiều tiếng hơn, từ {format(row.emitted[0])} lên{" "}
          {format(row.emitted[1])}. Phép đếm này không trừ chữ thừa hay kiểm tra
          vị trí tô. Cần đối chiếu ảnh gốc.
        </p>
      </div>
      <div className="mt-4 rounded-2xl bg-white p-4">
        <h5 className="font-black">Màn hình có bị khựng khi chuẩn bị ảnh?</h5>
        <p className="mt-1 leading-relaxed">
          Trên cả {wait.views} ảnh chụp, khoảng khựng dài nhất mỗi ảnh giảm từ{" "}
          <b>
            {format(wait.gap[0])} xuống {format(wait.gap[1])} ms
          </b>{" "}
          theo trung vị. Tổng thời gian chuẩn bị ảnh gần như giữ nguyên, từ{" "}
          {format(wait.preparation[0])} xuống {format(wait.preparation[1])} ms.
        </p>
        <p className="mt-2 text-sm leading-relaxed text-muted">
          Chromium trên máy tính. Đo nhịp vẽ màn hình khi xử lý ảnh, chưa đo
          thao tác của trẻ, tải ảnh lên hay nhận chữ trên máy chủ. Trong lúc
          kiểm tra trang mới, bé chỉ có thể mở bài đã duyệt.
        </p>
      </div>
    </>
  );
}

function SpeechStudy() {
  const [position, setPosition] = useState<keyof typeof PROMPT_READS>("middle");
  const [kind, setKind] = useState("all");
  const row = PROMPT_READS[position].find((r) => r.id === kind)!;
  const labels = ["Đọc riêng", "Trong cụm"] as const;
  return (
    <>
      <div className="flex flex-wrap gap-2">
        <select
          aria-label="Vị trí tiếng cần đọc"
          className={input}
          value={position}
          onChange={(e) =>
            setPosition(e.target.value === "middle" ? "middle" : "edges")
          }
        >
          <option value="middle">Giữa cụm</option>
          <option value="edges">Đầu hoặc cuối cụm</option>
        </select>
        <select
          aria-label="Nền khi đọc cụm"
          className={input}
          value={kind}
          onChange={(e) => setKind(e.target.value)}
        >
          {Object.entries(noiseNames).map(([key, label]) => (
            <option key={key} value={key}>
              {label}
            </option>
          ))}
        </select>
      </div>
      <div aria-live="polite" aria-atomic="true">
        <h4 className="my-3 text-xl font-black">
          Máy nghe ra tiếng trong sách bao nhiêu lần?
        </h4>
        <div className="grid gap-3 sm:grid-cols-2">
          <Pair
            title="Khi cho máy đọc đúng chữ"
            values={row.matched}
            labels={labels}
            denominator={row.n}
          />
          <Pair
            title="Khi cố ý đổi dấu hoặc âm đầu"
            values={row.variant}
            labels={labels}
            denominator={row.n}
          />
        </div>
        <p className="mt-3 leading-relaxed">
          Khi bỏ hẳn tiếng cần đọc, máy vẫn chép tiếng đó trong{" "}
          <b>
            {row.omitted}/{row.n}
          </b>{" "}
          lượt. Nếu lần đầu nghe hai âm gần nhau, Cú cho bé luyện cả cụm rồi đi
          tiếp, không tự kết luận đúng hay sai.
        </p>
      </div>
      <p className="mt-2 text-sm leading-relaxed text-muted">
        Mỗi bộ gồm 16 cụm khác nhau, hai giọng tổng hợp cùng cách phát âm miền
        Bắc. Một số chữ khác nhau có thể nghe giống nhau. Các lượt này không đo
        phát âm của trẻ hoặc độ chính xác với từng vùng.
      </p>
    </>
  );
}
function CameraStudy() {
  const [video, setVideo] = useState(false);
  const results = CAMERA_VIDEO;
  const labels = ["Bản trước", "Bản mới"] as const;
  return (
    <>
      <select
        aria-label="Nguồn thử camera"
        className={input}
        value={video ? "video" : "pictures"}
        onChange={(e) => setVideo(e.target.value === "video")}
      >
        <option value="pictures">Tư thế mô phỏng</option>
        <option value="video">Video có nhãn chớp mắt</option>
      </select>
      {video ? (
        <div aria-live="polite" aria-atomic="true">
          <h4 className="my-3 text-xl font-black">
            Có bao nhiêu khung so được với mốc?
          </h4>
          <div className="grid gap-3 sm:grid-cols-2">
            <Pair
              title="Bốn video đầu"
              labels={labels}
              values={results.first.usable}
              denominator={results.first.visible}
            />
            <Pair
              title="Bốn video đối chiếu"
              labels={labels}
              values={results.second.usable}
              denominator={results.second.visible}
            />
          </div>
          <p className="mt-3 leading-relaxed">
            Trong {results.blinkFrames} khung có nhãn chớp mắt, có{" "}
            {results.narrowDuringBlink} khung hiện lời nhắc về mí mắt.{" "}
            {results.prompts === 0 ? (
              <b>Không có lời nhắc về mí mắt trong cả tám video.</b>
            ) : (
              <b>Tổng số lần nhắc về mí mắt là {results.prompts}.</b>
            )}
          </p>
          <p className="mt-3 leading-relaxed">
            Khi mô phỏng khuôn mặt ở xa, ViRead nhắc đúng{" "}
            <b>
              {results.motion.prompted}/{results.motion.sustained} lần
            </b>{" "}
            ghé gần kéo dài. Có {results.motion.controlsWithPrompt}/
            {results.motion.controls} lần nhắc nhầm khi ngồi yên, ghé gần thoáng
            qua, che mắt hoặc có hai người.
          </p>
          <p className="mt-2 text-sm leading-relaxed text-muted">
            Thử trên tám video EyeBlink8 của bốn người lớn. Mỗi video có hai
            đoạn được thu nhỏ để mô phỏng ngồi xa. Không thể quy đổi kích thước
            khuôn mặt ra số đo khoảng cách. Hai bảng chỉ tính các khung có nhãn
            nhìn rõ cả hai mắt. Trong {results.hidden} khung còn lại, máy vẫn
            nhận được điểm trên mặt ở {results.hiddenAccepted} khung. Chưa thử
            nheo mắt kéo dài trên trẻ. Camera không chẩn đoán bệnh.
          </p>
        </div>
      ) : (
        <>
          <h4 className="my-3 text-xl font-black">Khi nào camera nên nhắc?</h4>
          <div className="grid gap-3 sm:grid-cols-2">
            <Pair
              title="Nhắc đúng khi tiến gần hoặc nghiêng"
              values={camera.prompted}
              denominator={camera.positive}
            />
            <Pair
              title="Nhắc nhầm trong nhóm đối chứng"
              values={camera.unexpected}
              denominator={camera.control}
            />
          </div>
          <p className="mt-3 leading-relaxed">
            Khi bé ghé gần, trán hoặc cằm có thể ra ngoài khung hình. Nếu đã có
            mốc ngồi ban đầu, Cú vẫn so được độ gần khi thấy rõ hai mắt và mũi.
            Cú tạm ngừng nhận xét khi phát hiện mắt bị che, ngược sáng hoặc có
            hai người.
          </p>
          <p className="mt-2 text-sm leading-relaxed text-muted">
            Thử nghiệm ban đầu so sánh trước và sau khi hỗ trợ khuôn mặt bị
            khuất trán hoặc cằm. Mỗi lượt dùng {format(camera.frames)} khung mô
            phỏng từ hai ảnh người lớn. Chưa thử trên trẻ hoặc đo nheo mắt thật.
            Camera không xác định cận thị hay loạn thị.
          </p>
        </>
      )}
    </>
  );
}

const studies = [
  ["Ảnh có nhiễu", ScanText, PageStudy],
  ["Ảnh sách thật", BookOpen, BookStudy],
  ["Đọc theo cụm", Ear, SpeechStudy],
  ["Khung camera", Camera, CameraStudy],
] as const;

export function EvidenceComparison() {
  const [index, setIndex] = useState(0);
  const Study = studies[index][2];
  return (
    <section
      aria-labelledby="limits-title"
      className="my-6 rounded-[20px] bg-[#edf5ef] p-3 sm:p-5"
    >
      <h3 id="limits-title" className="text-xl font-black text-primary-hover">
        ViRead còn nhầm ở đâu?
      </h3>
      <div
        className="my-4 flex flex-wrap gap-2"
        role="group"
        aria-label="Chọn phép thử"
      >
        {studies.map(([label, Icon], i) => (
          <button
            type="button"
            key={label}
            aria-pressed={index === i}
            className={cn(
              "inline-flex min-h-11 items-center gap-1.5 rounded-xl border px-3 text-sm font-bold",
              index === i
                ? "border-primary bg-primary text-white"
                : "border-border bg-white text-primary-hover hover:bg-sky",
            )}
            onClick={() => setIndex(i)}
          >
            <Icon aria-hidden="true" className="size-4" />
            {label}
          </button>
        ))}
      </div>
      <Study />
    </section>
  );
}
