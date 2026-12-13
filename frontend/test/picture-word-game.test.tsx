import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import {
  PictureWordGame,
  StoryStarters,
} from "@/components/entertainment/picture-word-game";
import {
  endsInStoryStarter,
  storyWordMatcher,
  uniqueStoryWords,
} from "@/lib/entertainment/story-words";

describe("Practice with picture words", () => {
  it("masks the answer in the visible and spoken clue, and preserves the choices through a retry and draft edits", () => {
    const onListen = vi.fn();
    const onInsert = vi.fn();
    const onMatch = vi.fn();
    const onStart = vi.fn();
    const cards = [
      {
        word: "mèo mướp",
        hint: "MÈO-mướp kêu meo meo, mèo mướp có vằn.".normalize("NFD"),
        priority: true,
      },
      { word: "Mèo Mướp!", hint: "Thẻ trùng tên" },
      { word: "cá", hint: "Bơi dưới nước" },
      { word: "vịt", hint: "Bơi dưới nước!" },
      { word: "sao", hint: "Sao" },
    ];
    const props = { cards, onStart, onMatch, onInsert, onListen };
    const { rerender } = render(<PictureWordGame {...props} />);
    fireEvent.click(screen.getByTestId("word-game-open"));
    expect(onStart).toHaveBeenCalledOnce();
    expect(screen.getByTestId("word-game-progress")).toHaveTextContent("0/2");
    const clue = "… kêu meo meo, … có vằn.";
    expect(screen.getByText(clue)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Nghe gợi ý" }));
    expect(onListen).toHaveBeenCalledWith(clue);
    const buttons = () =>
      screen
        .getAllByRole("button", { name: /^(mèo mướp|cá)$/ })
        .map((b) => b.textContent);
    const order = buttons();
    expect(order).toHaveLength(2);
    fireEvent.click(screen.getByText("cá"));
    expect(screen.getByRole("status")).toHaveTextContent(/thử lại/);
    expect(onMatch).not.toHaveBeenCalled();
    expect(screen.queryByTestId("word-game-insert")).not.toBeInTheDocument();
    rerender(<PictureWordGame {...props} cards={[...cards]} draft="Bé thấy" />);
    expect(buttons()).toEqual(order);
    fireEvent.click(screen.getByText("mèo mướp"));
    expect(onMatch).toHaveBeenCalledExactlyOnceWith("mèo mướp");
    expect(onInsert).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId("word-game-insert"));
    expect(onInsert).toHaveBeenCalledExactlyOnceWith("mèo mướp");
    rerender(
      <PictureWordGame
        {...props}
        draft={"Bé thấy mèo mướp.".normalize("NFD")}
      />,
    );
    expect(screen.queryByTestId("word-game-insert")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Nghe từ mèo mướp" }));
    expect(onListen).toHaveBeenLastCalledWith("mèo mướp");
    fireEvent.click(screen.getByTestId("word-game-next"));
    fireEvent.click(screen.getByText("cá"));
    expect(screen.getByTestId("word-game-progress")).toHaveTextContent("2/2");
    fireEvent.click(screen.getByTestId("word-game-replay"));
    expect(screen.getByTestId("word-game-progress")).toHaveTextContent("0/2");
    expect(onInsert).toHaveBeenCalledOnce();
  });

  it("does not offer a one-answer quiz, caps a deal at five and prioritizes a missed object", () => {
    const cards = ["cá", "mèo", "sách", "chuối", "bút", "hoa"].map(
      (word, i) => ({
        word,
        hint: "đồ vật",
        illustration: <svg data-testid={`image-${i}`} />,
        priority: i === 5,
      }),
    );
    const { rerender } = render(
      <PictureWordGame cards={cards.slice(0, 1)} onStart={vi.fn()} />,
    );
    expect(screen.queryByTestId("picture-word-game")).not.toBeInTheDocument();
    rerender(<PictureWordGame cards={cards} onStart={vi.fn()} />);
    fireEvent.click(screen.getByTestId("word-game-open"));
    expect(screen.getByTestId("word-game-progress")).toHaveTextContent("0/5");
    expect(screen.getByTestId("image-5")).toBeInTheDocument();
    const answers = screen.getAllByRole("button", { pressed: false });
    expect(new Set(answers.map((b) => b.textContent)).size).toBe(3);
    expect(screen.getByText("hoa")).toBeEnabled();
    rerender(<PictureWordGame cards={cards} disabled onStart={vi.fn()} />);
    expect(screen.getByText("hoa")).toBeDisabled();
  });

  it("does not leak the answer in a card where the object name is also the category", () => {
    render(
      <PictureWordGame
        onStart={vi.fn()}
        cards={[
          { word: "chim", hint: "Chim", illustration: <svg />, priority: true },
          { word: "cây", hint: "Cây", illustration: <svg /> },
        ]}
      />,
    );
    fireEvent.click(screen.getByTestId("word-game-open"));
    expect(screen.queryByText("…")).not.toBeInTheDocument();
    expect(screen.getAllByText(/^chim$/i)).toHaveLength(1);
  });
});

describe("Vietnamese story drafts", () => {
  it("matches full words with tones and filters duplicates even for input with decomposed diacritics", () => {
    const matches = storyWordMatcher(
      "Cả nhà chơi ở sân. Bé nhìn MÈO MƯỚP!".normalize("NFD"),
    );
    expect(matches("mèo mướp")).toBe(true);
    expect(matches("ở sân")).toBe(true);
    expect(matches("méo")).toBe(false);
    expect(matches("nhà chơ")).toBe(false);
    expect(matches("cá")).toBe(false);
    expect(
      uniqueStoryWords(
        ["Mèo!", "mèo".normalize("NFD"), "cả", "cá", "…"],
        ["CẢ"],
      ),
    ).toEqual(["Mèo!", "cá"]);
  });

  it("keeps previous text and blocks duplicate unfinished starters even after case and whitespace edits", () => {
    const onChange = vi.fn();
    const { rerender } = render(
      <StoryStarters
        draft="Hôm nay trời nắng, "
        disabled={false}
        onChange={onChange}
      />,
    );
    fireEvent.click(screen.getByText("Sau đó,"));
    expect(onChange).toHaveBeenCalledExactlyOnceWith(
      "Hôm nay trời nắng. Sau đó, ",
    );
    const partial = "Hôm nay trời nắng.\nsau  đó, ".normalize("NFD");
    expect(endsInStoryStarter(partial)).toBe(true);
    expect(endsInStoryStarter("Em kể về một hôm, trời nắng.")).toBe(false);
    rerender(
      <StoryStarters draft={partial} disabled={false} onChange={onChange} />,
    );
    expect(screen.getByText("Cuối cùng,")).toBeDisabled();
    rerender(
      <StoryStarters
        draft={"a".repeat(1998)}
        disabled={false}
        onChange={onChange}
      />,
    );
    expect(screen.getByText("Cuối cùng,")).toBeDisabled();
  });
});
