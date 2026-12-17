"use client";

import { useEffect, useRef, useState } from "react";
import {
  Camera,
  CameraOff,
  ChevronDown,
  Eye,
  EyeClosed,
  RotateCw,
  ScanFace,
  ShieldCheck,
  SunDim,
  UsersRound,
} from "lucide-react";

import { cn } from "@/lib/utils/cn";
import {
  startComfortCamera,
  type CameraFailure,
  type CameraStep,
} from "@/lib/reading-lab/comfort-camera";
import {
  simulateComfort,
  compareComfortEpisodes,
  type ComfortStatus,
  type SimMoment,
  type Simulation,
} from "@/lib/reading-lab/comfort-monitor";

const examples = [
  { id: "near", label: "Lại gần", icon: ScanFace },
  { id: "tilted", label: "Nghiêng đầu", icon: RotateCw },
  { id: "narrow", label: "Nheo mắt", icon: Eye },
  { id: "blink", label: "Chớp mắt", icon: EyeClosed },
  { id: "multiple", label: "Hai người", icon: UsersRound },
  { id: "lighting", label: "Thiếu sáng", icon: SunDim },
] as const;
const moments = [
  { id: "start", label: "Lúc đầu" },
  { id: "held", label: "Sau 4 giây" },
  { id: "repeat", label: "Lặp lại sớm" },
  { id: "later", label: "Sau khi nghỉ" },
] as const;
const messages: Record<CameraStep, string> = {
  loading: "Đang chuẩn bị bộ phân tích trên máy. Camera vẫn tắt.",
  permission: "Hãy chọn cho phép hoặc từ chối camera trong trình duyệt.",
  starting: "Đang mở hình xem trước tại chỗ.",
  calibrating:
    "Con ngồi thoải mái, nhìn vào giữa màn hình và giữ yên vài giây nhé.",
  ready: "Chưa cần nhắc. Con cứ đọc tiếp nhé.",
  near: "Con muốn lùi ra một chút hoặc phóng to chữ không?",
  tilted: "Con thử chỉnh lại màn hình cho dễ nhìn nhé.",
  narrow: "Con muốn nghỉ mắt một chút hoặc đổi chỗ sáng hơn không?",
  rest: "Đang nghỉ giữa hai lần nhắc. Con cứ đọc theo nhịp của mình.",
  multiple: "Có nhiều người trong hình. Tạm ngừng nhận xét.",
  lighting: "Ánh sáng chưa phù hợp. Tạm ngừng nhận xét.",
  missing: "Chưa thấy rõ một khuôn mặt. Tạm ngừng nhận xét.",
};
const failures: Record<CameraFailure, string> = {
  slow: "Máy có thể xử lý chậm. Camera đã tắt, mình dùng mô phỏng nhé.",
  unsupported:
    "Trình duyệt chưa hỗ trợ. Camera vẫn tắt, mình dùng mô phỏng nhé.",
  denied: "Bạn đã từ chối quyền camera. Mô phỏng vẫn dùng được.",
  unavailable:
    "Không mở được bản thử trên thiết bị này. Camera đã tắt, bạn vẫn có thể mô phỏng.",
  hidden: "Đã tắt camera khi bạn rời trang. Bản thử sẽ không tự bật lại.",
};
const focus =
  "focus-visible:outline-3 focus-visible:outline-offset-2 focus-visible:outline-primary";
const isHint = (status: CameraStep) =>
  ["near", "narrow", "tilted"].includes(status);

