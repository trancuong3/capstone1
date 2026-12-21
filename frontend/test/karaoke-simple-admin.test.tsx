import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import NewKaraokePage from "@/app/admin/(protected)/karaoke/new/page";
import { KaraokeLibraryScreen } from "@/components/admin/karaoke/karaoke-library-screen";
import { KaraokeSimpleUploadScreen } from "@/components/admin/karaoke/karaoke-simple-upload-screen";
import { KaraokeWorkspaceScreen } from "@/components/admin/karaoke/karaoke-workspace-screen";
import {
  SyllableTimingEditor,
  type TimingControls,
} from "@/components/admin/karaoke/syllable-timing-editor";
import { KaraokeServicesProvider } from "@/components/karaoke/karaoke-services-provider";
import type {
  KaraokeSimpleImportService,
  SimpleImportResult,
  SimpleProcessingStatus,
} from "@/lib/api/karaoke-simple-import-service";
import { ServiceError } from "@/lib/api/service-error";
import { transcribeKaraokeOnDevice } from "@/lib/karaoke/local-lyrics";
import { withLocalReviewHints } from "@/lib/karaoke/local-review";
import {
  classifyAudioBuffer,
  cleanFilenameToTitle,
  type AudioBufferLike,
  type AudioClassificationResult,
} from "@/lib/karaoke/audio-type-classifier";
import {
  lineId,
  previewDetail,
  songDetail,
  songId,
  syllableLyrics,
  versionId,
} from "@/test/karaoke-fixtures";
import { makeWizardFixture } from "@/test/karaoke-wizard-fixture";

const { push, replace } = vi.hoisted(() => ({
  push: vi.fn(),
  replace: vi.fn(),
}));
vi.mock("@/lib/i18n/server", () => ({ getServerAdminI18n: vi.fn() }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push, replace }) }));
vi.mock("@/lib/karaoke/local-lyrics", () => ({
  transcribeKaraokeOnDevice: vi.fn(),
}));

function makeBuffer(
  sampleRate: number,
  channels: Float32Array[],
): AudioBufferLike {
  const length = channels[0].length;
  return {
    sampleRate,
    length,
    duration: length / sampleRate,
    numberOfChannels: channels.length,
    getChannelData: (ch: number) => channels[ch],
  };
}

function makeStereoVocalBuffer(
  seconds = 4,
  sampleRate = 16000,
): AudioBufferLike {
  const len = Math.floor(seconds * sampleRate);
  const left = new Float32Array(len);
  const right = new Float32Array(len);
  for (let i = 0; i < len; i++) {
    const t = i / sampleRate;
    // Syllabic 4 Hz amplitude envelope + centered harmonic singing (360 Hz, 720 Hz, 1080 Hz).
    const syllabic = 0.5 + 0.5 * Math.sin(2 * Math.PI * 4 * t);
    const vocal =
      syllabic *
      (0.55 * Math.sin(2 * Math.PI * 360 * t) +
        0.28 * Math.sin(2 * Math.PI * 720 * t) +
        0.15 * Math.sin(2 * Math.PI * 1080 * t));
    // Soft wide stereo bass accompaniment (110 Hz anti-phase).
    const backing = 0.14 * Math.sin(2 * Math.PI * 110 * t);
    left[i] = vocal + backing;
    right[i] = vocal - backing;
  }
  return makeBuffer(sampleRate, [left, right]);
}

function makeStereoInstrumentalBuffer(
  seconds = 4,
  sampleRate = 16000,
): AudioBufferLike {
  const len = Math.floor(seconds * sampleRate);
  const left = new Float32Array(len);
  const right = new Float32Array(len);
  for (let i = 0; i < len; i++) {
    const t = i / sampleRate;
    // Wide stereo accompaniment + steady low bass (no centered modulated singing).
    const bass = 0.5 * Math.sin(2 * Math.PI * 110 * t);
    const wideMid = 0.35 * Math.sin(2 * Math.PI * 520 * t);
    const hiShimmer = 0.2 * Math.sin(2 * Math.PI * 4800 * t);
    left[i] = bass + wideMid + hiShimmer;
    right[i] = bass - wideMid - hiShimmer;
  }
  return makeBuffer(sampleRate, [left, right]);
}

function makeMonoVocalBuffer(seconds = 4, sampleRate = 16000): AudioBufferLike {
  const len = Math.floor(seconds * sampleRate);
  const mono = new Float32Array(len);
  for (let i = 0; i < len; i++) {
    const t = i / sampleRate;
    const syllabic = 0.5 + 0.5 * Math.sin(2 * Math.PI * 3.8 * t);
    mono[i] =
      syllabic *
      (0.6 * Math.sin(2 * Math.PI * 420 * t) +
        0.3 * Math.sin(2 * Math.PI * 840 * t));
  }
  return makeBuffer(sampleRate, [mono]);
}

function makeMonoInstrumentalBuffer(
  seconds = 4,
  sampleRate = 16000,
): AudioBufferLike {
  const len = Math.floor(seconds * sampleRate);
  const mono = new Float32Array(len);
  for (let i = 0; i < len; i++) {
    const t = i / sampleRate;
    // Steady low-frequency bass/organ chord outside vocal formants.
    mono[i] =
      0.5 * Math.sin(2 * Math.PI * 100 * t) +
      0.4 * Math.sin(2 * Math.PI * 190 * t);
  }
  return makeBuffer(sampleRate, [mono]);
}

function makeRhythmic120BpmBuffer(
  seconds = 6,
  sampleRate = 16000,
): AudioBufferLike {
  const len = Math.floor(seconds * sampleRate);
  const mono = new Float32Array(len);
  const beatSamples = Math.round(sampleRate * 0.5); // 120 BPM = 0.5s/beat
  for (let i = 0; i < len; i++) {
    const posInBeat = i % beatSamples;
    const env = Math.exp(-posInBeat / (sampleRate * 0.04));
    mono[i] = 0.8 * env * Math.sin((2 * Math.PI * 140 * i) / sampleRate);
  }
  return makeBuffer(sampleRate, [mono]);
}

function makeSimpleImportResult(
  overrides: Partial<SimpleImportResult> = {},
): SimpleImportResult {
  const detail = songDetail();
  detail.revision = 2;
  detail.draft!.title = "Cháu lên ba";
  detail.draft!.author = "Phạm Tuyên";
  detail.draft!.has_cover = true;
  detail.draft!.source_note = "";
  detail.draft!.usage_note = "";
  detail.draft!.lyrics = syllableLyrics();

  return {
    song_id: songId,
    version_id: versionId,
    revision: 2,
    title: "Cháu lên ba",
    author: "Phạm Tuyên",
    duration_ms: 20000,
    has_cover: true,
    audio_type: "VOCAL_FULL",
    bpm: 118,
    lyrics_source: "GROQ_WHISPER",
    lyrics_line_count: 1,
    flagged_lines: [
      {
        line_id: lineId,
        line_index: 0,
        text: detail.draft!.lyrics.lines[0].text,
        flag: "NEEDS_REVIEW",
        reason: "Độ tin cậy nhận diện thấp (avg_logprob=-0.75).",
        avg_logprob: -0.75,
        no_speech_prob: 0.08,
      },
    ],
    requires_lyrics_input: false,
    guidance_vi: "Đã tự nhận diện 1 dòng lời bằng Groq Whisper.",
    ready_to_publish: false,
    missing_checks: [
      "SOURCE_REQUIRED",
      "USAGE_REQUIRED",
      "RIGHTS_CONFIRMATION_REQUIRED",
      "CHILD_SAFE_CONFIRMATION_REQUIRED",
    ],
    lifecycle_state: "UPLOADED",
    worker_online: false,
    processing_queued: false,
    processing_job_id: null,
    processing_notice: null,
    song: detail,
    ...overrides,
  };
}

function makeSimpleProcessingStatus(
  overrides: Partial<SimpleProcessingStatus> = {},
): SimpleProcessingStatus {
  const detail = songDetail();
  detail.revision = 3;
  detail.draft!.lyrics = syllableLyrics();
  return {
    song_id: songId,
    draft_version_id: versionId,
    revision: 3,
    lifecycle_state: "READY_FOR_REVIEW",
    worker_online: true,
    processing_enabled: true,
    processing_configured: true,
    job_id: "55555555-5555-4555-8555-555555555555",
    job_status: "READY",
    job_stage: "COMPLETE",
    can_apply: true,
    review_required: false,
    reviewed: false,
    has_beat_grid: true,
    has_pitch_contour: true,
    bpm: 120,
    safe_error_code: null,
    retry_policy: null,
    quality_flags: [],
    guidance_vi: "Đã xử lý nền xong. Bạn có thể áp dụng kết quả vào bản nháp.",
    song: detail,
    ...overrides,
  };
}

function makeMockSimpleService(
  importResult: SimpleImportResult = makeSimpleImportResult(),
) {
  const published = songDetail();
  published.status = "PUBLISHED";
  published.revision = 4;
  published.published = { ...published.draft!, state: "PUBLISHED" };
  published.draft = null;

  return {
    simpleImport: vi.fn().mockResolvedValue(importResult),
    startSimpleProcessing: vi.fn().mockResolvedValue(
      makeSimpleProcessingStatus({
        lifecycle_state: "QUEUED",
        can_apply: false,
      }),
    ),
    getSimpleProcessingStatus: vi
      .fn()
      .mockResolvedValue(makeSimpleProcessingStatus()),
    applySimpleProcessing: vi.fn().mockResolvedValue(
      makeSimpleProcessingStatus({
        can_apply: false,
        review_required: true,
        reviewed: false,
      }),
    ),
    simplePublish: vi.fn().mockResolvedValue(published),
  } satisfies KaraokeSimpleImportService;
}

const vocalClassification: AudioClassificationResult = {
  audioType: "VOCAL_FULL",
  estimatedBpm: 118,
  confidence: 0.88,
  guidanceVi: "Phát hiện bài hát có giọng hát.",
  metrics: {
    midSideRatio: 3.1,
    vocalBandRatio: 0.72,
    modulationDepth: 0.45,
    voicedFrameRatio: 0.75,
    isStereo: true,
  },
};

