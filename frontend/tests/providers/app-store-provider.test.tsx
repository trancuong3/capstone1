import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { StrictMode, useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  AuthRuntimeContext,
  type AuthRuntimeState,
} from "@/components/auth/auth-service-provider";
import {
  AppServicesContext,
  type AppServices,
} from "@/components/providers/app-services-provider";
import {
  AppStoreProvider,
  useAppStore,
} from "@/components/providers/app-store-provider";
import { useValidatedSelectedChild } from "@/hooks/use-validated-selected-child";
import { clearApiReadCache, runCoalescedApiGet } from "@/lib/api/read-cache";
import { ServiceError } from "@/lib/api/service-error";
import {
  clearUserCache,
  DEFAULT_USER_CACHE_TTL_MS,
  writeUserCache,
} from "@/lib/cache/user-query-cache";
import {
  getSpeechUploadGrant,
  resetVoiceLockAndPolicyForTests,
  setVoicePolicyPreferences,
} from "@/lib/reading/session-voice-lock";
import type { ChildProfileDTO } from "@/types/child";

const { replaceMock } = vi.hoisted(() => ({ replaceMock: vi.fn() }));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), replace: replaceMock, refresh: vi.fn() }),
}));

function makeAuthRuntime(
  userId: string | null,
  overrides: Partial<AuthRuntimeState> = {},
): AuthRuntimeState {
  return {
    hasProvider: true,
    initializationFailure: null,
    isPasswordRecovery: false,
    lastEvent: userId ? "SIGNED_IN" : "SIGNED_OUT",
    mode: "supabase",
    session: userId
      ? {
          expires_at: null,
          user: {
            id: userId,
            email: `${userId}@example.com`,
            display_name: userId,
          },
        }
      : null,
    status: "ready",
    ...overrides,
  };
}

function makeChild(id: string, parentId: string): ChildProfileDTO {
  return {
    id,
    parent_id: parentId,
    alias: "Bé An",
    grade: 2,
    settings: {},
    created_at: "2026-11-26T00:00:00Z",
  };
}

function ValidatedProbe({ requested }: { requested?: string | null } = {}) {
  const { selectedChildId } = useAppStore();
  const { state } = useValidatedSelectedChild(undefined, requested);
  return (
    <div>
      <output aria-label="Probe selected">{selectedChildId ?? "none"}</output>
      <output aria-label="Probe status">{state.status}</output>
      <output aria-label="Visible reader">
        {state.status === "ready" ? state.child.id : "none"}
      </output>
    </div>
  );
}

function StoreControls() {
  const { selectedChildId, selectChild, clearSelectedChild } = useAppStore();
  return (
    <div>
      <output aria-label="Selected child">{selectedChildId ?? "none"}</output>
      <button onClick={() => selectChild("child-one")} type="button">
        Select one
      </button>
      <button onClick={() => selectChild("child-two")} type="button">
        Select two
      </button>
      <button onClick={() => selectChild("child-three")} type="button">
        Select three
      </button>
      <button onClick={clearSelectedChild} type="button">
        Clear
      </button>
    </div>
  );
}

function NavigationHarness() {
  const [route, setRoute] = useState("dashboard");
  return (
    <AppStoreProvider>
      <StoreControls />
      <button onClick={() => setRoute("books")} type="button">
        Navigate
      </button>
      <output aria-label="Route">{route}</output>
    </AppStoreProvider>
  );
}

