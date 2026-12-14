"use client";

import { useEffect, useMemo, useRef, useState } from "react";

import { useReadingManagementService } from "@/hooks/use-reading-management-service";
import type {
  BookCollectionType,
  ChildBookCollectionDTO,
} from "@/types/reading-management";

type CollectionNotice = {
  tone: "success" | "error";
  message:
    | "catalog.savedStatusError"
    | "catalog.removedFromCollection"
    | "catalog.savedForChild"
    | "catalog.saveCollectionFailed";
};

// The request identity changes even on A → B → A. An earlier response must not
// restore a previous child's list or release a newer operation's lock.
export function useBookCollections(userId: string, childId: string) {
  const service = useReadingManagementService();
  const [attempt, setAttempt] = useState(0);
  const owner = useMemo(
    () => ({ userId, childId, attempt }),
    [userId, childId, attempt],
  );
  type Snapshot = {
    owner: typeof owner;
    items: ChildBookCollectionDTO[] | null;
    pending: ReadonlyMap<string, boolean>;
    notice: CollectionNotice | null;
  };
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  const current = snapshot?.owner === owner ? snapshot : null;
  const locks = useRef(new Map<string, symbol>());

  useEffect(() => {
    locks.current.clear();
    if (!owner.childId) return;
    let active = true;
    void service
      .listCollections(owner.childId)
      .then((items) => {
        if (!active) return;
        setSnapshot({
          owner,
          items: items.filter((item) => item.child_id === owner.childId),
          pending: new Map(),
          notice: null,
        });
      })
      .catch(() => {
        if (!active) return;
        setSnapshot({
          owner,
          items: null,
          pending: new Map(),
          notice: { tone: "error", message: "catalog.savedStatusError" },
        });
      });
    return () => {
      active = false;
    };
  }, [owner, service]);

  function update(change: (state: Snapshot) => Snapshot) {
    setSnapshot((state) => (state?.owner === owner ? change(state) : state));
  }

  async function toggle(bookId: string, type: BookCollectionType) {
    const key = `${bookId}:${type}`;
    if (!current?.items || locks.current.has(key)) return;
    const request = Symbol();
    locks.current.set(key, request);
    const existing = current.items.find(
      (item) => item.book_id === bookId && item.collection_type === type,
    );
    update((state) => ({
      ...state,
      pending: new Map(state.pending).set(key, !existing),
      notice: null,
    }));
    try {
      if (existing) {
        await service.removeCollection(childId, bookId, type);
        update((state) => ({
          ...state,
          items: state.items?.filter((item) => item.id !== existing.id) ?? null,
          notice: { tone: "success", message: "catalog.removedFromCollection" },
        }));
      } else {
        const saved = await service.addCollection(childId, bookId, type);
        if (
          saved.child_id !== childId ||
          saved.book_id !== bookId ||
          saved.collection_type !== type
        ) {
          throw new Error("Collection response does not match the request");
        }
        update((state) => ({
          ...state,
          items:
            state.items && !state.items.some((item) => item.id === saved.id)
              ? [...state.items, saved]
              : state.items,
          notice: { tone: "success", message: "catalog.savedForChild" },
        }));
      }
    } catch {
      update((state) => ({
        ...state,
        notice: { tone: "error", message: "catalog.saveCollectionFailed" },
      }));
    } finally {
      if (locks.current.get(key) === request) {
        locks.current.delete(key);
        update((state) => {
          const pending = new Map(state.pending);
          pending.delete(key);
          return { ...state, pending };
        });
      }
    }
  }

  return {
    items: current?.items ?? [],
    ready: current?.items != null,
    notice: current?.notice,
    pending: current?.pending,
    retry: () => setAttempt((value) => value + 1),
    toggle,
  };
}
