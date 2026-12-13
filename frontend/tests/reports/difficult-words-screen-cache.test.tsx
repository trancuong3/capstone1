import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { DifficultWordsScreen } from "@/components/reports/difficult-words-screen";
import {
  clearUserCache,
  readUserCache,
  USER_CACHE_STORAGE_PREFIX,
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
const pending = { ...difficultWordFixture, practice_status: "NOT_PRACTICED" };

describe("Difficult words session progress", () => {
  beforeEach(() => {
    vi.stubEnv("NODE_ENV", "production");
    auth.initialUserId = owner;
    services.childService.list.mockResolvedValue([childFixture]);
    list.mockReset().mockResolvedValue([pending]);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    clearUserCache(owner);
    clearUserCache("other-parent");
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
