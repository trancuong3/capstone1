"use client";

import {
  createContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";

import {
  AuthServiceError,
  type AuthFailureReason,
  type AuthService,
} from "@/lib/api/auth-service";
import { dispatchI18nAuthSync } from "@/components/i18n/i18n-provider";
import { clearPrivateMediaMemoryCache } from "@/lib/api/api-client";
import {
  broadcastActorSwitch,
  clearGlobalTasksMemoryCache,
} from "@/lib/api/global-tasks-service";
import { resetApiReadCacheForActorSwitch } from "@/lib/api/read-cache";
import { clearStoredScanJobIds } from "@/lib/cache/scan-job-storage";
import { clearStoredParentUploadReceipts } from "@/lib/cache/parent-upload-receipt-storage";
import { clearPersistedSelectedChild } from "@/lib/cache/selected-child-storage";
import { clearUserCache } from "@/lib/cache/user-query-cache";
import { wipeOfflineAccountData } from "@/lib/offline/offline-hygiene";
import { registerOfflineServiceWorker } from "@/lib/offline/register-offline-sw";
import { createSupabaseAuthService } from "@/lib/supabase/auth-service";
import type { AuthSessionSnapshot, AuthStateEvent } from "@/types/auth";

export const AuthServiceContext = createContext<AuthService | null>(null);

export interface AuthRuntimeState {
  hasProvider?: boolean;
  initialUserId?: string | null;
  initializationFailure: AuthFailureReason | null;
  isPasswordRecovery: boolean;
  lastEvent: AuthStateEvent | null;
  mode: "supabase";
  session: AuthSessionSnapshot | null;
  status: "initializing" | "ready" | "error";
}

const defaultAuthRuntimeState: AuthRuntimeState = {
  hasProvider: false,
  initialUserId: null,
  initializationFailure: null,
  isPasswordRecovery: false,
  lastEvent: null,
  mode: "supabase",
  session: null,
  status: "initializing",
};

export const AuthRuntimeContext = createContext<AuthRuntimeState>(
  defaultAuthRuntimeState,
);

interface AuthServiceProviderProps {
  children: ReactNode;
  initialUserId?: string | null;

  /*
   * Giữ lại các props này để tương thích
   * với các page hiện tại của project.
   *
   * Auth hiện tại luôn sử dụng Supabase,
   * không sử dụng Mock Auth nữa.
   */
  mode: "mock" | "supabase";
  scenario: string;
}

/**
 * Cấp AuthService và trạng thái phiên cho các màn hình con.
 * Khi đăng xuất hoặc đổi tài khoản, xóa cache dữ liệu riêng và hồ sơ bé đang chọn.
 */
export function AuthServiceProvider({
  children,
  initialUserId = null,
}: AuthServiceProviderProps) {
  const service = useMemo<AuthService>(() => createSupabaseAuthService(), []);
  const lastUserIdRef = useRef<string | null>(initialUserId);

  const [runtime, setRuntime] = useState<AuthRuntimeState>(() => ({
    ...defaultAuthRuntimeState,
    hasProvider: true,
    initialUserId,
    mode: "supabase",
    status: "initializing",
  }));

  useEffect(() => {
    let isActive = true;

    // Đăng ký lắng nghe trước initialize() để nhận cả phiên khôi phục từ cookie lẫn sự kiện
    // từ liên kết đặt lại mật khẩu.
    const unsubscribe = service.onAuthStateChange((event, session) => {
      if (!isActive) return;

      const nextUserId = session?.user?.id ?? null;
      // Xóa dữ liệu tài khoản cũ trước khi các màn hình đọc trạng thái phiên mới.
      if (event === "SIGNED_OUT" || !nextUserId) {
        const previousUserId = lastUserIdRef.current;
        const hadPreviousUser = previousUserId !== null;
        void wipeOfflineAccountData({
          parentAccountId: previousUserId,
          reason: event === "SIGNED_OUT" ? "logout" : "auth_clear",
        }).catch(() => undefined);
        clearUserCache();
        clearPersistedSelectedChild();
        clearStoredScanJobIds();
        clearStoredParentUploadReceipts();
        clearGlobalTasksMemoryCache();
        clearPrivateMediaMemoryCache();
        resetApiReadCacheForActorSwitch();
        if (hadPreviousUser || event === "SIGNED_OUT") {
          broadcastActorSwitch();
        }
        lastUserIdRef.current = null;
        if (event === "SIGNED_OUT") {
          dispatchI18nAuthSync({ userId: null, preferredLocale: null });
        }
      } else if (
        lastUserIdRef.current &&
        lastUserIdRef.current !== nextUserId
      ) {
        // Người dùng có thể đổi tài khoản ngay trong tab khác mà không phát SIGNED_OUT ở
        // đây. Dọn dữ liệu theo ID trước đó rồi mới ghi nhận ID mới.
        // Người dùng mới có thể vào ngay mà không phát sinh sự kiện đăng xuất riêng. Dọn dữ
        // liệu gắn với tài khoản trước ngay tại điểm đổi ID.
        void wipeOfflineAccountData({
          parentAccountId: lastUserIdRef.current,
          reason: "account_switch",
        }).catch(() => undefined);
        clearUserCache(lastUserIdRef.current);
        clearPersistedSelectedChild(nextUserId);
        clearStoredScanJobIds(nextUserId);
        clearStoredParentUploadReceipts();
        clearGlobalTasksMemoryCache();
        clearPrivateMediaMemoryCache();
        resetApiReadCacheForActorSwitch();
        broadcastActorSwitch();
        lastUserIdRef.current = nextUserId;
        void registerOfflineServiceWorker();
      } else {
        lastUserIdRef.current = nextUserId;
        void registerOfflineServiceWorker();
      }

      // Chỉ sự kiện phục hồi kèm phiên mở luồng đặt lại mật khẩu. Làm mới token giữ nguyên ngữ
      // cảnh, còn đăng nhập hoặc đăng xuất sẽ kết thúc nó.
      setRuntime((current) => ({
        ...current,
        initialUserId: nextUserId,

        isPasswordRecovery:
          event === "PASSWORD_RECOVERY"
            ? Boolean(session)
            : event === "SIGNED_IN" || event === "SIGNED_OUT"
              ? false
              : current.isPasswordRecovery,

        lastEvent: event,
        mode: "supabase",
        session,
      }));
    });

    void service
      .initialize()
      .then(() => {
        if (!isActive) return;

        setRuntime((current) => ({
          ...current,
          mode: "supabase",
          status: "ready",
        }));
      })
      .catch((error: unknown) => {
        if (!isActive) return;

        setRuntime((current) => ({
          ...current,
          initializationFailure:
            error instanceof AuthServiceError ? error.reason : "unexpected",
          mode: "supabase",
          status: "error",
        }));
      });

    return () => {
      isActive = false;
      unsubscribe();
    };
  }, [service]);

  return (
    <AuthRuntimeContext.Provider value={runtime}>
      <AuthServiceContext.Provider value={service}>
        {children}
      </AuthServiceContext.Provider>
    </AuthRuntimeContext.Provider>
  );
}
