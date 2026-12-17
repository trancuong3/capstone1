"use client";

import { useEffect, useRef, useState } from "react";
import { useApiActorGeneration } from "@/hooks/use-api-actor-generation";
import { getApiActorGeneration } from "@/lib/api/read-cache";

import type {
  PresenceCancelReason,
  ReadingPresenceService,
} from "@/lib/api/reading-presence-service";
import {
  createCameraPresenceSource,
  type PresenceSampleSource,
} from "@/lib/reading/presence-camera";
import { subscribePresenceOptIn } from "@/lib/reading/presence-opt-in";
import {
  PresenceMonitor,
  type PresenceContext,
  type PresenceEffect,
  type PresenceSample,
  type SessionPhase,
} from "@/lib/reading/presence-monitor";

export interface UseReadingPresenceOptions {
  readonly sessionId: string;
  readonly sessionPhase: SessionPhase;
  readonly service?: ReadingPresenceService;
  /** The monitor decided the reader is gone: pause at the current position. */
  readonly onPauseRequested: () => void;
  readonly onNotice: () => void;
  /** Injection points for tests. */
  readonly createSource?: () => PresenceSampleSource;
  readonly newEpisodeId?: () => string;
}

/**
 * Opt-in presence check. Does nothing (no camera, no network) unless the
 * parent turned the email reminder on AND the camera is already granted.
 */
