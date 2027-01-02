import type {
  AdminOcrJobDTO,
  AdminPageService,
} from "@/lib/api/admin-page-service";
import {
  createGlobalTasksService,
  emitStudioTasksChanged,
  type GlobalTasksService,
} from "@/lib/api/global-tasks-service";
import {
  getApiActorGeneration,
  getApiActorSignal,
  registerCacheResetListener,
} from "@/lib/api/read-cache";
import { isServiceError } from "@/lib/api/service-error";
import { translateRuntime } from "@/lib/i18n/runtime";
import type {
  AdminPageUploadInputUI,
  AdminPageUploadProgressUI,
} from "@/types/admin";
import {
  ACTIVE_GLOBAL_TASK_STATUSES,
  type GlobalTaskItem,
  type GlobalTaskSource,
} from "@/types/global-tasks";

interface TaskReceipt {
  readonly id: string;
  readonly source: GlobalTaskSource;
}

export interface AdminBookUploadSession {
  readonly progress: readonly AdminPageUploadProgressUI[];
  readonly serverTasks: readonly GlobalTaskItem[];
  readonly serverTaskObservations: ReadonlyMap<string, GlobalTaskItem>;
  readonly serverReceipts: readonly TaskReceipt[];
  readonly unverifiedServerTaskKeys: readonly string[];
  readonly offFeedServerTaskKeys: readonly string[];
  readonly serverTaskLookupFailures: Readonly<Record<string, number>>;
  readonly serverSettlementVersion: number;
  readonly serverRecoveryCursor: number;
  readonly interruptedUpload: boolean;
  readonly busy: boolean;
  readonly error: string | null;
  readonly completedRunId: number;
}

export const emptyAdminBookUploadSession: AdminBookUploadSession = {
  progress: [],
  serverTasks: [],
  serverTaskObservations: new Map(),
  serverReceipts: [],
  unverifiedServerTaskKeys: [],
  offFeedServerTaskKeys: [],
  serverTaskLookupFailures: {},
  serverSettlementVersion: 0,
  serverRecoveryCursor: 0,
  interruptedUpload: false,
  busy: false,
  error: null,
  completedRunId: 0,
};

const sessions = new Map<string, AdminBookUploadSession>();
const entriesByBook = new Map<string, Map<string, AdminPageUploadInputUI>>();
const listeners = new Map<string, Set<() => void>>();

function buildSessionKey(bookId: string, actorId?: string | null): string {
  const normalizedActor =
    typeof actorId === "string" && actorId.trim().length > 0
      ? actorId.trim()
      : "anon";
  return `${normalizedActor}:${bookId}`;
}

function notify(key: string) {
  listeners.get(key)?.forEach((listener) => listener());
}

function updateSession(
  bookId: string,
  update: (current: AdminBookUploadSession) => AdminBookUploadSession,
  actorId?: string | null,
) {
  const key = buildSessionKey(bookId, actorId);
  sessions.set(key, update(sessions.get(key) ?? emptyAdminBookUploadSession));
  notify(key);
}

export function getAdminBookUploadSession(
  bookId: string,
  actorId?: string | null,
) {
  return (
    sessions.get(buildSessionKey(bookId, actorId)) ??
    emptyAdminBookUploadSession
  );
}

export function clearAdminBookUploadSessions(): void {
  const activeKeys = new Set<string>([
    ...sessions.keys(),
    ...entriesByBook.keys(),
    ...listeners.keys(),
  ]);
  sessions.clear();
  entriesByBook.clear();
  activeKeys.forEach((key) => notify(key));
}

const RECEIPT_PREFIX = "viread:admin-book-upload:receipt:";
const MAX_RECOVERY_LOOKUPS = 4;
const MAX_RECOVERY_FAILURES = 3;
const MAX_RECEIPTS = 100;

export function adminBookUploadTaskKey(task: TaskReceipt): string {
  return `${task.source}:${task.id}`;
}

