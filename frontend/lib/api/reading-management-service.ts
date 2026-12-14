import { z } from "zod";

import { apiQuery, requestApi } from "@/lib/api/api-client";
import type {
  BookCollectionType,
  ChildBookCollectionDTO,
  ReadingGoalCreateDTO,
  ReadingGoalDTO,
  ReadingGoalStatus,
  ReadingPlanCreateDTO,
  ReadingPlanDTO,
  ReadingPlanStatus,
  ReadingPlanUpdateDTO,
  ReadingReminderDTO,
  ReadingReminderOccurrenceDTO,
  ReadingReminderWriteDTO,
} from "@/types/reading-management";

const dateSchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const dateTimeSchema = z.string().datetime({ offset: true });
const phaseSchema = z
  .enum(["UPCOMING", "RUNNING", "EXPIRED", "FINISHED"])
  .default("RUNNING");
const goalSchema = z.object({
  id: z.string().uuid(),
  child_id: z.string().uuid(),
  metric: z.enum(["MINUTES", "SESSIONS"]),
  target_value: z.number().int().positive(),
  period: z.enum(["DAILY", "WEEKLY"]),
  starts_on: dateSchema,
  ends_on: dateSchema.nullable(),
  timezone: z.string().min(1),
  status: z.enum(["ACTIVE", "PAUSED", "COMPLETED", "ENDED"]),
  current_value: z.number().int().nonnegative(),
  progress_percent: z.number().min(0).max(100),
  completed_value: z.number().int().nonnegative().nullable().optional(),
  completed_at: dateTimeSchema.nullable().optional(),
  created_at: dateTimeSchema,
  updated_at: dateTimeSchema,
  phase: phaseSchema,
  streak_cycles: z.number().int().nonnegative().default(0),
  cycle_starts_on: dateSchema.nullable().default(null),
  cycle_ends_on: dateSchema.nullable().default(null),
});
const planSchema = z.object({
  id: z.string().uuid(),
  child_id: z.string().uuid(),
  book_id: z.string().uuid().nullable(),
  book_title: z.string().nullable(),
  title: z.string().min(1).max(100),
  target_minutes: z.number().int().min(5).max(240),
  weekdays: z.array(z.number().int().min(0).max(6)),
  starts_on: dateSchema,
  ends_on: dateSchema.nullable(),
  timezone: z.string().min(1),
  status: z.enum(["ACTIVE", "PAUSED", "COMPLETED", "ENDED"]),
  scheduled_days_this_week: z.number().int().nonnegative(),
  completed_days_this_week: z.number().int().nonnegative(),
  progress_percent: z.number().min(0).max(100),
  completed_at: dateTimeSchema.nullable(),
  created_at: dateTimeSchema,
  updated_at: dateTimeSchema,
  phase: phaseSchema,
  next_scheduled_date: dateSchema.nullable().default(null),
  is_scheduled_today: z.boolean().default(false),
  minutes_today: z.number().int().nonnegative().default(0),
});
const collectionSchema = z.object({
  id: z.string().uuid(),
  child_id: z.string().uuid(),
  book_id: z.string().uuid(),
  collection_type: z.enum(["FAVORITE", "WANT_TO_READ"]),
  created_at: dateTimeSchema,
  book: z.object({
    id: z.string().uuid(),
    title: z.string(),
    author: z.string().nullable(),
    min_grade: z.number().int(),
    max_grade: z.number().int(),
    lifecycle_status: z.enum(["ACTIVE", "RETIRED"]),
    available_to_read: z.boolean(),
  }),
});
const reminderSchema = z.object({
  id: z.string().uuid(),
  child_id: z.string().uuid(),
  remind_at: z.string().regex(/^\d{2}:\d{2}(:\d{2})?$/),
  weekdays: z.array(z.number().int().min(0).max(6)),
  timezone: z.string().min(1),
  is_active: z.boolean(),
  email_enabled: z.boolean().default(false),
  deleted_at: dateTimeSchema.nullable(),
  created_at: dateTimeSchema,
  updated_at: dateTimeSchema,
});
const occurrenceSchema = z.object({
  id: z.string().uuid(),
  reminder_id: z.string().uuid(),
  scheduled_local_date: dateSchema,
  scheduled_for: dateTimeSchema,
  status: z.enum(["PENDING", "ACKNOWLEDGED"]),
  acknowledged_at: dateTimeSchema.nullable(),
  email_status: z
    .enum(["NOT_REQUESTED", "PENDING", "SENDING", "RETRY", "SENT", "FAILED"])
    .default("NOT_REQUESTED"),
  email_attempts: z.number().int().nonnegative().default(0),
  email_sent_at: dateTimeSchema.nullable().default(null),
  email_error_code: z.string().nullable().default(null),
  reminder: reminderSchema.nullable(),
});
const deletedSchema = z.object({ deleted: z.literal(true) });

