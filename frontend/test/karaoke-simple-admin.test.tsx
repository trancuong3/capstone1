import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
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
vi.mock("next/navigation", () => ({ useRouter: () => ({ push, replace }) }));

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
  it("runs 1-MP3 upload -> Review by Exception -> unchecked safety checkboxes -> publish", async () => {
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

    await screen.findByText(/Bước 2 — Kiểm tra nhanh/);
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

    // Visible, pre-filled, editable notes MUST NOT be hidden in a collapsed details tag.
    const sourceInput = screen.getByLabelText("Nguồn nhạc và lời");
    const usageInput = screen.getByLabelText("Quyền sử dụng nội dung");
    expect(sourceInput).toBeVisible();
    expect(usageInput).toBeVisible();
    expect((sourceInput as HTMLInputElement).value.length).toBeGreaterThan(0);
    expect((usageInput as HTMLInputElement).value.length).toBeGreaterThan(0);

    // Safety checkboxes MUST be UNCHECKED by default and publish button disabled until BOTH are checked!
    const rightsCheckbox = screen.getByRole("checkbox", {
      name: /Tôi xác nhận quyền sử dụng bài hát phù hợp/,
    });
    const childSafeCheckbox = screen.getByRole("checkbox", {
      name: /Tôi xác nhận nội dung phù hợp trẻ em lớp 1–5/,
    });
    const publishBtn = screen.getByRole("button", { name: "Xuất bản ngay" });

    expect(rightsCheckbox).not.toBeChecked();
    expect(childSafeCheckbox).not.toBeChecked();
    expect(publishBtn).toBeDisabled();

    fireEvent.click(rightsCheckbox);
    expect(publishBtn).toBeDisabled();

    fireEvent.click(childSafeCheckbox);
    expect(publishBtn).toBeDisabled();
    fireEvent.click(screen.getByLabelText(/Tôi đã nghe duyệt lời/));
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
    await screen.findByText(/Bước 2 — Kiểm tra nhanh/);
    expect(simpleService.simpleImport).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ audio_type: "UNKNOWN", auto_transcribe: true }),
      expect.any(AbortSignal),
    );
    expect(classifier.mock.calls[0]?.[1]?.aborted).toBe(true);
  });

  it("shows a server-confirmed automatic publication without sending a second publish request", async () => {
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
    fireEvent.click(
      screen.getByLabelText(/Tôi xác nhận quyền sử dụng bài hát/),
    );
    fireEvent.click(screen.getByLabelText(/Tôi xác nhận nội dung phù hợp/));
    fireEvent.change(screen.getByLabelText("Chọn file nhạc MP3"), {
      target: { files: [new File(["mp3"], "demo.mp3")] },
    });
    await screen.findByText("Đã xuất bản bài hát");
    expect(simpleService.simpleImport).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        rights_confirmed: true,
        child_safe_confirmed: true,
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
      screen.getByLabelText(/Tôi xác nhận quyền sử dụng bài hát/),
    ).not.toBeChecked();
    expect(
      screen.getByLabelText(/Tôi xác nhận nội dung phù hợp/),
    ).not.toBeChecked();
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
    await screen.findByText(/Bước 2 — Kiểm tra nhanh/);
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
    { override: "AUTO", audioType: "UNKNOWN", transcribe: true },
    {
      override: "INSTRUMENTAL_ONLY",
      audioType: "INSTRUMENTAL_ONLY",
      transcribe: false,
    },
  ])(
    "handles a weak instrumental guess with the $override setting",
    async ({ override, audioType, transcribe }) => {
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
              confidence: 0.56,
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
      await screen.findByText(/Bước 2 — Kiểm tra nhanh/);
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
      await screen.findByText(/Bước 2 — Kiểm tra nhanh/);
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
    await screen.findByText(/Bước 2 — Kiểm tra nhanh/);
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
    // Publish MUST remain disabled even if both checkboxes are ticked before lyrics are added!
    fireEvent.click(
      screen.getByRole("checkbox", {
        name: /Tôi xác nhận quyền sử dụng bài hát phù hợp/,
      }),
    );
    fireEvent.click(
      screen.getByRole("checkbox", {
        name: /Tôi xác nhận nội dung phù hợp trẻ em lớp 1–5/,
      }),
    );
    expect(
      screen.getByRole("button", { name: "Xuất bản ngay" }),
    ).toBeDisabled();

    // Paste 2 lines and apply in 1 click -> enables Spacebar 1-pass tap-sync AND publish!
    fireEvent.change(screen.getByLabelText("Dán lời bài hát hoặc .lrc"), {
      target: { value: "Cháu lên ba\nCháu đi mẫu giáo" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Áp dụng lời" }));
    await screen.findByText(/Kiểm tra 2 câu/);

    fireEvent.click(screen.getByText(/Căn nhịp 1 lượt bằng phím Space/));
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

    fireEvent.click(screen.getByLabelText(/Tôi đã nghe duyệt lời/));
    expect(screen.getByRole("button", { name: "Xuất bản ngay" })).toBeEnabled();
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
      appliedDetail.draft!.source_note =
        "Tài liệu nhạc thiếu nhi do Quản trị viên tải lên và kiểm duyệt";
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
      expect(screen.getByText(/Có lưới phách · 120 BPM/)).toBeInTheDocument();
      expect(screen.getByText("Có đường giai điệu chuẩn")).toBeInTheDocument();
      expect(simpleService.applySimpleProcessing).not.toHaveBeenCalled();

      fireEvent.click(
        screen.getByRole("checkbox", {
          name: /Tôi xác nhận quyền sử dụng bài hát phù hợp/,
        }),
      );
      fireEvent.click(
        screen.getByRole("checkbox", {
          name: /Tôi xác nhận nội dung phù hợp trẻ em lớp 1–5/,
        }),
      );
      const publishBtn = screen.getByRole("button", { name: "Xuất bản ngay" });
      expect(publishBtn).toBeDisabled();

      const reviewAck = screen.getByRole("checkbox", {
        name: /Tôi đã nghe thử và kiểm tra kết quả tách giọng\/căn nhịp/,
      });
      expect(reviewAck).not.toBeChecked();
      fireEvent.click(reviewAck);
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

  it("falls back cleanly to 0đ offline notice if manual background trigger gets 503 WORKER_OFFLINE", async () => {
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
    await screen.findByText(/Worker xử lý nền hiện đang ngoại tuyến/);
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

    await screen.findByText(/Bước 2 — Kiểm tra nhanh/);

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