beforeEach(() => {
  vi.mocked(transcribeKaraokeOnDevice).mockReset().mockResolvedValue(null);
  push.mockReset();
  replace.mockReset();
  vi.spyOn(window, "confirm").mockReturnValue(true);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("audio-type-classifier deterministic DSP", () => {
  it("finds a sung opening even when the middle and ending are instrumental", () => {
    const base = makeStereoInstrumentalBuffer(90);
    const sung = makeStereoVocalBuffer(15);
    for (let channel = 0; channel < base.numberOfChannels; channel++) {
      base.getChannelData(channel).set(sung.getChannelData(channel));
    }
    expect(classifyAudioBuffer(base).audioType).toBe("VOCAL_FULL");
  });
  it("classifies stereo vocal vs stereo instrumental buffers accurately", () => {
    const vocal = classifyAudioBuffer(makeStereoVocalBuffer());
    expect(vocal.audioType).toBe("VOCAL_FULL");
    expect(vocal.confidence).toBeGreaterThanOrEqual(0.56);
    expect(vocal.metrics.midSideRatio).toBeGreaterThan(1.5);
    expect(vocal.guidanceVi).toContain("giọng hát");

    const instrumental = classifyAudioBuffer(makeStereoInstrumentalBuffer());
    expect(instrumental.audioType).toBe("INSTRUMENTAL_ONLY");
    expect(instrumental.confidence).toBeGreaterThanOrEqual(0.56);
    expect(instrumental.guidanceVi).toContain("Instrumental");
  });

  it("classifies mono vocal vs mono instrumental and handles silence & BPM", () => {
    const monoVocal = classifyAudioBuffer(makeMonoVocalBuffer());
    expect(monoVocal.audioType).toBe("VOCAL_FULL");

    const monoInst = classifyAudioBuffer(makeMonoInstrumentalBuffer());
    expect(monoInst.audioType).toBe("INSTRUMENTAL_ONLY");

    const silent = classifyAudioBuffer(
      makeBuffer(16000, [new Float32Array(32000)]),
    );
    expect(silent.audioType).toBe("UNKNOWN");

    const beat = classifyAudioBuffer(makeRhythmic120BpmBuffer());
    expect(beat.estimatedBpm).not.toBeNull();
    expect(Math.abs((beat.estimatedBpm ?? 0) - 120)).toBeLessThanOrEqual(10);
  });

  it("cleans track numbers and noise tags from uploaded MP3 filenames", () => {
    expect(
      cleanFilenameToTitle("01_Chau_Len_Ba_(Official_Audio)_[320kbps].mp3"),
    ).toBe("Chau Len Ba");
  });
});

function stubLocalAudio(url: string) {
  vi.stubGlobal(
    "URL",
    class extends URL {
      static createObjectURL() {
        return url;
      }
      static revokeObjectURL = vi.fn();
    },
  );
}

function mountQuickImport(result = makeSimpleImportResult()) {
  const { service } = makeWizardFixture();
  service.preview.mockResolvedValue(previewDetail());
  const simpleService = makeMockSimpleService(result);
  const classifier = vi.fn().mockResolvedValue(vocalClassification);
  render(
    <KaraokeServicesProvider service={service}>
      <KaraokeSimpleUploadScreen
        simpleService={simpleService}
        classifier={classifier}
      />
    </KaraokeServicesProvider>,
  );
  return {
    service,
    simpleService,
    classifier,
    picker: screen.getByLabelText("Chọn file nhạc MP3"),
  };
}

function emptyUpload(): SimpleImportResult {
  const result = makeSimpleImportResult({
    lyrics_source: "NONE",
    lyrics_line_count: 0,
    requires_lyrics_input: true,
    browser_transcription_allowed: true,
    flagged_lines: [],
  });
  result.song.draft!.lyrics = { format_version: 1, lines: [] };
  return result;
}
function listenToPreview() {
  const track = document.querySelector<HTMLAudioElement>("audio[controls]")!;
  track.currentTime = 1.3;
  fireEvent.playing(track);
  fireEvent.timeUpdate(track);
}

describe("Quick karaoke entry points", () => {
  it("restores only line IDs for this saved version and never treats browser hints as approval", () => {
    const current = makeSimpleImportResult({ flagged_lines: [] });
    const line = current.song.draft!.lyrics.lines[0];
    line.timing_basis = "estimated";
    const warnings = withLocalReviewHints(current, "Nghe lại", [
      line.id,
      line.id,
      crypto.randomUUID(),
    ]);
    expect(warnings).toEqual([
      expect.objectContaining({
        line_id: line.id,
        flag: "NEEDS_REVIEW",
        reason: "Nghe lại",
      }),
    ]);
    const stored = sessionStorage.getItem("viread.karaoke.review.v1");
    expect(stored).toContain(line.id);
    expect(stored).not.toContain(line.text);
    expect(stored).not.toContain(current.title);
    expect(withLocalReviewHints(current, "Nghe lại")).toEqual(warnings);
    expect(
      withLocalReviewHints(
        { ...current, flagged_lines: warnings },
        "Duplicate",
      ),
    ).toEqual(warnings);
    const newer = structuredClone(current);
    newer.revision++;
    newer.song.revision++;
    expect(withLocalReviewHints(newer, "Không hiện")).toEqual([]);
    const other = structuredClone(current);
    other.version_id = crypto.randomUUID();
    other.song.draft!.id = other.version_id;
    expect(withLocalReviewHints(other, "Không hiện")).toEqual([]);
    expect(current.flagged_lines).toEqual([]);
    sessionStorage.setItem("viread.karaoke.review.v1", "invalid");
    expect(withLocalReviewHints(current, "Nghe lại")).toEqual([]);
    sessionStorage.removeItem("viread.karaoke.review.v1");
  });
  it("offers the next uncertain line after the current clip, without extra form steps or approval", async () => {
    const result = emptyUpload();
    const { picker, service, simpleService } = mountQuickImport(result);
    const saved = structuredClone(result.song);
    saved.revision++;
    const lyrics = syllableLyrics();
    const first = lyrics.lines[0];
    first.timing_basis = "estimated";
    for (let i = 1; i <= 2; i++)
      lyrics.lines.push({
        ...first,
        id: crypto.randomUUID(),
        start_ms: first.start_ms! + 3000 * i,
        end_ms: first.end_ms! + 3000 * i,
        syllables: first.syllables!.map((s) => ({
          ...s,
          id: crypto.randomUUID(),
          start_ms: s.start_ms! + 3000 * i,
          end_ms: s.end_ms! + 3000 * i,
        })),
      });
    saved.draft!.lyrics = lyrics;
    vi.mocked(transcribeKaraokeOnDevice).mockImplementationOnce(
      async (_file, opts) => {
        opts.onReviewLines?.([lyrics.lines[1].id, lyrics.lines[2].id]);
        return lyrics;
      },
    );
    service.save.mockResolvedValueOnce(saved);
    vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue(undefined);
    vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
    fireEvent.change(picker, {
      target: { files: [new File(["voice"], "Kiểm tra.mp3")] },
    });
    const button = await screen.findByRole("button", {
      name: "Nghe câu 2 cần kiểm tra",
    });
    const player = screen.getByLabelText(
      "Nghe thử bài hát",
    ) as HTMLAudioElement;
    expect(
      screen.getByText("Chỉnh sửa nếu cần").closest("details"),
    ).not.toHaveAttribute("open");
    fireEvent.click(button);
    expect(player.currentTime).toBe(4);
    fireEvent.playing(player);
    player.currentTime = 7.01;
    fireEvent.timeUpdate(player);
    fireEvent.click(
      screen.getByRole("button", { name: "Nghe câu 3 cần kiểm tra" }),
    );
    expect(player.currentTime).toBe(7);
    fireEvent.playing(player);
    player.currentTime = 10.01;
    fireEvent.timeUpdate(player);
    expect(
      screen.getByRole("button", { name: "Nghe câu 2 cần kiểm tra" }),
    ).toBeEnabled();
    expect(simpleService.simplePublish).not.toHaveBeenCalled();
    expect(service.save).toHaveBeenCalledTimes(1);
  });
  it("automatically saves lyrics on a single MP3 when server processing cannot find them", async () => {
    const result = emptyUpload();
    const { picker, service, simpleService } = mountQuickImport(result);
    const file = new File(["voice"], "Có giọng.mp3", { type: "audio/mpeg" });
    const pending = Promise.withResolvers<ReturnType<typeof syllableLyrics>>();
    vi.mocked(transcribeKaraokeOnDevice).mockReturnValueOnce(pending.promise);
    const saved = structuredClone(result.song);
    saved.revision++;
    saved.draft!.lyrics = syllableLyrics();
    saved.draft!.lyrics.lines[0].timing_basis = "estimated";
    service.save.mockResolvedValueOnce(saved);
    fireEvent.change(picker, { target: { files: [file] } });
    await waitFor(() =>
      expect(transcribeKaraokeOnDevice).toHaveBeenCalledExactlyOnceWith(
        file,
        expect.objectContaining({
          durationMs: result.duration_ms,
          signal: expect.any(AbortSignal),
        }),
      ),
    );
    expect(screen.queryByLabelText("Dán lời bài hát hoặc .lrc")).toBeNull();
    expect(screen.queryByTestId("simple-pipeline-card")).toBeNull();
    await act(async () => pending.resolve(saved.draft!.lyrics));
    await screen.findByText(/Mốc thời gian ước tính/);
    expect(service.save).toHaveBeenCalledExactlyOnceWith(
      songId,
      expect.objectContaining({
        expected_revision: 2,
        draft_version_id: versionId,
        lyrics: saved.draft!.lyrics,
      }),
      expect.any(AbortSignal),
    );
    expect(simpleService.simpleImport).toHaveBeenCalledTimes(1);
    expect(simpleService.simplePublish).not.toHaveBeenCalled();
    const approve = screen.getByRole("button", {
      name: "Xác nhận và cho bé hát",
    });
    expect(approve).toBeDisabled();
    listenToPreview();
    fireEvent.click(approve);
    await screen.findByText("Đã xuất bản bài hát");
    expect(simpleService.simplePublish).toHaveBeenCalledWith(
      songId,
      expect.objectContaining({
        expected_revision: 3,
        lyrics: saved.draft!.lyrics,
        confirmed_listened: true,
        rights_confirmed: true,
        child_safe_confirmed: true,
      }),
      expect.any(AbortSignal),
    );
  });

  it.each(["allowed", "other draft", "revoked"])(
    "rechecks the upload receipt after a failed worker before on-device fallback (%s)",
    async (outcome) => {
      const previous = window.location.href;
      vi.useFakeTimers({ shouldAdvanceTime: true });
      try {
        const jobId = "55555555-5555-4555-8555-555555555555";
        const initial = {
          ...emptyUpload(),
          lifecycle_state: "QUEUED" as const,
          worker_online: true,
          processing_queued: true,
          processing_job_id: jobId,
          browser_transcription_allowed: false,
        };
        const after = {
          ...initial,
          processing_queued: false,
          lifecycle_state: "FAILED" as const,
          browser_transcription_allowed: outcome !== "revoked",
        };
        if (outcome === "other draft") after.version_id = jobId;
        const { service } = makeWizardFixture();
        service.preview.mockResolvedValue(previewDetail());
        const simpleService = {
          ...makeMockSimpleService(initial),
          resumeSimpleImport: vi.fn().mockResolvedValue(after),
        };
        simpleService.getSimpleProcessingStatus.mockResolvedValueOnce(
          makeSimpleProcessingStatus({
            job_id: jobId,
            job_status: "FAILED",
            lifecycle_state: "FAILED",
            revision: initial.revision,
            can_apply: false,
            song: initial.song,
          }),
        );
        render(
          <KaraokeServicesProvider service={service}>
            <KaraokeSimpleUploadScreen
              simpleService={simpleService}
              classifier={vi.fn().mockResolvedValue(vocalClassification)}
            />
          </KaraokeServicesProvider>,
        );
        const file = new File(["song"], "Một tệp.mp3");
        fireEvent.change(screen.getByLabelText("Chọn file nhạc MP3"), {
          target: { files: [file] },
        });
        await screen.findByTestId("simple-pipeline-card");
        expect(transcribeKaraokeOnDevice).not.toHaveBeenCalled();
        await act(async () => {
          await vi.advanceTimersByTimeAsync(3100);
        });
        expect(
          simpleService.resumeSimpleImport,
        ).toHaveBeenCalledExactlyOnceWith(
          simpleService.simpleImport.mock.calls[0][0].creation_request_id,
          expect.any(AbortSignal),
        );
        if (outcome === "allowed")
          await waitFor(() =>
            expect(transcribeKaraokeOnDevice).toHaveBeenCalledExactlyOnceWith(
              file,
              expect.any(Object),
            ),
          );
        else expect(transcribeKaraokeOnDevice).not.toHaveBeenCalled();
        expect(simpleService.simpleImport).toHaveBeenCalledTimes(1);
        expect(service.save).not.toHaveBeenCalled();
        expect(simpleService.simplePublish).not.toHaveBeenCalled();
      } finally {
        vi.useRealTimers();
        window.history.replaceState(null, "", previous);
      }
    },
  );
  it("retries the same file locally without a second upload and does not lose unsaved text", async () => {
    const { picker, simpleService } = mountQuickImport(emptyUpload());
    const file = new File(["sample"], "Tập hát.mp3");
    fireEvent.change(picker, { target: { files: [file] } });
    const retry = await screen.findByRole("button", {
      name: "Thử tách lời lại",
    });
    fireEvent.click(retry);
    await waitFor(() =>
      expect(transcribeKaraokeOnDevice).toHaveBeenCalledTimes(2),
    );
    expect(simpleService.simpleImport).toHaveBeenCalledTimes(1);
    const manual = await screen.findByLabelText("Dán lời bài hát hoặc .lrc");
    fireEvent.change(manual, { target: { value: "Lời còn đang sửa" } });
    expect(
      screen.queryByRole("button", { name: "Thử tách lời lại" }),
    ).toBeNull();
    expect(
      screen.queryByRole("button", { name: "Chọn MP3 có giọng hát" }),
    ).toBeNull();
    fireEvent.change(manual, { target: { value: "" } });
    const replaceButton = await screen.findByRole("button", {
      name: "Chọn MP3 có giọng hát",
    });
    const chooseFile = vi.spyOn(HTMLInputElement.prototype, "click");
    fireEvent.click(replaceButton);
    expect(chooseFile).toHaveBeenCalledTimes(1);
    const replacement = screen.getByLabelText("Chọn MP3 có giọng hát");
    expect(chooseFile.mock.contexts[0]).toBe(replacement);
    expect(replacement).toHaveAttribute("accept", ".mp3,audio/mpeg");
    fireEvent.change(replacement, { target: { files: [] } });
    expect(manual).toBeInTheDocument();
    fireEvent.change(replacement, {
      target: { files: [new File([], "Trống.mp3")] },
    });
    expect(await screen.findByText(/File MP3 đang rỗng/)).toBeInTheDocument();
    expect(manual).toBeInTheDocument();
    expect(simpleService.simpleImport).toHaveBeenCalledTimes(1);
    const other = new File(["vocal"], "Giọng rõ hơn.mp3");
    fireEvent.click(replaceButton);
    fireEvent.change(replacement, { target: { files: [other] } });
    await waitFor(() =>
      expect(simpleService.simpleImport).toHaveBeenCalledTimes(2),
    );
    expect(simpleService.simpleImport.mock.calls[1][0]).toMatchObject({
      audio: other,
      auto_transcribe: true,
      auto_publish: false,
      rights_confirmed: false,
      child_safe_confirmed: false,
    });
    expect(
      simpleService.simpleImport.mock.calls[1][0].lyrics_text,
    ).toBeUndefined();
    expect(simpleService.simplePublish).not.toHaveBeenCalled();
  });
  it.each([
    "same",
    "changed lyrics",
    "different audio",
    "different metadata",
    "missing reply",
  ])(
    "reconciles a lost device save against the exact stored draft (%s)",
    async (outcome) => {
      const result = emptyUpload();
      result.song.draft!.audio_sha256 = "a".repeat(64);
      const { service, simpleService, picker } = mountQuickImport(result);
      const parsed = syllableLyrics();
      parsed.lines[0].timing_basis = "estimated";
      vi.mocked(transcribeKaraokeOnDevice).mockResolvedValueOnce(parsed);
      service.save.mockRejectedValueOnce(new TypeError("lost response"));
      const current = structuredClone(result.song);
      current.revision++;
      current.draft!.lyrics = structuredClone(parsed);
      if (outcome === "changed lyrics")
        current.draft!.lyrics.lines[0].start_ms = 50;
      if (outcome === "different audio")
        current.draft!.audio_sha256 = "b".repeat(64);
      if (outcome === "different metadata")
        current.draft!.title = "Bài của người khác";
      if (outcome === "missing reply")
        service.get.mockRejectedValueOnce(new TypeError("offline"));
      else service.get.mockResolvedValueOnce(current);
      fireEvent.change(picker, {
        target: { files: [new File(["audio"], "song.mp3")] },
      });
      await waitFor(() =>
        expect(service.get).toHaveBeenCalledExactlyOnceWith(
          songId,
          expect.any(AbortSignal),
        ),
      );
      await screen.findByText(/Mốc thời gian ước tính/);
      expect(service.save).toHaveBeenCalledTimes(1);
      expect(simpleService.simpleImport).toHaveBeenCalledTimes(1);
      expect(simpleService.simplePublish).not.toHaveBeenCalled();
      expect(transcribeKaraokeOnDevice).toHaveBeenCalledTimes(1);
      const approve = screen.getByRole("button", {
        name: "Xác nhận và cho bé hát",
      });
      expect(approve).toBeDisabled();
      if (outcome === "same") {
        expect(screen.queryByRole("alert")).toBeNull();
        listenToPreview();
        fireEvent.click(approve);
        await waitFor(() =>
          expect(simpleService.simplePublish).toHaveBeenCalledWith(
            songId,
            expect.objectContaining({ expected_revision: 3, lyrics: parsed }),
            expect.any(AbortSignal),
          ),
        );
        expect(service.save).toHaveBeenCalledTimes(1);
      } else if (outcome === "missing reply") {
        expect(
          screen.getByText(/Lời vừa tách còn trên trang/),
        ).toBeInTheDocument();
      } else {
        expect(screen.getByText(/Bản lưu đã thay đổi/)).toBeInTheDocument();
        listenToPreview();
        expect(approve).toBeDisabled();
      }
    },
  );
  it("cancels on-device work and never replaces corrections with a late answer", async () => {
    const { picker, service } = mountQuickImport(emptyUpload());
    const pending = Promise.withResolvers<ReturnType<typeof syllableLyrics>>();
    vi.mocked(transcribeKaraokeOnDevice).mockReturnValueOnce(pending.promise);
    fireEvent.change(picker, {
      target: { files: [new File(["audio"], "Bé.mp3")] },
    });
    await waitFor(() =>
      expect(transcribeKaraokeOnDevice).toHaveBeenCalledTimes(1),
    );
    fireEvent.click(
      await screen.findByRole("button", { name: "Dừng và tự nhập lời" }),
    );
    const signal = vi.mocked(transcribeKaraokeOnDevice).mock.calls[0][1].signal;
    expect(signal.aborted).toBe(true);
    const manual = await screen.findByLabelText("Dán lời bài hát hoặc .lrc");
    fireEvent.change(manual, { target: { value: "Lời em chọn" } });
    await act(async () => pending.resolve(syllableLyrics()));
    expect(manual).toHaveValue("Lời em chọn");
    expect(service.save).not.toHaveBeenCalled();
  });

  it.each(["disabled", "instrumental", "queued", "already timed"])(
    "skips the local recognizer when %s",
    async (kind) => {
      const result =
        kind === "already timed"
          ? makeSimpleImportResult({ browser_transcription_allowed: true })
          : emptyUpload();
      if (kind === "disabled") result.browser_transcription_allowed = false;
      if (kind === "instrumental") result.audio_type = "INSTRUMENTAL_ONLY";
      if (kind === "queued") {
        result.pending_analysis = true;
        result.lifecycle_state = "QUEUED";
      }
      const { picker, service } = mountQuickImport(result);
      fireEvent.change(picker, {
        target: { files: [new File(["audio"], "Bé.mp3")] },
      });
      await screen.findByTestId("simple-pipeline-card");
      await waitFor(() => expect(service.preview).toHaveBeenCalled());
      expect(transcribeKaraokeOnDevice).not.toHaveBeenCalled();
      expect(service.save).not.toHaveBeenCalled();
    },
  );

  it("lets reviewers fix the heard line and replay it without hunting through all the lyrics", async () => {
    const result = makeSimpleImportResult({ flagged_lines: [] });
    const first = result.song.draft!.lyrics.lines[0];
    first.timing_basis = "estimated";
    result.song.draft!.lyrics.lines.push({
      id: "aaaaaaaa-cccc-4ccc-8ddd-eeeeeeeeeeee",
      text: "Câu thứ hai",
      start_ms: 4000,
      end_ms: 7000,
      timing_basis: "estimated",
      syllables: first.syllables!.map((unit, i) => ({
        ...unit,
        id: crypto.randomUUID(),
        text: ["Câu", "thứ", "hai"][i],
        start_ms: unit.start_ms! + 3000,
        end_ms: unit.end_ms! + 3000,
      })),
    });
    const { picker, simpleService } = mountQuickImport(result);
    const play = vi
      .spyOn(HTMLMediaElement.prototype, "play")
      .mockResolvedValue(undefined);
    const pause = vi
      .spyOn(HTMLMediaElement.prototype, "pause")
      .mockImplementation(() => {});
    fireEvent.change(picker, {
      target: { files: [new File(["song"], "Bé.mp3")] },
    });
    const approve = await screen.findByRole("button", {
      name: "Xác nhận và cho bé hát",
    });
    fireEvent.click(screen.getByRole("button", { name: "Nghe câu đầu" }));
    const audio = screen.getByLabelText("Nghe thử bài hát") as HTMLAudioElement;
    listenToPreview();
    audio.currentTime = 4.11;
    fireEvent.timeUpdate(audio);
    fireEvent.timeUpdate(audio);
    expect(pause).toHaveBeenCalled();
    const line = screen.getByRole("button", {
      name: "Sửa câu đang nghe: Bé hát, vui!",
    });
    fireEvent.click(line);
    const dialog = within(screen.getByRole("dialog"));
    const editor = dialog.getByRole("textbox");
    expect(editor).toHaveValue("Bé hát, vui!");
    fireEvent.change(editor, { target: { value: "Bé hát, hay!" } });
    fireEvent.click(dialog.getByRole("button", { name: "Hủy" }));
    expect(line).toHaveTextContent("Bé hát, vui!");
    expect(approve).toBeEnabled();
    fireEvent.click(line);
    const edit = within(screen.getByRole("dialog"));
    const replay = edit.getByRole("button", { name: "Áp dụng và nghe lại" });
    fireEvent.change(edit.getByRole("textbox"), { target: { value: "   " } });
    expect(replay).toBeDisabled();
    fireEvent.change(edit.getByRole("textbox"), {
      target: { value: "Bé hát, hay!" },
    });
    fireEvent.click(replay);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(audio.currentTime).toBe(1);
    expect(play).toHaveBeenCalledTimes(2);
    expect(line).toHaveTextContent("Bé hát, hay!");
    expect(approve).toBeDisabled();
    expect(simpleService.simplePublish).not.toHaveBeenCalled();
    listenToPreview();
    expect(approve).toBeEnabled();
    fireEvent.click(approve);
    await screen.findByText("Đã xuất bản bài hát");
    const sent = simpleService.simplePublish.mock.calls[0][1].lyrics;
    expect(sent.lines[0]).toMatchObject({
      timing_basis: "estimated",
      text: "Bé hát, hay!",
      start_ms: 1000,
      end_ms: 4000,
    });
    expect(sent.lines[0].syllables[2].start_ms).toBe(2600);
    expect(sent.lines[1]).toEqual(result.song.draft!.lyrics.lines[1]);
  });

  it("displays the active line and requires playback again after a correction without losing word times", async () => {
    const { picker, simpleService } = mountQuickImport();
    fireEvent.change(picker, {
      target: { files: [new File(["audio"], "Bé.mp3")] },
    });
    const approve = await screen.findByRole("button", {
      name: "Xác nhận và cho bé hát",
    });
    expect(screen.queryByRole("checkbox")).toBeNull();
    expect(approve).toBeDisabled();
    expect(
      screen.getByLabelText("Tên bài hát").closest("details"),
    ).not.toHaveAttribute("open");
    expect(
      screen.getByLabelText("Nguồn nhạc và lời").closest("details"),
    ).not.toHaveAttribute("open");
    listenToPreview();
    expect(screen.getByTestId("quick-lyric-preview")).toHaveTextContent(
      "Bé hát, vui!",
    );
    expect(approve).toBeEnabled();
    fireEvent.change(screen.getByLabelText("Lời dòng 1"), {
      target: { value: "Bé hát, hay!" },
    });
    expect(approve).toBeDisabled();
    listenToPreview();
    fireEvent.click(approve);
    await screen.findByText("Đã xuất bản bài hát");
    expect(
      simpleService.simplePublish.mock.calls[0][1].lyrics.lines[0].syllables[2],
    ).toMatchObject({
      text: "hay!",
      start_ms: syllableLyrics().lines[0].syllables![2].start_ms,
    });
  });
  it.each<
    [Awaited<Parameters<typeof NewKaraokePage>[0]["searchParams"]>, boolean]
  >([
    [{}, false],
    [{ mode: "simple" }, false],
    [{ mode: "advanced" }, true],
    [
      { mode: "advanced", upload: "114ef671-78e2-44e3-88ad-421ec405bcd1" },
      false,
    ],
    [{ mode: ["advanced", "simple"] }, false],
  ])("resolves the real song creation route %o", async (params, advanced) => {
    const page = await NewKaraokePage({
      searchParams: Promise.resolve(params),
    });
    expect(page.type).toBe(KaraokeWorkspaceScreen);
    expect(page.props.advanced).toBe(advanced);
  });

  it("accepts a single MP3 immediately even while optional separation capabilities are loading", async () => {
    const { service } = makeWizardFixture();
    service.getProcessingCapabilities.mockImplementation(
      () => new Promise(() => {}),
    );
    const simpleService = makeMockSimpleService();
    render(
      <KaraokeServicesProvider service={service}>
        <KaraokeWorkspaceScreen simpleService={simpleService} />
      </KaraokeServicesProvider>,
    );
    const picker = screen.getByLabelText("Chọn file nhạc MP3");
    expect(picker).toBeEnabled();
    fireEvent.change(picker, {
      target: { files: [new File(["voice"], "Bé.mp3")] },
    });
    await screen.findByRole("heading", { name: "Nghe thử cùng lời" });
    expect(simpleService.simpleImport).toHaveBeenCalledTimes(1);
    expect(service.create).not.toHaveBeenCalled();
  });

  it("opens quick import from either library action without first creating a draft", async () => {
    const { service } = makeWizardFixture();
    const list = vi
      .fn()
      .mockResolvedValue({ items: [], total: 0, limit: 12, offset: 0 });
    render(
      <KaraokeServicesProvider service={{ ...service, list }}>
        <KaraokeLibraryScreen />
      </KaraokeServicesProvider>,
    );
    await screen.findByText("Chưa có bài hát nào");
    const actions = screen.getAllByRole("link", { name: "Thêm nhanh MP3" });
    expect(actions).toHaveLength(2);
    for (const link of actions)
      expect(link).toHaveAttribute("href", "/admin/karaoke/new");
    expect(service.create).not.toHaveBeenCalled();
  });

  it.each(["lrc", "txt"])(
    "imports one MP3 and its %s together, with the lyrics selected first",
    async (ext) => {
      const { simpleService, picker } = mountQuickImport();
      expect(picker).toHaveAttribute("multiple");
      const raw =
        ext === "lrc"
          ? "[00:00.54]Bé hát\n[00:03.125]Bé vui"
          : "Bé hát\nBé vui";
      const file = new File([raw], "Bé." + ext.toUpperCase(), {
        type: "text/plain",
      });
      const audio = new File(["audio"], "Bé.MP3", { type: "audio/mpeg" });
      if (ext === "lrc")
        fireEvent.drop(picker, { dataTransfer: { files: [file, audio] } });
      else fireEvent.change(picker, { target: { files: [file, audio] } });
      await screen.findByRole("heading", { name: "Nghe thử cùng lời" });
      expect(simpleService.simpleImport).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          audio,
          lyrics_text: raw,
          rights_confirmed: false,
          child_safe_confirmed: false,
          auto_publish: false,
        }),
        expect.any(AbortSignal),
      );
      expect(simpleService.simplePublish).not.toHaveBeenCalled();
      expect(
        screen.getByLabelText("Tên bài hát").closest("details"),
      ).not.toHaveAttribute("open");
      expect(
        screen.getByLabelText("Từ lớp").closest("details"),
      ).not.toHaveAttribute("open");
    },
  );

  it.each([
    ["two tracks", [new File(["1"], "one.mp3"), new File(["2"], "two.mp3")]],
    [
      "two lyric files",
      [
        new File(["1"], "one.mp3"),
        new File(["2"], "two.txt"),
        new File(["3"], "three.txt"),
      ],
    ],
    [
      "unknown attachment",
      [new File(["1"], "one.mp3"), new File(["2"], "image.jpg")],
    ],
    [
      "bad timestamps",
      [new File(["1"], "one.mp3"), new File(["[00:99]Oops"], "one.lrc")],
    ],
    ["empty lyrics", [new File(["1"], "one.mp3"), new File(["  "], "one.txt")]],
    [
      "too large",
      [
        new File(["1"], "one.mp3"),
        new File(["a".repeat(256 * 1024 + 1)], "one.txt"),
      ],
    ],
  ] as const)("rejects %s before sending any audio", async (_, files) => {
    const { simpleService, picker, classifier } = mountQuickImport();
    fireEvent.change(picker, { target: { files } });
    await screen.findByRole("alert");
    expect(classifier).not.toHaveBeenCalled();
    expect(simpleService.simpleImport).not.toHaveBeenCalled();
  });

  it("applies a timed lyrics file to an empty draft in one selection and preserves offsets when publishing", async () => {
    const result = makeSimpleImportResult({
      lyrics_source: "NONE",
      flagged_lines: [],
      requires_lyrics_input: true,
      lyrics_line_count: 0,
    });
    result.song.draft!.lyrics = { format_version: 1, lines: [] };
    const { simpleService, picker } = mountQuickImport(result);
    fireEvent.change(picker, {
      target: { files: [new File(["mp3"], "instrumental.mp3")] },
    });
    const file = await screen.findByLabelText("Chọn file lời bổ sung");
    fireEvent.change(file, {
      target: {
        files: [
          new File(
            ["[offset:50]\n[00:00.050]Bé hát\n[00:03.125]Bé vui"],
            "demo.lrc",
          ),
        ],
      },
    });
    await screen.findByText(/Đã áp dụng 2 dòng/);
    const publish = screen.getByRole("button", {
      name: "Xác nhận và cho bé hát",
    });
    expect(publish).toBeDisabled();
    listenToPreview();
    fireEvent.click(publish);
    await screen.findByText("Đã xuất bản bài hát");
    expect(simpleService.simplePublish).toHaveBeenCalledExactlyOnceWith(
      songId,
      expect.objectContaining({
        lyrics: expect.objectContaining({
          lines: [
            expect.objectContaining({
              text: "Bé hát",
              start_ms: 100,
              end_ms: 3175,
            }),
            expect.objectContaining({
              text: "Bé vui",
              start_ms: 3175,
              end_ms: 20000,
            }),
          ],
        }),
      }),
      expect.any(AbortSignal),
    );
  });

  it("keeps the original upload key and lyrics when retrying a lost response", async () => {
    const { service } = makeWizardFixture();
    const result = makeSimpleImportResult();
    const simpleService = {
      ...makeMockSimpleService(result),
      resumeSimpleImport: vi.fn().mockRejectedValue(
        new ServiceError({
          status: 404,
          code: "RESOURCE_NOT_FOUND",
          retryable: false,
          request_id: "",
          message: "missing receipt",
        }),
      ),
    };
    simpleService.simpleImport.mockRejectedValueOnce(new TypeError("Offline"));
    const previous = window.location.href;
    try {
      render(
        <KaraokeServicesProvider service={service}>
          <KaraokeSimpleUploadScreen
            simpleService={simpleService}
            classifier={vi.fn().mockResolvedValue(vocalClassification)}
          />
        </KaraokeServicesProvider>,
      );
      const picker = screen.getByLabelText("Chọn file nhạc MP3");
      const audio = new File(["mp3"], "song.mp3");
      const lyrics = new File(["[00:02.00]Bé vui"], "song.lrc");
      fireEvent.change(picker, { target: { files: [audio, lyrics] } });
      await waitFor(() =>
        expect(simpleService.resumeSimpleImport).toHaveBeenCalledTimes(1),
      );
      fireEvent.click(
        await screen.findByRole("button", { name: "Thử tải lại MP3" }),
      );
      await screen.findByRole("heading", { name: "Nghe thử cùng lời" });
      expect(simpleService.simpleImport).toHaveBeenCalledTimes(2);
      const [first, second] = simpleService.simpleImport.mock.calls;
      expect(first[0].creation_request_id).toMatch(/^[a-f0-9-]{36}$/);
      expect(second[0]).toEqual(first[0]);
      expect(second[0].lyrics_text).toBe("[00:02.00]Bé vui");
      expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    } finally {
      window.history.replaceState(null, "", previous);
    }
  });

  it("does not carry a rejected song's sidecar into the next song", async () => {
    const { simpleService, picker } = mountQuickImport();
    simpleService.simpleImport.mockRejectedValueOnce(
      new ServiceError({
        code: "INVALID_UPLOAD",
        status: 422,
        request_id: "",
        message: "invalid track",
        retryable: false,
      }),
    );
    fireEvent.change(picker, {
      target: {
        files: [
          new File(["old"], "old.mp3"),
          new File(["[00:01.00]Lời cũ"], "old.lrc"),
        ],
      },
    });
    await screen.findByRole("alert");
    const replacement = new File(["new"], "new.mp3");
    fireEvent.change(picker, { target: { files: [replacement] } });
    await screen.findByRole("heading", { name: "Nghe thử cùng lời" });
    expect(simpleService.simpleImport).toHaveBeenLastCalledWith(
      expect.objectContaining({ audio: replacement, lyrics_text: undefined }),
      expect.any(AbortSignal),
    );
  });

  it("requires another listening review after timing starts and keeps the current draft on a double publish", async () => {
    const { simpleService, picker } = mountQuickImport();
    const pending = Promise.withResolvers<ReturnType<typeof songDetail>>();
    simpleService.simplePublish.mockReturnValueOnce(pending.promise);
    fireEvent.change(picker, {
      target: { files: [new File(["song"], "song.mp3")] },
    });
    await screen.findByRole("heading", { name: "Nghe thử cùng lời" });
    listenToPreview();
    const publish = screen.getByRole("button", {
      name: "Xác nhận và cho bé hát",
    });
    expect(publish).toBeEnabled();
    fireEvent.click(screen.getByText("Chỉnh sửa nếu cần"));
    fireEvent.click(screen.getByText(/Căn nhịp 1 lượt bằng phím Space/));
    fireEvent.click(
      screen.getByRole("button", { name: "Căn nhịp nhanh bằng phím Space" }),
    );
    expect(publish).toBeDisabled();
    fireEvent.click(
      screen.getByRole("button", { name: "Đóng chế độ gõ nhịp" }),
    );
    expect(publish).toBeDisabled();
    listenToPreview();
    fireEvent.click(publish);
    fireEvent.click(publish);
    expect(simpleService.simplePublish).toHaveBeenCalledTimes(1);
    await act(async () => pending.reject(new Error("Lost connection")));
    await screen.findByRole("alert");
    expect(screen.getByLabelText("Tên bài hát")).toHaveValue("Cháu lên ba");
    expect(simpleService.simpleImport).toHaveBeenCalledTimes(1);
  });

  it("keeps a failed recovery isolated until the same receipt is retried", async () => {
    const { service } = makeWizardFixture();
    const receipt = "114ef671-78e2-44e3-88ad-421ec405bcd1";
    const simpleService = {
      ...makeMockSimpleService(),
      resumeSimpleImport: vi
        .fn()
        .mockRejectedValueOnce(new TypeError("Offline"))
        .mockResolvedValueOnce(makeSimpleImportResult()),
    };
    const previous = window.location.href;
    window.history.replaceState(null, "", "?upload=" + receipt);
    try {
      render(
        <KaraokeServicesProvider service={service}>
          <KaraokeSimpleUploadScreen simpleService={simpleService} />
        </KaraokeServicesProvider>,
      );
      await screen.findByRole("alert");
      expect(
        screen.queryByLabelText("Chọn file nhạc MP3"),
      ).not.toBeInTheDocument();
      fireEvent.click(screen.getByRole("button", { name: /Thử tải lại/ }));
      await screen.findByRole("heading", { name: "Nghe thử cùng lời" });
      expect(
        simpleService.resumeSimpleImport.mock.calls.map((call) => call[0]),
      ).toEqual([receipt, receipt]);
      expect(simpleService.simpleImport).not.toHaveBeenCalled();
      expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    } finally {
      window.history.replaceState(null, "", previous);
    }
  });

  it("ignores stale lyric reads and does not send the old song or its words", async () => {
    const { simpleService, picker } = mountQuickImport();
    const delayed = Promise.withResolvers<string>();
    const stale = new File(["pending"], "first.lrc");
    vi.spyOn(stale, "text").mockReturnValue(delayed.promise);
    fireEvent.change(picker, {
      target: { files: [new File(["old"], "old.mp3"), stale] },
    });
    const latest = new File(["latest"], "latest.mp3");
    fireEvent.change(picker, { target: { files: [latest] } });
    await act(async () => delayed.resolve("[00:00.00]Lời cũ"));
    await screen.findByRole("heading", { name: "Nghe thử cùng lời" });
    expect(simpleService.simpleImport).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ audio: latest, lyrics_text: undefined }),
      expect.any(AbortSignal),
    );
  });

  it("blocks review after both audio sources fail and retries only the saved preview", async () => {
    stubLocalAudio("blob:local-track");
    try {
      const { service, simpleService, picker } = mountQuickImport();
      const retryPreview =
        Promise.withResolvers<ReturnType<typeof previewDetail>>();
      service.preview
        .mockResolvedValueOnce(previewDetail())
        .mockReturnValueOnce(retryPreview.promise);
      fireEvent.change(picker, {
        target: { files: [new File(["mp3"], "track.mp3")] },
      });
      const track = () => document.querySelector("audio[controls]");
      await waitFor(() =>
        expect(track()).toHaveAttribute("src", previewDetail().audio_url),
      );

      const publish = screen.getByRole("button", {
        name: "Xác nhận và cho bé hát",
      });
      listenToPreview();
      expect(publish).toBeEnabled();

      const remote = track()!;
      fireEvent.error(remote);
      expect(track()).toHaveAttribute("src", "blob:local-track");
      expect(publish).toBeDisabled();
      const local = track()!;
      expect(publish).toBeDisabled();
      fireEvent.canPlay(local);
      expect(publish).toBeDisabled();
      listenToPreview();
      expect(publish).toBeEnabled();
      fireEvent.error(local);
      expect(publish).toBeDisabled();
      expect(track()).toBeNull();
      expect(
        document.querySelector("audio[src='blob:local-track']"),
      ).toBeNull();
      expect(publish).toBeDisabled();
      fireEvent.click(screen.getByRole("button", { name: "Thử nghe lại" }));
      expect(publish).toBeDisabled();
      expect(track()).toBeNull();
      await act(async () => retryPreview.resolve(previewDetail()));
      expect(track()).toHaveAttribute("src", previewDetail().audio_url);
      expect(publish).toBeDisabled();
      fireEvent.canPlay(track()!);

      expect(publish).toBeDisabled();
      listenToPreview();
      expect(publish).toBeEnabled();
      fireEvent.error(track()!);
      expect(track()).toBeNull();
      expect(
        screen.getByRole("button", { name: "Thử nghe lại" }),
      ).toBeVisible();
      expect(simpleService.simpleImport).toHaveBeenCalledTimes(1);
      expect(service.preview).toHaveBeenCalledTimes(2);
      expect(simpleService.simplePublish).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("ignores a late local audio event after the server preview becomes available", async () => {
    stubLocalAudio("blob:slow-track");
    try {
      const { service, picker } = mountQuickImport();
      const pending = Promise.withResolvers<ReturnType<typeof previewDetail>>();
      service.preview.mockReturnValueOnce(pending.promise);
      fireEvent.change(picker, {
        target: { files: [new File(["mp3"], "track.mp3")] },
      });
      await screen.findByRole("heading", { name: "Nghe thử cùng lời" });
      const local = document.querySelector("audio[controls]")!;
      expect(local).toHaveAttribute("src", "blob:slow-track");
      await act(async () => pending.resolve(previewDetail()));
      fireEvent.error(local);
      expect(document.querySelector("audio[controls]")).toHaveAttribute(
        "src",
        previewDetail().audio_url,
      );
      listenToPreview();
      expect(
        screen.getByRole("button", { name: "Xác nhận và cho bé hát" }),
      ).toBeEnabled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("retries processed drafts from the last completed save or listening confirmation", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const initial = makeSimpleImportResult({
        lifecycle_state: "QUEUED",
        processing_queued: true,
        worker_online: true,
      });
      initial.song.draft!.source_note = "Tác giả cung cấp";
      initial.song.draft!.usage_note = "Được phép sử dụng";
      const { service, simpleService, picker } = mountQuickImport(initial);
      const applied = structuredClone(initial.song);
      applied.revision = 3;
      applied.processing_review = {
        required: true,
        current_content_fingerprint: "a".repeat(64),
        reviewed: false,
        reviewed_at: null,
        quality_flags: [],
      };
      simpleService.getSimpleProcessingStatus.mockResolvedValueOnce(
        makeSimpleProcessingStatus({
          job_status: "APPLIED",
          lifecycle_state: "NEEDS_REVIEW",
          revision: 3,
          can_apply: false,
          review_required: true,
          song: applied,
        }),
      );
      const saved = structuredClone(applied);
      saved.revision = 4;
      saved.draft!.title = "Bài hát đã sửa";
      saved.processing_review!.current_content_fingerprint = "b".repeat(64);
      service.save.mockResolvedValue(saved);
      const confirmed = structuredClone(saved);
      confirmed.revision = 5;
      confirmed.processing_review!.reviewed = true;
      confirmed.processing_review!.reviewed_at = "2026-01-01T00:00:00Z";
      service.confirmReview
        .mockRejectedValueOnce(new Error("Review temporarily unavailable"))
        .mockResolvedValue(confirmed);
      simpleService.simplePublish.mockRejectedValueOnce(
        new Error("Publish temporarily unavailable"),
      );
      fireEvent.change(picker, {
        target: { files: [new File(["mp3"], "track.mp3")] },
      });
      await screen.findByTestId("simple-pipeline-card");
      await act(async () => {
        await vi.advanceTimersByTimeAsync(3100);
      });
      await screen.findByText(/Hãy nghe thử để mở nút xác nhận/);
      fireEvent.change(screen.getByLabelText("Tên bài hát"), {
        target: { value: saved.draft!.title },
      });
      listenToPreview();
      const publish = screen.getByRole("button", {
        name: "Xác nhận và cho bé hát",
      });

      fireEvent.click(publish);
      await screen.findByRole("alert");
      expect(service.save).toHaveBeenCalledWith(
        songId,
        expect.objectContaining({
          expected_revision: 3,
          title: saved.draft!.title,
        }),
        expect.any(AbortSignal),
      );
      expect(service.confirmReview).toHaveBeenCalledTimes(1);
      expect(simpleService.simplePublish).not.toHaveBeenCalled();

      fireEvent.click(publish);
      await waitFor(() =>
        expect(simpleService.simplePublish).toHaveBeenCalledTimes(1),
      );
      await screen.findByRole("alert");
      expect(service.save).toHaveBeenCalledTimes(1);
      expect(service.confirmReview).toHaveBeenLastCalledWith(
        songId,
        expect.objectContaining({
          expected_revision: 4,
          draft_version_id: versionId,
          content_fingerprint:
            saved.processing_review!.current_content_fingerprint,
        }),
        expect.any(AbortSignal),
      );

      fireEvent.click(publish);
      await screen.findByText("Đã xuất bản bài hát");
      expect(service.save).toHaveBeenCalledTimes(1);
      expect(service.confirmReview).toHaveBeenCalledTimes(2);
      expect(simpleService.simplePublish).toHaveBeenCalledTimes(2);
      for (const call of simpleService.simplePublish.mock.calls) {
        expect(call[1]).toMatchObject({
          expected_revision: 5,
          draft_version_id: versionId,
          confirmed_listened: true,
          rights_confirmed: true,
          child_safe_confirmed: true,
        });
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it("stops before publishing if the preview fails during listening confirmation", async () => {
    const initial = makeSimpleImportResult();
    initial.song.draft!.source_note = "Tác giả cung cấp";
    initial.song.draft!.usage_note = "Được phép sử dụng";
    initial.song.processing_review = {
      required: true,
      current_content_fingerprint: "c".repeat(64),
      reviewed: false,
      reviewed_at: null,
      quality_flags: [],
    };
    const { service, simpleService, picker } = mountQuickImport(initial);
    const pending = Promise.withResolvers<ReturnType<typeof songDetail>>();
    service.confirmReview.mockReturnValueOnce(pending.promise);
    fireEvent.change(picker, {
      target: { files: [new File(["mp3"], "track.mp3")] },
    });
    await screen.findByRole("heading", { name: "Nghe thử cùng lời" });
    listenToPreview();
    const publish = screen.getByRole("button", {
      name: "Xác nhận và cho bé hát",
    });
    fireEvent.click(publish);
    await waitFor(() => expect(service.confirmReview).toHaveBeenCalledTimes(1));
    fireEvent.error(document.querySelector("audio[controls]")!);
    const confirmed = structuredClone(initial.song);
    confirmed.revision = 3;
    confirmed.processing_review!.reviewed = true;
    await act(async () => pending.resolve(confirmed));
    expect(simpleService.simplePublish).not.toHaveBeenCalled();
    expect(publish).toBeDisabled();
    expect(service.confirmReview).toHaveBeenCalledTimes(1);
  });

  it("keeps recovery usable if the draft preview needs a retry", async () => {
    const { service } = makeWizardFixture();
    service.preview
      .mockRejectedValueOnce(new TypeError("Offline"))
      .mockResolvedValueOnce(previewDetail());
    const receipt = "114ef671-78e2-44e3-88ad-421ec405bcd1";
    const simpleService = {
      ...makeMockSimpleService(),
      resumeSimpleImport: vi.fn().mockResolvedValue(makeSimpleImportResult()),
    };
    const previous = window.location.href;
    window.history.replaceState(null, "", "?upload=" + receipt);
    try {
      render(
        <KaraokeServicesProvider service={service}>
          <KaraokeSimpleUploadScreen simpleService={simpleService} />
        </KaraokeServicesProvider>,
      );
      const retry = await screen.findByRole("button", { name: "Thử nghe lại" });
      const publish = screen.getByRole("button", {
        name: "Xác nhận và cho bé hát",
      });
      expect(publish).toBeDisabled();
      fireEvent.click(retry);
      await waitFor(() =>
        expect(document.querySelector("audio[controls]")).not.toBeNull(),
      );
      expect(publish).toBeDisabled();
      listenToPreview();
      expect(publish).toBeEnabled();
      expect(service.preview).toHaveBeenCalledTimes(2);
      expect(simpleService.resumeSimpleImport).toHaveBeenCalledTimes(1);
      expect(simpleService.simpleImport).not.toHaveBeenCalled();
      expect(simpleService.simplePublish).not.toHaveBeenCalled();
    } finally {
      window.history.replaceState(null, "", previous);
    }
  });

  it("does not reuse past confirmations or let a second upload overtake recovery", async () => {
    const { service } = makeWizardFixture();
    const restore = Promise.withResolvers<SimpleImportResult>();
    const simpleService = {
      ...makeMockSimpleService(),
      resumeSimpleImport: vi.fn().mockReturnValue(restore.promise),
    };
    const previous = window.location.href;
    window.history.replaceState(
      null,
      "",
      "?upload=114ef671-78e2-44e3-88ad-421ec405bcd1",
    );
    try {
      render(
        <KaraokeServicesProvider service={service}>
          <KaraokeSimpleUploadScreen
            simpleService={simpleService}
            classifier={vi.fn().mockResolvedValue(vocalClassification)}
          />
        </KaraokeServicesProvider>,
      );
      await waitFor(() =>
        expect(simpleService.resumeSimpleImport).toHaveBeenCalledTimes(1),
      );
      expect(
        screen.queryByLabelText("Chọn file nhạc MP3"),
      ).not.toBeInTheDocument();
      await act(async () =>
        restore.resolve(
          makeSimpleImportResult({
            rights_confirmed: true,
            child_safe_confirmed: true,
          }),
        ),
      );
      await screen.findByRole("heading", { name: "Nghe thử cùng lời" });
      expect(
        screen.getByRole("button", { name: "Xác nhận và cho bé hát" }),
      ).toBeDisabled();
      expect(simpleService.simplePublish).not.toHaveBeenCalled();
      expect(simpleService.simpleImport).not.toHaveBeenCalled();
    } finally {
      window.history.replaceState(null, "", previous);
    }
  });
});

describe("Admin Karaoke Simple Mode workflow", () => {
  it("reopens an upload from its URL without selecting or uploading the file a second time", async () => {
    const { service } = makeWizardFixture();
    const result = makeSimpleImportResult({
      lyrics_source: "LOCAL_TRANSCRIPTION",
    });
    const simpleService = {
      ...makeMockSimpleService(result),
      resumeSimpleImport: vi.fn().mockResolvedValue(result),
    };
    const previous = window.location.href;
    const key = "114ef671-78e2-44e3-88ad-421ec405bcd1";
    window.history.replaceState(null, "", "?upload=" + key);
    try {
      render(
        <KaraokeServicesProvider service={service}>
          <KaraokeSimpleUploadScreen simpleService={simpleService} />
        </KaraokeServicesProvider>,
      );
      await waitFor(() =>
        expect(simpleService.resumeSimpleImport).toHaveBeenCalledWith(
          key,
          expect.any(AbortSignal),
        ),
      );
      expect(await screen.findByDisplayValue(result.title)).toBeInTheDocument();
      expect(simpleService.simpleImport).not.toHaveBeenCalled();
    } finally {
      window.history.replaceState(null, "", previous);
    }
  });
  it("accepts a single explicit rights, safety and listening declaration after playback", async () => {
    const { service } = makeWizardFixture();
    service.preview.mockResolvedValue(previewDetail());
    const simpleService = makeMockSimpleService();
    const classifier = vi.fn().mockResolvedValue(vocalClassification);

    render(
      <KaraokeServicesProvider service={service}>
        <KaraokeSimpleUploadScreen
          simpleService={simpleService}
          classifier={classifier}
        />
      </KaraokeServicesProvider>,
    );

    const mp3File = new File(["synthetic-mp3"], "01_Chau_Len_Ba_(HQ).mp3", {
      type: "audio/mpeg",
    });
    fireEvent.change(screen.getByLabelText("Chọn file nhạc MP3"), {
      target: { files: [mp3File] },
    });

    await screen.findByRole("heading", { name: "Nghe thử cùng lời" });
    expect(simpleService.simpleImport).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        audio: mp3File,
        title: undefined,
        audio_type: "VOCAL_FULL",
        estimated_bpm: 118,
        auto_transcribe: true,
        auto_publish: false,
      }),
      expect.any(AbortSignal),
    );
    expect(screen.getByText(/Kiểm tra 1 câu/)).toBeInTheDocument();
    expect(screen.getByText("Đã tự tách ảnh bìa MP3")).toBeInTheDocument();

    // The default path requires no metadata entry. All fields are still editable.
    const metadata = screen.getByText("Chỉnh sửa nếu cần");
    expect(metadata.closest("details")).not.toHaveAttribute("open");
    fireEvent.click(metadata);
    const sourceInput = screen.getByLabelText("Nguồn nhạc và lời");
    const usageInput = screen.getByLabelText("Quyền sử dụng nội dung");
    expect(sourceInput).toBeVisible();
    expect(usageInput).toBeVisible();
    expect((sourceInput as HTMLInputElement).value.length).toBeGreaterThan(0);
    expect((usageInput as HTMLInputElement).value.length).toBeGreaterThan(0);
    const publishBtn = screen.getByRole("button", {
      name: "Xác nhận và cho bé hát",
    });
    expect(publishBtn).toHaveAccessibleDescription(
      /đã nghe và kiểm tra lời, nhịp.*có quyền sử dụng bài hát.*phù hợp với học sinh lớp 1–5/,
    );
    expect(publishBtn).toBeDisabled();
    fireEvent.click(publishBtn);
    expect(simpleService.simplePublish).not.toHaveBeenCalled();
    listenToPreview();
    expect(publishBtn).toBeEnabled();
    expect(simpleService.simplePublish).not.toHaveBeenCalled();
    fireEvent.change(sourceInput, { target: { value: "" } });
    expect(publishBtn).toBeDisabled();
    fireEvent.change(sourceInput, {
      target: { value: "Bản thu đã cấp quyền" },
    });
    expect(publishBtn).toBeDisabled();
    listenToPreview();
    expect(publishBtn).toBeEnabled();

    fireEvent.click(publishBtn);
    await screen.findByText("Đã xuất bản bài hát");
    expect(simpleService.simplePublish).toHaveBeenCalledWith(
      songId,
      expect.objectContaining({
        expected_revision: 2,
        draft_version_id: versionId,
        rights_confirmed: true,
        child_safe_confirmed: true,
        confirmed_listened: true,
      }),
      expect.any(AbortSignal),
    );
  });

  it("continues importing once when browser audio decoding never completes", async () => {
    const { service } = makeWizardFixture();
    const simpleService = makeMockSimpleService();
    const classifier = vi.fn<
      (file: File, signal?: AbortSignal) => Promise<AudioClassificationResult>
    >(() => new Promise<AudioClassificationResult>(() => {}));
    const nativeTimeout = window.setTimeout.bind(window);
    let expire: (() => void) | undefined;
    vi.spyOn(window, "setTimeout").mockImplementation(
      (callback, delay, ...args) => {
        if (delay === 8000) expire = callback as () => void;
        return nativeTimeout(callback, delay, ...args) as unknown as ReturnType<
          typeof setTimeout
        >;
      },
    );
    render(
      <KaraokeServicesProvider service={service}>
        <KaraokeSimpleUploadScreen
          simpleService={simpleService}
          classifier={classifier}
        />
      </KaraokeServicesProvider>,
    );
    fireEvent.change(screen.getByLabelText("Chọn file nhạc MP3"), {
      target: { files: [new File(["mp3"], "demo.mp3")] },
    });
    expect(simpleService.simpleImport).not.toHaveBeenCalled();
    expect(expire).toBeDefined();
    await act(async () => expire?.());
    await screen.findByRole("heading", { name: "Nghe thử cùng lời" });
    expect(simpleService.simpleImport).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ audio_type: "UNKNOWN", auto_transcribe: true }),
      expect.any(AbortSignal),
    );
    expect(classifier.mock.calls[0]?.[1]?.aborted).toBe(true);
  });

  it("shows an already-published receipt without sending a second publish request", async () => {
    const { service } = makeWizardFixture();
    const publishedResult = makeSimpleImportResult({ published: true });
    publishedResult.song.published = {
      ...publishedResult.song.draft!,
      state: "PUBLISHED",
    };
    publishedResult.song.draft = null;
    publishedResult.song.status = "PUBLISHED";
    const simpleService = makeMockSimpleService(publishedResult);
    render(
      <KaraokeServicesProvider service={service}>
        <KaraokeSimpleUploadScreen
          simpleService={simpleService}
          classifier={vi.fn().mockResolvedValue(vocalClassification)}
        />
      </KaraokeServicesProvider>,
    );
    fireEvent.click(screen.getByText("Tùy chọn trước khi tải lên"));
    fireEvent.change(screen.getByLabelText("Nguồn nhạc và lời"), {
      target: { value: "Bản sáng tác của trường" },
    });
    fireEvent.change(screen.getByLabelText("Quyền sử dụng nội dung"), {
      target: { value: "Cho phép đưa vào thư viện của trường" },
    });
    expect(
      screen.queryByLabelText(/Tôi xác nhận quyền sử dụng bài hát/),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByLabelText(/Tôi xác nhận nội dung phù hợp/),
    ).not.toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("Chọn file nhạc MP3"), {
      target: { files: [new File(["mp3"], "demo.mp3")] },
    });
    await screen.findByText("Đã xuất bản bài hát");
    expect(simpleService.simpleImport).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        rights_confirmed: false,
        child_safe_confirmed: false,
        source_note: "Bản sáng tác của trường",
        usage_note: "Cho phép đưa vào thư viện của trường",
        auto_publish: false,
      }),
      expect.any(AbortSignal),
    );
    expect(simpleService.simplePublish).not.toHaveBeenCalled();
    expect(
      screen.getByRole("link", { name: "Chỉnh sửa nâng cao" }),
    ).toHaveAttribute("href", `/admin/karaoke/${songId}/edit?mode=advanced`);
    fireEvent.click(screen.getByRole("button", { name: "Thêm bài hát khác" }));
    expect(
      screen.queryByLabelText(/Tôi xác nhận quyền sử dụng bài hát/),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByLabelText(/Tôi xác nhận nội dung phù hợp/),
    ).not.toBeInTheDocument();
  });

  it("does not upload a superseded selection and falls back to server detection when browser classification fails", async () => {
    const { service } = makeWizardFixture();
    service.preview.mockResolvedValue(previewDetail());
    const simpleService = makeMockSimpleService();
    const first = Promise.withResolvers<AudioClassificationResult>();
    const classifier = vi
      .fn()
      .mockReturnValueOnce(first.promise)
      .mockRejectedValueOnce(new Error("Decoder unavailable"));
    render(
      <KaraokeServicesProvider service={service}>
        <KaraokeSimpleUploadScreen
          simpleService={simpleService}
          classifier={classifier}
        />
      </KaraokeServicesProvider>,
    );
    const input = screen.getByLabelText("Chọn file nhạc MP3");
    const secondFile = new File(["mp3"], "second.mp3");
    fireEvent.change(input, {
      target: { files: [new File(["mp3"], "first.mp3")] },
    });
    fireEvent.change(input, { target: { files: [secondFile] } });
    first.resolve(vocalClassification);
    await screen.findByRole("heading", { name: "Nghe thử cùng lời" });
    expect(simpleService.simpleImport).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        audio: secondFile,
        audio_type: "UNKNOWN",
        auto_transcribe: true,
      }),
      expect.any(AbortSignal),
    );
  });

  it.each([
    {
      override: "AUTO",
      audioType: "UNKNOWN",
      transcribe: true,
      confidence: 0.56,
    },
    {
      override: "AUTO",
      audioType: "UNKNOWN",
      transcribe: true,
      confidence: 0.99,
    },
    {
      override: "INSTRUMENTAL_ONLY",
      audioType: "INSTRUMENTAL_ONLY",
      transcribe: false,
      confidence: 0.99,
    },
  ])(
    "handles an instrumental guess of $confidence with the $override setting",
    async ({ override, audioType, transcribe, confidence }) => {
      const { service } = makeWizardFixture();
      service.preview.mockResolvedValue(previewDetail());
      const simpleService = makeMockSimpleService();
      render(
        <KaraokeServicesProvider service={service}>
          <KaraokeSimpleUploadScreen
            simpleService={simpleService}
            classifier={vi.fn().mockResolvedValue({
              ...vocalClassification,
              audioType: "INSTRUMENTAL_ONLY",
              confidence,
            })}
          />
        </KaraokeServicesProvider>,
      );
      fireEvent.change(screen.getByLabelText("Chọn loại nhạc"), {
        target: { value: override },
      });
      fireEvent.change(screen.getByLabelText("Chọn file nhạc MP3"), {
        target: { files: [new File(["mp3"], "demo.mp3")] },
      });
      await screen.findByRole("heading", { name: "Nghe thử cùng lời" });
      expect(simpleService.simpleImport).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          audio_type: audioType,
          auto_transcribe: transcribe,
        }),
        expect.any(AbortSignal),
      );
    },
  );

  it("defaults /admin/karaoke/new to Simple Mode even when offline worker is OFF and toggles to Advanced Editor in 1 click", async () => {
    const { service } = makeWizardFixture();
    service.getProcessingCapabilities.mockResolvedValue({
      enabled: false,
      configured: false,
      active_song_job_limit: 1,
      hourly_admin_job_limit: 10,
      max_audio_bytes: 20 * 1024 * 1024,
      max_duration_ms: 300000,
    });
    const simpleService = makeMockSimpleService();

    render(
      <KaraokeServicesProvider service={service}>
        <KaraokeWorkspaceScreen simpleService={simpleService} />
      </KaraokeServicesProvider>,
    );

    await screen.findByText("Thêm nhanh 1 file MP3");
    expect(screen.getByLabelText("Chọn file nhạc MP3")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Chỉnh sửa nâng cao" }));
    await screen.findByRole("button", { name: "Tạo bản nháp" });
  });

  it.each(["in workspace", "on the direct route"] as const)(
    "saves edited lyrics with the loaded revision before opening Advanced %s",
    async (destination) => {
      const { service } = makeWizardFixture();
      const simpleService = makeMockSimpleService();
      const onSwitchAdvanced =
        destination === "in workspace" ? vi.fn() : undefined;
      const nextRevision = { ...songDetail(), revision: 3 };
      let finishSave!: (value: typeof nextRevision) => void;
      service.save.mockImplementation(
        () =>
          new Promise((resolve) => {
            finishSave = resolve;
          }),
      );
      render(
        <KaraokeServicesProvider service={service}>
          <KaraokeSimpleUploadScreen
            simpleService={simpleService}
            onSwitchAdvanced={onSwitchAdvanced}
            classifier={vi.fn().mockResolvedValue(vocalClassification)}
          />
        </KaraokeServicesProvider>,
      );
      fireEvent.change(screen.getByLabelText("Chọn file nhạc MP3"), {
        target: { files: [new File(["mp3"], "deo.mp3")] },
      });
      await screen.findByRole("heading", { name: "Nghe thử cùng lời" });
      fireEvent.click(screen.getByText("Chỉnh sửa nếu cần"));
      const editedTitle = screen.getByLabelText("Tên bài hát");
      fireEvent.change(editedTitle, { target: { value: "Tên nhạc đã sửa" } });
      fireEvent.click(screen.getByText(/Xem \/ sửa toàn bộ lời/));
      const editedLine = screen.getByLabelText("Lời dòng 1");
      fireEvent.change(editedLine, { target: { value: "Bé hát, hay!" } });
      fireEvent.click(screen.getByText("Chỉnh sửa nâng cao", { exact: true }));
      const dialog = screen.getByRole("alertdialog");
      fireEvent.click(
        within(dialog).getByRole("button", { name: "Tiếp tục chỉnh" }),
      );
      expect(editedTitle).toHaveValue("Tên nhạc đã sửa");
      expect(editedLine).toHaveValue("Bé hát, hay!");
      expect(service.save).not.toHaveBeenCalled();
      fireEvent.click(screen.getByText("Chỉnh sửa nâng cao", { exact: true }));
      fireEvent.click(
        within(screen.getByRole("alertdialog")).getByRole("button", {
          name: "Lưu và chuyển",
        }),
      );
      expect(service.save).toHaveBeenCalledExactlyOnceWith(
        songId,
        expect.objectContaining({
          title: "Tên nhạc đã sửa",
          expected_revision: 2,
          draft_version_id: versionId,
          lyrics: expect.objectContaining({
            lines: [expect.objectContaining({ text: "Bé hát, hay!" })],
          }),
        }),
        expect.any(AbortSignal),
      );
      expect(onSwitchAdvanced ?? push).not.toHaveBeenCalled();
      await act(async () => finishSave(nextRevision));
      expect(onSwitchAdvanced ?? push).toHaveBeenCalledExactlyOnceWith(
        onSwitchAdvanced
          ? songId
          : `/admin/karaoke/${songId}/edit?mode=advanced`,
      );
    },
  );

  it("keeps Simple edits when the saved draft changes before handoff", async () => {
    const { service } = makeWizardFixture();
    const simpleService = makeMockSimpleService();
    const onSwitchAdvanced = vi.fn();
    service.save.mockRejectedValueOnce(
      new ServiceError({
        code: "VALIDATION_ERROR",
        status: 409,
        message: "revision mismatch",
        request_id: "",
        retryable: false,
      }),
    );
    render(
      <KaraokeServicesProvider service={service}>
        <KaraokeSimpleUploadScreen
          simpleService={simpleService}
          onSwitchAdvanced={onSwitchAdvanced}
          classifier={vi.fn().mockResolvedValue(vocalClassification)}
        />
      </KaraokeServicesProvider>,
    );
    fireEvent.change(screen.getByLabelText("Chọn file nhạc MP3"), {
      target: { files: [new File(["mp3"], "deo.mp3")] },
    });
    await screen.findByRole("heading", { name: "Nghe thử cùng lời" });
    const title = screen.getByLabelText("Tên bài hát");
    fireEvent.change(title, { target: { value: "Tên cần giữ" } });
    fireEvent.click(screen.getByRole("button", { name: "Chỉnh sửa nâng cao" }));
    fireEvent.click(screen.getByRole("button", { name: "Lưu và chuyển" }));
    expect(
      await screen.findByRole("link", { name: "Mở bản lưu ở tab mới" }),
    ).toHaveAttribute("href", `/admin/karaoke/${songId}/edit?mode=advanced`);
    expect(title).toHaveValue("Tên cần giữ");
    expect(onSwitchAdvanced).not.toHaveBeenCalled();
  });

  it("handles INSTRUMENTAL_ONLY draft cleanly with 1-step inline lyrics & Spacebar tap-to-sync", async () => {
    const { service } = makeWizardFixture();
    service.preview.mockResolvedValue(previewDetail());
    const emptyDetail = songDetail();
    emptyDetail.revision = 2;
    emptyDetail.draft!.lyrics = { format_version: 1, lines: [] };

    const instrumentalResult = makeSimpleImportResult({
      audio_type: "INSTRUMENTAL_ONLY",
      lyrics_source: "NONE",
      lyrics_line_count: 0,
      flagged_lines: [],
      requires_lyrics_input: true,
      guidance_vi:
        "File được nhận diện là nhạc nền không lời (Instrumental). Hãy dán lời bài hát ngay bên dưới.",
      song: emptyDetail,
    });
    const simpleService = makeMockSimpleService(instrumentalResult);
    const instClassifier = vi.fn().mockResolvedValue({
      ...vocalClassification,
      audioType: "INSTRUMENTAL_ONLY" as const,
      guidanceVi: "Phát hiện nhạc nền không lời (Instrumental).",
    });

    render(
      <KaraokeServicesProvider service={service}>
        <KaraokeSimpleUploadScreen
          simpleService={simpleService}
          classifier={instClassifier}
        />
      </KaraokeServicesProvider>,
    );

    const mp3File = new File(["beat-bytes"], "beat_nhac_nen.mp3", {
      type: "audio/mpeg",
    });
    fireEvent.change(screen.getByLabelText("Chọn file nhạc MP3"), {
      target: { files: [mp3File] },
    });

    await screen.findByText(/Chưa có lời bài hát — dán lời/);
    // Missing lyrics must not allow an early review of content that has not been added.
    expect(simpleService.simplePublish).not.toHaveBeenCalled();
    expect(
      screen.getByRole("button", { name: "Xác nhận và cho bé hát" }),
    ).toBeDisabled();

    // The timing controls should open immediately for untimed text.
    fireEvent.change(screen.getByLabelText("Dán lời bài hát hoặc .lrc"), {
      target: { value: "Cháu lên ba\nCháu đi mẫu giáo" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Áp dụng lời" }));
    await screen.findByText(/Kiểm tra 2 câu/);

    expect(
      screen.getByText(/Căn nhịp 1 lượt bằng phím Space/).closest("details"),
    ).toHaveAttribute("open");
    expect(screen.getByText("Lời Quản trị viên cung cấp")).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Xác nhận và cho bé hát" }),
    ).toBeDisabled();
    // Run 1-pass Spacebar Tap-to-Sync across both lines -> clears NEEDS_TIMING_CHECK flags!
    fireEvent.click(
      screen.getByRole("button", { name: "Căn nhịp nhanh bằng phím Space" }),
    );
    const tapBtn = await screen.findByRole("button", {
      name: /Gõ nhịp \(Space\)/,
    });
    const track = document.querySelector("audio")!;
    track.currentTime = 0.4;
    fireEvent.click(tapBtn);
    track.currentTime = 2.1;
    fireEvent.click(tapBtn);
    await screen.findByText(/Đã hoàn tất căn nhịp 1 lượt bằng phím Space/);
    listenToPreview();
    expect(
      screen.getByRole("button", { name: "Xác nhận và cho bé hát" }),
    ).toBeEnabled();
  });

  it("polls background pipeline stages, applies beat/melody artifacts, and enforces review confirmation before publish", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const { service } = makeWizardFixture();
      service.preview.mockResolvedValue(previewDetail());
      const fingerprint = "a".repeat(64);
      const reviewedDetail = songDetail();
      reviewedDetail.revision = 4;
      reviewedDetail.processing_review = {
        required: true,
        current_content_fingerprint: fingerprint,
        reviewed: true,
        reviewed_at: "2026-01-01T00:00:00Z",
        quality_flags: [],
      };
      service.confirmReview.mockResolvedValue(reviewedDetail);

      const jobId = "55555555-5555-4555-8555-555555555555";
      const queuedResult = makeSimpleImportResult({
        lifecycle_state: "QUEUED",
        worker_online: true,
        processing_queued: true,
        processing_job_id: jobId,
        processing_notice: "Đã xếp hàng xử lý nền.",
      });
      const separatingStatus = makeSimpleProcessingStatus({
        lifecycle_state: "SEPARATING_AUDIO",
        job_status: "RUNNING",
        job_stage: "PREPARING_AUDIO",
        can_apply: false,
        has_beat_grid: false,
        has_pitch_contour: false,
        guidance_vi: "Đang tách giọng & nhạc nền…",
      });
      const appliedDetail = songDetail();
      appliedDetail.revision = 3;
      appliedDetail.draft!.title = "Cháu lên ba";
      appliedDetail.draft!.author = "Phạm Tuyên";
      appliedDetail.draft!.lyrics = syllableLyrics();
      appliedDetail.draft!.source_note = "Tệp MP3 do quản trị viên tải lên";
      appliedDetail.draft!.usage_note =
        "Sử dụng cho luyện đọc và hát karaoke giáo dục lớp 1–5 trên ViRead";
      appliedDetail.processing_review = {
        required: true,
        current_content_fingerprint: fingerprint,
        reviewed: false,
        reviewed_at: null,
        quality_flags: [],
      };
      const appliedStatus = makeSimpleProcessingStatus({
        job_status: "APPLIED",
        lifecycle_state: "NEEDS_REVIEW",
        revision: 3,
        can_apply: false,
        review_required: true,
        reviewed: false,
        song: appliedDetail,
      });

      const simpleService = makeMockSimpleService(queuedResult);
      simpleService.getSimpleProcessingStatus
        .mockResolvedValueOnce(separatingStatus)
        .mockResolvedValueOnce(appliedStatus);

      render(
        <KaraokeServicesProvider service={service}>
          <KaraokeSimpleUploadScreen
            simpleService={simpleService}
            classifier={vi.fn().mockResolvedValue(vocalClassification)}
          />
        </KaraokeServicesProvider>,
      );

      const mp3File = new File(["synthetic-mp3"], "Chau_Len_Ba.mp3", {
        type: "audio/mpeg",
      });
      fireEvent.change(screen.getByLabelText("Chọn file nhạc MP3"), {
        target: { files: [mp3File] },
      });

      await screen.findByTestId("simple-pipeline-card");
      expect(screen.getByTestId("simple-pipeline-lifecycle")).toHaveTextContent(
        "Đang xếp hàng xử lý nền",
      );

      await vi.advanceTimersByTimeAsync(3100);
      await waitFor(() =>
        expect(
          screen.getByTestId("simple-pipeline-lifecycle"),
        ).toHaveTextContent("Đang tách giọng & nhạc nền"),
      );

      await vi.advanceTimersByTimeAsync(3100);
      await waitFor(() =>
        expect(
          screen.getByTestId("simple-pipeline-lifecycle"),
        ).toHaveTextContent("Hoàn tất — cần nghe kiểm tra"),
      );
      fireEvent.click(screen.getByText("Thông tin xử lý"));
      expect(screen.getByText(/Có lưới phách · 120 BPM/)).toBeInTheDocument();
      expect(screen.getByText("Có đường giai điệu chuẩn")).toBeInTheDocument();
      expect(simpleService.applySimpleProcessing).not.toHaveBeenCalled();

      const publishBtn = screen.getByRole("button", {
        name: "Xác nhận và cho bé hát",
      });
      expect(publishBtn).toBeDisabled();
      expect(service.confirmReview).not.toHaveBeenCalled();
      expect(simpleService.simplePublish).not.toHaveBeenCalled();
      listenToPreview();
      expect(publishBtn).toHaveAccessibleDescription(
        /đã nghe và kiểm tra lời, nhịp/,
      );
      expect(publishBtn).toBeEnabled();

      fireEvent.click(publishBtn);
      await screen.findByText("Đã xuất bản bài hát");
      expect(service.confirmReview).toHaveBeenCalledWith(
        songId,
        expect.objectContaining({
          expected_revision: 3,
          draft_version_id: versionId,
          content_fingerprint: fingerprint,
          confirmed_listened: true,
        }),
        expect.any(AbortSignal),
      );
      expect(simpleService.simplePublish).toHaveBeenCalledWith(
        songId,
        expect.objectContaining({
          expected_revision: 4,
          draft_version_id: versionId,
          rights_confirmed: true,
          child_safe_confirmed: true,
          confirmed_listened: true,
        }),
        expect.any(AbortSignal),
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it("explains manual timing is still available if manual background trigger gets 503 WORKER_OFFLINE", async () => {
    const { service } = makeWizardFixture();
    service.preview.mockResolvedValue(previewDetail());
    const failedResult = makeSimpleImportResult({
      lifecycle_state: "FAILED",
      worker_online: false,
      processing_queued: false,
    });
    const simpleService = makeMockSimpleService(failedResult);
    simpleService.startSimpleProcessing.mockRejectedValueOnce(
      new ServiceError({
        code: "NETWORK_ERROR",
        message: "WORKER_OFFLINE",
        status: 503,
        request_id: "req-offline",
        retryable: true,
        provider_code: "WORKER_OFFLINE",
      }),
    );

    render(
      <KaraokeServicesProvider service={service}>
        <KaraokeSimpleUploadScreen
          simpleService={simpleService}
          classifier={vi.fn().mockResolvedValue(vocalClassification)}
        />
      </KaraokeServicesProvider>,
    );

    const mp3File = new File(["synthetic-mp3"], "Chau_Len_Ba.mp3", {
      type: "audio/mpeg",
    });
    fireEvent.change(screen.getByLabelText("Chọn file nhạc MP3"), {
      target: { files: [mp3File] },
    });

    const retryBtn = await screen.findByRole("button", {
      name: "Thử chạy lại xử lý nền",
    });
    fireEvent.click(retryBtn);
    await screen.findByText(/Chưa thể xử lý nền/);
  });

  it("pauses preview audio when document receives viread:android-background", async () => {
    const { service } = makeWizardFixture();
    service.preview.mockResolvedValue(previewDetail());
    const simpleService = makeMockSimpleService();

    const { container } = render(
      <KaraokeServicesProvider service={service}>
        <KaraokeSimpleUploadScreen
          simpleService={simpleService}
          classifier={vi.fn().mockResolvedValue(vocalClassification)}
        />
      </KaraokeServicesProvider>,
    );

    const mp3File = new File(["synthetic-mp3"], "Chau_Len_Ba.mp3", {
      type: "audio/mpeg",
    });
    fireEvent.change(screen.getByLabelText("Chọn file nhạc MP3"), {
      target: { files: [mp3File] },
    });

    await screen.findByRole("heading", { name: "Nghe thử cùng lời" });

    const audio = container.querySelector("audio") as HTMLAudioElement | null;
    expect(audio).not.toBeNull();
    const pauseSpy = vi.spyOn(audio!, "pause").mockImplementation(() => {});

    document.dispatchEvent(new Event("viread:android-background"));
    expect(pauseSpy).toHaveBeenCalledTimes(1);
  });
});

describe("SyllableTimingEditor paused rAF performance fix", () => {
  it("does NOT schedule requestAnimationFrame while paused, and runs/cancels cleanly on play/pause", () => {
    const rafSpy = vi
      .spyOn(window, "requestAnimationFrame")
      .mockImplementation(() => 42);
    const cafSpy = vi
      .spyOn(window, "cancelAnimationFrame")
      .mockImplementation(() => {});

    const line = syllableLyrics().lines[0];
    const basePlayer: TimingControls = {
      ready: true,
      playing: false,
      getCurrentMs: () => 1200,
      play: vi.fn(async () => {}),
      pause: vi.fn(),
    };

    const { rerender } = render(
      <SyllableTimingEditor
        line={line}
        lineNumber={1}
        lines={[line]}
        duration={20000}
        disabled={false}
        player={basePlayer}
        onChange={vi.fn()}
      />,
    );

    expect(rafSpy).not.toHaveBeenCalled();

    rerender(
      <SyllableTimingEditor
        line={line}
        lineNumber={1}
        lines={[line]}
        duration={20000}
        disabled={false}
        player={{ ...basePlayer, playing: true }}
        onChange={vi.fn()}
      />,
    );
    expect(rafSpy).toHaveBeenCalledTimes(1);

    rerender(
      <SyllableTimingEditor
        line={line}
        lineNumber={1}
        lines={[line]}
        duration={20000}
        disabled={false}
        player={{ ...basePlayer, playing: false }}
        onChange={vi.fn()}
      />,
    );
    expect(cafSpy).toHaveBeenCalledWith(42);
  });
});