function receiptKey(bookId: string, actorId?: string | null): string | null {
  if (!actorId?.trim() || typeof window === "undefined") return null;
  return `${RECEIPT_PREFIX}${encodeURIComponent(actorId.trim())}:${encodeURIComponent(bookId)}`;
}

function validReceipt(value: unknown): value is TaskReceipt {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Partial<TaskReceipt>;
  return (
    typeof candidate.id === "string" &&
    candidate.id.trim().length > 0 &&
    candidate.id.length <= 128 &&
    (candidate.source === "ocr_inference_job" ||
      candidate.source === "admin_ai_workflow" ||
      candidate.source === "smart_studio_job")
  );
}

// Persist opaque job references and whether the browser had unacknowledged
// upload work, never a file, filename, text, token, or task result.
function readReceipts(
  bookId: string,
  actorId?: string | null,
): {
  tasks: readonly TaskReceipt[];
  pending: boolean;
} {
  const key = receiptKey(bookId, actorId);
  if (!key) return { tasks: [], pending: false };
  try {
    const raw = JSON.parse(window.sessionStorage.getItem(key) ?? "null");
    return {
      tasks: Array.isArray(raw?.tasks)
        ? raw.tasks.filter(validReceipt).slice(0, MAX_RECEIPTS)
        : [],
      pending: raw?.pending === true,
    };
  } catch {
    return { tasks: [], pending: false };
  }
}

function writeReceipts(
  bookId: string,
  actorId: string | null | undefined,
  tasks: readonly TaskReceipt[],
  pending: boolean,
) {
  const key = receiptKey(bookId, actorId);
  if (!key) return;
  try {
    if (!tasks.length && !pending) window.sessionStorage.removeItem(key);
    else
      window.sessionStorage.setItem(
        key,
        JSON.stringify({
          tasks: tasks
            .slice(0, MAX_RECEIPTS)
            .map(({ id, source }) => ({ id, source })),
          pending,
        }),
      );
  } catch {
    // Session storage may be blocked. Fall back to the current scoped memory.
  }
}

function clearStoredReceipts() {
  try {
    if (typeof window === "undefined") return;
    for (let i = window.sessionStorage.length - 1; i >= 0; i--) {
      const key = window.sessionStorage.key(i);
      if (key?.startsWith(RECEIPT_PREFIX))
        window.sessionStorage.removeItem(key);
    }
  } catch {
    // A new scope still cannot read the former actor's keys.
  }
}

let lastActorGeneration = getApiActorGeneration();
registerCacheResetListener(() => {
  const generation = getApiActorGeneration();
  // The initial anon -> restored session cache transition does not advance
  // generation. Do not erase a legitimate F5 receipt on that transition.
  if (generation !== lastActorGeneration) clearStoredReceipts();
  lastActorGeneration = generation;
  clearAdminBookUploadSessions();
});

export function clearAdminBookUploadSessionForTests(
  bookId?: string,
  actorId?: string | null,
  preserveReceipts = false,
): void {
  if (bookId) {
    const key = buildSessionKey(bookId, actorId);
    sessions.delete(key);
    entriesByBook.delete(key);
    if (!preserveReceipts) writeReceipts(bookId, actorId, [], false);
    notify(key);
    return;
  }
  if (!preserveReceipts) clearStoredReceipts();
  clearAdminBookUploadSessions();
}

/** Use the book's existing queue snapshot, never the filename or an empty queue,
 * to retire an upload notice. The page list owns the review and per-job retry. */
