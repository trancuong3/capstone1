import { z, type ZodType } from "zod";

import { requestApi, type RequestApiOptions } from "@/lib/api/api-client";
import { ServiceError } from "@/lib/api/service-error";
import { clearUserCache } from "@/lib/cache/user-query-cache";
import { translateRuntime } from "@/lib/i18n/runtime";
import type {
  ChildProfileCreateDTO,
  ChildProfileDTO,
  ChildProfilePatchDTO,
} from "@/types/child";

export interface ChildVoicePreferencesPayload {
  readonly voice_id: string;
  readonly gender: "female" | "male";
  readonly region: "north" | "central" | "south";
  readonly speed: number;
  readonly updated_at?: number;
}

export interface ChildService {
  list(signal?: AbortSignal): Promise<ChildProfileDTO[]>;
  create(request: ChildProfileCreateDTO): Promise<ChildProfileDTO>;
  get(childId: string, signal?: AbortSignal): Promise<ChildProfileDTO>;
  update(
    childId: string,
    request: ChildProfilePatchDTO,
  ): Promise<ChildProfileDTO>;
  updateVoicePreferences?(
    childId: string,
    payload: ChildVoicePreferencesPayload,
  ): Promise<ChildProfileDTO>;
  uploadAvatar(childId: string, file: File): Promise<ChildProfileDTO>;
  removeAvatar(childId: string): Promise<ChildProfileDTO>;
  delete(childId: string): Promise<void>;
}

const childProfileSchema = z.object({
  id: z.string().min(1),
  parent_id: z.string().min(1),
  alias: z.string(),
  grade: z.number().int(),
  settings: z.record(z.string(), z.unknown()).optional().default({}),
  created_at: z.string(),
  avatar_url: z.string().nullable().optional(),
});

const childProfileListSchema = z.array(childProfileSchema);
const emptyMutationSchema = z.void();

async function requestChildApi<T>(
  path: string,
  schema: ZodType<T>,
  options?: RequestApiOptions & { readonly signal?: AbortSignal },
): Promise<T> {
  try {
    return await requestApi(path, schema, options?.signal, options);
  } catch (error) {
    if (
      error instanceof ServiceError &&
      error.message === translateRuntime("errors.generic")
    ) {
      throw new ServiceError({
        code: error.code,
        message:
          error.status === 401
            ? translateRuntime("errors.clientRuntime.sessionExpiredParent")
            : translateRuntime("errors.clientRuntime.genericParentRetry"),
        status: error.status,
        request_id: error.request_id,
        retryable: error.retryable,
      });
    }
    throw error;
  }
}

async function runChildMutation<T>(operation: () => Promise<T>): Promise<T> {
  // Xóa dữ liệu cũ trước khi sửa hồ sơ và xóa lại sau khi kết thúc, kể cả khi mạng lỗi khiến
  // trình duyệt chưa biết máy chủ đã ghi hay chưa.
  clearUserCache();
  try {
    return await operation();
  } finally {
    clearUserCache();
  }
}

export function createChildService(): ChildService {
  return {
    async list(signal?: AbortSignal): Promise<ChildProfileDTO[]> {
      return requestChildApi("/profiles/children", childProfileListSchema, {
        signal,
      });
    },

    async create(requestBody: ChildProfileCreateDTO): Promise<ChildProfileDTO> {
      const body: ChildProfileCreateDTO = {
        alias: requestBody.alias,
        grade: requestBody.grade,
      };

      if (requestBody.settings !== undefined) {
        body.settings = requestBody.settings;
      }

      return runChildMutation(() =>
        requestChildApi("/profiles/children", childProfileSchema, {
          method: "POST",
          body,
        }),
      );
    },

    // Màn chuẩn bị đọc và chi tiết phiên đều dùng mã bé để tra hồ sơ. Nơi gọi phải đối
    // chiếu phản hồi với lựa chọn hiện tại trước khi hiển thị.
    async get(childId: string, signal?: AbortSignal): Promise<ChildProfileDTO> {
      return requestChildApi(
        `/profiles/children/${encodeURIComponent(childId)}`,
        childProfileSchema,
        { signal },
      );
    },

    async update(
      childId: string,
      requestBody: ChildProfilePatchDTO,
    ): Promise<ChildProfileDTO> {
      return runChildMutation(() =>
        requestChildApi(
          `/profiles/children/${encodeURIComponent(childId)}`,
          childProfileSchema,
          {
            method: "PUT",
            body: {
              alias: requestBody.alias,
              grade: requestBody.grade,
            },
          },
        ),
      );
    },

    async updateVoicePreferences(
      childId: string,
      payload: ChildVoicePreferencesPayload,
    ): Promise<ChildProfileDTO> {
      return runChildMutation(() =>
        requestChildApi(
          `/profiles/children/${encodeURIComponent(childId)}/voice-preferences`,
          childProfileSchema,
          {
            method: "PATCH",
            body: payload,
          },
        ),
      );
    },

    async delete(childId: string): Promise<void> {
      await runChildMutation(() =>
        requestChildApi(
          `/profiles/children/${encodeURIComponent(childId)}`,
          emptyMutationSchema,
          { method: "DELETE" },
        ),
      );
    },

    async uploadAvatar(childId: string, file: File): Promise<ChildProfileDTO> {
      const body = new FormData();
      body.append("file", file);
      return runChildMutation(() =>
        requestChildApi(
          `/profiles/children/${encodeURIComponent(childId)}/avatar`,
          childProfileSchema,
          { method: "POST", body },
        ),
      );
    },

    async removeAvatar(childId: string): Promise<ChildProfileDTO> {
      return runChildMutation(() =>
        requestChildApi(
          `/profiles/children/${encodeURIComponent(childId)}/avatar`,
          childProfileSchema,
          { method: "DELETE" },
        ),
      );
    },
  };
}
