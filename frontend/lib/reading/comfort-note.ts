import {
  getApiActorGeneration,
  registerCacheResetListener,
} from "@/lib/api/read-cache";
import type { RepeatedComfortReason } from "@/lib/reading-lab/comfort-monitor";

export interface ReaderScope {
  ownerId: string;
  childId: string;
}

type Note = ReaderScope & { reason: RepeatedComfortReason; expires: number };
// One in-memory note per profile in this tab. No photos, landmarks, readings,
// page identifiers or timestamps of individual events in browser storage.
const notes = new Map<string, Note>();
const listeners = new Set<() => void>();
const notify = () => listeners.forEach((listener) => listener());
const TTL = 2 * 60 * 60_000;
let expiry: ReturnType<typeof setTimeout> | undefined;
function expire() {
  clearTimeout(expiry);
  let next = Infinity;
  for (const [id, note] of notes) {
    if (note.expires <= Date.now()) notes.delete(id);
    else next = Math.min(next, note.expires);
  }
  if (Number.isFinite(next))
    expiry = setTimeout(expire, Math.max(1, next - Date.now()));
  notify();
}
registerCacheResetListener(() => {
  clearTimeout(expiry);
  notes.clear();
  notify();
});
export function watchComfortNotes(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function leaveComfortNote(
  scope: ReaderScope,
  reason: RepeatedComfortReason,
  generation: number,
) {
  if (
    !scope.ownerId ||
    !scope.childId ||
    generation !== getApiActorGeneration()
  )
    return;
  if (getComfortNote(scope)) return;
  notes.set(scope.childId, {
    ownerId: scope.ownerId,
    childId: scope.childId,
    reason,
    expires: Date.now() + TTL,
  });
  expire();
}

export function getComfortNote({ ownerId, childId }: ReaderScope) {
  const note = notes.get(childId);
  return note && note.ownerId === ownerId && note.expires > Date.now()
    ? note.reason
    : null;
}
export function dismissComfortNote(scope: ReaderScope) {
  if (getComfortNote(scope)) {
    notes.delete(scope.childId);
    expire();
  }
}
