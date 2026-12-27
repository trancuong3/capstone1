"use client";
import { useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { AdminLoading } from "@/components/admin/admin-ui";
import { KaraokeEditorScreen } from "@/components/admin/karaoke/karaoke-editor-screen";
import { KaraokeSimpleUploadScreen } from "@/components/admin/karaoke/karaoke-simple-upload-screen";
import { KaraokeWizardScreen } from "@/components/admin/karaoke/karaoke-wizard-screen";
import { Button, ButtonLink } from "@/components/common/button";
import { Card } from "@/components/common/card";
import { StatusMessage } from "@/components/common/status-message";
import { useAdminKaraoke } from "@/components/karaoke/karaoke-services-provider";
import { useHydrated } from "@/hooks/use-hydrated";
import { useTranslations } from "@/hooks/use-i18n";
import { karaokeErrorMessage } from "@/lib/api/admin-karaoke-service";
import type { KaraokeSimpleImportService } from "@/lib/api/karaoke-simple-import-service";
import { isServiceError } from "@/lib/api/service-error";
import type { AdminKaraokeDetail } from "@/types/karaoke";
import type { ProcessingCapabilities } from "@/types/karaoke-processing";

type Loaded = {
  detail: AdminKaraokeDetail | null;
  capabilities: ProcessingCapabilities | null;
};

/** Chọn luồng nhập mới hoặc tiếp tục bài đang sửa trong workspace quản lý karaoke. */
export function KaraokeWorkspaceScreen({
  songId,
  advanced = false,
  simpleService,
}: {
  songId?: string;
  advanced?: boolean;
  simpleService?: KaraokeSimpleImportService;
}) {
  return (
    <KaraokeWorkspaceContent
      key={`${songId ?? "new"}:${advanced ? "advanced" : "default"}`}
      songId={songId}
      advanced={advanced}
      simpleService={simpleService}
    />
  );
}

function KaraokeWorkspaceContent({
  songId,
  advanced = false,
  simpleService,
}: {
  songId?: string;
  advanced?: boolean;
  simpleService?: KaraokeSimpleImportService;
}) {
  const t = useTranslations("admin");
  const router = useRouter();
  const [viewMode, setViewMode] = useState<"default" | "advanced">(
    advanced ? "advanced" : "default",
  );
  const [activeSongId, setActiveSongId] = useState<string | undefined>(songId);

  if (viewMode === "advanced") {
    return (
      <div className="grid gap-4">
        {!activeSongId ? (
          <div className="flex justify-end">
            <Button
              variant="quiet"
              size="compact"
              className="sm:w-auto"
              onClick={() => setViewMode("default")}
            >
              {t("karaoke.workspace.backToSimpleMode")}
            </Button>
          </div>
        ) : null}
        <KaraokeEditorScreen
          songId={activeSongId}
          simpleHref={
            activeSongId
              ? `/admin/karaoke/${activeSongId}/edit`
              : "/admin/karaoke/new"
          }
        />
      </div>
    );
  }

  return (
    <SimpleWorkspace
      key={activeSongId ?? "new"}
      songId={activeSongId}
      simpleService={simpleService}
      onSwitchAdvanced={(nextSongId) => {
        if (nextSongId) setActiveSongId(nextSongId);
        setViewMode("advanced");
        if (nextSongId)
          router.replace(
            `/admin/karaoke/${encodeURIComponent(nextSongId)}/edit?mode=advanced`,
          );
      }}
    />
  );
}

function SimpleWorkspace({
  songId,
  simpleService,
  onSwitchAdvanced,
}: {
  songId?: string;
  simpleService?: KaraokeSimpleImportService;
  onSwitchAdvanced: (nextSongId?: string) => void;
}) {
  const service = useAdminKaraoke();
  const t = useTranslations("admin");
  const hydrated = useHydrated();
  // New uploads have their own authenticated endpoint. An optional capabilities
  // request must not delay choosing a file or resuming an existing receipt.
  const [loaded, setLoaded] = useState<Loaded | null>(() =>
    songId ? null : { detail: null, capabilities: null },
  );
  const [error, setError] = useState("");
  const [reload, setReload] = useState(0);
  const [creating, setCreating] = useState(false);
  const [useLegacyWizard, setUseLegacyWizard] = useState(false);
  const mutation = useRef<AbortController | null>(null);

  useEffect(() => () => mutation.current?.abort(), []);
  useEffect(() => {
    const controller = new AbortController();
    Promise.all([
      songId ? service.get(songId, controller.signal) : Promise.resolve(null),
      service
        .getProcessingCapabilities(controller.signal)
        .catch((err: unknown) => {
          // Capabilities chỉ mô tả AI. Lỗi xác thực vẫn phải được xử lý riêng.
          if (
            isServiceError(err) &&
            (err.status === 0 || err.status === 404 || err.status >= 500)
          )
            return null;
          throw err;
        }),
    ])
      .then(([detail, capabilities]) => {
        if (!controller.signal.aborted) setLoaded({ detail, capabilities });
      })
      .catch((err: unknown) => {
        if (!controller.signal.aborted) setError(karaokeErrorMessage(err));
      });
    return () => controller.abort();
  }, [service, songId, reload]);

  async function createDraft() {
    if (!loaded?.detail || mutation.current) return;
    const controller = new AbortController();
    mutation.current = controller;
    setCreating(true);
    setError("");
    try {
      const detail = await service.createDraft(
        loaded.detail.song_id,
        loaded.detail.revision,
        controller.signal,
      );
      if (!controller.signal.aborted) setLoaded({ ...loaded, detail });
    } catch (err) {
      if (!controller.signal.aborted) setError(karaokeErrorMessage(err));
    } finally {
      mutation.current = null;
      if (!controller.signal.aborted) setCreating(false);
    }
  }

  if (error)
    return (
      <StatusMessage tone="error">
        {error}
        <Button
          className="mt-3"
          fullWidth={false}
          onClick={() => {
            setError("");
            setReload((n) => n + 1);
          }}
          size="admin"
          variant="outline"
        >
          {t("karaoke.workspace.retryLoad")}
        </Button>
      </StatusMessage>
    );
  // A file selection before hydration cannot be replayed. Mount the
  // picker once it can handle changes, independently of AI capabilities.
  if (!hydrated || !loaded)
    return <AdminLoading label={t("karaoke.workspace.loadingCapabilities")} />;
  // Khi mở bài đã xuất bản mà chưa có nháp, yêu cầu tạo bản nháp trước. Mọi thao tác sau đó
  // chỉnh bản nháp và giữ nguyên bài bé đang hát.
  // Bài đang phát hành có thể chưa có nháp. Tạo nháp dựa trên revision đã đọc để không sửa trực
  // tiếp bản mà bé đang nghe.
  if (loaded.detail && !loaded.detail.draft)
    return (
      <Card className="bg-white p-5">
        <h1 className="text-xl font-extrabold text-ink">
          {t("karaoke.workspace.publishedTitle")}
        </h1>
        <p className="text-sm text-muted">
          {t("karaoke.workspace.publishedDesc")}
        </p>
        <div className="flex flex-wrap items-center gap-2.5">
          <Button
            disabled={creating}
            fullWidth={false}
            isLoading={creating}
            onClick={() => void createDraft()}
            size="admin"
          >
            {t("karaoke.workspace.createDraftToEdit")}
          </Button>
          <ButtonLink
            fullWidth={false}
            href="/admin/karaoke"
            size="admin"
            variant="outline"
          >
            {t("karaoke.workspace.backToList")}
          </ButtonLink>
        </div>
      </Card>
    );

  // Nhập và khôi phục MP3 dùng API riêng. Capabilities chỉ quyết định có mở thêm trình tách giọng hay không.
  if (!songId && !useLegacyWizard) {
    const wizardAvailable = Boolean(
      loaded.capabilities?.enabled && loaded.capabilities.configured,
    );
    return (
      <KaraokeSimpleUploadScreen
        simpleService={simpleService}
        onSwitchAdvanced={onSwitchAdvanced}
        onSwitchWizard={
          wizardAvailable ? () => setUseLegacyWizard(true) : undefined
        }
      />
    );
  }

  if (
    loaded.detail?.draft?.audio_layout &&
    !loaded.detail.processing_review?.required
  )
    return <KaraokeEditorScreen songId={songId} />;

  if (
    (!loaded.capabilities?.enabled || !loaded.capabilities.configured) &&
    !loaded.detail?.processing_review?.required &&
    !loaded.detail?.processing_summary
  )
    return (
      <div className="grid gap-5">
        <StatusMessage tone="info">
          {t("karaoke.workspace.autoNotReadyBanner")}
        </StatusMessage>
        <KaraokeEditorScreen songId={songId} />
      </div>
    );
  return (
    <KaraokeWizardScreen
      initial={loaded.detail}
      capabilities={loaded.capabilities}
    />
  );
}