function Illustration({ mode }: { mode: Simulation }) {
  const two = mode === "multiple";
  const face = (
    <g>
      <path d="M-33 52 Q-31 25 0 25 Q31 25 33 52" fill="#087467" />
      <ellipse
        cy="-2"
        rx="26"
        ry="29"
        fill="#f9c898"
        stroke="#233e40"
        strokeWidth="2"
      />
      <path
        d="M-26 -3 Q-36 -35 -3 -35 Q28 -39 27 -5 Q10 -9 4 -21 Q-7 -6 -26 -3"
        fill="#233e40"
      />
      {mode === "narrow" || mode === "blink" ? (
        <path
          d="M-15 1 Q-11 3 -7 1 M7 1 Q11 3 15 1"
          stroke="#233e40"
          strokeWidth="2.8"
          fill="none"
          strokeLinecap="round"
        />
      ) : (
        <g fill="#233e40">
          <circle cx="-10" r="2.8" />
          <circle cx="10" r="2.8" />
        </g>
      )}
      <path
        d="M-5 12 Q0 16 5 12"
        fill="none"
        stroke="#78472f"
        strokeWidth="1.8"
        strokeLinecap="round"
      />
    </g>
  );
  return (
    <svg
      viewBox="0 0 160 126"
      className="mx-auto w-32 max-w-full sm:w-36"
      aria-hidden="true"
    >
      <rect
        x="2"
        y="2"
        width="156"
        height="122"
        rx="22"
        fill={mode === "lighting" ? "#233e40" : "#d9f4eb"}
      />
      <g
        transform={
          two
            ? "translate(49 56) scale(.85)"
            : mode === "near"
              ? "translate(80 55) scale(1.34)"
              : mode === "tilted"
                ? "translate(80 55) rotate(19)"
                : "translate(80 55)"
        }
        opacity={mode === "lighting" ? 0.27 : 1}
      >
        {face}
      </g>
      {two ? <g transform="translate(111 56) scale(.85)">{face}</g> : null}
      <path
        d="M28 78 Q51 72 80 86 Q109 72 132 78 L128 112 Q105 107 80 117 Q55 107 32 112 Z"
        fill="#fffdf5"
        stroke="#07584f"
        strokeWidth="2.5"
        strokeLinejoin="round"
      />
      <path
        d="M80 86 V116 M42 88 L67 93 M42 97 L67 102 M93 93 L118 88 M93 102 L118 97"
        fill="none"
        stroke="#087467"
        strokeWidth="2"
        strokeLinecap="round"
      />
    </svg>
  );
}

function description(
  mode: Simulation,
  moment: SimMoment,
  status: ComfortStatus,
) {
  if (status === "multiple" || status === "lighting")
    return "Bỏ mốc cũ và chờ hình rõ của một người để lấy mốc mới.";
  if (mode === "blink") return "Chớp mắt thoáng qua không tạo lời nhắc.";
  if (moment === "start") return "Một thay đổi thoáng qua chưa đủ để nhắc.";
  if (moment === "repeat")
    return "Tình huống lặp lại sau 12 giây. Không nhắc dồn.";
  if (moment === "later")
    return "Đã về tư thế ban đầu, nghỉ hơn 90 giây rồi lặp lại đủ lâu.";
  return "Thay đổi kéo dài 4 giây so với mốc ban đầu. Đây là thời gian giả lập.";
}

function ParentNoteDemo({ mode }: { mode: Simulation }) {
  const [continuous, setContinuous] = useState(false);
  const name = examples.find((item) => item.id === mode)!.label;
  const { checkpoints, note } = compareComfortEpisodes(mode, continuous);
  const count = checkpoints.filter(({ prompted }) => prompted).length;
  return (
    <details className="mt-4 rounded-2xl border border-border bg-white px-3 sm:px-4">
      <summary
        className={cn(
          focus,
          "cursor-pointer py-3 font-bold text-primary-hover",
        )}
      >
        Khi nào ba mẹ thấy lời nhắn?
      </summary>
      <p className="text-sm leading-relaxed text-muted">
        Thử tình huống “{name}” trong 3 phút 16 giây giả lập. Chọn một tình
        huống khác ở trên để so sánh. Không gửi lời nhắn thật.
      </p>
      <div className="mt-3 grid grid-cols-2 gap-2">
        {[false, true].map((one) => (
          <button
            type="button"
            key={String(one)}
            aria-pressed={one === continuous}
            onClick={() => setContinuous(one)}
            className={cn(
              focus,
              "min-h-11 rounded-control border px-2 py-2 text-sm font-bold",
              continuous === one
                ? "bg-primary text-white border-primary"
                : "border-border bg-white text-primary-hover hover:bg-sky",
            )}
          >
            {one ? "Một lần duy nhất" : "Ba lần riêng biệt"}
          </button>
        ))}
      </div>
      <div className="pb-4" role="status" aria-atomic="true">
        <ol className="my-3 grid grid-cols-3 gap-2 text-center text-sm">
          {checkpoints.map(({ seconds, prompted }) => (
            <li
              key={seconds}
              className={cn(
                "rounded-xl px-1 py-2",
                prompted
                  ? "bg-amber-50 text-amber-950"
                  : "bg-surface-subtle text-ink",
              )}
            >
              <span className="block text-xs">Giây {seconds}</span>
              <strong>{prompted ? "Nhắc bé" : "Để bé đọc"}</strong>
            </li>
          ))}
        </ol>
        <p className="font-bold">
          {count} lần nhắc bé ·{" "}
          {note ? "Có lời nhắn cho ba mẹ" : "Không nhắn ba mẹ"}
        </p>
        <p className="mt-1 text-sm leading-relaxed text-muted">
          {note
            ? "Cùng một thay đổi lặp lại ba lần, có lúc trở về mốc ban đầu. ViRead gợi ý ba mẹ hỏi xem con có nhìn rõ không."
            : mode === "near" || mode === "narrow"
              ? "Một thay đổi kéo dài chỉ được tính một lần. ViRead chờ bé trở lại tư thế ban đầu trước khi tính lần mới."
              : mode === "tilted"
                ? "Nghiêng máy hoặc nghiêng đầu chỉ gợi ý chỉnh góc đọc. ViRead không nhắn ba mẹ vì điều này."
                : "Chớp mắt thoáng qua, thiếu sáng hoặc có nhiều người đều không đủ căn cứ để nhắc."}
        </p>
      </div>
    </details>
  );
}

