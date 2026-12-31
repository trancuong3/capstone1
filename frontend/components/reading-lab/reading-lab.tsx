"use client";

import dynamic from "next/dynamic";
import Image from "next/image";
import { useState } from "react";
import {
  AudioLines,
  BookOpen,
  ChartNoAxesColumn,
  ScanFace,
  ScanLine,
  ShieldCheck,
} from "lucide-react";
import { useHydrated } from "@/hooks/use-hydrated";
import { cn } from "@/lib/utils/cn";
import { ReadingStory } from "./reading-story";
import styles from "./reading-lab.module.css";

const ComfortLab = dynamic(
  () => import("./comfort-lab").then((m) => m.ComfortLab),
  {
    ssr: false,
    loading: () => (
      <p role="status" className="p-6">
        Đang mở mô phỏng. Camera vẫn tắt.
      </p>
    ),
  },
);
const ListeningLab = dynamic(
  () => import("./listening-lab").then((m) => m.ListeningLab),
  {
    loading: () => (
      <p role="status" className="p-6">
        Đang mở bài thử âm thanh…
      </p>
    ),
  },
);
const PaperLab = dynamic(() => import("./paper-lab").then((m) => m.PaperLab), {
  ssr: false,
  loading: () => (
    <p role="status" className="p-6">
      Đang mở thước đọc…
    </p>
  ),
});

const Results = dynamic(() =>
  import("./lab-results").then((m) => m.LabResults),
);

const panels = [
  { id: "story", name: "Cùng đọc", short: "Đọc", icon: BookOpen },
  { id: "sound", name: "Máy nghe gì?", short: "Nghe", icon: AudioLines },
  { id: "comfort", name: "Tư thế đọc", short: "Tư thế", icon: ScanFace },
  { id: "paper", name: "Sách giấy", short: "Sách", icon: ScanLine },
  {
    id: "results",
    name: "Kết quả thử",
    short: "Kết quả",
    icon: ChartNoAxesColumn,
  },
] as const;

export function ReadingLab() {
  const ready = useHydrated();
  const [panel, setPanel] = useState<(typeof panels)[number]["id"]>("story");
  // Keep the place, but unmount the player when leaving the story. No storage
  // or audio may follow a reader into the camera or listening experiments.
  const [storyGroup, setStoryGroup] = useState(0);
  return (
    <main
      data-reading-lab=""
      lang="vi"
      dir="ltr"
      className="min-h-dvh bg-[#f6f6ec] text-[#193f3b]"
    >
      <header className="border-b border-[#d9e3d6] bg-[#fffef9]">
        <div className="mx-auto flex max-w-[1120px] items-center justify-between gap-2 px-3 py-2 sm:px-8 sm:py-4 [@media(max-height:720px)]:py-2">
          <div className="flex items-center gap-2.5">
            <span className="flex size-10 items-center justify-center rounded-[14px] bg-primary text-white">
              <BookOpen className="size-6" aria-hidden="true" />
            </span>
            <span className="text-[24px] font-black tracking-tight text-primary-hover">
              ViRead
            </span>
            <span className="hidden h-6 w-px bg-border sm:mx-2 sm:inline-block" />
            <h1 className="text-sm font-bold text-muted max-sm:sr-only">
              Góc thử nghiệm đọc
            </h1>
          </div>
          <span className="inline-flex items-center gap-1.5 rounded-full bg-[#e5f2df] px-3 py-1.5 text-xs font-extrabold text-[#315e41]">
            <ShieldCheck className="size-4" aria-hidden="true" /> Bản thử trên
            máy
          </span>
        </div>
      </header>
      <div className="mx-auto max-w-[1120px] px-2 pb-10 pt-2 min-[360px]:px-3 sm:px-8 sm:pt-7 [@media(max-height:720px)_and_(min-width:640px)]:pt-3">
        {/* A normal link still works if the initial scripts never arrive.
            With missing styles, the link remains visible even after hydration. */}
        <div className={ready ? "hidden" : styles.pending}>
          <p className="mb-3 rounded-2xl bg-white px-4 text-center font-semibold">
            Trang chưa tải xong.{" "}
            <a
              href="/reading-lab"
              className="inline-flex min-h-12 items-center font-extrabold text-primary-hover underline underline-offset-4"
            >
              Mở lại trang đọc
            </a>
          </p>
        </div>
        <nav
          aria-label="Các phần thử nghiệm"
          aria-busy={!ready}
          className="mb-2 grid grid-cols-5 gap-0.5 rounded-[20px] border border-[#d7e3d8] bg-[#fffef9] p-1 sm:mb-6 sm:gap-1 sm:p-1.5 [@media(max-height:720px)_and_(min-width:640px)]:mb-3"
        >
          {panels.map(({ id, name, short, icon: Icon }) => (
            <button
              type="button"
              key={id}
              disabled={!ready}
              aria-label={name}
              aria-pressed={panel === id}
              onClick={() => setPanel(id)}
              className={cn(
                "inline-flex min-h-12 min-w-0 flex-col items-center justify-center gap-1 rounded-[14px] px-0.5 py-1.5 text-xs font-extrabold focus-visible:outline-3 focus-visible:outline-offset-2 focus-visible:outline-primary disabled:cursor-wait disabled:opacity-60 min-[390px]:text-sm md:flex-row md:gap-2 md:px-1.5 md:py-2 md:text-base",
                panel === id
                  ? "bg-[#096e60] text-white shadow-sm"
                  : "text-[#44645f] hover:bg-sky",
              )}
            >
              <Icon aria-hidden="true" className="size-5 shrink-0" />
              <span className="sm:hidden">{short}</span>
              <span className="hidden sm:inline">{name}</span>
            </button>
          ))}
        </nav>
        {panel === "story" ? (
          <fieldset
            aria-label="Cùng đọc"
            disabled={!ready}
            aria-disabled={!ready}
            className="m-0 min-w-0 border-0 p-0 disabled:[&_button]:opacity-60 disabled:[&_[role=button]]:cursor-wait"
          >
            <ReadingStory group={storyGroup} onGroup={setStoryGroup} />
          </fieldset>
        ) : panel === "sound" ? (
          <ListeningLab />
        ) : panel === "comfort" ? (
          <ComfortLab />
        ) : panel === "paper" ? (
          <PaperLab />
        ) : (
          <Results />
        )}
        <footer className="mt-5 flex items-center justify-center gap-2 px-3 text-center text-sm font-semibold text-muted">
          <Image
            src="/images/reading-owl.webp"
            width={38}
            height={38}
            unoptimized
            alt=""
            className="shrink-0"
          />
          <span>Dữ liệu minh họa. Không lưu điểm hay tạo hồ sơ cho bé.</span>
        </footer>
      </div>
    </main>
  );
}