export function reconcileAdminBookUploadJobs(
  bookId: string,
  jobs: readonly AdminOcrJobDTO[],
  actorId?: string | null,
) {
  const session = getAdminBookUploadSession(bookId, actorId);
  if (
    session.busy ||
    !session.progress.some((item) => item.ocr_job_ids?.length)
  )
    return;
  const byId = new Map(
    jobs
      .filter((job) => !job.book_id || job.book_id === bookId)
      .map((job) => [job.id, job]),
  );
  const progress = session.progress.flatMap(
    (item): AdminPageUploadProgressUI[] => {
      const ids = item.ocr_job_ids;
      if (
        !ids?.length ||
        item.status === "FAILED" ||
        new Set(ids).size !== ids.length
      )
        return [item];
      const matches = ids.map((id) => byId.get(id));
      if (matches.some((job) => !job)) return [item];
      const completed = matches.filter(
        (job) => job?.status === "SUCCEEDED",
      ).length;
      const failed = matches.filter(
        (job) => job?.status === "DEAD_LETTER" || job?.status === "CANCELLED",
      ).length;
      const pending = ids.length - completed - failed;
      // Once the worker takes over, the live queue shows measured progress.
      // Keep the offline notice only while at least one page is still waiting.
      if (
        !pending ||
        !matches.some(
          (job) =>
            (job?.status === "QUEUED" || job?.status === "FAILED_RETRYABLE") &&
            job.worker_online !== true,
        )
      )
        return [];
      if (ids.length === 1 || completed + failed === 0) return [item];
      const summary = translateRuntime(
        "admin.pageUploadRuntime.docPagesPartialProgress",
        {
          completed,
          total: ids.length,
          pending,
        },
      );
      return summary === item.summary_message
        ? [item]
        : [
            {
              ...item,
              summary_message: summary,
              created_pages_count: completed,
              failed_pages_count: failed,
            },
          ];
    },
  );
  if (
    progress.length !== session.progress.length ||
    progress.some((item, index) => item !== session.progress[index])
  ) {
    updateSession(bookId, (current) => ({ ...current, progress }), actorId);
  }
}

export function hasRetryableAdminBookUploads(
  bookId: string,
  actorId?: string | null,
) {
  const key = buildSessionKey(bookId, actorId);
  const fileEntries = entriesByBook.get(key);
  return getAdminBookUploadSession(bookId, actorId).progress.some(
    (item) => item.status === "FAILED" && fileEntries?.has(item.client_id),
  );
}

export function subscribeAdminBookUploadSession(
  bookId: string,
  onChange: () => void,
  actorId?: string | null,
) {
  const key = buildSessionKey(bookId, actorId);
  const bookListeners = listeners.get(key) ?? new Set<() => void>();
  bookListeners.add(onChange);
  listeners.set(key, bookListeners);
  return () => {
    bookListeners.delete(onChange);
    if (bookListeners.size === 0) listeners.delete(key);
  };
}

function isBookUploadOrOcrTask(
  task: GlobalTaskItem,
  bookId: string,
  actorId?: string | null,
): boolean {
  if (task.book_id !== bookId) return false;
  if (task.actor_role !== "admin") return false;
  if (task.portal && task.portal !== "admin") return false;
  if (actorId && task.actor_id && task.actor_id !== actorId) return false;
  return (
    task.source === "ocr_inference_job" ||
    task.source === "admin_ai_workflow" ||
    task.job_type === "BATCH_BOOK_IMPORT" ||
    task.job_type === "OCR_EXTRACT" ||
    task.job_type.includes("OCR") ||
    task.job_type.includes("UPLOAD") ||
    task.job_type.includes("IMPORT")
  );
}

/** Merge only scoped, current observations. Missing from a limited global
 * feed is NOT proof of completion; retain the receipt as unverified. */