describe("AppStoreProvider", () => {
  beforeEach(() => {
    window.sessionStorage.clear();
    window.localStorage.clear();
    clearUserCache();
    replaceMock.mockReset();
  });

  afterEach(() => {
    window.sessionStorage.clear();
    window.localStorage.clear();
    clearUserCache();
  });

  it("only restores an upload choice for its verified parent on a fresh mount", () => {
    const mount = (id: string | null) =>
      render(
        <AuthRuntimeContext.Provider
          value={makeAuthRuntime(
            id,
            id ? {} : { lastEvent: null, status: "initializing" },
          )}
        >
          <AppStoreProvider>
            <StoreControls />
          </AppStoreProvider>
        </AuthRuntimeContext.Provider>,
      );
    const first = mount("parent-a");
    setVoicePolicyPreferences({
      providerMode: "local_with_google_fallback",
      allowGoogleSttFallback: true,
    });
    const granted = getSpeechUploadGrant();
    expect(granted).toBeTruthy();
    first.unmount();
    resetVoiceLockAndPolicyForTests();
    const loading = mount(null);
    expect(getSpeechUploadGrant()).toBeNull();
    loading.unmount();
    const restored = mount("parent-a");
    expect(getSpeechUploadGrant()).toBe(granted);
    restored.unmount();
    resetVoiceLockAndPolicyForTests();
    mount("parent-b");
    expect(getSpeechUploadGrant()).toBeNull();
  });

  it("does not abort an in-flight API read on initial provider mount", async () => {
    let sharedSignal: AbortSignal | undefined;
    let finishRead!: (value: string) => void;
    const read = runCoalescedApiGet(
      "/reading/sessions/test",
      "test-token",
      undefined,
      (signal) => {
        sharedSignal = signal;
        return new Promise<string>((resolve, reject) => {
          finishRead = resolve;
          signal.addEventListener(
            "abort",
            () => reject(new Error("Read aborted")),
            { once: true },
          );
        });
      },
    ).then(
      (value) => ({ value }),
      (error: unknown) => ({ error }),
    );

    try {
      render(
        <AppStoreProvider>
          <StoreControls />
        </AppStoreProvider>,
      );
      expect(sharedSignal?.aborted).toBe(false);
      finishRead("loaded");
      await expect(read).resolves.toEqual({ value: "loaded" });
    } finally {
      clearApiReadCache();
      await read;
    }
  });

  it("starts empty, selects one child at a time, and clears the selection", async () => {
    const user = userEvent.setup();
    render(
      <AppStoreProvider>
        <StoreControls />
      </AppStoreProvider>,
    );
    const selected = screen.getByLabelText("Selected child");
    expect(selected).toHaveTextContent("none");
    await user.click(screen.getByRole("button", { name: "Select one" }));
    expect(selected).toHaveTextContent("child-one");
    await user.click(screen.getByRole("button", { name: "Select two" }));
    expect(selected).toHaveTextContent("child-two");
    await user.click(screen.getByRole("button", { name: "Clear" }));
    expect(selected).toHaveTextContent("none");
  });

  it("keeps the in-memory selection across navigation under the parent layout", async () => {
    const user = userEvent.setup();
    render(<NavigationHarness />);
    await user.click(screen.getByRole("button", { name: "Select one" }));
    await user.click(screen.getByRole("button", { name: "Navigate" }));
    expect(screen.getByLabelText("Route")).toHaveTextContent("books");
    expect(screen.getByLabelText("Selected child")).toHaveTextContent(
      "child-one",
    );
  });

  it("does not use browser storage when unauthenticated and starts empty after a provider remount", async () => {
    const getItem = vi.spyOn(Storage.prototype, "getItem");
    const { unmount } = render(
      <AppStoreProvider>
        <StoreControls />
      </AppStoreProvider>,
    );
    await userEvent
      .setup()
      .click(screen.getByRole("button", { name: "Select one" }));
    expect(getItem).not.toHaveBeenCalled();
    unmount();
    render(
      <AppStoreProvider>
        <StoreControls />
      </AppStoreProvider>,
    );
    expect(screen.getByLabelText("Selected child")).toHaveTextContent("none");
    expect(getItem).not.toHaveBeenCalled();
    getItem.mockRestore();
  });

  it("persists selectedChildId in user-scoped sessionStorage across F5 reload and auth hydration", async () => {
    const user = userEvent.setup();
    const firstMount = render(
      <AuthRuntimeContext.Provider value={makeAuthRuntime("parent-1")}>
        <AppStoreProvider>
          <StoreControls />
        </AppStoreProvider>
      </AuthRuntimeContext.Provider>,
    );

    await user.click(screen.getByRole("button", { name: "Select one" }));
    expect(screen.getByLabelText("Selected child")).toHaveTextContent(
      "child-one",
    );
    expect(
      window.sessionStorage.getItem("viread:selected-child:parent-1"),
    ).toBe("child-one");
    expect(
      window.localStorage.getItem("viread:selected-child:parent-1"),
    ).toBeNull();
    firstMount.unmount();

    // Simulate F5 reload on a child-gated route (/books): AuthServiceProvider starts
    // initializing (session=null) then hydrates to parent-1; child must restore without redirect.
    const getChild = vi
      .fn()
      .mockResolvedValue(makeChild("child-one", "parent-1"));
    const services = {
      childService: { get: getChild },
    } as unknown as AppServices;
    const reloaded = render(
      <AuthRuntimeContext.Provider
        value={makeAuthRuntime(null, {
          lastEvent: null,
          status: "initializing",
        })}
      >
        <AppServicesContext.Provider value={services}>
          <AppStoreProvider>
            <ValidatedProbe />
          </AppStoreProvider>
        </AppServicesContext.Provider>
      </AuthRuntimeContext.Provider>,
    );
    expect(screen.getByLabelText("Probe status")).toHaveTextContent("loading");

    reloaded.rerender(
      <AuthRuntimeContext.Provider value={makeAuthRuntime("parent-1")}>
        <AppServicesContext.Provider value={services}>
          <AppStoreProvider>
            <ValidatedProbe />
          </AppStoreProvider>
        </AppServicesContext.Provider>
      </AuthRuntimeContext.Provider>,
    );

    await waitFor(() =>
      expect(screen.getByLabelText("Probe status")).toHaveTextContent("ready"),
    );
    expect(screen.getByLabelText("Probe selected")).toHaveTextContent(
      "child-one",
    );
    expect(getChild).toHaveBeenCalledWith("child-one");
    expect(replaceMock).not.toHaveBeenCalled();
  });

  it("verifies a book link for B before switching from A and never renders A while waiting", async () => {
    window.sessionStorage.setItem(
      "viread:selected-child:parent-1",
      "child-one",
    );
    let resolve!: (child: ChildProfileDTO) => void;
    const get = vi.fn(
      () =>
        new Promise<ChildProfileDTO>((done) => {
          resolve = done;
        }),
    );
    const services = { childService: { get } } as unknown as AppServices;
    render(
      <AuthRuntimeContext.Provider value={makeAuthRuntime("parent-1")}>
        <AppServicesContext.Provider value={services}>
          <AppStoreProvider>
            <ValidatedProbe requested="child-two" />
          </AppStoreProvider>
        </AppServicesContext.Provider>
      </AuthRuntimeContext.Provider>,
    );
    expect(get).toHaveBeenCalledWith("child-two");
    expect(screen.getByLabelText("Probe selected")).toHaveTextContent(
      "child-one",
    );
    expect(screen.getByLabelText("Visible reader")).toHaveTextContent("none");
    resolve(makeChild("child-two", "parent-1"));
    await waitFor(() =>
      expect(screen.getByLabelText("Visible reader")).toHaveTextContent(
        "child-two",
      ),
    );
    expect(screen.getByLabelText("Probe selected")).toHaveTextContent(
      "child-two",
    );
    expect(
      window.sessionStorage.getItem("viread:selected-child:parent-1"),
    ).toBe("child-two");
    expect(get).toHaveBeenCalledTimes(1);
  });

  it("honours a later profile selection after opening a linked book", async () => {
    window.sessionStorage.setItem(
      "viread:selected-child:parent-1",
      "child-one",
    );
    const get = vi.fn(async (id: string) => makeChild(id, "parent-1"));
    render(
      <AuthRuntimeContext.Provider value={makeAuthRuntime("parent-1")}>
        <AppServicesContext.Provider
          value={{ childService: { get } } as unknown as AppServices}
        >
          <AppStoreProvider>
            <StoreControls />
            <ValidatedProbe requested="child-two" />
          </AppStoreProvider>
        </AppServicesContext.Provider>
      </AuthRuntimeContext.Provider>,
    );
    await waitFor(() =>
      expect(screen.getByLabelText("Visible reader")).toHaveTextContent(
        "child-two",
      ),
    );
    await userEvent.setup().click(screen.getByText("Select one"));
    await waitFor(() =>
      expect(screen.getByLabelText("Visible reader")).toHaveTextContent(
        "child-one",
      ),
    );
    expect(get.mock.calls.map(([id]) => id)).toEqual([
      "child-two",
      "child-one",
    ]);
  });

  it("ignores a pending book link after a different reader is selected", async () => {
    window.sessionStorage.setItem(
      "viread:selected-child:parent-1",
      "child-one",
    );
    let confirmB!: (reader: ChildProfileDTO) => void;
    const get = vi.fn((id: string) =>
      id === "child-two"
        ? new Promise<ChildProfileDTO>((resolve) => {
            confirmB = resolve;
          })
        : Promise.resolve(makeChild(id, "parent-1")),
    );
    render(
      <AuthRuntimeContext.Provider value={makeAuthRuntime("parent-1")}>
        <AppServicesContext.Provider
          value={{ childService: { get } } as unknown as AppServices}
        >
          <AppStoreProvider>
            <StoreControls />
            <ValidatedProbe requested="child-two" />
          </AppStoreProvider>
        </AppServicesContext.Provider>
      </AuthRuntimeContext.Provider>,
    );
    expect(get).toHaveBeenCalledWith("child-two");
    await userEvent.setup().click(screen.getByText("Select three"));
    confirmB(makeChild("child-two", "parent-1"));
    await waitFor(() =>
      expect(screen.getByLabelText("Visible reader")).toHaveTextContent(
        "child-three",
      ),
    );
    expect(
      window.sessionStorage.getItem("viread:selected-child:parent-1"),
    ).toBe("child-three");
    expect(get).toHaveBeenCalledTimes(2);
  });

  it("asks the parent to select a reader instead of taking one from a scanned QR", async () => {
    window.history.replaceState(
      {},
      "",
      "/books/example?qr=1&childId=child-two",
    );
    const get = vi.fn();
    try {
      render(
        <AuthRuntimeContext.Provider value={makeAuthRuntime("parent-1")}>
          <AppServicesContext.Provider
            value={{ childService: { get } } as unknown as AppServices}
          >
            <AppStoreProvider>
              <ValidatedProbe requested={null} />
            </AppStoreProvider>
          </AppServicesContext.Provider>
        </AuthRuntimeContext.Provider>,
      );
      await waitFor(() =>
        expect(replaceMock).toHaveBeenCalledWith(
          "/dashboard?focus=child-selection&reason=missing",
        ),
      );
      expect(get).not.toHaveBeenCalled();
      expect(screen.getByLabelText("Probe selected")).toHaveTextContent("none");
    } finally {
      window.history.replaceState({}, "", "/");
    }
  });

  it("never adopts a book link whose profile belongs to another parent", async () => {
    window.sessionStorage.setItem(
      "viread:selected-child:parent-1",
      "child-one",
    );
    const get = vi.fn().mockResolvedValue(makeChild("child-two", "parent-2"));
    render(
      <AuthRuntimeContext.Provider value={makeAuthRuntime("parent-1")}>
        <AppServicesContext.Provider
          value={{ childService: { get } } as unknown as AppServices}
        >
          <AppStoreProvider>
            <ValidatedProbe requested="child-two" />
          </AppStoreProvider>
        </AppServicesContext.Provider>
      </AuthRuntimeContext.Provider>,
    );
    await waitFor(() =>
      expect(replaceMock).toHaveBeenCalledWith(
        "/dashboard?focus=child-selection&reason=invalid",
      ),
    );
    expect(screen.getByLabelText("Visible reader")).toHaveTextContent("none");
    expect(get).toHaveBeenCalledWith("child-two");
    expect(
      window.sessionStorage.getItem("viread:selected-child:parent-1"),
    ).not.toBe("child-two");
  });

  it("rejects stale or invalid persisted selectedChildId and purges sessionStorage", async () => {
    window.sessionStorage.setItem(
      "viread:selected-child:parent-1",
      "stale-child-id",
    );
    const getChild = vi.fn().mockRejectedValue(
      new ServiceError({
        code: "RESOURCE_NOT_FOUND",
        message: "Child not found",
        status: 404,
        request_id: "req-stale",
        retryable: false,
      }),
    );
    const services = {
      childService: { get: getChild },
    } as unknown as AppServices;

    render(
      <AuthRuntimeContext.Provider value={makeAuthRuntime("parent-1")}>
        <AppServicesContext.Provider value={services}>
          <AppStoreProvider>
            <ValidatedProbe />
          </AppStoreProvider>
        </AppServicesContext.Provider>
      </AuthRuntimeContext.Provider>,
    );

    await waitFor(() =>
      expect(replaceMock).toHaveBeenCalledWith(
        "/dashboard?focus=child-selection&reason=invalid",
      ),
    );
    expect(screen.getByLabelText("Probe selected")).toHaveTextContent("none");
    expect(
      window.sessionStorage.getItem("viread:selected-child:parent-1"),
    ).toBeNull();
  });

  it("clears persisted selectedChildId on sign-out and isolates across parent accounts", async () => {
    const user = userEvent.setup();
    const { rerender } = render(
      <AuthRuntimeContext.Provider value={makeAuthRuntime("parent-1")}>
        <AppStoreProvider>
          <StoreControls />
        </AppStoreProvider>
      </AuthRuntimeContext.Provider>,
    );

    await user.click(screen.getByRole("button", { name: "Select one" }));
    expect(
      window.sessionStorage.getItem("viread:selected-child:parent-1"),
    ).toBe("child-one");

    // Switching parent account must clear previous user's persisted selection (zero leakage)
    // and broadcast null for parent-1 so other open tabs clear parent-1's child too.
    const setItemSpy = vi.spyOn(Storage.prototype, "setItem");
    rerender(
      <AuthRuntimeContext.Provider value={makeAuthRuntime("parent-2")}>
        <AppStoreProvider>
          <StoreControls />
        </AppStoreProvider>
      </AuthRuntimeContext.Provider>,
    );
    expect(screen.getByLabelText("Selected child")).toHaveTextContent("none");
    expect(
      window.sessionStorage.getItem("viread:selected-child:parent-1"),
    ).toBeNull();
    expect(
      setItemSpy.mock.calls.some(([key, value]) => {
        if (key !== "viread:selected-child-signal") return false;
        const parsed = JSON.parse(value) as {
          userId: string;
          childId: string | null;
        };
        return parsed.userId === "parent-1" && parsed.childId === null;
      }),
    ).toBe(true);
    setItemSpy.mockRestore();

    // Select for parent-2 then sign out -> wipes sessionStorage cleanly
    await user.click(screen.getByRole("button", { name: "Select two" }));
    expect(
      window.sessionStorage.getItem("viread:selected-child:parent-2"),
    ).toBe("child-two");

    rerender(
      <AuthRuntimeContext.Provider
        value={makeAuthRuntime(null, { lastEvent: "SIGNED_OUT" })}
      >
        <AppStoreProvider>
          <StoreControls />
        </AppStoreProvider>
      </AuthRuntimeContext.Provider>,
    );
    expect(screen.getByLabelText("Selected child")).toHaveTextContent("none");
    expect(
      window.sessionStorage.getItem("viread:selected-child:parent-2"),
    ).toBeNull();
  });

  it("skips redundant childService.get when fresh dashboard-summary exists, but revalidates when stale or after clearUserCache", async () => {
    window.sessionStorage.setItem(
      "viread:selected-child:parent-1",
      "child-one",
    );
    const cachedChild = makeChild("child-one", "parent-1");
    writeUserCache("parent-1", "dashboard-summary", {
      profile: null,
      children: [cachedChild],
      latest_sessions_by_child: {},
      source: "dashboard-summary",
    });

    const getChild = vi.fn().mockResolvedValue(cachedChild);
    const services = {
      childService: { get: getChild },
    } as unknown as AppServices;

    const firstRender = render(
      <AuthRuntimeContext.Provider value={makeAuthRuntime("parent-1")}>
        <AppServicesContext.Provider value={services}>
          <AppStoreProvider>
            <ValidatedProbe />
          </AppStoreProvider>
        </AppServicesContext.Provider>
      </AuthRuntimeContext.Provider>,
    );

    expect(screen.getByLabelText("Probe status")).toHaveTextContent("ready");
    expect(getChild).not.toHaveBeenCalled();
    firstRender.unmount();

    // When cache is cleared (e.g. after a mutation), next mount revalidates via childService.get
    clearUserCache("parent-1");
    const secondRender = render(
      <AuthRuntimeContext.Provider value={makeAuthRuntime("parent-1")}>
        <AppServicesContext.Provider value={services}>
          <AppStoreProvider>
            <ValidatedProbe />
          </AppStoreProvider>
        </AppServicesContext.Provider>
      </AuthRuntimeContext.Provider>,
    );
    await waitFor(() => expect(getChild).toHaveBeenCalledWith("child-one"));
    secondRender.unmount();

    // When cache is stale (> DEFAULT_USER_CACHE_TTL_MS), mount still renders ready immediately and revalidates in background
    getChild.mockClear();
    const nowSpy = vi.spyOn(Date, "now");
    nowSpy.mockReturnValue(10_000);
    writeUserCache("parent-1", "dashboard-summary", {
      profile: null,
      children: [cachedChild],
      latest_sessions_by_child: {},
      source: "dashboard-summary",
    });
    nowSpy.mockReturnValue(10_000 + DEFAULT_USER_CACHE_TTL_MS + 1_000);

    try {
      render(
        <AuthRuntimeContext.Provider value={makeAuthRuntime("parent-1")}>
          <AppServicesContext.Provider value={services}>
            <AppStoreProvider>
              <ValidatedProbe />
            </AppStoreProvider>
          </AppServicesContext.Provider>
        </AuthRuntimeContext.Provider>,
      );
      expect(screen.getByLabelText("Probe status")).toHaveTextContent("ready");
      await waitFor(() => expect(getChild).toHaveBeenCalledWith("child-one"));
    } finally {
      nowSpy.mockRestore();
    }
  });

  it("populates validatedSelectedChild without childService.get when auth hydrates from initializing to ready with fresh cache", async () => {
    window.sessionStorage.setItem(
      "viread:selected-child:parent-1",
      "child-one",
    );
    const cachedChild = makeChild("child-one", "parent-1");
    writeUserCache("parent-1", "dashboard-summary", {
      profile: null,
      children: [cachedChild],
      latest_sessions_by_child: {},
      source: "dashboard-summary",
    });

    const getChild = vi.fn().mockResolvedValue(cachedChild);
    const services = {
      childService: { get: getChild },
    } as unknown as AppServices;

    function HydratedProbe() {
      const { validatedSelectedChild, selectedChildId } = useAppStore();
      const { state } = useValidatedSelectedChild();
      return (
        <div>
          <output aria-label="Hydrated selected">
            {selectedChildId ?? "none"}
          </output>
          <output aria-label="Hydrated validated">
            {validatedSelectedChild?.id ?? "none"}
          </output>
          <output aria-label="Hydrated status">{state.status}</output>
        </div>
      );
    }

    const view = render(
      <AuthRuntimeContext.Provider
        value={makeAuthRuntime(null, {
          lastEvent: null,
          status: "initializing",
        })}
      >
        <AppServicesContext.Provider value={services}>
          <AppStoreProvider>
            <HydratedProbe />
          </AppStoreProvider>
        </AppServicesContext.Provider>
      </AuthRuntimeContext.Provider>,
    );
    expect(screen.getByLabelText("Hydrated status")).toHaveTextContent(
      "loading",
    );

    view.rerender(
      <AuthRuntimeContext.Provider value={makeAuthRuntime("parent-1")}>
        <AppServicesContext.Provider value={services}>
          <AppStoreProvider>
            <HydratedProbe />
          </AppStoreProvider>
        </AppServicesContext.Provider>
      </AuthRuntimeContext.Provider>,
    );

    await waitFor(() =>
      expect(screen.getByLabelText("Hydrated validated")).toHaveTextContent(
        "child-one",
      ),
    );
    expect(screen.getByLabelText("Hydrated selected")).toHaveTextContent(
      "child-one",
    );
    expect(screen.getByLabelText("Hydrated status")).toHaveTextContent("ready");
    expect(getChild).not.toHaveBeenCalled();
  });

  it("hydrates ?childId query param under React StrictMode without redirecting to missing", async () => {
    const user = userEvent.setup();
    window.history.replaceState({}, "", "/book-scanner?childId=child-one");
    const getChild = vi
      .fn()
      .mockResolvedValue(makeChild("child-one", "parent-1"));
    const services = {
      childService: { get: getChild },
    } as unknown as AppServices;

    try {
      render(
        <StrictMode>
          <AuthRuntimeContext.Provider value={makeAuthRuntime("parent-1")}>
            <AppServicesContext.Provider value={services}>
              <AppStoreProvider>
                <StoreControls />
                <ValidatedProbe />
              </AppStoreProvider>
            </AppServicesContext.Provider>
          </AuthRuntimeContext.Provider>
        </StrictMode>,
      );

      await waitFor(() =>
        expect(screen.getByLabelText("Probe status")).toHaveTextContent(
          "ready",
        ),
      );
      expect(screen.getByLabelText("Probe selected")).toHaveTextContent(
        "child-one",
      );
      expect(replaceMock).not.toHaveBeenCalled();

      // Explicit clearSelectedChild after query hydration must redirect rather than re-consuming stale ?childId
      await user.click(screen.getByRole("button", { name: "Clear" }));
      await waitFor(() =>
        expect(replaceMock).toHaveBeenCalledWith(
          "/dashboard?focus=child-selection&reason=missing",
        ),
      );
    } finally {
      window.history.replaceState({}, "", "/");
    }
  });
});
