import { act, fireEvent, render, screen } from "@testing-library/react";
import { setEntertainmentPreferences } from "@/hooks/use-entertainment-preferences";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FamilyReadingDesk } from "@/components/dashboard/family-reading-desk";
import { I18nContext } from "@/components/i18n/i18n-provider";
import { useI18n } from "@/hooks/use-i18n";
import { getLocaleMetadata } from "@/lib/i18n/locales";
import { translateMessage } from "@/lib/i18n/formatter";
import {
  resetSpeechPreferencesForActorSwitch,
  setSpeechPreferences,
} from "@/lib/reading/speech-preferences";
import enParent from "@/messages/en/parent.json";

const sessionService = vi.hoisted(() => ({ list: vi.fn(), getBook: vi.fn() }));
vi.mock("@/hooks/use-report-services", () => ({
  useReportServices: () => ({ sessionService }),
}));
vi.mock("@/lib/api/family-pedagogy-service", () => ({
  createFamilyPedagogyService: () => ({
    getReadingPassport: vi.fn().mockResolvedValue({
      child_id: "child-a",
      unlocked_stamps_count: 1,
      total_stamps_count: 4,
      streak_days: 2,
      gentle_message_vi: "Bé đang đọc đều đặn mỗi ngày.",
      stamps: [],
    }),
    getEncouragementNote: vi.fn().mockResolvedValue(null),
  }),
}));

const child = { id: "child-a", alias: "Bé An" };
const session = {
  id: "reading-a",
  child_id: child.id,
  book_id: "book-a",
  ended_at: null,
};
function openDesk() {
  return render(
    <FamilyReadingDesk child={child} hasProfiles onChooseBook={() => {}} />,
  );
}

beforeEach(() => {
  vi.resetAllMocks();
  sessionService.getBook.mockResolvedValue({
    id: session.book_id,
    title: "Chú Mèo Nhỏ",
  });
});

afterEach(() => {
  window.localStorage.clear();
  vi.unstubAllGlobals();
});

function installOwlVoice() {
  const speak = vi.fn<(output: SpeechSynthesisUtterance) => void>();
  const cancel = vi.fn();
  vi.stubGlobal(
    "SpeechSynthesisUtterance",
    class {
      constructor(public text: string) {}
    },
  );
  vi.stubGlobal("speechSynthesis", {
    getVoices: () => [{ lang: "vi-VN", localService: true }],
    speak,
    cancel,
  });
  return { speak, cancel };
}

it("renders exactly one interactive owl on desktop", () => {
  const { container } = render(
    <FamilyReadingDesk
      child={child}
      hasProfiles
      summarySource="dashboard-summary"
      onChooseBook={() => {}}
    />,
  );
  const owl = container.querySelectorAll('img[src="/images/reading-owl.webp"]');
  expect(owl).toHaveLength(1);
  expect(owl[0]?.closest("button")).toHaveAccessibleName("Cú chỉ đường");
});

it("uses the interface language and never falls back to an unrelated voice", () => {
  const { speak } = installOwlVoice();
  function EnglishHome() {
    const context = useI18n();
    const messages = { parent: enParent };
    return (
      <I18nContext.Provider
        value={{
          ...context,
          locale: "en",
          metadata: getLocaleMetadata("en"),
          t: (key, params) =>
            translateMessage(messages, messages, "en", key, params),
        }}
      >
        <FamilyReadingDesk
          child={child}
          hasProfiles
          summarySource="dashboard-summary"
          onChooseBook={() => {}}
        />
      </I18nContext.Provider>
    );
  }
  render(<EnglishHome />);
  fireEvent.click(
    screen.getByRole("button", { name: enParent.desk.showGuide }),
  );
  expect(screen.getByText(/Tap .*Select book.*library/)).toBeVisible();
  expect(speak).not.toHaveBeenCalled();
});

