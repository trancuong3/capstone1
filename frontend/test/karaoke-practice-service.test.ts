import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createKaraokePracticeService } from "@/lib/api/karaoke-practice-service";
import { ServiceError } from "@/lib/api/service-error";
import { evaluateMusicalPerformance } from "@/lib/karaoke/musical-scoring";
import {
  lineId,
  previewDetail,
  songId,
  stamp,
  versionId,
} from "@/test/karaoke-fixtures";

vi.mock("@/lib/supabase/client", () => ({
  createBrowserSupabaseClient: () => ({
    auth: {
      initialize: async () => ({ error: null }),
      getSession: async () => ({
        data: { session: { access_token: "karaoke-practice-test" } },
        error: null,
      }),
    },
  }),
}));
vi.mock("@/lib/supabase/config", () => ({
  getApiBaseUrl: () => "http://127.0.0.1:8000",
}));

const fetchMock = vi.fn<typeof fetch>();
beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("karaoke practice API", () => {
  it("rejects musical timing from the newer version even when the server ignores the expected version", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    fetchMock.mockResolvedValueOnce(
      Response.json({
        song_id: songId,
        song_version_id: lineId,
        bpm: 100,
        audio_type: "UNKNOWN",
        has_pitch_contour: false,
        has_beat_grid: false,
        source_method: "LYRICS_TIMING",
        beat_grid_ms: [],
        pitch_contour: [],
      }),
    );

    await expect(
      createKaraokePracticeService().getMusicalProfile(
        songId,
        undefined,
        versionId,
      ),
    ).rejects.toBeInstanceOf(ServiceError);
    expect(
      new URL(String(fetchMock.mock.calls[0]?.[0])).searchParams.get(
        "expected_version_id",
      ),
    ).toBe(versionId);
  });

  it("reuses the caller's attempt ID and exposes a response that could not be stored", async () => {
    const bodies: unknown[] = [];
    fetchMock.mockImplementation(async (_, init) => {
      const { attempt_id: attemptId, ...body } = JSON.parse(String(init?.body));
      bodies.push(attemptId);
      return Response.json(
        {
          ...body,
          id: lineId,
          created_at: stamp,
          persisted: false,
          storage_notice: "KARAOKE_PRACTICE_STORAGE_UNAVAILABLE",
        },
        { status: 201 },
      );
    });
    const service = createKaraokePracticeService();
    const payload = {
      childId: lineId,
      songId,
      songVersionId: versionId,
      attemptId: lineId,
      practiceMode: "FULL_SONG",
      playbackRate: 1,
      headphoneMode: false,
      evaluation: evaluateMusicalPerformance({
        lyrics: previewDetail().lyrics,
      }),
    } as const;

    for (let request = 0; request < 2; request += 1) {
      const response = await service.savePracticeSession(payload);
      expect(response.persisted).toBe(false);
      expect(response.storage_notice).toBe(
        "KARAOKE_PRACTICE_STORAGE_UNAVAILABLE",
      );
    }
    expect(bodies).toEqual([lineId, lineId]);
  });
});
