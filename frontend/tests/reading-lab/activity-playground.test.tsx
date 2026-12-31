import { act, fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ActivityPlayground } from "@/components/reading-lab/activity-playground";
import {
  EXAMPLE_VOICES,
  loadExampleVoice,
} from "@/lib/reading-lab/activity-example";

vi.mock("@/lib/reading-lab/activity-example", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("@/lib/reading-lab/activity-example")
  >()),
  loadExampleVoice: vi.fn(),
}));

const load = vi.mocked(loadExampleVoice);
const audio = new Float32Array(1600);
const listen = "Nghe mẫu có tiếng ù";
function choose(value: string) {
  fireEvent.change(
    screen.getByRole("combobox", { name: "Mẫu giọng giáo viên" }),
    { target: { value } },
  );
}

describe("Reading lab voice selection", () => {
  beforeEach(() => {
    load.mockReset().mockResolvedValue(audio);
  });

  it("keeps the ready sample and filter settings on a repeated selection event", async () => {
    render(<ActivityPlayground />);
    await screen.findByRole("button", { name: listen });
    fireEvent.click(screen.getByRole("checkbox", { name: "Thêm tiếng xì" }));

    choose("0");

    expect(screen.getByRole("button", { name: listen })).toBeEnabled();
    expect(
      screen.getByRole("checkbox", { name: "Thêm tiếng xì" }),
    ).not.toBeChecked();
    expect(load).toHaveBeenCalledTimes(1);
  });

  it("keeps retry available if the same selection is reported after a failed load", async () => {
    load.mockRejectedValueOnce(new Error("audio unavailable"));
    render(<ActivityPlayground />);
    await screen.findByRole("button", { name: "Thử lại" });
    choose("0");
    fireEvent.click(screen.getByRole("button", { name: "Thử lại" }));

    expect(await screen.findByRole("button", { name: listen })).toBeEnabled();
    expect(load).toHaveBeenCalledTimes(2);
  });

  it("switches voices and ignores late audio for a superseded choice", async () => {
    let finish!: (value: typeof audio) => void;
    load.mockResolvedValueOnce(audio).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    render(<ActivityPlayground />);
    await screen.findByRole("button", { name: listen });
    await act(async () => choose("1"));
    expect(load.mock.calls.at(-1)?.[0]).toEqual(EXAMPLE_VOICES[1]);
    const signal = load.mock.calls.at(-1)?.[1];
    expect(
      screen.queryByRole("button", { name: listen }),
    ).not.toBeInTheDocument();
    choose("2");
    await screen.findByRole("button", { name: listen });
    expect(signal?.aborted).toBe(true);
    await act(async () => finish(audio));
    expect(screen.getByRole("button", { name: listen })).toBeEnabled();
    expect(load.mock.calls.at(-1)?.[0]).toEqual(EXAMPLE_VOICES[2]);
    expect(load).toHaveBeenCalledTimes(3);
  });
});