it("displays mute-safe help with no remote voice and returns keyboard focus on dismissal", () => {
  const { speak } = installOwlVoice();
  vi.spyOn(window.speechSynthesis, "getVoices").mockReturnValue([
    { lang: "vi-VN", localService: false } as SpeechSynthesisVoice,
  ]);
  render(
    <FamilyReadingDesk
      child={child}
      hasProfiles
      summarySource="dashboard-summary"
      onChooseBook={() => {}}
    />,
  );
  const guide = screen.getByRole("button", { name: "Cú chỉ đường" });
  fireEvent.click(guide);
  expect(screen.getByText(/Chạm vào “Chọn sách”/)).toBeVisible();
  expect(speak).not.toHaveBeenCalled();
  const close = screen.getByRole("button", { name: "Đóng" });
  close.focus();
  fireEvent.keyDown(close, { key: "Escape" });
  expect(guide).toHaveFocus();
  expect(screen.queryByText(/Chạm vào “Chọn sách”/)).toBeNull();
});

it("provides a silent visual cue after inactivity, resets it on input and never starts the voice", () => {
  const { speak } = installOwlVoice();
  vi.useFakeTimers();
  try {
    render(
      <FamilyReadingDesk
        child={child}
        hasProfiles
        summarySource="dashboard-summary"
        onChooseBook={() => {}}
      />,
    );
    const guide = screen.getByRole("button", { name: "Nghe Cú chỉ đường" });
    act(() => {
      vi.advanceTimersByTime(15000);
    });
    expect(guide).toHaveAttribute("data-cue", "true");
    fireEvent.keyDown(guide, { key: "Tab" });
    expect(guide).not.toHaveAttribute("data-cue");
    expect(speak).not.toHaveBeenCalled();
  } finally {
    vi.useRealTimers();
  }
});

it("gives a real next step for a family with no profiles instead of asking them to pick a name", () => {
  render(
    <FamilyReadingDesk
      hasProfiles={false}
      summarySource="dashboard-summary"
      onChooseBook={() => {}}
    />,
  );
  fireEvent.click(screen.getByRole("button", { name: /Cú chỉ đường/ }));
  expect(screen.getByText(/Nhờ ba mẹ chạm vào/)).toHaveTextContent(
    "Tạo hồ sơ đầu tiên",
  );
  expect(screen.queryByText(/Chạm vào tên của mình/)).toBeNull();
});

it("gives a visible, spoken next step only on a tap and cancels it on stop or child change", () => {
  const { speak, cancel } = installOwlVoice();
  const { rerender } = render(
    <FamilyReadingDesk
      child={child}
      hasProfiles
      summarySource="dashboard-summary"
      onChooseBook={() => {}}
    />,
  );
  expect(speak).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Nghe Cú chỉ đường" }));
  expect(speak).toHaveBeenCalledTimes(1);
  const instruction = speak.mock.calls[0]![0];
  expect(instruction.text).toMatch(/Chọn sách/);
  expect(instruction.text).not.toContain(child.alias);
  expect(screen.getByText(instruction.text)).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: "Dừng nghe" }));
  expect(cancel).toHaveBeenCalledTimes(1);
  fireEvent.click(screen.getByRole("button", { name: "Nghe Cú chỉ đường" }));
  rerender(
    <FamilyReadingDesk
      child={{ id: "other", alias: "Bé Bông" }}
      hasProfiles
      summarySource="dashboard-summary"
      onChooseBook={() => {}}
    />,
  );
  expect(cancel).toHaveBeenCalledTimes(2);
  expect(speak).toHaveBeenCalledTimes(2);
  expect(screen.queryByText(instruction.text)).toBeNull();
});

it.each(["profile", "account"] as const)(
  "drops an old local Owl instruction on a %s change before the next render",
  (change) => {
    const { speak, cancel } = installOwlVoice();
    setSpeechPreferences({ childId: child.id, voiceId: "local_north_truc_ly" });
    const view = render(
      <FamilyReadingDesk
        child={child}
        hasProfiles
        summarySource="dashboard-summary"
        onChooseBook={() => {}}
      />,
    );
    try {
      fireEvent.click(
        screen.getByRole("button", { name: "Nghe Cú chỉ đường" }),
      );
      expect(speak).toHaveBeenCalledOnce();
      act(() => {
        setSpeechPreferences({ voiceId: "local_central_ngoc_tran" });
        expect(cancel).not.toHaveBeenCalled();
        if (change === "profile") setSpeechPreferences({ childId: "child-b" });
        else resetSpeechPreferencesForActorSwitch();
      });
      expect(cancel).toHaveBeenCalledOnce();
      expect(speak).toHaveBeenCalledOnce();
      expect(screen.queryByRole("button", { name: "Dừng nghe" })).toBeNull();
    } finally {
      view.unmount();
      resetSpeechPreferencesForActorSwitch();
    }
  },
);

