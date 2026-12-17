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
  { id: "story", name: "Cùng đọc", icon: BookOpen },
  { id: "sound", name: "Máy nghe gì?", icon: AudioLines },
  { id: "comfort", name: "Tư thế đọc", icon: ScanFace },
  { id: "paper", name: "Sách giấy", icon: ScanLine },
  { id: "results", name: "Kết quả thử", icon: ChartNoAxesColumn },
] as const;

export function ReadingLab() {
  const ready = useHydrated();
  const [panel, setPanel] = useState<(typeof panels)[number]["id"]>("story");
  // Keep the place, but unmount the player when leaving the story. No storage
  // or audio may follow a reader into the camera or listening experiments.
  const [storyGroup, setStoryGroup] = useState(0);
  return (
    <main lang="vi" dir="ltr" className="min-h-dvh bg-[#f6f6ec] text-[#193f3b]">
      <header className="border-b border-[#d9e3d6] bg-[#fffef9]">
        <div className="mx-auto flex max-w-[1120px] items-center justify-between gap-2 px-4 py-3 sm:px-8 sm:py-4 [@media(max-height:720px)]:py-2">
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
      <div className="mx-auto max-w-[1120px] px-3 pb-14 pt-4 sm:px-8 sm:pt-7 [@media(max-height:720px)]:pt-3">
        <nav
          aria-label="Các phần thử nghiệm"
          aria-busy={!ready}
          className="mb-4 grid grid-cols-2 gap-1 rounded-[20px] border border-[#d7e3d8] bg-[#fffef9] p-1.5 sm:mb-6 sm:grid-cols-5 [@media(max-height:720px)]:mb-3"
        >
          {panels.map(({ id, name, icon: Icon }) => (
            <button
              type="button"
              key={id}
              disabled={!ready}
              aria-pressed={panel === id}
              onClick={() => setPanel(id)}
              className={cn(
                "inline-flex min-h-12 items-center justify-center gap-1.5 rounded-[14px] disabled:cursor-wait disabled:opacity-60 px-1.5 py-2 text-[14px] font-extrabold focus-visible:outline-3 focus-visible:outline-offset-2 focus-visible:outline-primary sm:gap-2 sm:text-base",
                id === "results" && "max-sm:col-span-2",
                panel === id
                  ? "bg-[#096e60] text-white shadow-sm"
                  : "text-[#44645f] hover:bg-sky",
              )}
            >
              <Icon aria-hidden="true" className="size-5 shrink-0" />
              {name}
            </button>
          ))}
        </nav>
        {panel === "story" ? (
          <ReadingStory group={storyGroup} onGroup={setStoryGroup} />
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
