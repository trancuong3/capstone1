"use client";

import { Camera, Mic } from "lucide-react";
import { useState } from "react";

import { Button, ButtonLink } from "@/components/common/button";
import { StatusMessage } from "@/components/common/status-message";
import { useI18n } from "@/hooks/use-i18n";
import { useReadingServices } from "@/hooks/use-reading-services";
import type { DeviceKind, DevicePermissionCheckResult } from "@/types/reading";

export default function DeviceCheckPage() {
  const { t } = useI18n();
  const { devicePermissionService } = useReadingServices();
  const [checking, setChecking] = useState<DeviceKind | null>(null);
  const [results, setResults] = useState<
    Partial<
      Record<
        DeviceKind,
        Pick<DevicePermissionCheckResult, "verified" | "message">
      >
    >
  >({});

  async function check(kind: DeviceKind) {
    setChecking(kind);
    try {
      const result = await devicePermissionService.requestAccess(kind);
      setResults((current) => ({ ...current, [kind]: result }));
    } catch {
      const message = t(
        kind === "microphone"
          ? "errors.devicePermission.genericMic"
          : "errors.devicePermission.genericCamera",
      );
      setResults((current) => ({
        ...current,
        [kind]: { verified: false, message },
      }));
    } finally {
      setChecking(null);
    }
  }

  return (
    <section className="mx-auto flex w-full max-w-3xl flex-col gap-5">
      <h1 className="text-heading font-extrabold text-ink">
        {t("navigation.parent.devicePermissions")}
      </h1>
      <p className="text-body text-muted">
        {t("reading.preparation.micPrivacyNote")}
      </p>
      <div className="grid gap-4 sm:grid-cols-2">
        {(["microphone", "camera"] as const).map((kind) => {
          const Icon = kind === "microphone" ? Mic : Camera;
          const result = results[kind];
          return (
            <div
              key={kind}
              className="flex flex-col gap-3 rounded-card border border-border bg-white p-4"
            >
              <Button
                disabled={checking !== null}
                isLoading={checking === kind}
                onClick={() => void check(kind)}
                type="button"
              >
                <Icon aria-hidden="true" className="size-5" />
                {checking === kind
                  ? t("reading.preparation.checking")
                  : t(
                      kind === "microphone"
                        ? "reading.preparation.checkMic"
                        : "reading.preparation.checkCamera",
                    )}
              </Button>
              {result && checking !== kind ? (
                <StatusMessage tone={result.verified ? "success" : "error"}>
                  {result.message}
                </StatusMessage>
              ) : null}
            </div>
          );
        })}
      </div>
      <ButtonLink
        href="/dashboard"
        variant="secondary"
        fullWidth={false}
        className="self-start"
      >
        {t("navigation.parent.dashboard")}
      </ButtonLink>
    </section>
  );
}