it("offers text guidance while muted and stops the current guide as soon as the family mutes", () => {
  const { speak, cancel } = installOwlVoice();
  render(
    <FamilyReadingDesk
      child={child}
      hasProfiles
      summarySource="dashboard-summary"
      onChooseBook={() => {}}
    />,
  );
  fireEvent.click(screen.getByRole("button", { name: "Nghe Cú chỉ đường" }));
  act(() => {
    setEntertainmentPreferences({ calmSound: false });
  });
  expect(cancel).toHaveBeenCalledTimes(1);
  fireEvent.click(screen.getByRole("button", { name: "Cú chỉ đường" }));
  expect(screen.getByText(/Chạm vào “Chọn sách”/)).toBeVisible();
  expect(speak).toHaveBeenCalledTimes(1);
});

it("shows a readable instruction without requesting a microphone when local speech is unavailable", () => {
  const getUserMedia = vi.fn();
  vi.stubGlobal("navigator", { ...navigator, mediaDevices: { getUserMedia } });
  render(
    <FamilyReadingDesk
      hasProfiles
      summarySource="dashboard-summary"
      onChooseBook={() => {}}
    />,
  );
  fireEvent.click(screen.getByRole("button", { name: /Cú chỉ đường/ }));
  expect(screen.getByText(/Chạm vào tên của mình/)).toBeVisible();
  expect(getUserMedia).not.toHaveBeenCalled();
});

it("speaks the resume action without including a book title and stops on the passport tab", () => {
  const { speak, cancel } = installOwlVoice();
  render(
    <FamilyReadingDesk
      child={child}
      hasProfiles
      summarySource="dashboard-summary"
      latestSession={{
        ...session,
        state: "PAUSED",
        resumable: true,
        started_at: null,
        book_title: "Tên sách riêng",
      }}
      onChooseBook={() => {}}
    />,
  );
  fireEvent.click(screen.getByRole("button", { name: "Nghe Cú chỉ đường" }));
  expect(speak.mock.calls[0]![0].text).toMatch(/Đọc tiếp/);
  expect(speak.mock.calls[0]![0].text).not.toContain("Tên sách riêng");
  fireEvent.click(screen.getByTestId("desk-tab-passport"));
  expect(cancel).toHaveBeenCalledTimes(1);
});

it("opens the selected child's unfinished session", async () => {
  sessionService.list.mockResolvedValue({
    sessions: [{ ...session, state: "PAUSED" }],
  });
  openDesk();
  expect(await screen.findByRole("link", { name: "Đọc tiếp" })).toHaveAttribute(
    "href",
    "/reading/reading-a",
  );
});

it("drops a previously loaded resume link immediately when changing children", async () => {
  sessionService.list.mockResolvedValueOnce({
    sessions: [{ ...session, state: "PAUSED" }],
  });
  const { rerender } = openDesk();
  expect(await screen.findByRole("link", { name: "Đọc tiếp" })).toBeVisible();
  sessionService.list.mockImplementation(() => new Promise(() => {}));
  rerender(
    <FamilyReadingDesk
      child={{ id: "child-b", alias: "Bé Bông" }}
      hasProfiles
      onChooseBook={() => {}}
    />,
  );
  expect(screen.queryByRole("link", { name: "Đọc tiếp" })).toBeNull();
  expect(screen.queryByText("Chú Mèo Nhỏ")).toBeNull();
});

it.each(["FINISHED", "ABORTED"])(
  "does not resume a %s session if a stale summary still marks it resumable",
  (state) => {
    render(
      <FamilyReadingDesk
        child={child}
        hasProfiles
        onChooseBook={() => {}}
        summarySource="dashboard-summary"
        latestSession={{
          ...session,
          state,
          resumable: true,
          started_at: null,
          book_title: "Sách cũ",
        }}
      />,
    );
    expect(screen.queryByRole("link", { name: "Đọc tiếp" })).toBeNull();
    expect(screen.getByRole("link", { name: /Sách cũ/ })).toHaveAttribute(
      "href",
      "/sessions/reading-a?childId=child-a",
    );
  },
);

