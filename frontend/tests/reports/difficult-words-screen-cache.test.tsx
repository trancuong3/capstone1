import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  AppStoreContext,
  type AppStore,
} from "@/components/providers/app-store-provider";
import { DifficultWordsScreen } from "@/components/reports/difficult-words-screen";
import { ServiceError } from "@/lib/api/service-error";
import {
  clearUserCache,
  readUserCache,
  USER_CACHE_STORAGE_PREFIX,
  writeUserCache,
} from "@/lib/cache/user-query-cache";
import {
  childFixture,
  difficultWordFixture,
  TEST_CHILD_ID,
  TEST_FOREIGN_CHILD_ID,
} from "@/test/fixtures/report-data-fixture";
import type { DifficultWordDTO } from "@/types/reports";

const { list, services, auth } = vi.hoisted(() => {
  const list = vi.fn();
  return {
    list,
    services: {
      childService: { list: vi.fn() },
      difficultWordService: { list },
    },
    auth: { initialUserId: "" },
  };
});

vi.mock("@/hooks/use-report-services", () => ({
  useReportServices: () => services,
}));
vi.mock("@/hooks/use-auth-runtime", () => ({ useAuthRuntime: () => auth }));
vi.mock("@/hooks/use-speech-player", () => ({ useSpeechPlayer: () => ({}) }));
vi.mock("@/lib/reading/voice-preloader", () => ({
  preloadReadingVoiceEngines: vi.fn(),
}));
vi.mock("@/components/reading/voice-engine-badge", () => ({
  VoiceEngineBadge: () => null,
}));
vi.mock("@/components/reports/difficult-word-practice-panel", () => ({
  DifficultWordPracticePanel: ({
    word,
    onAttemptCompleted,
    onProgressSaved,
  }: {
    word: DifficultWordDTO;
    onAttemptCompleted: (result: unknown) => void;
    onProgressSaved: () => Promise<void>;
  }) => (
    <>
      <span>{word.practice_status}</span>
      {[TEST_CHILD_ID, TEST_FOREIGN_CHILD_ID].map((childId) => (
        <button
          key={childId}
          onClick={() =>
            onAttemptCompleted({
              child_id: childId,
              normalized_word: word.normalized_word,
              spoken_transcript: "not-for-cache",
              word_progress: {
                practice_status: "COMPLETED",
                practice_correct_count: 1,
              },
            })
          }
        >
          {childId}
        </button>
      ))}
      <button onClick={onProgressSaved}>refresh</button>
    </>
  ),
}));

const owner = childFixture.parent_id;
const key = `difficult-words:${TEST_CHILD_ID}:d90`;
const view = (
  <DifficultWordsScreen
    requestedChildId={TEST_CHILD_ID}
    requestedPracticeWord={difficultWordFixture.normalized_word}
  />
);
const cachedWords = () =>
  readUserCache<{ words: DifficultWordDTO[] }>(owner, key)?.words;
const pending: DifficultWordDTO = {
  ...difficultWordFixture,
  practice_status: "NOT_PRACTICED",
};

