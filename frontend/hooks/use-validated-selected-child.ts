"use client";

import { useRouter } from "next/navigation";
import { useEffect, useMemo, useRef, useState } from "react";

import {
  areEquivalentChildProfiles,
  useAppStore,
} from "@/components/providers/app-store-provider";
import { useAuthRuntime } from "@/hooks/use-auth-runtime";
import { useChildService } from "@/hooks/use-child-service";
import { isServiceError } from "@/lib/api/service-error";
import { qrSelectionPath } from "@/lib/books/qr-book-link";
import {
  DEFAULT_USER_CACHE_TTL_MS,
  invalidateUserCacheKey,
  readUserCacheWithStale,
} from "@/lib/cache/user-query-cache";
import { hydrateTeacherVoiceFromChildProfile } from "@/lib/reading/session-voice-lock";
import type { ChildProfileDTO } from "@/types/child";
import type { DashboardSummaryDTO } from "@/types/profile";

type ChildLoadState =
  | { status: "loading"; childId: string | null }
  | { status: "ready"; childId: string; child: ChildProfileDTO }
  | { status: "redirecting"; childId: null }
  | { status: "error"; childId: string };

function findCachedChild(
  userId: string | null | undefined,
  childId: string,
): ChildProfileDTO | null {
  if (!userId || !childId) return null;

  const summary = readUserCacheWithStale<DashboardSummaryDTO>(
    userId,
    "dashboard-summary",
  );
  const fromSummary = summary?.data.children.find(
    (candidate) => candidate.id === childId,
  );
  if (fromSummary) return fromSummary;

  const children = readUserCacheWithStale<ChildProfileDTO[]>(
    userId,
    "children",
  );
  return children?.data.find((candidate) => candidate.id === childId) ?? null;
}

function findFreshCachedChild(
  userId: string | null | undefined,
  childId: string,
): ChildProfileDTO | null {
  if (!userId || !childId) return null;

  const summary = readUserCacheWithStale<DashboardSummaryDTO>(
    userId,
    "dashboard-summary",
    DEFAULT_USER_CACHE_TTL_MS,
  );
  if (summary && !summary.isStale) {
    const fromSummary = summary.data.children.find(
      (candidate) => candidate.id === childId,
    );
    if (fromSummary) return fromSummary;
  }

  const children = readUserCacheWithStale<ChildProfileDTO[]>(
    userId,
    "children",
    DEFAULT_USER_CACHE_TTL_MS,
  );
  if (children && !children.isStale) {
    return children.data.find((candidate) => candidate.id === childId) ?? null;
  }

  return null;
}

const stableImmediateChildCache = new Map<string, ChildProfileDTO>();

function stabilizeImmediateChild(
  cacheKey: string,
  candidate: ChildProfileDTO | null,
): ChildProfileDTO | null {
  if (!candidate) return null;
  const cached = stableImmediateChildCache.get(cacheKey);
  if (cached && areEquivalentChildProfiles(cached, candidate)) {
    return cached;
  }
  if (stableImmediateChildCache.size >= 32) {
    stableImmediateChildCache.clear();
  }
  stableImmediateChildCache.set(cacheKey, candidate);
  return candidate;
}

/**
 * Khôi phục trẻ đã chọn theo tài khoản và xác nhận qua service/cache gắn với người dùng.
 * Đổi tài khoản hoặc đổi trẻ sẽ vô hiệu hóa request cũ; quyền sở hữu cuối cùng vẫn được API kiểm tra.
 */