it.each(["ABORTED", "FINISHED"])(
  "opens history for a %s session",
  async (state) => {
    sessionService.list.mockResolvedValue({
      sessions: [{ ...session, state }],
    });
    openDesk();
    expect(
      await screen.findByRole("link", { name: /Lần đọc gần nhất/ }),
    ).toHaveAttribute("href", "/sessions/reading-a?childId=child-a");
    expect(screen.getByRole("button", { name: "Chọn sách" })).toBeVisible();
    expect(screen.queryByRole("link", { name: "Đọc tiếp" })).toBeNull();
  },
);

describe("mobile viewport (< 768px)", () => {
  beforeEach(() => {
    vi.stubGlobal(
      "matchMedia",
      vi.fn((query: string) => ({
        matches: query === "(max-width: 767px)",
        media: query,
        onchange: null,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        addListener: vi.fn(),
        removeListener: vi.fn(),
        dispatchEvent: () => true,
      })),
    );
  });

  it("renders mobile reading hero with >=44px touch targets for recent and resumable states", async () => {
    sessionService.list.mockResolvedValue({
      sessions: [{ ...session, state: "FINISHED" }],
    });
    const { container, rerender } = openDesk();

    const recentLink = await screen.findByRole("link", {
      name: /Lần đọc gần nhất/,
    });
    expect(recentLink.className).toContain("min-h-11");
    expect(container.querySelector(".desk-illustration")).toBeNull();
    expect(
      container.querySelectorAll('img[src="/images/reading-owl.webp"]'),
    ).toHaveLength(1);

    sessionService.list.mockResolvedValue({
      sessions: [{ ...session, state: "PAUSED" }],
    });
    rerender(
      <FamilyReadingDesk
        key="paused"
        child={child}
        hasProfiles
        onChooseBook={() => {}}
      />,
    );
    const resumeLink = await screen.findByRole("link", { name: "Đọc tiếp" });
    expect(resumeLink.className).toContain("min-h-12");
    expect(
      screen.getByRole("button", { name: "Chọn sách" }).className,
    ).toContain("min-h-11");
  });
});

it("keeps recent unfinished sessions within 12 hours resumable", async () => {
  const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString();
  sessionService.list.mockResolvedValue({
    sessions: [{ ...session, state: "PAUSED", started_at: twoHoursAgo }],
  });
  openDesk();
  expect(await screen.findByRole("link", { name: "Đọc tiếp" })).toHaveAttribute(
    "href",
    "/reading/reading-a",
  );
});

it("treats stale unfinished sessions older than 12 hours as non-resumable", async () => {
  const thirteenHoursAgo = new Date(
    Date.now() - 13 * 60 * 60 * 1000,
  ).toISOString();
  sessionService.list.mockResolvedValue({
    sessions: [{ ...session, state: "PAUSED", started_at: thirteenHoursAgo }],
  });
  openDesk();
  expect(
    await screen.findByRole("link", { name: /Lần đọc gần nhất/ }),
  ).toHaveAttribute("href", "/sessions/reading-a?childId=child-a");
  expect(screen.queryByRole("link", { name: "Đọc tiếp" })).toBeNull();
});

it("keeps the 5-minute train CTA outside the narrow desk hero and expands passport tab to full width", async () => {
  sessionService.list.mockResolvedValue({ sessions: [] });
  const { container } = openDesk();

  expect(screen.queryByTestId("five-minute-train-cta-card")).toBeNull();
  const desk = container.querySelector(".family-reading-desk");
  expect(desk).not.toHaveClass("family-reading-desk--passport");
  expect(container.querySelector(".desk-illustration")).not.toBeNull();

  fireEvent.click(screen.getByTestId("desk-tab-passport"));
  expect(await screen.findByTestId("reading-passport-panel")).toBeVisible();
  expect(desk).toHaveClass("family-reading-desk--passport");
  expect(container.querySelector(".desk-illustration")).toBeNull();

  fireEvent.click(screen.getByTestId("desk-tab-bookshelf"));
  expect(desk).not.toHaveClass("family-reading-desk--passport");
  expect(container.querySelector(".desk-illustration")).not.toBeNull();
});