export function reconcileAdminBookUploadTaskFeed(
  bookId: string,
  tasks: readonly GlobalTaskItem[],
  actorId?: string | null,
  completeFeed = true,
): readonly GlobalTaskItem[] {
  const persisted = readReceipts(bookId, actorId);
  const current = getAdminBookUploadSession(bookId, actorId);
  const observations = new Map(current.serverTaskObservations);
  const receipts = new Map(
    [...current.serverReceipts, ...persisted.tasks].map((task) => [
      adminBookUploadTaskKey(task),
      task,
    ]),
  );
  const unverified = new Set(current.unverifiedServerTaskKeys);
  const offFeed = new Set(current.offFeedServerTaskKeys);
  const failures = { ...current.serverTaskLookupFailures };
  const seen = new Set<string>();
  let settled = false;
  for (const task of tasks) {
    if (!validReceipt(task) || !isBookUploadOrOcrTask(task, bookId, actorId))
      continue;
    const key = adminBookUploadTaskKey(task);
    const previous = observations.get(key);
    const previousTime = previous ? Date.parse(previous.updated_at) : NaN;
    const nextTime = Date.parse(task.updated_at);
    const active = ACTIVE_GLOBAL_TASK_STATUSES.has(task.status);
    // A late active snapshot must not resurrect an explicitly settled task.
    if (
      previous &&
      ((Number.isFinite(previousTime) &&
        Number.isFinite(nextTime) &&
        nextTime < previousTime) ||
        (active &&
          !ACTIVE_GLOBAL_TASK_STATUSES.has(previous.status) &&
          !(nextTime > previousTime) &&
          task.attempt_count <= previous.attempt_count))
    )
      continue;
    seen.add(key);
    observations.set(key, task);
    unverified.delete(key);
    delete failures[key];
    if (active) {
      receipts.set(key, { id: task.id, source: task.source });
      if (!completeFeed) offFeed.add(key);
    } else if (receipts.delete(key)) settled = true;
  }
  if (completeFeed) {
    for (const key of receipts.keys()) {
      if (!seen.has(key)) {
        unverified.add(key);
        offFeed.add(key);
      } else offFeed.delete(key);
    }
  } else {
    // The exact response only says something about this ID.
    for (const key of receipts.keys())
      if (!observations.has(key)) unverified.add(key);
  }
  for (const key of unverified) if (!receipts.has(key)) unverified.delete(key);
  for (const key of offFeed) if (!receipts.has(key)) offFeed.delete(key);
  // Keep recent terminal observations to fence delayed snapshots without
  // retaining arbitrary amounts of completed task history.
  const terminal = [...observations]
    .filter(([key]) => !receipts.has(key))
    .sort(
      ([, a], [, b]) => Date.parse(b.updated_at) - Date.parse(a.updated_at),
    );
  for (const [key] of terminal.slice(MAX_RECEIPTS)) observations.delete(key);
  const activeTasks = [...receipts.keys()].flatMap((key) => {
    const task = observations.get(key);
    return task && ACTIVE_GLOBAL_TASK_STATUSES.has(task.status) ? [task] : [];
  });
  const serverReceipts = [...receipts.values()];
  writeReceipts(bookId, actorId, serverReceipts, persisted.pending);
  updateSession(
    bookId,
    (session) => ({
      ...session,
      serverTaskObservations: observations,
      serverTasks: activeTasks,
      serverReceipts,
      unverifiedServerTaskKeys: [...unverified],
      offFeedServerTaskKeys: [...offFeed],
      serverTaskLookupFailures: failures,
      serverSettlementVersion:
        session.serverSettlementVersion + (settled ? 1 : 0),
      interruptedUpload: !session.busy && persisted.pending,
    }),
    actorId,
  );
  return activeTasks;
}

const ADMIN_BOOK_DISCOVERY_KINDS = new Set([
  "ADMIN_PAGE_UPLOAD",
  "ADMIN_PAGE_REUPLOAD",
  "ADMIN_PAGE_REPROCESS",
]);

/** A discovery page contains positive active observations only. It cannot
 * settle any known task, even when the server reports no further page. */
