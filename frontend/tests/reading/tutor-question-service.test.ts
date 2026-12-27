import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createComprehensionService } from "@/lib/api/tutor-question-service";

const { getSession, initialize, fetchMock } = vi.hoisted(() => ({
  getSession: vi.fn(),
  initialize: vi.fn(),
  fetchMock: vi.fn(),
}));

vi.mock("@/lib/supabase/client", () => ({
  createBrowserSupabaseClient: () => ({ auth: { initialize, getSession } }),
}));
vi.mock("@/lib/supabase/config", () => ({
  getApiBaseUrl: () => "http://127.0.0.1:8000",
}));

const SESSION_ID = "10000000-0000-4000-8000-000000000001";
const QUESTION_ID = "80000000-0000-4000-8000-000000000001";
const REVISION_ID = "70000000-0000-4000-8000-000000000001";

beforeEach(() => {
  initialize.mockReset().mockResolvedValue({ error: null });
  getSession.mockReset().mockResolvedValue({
    data: { session: { access_token: "isolated-test-token" } },
    error: null,
  });
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

const nextBody = {
  question: {
    id: QUESTION_ID,
    type: "CLOZE",
    prompt: "Điền từ còn thiếu: Chú ____ thích nằm bên cửa sổ.",
    page_revision_id: REVISION_ID,
    source_span: {
      start_word_index: 0,
      end_word_index_exclusive: 7,
      sentence_index: null,
    },
    difficulty: 1,
    answered: false,
  },
  choices: [
    { id: "A", label: "mèo", value: "mèo" },
    { id: "B", label: "chó", value: "chó" },
    { id: "C", label: "gà", value: "gà" },
  ],
  progress_label: "Câu 2/3",
  position: 2,
  total: 3,
  completed: false,
};

describe("AI tutor question service", () => {
  it("fetches a clue only for this question and revision and never reuses a withdrawn response", async () => {
    const data = {
      question_id: QUESTION_ID,
      page_revision_id: REVISION_ID,
      clue: "Bé đi …",
    };
    const svc = createComprehensionService();
    const signal = new AbortController().signal;
    const read = () =>
      svc.getClue!(SESSION_ID, QUESTION_ID, REVISION_ID, signal);
    fetchMock
      .mockResolvedValueOnce(json(data))
      .mockResolvedValueOnce(json({ ...data, page_revision_id: QUESTION_ID }))
      .mockResolvedValueOnce(json({ ...data, question_id: REVISION_ID }))
      .mockResolvedValueOnce(json({ ...data, correct_answer: "Hà Nội" }))
      .mockResolvedValueOnce(json({ detail: "Withdrawn" }, 404));
    expect(await read()).toBe("Bé đi …");
    for (let i = 0; i < 4; i++) await expect(read()).rejects.toBeDefined();
    expect(fetchMock).toHaveBeenCalledTimes(5);
    expect(fetchMock.mock.calls[0][0]).toBe(
      `http://127.0.0.1:8000/tutor/sessions/${SESSION_ID}/questions/${QUESTION_ID}/clue`,
    );
  });

  it("skips just the requested question without grading it", async () => {
    fetchMock.mockResolvedValue(new Response(null, { status: 204 }));
    await createComprehensionService().skipQuestion(SESSION_ID, QUESTION_ID);
    expect(fetchMock).toHaveBeenCalledWith(
      `http://127.0.0.1:8000/tutor/sessions/${SESSION_ID}/questions/${QUESTION_ID}/skip`,
      expect.objectContaining({ method: "POST" }),
    );
  });

  it("asks the backend to generate questions for a finished session", async () => {
    fetchMock.mockResolvedValue(
      json({ session_id: SESSION_ID, total: 3, source: "AI", created: true }),
    );

    await expect(
      createComprehensionService().prepareQuestions?.(SESSION_ID),
    ).resolves.toMatchObject({ total: 3 });

    expect(fetchMock).toHaveBeenCalledWith(
      `http://127.0.0.1:8000/tutor/sessions/${SESSION_ID}/questions/generate`,
      expect.objectContaining({ method: "POST", credentials: "omit" }),
    );
    const headers = fetchMock.mock.calls[0]?.[1]?.headers as Record<
      string,
      string
    >;
    expect(headers.Authorization).toBe("Bearer isolated-test-token");
  });

  it.each([500, 503])(
    "retries a transient HTTP %i once and reads the existing set",
    async (status) => {
      vi.useFakeTimers();
      fetchMock
        .mockResolvedValueOnce(json({ detail: "Temporary failure" }, status))
        .mockResolvedValueOnce(
          json({
            session_id: SESSION_ID,
            total: 2,
            source: "RULE_BASED",
            created: false,
          }),
        );

      const result =
        createComprehensionService().prepareQuestions?.(SESSION_ID);
      await vi.advanceTimersByTimeAsync(1_199);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      await expect(result).resolves.toMatchObject({ total: 2 });
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(fetchMock.mock.calls[0]?.[0]).toBe(fetchMock.mock.calls[1]?.[0]);
    },
  );

  it("does not loop on a persistent failure", async () => {
    vi.useFakeTimers();
    fetchMock.mockImplementation(() => Promise.resolve(json({}, 500)));
    const result = expect(
      createComprehensionService().prepareQuestions?.(SESSION_ID),
    ).rejects.toMatchObject({ status: 500 });
    await vi.advanceTimersByTimeAsync(1_200);
    await result;
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("maps the next question and progress without any expected answer", async () => {
    fetchMock.mockResolvedValue(json(nextBody));

    const view = await createComprehensionService().getQuestion(SESSION_ID);

    expect(view.question.id).toBe(QUESTION_ID);
    expect(view.progress_label).toBe("Câu 2/3");
    expect(view.position).toBe(2);
    expect(view.total).toBe(3);
    expect(view.choices.map((choice) => choice.value)).toEqual([
      "mèo",
      "chó",
      "gà",
    ]);
    expect(JSON.stringify(view)).not.toMatch(/expected/i);
  });

  it("raises a not-found error once every question is answered", async () => {
    fetchMock.mockResolvedValue(
      json({
        question: null,
        choices: [],
        progress_label: "Hoàn thành 3/3",
        position: 3,
        total: 3,
        completed: true,
      }),
    );

    await expect(
      createComprehensionService().getQuestion(SESSION_ID),
    ).rejects.toMatchObject({ code: "RESOURCE_NOT_FOUND" });
  });

  it("strips any unexpected correct_answer or expected_answer keys from getQuestion()", async () => {
    fetchMock.mockResolvedValue(
      json({
        ...nextBody,
        expected_answer: "mèo",
        correct_answer: "mèo",
        question: {
          ...nextBody.question,
          expected_answer: "mèo",
          correct_answer: "mèo",
        },
      }),
    );

    const view = await createComprehensionService().getQuestion(SESSION_ID);

    expect(JSON.stringify(view)).not.toMatch(/expected/i);
    expect(JSON.stringify(view)).not.toMatch(/correct_answer/i);
  });

  it("posts the chosen answer and returns the server-side grading and optional story_hint", async () => {
    fetchMock.mockResolvedValue(
      json({
        answer_id: "90000000-0000-4000-8000-000000000001",
        question_id: QUESTION_ID,
        submitted_answer: "chó",
        is_correct: false,
        score: 0,
        feedback_code: "TRY_AGAIN",
        story_hint: "Con nhớ lại chi tiết: “Chú … thích nằm bên cửa sổ.” nhé!",
      }),
    );

    const result = await createComprehensionService().submitAnswer(
      SESSION_ID,
      QUESTION_ID,
      "chó",
    );

    expect(result.is_correct).toBe(false);
    expect(result.feedback_code).toBe("TRY_AGAIN");
    expect(result.story_hint).toContain("cửa sổ");
    expect(result.correct_answer).toBeNull();
    expect(fetchMock).toHaveBeenCalledWith(
      `http://127.0.0.1:8000/tutor/sessions/${SESSION_ID}/questions/${QUESTION_ID}/answer`,
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({ answer: "chó" }),
      }),
    );
  });

  it("parses correct_answer when returned on wrong and correct submissions, and normalizes null/omitted", async () => {
    fetchMock
      .mockResolvedValueOnce(
        json({
          answer_id: "90000000-0000-4000-8000-000000000002",
          question_id: QUESTION_ID,
          submitted_answer: "chó",
          is_correct: false,
          score: 0,
          feedback_code: "TRY_AGAIN",
          story_hint: null,
          correct_answer: "mèo",
        }),
      )
      .mockResolvedValueOnce(
        json({
          answer_id: "90000000-0000-4000-8000-000000000003",
          question_id: QUESTION_ID,
          submitted_answer: "mèo",
          is_correct: true,
          score: 1,
          feedback_code: "CORRECT",
          story_hint: null,
          correct_answer: "mèo",
        }),
      )
      .mockResolvedValueOnce(
        json({
          answer_id: "90000000-0000-4000-8000-000000000004",
          question_id: QUESTION_ID,
          submitted_answer: "mèo",
          is_correct: true,
          score: 1,
          feedback_code: "CORRECT",
          correct_answer: null,
        }),
      );

    const svc = createComprehensionService();
    const wrongResult = await svc.submitAnswer(SESSION_ID, QUESTION_ID, "chó");
    expect(wrongResult.is_correct).toBe(false);
    expect(wrongResult.correct_answer).toBe("mèo");

    const rightResult = await svc.submitAnswer(SESSION_ID, QUESTION_ID, "mèo");
    expect(rightResult.is_correct).toBe(true);
    expect(rightResult.correct_answer).toBe("mèo");

    const nullResult = await svc.submitAnswer(SESSION_ID, QUESTION_ID, "mèo");
    expect(nullResult.correct_answer).toBeNull();
  });

  it("rejects malformed backend payloads instead of rendering them", async () => {
    fetchMock.mockResolvedValue(json({ ...nextBody, choices: "nope" }));

    await expect(
      createComprehensionService().getQuestion(SESSION_ID),
    ).rejects.toBeDefined();
  });
});
