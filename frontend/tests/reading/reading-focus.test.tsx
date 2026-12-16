import { fireEvent, render, screen, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { BookPageContent } from "@/components/reading/book-page-content";
import { BookPageViewer } from "@/components/reading/book-page-viewer";
import { ReadingControls } from "@/components/reading/reading-controls";
import { groupReadingFocus } from "@/lib/reading/reading-focus";
import { computeUniversalPageWordLayout } from "@/lib/reading/ocr-text-reflow";
import { RealtimeAlignmentEngine } from "@/lib/reading/realtime-alignment";
import type { ReadingPageDTO } from "@/types/reading";

function makePage(text = "Bé ngủ. Mẹ về. Bé mở mắt."): ReadingPageDTO {
  return {
    page_id: "test-page",
    page_revision_id: "test-revision",
    page_number: 1,
    confidence: 1,
    width: 800,
    height: 1000,
    text,
    words: text
      .split(/\s+/u)
      .filter(Boolean)
      .map((word, index) => ({
        word_id: `w-${index}`,
        word_index: index + 27,
        line_index: Math.floor(index / 9),
        text: word,
        bbox: [
          0.03 + (index % 9) * 0.1,
          0.1 + Math.floor(index / 9) * 0.05,
          0.08,
          0.04,
        ] as const,
      })),
  };
}

function entriesFor(text: string) {
  return computeUniversalPageWordLayout(makePage(text)).entries;
}

describe("groupReadingFocus", () => {
  it("keeps the source syllables, punctuation, marks, order and poem breaks", () => {
    const entries = entriesFor("“Ở đâu?” Đồi xanh biếc lúa vừa lên.");
    const startOfVerse = entries.map((entry, i) =>
      i === 5 ? { ...entry, breakCount: 1 } : entry,
    );
    const { groups } = groupReadingFocus(startOfVerse);
    expect(groups.map((g) => g.map((e) => e.word.text).join(" "))).toEqual([
      "“Ở đâu?”",
      "Đồi xanh biếc",
      "lúa vừa lên.",
    ]);
    expect(groupReadingFocus([]).groups).toHaveLength(0);
  });

  it("prefers nearby clause boundaries over splitting a clause", () => {
    const entries = entriesFor(
      "Ngày mai bé ra sân, cùng mẹ tưới luống rau xanh sau nhà.",
    );
    expect(groupReadingFocus(entries).groups.map((g) => g.length)).toEqual([
      5, 8,
    ]);
  });

  it("never drops, duplicates, renumbers or rewrites a word at any window edge", () => {
    const source = entriesFor(
      Array.from({ length: 137 }, (_, i) =>
        i % 14 === 0 ? "đồi," : "ma\u0301",
      ).join(" "),
    ).map((entry) => ({ ...entry, breakCount: 0 }));
    for (let length = 1; length <= source.length; length++) {
      const slice = source.slice(0, length);
      const { groups, groupByWord } = groupReadingFocus(slice);
      expect(groups.every((g) => g.length > 0 && g.length <= 12)).toBe(true);
      const flat = groups.flat();
      expect(flat).toHaveLength(slice.length);
      expect(
        flat.every(
          (entry, i) =>
            entry === slice[i] &&
            groups[groupByWord.get(entry.word.word_id)!].includes(entry),
        ),
      ).toBe(true);
    }
  });
});

describe("Đọc từng cụm", () => {
  it("renders only the active phrase with original word identities and committed evidence", () => {
    const page = makePage();
    const onRender = vi.fn();
    const onWord = vi.fn();
    const { container } = render(
      <BookPageContent
        page={page}
        currentWordId="w-3"
        correctWordIds={new Set(["w-2"])}
        focusMode
        onWordClick={onWord}
        onWordTokenRender={onRender}
      />,
    );
    expect(onRender).toHaveBeenCalledTimes(2);
    const word = screen.getByRole("button", { name: "Mẹ" });
    expect(word).toHaveAttribute("data-reading-state", "correct");
    expect(word).toHaveAttribute("data-bbox", page.words[2].bbox.join(","));
    expect(container.querySelector('[aria-current="true"]')).toHaveAttribute(
      "data-word-id",
      "w-3",
    );
    fireEvent.keyDown(word, { key: "Enter" });
    expect(onWord).toHaveBeenCalledWith(page.words[2]);
    expect(container.querySelectorAll("[data-word-id]")).toHaveLength(2);
  });

  it("allows looking ahead and returning without firing a word or marking progress", () => {
    const page = makePage();
    const onWord = vi.fn();
    const changed = vi.fn();
    const { container, rerender } = render(
      <BookPageContent
        page={page}
        currentWordId="w-0"
        focusMode
        onWordClick={onWord}
        onFocusGroupChange={changed}
      />,
    );
    const next = () => screen.getByRole("button", { name: "Cụm tiếp theo" });
    fireEvent.click(next());
    expect(screen.getByText("Cụm 2/3")).toBeVisible();
    expect(changed).toHaveBeenLastCalledWith(1);
    expect(container.querySelector('[aria-current="true"]')).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Về từ đang đọc" }));
    expect(screen.getByText("Cụm 1/3")).toBeVisible();
    fireEvent.click(next());
    rerender(
      <BookPageContent
        page={page}
        currentWordId="w-0"
        focusMode
        focusFollowing
        onWordClick={onWord}
      />,
    );
    expect(screen.getByText("Cụm 1/3")).toHaveAttribute("aria-live", "off");
    expect(screen.queryByRole("button", { name: "Cụm tiếp theo" })).toBeNull();
    expect(onWord).not.toHaveBeenCalled();
  });

  it("pins the visual and accessible target through speculative same-phrase and cross-phrase matches", () => {
    const page = makePage();
    const engine = new RealtimeAlignmentEngine(page.words);
    const snapshot = engine.previewAlignment("Bé ngủ");
    const renderPage = (word: string, preview: string) => (
      <BookPageViewer
        page={page}
        currentWordId={word}
        readingMode="FOCUS"
        previewSnapshot={{
          ...snapshot,
          currentWordId: preview,
          previewMatchedWordIds: new Set(["w-0"]),
        }}
      />
    );
    const { container, rerender } = render(renderPage("w-1", "w-2"));
    expect(screen.getByText("Cụm 1/3")).toBeVisible();
    expect(container.querySelectorAll('[aria-current="true"]')).toHaveLength(1);
    expect(container.querySelector('[aria-current="true"]')).toHaveAttribute(
      "data-word-id",
      "w-1",
    );
    expect(container.querySelector('[data-word-id="w-0"]')).toHaveAttribute(
      "data-reading-state",
      "preview-correct",
    );
    rerender(renderPage("w-1", "w-0"));
    expect(
      container.querySelector('[data-reading-state="current"]'),
    ).toHaveAttribute("data-word-id", "w-1");
    rerender(renderPage("w-2", "w-4"));
    expect(screen.getByText("Cụm 2/3")).toBeVisible();
    expect(container.querySelector('[aria-current="true"]')).toHaveAttribute(
      "data-word-id",
      "w-2",
    );
  });

  it("uses a quiet unscored preview when there is no reading target and resets browsing on revision change", () => {
    const page = makePage();
    const content = (p: ReadingPageDTO) => (
      <BookPageContent
        page={p}
        focusMode
        wordActionLabel={(text) => `Tách âm ${text}`}
      />
    );
    const { rerender } = render(content(page));
    fireEvent.click(screen.getByRole("button", { name: "Cụm tiếp theo" }));
    expect(screen.queryByText("Về từ đang đọc")).toBeNull();
    expect(screen.getByRole("button", { name: "Mẹ" })).toHaveAttribute(
      "title",
      "Tách âm Mẹ",
    );
    rerender(content({ ...page, page_revision_id: "new-revision" }));
    expect(screen.getByText("Cụm 1/3")).toBeVisible();
  });

  it("keeps the last group when the final word is committed, and preserves size between pages", () => {
    const page = makePage();
    const { container, rerender } = render(
      <BookPageViewer page={page} currentWordId="w-6" readingMode="FOCUS" />,
    );
    const increase = screen.getByRole("button", { name: /tăng cỡ chữ/i });
    fireEvent.click(increase);
    expect(increase).toBeDisabled();
    rerender(
      <BookPageViewer
        page={page}
        currentWordId={null}
        correctWordIds={new Set(page.words.map((w) => w.word_id))}
        readingMode="FOCUS"
      />,
    );
    expect(container.querySelector("[data-focus-group]")).toHaveAttribute(
      "data-focus-group",
      "2",
    );
    rerender(
      <BookPageViewer
        page={{ ...page, page_id: "new-page", page_revision_id: "rev-2" }}
        currentWordId="w-0"
        readingMode="FOCUS"
      />,
    );
    expect(screen.getByRole("button", { name: /tăng cỡ chữ/i })).toBeDisabled();
    expect(screen.getByText("Cụm 1/3")).toBeVisible();
  });

  it("retains the full read-only report and falls back to plain text without usable word data", () => {
    const page = makePage();
    const { container, rerender } = render(
      <BookPageViewer page={page} readingMode="FOCUS" readOnly />,
    );
    expect(container.querySelectorAll("[data-word-id]")).toHaveLength(
      page.words.length,
    );
    expect(screen.queryByRole("tab", { name: "Đọc từng cụm" })).toBeNull();
    rerender(
      <BookPageViewer page={{ ...page, words: [] }} readingMode="FOCUS" />,
    );
    expect(screen.getByText(page.text!)).toBeVisible();
    expect(container.querySelector("[data-focus-group]")).toBeNull();
  });

  it("keeps the four main buttons in place on recording and visibly identifies a whole-page sample", () => {
    const toggle = vi.fn();
    const controls = (listening: boolean) => (
      <ReadingControls
        focused
        isListening={listening}
        onToggleListening={toggle}
        onPause={vi.fn()}
        onHelp={vi.fn()}
        onFinish={vi.fn()}
        voiceSettings={<button>Chọn giọng</button>}
      />
    );
    const { rerender } = render(controls(false));
    const toolbar = within(screen.getByRole("navigation"));
    const buttons = toolbar.getAllByRole("button");
    expect(buttons).toHaveLength(4);
    expect(toolbar.getByText("Nghe cả trang")).toBeVisible();
    fireEvent.click(buttons[2]);
    expect(toggle).toHaveBeenCalledOnce();
    rerender(controls(true));
    expect(toolbar.getAllByRole("button")[2]).toBe(buttons[2]);
    fireEvent.click(buttons[2]);
    expect(toggle).toHaveBeenCalledTimes(2);
  });
});