export async function discoverAdminBookOcrTaskPage(
  bookId: string,
  actorId: string,
  cursor: string | null,
  options?: {
    readonly service?: GlobalTasksService;
    readonly signal?: AbortSignal;
  },
): Promise<string | null> {
  const actor = getApiActorSignal();
  const stopped = () => actor.aborted || options?.signal?.aborted;
  const service = options?.service ?? createGlobalTasksService();
  if (!actorId || stopped() || !service.listBookOcrTasks)
    throw new Error("Book OCR discovery unavailable");
  const page = await service.listBookOcrTasks(bookId, {
    cursor,
    signal: options?.signal,
  });
  if (stopped()) throw new Error("Book OCR discovery cancelled");
  const seen = new Set(page.tasks.map((task) => task.id));
  if (
    page.actor_id !== actorId ||
    page.actor_role !== "admin" ||
    page.portal !== "admin" ||
    page.book_id !== bookId ||
    page.tasks.length > 50 ||
    seen.size !== page.tasks.length ||
    page.has_more !== Boolean(page.next_cursor) ||
    (page.has_more &&
      (page.tasks.length !== 50 || page.next_cursor === cursor)) ||
    page.tasks.some(
      (task) =>
        !validReceipt(task) ||
        task.actor_id !== actorId ||
        task.actor_role !== "admin" ||
        task.portal !== "admin" ||
        task.book_id !== bookId ||
        task.source !== "ocr_inference_job" ||
        !ADMIN_BOOK_DISCOVERY_KINDS.has(task.job_type) ||
        !ACTIVE_GLOBAL_TASK_STATUSES.has(task.status),
    )
  ) {
    throw new Error("Unexpected book OCR discovery scope");
  }
  reconcileAdminBookUploadTaskFeed(bookId, page.tasks, actorId, false);
  return page.next_cursor;
}

export function canRecoverAdminBookUploadTasks(
  session: AdminBookUploadSession,
): boolean {
  // A verified running job beyond the global feed limit still needs an exact
  // poll even when that global feed contains no active jobs and stops polling.
  return [
    ...session.unverifiedServerTaskKeys,
    ...session.offFeedServerTaskKeys,
  ].some(
    (key) =>
      (session.serverTaskLookupFailures[key] ?? 0) < MAX_RECOVERY_FAILURES,
  );
}

/** Rehydrate the scoped receipt and reconcile authoritative task observations.
 * The full feed is limited, so fetch a bounded number of known missing IDs via
 * the existing owner-scoped detail endpoint. Never re-enqueue anything. */