export interface ReadingManagementService {
  listGoals(childId: string, signal?: AbortSignal): Promise<ReadingGoalDTO[]>;
  createGoal(payload: ReadingGoalCreateDTO): Promise<ReadingGoalDTO>;
  updateGoal(
    goalId: string,
    payload: { target_value?: number; ends_on?: string | null },
  ): Promise<ReadingGoalDTO>;
  transitionGoal(
    goalId: string,
    status: ReadingGoalStatus,
  ): Promise<ReadingGoalDTO>;
  listPlans(childId: string, signal?: AbortSignal): Promise<ReadingPlanDTO[]>;
  createPlan(payload: ReadingPlanCreateDTO): Promise<ReadingPlanDTO>;
  updatePlan(
    planId: string,
    payload: ReadingPlanUpdateDTO,
  ): Promise<ReadingPlanDTO>;
  transitionPlan(
    planId: string,
    status: ReadingPlanStatus,
  ): Promise<ReadingPlanDTO>;
  listCollections(
    childId: string,
    signal?: AbortSignal,
  ): Promise<ChildBookCollectionDTO[]>;
  addCollection(
    childId: string,
    bookId: string,
    type: BookCollectionType,
  ): Promise<ChildBookCollectionDTO>;
  removeCollection(
    childId: string,
    bookId: string,
    type: BookCollectionType,
  ): Promise<void>;
  listReminders(
    childId: string,
    signal?: AbortSignal,
  ): Promise<ReadingReminderDTO[]>;
  createReminder(
    payload: Required<
      Pick<
        ReadingReminderWriteDTO,
        "child_id" | "remind_at" | "weekdays" | "timezone"
      >
    > & { is_active?: boolean; email_enabled?: boolean },
  ): Promise<ReadingReminderDTO>;
  updateReminder(
    reminderId: string,
    payload: ReadingReminderWriteDTO,
  ): Promise<ReadingReminderDTO>;
  deleteReminder(reminderId: string): Promise<void>;
  dueReminders(
    childId: string,
    signal?: AbortSignal,
  ): Promise<ReadingReminderOccurrenceDTO[]>;
  acknowledgeOccurrence(
    occurrenceId: string,
  ): Promise<ReadingReminderOccurrenceDTO>;
}

export function createReadingManagementService(): ReadingManagementService {
  return {
    // Mục tiêu trả kèm số phút hoặc số phiên đã đạt trong kỳ, nên giao diện dùng giá trị
    // tổng hợp của máy chủ.
    listGoals: (childId, signal) =>
      requestApi(
        "/reading-management/goals" + apiQuery({ child_id: childId }),
        z.array(goalSchema),
        signal,
      ),
    createGoal: (payload) =>
      requestApi("/reading-management/goals", goalSchema, undefined, {
        method: "POST",
        body: payload,
      }),
    updateGoal: (id, payload) =>
      requestApi(
        "/reading-management/goals/" + encodeURIComponent(id),
        goalSchema,
        undefined,
        { method: "PATCH", body: payload },
      ),
    transitionGoal: (id, status) =>
      requestApi(
        "/reading-management/goals/" + encodeURIComponent(id) + "/transition",
        goalSchema,
        undefined,
        { method: "POST", body: { status } },
      ),
    // Kế hoạch đã bao gồm số ngày đạt yêu cầu trong tuần với chính múi giờ và sách được
    // chọn cho từng bé.
    listPlans: (childId, signal) =>
      requestApi(
        "/reading-management/plans" + apiQuery({ child_id: childId }),
        z.array(planSchema),
        signal,
      ),
    createPlan: (payload) =>
      requestApi("/reading-management/plans", planSchema, undefined, {
        method: "POST",
        body: payload,
      }),
    updatePlan: (id, payload) =>
      requestApi(
        "/reading-management/plans/" + encodeURIComponent(id),
        planSchema,
        undefined,
        { method: "PATCH", body: payload },
      ),
    transitionPlan: (id, status) =>
      requestApi(
        "/reading-management/plans/" + encodeURIComponent(id) + "/transition",
        planSchema,
        undefined,
        { method: "POST", body: { status } },
      ),
    listCollections: (childId, signal) =>
      requestApi(
        "/reading-management/collections" + apiQuery({ child_id: childId }),
        z.array(collectionSchema),
        signal,
      ),
    addCollection: (childId, bookId, type) =>
      requestApi(
        "/reading-management/collections/" + encodeURIComponent(bookId),
        collectionSchema,
        undefined,
        { method: "PUT", body: { child_id: childId, collection_type: type } },
      ),
    async removeCollection(childId, bookId, type) {
      await requestApi(
        "/reading-management/collections/" +
          encodeURIComponent(bookId) +
          apiQuery({ child_id: childId, collection_type: type }),
        deletedSchema,
        undefined,
        { method: "DELETE" },
      );
    },
    listReminders: (childId, signal) =>
      requestApi(
        "/reading-management/reminders" + apiQuery({ child_id: childId }),
        z.array(reminderSchema),
        signal,
      ),
    createReminder: (payload) =>
      requestApi("/reading-management/reminders", reminderSchema, undefined, {
        method: "POST",
        body: payload,
      }),
    updateReminder: (id, payload) =>
      requestApi(
        "/reading-management/reminders/" + encodeURIComponent(id),
        reminderSchema,
        undefined,
        { method: "PATCH", body: payload },
      ),
    async deleteReminder(id) {
      await requestApi(
        "/reading-management/reminders/" + encodeURIComponent(id),
        deletedSchema,
        undefined,
        { method: "DELETE" },
      );
    },
    dueReminders: (childId, signal) =>
      requestApi(
        "/reading-management/reminders/due" + apiQuery({ child_id: childId }),
        z.array(occurrenceSchema),
        signal,
      ),
    acknowledgeOccurrence: (id) =>
      requestApi(
        "/reading-management/reminders/occurrences/" +
          encodeURIComponent(id) +
          "/acknowledge",
        occurrenceSchema,
        undefined,
        { method: "POST" },
      ),
  };
}
