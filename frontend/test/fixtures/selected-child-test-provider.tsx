"use client";

import type { ReactNode } from "react";

import { AuthRuntimeContext } from "@/components/auth/auth-service-provider";
import { AppStoreProvider } from "@/components/providers/app-store-provider";

export function WithSelectedChild({
  childId,
  parentId,
  children,
}: {
  childId: string;
  parentId?: string;
  children: ReactNode;
}) {
  const store = (
    <AppStoreProvider initialChildId={childId}>{children}</AppStoreProvider>
  );
  if (!parentId) return store;
  return (
    <AuthRuntimeContext.Provider
      value={{
        mode: "supabase",
        status: "ready",
        lastEvent: "SIGNED_IN",
        isPasswordRecovery: false,
        initializationFailure: null,
        session: {
          user: {
            id: parentId,
            email: "parent@example.test",
            display_name: "Parent",
          },
          expires_at: null,
        },
      }}
    >
      {store}
    </AuthRuntimeContext.Provider>
  );
}