export async function rehydrateAdminBookUploadTasks(
  bookId: string,
  options?: {
    readonly actorId?: string | null;
    readonly service?: GlobalTasksService;
    readonly signal?: AbortSignal;
    readonly exactOnly?: boolean;
  },
): Promise<readonly GlobalTaskItem[]> {
  const actorId = options?.actorId ?? null;
  const actor = getApiActorSignal();
  const currentSession = () => getAdminBookUploadSession(bookId, actorId);
  const stopped = () => actor.aborted || options?.signal?.aborted;
  const tasksService = options?.service ?? createGlobalTasksService();
  if (!options?.exactOnly)
    try {
      const feed = await tasksService.listTasks({
        portal: "admin",
        limit: 40,
        signal: options?.signal,
      });
      if (stopped()) return currentSession().serverTasks;
      if (
        feed.actor_role !== "admin" ||
        (feed.portal && feed.portal !== "admin") ||
        (actorId && feed.actor_id !== actorId)
      )
        throw new Error("Unexpected task feed scope");
      reconcileAdminBookUploadTaskFeed(bookId, feed.tasks, actorId);
    } catch {
      if (stopped()) return currentSession().serverTasks;
      // Unknown is not an empty queue. Keep opaque receipts and mark existing
      // snapshots as old rather than displaying fake progress/completion.
      reconcileAdminBookUploadTaskFeed(bookId, [], actorId);
    }
  const snapshot = currentSession();
  const unknown = new Set([
    ...snapshot.unverifiedServerTaskKeys,
    ...snapshot.offFeedServerTaskKeys,
  ]);
  const eligible = snapshot.serverReceipts.filter(
    (task) =>
      unknown.has(adminBookUploadTaskKey(task)) &&
      (snapshot.serverTaskLookupFailures[adminBookUploadTaskKey(task)] ?? 0) <
        MAX_RECOVERY_FAILURES,
  );
  // Rotate across known missing IDs so a slow, long-running first batch does
  // not starve the remainder while each sync stays within the request budget.
  const cursor = eligible.length
    ? snapshot.serverRecoveryCursor % eligible.length
    : 0;
  const missing = [
    ...eligible.slice(cursor),
    ...eligible.slice(0, cursor),
  ].slice(0, MAX_RECOVERY_LOOKUPS);
  if (missing.length && !stopped())
    updateSession(
      bookId,
      (session) => ({
        ...session,
        serverRecoveryCursor: cursor + missing.length,
      }),
      actorId,
    );
  for (const receipt of missing) {
    if (stopped()) break;
    const key = adminBookUploadTaskKey(receipt);
    try {
      if (!tasksService.getTask) throw new Error("Task detail unavailable");
      const task = await tasksService.getTask(receipt.id, {
        portal: "admin",
        signal: options?.signal,
      });
      if (stopped()) break;
      if (
        adminBookUploadTaskKey(task) !== key ||
        !isBookUploadOrOcrTask(task, bookId, actorId)
      ) {
        throw new Error("Unexpected upload task identity");
      }
      reconcileAdminBookUploadTaskFeed(bookId, [task], actorId, false);
      if (!currentSession().unverifiedServerTaskKeys.includes(key)) continue;
    } catch {
      // A denied, missing or transient result cannot confirm completion.
      if (stopped()) break;
    }
    updateSession(
      bookId,
      (session) => {
        if (
          !session.serverReceipts.some(
            (task) => adminBookUploadTaskKey(task) === key,
          )
        )
          return session;
        if (
          !session.offFeedServerTaskKeys.includes(key) &&
          !session.unverifiedServerTaskKeys.includes(key)
        )
          return session;
        return {
          ...session,
          unverifiedServerTaskKeys: [
            ...new Set([...session.unverifiedServerTaskKeys, key]),
          ],
          serverTaskLookupFailures: {
            ...session.serverTaskLookupFailures,
            [key]: Math.min(
              MAX_RECOVERY_FAILURES,
              (session.serverTaskLookupFailures[key] ?? 0) + 1,
            ),
          },
        };
      },
      actorId,
    );
  }
  return currentSession().serverTasks;
}