export function useReadingPresence({
  sessionId,
  sessionPhase,
  service,
  onPauseRequested,
  onNotice,
  createSource,
  newEpisodeId,
}: UseReadingPresenceOptions): {
  optedIn: boolean;
  watching: boolean;
  checking: boolean;
} {
  const actor = useApiActorGeneration();
  const [settings, setSettings] = useState<{
    service: ReadingPresenceService;
    actor: number;
    enabled: boolean;
  } | null>(null);
  const checking = Boolean(
    service && (settings?.service !== service || settings.actor !== actor),
  );
  const optedIn = Boolean(service && !checking && settings?.enabled);
  const [watching, setWatching] = useState(false);
  const optedInRef = useRef(false);
  const phaseRef = useRef<SessionPhase>(sessionPhase);
  const visibleRef = useRef(true);
  const cameraGrantedRef = useRef(false);
  const monitorRef = useRef<PresenceMonitor | null>(null);
  const alertsRef = useRef(new Map<string, Promise<string | null>>());
  const callbacksRef = useRef({ onPauseRequested, onNotice });

  useEffect(() => {
    callbacksRef.current = { onPauseRequested, onNotice };
  });

  function context(): PresenceContext {
    return {
      optedIn: optedInRef.current,
      sessionPhase: phaseRef.current,
      appVisible: visibleRef.current,
      cameraGranted: cameraGrantedRef.current,
    };
  }

  function run(effects: readonly PresenceEffect[]) {
    for (const effect of effects) {
      if (effect.type === "PAUSE_SESSION")
        callbacksRef.current.onPauseRequested();
      else if (effect.type === "SHOW_NOTICE") callbacksRef.current.onNotice();
      else if (effect.type === "ARM_ALERT") {
        if (!service) continue;
        // Failure to arm is silent: no alert means no email, never a false one.
        // Giữ cả yêu cầu đang chờ theo mã lần vắng. Bé có
        // thể trở lại trước khi máy chủ trả mã cảnh báo.
        alertsRef.current.set(
          effect.episodeId,
          service
            .armAlert(sessionId, effect.episodeId)
            .then((alert) => alert.id)
            .catch(() => null),
        );
      } else {
        // Xác nhận hoặc hủy phải đợi đúng yêu cầu tạo cảnh báo. Nếu tạo thất bại thì không có
        // mã để gửi tiếp.
        const pending = alertsRef.current.get(effect.episodeId);
        if (!pending || !service) continue;
        if (effect.type === "CONFIRM_ALERT") {
          void pending.then((id) =>
            id ? service.confirmAlert(id).catch(() => undefined) : undefined,
          );
        } else {
          const reason: PresenceCancelReason =
            effect.reason === "CAMERA_UNAVAILABLE"
              ? "APP_BACKGROUND"
              : effect.reason;
          alertsRef.current.delete(effect.episodeId);
          void pending.then((id) =>
            id
              ? service.cancelAlert(id, reason).catch(() => undefined)
              : undefined,
          );
        }
      }
    }
  }

  function feed(sample: PresenceSample | null) {
    const monitor = monitorRef.current;
    if (!monitor) return;
    run(monitor.update(context(), sample, performance.now()));
    setWatching(monitor.isWatching);
  }

  // Parent's server-side setting, plus instant updates from the settings dialog.
  useEffect(() => {
    if (!service) return;
    const request = new AbortController();
    function apply(enabled: boolean) {
      if (!service || actor !== getApiActorGeneration()) return;
      optedInRef.current = enabled;
      setSettings({ service, actor, enabled });
      if (!enabled) feed(null);
    }
    void service.getSettings(request.signal).then(
      (result) => {
        if (!request.signal.aborted) apply(result.emailEnabled);
      },
      () => {
        if (!request.signal.aborted) apply(false);
      },
    );
    const unsubscribe = subscribePresenceOptIn((enabled) => {
      // A choice just saved by the parent supersedes even an in-flight GET.
      request.abort();
      apply(enabled);
    });
    return () => {
      request.abort();
      unsubscribe();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [service, actor]);

  // The session phase changes the meaning of every sample.
  useEffect(() => {
    phaseRef.current = sessionPhase;
    feed(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionPhase]);

  // Camera + monitor lifecycle.
  useEffect(() => {
    // Chỉ theo dõi khi phụ huynh đã bật tính năng và có dịch vụ cho phiên hiện tại.
    if (!optedIn || !service) return;
    const monitor = new PresenceMonitor(
      newEpisodeId ?? (() => crypto.randomUUID()),
    );
    monitorRef.current = monitor;
    const source = (createSource ?? (() => createCameraPresenceSource()))();
    let version = 0;
    let running = false;
    optedInRef.current = true;
    function onVisibility() {
      if (document.visibilityState === "hidden") return onBackground();
      if (running || actor !== getApiActorGeneration()) return;
      visibleRef.current = true;
      running = true;
      const ticket = ++version;
      const current = () =>
        ticket === version && actor === getApiActorGeneration();
      void source
        .start((sample) => {
          if (current() && document.visibilityState !== "hidden") feed(sample);
        })
        .then((result) => {
          if (!current()) return;
          cameraGrantedRef.current = result === "started";
          if (result !== "started") setWatching(false);
        })
        .catch(() => {
          if (!current()) return;
          source.stop();
          cameraGrantedRef.current = false;
          feed(null);
        });
    }
    function onBackground() {
      ++version;
      visibleRef.current = false;
      if (running) source.stop();
      running = false;
      cameraGrantedRef.current = false;
      feed(null);
    }
    document.addEventListener("visibilitychange", onVisibility);
    document.addEventListener("viread:android-background", onBackground);
    document.addEventListener("freeze", onBackground);
    window.addEventListener("pagehide", onBackground);
    window.addEventListener("pageshow", onVisibility);
    onVisibility();

    return () => {
      ++version;
      document.removeEventListener("visibilitychange", onVisibility);
      document.removeEventListener("viread:android-background", onBackground);
      document.removeEventListener("freeze", onBackground);
      window.removeEventListener("pagehide", onBackground);
      window.removeEventListener("pageshow", onVisibility);
      // Dừng nguồn camera khi rời phiên hoặc tắt theo
      // dõi để lần đọc sau không nhận mẫu từ phiên cũ.
      source.stop();
      // Leaving the screen / switching off cancels anything still waiting.
      optedInRef.current = false;
      feed(null);
      monitorRef.current = null;
      cameraGrantedRef.current = false;
      setWatching(false);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [optedIn, service, sessionId, actor]);

  return { optedIn, watching, checking };
}