export function useValidatedSelectedChild(
  initialCheckTimeoutMs?: number,
  requestedChildId?: string | null,
) {
  const { replace } = useRouter();
  const replaceRef = useRef(replace);
  useEffect(() => {
    replaceRef.current = replace;
  }, [replace]);
  const authRuntime = useAuthRuntime();
  const childService = useChildService();
  const userId = authRuntime?.session?.user?.id ?? null;
  const {
    selectedChildId: storedChildId,
    validatedSelectedChild,
    selectChild,
    clearSelectedChild,
    setValidatedSelectedChild,
  } = useAppStore();
  // A book link can target another child in the family. Never display or
  // broadcast that selection until the current account has verified it.
  const linkedChildId = requestedChildId?.trim() || null;
  const waitingForAuthInit =
    Boolean(authRuntime.hasProvider) && authRuntime.status === "initializing";
  // Bind a link to the selection at navigation time. A newer choice, including
  // a broadcast from another tab while this request is pending, takes priority.
  const linkTarget = waitingForAuthInit ? null : linkedChildId;
  const [link, setLink] = useState({
    userId,
    target: linkTarget,
    from: storedChildId,
    pending: Boolean(linkTarget && linkTarget !== storedChildId),
  });
  if (link.userId !== userId || link.target !== linkTarget) {
    setLink({
      userId,
      target: linkTarget,
      from: storedChildId,
      pending: Boolean(linkTarget && linkTarget !== storedChildId),
    });
  } else if (link.pending && link.from !== storedChildId) {
    setLink({ ...link, pending: false });
  }
  const switchingReader = link.pending && link.from === storedChildId;
  const selectedChildId = switchingReader ? linkTarget : storedChildId;
  const adoptedReader = useRef<ChildProfileDTO | null>(null);
  const [retryKey, setRetryKey] = useState(0);
  const [state, setState] = useState<ChildLoadState>({
    status: "loading",
    childId: null,
  });
  const requestEpochRef = useRef(0);
  const consumedQueryChildRef = useRef(false);

  // Chỉ hiển thị ngay hồ sơ tìm thấy trong bộ nhớ của đúng tài khoản. Sau đó kiểm tra độ
  // mới trước khi quyết định tải lại.
  const immediateChild = useMemo<ChildProfileDTO | null>(() => {
    if (!selectedChildId || switchingReader) return null;
    const candidate =
      validatedSelectedChild?.id === selectedChildId
        ? validatedSelectedChild
        : findCachedChild(userId, selectedChildId);
    return stabilizeImmediateChild(
      `${userId ?? "anon"}:${selectedChildId}`,
      candidate,
    );
  }, [selectedChildId, switchingReader, userId, validatedSelectedChild]);
  const immediateChildRef = useRef<ChildProfileDTO | null>(immediateChild);
  const validatedSelectedChildRef = useRef<ChildProfileDTO | null>(
    validatedSelectedChild,
  );
  useEffect(() => {
    immediateChildRef.current = immediateChild;
    validatedSelectedChildRef.current = validatedSelectedChild;
  }, [immediateChild, validatedSelectedChild]);

  useEffect(() => {
    if (waitingForAuthInit) {
      return;
    }

    let active = true;
    const requestEpoch = ++requestEpochRef.current;

    // Nếu chưa có lựa chọn, thử nhận mã bé từ liên kết một lần. Mã này vẫn phải đi qua bước tìm
    // hồ sơ theo tài khoản.
    if (!selectedChildId) {
      // Chỉ lấy mã bé từ đường dẫn khi chưa có lựa chọn. Mã này vẫn phải qua bước xác minh
      // hồ sơ như khi chọn trên giao diện.
      if (
        requestedChildId === undefined &&
        !consumedQueryChildRef.current &&
        typeof window !== "undefined"
      ) {
        const queryChildId = new URLSearchParams(window.location.search)
          .get("childId")
          ?.trim();
        if (queryChildId) {
          selectChild(queryChildId);
          return () => {
            active = false;
          };
        }
        consumedQueryChildRef.current = true;
      }
      replaceRef.current(qrSelectionPath("missing", window.location));
      return () => {
        active = false;
      };
    }

    consumedQueryChildRef.current = true;
    const requestChildId = selectedChildId;
    // Selecting the validated reader updates the store and re-runs this effect.
    // Acknowledge that update without fetching the same profile a second time.
    const adopted = adoptedReader.current;
    adoptedReader.current = null;
    if (
      !switchingReader &&
      adopted &&
      adopted === validatedSelectedChildRef.current &&
      adopted.id === requestChildId &&
      adopted.parent_id === userId
    ) {
      return;
    }
    const freshCachedChild =
      !switchingReader && retryKey === 0
        ? findFreshCachedChild(userId, requestChildId)
        : null;
    if (freshCachedChild) {
      if (
        !areEquivalentChildProfiles(
          validatedSelectedChildRef.current,
          freshCachedChild,
        )
      ) {
        setValidatedSelectedChild(freshCachedChild);
      }
      return () => {
        active = false;
      };
    }

    const hadImmediateChild = Boolean(immediateChildRef.current);
    // Chỉ giới hạn bước chờ hồ sơ ban đầu. Khi đã có hồ sơ, để lần
    // kiểm tra quyền đang chạy tiếp tục nhận cả phản hồi thu hồi quyền.
    const controller =
      !hadImmediateChild && initialCheckTimeoutMs
        ? new AbortController()
        : null;
    const deadline = controller
      ? globalThis.setTimeout(() => {
          if (!active || requestEpoch !== requestEpochRef.current) return;
          active = false;
          controller.abort();
          setState({ status: "error", childId: requestChildId });
        }, initialCheckTimeoutMs)
      : undefined;
    const lookup = controller
      ? childService.get(selectedChildId, controller.signal)
      : childService.get(selectedChildId);
    void lookup
      .then((child) => {
        // Bỏ qua phản hồi của lần chọn cũ sau khi đổi bé hoặc rời trang để dữ liệu đến muộn
        // không thay thế báo cáo đang xem.
        if (!active || requestEpoch !== requestEpochRef.current) return;
        if (
          child.id !== requestChildId ||
          (linkedChildId && (!userId || child.parent_id !== userId))
        ) {
          if (!switchingReader) clearSelectedChild();
          invalidateUserCacheKey(userId, "dashboard-summary");
          invalidateUserCacheKey(userId, "children");
          setState({ status: "redirecting", childId: null });
          replaceRef.current(qrSelectionPath("invalid", window.location));
          return;
        }
        if (switchingReader) {
          adoptedReader.current = child;
          selectChild(child.id);
        }
        hydrateTeacherVoiceFromChildProfile(child);
        setValidatedSelectedChild(child);
        setState((current) =>
          current.status === "ready" &&
          current.childId === requestChildId &&
          areEquivalentChildProfiles(current.child, child)
            ? current
            : { status: "ready", childId: requestChildId, child },
        );
      })
      .catch((error: unknown) => {
        if (!active || requestEpoch !== requestEpochRef.current) return;
        // Xóa lựa chọn khi hồ sơ không còn hợp lệ hoặc mất quyền. Lỗi mạng tạm thời giữ nguyên
        // mã để còn có thể thử lại.
        if (
          isServiceError(error) &&
          ["AUTH_REQUIRED", "FORBIDDEN", "RESOURCE_NOT_FOUND"].includes(
            error.code,
          )
        ) {
          if (!switchingReader) clearSelectedChild();
          invalidateUserCacheKey(userId, "dashboard-summary");
          invalidateUserCacheKey(userId, "children");
          setState({ status: "redirecting", childId: null });
          replaceRef.current(qrSelectionPath("invalid", window.location));
          return;
        }
        if (!hadImmediateChild) {
          setState({ status: "error", childId: requestChildId });
        }
      })
      .finally(() => globalThis.clearTimeout(deadline));

    return () => {
      active = false;
      globalThis.clearTimeout(deadline);
      controller?.abort();
    };
  }, [
    childService,
    clearSelectedChild,
    initialCheckTimeoutMs,
    linkedChildId,
    requestedChildId,
    retryKey,
    selectChild,
    selectedChildId,
    switchingReader,
    setValidatedSelectedChild,
    userId,
    waitingForAuthInit,
  ]);

  // Trong lúc kiểm tra, chỉ cho màn báo cáo thấy hồ sơ có mã trùng lựa chọn hiện tại. Không
  // để lộ dữ liệu của bé vừa xem.
  const visibleState = useMemo<ChildLoadState>(() => {
    if (waitingForAuthInit) {
      return { status: "loading", childId: selectedChildId };
    }
    if (!selectedChildId) {
      return { status: "redirecting", childId: null };
    }
    if (state.status === "redirecting") {
      return state;
    }
    if (switchingReader) {
      return state.status === "error" && state.childId === selectedChildId
        ? state
        : { status: "loading", childId: selectedChildId };
    }
    if (
      state.childId === selectedChildId &&
      state.status === "ready" &&
      (!userId || state.child.parent_id === userId)
    ) {
      return state;
    }
    if (immediateChild) {
      return {
        status: "ready",
        childId: selectedChildId,
        child: immediateChild,
      };
    }
    if (state.childId === selectedChildId && state.status !== "ready") {
      return state;
    }
    return { status: "loading", childId: selectedChildId };
  }, [
    immediateChild,
    selectedChildId,
    state,
    switchingReader,
    userId,
    waitingForAuthInit,
  ]);

  const visibleChild =
    visibleState.status === "ready" ? visibleState.child : null;
  useEffect(() => {
    if (visibleChild) {
      hydrateTeacherVoiceFromChildProfile(visibleChild);
    }
  }, [visibleChild]);

  return {
    state: visibleState,
    selectedChildId,
    retry: () => {
      if (visibleState.status === "error") {
        setState({ status: "loading", childId: selectedChildId });
      }
      setRetryKey((key) => key + 1);
    },
  };
}
