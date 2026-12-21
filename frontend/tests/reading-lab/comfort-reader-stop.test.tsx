import { useRef } from "react";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ReadingComfort } from "@/components/reading/reading-comfort";
import { startComfortCamera } from "@/lib/reading-lab/comfort-camera";

vi.mock("@/lib/reading-lab/comfort-camera", () => ({
  startComfortCamera: vi.fn(),
}));

const start = vi.mocked(startComfortCamera);
const enlarge = vi.fn(() => () => {});
function Passage() {
  const outlet = useRef<HTMLDivElement>(null);
  return (
    <>
      <ReadingComfort
        scope={{ ownerId: "family", childId: "child" }}
        outlet={outlet}
        enlarge={enlarge}
        canEnlarge
      />
      <div ref={outlet} />
      <button type="button">Trang sách của bé</button>
    </>
  );
}

async function enable() {
  fireEvent.click(screen.getByRole("button", { name: "Đọc dễ hơn" }));
  const consent = within(screen.getByRole("dialog"));
  const begin = consent.getByRole("button", { name: "Bật cho lượt này" });
  expect(begin).toBeDisabled();
  for (const name of ["Ba mẹ đồng ý", "Con cũng muốn thử"]) {
    const input = consent.getByRole("checkbox", { name });
    expect(input).not.toBeChecked();
    fireEvent.click(input);
  }
  await act(async () => {
    fireEvent.click(begin);
  });
  expect(start.mock.lastCall?.[2]).toBe("reader");
  return start.mock.lastCall![1];
}

beforeEach(() => {
  // jsdom does not yet expose the native modal methods.
  const proto = HTMLDialogElement.prototype;
  if (typeof proto.showModal === "function") return;
  Object.defineProperties(proto, {
    showModal: {
      configurable: true,
      value(this: HTMLDialogElement) {
        this.open = true;
      },
    },
    close: {
      configurable: true,
      value(this: HTMLDialogElement) {
        this.open = false;
      },
    },
  });
  return () => {
    Reflect.deleteProperty(proto, "showModal");
    Reflect.deleteProperty(proto, "close");
  };
});

afterEach(() => {
  vi.useRealTimers();
  vi.clearAllMocks();
});

describe("camera stops without taking over the book", () => {
  it.each([false, true])(
    "keeps focus, requires new consent and ignores expired callbacks (restart %s)",
    async (restart) => {
      vi.useFakeTimers();
      const release = Object.assign(vi.fn(), { resetReference: vi.fn() });
      start.mockReturnValue(release);
      const { unmount } = render(<Passage />);
      const camera = await enable();
      const word = screen.getByRole("button", { name: "Trang sách của bé" });
      word.focus();
      act(() => camera.update("missing"));
      expect(screen.queryByTestId("comfort-status")).toBeNull();
      act(() => camera.ended("untracked"));
      expect(release).toHaveBeenCalledOnce();
      expect(word).toHaveFocus();
      expect(screen.queryByRole("button", { name: "Tắt camera" })).toBeNull();
      expect(screen.getByRole("status")).toHaveTextContent(
        "Camera đã tắt vì chưa thấy rõ",
      );
      expect(
        within(screen.getByTestId("comfort-status")).queryByRole("button"),
      ).toBeNull();
      if (restart) {
        const next = await enable();
        act(() => next.update("limited"));
      }
      act(() => {
        camera.update("near");
        camera.ended("unavailable");
        vi.advanceTimersByTime(7_000);
      });
      expect(screen.queryByTestId("comfort-status")).toBeNull();
      expect(enlarge).not.toHaveBeenCalled();
      expect(start).toHaveBeenCalledTimes(restart ? 2 : 1);
      expect(release).toHaveBeenCalledOnce();
      if (restart) {
        expect(
          screen.getByRole("button", { name: "Tắt camera" }),
        ).toBeVisible();
      } else expect(word).toHaveFocus();
      unmount();
      expect(release).toHaveBeenCalledTimes(restart ? 2 : 1);
    },
  );
});