export async function runAdminBookUpload(
  bookId: string,
  pages: AdminPageService,
  entries: readonly AdminPageUploadInputUI[],
  initialProgress: readonly AdminPageUploadProgressUI[],
  actorId?: string | null,
) {
  const current = getAdminBookUploadSession(bookId, actorId);
  if (current.busy) return;

  const key = buildSessionKey(bookId, actorId);
  const fileEntries = entriesByBook.get(key) ?? new Map();
  for (const entry of entries) fileEntries.set(entry.client_id, entry);
  entriesByBook.set(key, fileEntries);
  // Session reset drops this map even if the same admin signs back in.
  const isCurrent = () => entriesByBook.get(key) === fileEntries;
  const nextRunId = current.completedRunId + 1;
  writeReceipts(bookId, actorId, readReceipts(bookId, actorId).tasks, true);
  updateSession(
    bookId,
    (session) => ({
      ...session,
      progress: initialProgress,
      busy: true,
      interruptedUpload: false,
      error: null,
    }),
    actorId,
  );
  emitStudioTasksChanged({ portal: "admin", actorId: actorId ?? undefined });

  try {
    if (!isCurrent()) return;
    await pages.upload(bookId, entries, (item) => {
      if (!isCurrent()) return;
      if (
        item.ocr_job_ids?.length ||
        (item.status === "PROCESSING" && item.progress_percent >= 100)
      )
        fileEntries.delete(item.client_id);
      if (item.ocr_job_ids?.length) {
        const stored = readReceipts(bookId, actorId);
        const known = new Map(
          [
            ...stored.tasks,
            ...getAdminBookUploadSession(bookId, actorId).serverReceipts,
          ].map((task) => [adminBookUploadTaskKey(task), task]),
        );
        const snapshot = getAdminBookUploadSession(bookId, actorId);
        const unknown = new Set(snapshot.unverifiedServerTaskKeys);
        for (const id of item.ocr_job_ids) {
          const task: TaskReceipt = { id, source: "ocr_inference_job" };
          if (!validReceipt(task)) continue;
          const taskKey = adminBookUploadTaskKey(task);
          const observation = snapshot.serverTaskObservations.get(taskKey);
          // An upload callback may arrive after the worker's terminal result.
          if (
            observation &&
            !ACTIVE_GLOBAL_TASK_STATUSES.has(observation.status)
          )
            continue;
          known.set(taskKey, task);
          if (!observation) unknown.add(taskKey);
        }
        const serverReceipts = [...known.values()];
        writeReceipts(
          bookId,
          actorId,
          serverReceipts,
          entries.some((entry) => fileEntries.has(entry.client_id)),
        );
        updateSession(
          bookId,
          (session) => ({
            ...session,
            serverReceipts,
            unverifiedServerTaskKeys: [...unknown],
          }),
          actorId,
        );
      }
      if (item.status === "PROCESSING" || item.status === "FAILED") {
        emitStudioTasksChanged({
          portal: "admin",
          actorId: actorId ?? undefined,
        });
      }
      updateSession(
        bookId,
        (session) => {
          const found = session.progress.some(
            (existing) => existing.client_id === item.client_id,
          );
          return {
            ...session,
            progress: found
              ? session.progress.map((existing) =>
                  existing.client_id === item.client_id ? item : existing,
                )
              : [...session.progress, item],
          };
        },
        actorId,
      );
    });
    if (!isCurrent()) return;
    writeReceipts(bookId, actorId, readReceipts(bookId, actorId).tasks, false);
    updateSession(
      bookId,
      (session) => ({
        ...session,
        busy: false,
        completedRunId: nextRunId,
      }),
      actorId,
    );
    emitStudioTasksChanged({ portal: "admin", actorId: actorId ?? undefined });
  } catch (cause) {
    if (!isCurrent()) return;
    writeReceipts(bookId, actorId, readReceipts(bookId, actorId).tasks, false);
    const message = isServiceError(cause)
      ? cause.message
      : translateRuntime("admin.pageUploadRuntime.reloadAfterUploadFailed");
    updateSession(
      bookId,
      (session) => ({
        ...session,
        busy: false,
        error: message,
        progress: session.progress.map((item) =>
          !item.ocr_job_ids?.length &&
          (item.status === "UPLOADING" ||
            item.status === "QUEUED" ||
            (item.status === "PROCESSING" && item.progress_percent < 100))
            ? { ...item, status: "FAILED", error_message: message }
            : item,
        ),
        completedRunId: nextRunId,
      }),
      actorId,
    );
    emitStudioTasksChanged({ portal: "admin", actorId: actorId ?? undefined });
  }
}

export async function retryAdminBookUpload(
  bookId: string,
  pages: AdminPageService,
  actorId?: string | null,
) {
  const session = getAdminBookUploadSession(bookId, actorId);
  if (session.busy) return;
  const fileEntries = entriesByBook.get(buildSessionKey(bookId, actorId));
  const failed = session.progress.flatMap((item) => {
    const entry = fileEntries?.get(item.client_id);
    return item.status === "FAILED" && entry ? [entry] : [];
  });
  if (failed.length === 0) return;
  emitStudioTasksChanged({ portal: "admin", actorId: actorId ?? undefined });
  await runAdminBookUpload(
    bookId,
    pages,
    failed,
    session.progress.map((item) =>
      failed.some((entry) => entry.client_id === item.client_id)
        ? {
            ...item,
            file_name:
              item.file_name ??
              failed.find((entry) => entry.client_id === item.client_id)
                ?.file_name,
            status: "QUEUED",
            progress_percent: 0,
            error_message: undefined,
            summary_message: undefined,
          }
        : item,
    ),
    actorId,
  );
}
