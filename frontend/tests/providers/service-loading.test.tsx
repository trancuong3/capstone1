import { renderHook } from "@testing-library/react";
import { useContext } from "react";
import { describe, expect, it, vi } from "vitest";

import {
  AdminServicesContext,
  AdminServicesProvider,
} from "@/components/providers/admin-services-provider";
import {
  AppServicesContext,
  AppServicesProvider,
} from "@/components/providers/app-services-provider";

const calls = vi.hoisted(() => ({
  modules: [] as string[],
  getCatalog: vi.fn(async () => ({ pictures: [] })),
  getOcrContribution: vi.fn(async () => ({ enabled: false })),
  triggerFlow2: vi.fn(async () => ({ queued: true })),
  signIn: vi.fn(),
  createAdminAuth: vi.fn(),
}));

vi.mock("@/lib/api/picture-description-service", () => {
  calls.modules.push("picture");
  return {
    createPictureDescriptionService: () => ({ getCatalog: calls.getCatalog }),
  };
});

vi.mock("@/lib/api/parent-private-book-service", () => {
  calls.modules.push("books");
  return {
    createAdminUserBooksQualityApi: () => ({}),
    createParentPrivateBookService: () => ({
      getOcrContribution: calls.getOcrContribution,
    }),
  };
});

vi.mock("@/lib/api/viread-training-service", () => {
  calls.modules.push("training");
  return {
    createVireadTrainingService: () => ({ triggerFlow2: calls.triggerFlow2 }),
  };
});

vi.mock("@/lib/supabase/admin-auth-service", () => ({
  createSupabaseAdminAuthService: () => {
    calls.createAdminAuth();
    return { signIn: calls.signIn };
  },
}));

describe("shared service startup", () => {
  it("loads each parent feature on first use and preserves optional methods", async () => {
    const { result, rerender } = renderHook(
      () => useContext(AppServicesContext),
      {
        wrapper: AppServicesProvider,
      },
    );
    const picture = result.current!.pictureDescriptionService!;
    const books = result.current!.parentPrivateBookService!;
    expect(books.getOcrContribution).toBeTypeOf("function");
    expect(calls.modules).not.toContain("picture");
    expect(calls.modules).not.toContain("books");

    const signal = new AbortController().signal;
    await expect(picture.getCatalog("child", signal)).resolves.toEqual({
      pictures: [],
    });
    expect(calls.getCatalog).toHaveBeenCalledExactlyOnceWith("child", signal);
    expect(calls.modules).toContain("picture");
    expect(calls.modules).not.toContain("books");
    rerender();
    expect(result.current!.pictureDescriptionService).toBe(picture);
    await expect(books.getOcrContribution!("book")).resolves.toEqual({
      enabled: false,
    });
    expect(calls.getOcrContribution).toHaveBeenCalledExactlyOnceWith("book");
    expect(calls.modules).toContain("books");
  });

  it("keeps admin authentication available without loading training", async () => {
    const { result } = renderHook(() => useContext(AdminServicesContext), {
      wrapper: AdminServicesProvider,
    });
    const { auth, vireadTraining } = result.current!;
    expect(auth.signIn).toBe(calls.signIn);
    expect(calls.modules).not.toContain("training");
    await expect(vireadTraining!.triggerFlow2!()).resolves.toEqual({
      queued: true,
    });
    expect(calls.modules).toContain("training");
    expect(calls.triggerFlow2).toHaveBeenCalledOnce();
  });

  it("reuses the layout's admin services on the nested sign-in route", () => {
    calls.createAdminAuth.mockClear();
    const { result } = renderHook(() => useContext(AdminServicesContext), {
      wrapper: ({ children }) => (
        <AdminServicesProvider>
          <AdminServicesProvider authMode="supabase">
            {children}
          </AdminServicesProvider>
        </AdminServicesProvider>
      ),
    });
    expect(result.current?.auth.signIn).toBe(calls.signIn);
    expect(calls.createAdminAuth).toHaveBeenCalledOnce();
  });
});
