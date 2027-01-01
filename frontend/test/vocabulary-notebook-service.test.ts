import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ZodType } from "zod";

import { createVocabularyNotebookService } from "@/lib/api/vocabulary-notebook-service";

const reply = vi.hoisted(() => vi.fn());
vi.mock("@/lib/api/api-client", () => ({
  requestApi: async (
    path: string,
    schema: ZodType,
    _signal: unknown,
    options: unknown,
  ) => {
    const parsed = schema.safeParse(reply(path, options));
    if (!parsed.success) throw new Error("Malformed response");
    return parsed.data;
  },
}));

const entry = {
  word: "mẹ",
  normalized_word: "mẹ",
  grade_band: "GRADE_1_2",
  definition_vi: "Mẹ là người sinh ra hoặc nuôi lớn con.",
  example_sentence_vi: "Mẹ cùng em đọc sách.",
  spoken_tts_text: "Mẹ cùng em đọc sách.",
  source_provider: "TEST",
};

describe("VocabularyNotebookService", () => {
  beforeEach(() => reply.mockReset());

  it.each([false, undefined, null])(
    "keeps an unconfirmed verdict (%s) distinct from a malformed payload",
    async (flag) => {
      const service = createVocabularyNotebookService();
      reply.mockReturnValueOnce({
        ...entry,
        ...(flag === undefined ? {} : { safety_checked: flag }),
      });
      await expect(
        service.explainWord("student", { word: "mẹ" }),
      ).rejects.toThrow("GLOSSARY_NOT_VERIFIED");
      expect(reply).toHaveBeenCalledTimes(1);
      reply.mockReturnValueOnce({ ...entry, safety_checked: true });
      await expect(
        service.explainWord("student", { word: "mẹ" }),
      ).resolves.toMatchObject(entry);
    },
  );

  it.each(["true", 1])(
    "does not coerce a non-boolean approval (%s)",
    async (flag) => {
      const service = createVocabularyNotebookService();
      reply.mockReturnValueOnce({ ...entry, safety_checked: flag });
      await expect(
        service.explainWord("student", { word: "mẹ" }),
      ).rejects.toThrow("Malformed response");
    },
  );

  it("omits private excerpts and marks the headword private on the wire", async () => {
    reply.mockReturnValueOnce({ ...entry, safety_checked: true });
    await createVocabularyNotebookService().explainWord("student", {
      word: "mẹ",
      private_source: true,
      context_sentence: "Đoạn riêng của gia đình.",
    });
    expect(reply).toHaveBeenCalledWith(
      "/vocabulary/children/student/explain",
      expect.objectContaining({ body: { word: "mẹ", private_source: true } }),
    );
  });

  it("still validates the fields in an approved response", async () => {
    reply.mockReturnValueOnce({
      ...entry,
      safety_checked: true,
      definition_vi: null,
    });
    await expect(
      createVocabularyNotebookService().explainWord("student", { word: "mẹ" }),
    ).rejects.toThrow("Malformed response");
  });
});