function SimulationPanel() {
  const [mode, setMode] = useState<Simulation>("near");
  const [moment, setMoment] = useState<SimMoment>("held");
  const status = simulateComfort(mode, moment);
  return (
    <div className="mt-5">
      <fieldset className="min-w-0">
        <legend className="mb-2 font-bold">Thử tình huống mô phỏng</legend>
        <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
          {examples.map(({ id, label, icon: Icon }) => (
            <button
              key={id}
              type="button"
              aria-pressed={mode === id}
              className={cn(
                focus,
                "inline-flex min-h-12 items-center justify-center gap-1.5 rounded-control border px-2 py-2 text-sm font-bold",
                mode === id
                  ? "border-primary bg-primary text-white"
                  : "border-border bg-white text-primary-hover hover:bg-sky",
              )}
              onClick={() => {
                setMode(id);
                setMoment("held");
              }}
            >
              <Icon
                className={cn(
                  "size-4 shrink-0",
                  id === "tilted" && "rotate-12",
                )}
                aria-hidden="true"
              />
              {label}
            </button>
          ))}
        </div>
      </fieldset>
      <div
        className="mt-3 grid grid-cols-[5rem_minmax(0,1fr)] items-center gap-x-3 gap-y-2 rounded-card bg-cream p-3 sm:grid-cols-[9rem_minmax(0,1fr)] sm:gap-x-5 sm:p-4"
        role="status"
        aria-atomic="true"
      >
        <div className="sm:row-span-2">
          <Illustration mode={mode} />
        </div>
        <div className="min-w-0 sm:self-end">
          <div className="text-sm font-bold text-primary-hover">
            {isHint(status) ? "Lời nhắc cho bé" : "Không nhắc"}
          </div>
          <p className="mt-1 text-lg font-extrabold leading-snug text-ink">
            {messages[status]}
          </p>
        </div>
        <p className="col-span-2 text-sm leading-relaxed text-muted sm:col-auto sm:self-start">
          {description(mode, moment, status)}
        </p>
      </div>
      <fieldset className="mt-3 min-w-0">
        <legend className="mb-2 text-sm font-bold text-muted">
          Chọn mốc thời gian để xem ngay
        </legend>
        <div className="grid grid-cols-2 gap-1.5 sm:grid-cols-4">
          {moments.map(({ id, label }) => (
            <button
              key={id}
              type="button"
              aria-pressed={moment === id}
              onClick={() => setMoment(id)}
              className={cn(
                focus,
                "min-h-11 rounded-control border px-2 text-sm font-bold",
                moment === id
                  ? "border-primary bg-sky text-primary-hover"
                  : "border-border bg-white text-ink hover:bg-sky",
              )}
            >
              {label}
            </button>
          ))}
        </div>
      </fieldset>
      <ParentNoteDemo mode={mode} />
    </div>
  );
}