describe("Difficult words session progress", () => {
  beforeEach(() => {
    vi.stubEnv("NODE_ENV", "production");
    auth.initialUserId = owner;
    services.childService.list.mockReset().mockResolvedValue([childFixture]);
    list.mockReset().mockResolvedValue([pending]);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    clearUserCache(owner);
    clearUserCache("other-parent");
  });

  function selectedStore(child = childFixture): AppStore {
    return {
      selectedChildId: child.id,
      validatedSelectedChild: child,
      selectChild: vi.fn(),
      clearSelectedChild: vi.fn(),
      setValidatedSelectedChild: vi.fn(),
    };
  }

  it.each([false, true])(
    "reopens A while a superseded list for B is waiting (B cache present: %s)",
    async (cached) => {
      const sibling = {
        ...childFixture,
        id: TEST_FOREIGN_CHILD_ID,
        alias: "Bé khác",
      };
      const a = selectedStore(),
        b = selectedStore(sibling);
      services.childService.list.mockResolvedValue([childFixture, sibling]);
      let finish!: (words: DifficultWordDTO[]) => void;
      const waiting = new Promise<DifficultWordDTO[]>((resolve) => {
        finish = resolve;
      });
      list.mockImplementation((id) =>
        id === sibling.id ? waiting : Promise.resolve([]),
      );
      const frame = (store: AppStore) => (
        <AppStoreContext.Provider value={store}>
          <DifficultWordsScreen />
        </AppStoreContext.Provider>
      );
      const page = render(frame(a));
      expect(await screen.findByText("Chưa có từ cần luyện")).toBeVisible();
      if (cached) {
        writeUserCache(
          owner,
          `difficult-words:${sibling.id}:d90`,
          { child: sibling, words: [pending] },
          { persist: "session" },
        );
      }
      page.rerender(frame(b));
      await waitFor(() => expect(list).toHaveBeenCalledTimes(2));
      expect(screen.queryByText("Chưa có từ cần luyện")).toBeNull();
      if (cached)
        expect(document.querySelector("[data-book-group]")).toBeInTheDocument();
      page.rerender(frame(a));
      expect(await screen.findByText("Chưa có từ cần luyện")).toBeVisible();
      expect(list).toHaveBeenCalledTimes(3);
      await act(async () => finish([pending]));
      expect(screen.getByText("Chưa có từ cần luyện")).toBeVisible();
      expect(b.selectChild).not.toHaveBeenCalled();
    },
  );

  it("does not let a late pinned practice request select the previous child again", async () => {
    let finish!: (words: DifficultWordDTO[]) => void;
    list.mockReturnValueOnce(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    const first = selectedStore();
    const next = selectedStore({ ...childFixture, id: TEST_FOREIGN_CHILD_ID });
    const page = render(
      <AppStoreContext.Provider value={first}>{view}</AppStoreContext.Provider>,
    );
    await waitFor(() => expect(list).toHaveBeenCalledOnce());
    page.rerender(
      <AppStoreContext.Provider value={next}>{view}</AppStoreContext.Provider>,
    );
    await act(async () => finish([pending]));
    expect(first.selectChild).not.toHaveBeenCalled();
    expect(next.selectChild).not.toHaveBeenCalled();
    expect(screen.queryByText(TEST_CHILD_ID)).not.toBeInTheDocument();
    expect(screen.getByText("Hồ sơ đã thay đổi. Hãy chọn lại.")).toBeVisible();
  });

  it("allows an intentional verified practice link, then closes it permanently when another child is chosen", async () => {
    const previous = selectedStore({
      ...childFixture,
      id: TEST_FOREIGN_CHILD_ID,
    });
    const first = selectedStore();
    const frame = (store: AppStore) => (
      <AppStoreContext.Provider value={store}>{view}</AppStoreContext.Provider>
    );
    const page = render(frame(previous));
    expect(await screen.findByText(TEST_CHILD_ID)).toBeVisible();
    expect(previous.selectChild).toHaveBeenCalledWith(TEST_CHILD_ID);
    page.rerender(frame(first));
    expect(screen.getByText(TEST_CHILD_ID)).toBeVisible();
    page.rerender(frame(previous));
    page.rerender(frame(first));
    expect(screen.queryByText(TEST_CHILD_ID)).not.toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Chọn bé" })).toHaveAttribute(
      "href",
      "/dashboard",
    );
  });

  it("starts the known child's word read alongside profile refresh, but does not display it before validation", async () => {
    let finishChildren!: (children: (typeof childFixture)[]) => void;
    services.childService.list.mockReturnValueOnce(
      new Promise((resolve) => {
        finishChildren = resolve;
      }),
    );
    const store = selectedStore();
    render(
      <AppStoreContext.Provider value={store}>
        <DifficultWordsScreen />
      </AppStoreContext.Provider>,
    );
    await waitFor(() =>
      expect(list).toHaveBeenCalledWith(
        TEST_CHILD_ID,
        expect.objectContaining({ days: 90 }),
      ),
    );
    expect(services.childService.list).toHaveBeenCalledTimes(1);
    expect(document.querySelector("[data-book-group]")).toBeNull();
    expect(store.setValidatedSelectedChild).not.toHaveBeenCalled();
    await act(async () => finishChildren([childFixture]));
    await waitFor(() =>
      expect(document.querySelector("[data-book-group]")).toBeInTheDocument(),
    );
    expect(list).toHaveBeenCalledTimes(1);
    expect(store.setValidatedSelectedChild).toHaveBeenCalledWith(childFixture);
  });

  it("does not start a word read from a previous parent's validated selection", async () => {
    let finishChildren!: (children: (typeof childFixture)[]) => void;
    services.childService.list.mockReturnValueOnce(
      new Promise((resolve) => {
        finishChildren = resolve;
      }),
    );
    const store = selectedStore({ ...childFixture, parent_id: "other-parent" });
    render(
      <AppStoreContext.Provider value={store}>
        <DifficultWordsScreen />
      </AppStoreContext.Provider>,
    );
    await act(async () => {});
    expect(list).not.toHaveBeenCalled();
    await act(async () => finishChildren([childFixture]));
    await waitFor(() =>
      expect(document.querySelector("[data-book-group]")).toBeInTheDocument(),
    );
    expect(list).toHaveBeenCalledTimes(1);
    expect(list).toHaveBeenCalledWith(
      TEST_CHILD_ID,
      expect.objectContaining({ days: 90 }),
    );
  });

  it("discards a prefetched word response when the validated child was removed", async () => {
    let finishChildren!: (children: (typeof childFixture)[]) => void;
    services.childService.list.mockReturnValueOnce(
      new Promise((resolve) => {
        finishChildren = resolve;
      }),
    );
    const store = selectedStore();
    render(
      <AppStoreContext.Provider value={store}>
        <DifficultWordsScreen />
      </AppStoreContext.Provider>,
    );
    await waitFor(() => expect(list).toHaveBeenCalledTimes(1));
    await act(async () => finishChildren([]));
    expect(document.querySelector("[data-book-group]")).toBeNull();
    expect(store.setValidatedSelectedChild).not.toHaveBeenCalled();
    expect(cachedWords()).toBeUndefined();
  });

  it("uses the new child rather than prefetched words if the previously selected child is gone", async () => {
    let finishChildren!: (children: (typeof childFixture)[]) => void;
    services.childService.list.mockReturnValueOnce(
      new Promise((resolve) => {
        finishChildren = resolve;
      }),
    );
    const replacement = {
      ...childFixture,
      id: TEST_FOREIGN_CHILD_ID,
      alias: "Bé mới",
    };
    list.mockImplementation((childId) =>
      Promise.resolve(childId === TEST_CHILD_ID ? [pending] : []),
    );
    const store = selectedStore();
    const view = render(
      <AppStoreContext.Provider value={store}>
        <DifficultWordsScreen />
      </AppStoreContext.Provider>,
    );
    await waitFor(() => expect(list).toHaveBeenCalledTimes(1));
    await act(async () => finishChildren([replacement]));
    await waitFor(() =>
      expect(store.setValidatedSelectedChild).toHaveBeenCalledWith(replacement),
    );
    // The real AppStore provider updates its selected ID after the fallback.
    view.rerender(
      <AppStoreContext.Provider
        value={{
          ...store,
          selectedChildId: replacement.id,
          validatedSelectedChild: replacement,
        }}
      >
        <DifficultWordsScreen />
      </AppStoreContext.Provider>,
    );
    expect(await screen.findByText("Chưa có từ cần luyện")).toBeVisible();
    expect(list).toHaveBeenCalledTimes(2);
    expect(list).toHaveBeenLastCalledWith(
      replacement.id,
      expect.objectContaining({ days: 90 }),
    );
    expect(document.querySelector("[data-book-group]")).toBeNull();
    expect(store.setValidatedSelectedChild).toHaveBeenCalledWith(replacement);
    expect(cachedWords()).toBeUndefined();
  });

  it.each([false, true])(
    "keeps the selected period filter mounted while masking stale results and ignoring older responses (mobile: %s)",
    async (mobile) => {
      vi.stubGlobal(
        "matchMedia",
        vi.fn((query: string) => ({
          matches: mobile && query === "(max-width: 767px)",
          media: query,
          addEventListener: vi.fn(),
          removeEventListener: vi.fn(),
        })),
      );
      let finish30!: (words: DifficultWordDTO[]) => void;
      let finish180!: (words: DifficultWordDTO[]) => void;
      const waiting30 = new Promise<DifficultWordDTO[]>((resolve) => {
        finish30 = resolve;
      });
      const waiting180 = new Promise<DifficultWordDTO[]>((resolve) => {
        finish180 = resolve;
      });
      list.mockImplementation((_childId, window) =>
        window.days === 90
          ? Promise.resolve([pending])
          : window.days === 30
            ? waiting30
            : waiting180,
      );
      render(<DifficultWordsScreen requestedChildId={TEST_CHILD_ID} />);
      const period = await screen.findByRole("combobox", {
        name: "Chọn khoảng thời gian",
      });
      await waitFor(() =>
        expect(document.querySelector("[data-book-group]")).toBeInTheDocument(),
      );
      expect(period).toHaveValue("90");

      fireEvent.change(period, { target: { value: "30" } });
      expect(
        screen.getByRole("combobox", { name: "Chọn khoảng thời gian" }),
      ).toBe(period);
      expect(period).toHaveValue("30");
      expect(
        screen.getByTestId("difficult-word-period-loading"),
      ).toHaveTextContent("30");
      expect(document.querySelector("[data-book-group]")).toBeNull();
      expect(screen.queryByText("Chưa có từ cần luyện")).toBeNull();
      await waitFor(() =>
        expect(list).toHaveBeenCalledWith(
          TEST_CHILD_ID,
          expect.objectContaining({ days: 30 }),
        ),
      );

      fireEvent.change(period, { target: { value: "180" } });
      expect(
        screen.getByRole("combobox", { name: "Chọn khoảng thời gian" }),
      ).toBe(period);
      expect(period).toHaveValue("180");
      expect(
        screen.getByTestId("difficult-word-period-loading"),
      ).toHaveTextContent("180");
      await waitFor(() =>
        expect(list).toHaveBeenCalledWith(
          TEST_CHILD_ID,
          expect.objectContaining({ days: 180 }),
        ),
      );
      await act(async () => finish180([]));
      expect(await screen.findByText("Chưa có từ cần luyện")).toBeVisible();
      await act(async () => finish30([pending]));
      expect(period).toHaveValue("180");
      expect(screen.getByText("Chưa có từ cần luyện")).toBeVisible();
      expect(document.querySelector("[data-book-group]")).toBeNull();
      expect(screen.queryByTestId("difficult-word-period-loading")).toBeNull();
    },
  );

  it("keeps the selected period and retry control when a same-child period request fails", async () => {
    let fail!: (error: Error) => void;
    const failed = new Promise<DifficultWordDTO[]>((_resolve, reject) => {
      fail = reject;
    });
    list.mockImplementation((_childId, window) =>
      window.days === 90 ? Promise.resolve([pending]) : failed,
    );
    render(<DifficultWordsScreen requestedChildId={TEST_CHILD_ID} />);
    const period = await screen.findByRole("combobox", {
      name: "Chọn khoảng thời gian",
    });
    fireEvent.change(period, { target: { value: "30" } });
    await waitFor(() =>
      expect(list).toHaveBeenCalledWith(
        TEST_CHILD_ID,
        expect.objectContaining({ days: 30 }),
      ),
    );
    await act(async () => fail(new Error("synthetic network failure")));
    expect(
      screen.getByRole("combobox", { name: "Chọn khoảng thời gian" }),
    ).toBe(period);
    expect(period).toHaveValue("30");
    expect(screen.getByText("Chưa tải được từ cần luyện")).toBeVisible();
    expect(screen.queryByText("Chưa có từ cần luyện")).toBeNull();
    list.mockResolvedValueOnce([]);
    fireEvent.click(screen.getByRole("button", { name: "Thử lại" }));
    expect(await screen.findByText("Chưa có từ cần luyện")).toBeVisible();
    expect(period).toHaveValue("30");
  });

  it("discards the previous child shell after a new period access denial", async () => {
    list.mockImplementation((_childId, window) =>
      window.days === 90
        ? Promise.resolve([pending])
        : Promise.reject(
            new ServiceError({
              code: "FORBIDDEN",
              status: 403,
              retryable: false,
              message: "synthetic forbidden",
              request_id: "fixture",
            }),
          ),
    );
    render(<DifficultWordsScreen requestedChildId={TEST_CHILD_ID} />);
    const period = await screen.findByRole("combobox", {
      name: "Chọn khoảng thời gian",
    });
    fireEvent.change(period, { target: { value: "30" } });
    expect(await screen.findByText("Chưa tải được từ cần luyện")).toBeVisible();
    expect(
      screen.queryByRole("combobox", { name: "Chọn khoảng thời gian" }),
    ).toBeNull();
    expect(document.querySelector("[data-book-group]")).toBeNull();
    expect(screen.queryByText(childFixture.alias)).toBeNull();
  });

  it("hydrates the saved result immediately while the next list is still loading", async () => {
    const page = render(view);
    await screen.findByText("NOT_PRACTICED");
    fireEvent.click(screen.getByText(TEST_CHILD_ID));
    expect(screen.getByText("COMPLETED")).toBeVisible();
    expect(cachedWords()?.[0]).toMatchObject({
      practice_status: "COMPLETED",
      practice_correct_count: 1,
    });
    const stored = sessionStorage.getItem(
      `${USER_CACHE_STORAGE_PREFIX}${owner}:${key}`,
    );
    expect(stored).toContain("COMPLETED");
    expect(stored).not.toContain("not-for-cache");
    expect(
      readUserCache(owner, `difficult-words:${TEST_CHILD_ID}:d30`),
    ).toBeNull();
    expect(readUserCache("other-parent", key)).toBeNull();
    page.unmount();
    list.mockImplementation(() => new Promise(() => {}));
    render(view);
    expect(await screen.findByText("COMPLETED")).toBeVisible();
  });

  it("ignores a completion for a different child even when the word matches", async () => {
    render(view);
    const otherChild = await screen.findByText(TEST_FOREIGN_CHILD_ID);
    // The initial list is persisted in a passive effect after the panel mounts.
    // Exercise the ignored event only once that baseline has been recorded.
    await waitFor(() =>
      expect(cachedWords()?.[0].practice_status).toBe("NOT_PRACTICED"),
    );
    fireEvent.click(otherChild);
    expect(screen.getByText("NOT_PRACTICED")).toBeVisible();
    expect(cachedWords()?.[0].practice_status).toBe("NOT_PRACTICED");
  });

  it("stores the authoritative list after a background refresh", async () => {
    render(view);
    await screen.findByText("NOT_PRACTICED");
    list.mockResolvedValue([
      { ...pending, practice_status: "COMPLETED", practice_correct_count: 2 },
    ]);
    fireEvent.click(screen.getByText("refresh"));
    await screen.findByText("COMPLETED");
    await waitFor(() =>
      expect(cachedWords()?.[0].practice_correct_count).toBe(2),
    );
  });

  it("keeps a saved attempt if an older list request finishes later", async () => {
    render(view);
    await screen.findByText("NOT_PRACTICED");
    let finish!: (words: (typeof pending)[]) => void;
    list.mockReturnValueOnce(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    fireEvent.click(screen.getByText("refresh"));
    fireEvent.click(screen.getByText(TEST_CHILD_ID));
    await act(async () => finish([pending]));
    expect(screen.getByText("COMPLETED")).toBeVisible();
    expect(cachedWords()?.[0].practice_status).toBe("COMPLETED");
  });

  it("does not show the saved result to a different parent during loading", async () => {
    const page = render(view);
    fireEvent.click(await screen.findByText(TEST_CHILD_ID));
    expect(screen.getByText("COMPLETED")).toBeVisible();
    auth.initialUserId = "other-parent";
    services.childService.list.mockReturnValueOnce(new Promise(() => {}));
    page.rerender(
      <DifficultWordsScreen
        requestedChildId={TEST_CHILD_ID}
        requestedPracticeWord={difficultWordFixture.normalized_word}
      />,
    );
    expect(screen.queryByText("COMPLETED")).not.toBeInTheDocument();
    expect(readUserCache("other-parent", key)).toBeNull();
  });
});