function LiveCamera() {
  const [adult, setAdult] = useState(false);
  const [child, setChild] = useState(false);
  const [step, setStep] = useState<CameraStep | null>(null);
  const [notice, setNotice] = useState("");
  const video = useRef<HTMLVideoElement>(null);
  const dispose = useRef<(() => void) | null>(null);

  function clear(message: string) {
    dispose.current?.();
    dispose.current = null;
    setStep(null);
    setChild(false);
    setAdult(false);
    setNotice(message);
  }
  useEffect(
    () => () => {
      dispose.current?.();
      dispose.current = null;
    },
    [],
  );
  function begin() {
    if (!adult || !child || dispose.current || !video.current) return;
    setNotice("");
    setStep("loading");
    dispose.current = startComfortCamera(video.current, {
      update: setStep,
      ended: (reason) => clear(failures[reason]),
    });
  }
  const active = step !== null;
  const live = active && step !== "loading" && step !== "permission";
  return (
    <div className="mt-3 rounded-card border border-border p-4">
      <div className="flex items-start gap-2 text-sm leading-relaxed text-muted">
        <ShieldCheck
          aria-hidden="true"
          className="mt-0.5 size-5 shrink-0 text-primary"
        />
        <p>
          Chỉ dùng camera trước của máy. Không thu âm, nhận diện danh tính, lưu
          hay gửi hình. Bản thử so sánh với mốc ban đầu và tự tắt khi rời trang.
          Chỉ bật ở nơi riêng tư, khi có một người trong khung hình.
        </p>
      </div>
      {!active ? (
        <div className="mt-2">
          <label className="flex min-h-11 cursor-pointer items-center gap-3 font-semibold">
            <input
              type="checkbox"
              className="size-5 shrink-0 accent-primary"
              checked={adult}
              onChange={(e) => setAdult(e.target.checked)}
            />
            Ba mẹ đồng ý thử camera trong lần này.
          </label>
          <label className="flex min-h-11 cursor-pointer items-center gap-3 font-semibold">
            <input
              type="checkbox"
              className="size-5 shrink-0 accent-primary"
              checked={child}
              onChange={(e) => setChild(e.target.checked)}
            />
            Con muốn thử và có thể dừng bất cứ lúc nào.
          </label>
        </div>
      ) : null}
      <video
        ref={video}
        muted
        playsInline
        aria-label="Hình xem trước trên thiết bị"
        className={cn(
          "mx-auto mt-3 max-h-48 w-full max-w-xs -scale-x-100 rounded-card bg-ink object-contain",
          !live && "hidden",
        )}
      />
      <p
        className="mt-2 font-bold leading-snug text-primary-hover"
        role="status"
        aria-atomic="true"
      >
        {step ? messages[step] : notice}
      </p>
      {active ? (
        <button
          type="button"
          className={cn(
            focus,
            "mt-3 inline-flex min-h-12 w-full items-center justify-center gap-2 rounded-control bg-ink px-4 font-bold text-white",
          )}
          onClick={() =>
            clear("Đã dừng bản thử. Muốn bật lại cần cả hai cùng đồng ý.")
          }
        >
          <CameraOff aria-hidden="true" className="size-5" />
          {live ? "Tắt camera" : "Hủy bật camera"}
        </button>
      ) : (
        <button
          type="button"
          disabled={!adult || !child}
          onClick={begin}
          className={cn(
            focus,
            "mt-3 inline-flex min-h-12 w-full items-center justify-center gap-2 rounded-control bg-primary px-4 font-bold text-white enabled:hover:bg-primary-hover disabled:cursor-not-allowed disabled:bg-surface-subtle disabled:text-muted",
          )}
        >
          <Camera aria-hidden="true" className="size-5" /> Bật camera trước
        </button>
      )}
    </div>
  );
}

export function ComfortLab() {
  const [open, setOpen] = useState(false);
  if (process.env.NODE_ENV === "production") return null;
  return (
    <section
      aria-labelledby="comfort-lab-heading"
      lang="vi"
      dir="ltr"
      className="w-full min-w-0 rounded-card border border-border bg-white p-4 text-ink sm:p-6"
    >
      <h2
        id="comfort-lab-heading"
        className="text-2xl font-extrabold leading-tight"
      >
        Nhắc bé đọc thoải mái
      </h2>
      <p className="mt-2 leading-relaxed text-muted">
        Mô phỏng không cần camera. ViRead không đo thị lực và không chẩn đoán
        cận thị hay loạn thị.
      </p>
      <SimulationPanel />
      <div className="mt-5 border-t border-border pt-3">
        <button
          type="button"
          aria-expanded={open}
          aria-controls="comfort-camera-panel"
          onClick={() => setOpen((value) => !value)}
          className={cn(
            focus,
            "flex min-h-12 w-full items-center gap-2 rounded-control text-start font-bold text-primary-hover",
          )}
        >
          <Camera className="size-5 shrink-0" aria-hidden="true" />
          Thử với camera trước (tùy chọn)
          <ChevronDown
            aria-hidden="true"
            className={cn("ms-auto size-5 shrink-0", open && "rotate-180")}
          />
        </button>
        <div id="comfort-camera-panel" hidden={!open}>
          {open ? <LiveCamera /> : null}
        </div>
      </div>
    </section>
  );
}
